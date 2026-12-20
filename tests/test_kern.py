"""Ablauf der Integration: Einrichten, Übernahme der Pyscript-Daten, Dienste, Sofort-Recherche, Zeitplan."""

from __future__ import annotations

import asyncio
import base64
import json
import os
import stat

import pytest
from conftest import (
    ROUTINE,
    ROUTINE_URL,
    TOKEN,
    datei_lesen,
    datei_schreiben,
    dienst,
    einrichten,
    ortszeit,
    sensor,
)
import ha_attrappe

from custom_components import kaufwuensche
from custom_components.kaufwuensche import logik
from custom_components.kaufwuensche import kern as kern_modul


def _token_setzen(hass: ha_attrappe.FakeHass) -> None:
    datei_schreiben(hass, "sofort.json", {"token": TOKEN, "url": ROUTINE_URL, "gesetzt": "2026-11-20T10:00:00+01:00"})


def _ohne_token(text: str) -> None:
    assert TOKEN not in text and TOKEN[:20] not in text


def test_neu_einrichten(hass: ha_attrappe.FakeHass) -> None:
    async def ablauf() -> None:
        entry = await einrichten(hass)
        assert sorted(d for (dom, d) in hass.services.registriert if dom == "kaufwuensche") == sorted(
            kaufwuensche.DIENSTE
        )
        assert sensor(hass).state == "0"
        attribute = sensor(hass).attributes
        assert attribute["sofort_aktiv"] is False and attribute["recherche_veraltet"] == ""
        assert datei_lesen(hass)["wuensche"] == [] and datei_lesen(hass)["einstellungen"]["geraete"] == []
        assert hass.extra_js == [f"/kaufwuensche_dateien/kaufwuensche-karte.js?v={kaufwuensche.const.VERSION}"]
        assert [p.url_path for p in hass.http.pfade] == ["/kaufwuensche_dateien"]
        assert sorted((h, m) for h, m, _ in hass.zeitplan) == [(0, 2), (3, 40), (7, 30)]
        liste = await dienst(hass, "liste")
        assert liste["ok"] and liste["recherche_zeiten"] == [] and liste["sofort"]["aktiv"] is False
        await entry.entladen()
        assert hass.zeitplan == [] and hass.extra_js == []

    asyncio.run(ablauf())


def test_pyscript_fassung_blockiert(hass: ha_attrappe.FakeHass) -> None:
    async def ablauf() -> None:
        hass.services.vorhanden.add(("pyscript", "kaufwuensche_liste"))
        assert await kaufwuensche.async_setup(hass, {})
        entry = ha_attrappe.ConfigEntry(hass, {})
        with pytest.raises(ha_attrappe.ConfigEntryNotReady):
            await kaufwuensche.async_setup_entry(hass, entry)
        with pytest.raises(ha_attrappe.ServiceValidationError):
            await dienst(hass, "liste")

    asyncio.run(ablauf())


