"""Kern der Kaufwünsche: Daten, Dienste, Zeitplan, Meldungen und Sofort-Recherche.

Ablauf wie in der früheren Pyscript-Fassung (pyscript/kaufwuensche.py), mit denselben Dateien:
- ``<config>/kaufwuensche/kaufwuensche.json`` – Wünsche, Papierkorb, Einstellungen, Stand der Läufe. Tägliche
  Sicherung um 03:40 (``sicherung-JJJJ-MM-TT.json``, 14 Tage). Eine nicht lesbare Datei wird als
  ``kaufwuensche.json.defekt-…`` beiseitegelegt und die letzte Sicherung geladen.
- ``<config>/kaufwuensche/sofort.json`` – API-Token und Adresse der geplanten Aufgabe (Rechte 600). Der Token
  steht nie in Dienst-Antworten, im Sensor, in den Optionen des Eintrags oder im Log. Die Karte schickt ihn
  nicht im Klartext: Sie holt mit ``schluessel_vorbereiten`` einen Einmalschlüssel (kommt nur als
  Dienst-Antwort zurück, die Home Assistant nicht aufzeichnet) und sendet Token XOR Einmalschlüssel.
- Zeitplan: 00:02 abgelaufene Angebote, alte Papierkorb-Einträge und alte Gekaufte entfernen; 03:40 Sicherung;
  07:30 Tagesmeldungen (Angebotsstart, letzter Tag, Frist, ausgefallene Recherche).
- Recherche: macht eine geplante Claude-Aufgabe. Sie holt die Liste über ``kaufwuensche.liste``
  (``fuer_recherche``) und schreibt je Wunsch über ``kaufwuensche.recherche_speichern`` zurück.
- Sofort-Recherche: neue oder in Bezeichnung/Modell geänderte Wünsche (wenn eingeschaltet) und „Neu
  recherchieren“ merken den Wunsch vor; nach 45 s Sammelpause startet die geplante Aufgabe über die
  Routine-Schnittstelle von Claude – höchstens 6 Wünsche je Lauf und 10 Starts pro Stunde.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
from dataclasses import dataclass
from datetime import datetime
import json
import logging
import threading
import time
from typing import Any

import aiohttp

from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.exceptions import ServiceValidationError
from homeassistant.helpers.aiohttp_client import async_get_clientsession
from homeassistant.helpers.dispatcher import async_dispatcher_send
from homeassistant.helpers.event import async_call_later, async_track_time_change
from homeassistant.util import dt as dt_util

from . import logik, speicher
from .const import (
    ANTHROPIC_VERSION,
    DATEI,
    DOMAIN,
    MELDEN_ZEITLIMIT_S,
    OPT_LINK,
    OPT_PLAN,
    ORDNER,
    ROUTINE_BETA,
    SCHLUESSEL_BYTES,
    SCHLUESSEL_S,
    SICHERUNGEN,
    SIGNAL_AKTUALISIERT,
    SOFORT_DATEI,
    SOFORT_MAX_IDS,
    SOFORT_MAX_STUNDE,
    SOFORT_PAUSE,
    VERSION,
    WHATSAPP_DIENST,
    ZEIT_AUFRAEUMEN,
    ZEIT_MORGENS,
    ZEIT_SICHERUNG,
)

_LOGGER = logging.getLogger(__name__)

TEXT_ABGELAUFEN = "Die Eingabe ist abgelaufen – bitte noch einmal speichern."
TEXT_TOKEN_FALSCH = (
    "Der Token sieht nicht richtig aus – er beginnt mit „sk-ant-“ und wird in claude.ai nur einmal angezeigt "
    "(geplante Aufgabe → Bearbeiten → Trigger + → API → Token erzeugen)."
)
TEXT_TOKEN_NICHT_HIER = (
    "Den Token bitte nicht über die Einstellungen schicken – sonst stünde er im Ereignisverlauf von Home "
    "Assistant. Eintragen in den Einstellungen der Karte oder unter Integration → Konfigurieren."
)
TEXT_ADRESSE_FALSCH = (
    "Die Adresse muss so aussehen: https://api.anthropic.com/v1/claude_code/routines/trig_…/fire "
    "(oder nur die Kennung trig_…)."
)
TEXT_LAUF_PRUEFEN = " Bitte die geplante Aufgabe „Kaufwünsche-Recherche“ in Claude prüfen."


def _wahr(wert: Any) -> bool:
    """True für True, 1 und Texte wie „true“, „ja“, „on“."""
    if isinstance(wert, bool):
        return wert
    return str(wert).strip().lower() in ("true", "1", "ja", "yes", "on")


def _kopie(wert: Any) -> Any:
    """Tiefe Kopie aus einfachen JSON-Typen (Dienst-Daten kommen teils als schreibgeschützte Typen)."""
    return json.loads(json.dumps(wert, ensure_ascii=False, default=str))


# ---------------------------------------------------------------- Start-Daten (sofort.json)


@dataclass(frozen=True)
class StartDaten:
    """API-Token und Adresse der geplanten Aufgabe – wie in sofort.json."""

    token: str = ""
    url: str = ""
    gesetzt: str = ""

    @property
    def aktiv(self) -> bool:
        return bool(self.token and self.url)

    @classmethod
    def aus_datei(cls, daten: dict[str, Any]) -> StartDaten:
        token = logik._token_sauber(daten.get("token")) or ""
        return cls(
            token=token,
            url=logik._routine_url(daten.get("url")) or "",
            gesetzt=str(daten.get("gesetzt") or "") if token else "",
        )

    def als_datei(self) -> dict[str, Any] | None:
        """Inhalt für sofort.json; None = Datei löschen (weder Token noch Adresse)."""
        if self.token:
            return {"token": self.token, "url": self.url, "gesetzt": self.gesetzt}
        return {"url": self.url} if self.url else None

    def geaendert(
        self, *, token: str | None = None, url: str | None = None, token_entfernen: bool = False
    ) -> StartDaten:
        """Neuer Stand: ``token``/``url`` leer oder None = unverändert; ein neuer Token bekommt den Zeitpunkt."""
        neu_token, gesetzt = self.token, self.gesetzt
        if token_entfernen:
            neu_token, gesetzt = "", ""
        elif token and token != self.token:
            neu_token, gesetzt = token, logik._iso(dt_util.now())
        return StartDaten(token=neu_token, url=url or self.url, gesetzt=gesetzt)


def sofort_pfad(hass: HomeAssistant) -> str:
    return hass.config.path(ORDNER, SOFORT_DATEI)


async def async_start_daten_lesen(hass: HomeAssistant) -> StartDaten:
    return StartDaten.aus_datei(await hass.async_add_executor_job(speicher.sofort_lesen, sofort_pfad(hass)))


async def async_start_daten_schreiben(hass: HomeAssistant, daten: StartDaten) -> None:
    await hass.async_add_executor_job(speicher.sofort_schreiben, sofort_pfad(hass), daten.als_datei())


# ---------------------------------------------------------------- Kern


class KaufwuenscheKern:
    """Hält die Liste, bedient die Dienste, schickt Meldungen und startet Sofort-Läufe."""

    def __init__(self, hass: HomeAssistant, entry: ConfigEntry) -> None:
        self.hass = hass
        self.entry = entry
        self._daten: dict[str, Any] = logik._neu()
        self._basis = 0
        self._seq = 0
        self._schreiben: dict[str, Any] = {"lock": threading.Lock(), "geschrieben": 0}
        self._start = StartDaten()
        self._warteschlange: list[str] = []
        self._pause: Callable[[], None] | None = None
        self._startet = False
        # offene Einmalschlüssel: Kennung -> {"schluessel": Base64, "bis": Unix-Zeit}
        self._schluessel: dict[str, dict[str, Any]] = {}
        self._abmelden: list[Callable[[], None]] = []
        self.anzeige: dict[str, Any] = {"wert": 0, "attribute": {}}

    # ------------------------------------------------------------ Optionen

    @property
    def plan(self) -> list[str]:
        """Uhrzeiten der planmäßigen Recherche (nur Anzeige in der Karte)."""
        return logik.plan_liste(self.entry.options.get(OPT_PLAN)) or []

    @property
    def link(self) -> str:
        """Dashboard-Adresse der Liste für Meldungen ("" = Meldungen ohne Link)."""
        return logik.link_sauber(self.entry.options.get(OPT_LINK)) or ""

    @property
    def sofort_aktiv(self) -> bool:
        return self._start.aktiv

    @property
    def start_daten(self) -> StartDaten:
        return self._start

    @property
    def version(self) -> int:
        return self._basis + self._seq

    def _pfad(self, name: str = DATEI) -> str:
        return self.hass.config.path(ORDNER, name)

    def _ordner(self) -> str:
        return self.hass.config.path(ORDNER)

    # ------------------------------------------------------------ Start und Ende

    async def async_start(self) -> None:
        """Liste und Start-Daten laden (gleiche Dateien wie die Pyscript-Fassung), Zeitplan anmelden."""
        await self._laden()
        self._start = await async_start_daten_lesen(self.hass)
        self._neu_berechnen(senden=False)
        for (stunde, minute), aktion in (
            (ZEIT_AUFRAEUMEN, self._aufraeumen),
            (ZEIT_SICHERUNG, self._sichern),
            (ZEIT_MORGENS, self._morgens),
        ):
            self._abmelden.append(async_track_time_change(self.hass, aktion, hour=stunde, minute=minute, second=0))

    @callback
    def async_stop(self) -> None:
        while self._abmelden:
            self._abmelden.pop()()
        if self._pause is not None:
            self._pause()
            self._pause = None

    async def _laden(self) -> None:
        pfad = self._pfad()
        ergebnis = await self.hass.async_add_executor_job(speicher.datei_lesen, pfad)
        self._basis = (int(dt_util.now().timestamp()) % 100000) * 1000
        if ergebnis.get("daten") is not None:
            self._daten = logik._normalisieren(ergebnis["daten"])
            return
        if ergebnis.get("defekt"):
            _LOGGER.error(
                "Kaufwünsche: Datei nicht lesbar (%s) – lege sie beiseite und lade die letzte Sicherung",
                ergebnis["defekt"],
            )
            await self.hass.async_add_executor_job(
                speicher.defekt_beiseite, pfad, dt_util.now().strftime("%Y%m%d-%H%M%S")
            )
            sicherung = await self.hass.async_add_executor_job(speicher.letzte_sicherung, self._ordner())
            if sicherung.get("daten") is not None:
                _LOGGER.warning("Kaufwünsche: Sicherung %s geladen", sicherung.get("datei", ""))
                self._daten = logik._normalisieren(sicherung["daten"])
                await self._speichern(senden=False)
                return
        self._daten = logik._neu()
        await self._speichern(senden=False)

    async def _speichern(self, senden: bool = True) -> None:
        """Stand schreiben (ein älterer überschreibt nie einen neueren) und den Sensor neu berechnen."""
        self._seq += 1
        text = logik._json_text(self._daten)
        await self.hass.async_add_executor_job(speicher.datei_schreiben, self._pfad(), text, self._seq, self._schreiben)
        self._neu_berechnen(senden)

    # ------------------------------------------------------------ Sensor

    @callback
    def _neu_berechnen(self, senden: bool = True) -> None:
        jetzt = dt_util.now()
        zusammen = logik._zusammenfassung(self._daten, jetzt.date().isoformat(), logik._iso(jetzt))
        sofort = self._daten.get("sofort") or {}
        attribute = dict(zusammen["attrs"])
        attribute.update(
            version=self.version,
            sofort_aktiv=self.sofort_aktiv,
            sofort_letzter_start=sofort.get("letzter_start") or "",
            sofort_fehler=sofort.get("fehler") or "",
        )
        self.anzeige = {"wert": zusammen["aktiv"], "attribute": attribute}
        if senden:
            async_dispatcher_send(self.hass, SIGNAL_AKTUALISIERT)

    # ------------------------------------------------------------ Meldungen

    async def _melden(self, titel: str, zeilen: list[str], wid: str = "") -> int:
        """Schickt eine Meldung an die eingestellten Handys (und optional per WhatsApp). Gibt die Zahl der
        Wege zurück, über die sie rausging."""
        einst = self._daten["einstellungen"]
        if not einst.get("melden") or not zeilen:
            return 0
        text = "\n".join(zeilen)
        daten: dict[str, Any] = {
            "group": "kaufwuensche",
            "channel": "Kaufwünsche",
            "tag": "kaufwunsch_" + (wid or "allgemein"),
        }
        if self.link:
            ziel = self.link + ("?wunsch=" + wid if wid else "")
            daten.update(clickAction=ziel, url=ziel)
        wege = 0
        for geraet in einst.get("geraete") or []:
            if await self._dienst_rufen("notify", geraet, {"title": titel, "message": text, "data": daten}):
                wege += 1
        if (
            einst.get("whatsapp")
            and einst.get("whatsapp_nummer")
            and await self._dienst_rufen(
                *WHATSAPP_DIENST, {"number": einst["whatsapp_nummer"], "message": titel + "\n" + text}
            )
        ):
            wege += 1
        return wege

    async def _dienst_rufen(self, domain: str, dienst: str, daten: dict[str, Any]) -> bool:
        if not self.hass.services.has_service(domain, dienst):
            _LOGGER.warning("Kaufwünsche: Meldung nicht möglich – Dienst %s.%s fehlt", domain, dienst)
            return False
        try:
            async with asyncio.timeout(MELDEN_ZEITLIMIT_S):
                await self.hass.services.async_call(domain, dienst, daten, blocking=True)
        except Exception as err:  # noqa: BLE001 – ein Weg darf die anderen nicht aufhalten
            _LOGGER.warning("Kaufwünsche: Meldung über %s.%s fehlgeschlagen: %s", domain, dienst, err)
            return False
        return True

    # ------------------------------------------------------------ Zeitplan

    async def _aufraeumen(self, _jetzt: datetime | None = None) -> None:
        jetzt = dt_util.now()
        if logik._aufraeumen(self._daten, jetzt.date().isoformat(), logik._iso(jetzt)):
            await self._speichern()
        else:
            self._neu_berechnen()

    async def _sichern(self, _jetzt: datetime | None = None) -> None:
        try:
            await self.hass.async_add_executor_job(
                speicher.sichern, self._pfad(), self._ordner(), dt_util.now().date().isoformat(), SICHERUNGEN
            )
        except OSError as err:
            _LOGGER.warning("Kaufwünsche: Sicherung fehlgeschlagen: %s", err)

    async def _morgens(self, _jetzt: datetime | None = None) -> None:
        jetzt = dt_util.now()
        heute = jetzt.date().isoformat()
        daten = self._daten
        logik._aufraeumen(daten, heute, logik._iso(jetzt))
        einst = daten["einstellungen"]
        sendungen: list[tuple[str, list[str], str]] = []
        for wunsch in daten["wuensche"]:
            if wunsch.get("status") != "aktiv":
                continue
            zeilen, keys = logik._tages_meldungen(wunsch, einst, heute)
            if zeilen:
                sendungen.append(("🛒 " + wunsch.get("titel", "Kaufwunsch"), zeilen, wunsch["id"]))
                logik._gemeldet_merken(wunsch, keys, heute)
        hinweis = logik._lauf_veraltet(daten, logik._iso(jetzt))
        if hinweis and einst["melden_bei"].get("lauf", True) and ("lauf:" + heute) not in (daten.get("gemeldet") or {}):
            sendungen.append(("🛒 Kaufwünsche", [hinweis + TEXT_LAUF_PRUEFEN], ""))
            logik._gemeldet_merken(daten, ["lauf:" + heute], heute)
        # Erst merken und speichern, dann senden – so geht keine Meldung doppelt raus
        await self._speichern()
        for titel, zeilen, wid in sendungen:
            await self._melden(titel, zeilen, wid)

    # ------------------------------------------------------------ Dienste

    async def async_dienst(self, name: str, daten: dict[str, Any]) -> dict[str, Any]:
        if name == "liste":
            return self._liste(daten)
        if name == "speichern":
            return await self._wunsch_speichern(daten)
        if name == "aktion":
            return await self._aktion(daten)
        if name == "loeschen":
            return await self._loeschen(daten)
        if name == "wiederherstellen":
            return await self._wiederherstellen(daten)
        if name == "papierkorb_leeren":
            return await self._papierkorb_leeren()
        if name == "einstellungen":
            return await self._einstellungen(daten)
        if name == "recherche_speichern":
            return await self._recherche_speichern(daten)
        if name == "lauf":
            return await self._lauf(daten)
        if name == "test":
            return await self._test()
        if name == "schluessel_vorbereiten":
            return self._schluessel_vorbereiten()
        if name == "schluessel_setzen":
            return await self._schluessel_setzen(daten)
        raise ServiceValidationError(f"Unbekannter Dienst: {name}")

    def _liste(self, daten: dict[str, Any]) -> dict[str, Any]:
        jetzt = dt_util.now()
        d = self._daten
        if _wahr(daten.get("fuer_recherche")):
            return _kopie(logik._fuer_recherche(d, jetzt, logik._ids_sauber(daten.get("ids"))))
        return _kopie(
            {
                "ok": True,
                "wuensche": d["wuensche"],
                "papierkorb": d["papierkorb"],
                "einstellungen": d["einstellungen"],
                "lauf": d.get("lauf") or {},
                "heute": jetzt.date().isoformat(),
                "warengruppen": logik.WARENGRUPPEN,
                "recherche_zeiten": self.plan,
                "version": self.version,
                "hinweis_lauf": logik._lauf_veraltet(d, logik._iso(jetzt)),
                "sofort": self._sofort_status(),
            }
        )

    async def _wunsch_speichern(self, daten: dict[str, Any]) -> dict[str, Any]:
        wunsch = daten.get("wunsch")
        if not isinstance(wunsch, dict):
            return {"ok": False, "fehler": "Kein Wunsch übergeben."}
        ergebnis = logik._wunsch_speichern(
            self._daten, _kopie(wunsch), logik._txt(daten.get("von"), 40), logik._iso(dt_util.now())
        )
        if ergebnis.get("ok"):
            await self._speichern()
            ergebnis["sofort"] = ""
            if ergebnis.get("stufe") in ("neu", "voll") and self._daten["einstellungen"].get("sofort_neue", True):
                ergebnis["sofort"] = self._sofort_planen([ergebnis["wunsch"]["id"]])
        return _kopie(ergebnis)

    async def _aktion(self, daten: dict[str, Any]) -> dict[str, Any]:
        jetzt = dt_util.now()
        wid = str(daten.get("id") or "")
        aktion = daten.get("aktion")
        vorher = (logik._finden(self._daten, wid) or {}).get("status")
        ergebnis = logik._aktion(
            self._daten,
            wid,
            aktion,
            daten.get("preis"),
            daten.get("shop") or "",
            daten.get("datum") or "",
            logik._txt(daten.get("von"), 40),
            logik._iso(jetzt),
            jetzt.date().isoformat(),
        )
        if ergebnis.get("ok"):
            await self._speichern()
            if str(aktion or "").lower() == "recherche":
                ergebnis["sofort"] = self._sofort_planen([wid])
            self._verbund_melden(logik.verbund_meldungen(logik._finden(self._daten, wid), vorher))
        return _kopie(ergebnis)

    def _verbund_melden(self, meldungen: list[dict[str, Any]]) -> None:
        """peBs-Verbund (ab 1.11.0): gekauft bzw. wieder aktiv an die Zentrale im peBs Assistenten – sie schließt
        Aufgaben und Claude-Fragen, die über „Weitergeben“ aus dem Wunsch entstanden sind."""
        if not meldungen or not self.hass.services.has_service("pebs_assistent", "verbund_status"):
            return

        async def melden() -> None:
            for m in meldungen:
                try:
                    async with asyncio.timeout(30):
                        await self.hass.services.async_call("pebs_assistent", "verbund_status",
                                                            {"herkunft": DOMAIN, **m}, blocking=True)
                except Exception as err:  # noqa: BLE001 – ohne Zentrale bleibt alles hier, wie es ist
                    _LOGGER.debug("Kaufwünsche: Meldung an den peBs-Verbund fehlgeschlagen: %s", err)

        self.hass.async_create_task(melden())

    async def _loeschen(self, daten: dict[str, Any]) -> dict[str, Any]:
        ergebnis = logik._loeschen(
            self._daten, str(daten.get("id") or ""), logik._txt(daten.get("von"), 40), logik._iso(dt_util.now())
        )
        if ergebnis.get("ok"):
            await self._speichern()
        return _kopie(ergebnis)

    async def _wiederherstellen(self, daten: dict[str, Any]) -> dict[str, Any]:
        ergebnis = logik._wiederherstellen(self._daten, str(daten.get("id") or ""))
        if ergebnis.get("ok"):
            await self._speichern()
        return _kopie(ergebnis)

    async def _papierkorb_leeren(self) -> dict[str, Any]:
        anzahl = len(self._daten["papierkorb"])
        self._daten["papierkorb"] = []
        await self._speichern()
        return {"ok": True, "geloescht": anzahl}

    async def _einstellungen(self, daten: dict[str, Any]) -> dict[str, Any]:
        einst = daten.get("einstellungen")
        einst = _kopie(einst) if isinstance(einst, dict) else {}
        fehler = await self._sofort_einstellen(einst)
        if fehler:
            return {"ok": False, "fehler": fehler}
        self._daten["einstellungen"] = logik._einst_sauber(einst, self._daten["einstellungen"])
        await self._speichern()
        return _kopie({"ok": True, "einstellungen": self._daten["einstellungen"], "sofort": self._sofort_status()})

    async def _recherche_speichern(self, daten: dict[str, Any]) -> dict[str, Any]:
        wunsch = logik._finden(self._daten, str(daten.get("id") or ""))
        if wunsch is None:
            return {"ok": False, "fehler": "Diesen Wunsch gibt es nicht (mehr)."}
        recherche = daten.get("recherche")
        if not isinstance(recherche, dict):
            return {"ok": False, "fehler": "Kein Recherche-Ergebnis übergeben."}
        modus = "schnell" if str(daten.get("modus") or "").lower() == "schnell" else "voll"
        jetzt = dt_util.now()
        heute = jetzt.date().isoformat()
        einst = self._daten["einstellungen"]
        alt_r = wunsch.get("recherche")
        neu_r, info = logik._recherche_sauber(_kopie(recherche), einst, alt_r, modus, wunsch, heute, logik._iso(jetzt))
        wunsch["recherche"] = neu_r
        if modus == "voll" or wunsch.get("recherche_angefordert") == "schnell":
            wunsch["recherche_angefordert"] = None
        info["ean_eingetragen"] = logik._ean_eintragen(wunsch)
        logik._verlauf_eintragen(wunsch, einst, heute)
        zeilen, keys = logik._meldungen(wunsch, alt_r, neu_r, einst, heute)
        if keys:
            logik._gemeldet_merken(wunsch, keys, heute)
        bester = logik._bester(neu_r, wunsch, einst, heute)
        titel = "🛒 " + wunsch.get("titel", "Kaufwunsch")
        await self._speichern()
        wege = await self._melden(titel, zeilen, wunsch["id"]) if zeilen else 0
        return _kopie({"ok": True, "info": info, "meldungen": zeilen, "gesendet_an": wege, "bester": bester})

    async def _lauf(self, daten: dict[str, Any]) -> dict[str, Any]:
        eintrag = {
            "stand": logik._iso(dt_util.now()),
            "text": logik._txt(daten.get("text"), 300),
            "fehler": logik._txt(daten.get("fehler"), 300),
            "geprueft": logik._zahl(daten.get("geprueft"), 0, 0, 100000) or 0,
        }
        if _wahr(daten.get("sofort")):
            self._daten.setdefault("sofort", {})["lauf"] = eintrag
        else:
            self._daten["lauf"] = eintrag
        await self._speichern()
        return {"ok": True}

    async def _test(self) -> dict[str, Any]:
        einst = self._daten["einstellungen"]
        if not einst.get("melden"):
            return {"ok": False, "fehler": "Meldungen sind ausgeschaltet."}
        wege = await self._melden("🛒 Kaufwünsche", ["Testmeldung – so sehen Hinweise auf Angebote aus."])
        return {
            "ok": wege > 0,
            "gesendet_an": wege,
            "geraete": list(einst.get("geraete") or []),
            "whatsapp": bool(einst.get("whatsapp") and einst.get("whatsapp_nummer")),
        }

    # ------------------------------------------------------------ Sofort-Recherche

    def _sofort_status(self) -> dict[str, Any]:
        """Stand der Sofort-Recherche für die Karte – ohne Token."""
        sofort = self._daten.get("sofort") or {}
        return {
            "aktiv": self.sofort_aktiv,
            "token": bool(self._start.token),
            "gesetzt": self._start.gesetzt,
            "url": self._start.url,
            "standard_url": "",
            "neue": self._daten["einstellungen"].get("sofort_neue", True),
            "wartend": list(self._warteschlange),
            "letzter_start": sofort.get("letzter_start") or "",
            "letzte_ids": sofort.get("letzte_ids") or [],
            "session_url": sofort.get("session_url") or "",
            "fehler": sofort.get("fehler") or "",
            "fehler_stand": sofort.get("fehler_stand") or "",
            "lauf": sofort.get("lauf") or {},
            "laufzeit_min": logik.SOFORT_LAUFZEIT_MIN,
            "pause_s": SOFORT_PAUSE,
            "max_stunde": SOFORT_MAX_STUNDE,
        }

    async def _sofort_einstellen(self, einst: dict[str, Any]) -> str:
        """Übernimmt sofort_token_loeschen und sofort_url aus den Einstellungen nach sofort.json.
        Gibt einen Fehlertext zurück (dann wird nichts gespeichert) oder ""."""
        if str(einst.get("sofort_token") or "").strip():
            return TEXT_TOKEN_NICHT_HIER
        url: str | None = None
        if str(einst.get("sofort_url") or "").strip():
            url = logik.routine_eingabe(einst.get("sofort_url"))
            if not url:
                return TEXT_ADRESSE_FALSCH
        await self.async_start_daten_setzen(url=url, token_entfernen=einst.get("sofort_token_loeschen") is True)
        return ""

    async def async_start_daten_aendern(
        self, *, token: str | None = None, url: str | None = None, token_entfernen: bool = False
    ) -> None:
        """Wie ``async_start_daten_setzen``, speichert danach aber auch die Liste (gelöschte Fehlertexte)."""
        if await self.async_start_daten_setzen(token=token, url=url, token_entfernen=token_entfernen):
            await self._speichern()

    async def async_start_daten_setzen(
        self, *, token: str | None = None, url: str | None = None, token_entfernen: bool = False
    ) -> bool:
        """Token und/oder Adresse ändern (sofort.json, Rechte 600). True, wenn sich etwas geändert hat."""
        neu = self._start.geaendert(token=token, url=url, token_entfernen=token_entfernen)
        if neu == self._start:
            return False
        await async_start_daten_schreiben(self.hass, neu)
        token_geaendert = neu.token != self._start.token
        self._start = neu
        if token_geaendert:
            sofort = self._daten.setdefault("sofort", {})
            sofort["fehler"] = ""
            sofort["fehler_stand"] = ""
        _LOGGER.info("Kaufwünsche: Sofort-Recherche %s", "eingerichtet" if neu.aktiv else "aus")
        return True

    @callback
    def _sofort_planen(self, ids: list[str]) -> str:
        """Merkt Wünsche für einen sofortigen Recherche-Lauf vor; gestartet wird nach der Sammelpause
        (weitere Änderungen in dieser Zeit kommen in denselben Lauf). Rückgabe "geplant", "laeuft" (schon
        gestartet) oder "aus" (kein Token oder keine Adresse)."""
        if not self.sofort_aktiv:
            return "aus"
        jetzt = dt_util.now()
        neu = []
        for wid in ids:
            wunsch = logik._finden(self._daten, wid) if wid else None
            if wunsch is not None and not logik._sofort_laeuft(wunsch, jetzt):
                neu.append(wid)
        if not neu:
            return "laeuft"
        for wid in neu:
            if wid not in self._warteschlange:
                self._warteschlange.append(wid)
        self._pause_planen()
        return "geplant"

    @callback
    def _pause_planen(self) -> None:
        """Sammelpause (neu) starten – nur die zuletzt angestoßene startet den Lauf."""
        if self._pause is not None:
            self._pause()
        self._pause = async_call_later(self.hass, SOFORT_PAUSE, self._pause_vorbei)

    async def _pause_vorbei(self, _jetzt: datetime | None = None) -> None:
        self._pause = None
        if self._startet:
            self._pause_planen()
            return
        self._startet = True
        try:
            await self._sofort_starten()
        finally:
            self._startet = False

    async def _sofort_starten(self) -> None:
        """Startet die geplante Aufgabe für die vorgemerkten Wünsche (höchstens SOFORT_MAX_IDS je Lauf)."""
        daten = self._daten
        jetzt = dt_util.now()
        ids: list[str] = []
        for wid in self._warteschlange:
            wunsch = logik._finden(daten, wid)
            if (
                wunsch is not None
                and wunsch.get("status") == "aktiv"
                and not logik._sofort_laeuft(wunsch, jetzt)
                and wid not in ids
            ):
                ids.append(wid)
        self._warteschlange = ids[SOFORT_MAX_IDS:]
        ids = ids[:SOFORT_MAX_IDS]
        if not ids or not self.sofort_aktiv:
            return
        sofort = daten.setdefault("sofort", {})
        starts = logik._starts_stunde(sofort.get("starts"), jetzt)
        if len(starts) >= SOFORT_MAX_STUNDE:
            sofort.update(
                starts=starts,
                fehler_stand=logik._iso(jetzt),
                fehler=f"Schon {len(starts)} Sofort-Läufe in der letzten Stunde – die übrigen Wünsche kommen "
                "beim nächsten planmäßigen Lauf dran.",
            )
            self._warteschlange = []
            await self._speichern()
            return
        antwort = await self._routine_feuern("kaufwuensche-sofort ids=" + ",".join(ids))
        zeit = logik._iso(dt_util.now())
        if antwort.get("ok"):
            starts.append(zeit)
            link = logik._url(antwort.get("session_url"))
            sofort.update(
                starts=starts, letzter_start=zeit, letzte_ids=ids, session_url=link, fehler="", fehler_stand=""
            )
            for wid in ids:
                wunsch = logik._finden(daten, wid)
                if wunsch is not None:
                    wunsch["sofort"] = {"gestartet": zeit, "url": link}
            _LOGGER.info("Kaufwünsche: Sofort-Recherche gestartet für %s", ", ".join(ids))
        else:
            sofort.update(starts=starts, fehler=logik._sofort_fehlertext(antwort), fehler_stand=zeit)
            _LOGGER.warning(
                "Kaufwünsche: Sofort-Recherche nicht gestartet (HTTP %s): %s", antwort.get("status"), sofort["fehler"]
            )
            self._warteschlange = []
        await self._speichern()
        if self._warteschlange:
            self._pause_planen()

    async def _routine_feuern(self, text: str) -> dict[str, Any]:
        """Startet die geplante Claude-Aufgabe (POST …/fire). Antwort ohne Token: ok, status, session_id,
        session_url bzw. meldung."""
        kopf = {
            "Authorization": f"Bearer {self._start.token}",
            "anthropic-version": ANTHROPIC_VERSION,
            "anthropic-beta": ROUTINE_BETA,
            "Content-Type": "application/json",
            "User-Agent": f"HomeAssistant-Kaufwuensche/{VERSION}",
        }
        try:
            async with async_get_clientsession(self.hass).post(
                self._start.url,
                data=json.dumps({"text": text}).encode("utf-8"),
                headers=kopf,
                timeout=aiohttp.ClientTimeout(total=30),
            ) as antwort:
                roh = await antwort.text(errors="replace")
                status = int(antwort.status or 0)
        except TimeoutError:
            return {"ok": False, "status": 0, "meldung": "keine Antwort innerhalb von 30 Sekunden"}
        except aiohttp.ClientError as err:
            meldung = str(err).strip()
            return {
                "ok": False,
                "status": 0,
                "meldung": (f"{type(err).__name__}: {meldung}" if meldung else type(err).__name__)[:200],
            }
        try:
            daten = json.loads(roh or "{}")
        except ValueError:
            daten = {}
        if not isinstance(daten, dict):
            daten = {}
        if status >= 400 or status == 0:
            fehler = daten.get("error")
            meldung = str(fehler.get("message") or "")[:200] if isinstance(fehler, dict) else ""
            return {"ok": False, "status": status, "meldung": meldung}
        return {
            "ok": True,
            "status": status,
            "session_id": str(daten.get("claude_code_session_id") or "")[:120],
            "session_url": str(daten.get("claude_code_session_url") or "")[:300],
        }

    # ------------------------------------------------------------ Token-Eingabe der Karte

    def _schluessel_vorbereiten(self) -> dict[str, Any]:
        jetzt = time.time()
        for kennung in [k for k, v in self._schluessel.items() if v["bis"] < jetzt]:
            self._schluessel.pop(kennung, None)
        if len(self._schluessel) > 20:
            self._schluessel.clear()
        kennung, block = logik.neuer_schluessel(SCHLUESSEL_BYTES)
        self._schluessel[kennung] = {"schluessel": block, "bis": jetzt + SCHLUESSEL_S}
        return {"id": kennung, "schluessel": block, "gueltig_s": SCHLUESSEL_S}

    async def _schluessel_setzen(self, daten: dict[str, Any]) -> dict[str, Any]:
        eintrag = self._schluessel.pop(str(daten.get("id") or ""), None)
        if eintrag is None or eintrag["bis"] < time.time():
            return {"ok": False, "fehler": TEXT_ABGELAUFEN}
        token = logik._token_sauber(logik.entschluesseln(daten.get("wert"), eintrag["schluessel"]))
        if not token:
            return {"ok": False, "fehler": TEXT_TOKEN_FALSCH}
        await self.async_start_daten_aendern(token=token)
        return {"ok": True, "sofort": self._sofort_status()}
