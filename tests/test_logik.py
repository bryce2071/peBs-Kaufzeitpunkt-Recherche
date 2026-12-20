"""Reine Logik: Wünsche, Recherche-Ergebnis, Meldungen, Modus, Eingaben der Einrichtung."""

from __future__ import annotations

import base64
import datetime as dt

from conftest import ROUTINE, ROUTINE_URL, TOKEN, ortszeit

from custom_components.kaufwuensche import logik

JETZT = "2026-11-23T09:00:00+01:00"
HEUTE = "2026-11-23"


def _liste_mit(**wunsch: object) -> tuple[dict, dict]:
    d = logik._neu()
    r = logik._wunsch_speichern(d, {"titel": "Akku-Bohrschrauber", **wunsch}, "Anna", JETZT)
    assert r["ok"] and r["stufe"] == "neu"
    return d, r["wunsch"]


def test_standard_ohne_persoenliche_vorgaben() -> None:
    assert logik.STANDARD["geraete"] == []
    assert logik.STANDARD["region"] == ""
    assert logik.STANDARD["ausgeschlossen"] == ["eBay", "Kleinanzeigen"]
    neu = logik._neu()
    assert neu["einstellungen"]["melden_bei"]["lauf"] is True and neu["wuensche"] == []


def test_wunsch_anlegen_und_aendern() -> None:
    d, w = _liste_mit(menge="2", zielpreis="99,90", spaetestens="24.12.2026", ean="4006381333931")
    assert w["id"].startswith("kw") and w["menge"] == 2 and w["zielpreis"] == 99.9
    assert w["spaetestens"] == "2026-12-24" and w["recherche_angefordert"] == "voll"
    # Zielpreis ändern → schnelle Prüfung; Modell ändern → volle Recherche
    w2 = logik._wunsch_speichern(d, {"id": w["id"], "zielpreis": 89}, "Anna", JETZT)
    assert w2["stufe"] == "schnell"
    w3 = logik._wunsch_speichern(d, {"id": w["id"], "modell": "GSR 18V-55"}, "Anna", JETZT)
    assert w3["stufe"] == "voll" and w3["wunsch"]["recherche_angefordert"] == "voll"
    assert logik._wunsch_speichern(d, {"id": "kwgibtsnicht"}, "", JETZT)["ok"] is False
    assert logik._wunsch_speichern(d, {"titel": "  "}, "", JETZT)["fehler"] == "Bitte eine Bezeichnung eingeben."


def test_ean_pruefziffer_und_automatische_ean() -> None:
    assert logik._ean_ok("4006381333931") and not logik._ean_ok("4006381333932")
    d, w = _liste_mit()
    r = logik._wunsch_speichern(d, {"id": w["id"], "ean": "1234567890123"}, "", JETZT)
    assert r["hinweise"] == ["Die EAN scheint nicht zu stimmen (Prüfziffer) – bitte prüfen."]
    # ohne eigene EAN trägt eine eindeutige Recherche sie ein …
    w = logik._wunsch_speichern(d, {"id": w["id"], "ean": ""}, "", JETZT)["wunsch"]
    w["recherche"] = {"produkt": {"ean": "4006381333931", "sicher": True}}
    assert logik._ean_eintragen(w) == "4006381333931" and w["ean_auto"] is True
    # … und geänderte Modellangaben leeren sie wieder (neu suchen)
    r = logik._wunsch_speichern(d, {"id": w["id"], "modell": "Neu"}, "", JETZT)
    assert r["wunsch"]["ean"] == "" and r["wunsch"]["ean_auto"] is False and r["stufe"] == "voll"


def test_aktionen_und_papierkorb() -> None:
    d, w = _liste_mit()
    assert logik._aktion(d, w["id"], "gekauft", "129,90", "Shop A", "", "Anna", JETZT, HEUTE)["ok"]
    assert w["status"] == "gekauft" and w["gekauft"] == {"am": HEUTE, "preis": 129.9, "shop": "Shop A", "von": "Anna"}
    assert logik._aktion(d, w["id"], "aktiv", None, "", "", "", JETZT, HEUTE)["ok"]
    assert w["status"] == "aktiv" and "gekauft" not in w and w["gekauft_frueher"]["preis"] == 129.9
    assert logik._aktion(d, w["id"], "quatsch", None, "", "", "", JETZT, HEUTE)["ok"] is False
    assert logik._loeschen(d, w["id"], "Anna", JETZT)["ok"] and d["papierkorb"][0]["id"] == w["id"]
    assert logik._wiederherstellen(d, w["id"])["ok"] and d["wuensche"][0]["id"] == w["id"]