def test_uebernimmt_daten_der_pyscript_fassung(hass: ha_attrappe.FakeHass) -> None:
    alt = {
        "version": 1,
        "wuensche": [
            {
                "id": "kwalt0000001",
                "titel": "Heißluftfritteuse",
                "status": "aktiv",
                "menge": 1,
                "recherche": {
                    "stand": "2026-11-23T05:40:00+01:00",
                    "voll_stand": "2026-11-22T19:40:00+01:00",
                    "empfehlung": {"aktion": "jetzt"},
                    "angebote": [],
                },
            },
            {"id": "kwalt0000002", "titel": "Rasentrimmer", "status": "pausiert"},
        ],
        "papierkorb": [],
        "einstellungen": {"region": "Musterstadt (Aldi Süd)", "geraete": ["mobile_app_handy"], "sofort_neue": False},
        "lauf": {"stand": "2026-11-23T05:50:00+01:00", "text": "1 geprüft"},
        "gemeldet": {},
        "sofort": {},
    }
    datei_schreiben(hass, "kaufwuensche.json", alt)
    _token_setzen(hass)
    # Zustand der Pyscript-Fassung (ohne Registry-Eintrag) – der neue Sensor übernimmt die ID
    hass.states.setzen("sensor.kaufwuensche", 7, {"friendly_name": "Kaufwünsche"})

    async def ablauf() -> None:
        await einrichten(hass)
        zustand = sensor(hass)
        assert zustand.state == "1"
        assert zustand.attributes["jetzt_kaufen"] == 1 and zustand.attributes["pausiert"] == 1
        assert zustand.attributes["sofort_aktiv"] is True
        assert zustand.attributes["letzte_recherche"] == "2026-11-23T05:50:00+01:00"
        _ohne_token(json.dumps(zustand.attributes))
        liste = await dienst(hass, "liste")
        assert liste["einstellungen"]["region"] == "Musterstadt (Aldi Süd)"
        assert liste["einstellungen"]["geraete"] == ["mobile_app_handy"]
        assert liste["sofort"]["url"] == ROUTINE_URL and liste["sofort"]["gesetzt"].startswith("2026-11-20")
        _ohne_token(json.dumps(liste))
        recherche = await dienst(hass, "liste", fuer_recherche=True)
        assert [w["id"] for w in recherche["wuensche"]] == ["kwalt0000001"]
        assert recherche["wuensche"][0]["modus"] == "keiner"

    asyncio.run(ablauf())


def test_sofort_recherche_ablauf(hass: ha_attrappe.FakeHass) -> None:
    _token_setzen(hass)

    async def ablauf() -> None:
        await einrichten(hass, {"plan": "05:37, 19:37"})
        erster = await dienst(hass, "speichern", wunsch={"titel": "Akku-Bohrschrauber"}, von="Anna")
        assert erster["ok"] and erster["stufe"] == "neu" and erster["sofort"] == "geplant"
        zweiter = await dienst(hass, "speichern", wunsch={"titel": "Bit-Set"}, von="Anna")
        assert zweiter["sofort"] == "geplant"
        ids = [erster["wunsch"]["id"], zweiter["wunsch"]["id"]]
        assert (await dienst(hass, "liste"))["sofort"]["wartend"] == ids
        # Sammelpause: nur die zuletzt angestoßene ist noch geplant → ein Lauf für beide
        assert len(hass.spaeter) == 1 and hass.spaeter[0][0] == 45
        assert await hass.spaeter_ausloesen() == 1
        assert len(ha_attrappe.SITZUNG.aufrufe) == 1
        aufruf = ha_attrappe.SITZUNG.aufrufe[0]
        assert aufruf["url"] == ROUTINE_URL
        assert aufruf["headers"]["Authorization"] == f"Bearer {TOKEN}"
        assert aufruf["headers"]["anthropic-beta"] == "experimental-cc-routine-2026-04-01"
        assert aufruf["headers"]["anthropic-version"] == "2023-06-01"
        assert json.loads(aufruf["data"]) == {"text": "kaufwuensche-sofort ids=" + ",".join(ids)}
        liste = await dienst(hass, "liste")
        assert liste["sofort"]["letzte_ids"] == ids and liste["sofort"]["session_url"] == "https://claude.ai/code/s1"
        assert liste["sofort"]["wartend"] == [] and liste["recherche_zeiten"] == ["05:37", "19:37"]
        assert all(w["sofort"]["url"] == "https://claude.ai/code/s1" for w in liste["wuensche"])
        assert sensor(hass).attributes["sofort_letzter_start"] == liste["sofort"]["letzter_start"]
        # läuft schon → kein zweiter Start; nach der Laufzeit wieder möglich
        nochmal = await dienst(hass, "aktion", id=ids[0], aktion="recherche")
        assert nochmal["ok"] and nochmal["sofort"] == "laeuft" and hass.spaeter == []
        ha_attrappe.UHR.vor(minutes=31)
        assert (await dienst(hass, "aktion", id=ids[0], aktion="recherche"))["sofort"] == "geplant"
        # nur Zielpreis geändert → keine Sofort-Recherche
        await hass.spaeter_ausloesen()
        schnell = await dienst(hass, "speichern", wunsch={"id": ids[1], "zielpreis": 9.99})
        assert schnell["stufe"] == "schnell" and schnell["sofort"] == ""
        _ohne_token(json.dumps(datei_lesen(hass)))

    asyncio.run(ablauf())


def test_sofort_aus_ohne_token_oder_ohne_automatik(hass: ha_attrappe.FakeHass) -> None:
    async def ablauf() -> None:
        await einrichten(hass)
        r = await dienst(hass, "speichern", wunsch={"titel": "Ohne Token"})
        assert r["sofort"] == "aus"
        assert (await dienst(hass, "aktion", id=r["wunsch"]["id"], aktion="recherche"))["sofort"] == "aus"
        assert hass.spaeter == []

    asyncio.run(ablauf())

    hass2 = ha_attrappe.FakeHass(hass.config.config_dir + "-2")
    _token_setzen(hass2)

    async def ablauf2() -> None:
        await einrichten(hass2)
        await dienst(hass2, "einstellungen", einstellungen={"sofort_neue": False})
        r = await dienst(hass2, "speichern", wunsch={"titel": "Automatik aus"})
        assert r["sofort"] == ""
        assert (await dienst(hass2, "aktion", id=r["wunsch"]["id"], aktion="recherche"))["sofort"] == "geplant"

    asyncio.run(ablauf2())


def test_mehr_als_sechs_in_zwei_laeufen_und_bremse(hass: ha_attrappe.FakeHass) -> None:
    _token_setzen(hass)

    async def ablauf() -> None:
        await einrichten(hass)
        ids = [(await dienst(hass, "speichern", wunsch={"titel": f"Wunsch {i}"}))["wunsch"]["id"] for i in range(8)]
        assert await hass.spaeter_ausloesen() == 2
        texte = [json.loads(a["data"])["text"] for a in ha_attrappe.SITZUNG.aufrufe]
        assert texte == ["kaufwuensche-sofort ids=" + ",".join(ids[:6]), "kaufwuensche-sofort ids=" + ",".join(ids[6:])]
        # 10 Starts in der letzten Stunde → Bremse
        daten = datei_lesen(hass)
        assert len(daten["sofort"]["starts"]) == 2
        ha_attrappe.UHR.vor(minutes=31)
        eintrag = hass.config_entries.liste[0]
        eintrag.runtime_data._daten["sofort"]["starts"] = [ortszeit(23, 9, 40).isoformat()] * 10
        assert (await dienst(hass, "aktion", id=ids[0], aktion="recherche"))["sofort"] == "geplant"
        await hass.spaeter_ausloesen()
        assert len(ha_attrappe.SITZUNG.aufrufe) == 2
        assert sensor(hass).attributes["sofort_fehler"].startswith("Schon 10 Sofort-Läufe in der letzten Stunde")

    asyncio.run(ablauf())


@pytest.mark.parametrize(
    ("antwort", "anfang"),
    [
        ((401, '{"error": {"message": "invalid x-api-key"}}'), "Der Token wurde abgelehnt"),
        ((404, "{}"), "Die geplante Aufgabe wurde nicht gefunden"),
        ((400, '{"error": {"message": "routine is paused"}}'), "Start abgelehnt (routine is paused)"),
        ((503, "Fehlerseite"), "Claude ist gerade nicht erreichbar (HTTP 503)"),
        (
            ha_attrappe.ClientConnectorError("keine Verbindung"),
            "Start fehlgeschlagen: ClientConnectorError: keine Verbindung",
        ),
        (TimeoutError(), "Start fehlgeschlagen: keine Antwort innerhalb von 30 Sekunden"),
    ],
)
def test_sofort_fehler(hass: ha_attrappe.FakeHass, antwort: object, anfang: str) -> None:
    _token_setzen(hass)
    ha_attrappe.SITZUNG.antworten.append(antwort)

    async def ablauf() -> None:
        await einrichten(hass)
        await dienst(hass, "speichern", wunsch={"titel": "Fehlerfall"})
        await hass.spaeter_ausloesen()
        fehler = sensor(hass).attributes["sofort_fehler"]
        assert fehler.startswith(anfang), fehler
        liste = await dienst(hass, "liste")
        assert liste["sofort"]["wartend"] == [] and liste["sofort"]["fehler_stand"]
        assert "sofort" not in liste["wuensche"][0]

    asyncio.run(ablauf())