def _ergebnis() -> dict:
    return {
        "kategorie": "Werkzeug & Baumarkt",
        "empfehlung": {"aktion": "jetzt", "titel": "Guter Preis"},
        "preise": [
            {"shop": "eBay", "preis": 50, "sicherheit": "gruen", "url": "https://www.ebay.de/itm/1"},
            {"shop": "Fakeshop", "preis": 40, "sicherheit": "rot", "grund": "Warnung"},
            {"shop": "Baumarkt", "preis": 120, "versand": 0, "sicherheit": "gruen"},
            {"shop": "Marktplatz", "preis": 110, "versand": 4.9, "sicherheit": "gelb"},
            {"shop": "Ähnlich", "preis": 80, "sicherheit": "gruen", "exakt": False},
        ],
        "angebote": [
            {
                "shop": "Aldi",
                "titel": "Akkuschrauber",
                "preis": 79,
                "von": "2026-11-27",
                "sicher": True,
                "gut": True,
                "sicherheit": "gruen",
            },
            {
                "shop": "Lidl",
                "titel": "Vermutung",
                "preis": 70,
                "von": "2026-12-01",
                "sicher": False,
                "sicherheit": "gruen",
            },
            {
                "shop": "Alt",
                "titel": "vorbei",
                "preis": 60,
                "von": "2026-11-01",
                "bis": "2026-11-10",
                "sicherheit": "gruen",
            },
        ],
        "quellen": [{"titel": "eBay", "url": "https://www.ebay.de/x"}, {"url": "https://example.org/test"}],
    }


def test_recherche_filtert_shops_und_findet_besten_preis() -> None:
    d, w = _liste_mit(zielpreis=115)
    neu, info = logik._recherche_sauber(_ergebnis(), d["einstellungen"], None, "voll", w, HEUTE, JETZT)
    shops = [p["shop"] for p in neu["preise"]]
    assert shops == ["Baumarkt", "Marktplatz"]  # eBay ausgeschlossen, rot ausgeblendet, Vergleichbares nicht erlaubt
    assert info == {
        "ausgeschlossen": 1,
        "unsicher": 1,
        "vergleichbar_entfernt": 1,
        "abgelaufen": 1,
        "unsicher_angekuendigt": 1,
        "preise": 2,
        "angebote": 1,
    }
    assert neu["ausgeblendet"] == [{"shop": "Fakeshop", "grund": "Warnung"}]
    assert neu["quellen"] == [{"titel": "example.org", "url": "https://example.org/test"}]
    assert neu["angebote"][0]["art"] == "angekuendigt"
    bester = logik._bester(neu, w, d["einstellungen"], HEUTE)
    assert bester["shop"] == "Baumarkt" and bester["vorsicht"] is False
    # Meldungen: „jetzt kaufen“ und angekündigtes gutes Angebot, jede nur einmal
    zeilen, keys = logik._meldungen(w, None, neu, d["einstellungen"], HEUTE)
    assert zeilen[0].startswith("🟢 Jetzt kaufen: 120,00 € bei Baumarkt") and zeilen[1].startswith("📅 Ab Fr 27.11.")
    logik._gemeldet_merken(w, keys, HEUTE)
    assert logik._meldungen(w, None, neu, d["einstellungen"], HEUTE)[0] == []


def test_morgens_angebotsstart_frist_und_aufraeumen() -> None:
    d, w = _liste_mit(spaetestens="2026-11-26")
    w["recherche"] = {
        "angebote": [
            {
                "shop": "Aldi",
                "titel": "Akkuschrauber",
                "preis": 79.0,
                "versand": 0.0,
                "gesamt": 79.0,
                "von": HEUTE,
                "gut": True,
                "sicherheit": "gruen",
                "exakt": True,
            }
        ]
    }
    zeilen, keys = logik._tages_meldungen(w, d["einstellungen"], HEUTE)
    assert zeilen[0].startswith("⏰ Ab heute: Aldi") and zeilen[1].startswith("⏳ Spätestens Do 26.11. gebraucht")
    logik._gemeldet_merken(w, keys, HEUTE)
    assert logik._tages_meldungen(w, d["einstellungen"], HEUTE) == ([], [])
    # abgelaufenes Angebot und alter Papierkorb fliegen raus
    w["recherche"]["angebote"][0]["bis"] = "2026-11-22"
    d["papierkorb"].append({"id": "kwalt000001", "geloescht": "2026-10-01T10:00:00+02:00"})
    assert logik._aufraeumen(d, HEUTE, JETZT) == 2
    assert w["recherche"]["angebote"] == [] and d["papierkorb"] == []


def test_modus_und_liste_fuer_recherche() -> None:
    d, w = _liste_mit()
    jetzt = ortszeit(23, 9)
    assert logik._modus(w, jetzt) == ("voll", "neu")
    w["recherche"] = {"stand": "2026-11-22T19:40:00+01:00", "voll_stand": "2026-11-20T05:40:00+01:00"}
    w["recherche_angefordert"] = None
    assert logik._modus(w, jetzt) == ("keiner", "heute schon geprüft")
    w["recherche"]["stand"] = "2026-11-22T05:40:00+01:00"
    assert logik._modus(w, jetzt) == ("schnell", "tägliche Prüfung")
    # laufender Sofort-Lauf: planmäßige Liste überspringt den Wunsch, die Sofort-Liste nicht
    w["sofort"] = {"gestartet": "2026-11-23T08:50:00+01:00"}
    planmaessig = logik._fuer_recherche(d, jetzt)
    assert planmaessig["wuensche"][0]["modus"] == "keiner" and planmaessig["sofort"] is False
    sofort = logik._fuer_recherche(d, jetzt, [w["id"]])
    assert sofort["wuensche"][0]["modus"] == "schnell" and sofort["sofort"] is True
    assert planmaessig["region"] == "" and planmaessig["wochentag"] == "Montag"