def test_token_eingabe_der_karte(hass: ha_attrappe.FakeHass, monkeypatch: pytest.MonkeyPatch) -> None:
    async def ablauf() -> None:
        await einrichten(hass)
        # Klartext über die Einstellungen wird abgelehnt
        r = await dienst(hass, "einstellungen", einstellungen={"sofort_token": TOKEN, "region": "Neu"})
        assert r["ok"] is False and "Ereignisverlauf" in r["fehler"]
        assert not os.path.exists(hass.config.path("kaufwuensche", "sofort.json"))
        assert datei_lesen(hass)["einstellungen"]["region"] == ""
        # verschlüsselt mit Einmalschlüssel
        prep = await dienst(hass, "schluessel_vorbereiten")
        pad = base64.b64decode(prep["schluessel"])
        wert = base64.b64encode(bytes(a ^ b for a, b in zip(TOKEN.encode(), pad, strict=False))).decode()
        r = await dienst(hass, "schluessel_setzen", id=prep["id"], wert=wert)
        assert r["ok"] and r["sofort"]["token"] is True and r["sofort"]["aktiv"] is False
        _ohne_token(json.dumps(r))
        # derselbe Schlüssel geht nur einmal
        r = await dienst(hass, "schluessel_setzen", id=prep["id"], wert=wert)
        assert r == {"ok": False, "fehler": kern_modul.TEXT_ABGELAUFEN}
        # falscher Inhalt
        prep = await dienst(hass, "schluessel_vorbereiten")
        r = await dienst(hass, "schluessel_setzen", id=prep["id"], wert=base64.b64encode(b"sk-ant-kurz").decode())
        assert r["ok"] is False and r["fehler"] == kern_modul.TEXT_TOKEN_FALSCH
        # abgelaufen
        prep = await dienst(hass, "schluessel_vorbereiten")
        jetzt = kern_modul.time.time()
        monkeypatch.setattr(kern_modul.time, "time", lambda: jetzt + 301)
        r = await dienst(hass, "schluessel_setzen", id=prep["id"], wert=wert)
        assert r["fehler"] == kern_modul.TEXT_ABGELAUFEN
        monkeypatch.undo()
        # Adresse über die Einstellungen (auch als kopierte claude.ai-Adresse)
        r = await dienst(
            hass, "einstellungen", einstellungen={"sofort_url": f"https://claude.ai/code/routines/{ROUTINE}"}
        )
        assert r["ok"] and r["sofort"]["aktiv"] is True and r["sofort"]["url"] == ROUTINE_URL
        assert sensor(hass).attributes["sofort_aktiv"] is True
        r = await dienst(hass, "einstellungen", einstellungen={"sofort_url": "https://example.org/x"})
        assert r["ok"] is False and r["fehler"] == kern_modul.TEXT_ADRESSE_FALSCH
        pfad = hass.config.path("kaufwuensche", "sofort.json")
        assert stat.S_IMODE(os.stat(pfad).st_mode) == 0o600
        with open(pfad, encoding="utf-8") as datei:
            assert json.load(datei)["token"] == TOKEN
        for name in os.listdir(hass.config.path("kaufwuensche")):
            if name != "sofort.json":
                with open(hass.config.path("kaufwuensche", name), encoding="utf-8") as datei:
                    _ohne_token(datei.read())
        # entfernen: Adresse bleibt, Token weg
        r = await dienst(hass, "einstellungen", einstellungen={"sofort_token_loeschen": True})
        assert r["sofort"]["token"] is False and r["sofort"]["url"] == ROUTINE_URL
        with open(pfad, encoding="utf-8") as datei:
            assert json.load(datei) == {"url": ROUTINE_URL}

    asyncio.run(ablauf())


def _recherche() -> dict:
    return {
        "kategorie": "Werkzeug & Baumarkt",
        "empfehlung": {"aktion": "jetzt", "titel": "Guter Preis"},
        "preise": [
            {
                "shop": "Baumarkt",
                "preis": 99,
                "versand": 0,
                "sicherheit": "gruen",
                "url": "https://baumarkt.example/p/1",
            }
        ],
        "angebote": [],
    }


def test_recherche_speichern_meldet_einmal(hass: ha_attrappe.FakeHass) -> None:
    hass.services.vorhanden.add(("wa_bridge", "send_message"))

    async def ablauf() -> None:
        await einrichten(hass, {"link": "/kauf-wuensche/liste"})
        await dienst(
            hass,
            "einstellungen",
            einstellungen={
                "geraete": ["mobile_app_handy", "mobile_app_fehlt"],
                "whatsapp": True,
                "whatsapp_nummer": "0151 0000000",
            },
        )
        wid = (await dienst(hass, "speichern", wunsch={"titel": "Akku-Bohrschrauber", "zielpreis": 100}))["wunsch"][
            "id"
        ]
        r = await dienst(hass, "recherche_speichern", id=wid, modus="voll", recherche=_recherche())
        assert r["ok"] and r["gesendet_an"] == 2 and r["bester"]["shop"] == "Baumarkt"
        assert r["meldungen"][0].startswith("🟢 Jetzt kaufen: 99,00 € bei Baumarkt")
        handy = hass.services.gefiltert("notify", "mobile_app_handy")
        assert len(handy) == 1 and handy[0]["title"] == "🛒 Akku-Bohrschrauber"
        assert handy[0]["data"]["clickAction"] == f"/kauf-wuensche/liste?wunsch={wid}"
        assert handy[0]["data"]["tag"] == f"kaufwunsch_{wid}"
        whatsapp = hass.services.gefiltert("wa_bridge", "send_message")
        assert whatsapp[0]["number"] == "491510000000" and whatsapp[0]["message"].startswith("🛒 Akku-Bohrschrauber\n")
        # gleiche Recherche noch einmal → keine neue Meldung; Verlauf hat einen Punkt
        r = await dienst(hass, "recherche_speichern", id=wid, modus="schnell", recherche=_recherche())
        assert r["meldungen"] == [] and r["gesendet_an"] == 0
        wunsch = (await dienst(hass, "liste"))["wuensche"][0]
        assert wunsch["verlauf"] == [{"d": "2026-11-23", "p": 99.0, "s": "Baumarkt"}]
        assert wunsch["recherche_angefordert"] is None and sensor(hass).attributes["jetzt_kaufen"] == 1
        # Testmeldung ohne Link
        test = await dienst(hass, "test")
        assert test == {
            "ok": True,
            "gesendet_an": 2,
            "geraete": ["mobile_app_handy", "mobile_app_fehlt"],
            "whatsapp": True,
        }
        assert (await dienst(hass, "recherche_speichern", id="kwgibtsnicht", recherche={}))["ok"] is False
        assert (await dienst(hass, "recherche_speichern", id=wid, recherche="kaputt"))["ok"] is False

    asyncio.run(ablauf())


def test_meldung_ohne_link(hass: ha_attrappe.FakeHass) -> None:
    async def ablauf() -> None:
        await einrichten(hass)
        await dienst(hass, "einstellungen", einstellungen={"geraete": ["mobile_app_handy"]})
        r = await dienst(hass, "test")
        assert r["ok"] and r["gesendet_an"] == 1
        daten = hass.services.gefiltert("notify", "mobile_app_handy")[0]["data"]
        assert "clickAction" not in daten and "url" not in daten and daten["channel"] == "Kaufwünsche"
        await dienst(hass, "einstellungen", einstellungen={"melden": False})
        assert (await dienst(hass, "test"))["ok"] is False

    asyncio.run(ablauf())