def test_zusammenfassung_fuer_den_sensor() -> None:
    d, w = _liste_mit()
    w["recherche"] = {
        "empfehlung": {"aktion": "jetzt"},
        "referenz": {"mittel_12m": 150},
        "angebote": [{"shop": "Lidl", "titel": "X", "preis": 1, "von": "2026-11-30", "sicherheit": "gruen"}],
    }
    w["recherche_angefordert"] = None
    gekauft = dict(w, id="kwgekauft01", status="gekauft", gekauft={"am": HEUTE, "preis": 120})
    d["wuensche"].append(gekauft)
    z = logik._zusammenfassung(d, HEUTE, JETZT)
    assert z["aktiv"] == 1
    assert z["attrs"]["jetzt_kaufen"] == 1 and z["attrs"]["mit_ankuendigung"] == 1
    assert z["attrs"]["naechstes_angebot"] == "Lidl ab Mo 30.11.: X" and z["attrs"]["gespart_jahr"] == 30.0


def test_routine_token_und_ids() -> None:
    assert logik._routine_url(ROUTINE) == ROUTINE_URL
    assert logik._routine_url(ROUTINE_URL) == ROUTINE_URL
    assert logik.routine_eingabe(f"https://claude.ai/code/routines/{ROUTINE}") == ROUTINE_URL
    assert logik.routine_eingabe("") == "" and logik.routine_eingabe("trig_kurz") is None
    assert logik.routine_eingabe("https://example.org/trig_x") is None
    assert logik._token_sauber(TOKEN) == TOKEN and logik._token_sauber("sk-ant-zu kurz") is None
    assert logik._ids_sauber("kwabc123, KWDEF456 ; quatsch kwabc123") == ["kwabc123", "kwdef456"]
    assert logik._ids_sauber(None) is None


def test_plan_und_link() -> None:
    assert logik.plan_liste("19:37, 5.37 05:37") == ["05:37", "19:37"]
    assert logik.plan_liste("") == [] and logik.plan_liste("25:00") is None
    assert logik.link_sauber("/kauf-wuensche/liste") == "/kauf-wuensche/liste"
    assert logik.link_sauber("") == ""
    for falsch in ("https://example.org", "//boese.example", "/mit leerzeichen", "kauf-wuensche"):
        assert logik.link_sauber(falsch) is None


def test_einmalschluessel() -> None:
    kennung, block = logik.neuer_schluessel(512)
    pad = base64.b64decode(block)
    geheim = base64.b64encode(bytes(a ^ b for a, b in zip(TOKEN.encode(), pad, strict=False))).decode()
    assert len(kennung) == 24 and logik.entschluesseln(geheim, block) == TOKEN
    assert logik.entschluesseln("kein base64!", block) == ""
    assert logik.entschluesseln(base64.b64encode(b"x" * 600).decode(), block) == ""


def test_parse_und_zeit() -> None:
    assert logik._parse("2026-11-23T09:00:00+01:00") == dt.datetime(2026, 11, 23, 8, 0, tzinfo=dt.UTC)
    assert logik._parse("kaputt") is None
    assert logik._eur(1234.5) == "1.234,50 €" and logik._tag("2026-11-23") == "Mo 23.11."


def test_verbund_schluessel_wie_in_der_karte() -> None:
    # gleicher Schlüssel wie PebsWeitergeben.schluessel (Wert aus dem peBs Assistenten)
    assert logik.wg_schluessel("peBs Kontoauszüge", "hinweis:neu:777e94a5") == "w1hgpxyn"
    # Angebote wie `${a.preis}` in JavaScript: ganze Zahlen ohne „.0“
    w = {"id": "w1", "titel": "Muster", "status": "gekauft",
         "recherche": {"angebote": [{"shop": "Musterladen", "preis": 199.0, "von": "2026-12-01"},
                                    {"shop": "Beispielshop", "preis": 189.99}]}}
    ids = [i for i, _ in logik.verbund_schluessel(w)]
    assert "w1:angebot:Musterladen|199|2026-12-01|" in ids and "w1:angebot:Beispielshop|189.99||" in ids
    assert len(logik.verbund_meldungen(w, "aktiv")) == len(ids)
    assert logik.verbund_meldungen(w, "gekauft") == []
    assert logik.verbund_meldungen({**w, "status": "pausiert"}, "aktiv") == []