def test_zeitplan(hass: ha_attrappe.FakeHass) -> None:
    async def ablauf() -> None:
        await einrichten(hass, {"link": "/kauf-wuensche/liste"})
        await dienst(hass, "einstellungen", einstellungen={"geraete": ["mobile_app_handy"]})
        wid = (await dienst(hass, "speichern", wunsch={"titel": "Rasentrimmer", "spaetestens": "2026-11-26"}))[
            "wunsch"
        ]["id"]
        angebot = {
            "shop": "Aldi",
            "titel": "Rasentrimmer",
            "preis": 39.99,
            "von": "2026-11-24",
            "bis": "2026-11-25",
            "sicher": True,
            "gut": True,
            "sicherheit": "gruen",
        }
        await dienst(hass, "recherche_speichern", id=wid, recherche={"angebote": [angebot]})
        hass.services.aufrufe.clear()
        # Sicherung 03:40 am nächsten Tag, danach morgens um 07:30 die Tagesmeldung
        ha_attrappe.UHR.stellen(ortszeit(24, 3, 40))
        await hass.uhrzeit(3, 40)
        assert os.path.exists(hass.config.path("kaufwuensche", "sicherung-2026-11-24.json"))
        await hass.uhrzeit(7, 30)
        meldungen = hass.services.gefiltert("notify")
        assert len(meldungen) == 1 and meldungen[0]["data"]["clickAction"] == f"/kauf-wuensche/liste?wunsch={wid}"
        zeilen = meldungen[0]["message"].split("\n")
        assert zeilen[0].startswith("⏰ Ab heute: Aldi") and zeilen[1].startswith("⏳ Spätestens Do 26.11. gebraucht")
        # nächster Morgen: letzter Tag des Angebots (die Frist kam schon); die Recherche ist seit über 36 h
        # nicht gelaufen → eigene Meldung ohne Wunsch-Link
        ha_attrappe.UHR.stellen(ortszeit(25, 7, 30))
        await hass.uhrzeit(7, 30)
        meldungen = hass.services.gefiltert("notify")
        assert len(meldungen) == 3 and meldungen[1]["message"].startswith("⌛ Letzter Tag: Aldi")
        assert meldungen[2]["message"] == (
            "Die Recherche ist noch nie gelaufen. Bitte die geplante Aufgabe „Kaufwünsche-Recherche“ in Claude prüfen."
        )
        assert meldungen[2]["data"]["clickAction"] == "/kauf-wuensche/liste"
        await hass.uhrzeit(7, 30)
        assert len(hass.services.gefiltert("notify")) == 3
        # Mitternacht: abgelaufenes Angebot fliegt raus
        ha_attrappe.UHR.stellen(ortszeit(26, 0, 2))
        await hass.uhrzeit(0, 2)
        assert (await dienst(hass, "liste"))["wuensche"][0]["recherche"]["angebote"] == []

    asyncio.run(ablauf())


def test_sicherungen_und_defekte_datei(hass: ha_attrappe.FakeHass) -> None:
    for tag in range(1, 17):
        datei_schreiben(
            hass,
            f"sicherung-2026-11-{tag:02d}.json",
            {"wuensche": [{"id": f"kwsich{tag:06d}", "titel": f"aus Sicherung {tag}"}]},
        )
    datei_schreiben(hass, "kaufwuensche.json", "{kaputt")

    async def ablauf() -> None:
        await einrichten(hass)
        assert [w["titel"] for w in (await dienst(hass, "liste"))["wuensche"]] == ["aus Sicherung 16"]
        namen = os.listdir(hass.config.path("kaufwuensche"))
        assert any(n.startswith("kaufwuensche.json.defekt-") for n in namen)
        await hass.uhrzeit(3, 40)
        sicherungen = sorted(n for n in os.listdir(hass.config.path("kaufwuensche")) if n.startswith("sicherung-"))
        assert len(sicherungen) == 14 and sicherungen[-1] == "sicherung-2026-11-23.json"

    asyncio.run(ablauf())


def test_lauf_und_papierkorb(hass: ha_attrappe.FakeHass) -> None:
    async def ablauf() -> None:
        await einrichten(hass)
        await dienst(hass, "lauf", text="Sofort-Lauf: 1 voll", geprueft=1, sofort=True)
        assert (await dienst(hass, "liste"))["lauf"] == {}
        await dienst(hass, "lauf", text="2 voll, 1 schnell", fehler="", geprueft="3")
        liste = await dienst(hass, "liste")
        assert liste["lauf"]["geprueft"] == 3 and liste["sofort"]["lauf"]["text"] == "Sofort-Lauf: 1 voll"
        assert sensor(hass).attributes["letzte_recherche"] == liste["lauf"]["stand"]
        wid = (await dienst(hass, "speichern", wunsch={"titel": "Weg damit"}))["wunsch"]["id"]
        assert (await dienst(hass, "loeschen", id=wid, von="Anna"))["ok"]
        assert (await dienst(hass, "liste"))["papierkorb"][0]["geloescht_von"] == "Anna"
        assert (await dienst(hass, "wiederherstellen", id=wid))["ok"]
        await dienst(hass, "loeschen", id=wid)
        assert await dienst(hass, "papierkorb_leeren") == {"ok": True, "geloescht": 1}
        r = await dienst(hass, "aktion", id=wid, aktion="gekauft")
        assert r["ok"] is False

    asyncio.run(ablauf())


def test_version_aendert_sich_bei_jedem_speichern(hass: ha_attrappe.FakeHass) -> None:
    async def ablauf() -> None:
        await einrichten(hass)
        vorher = sensor(hass).attributes["version"]
        await dienst(hass, "speichern", wunsch={"titel": "Neu"})
        assert sensor(hass).attributes["version"] == vorher + 1 and sensor(hass).state == "1"

    asyncio.run(ablauf())


def test_gekauft_schliesst_aufgaben_im_verbund(hass: ha_attrappe.FakeHass) -> None:
    """peBs-Verbund (ab 1.11.0): gekauft bzw. wieder aktiv geht mit den Schlüsseln aus „Weitergeben“ an die Zentrale."""
    async def ablauf() -> None:
        await einrichten(hass)
        gemeldet: list[dict] = []

        async def verbund_status(call: ha_attrappe.ServiceCall) -> dict:
            gemeldet.append(dict(call.data))
            return {"ok": True}

        hass.services.async_register("pebs_assistent", "verbund_status", verbund_status)
        wid = (await dienst(hass, "speichern", wunsch={"titel": "Muster-Staubsauger"}))["wunsch"]["id"]
        assert (await dienst(hass, "aktion", id=wid, aktion="gekauft", preis="99"))["ok"]
        await asyncio.gather(*hass.aufgaben)
        assert {m["status"] for m in gemeldet} == {"erledigt"} and len(gemeldet) == len(logik.VERBUND_TEILE)
        m = next(x for x in gemeldet if x["id"] == f"{wid}:empfehlung")
        assert m["herkunft"] == "kaufwuensche" and m["schluessel"] == logik.wg_schluessel(
            "peBs Kaufwünsche", f"{wid}:empfehlung")
        gemeldet.clear()
        assert (await dienst(hass, "aktion", id=wid, aktion="aktiv"))["ok"]
        await asyncio.gather(*hass.aufgaben)
        assert gemeldet and {m["status"] for m in gemeldet} == {"offen"}
        gemeldet.clear()
        assert (await dienst(hass, "aktion", id=wid, aktion="pausieren"))["ok"]
        await asyncio.gather(*hass.aufgaben)
        assert gemeldet == []  # pausieren meldet nichts

    asyncio.run(ablauf())

