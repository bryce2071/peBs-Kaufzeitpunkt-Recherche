"""Reine Logik der Kaufwünsche (ohne Home Assistant).

Die Funktionen sind 1:1 aus der früheren Pyscript-Fassung übernommen – mit denselben Namen, damit Verhalten
und Dateiformat gleich bleiben. Neu sind nur die Hilfen am Ende (Eingaben der Einrichtung, Einmalschlüssel).

- Wünsche anlegen, ändern, löschen, wiederherstellen; Aktionen (gekauft, pausieren, neu recherchieren …).
- Recherche-Ergebnis prüfen: ausgeschlossene Shops (z. B. eBay) und Shops mit Einschätzung „rot“ fliegen raus,
  vergleichbare Artikel nur, wenn erlaubt; bester Preis, eigener Preisverlauf, EAN automatisch eintragen.
- Meldungen nach einer Recherche und morgens (Angebotsstart, letzter Tag, Frist, ausgefallene Recherche).
- Liste für die Recherche (Modus voll, schnell oder keiner) und Zusammenfassung für den Sensor.
"""

from __future__ import annotations

import base64
import datetime
import re
import secrets

SOFORT_LAUFZEIT_MIN = 30   # so lange gilt ein gestarteter Sofort-Lauf als „läuft“ (danach übernimmt der Zeitplan)
VOLL_NACH_TAGEN = 7
SCHNELL_NACH_STUNDEN = 18
PAPIERKORB_TAGE = 30
VERLAUF_MAX = 400
WARENGRUPPEN = ["Smart Home", "Elektronik & Computer", "Haushalt & Wohnen", "Werkzeug & Baumarkt", "Garten & Pool",
                "Auto & Mobilität", "Kleidung & Schuhe", "Drogerie & Gesundheit", "Lebensmittel & Getränke",
                "Medien & Software", "Freizeit, Sport & Spiel", "Büro & Schreibwaren", "Aquaristik & Tierbedarf",
                "Sonstiges"]
AKTIONEN = ["jetzt", "angebot", "warten", "unklar"]
STATUS = ["aktiv", "pausiert", "gekauft"]
MELDEARTEN = ["jetzt", "angebot", "angekuendigt", "start", "zielpreis", "frist", "lauf"]
WOCHENTAGE = ["Montag", "Dienstag", "Mittwoch", "Donnerstag", "Freitag", "Samstag", "Sonntag"]
WT_KURZ = ["Mo", "Di", "Mi", "Do", "Fr", "Sa", "So"]
STANDARD = {
    "ausgeschlossen": ["eBay", "Kleinanzeigen"],
    "gelbe_zeigen": True,
    "melden": True,
    "geraete": [],
    "whatsapp": False,
    "whatsapp_nummer": "",
    "melden_bei": {"jetzt": True, "angebot": True, "angekuendigt": True, "start": True, "zielpreis": True,
                   "frist": True, "lauf": True},
    "region": "",
    "gekaufte_behalten_tage": 365,
    "sofort_neue": True,
}


# ---------------------------------------------------------------- Hilfen (nativ)

def _jetzt():
    from homeassistant.util import dt as dt_util
    return dt_util.now()


def _iso(dt=None):
    return (dt or _jetzt()).isoformat(timespec="seconds")


def _heute():
    return _jetzt().date().isoformat()


def _parse(s):
    try:
        d = datetime.datetime.fromisoformat(str(s))
        return d if d.tzinfo else d.astimezone()
    except Exception:
        return None


def _txt(s, n=200):
    if s is None or isinstance(s, (dict, list)):
        return ""
    s = re.sub(r"[\x00-\x1f\x7f]", " ", str(s))
    return " ".join(s.split())[:n]


def _langtext(s, n=1000):
    if s is None or isinstance(s, (dict, list)):
        return ""
    s = re.sub(r"[\x00-\x09\x0b-\x1f\x7f]", " ", str(s).replace("\r\n", "\n").replace("\r", "\n"))
    zeilen = [" ".join(z.split()) for z in s.split("\n")]
    s = re.sub(r"\n{3,}", "\n\n", "\n".join(zeilen)).strip()
    return s[:n]


def _zahl(x, nachkomma=2, minimum=None, maximum=None):
    if x is None or x == "" or isinstance(x, bool):
        return None
    try:
        if isinstance(x, str):
            t = x.strip().replace("€", "").replace("EUR", "").replace(" ", "").replace(" ", "")
            if "," in t and "." in t:
                t = t.replace(".", "").replace(",", ".")
            elif "," in t:
                t = t.replace(",", ".")
            v = float(t)
        else:
            v = float(x)
    except Exception:
        return None
    if v != v or v in (float("inf"), float("-inf")):
        return None
    if minimum is not None and v < minimum:
        return None
    if maximum is not None and v > maximum:
        return None
    return round(v, nachkomma) if nachkomma > 0 else int(round(v))


def _datum(x):
    s = str(x or "").strip()
    m = re.match(r"^(\d{4})-(\d{2})-(\d{2})", s)
    if m:
        s = m.group(0)
    else:
        m = re.match(r"^(\d{1,2})\.(\d{1,2})\.(\d{4})$", s)
        if not m:
            return None
        s = "%04d-%02d-%02d" % (int(m.group(3)), int(m.group(2)), int(m.group(1)))
    try:
        datetime.date.fromisoformat(s)
    except Exception:
        return None
    return s


def _url(x):
    s = str(x or "").strip()
    if len(s) > 800 or not re.match(r"^https?://[^\s<>\"'`\\]+$", s, re.I):
        return ""
    return s


def _domain(url):
    m = re.match(r"^https?://([^/:?#]+)", str(url or ""), re.I)
    return m.group(1).lower() if m else ""


def _schluessel(s):
    return re.sub(r"[^a-z0-9äöüß]", "", str(s or "").lower())


def _ausgeschlossen(eintrag, liste):
    """True, wenn Shop-Name oder Domain der URL einen ausgeschlossenen Shop enthält (z. B. eBay)."""
    shop = _schluessel(eintrag.get("shop"))
    dom = _schluessel(_domain(eintrag.get("url")))
    for a in liste or []:
        k = _schluessel(a)
        if k and (k in shop or k in dom):
            return True
    return False


def _ean_ok(e):
    if not re.match(r"^(\d{8}|\d{12,14})$", str(e or "")):
        return False
    z = [int(c) for c in e]
    summe = 0
    for i, ziffer in enumerate(reversed(z[:-1])):
        summe += ziffer * (3 if i % 2 == 0 else 1)
    return (10 - summe % 10) % 10 == z[-1]


def _neue_id():
    import random
    import time
    zeichen = "0123456789abcdefghijklmnopqrstuvwxyz"
    n = int(time.time() * 1000)
    s = ""
    while n:
        s = zeichen[n % 36] + s
        n //= 36
    return "kw" + s + "".join([random.choice(zeichen) for _ in range(3)])


def _eur(x):
    if x is None:
        return "?"
    s = "{:,.2f}".format(float(x)).replace(",", "X").replace(".", ",").replace("X", ".")
    return s + " €"


def _tag(iso):
    try:
        d = datetime.date.fromisoformat(str(iso)[:10])
        return WT_KURZ[d.weekday()] + " " + d.strftime("%d.%m.")
    except Exception:
        return str(iso or "")


def _kopie(x):
    import json
    return json.loads(json.dumps(x))


def _json_text(d):
    import json
    return json.dumps(d, ensure_ascii=False, separators=(",", ":"))


# ---------------------------------------------------------------- Datenmodell (nativ)

def _neu():
    return {"version": 1, "wuensche": [], "papierkorb": [], "einstellungen": _kopie(STANDARD), "lauf": {},
            "gemeldet": {}, "sofort": {}}


def _einst_sauber(e, alt):
    n = _kopie(alt)
    for k, v in STANDARD.items():
        if k not in n:
            n[k] = _kopie(v)
    for k in MELDEARTEN:
        n["melden_bei"].setdefault(k, True)
    if not isinstance(e, dict):
        return n
    if "ausgeschlossen" in e:
        v = e.get("ausgeschlossen")
        if isinstance(v, str):
            v = re.split(r"[,;\n]", v)
        n["ausgeschlossen"] = [x for x in [_txt(s, 40) for s in (v or [])] if x][:30]
    for k in ("gelbe_zeigen", "melden", "whatsapp", "sofort_neue"):
        if k in e:
            n[k] = bool(e.get(k))
    if "geraete" in e:
        v = e.get("geraete") or []
        if isinstance(v, str):
            v = re.split(r"[,;\s]+", v)
        n["geraete"] = [g for g in [re.sub(r"[^a-z0-9_]", "", str(x).lower().replace("notify.", "")) for x in v] if g][:10]
    if "whatsapp_nummer" in e:
        nr = re.sub(r"\D", "", str(e.get("whatsapp_nummer") or ""))
        if nr.startswith("00"):
            nr = nr[2:]
        elif nr.startswith("0"):
            nr = "49" + nr[1:]
        n["whatsapp_nummer"] = nr[:16]
    if isinstance(e.get("melden_bei"), dict):
        for k in MELDEARTEN:
            if k in e["melden_bei"]:
                n["melden_bei"][k] = bool(e["melden_bei"][k])
    if "region" in e:
        n["region"] = _txt(e.get("region"), 120)
    if "gekaufte_behalten_tage" in e:
        t = _zahl(e.get("gekaufte_behalten_tage"), 0, 7, 3650)
        if t is not None:
            n["gekaufte_behalten_tage"] = t
    return n


def _normalisieren(d):
    n = _neu()
    if not isinstance(d, dict):
        return n
    n["wuensche"] = [w for w in (d.get("wuensche") or []) if isinstance(w, dict) and w.get("id")]
    n["papierkorb"] = [w for w in (d.get("papierkorb") or []) if isinstance(w, dict) and w.get("id")]
    n["einstellungen"] = _einst_sauber({}, d.get("einstellungen") or {})
    n["lauf"] = d.get("lauf") if isinstance(d.get("lauf"), dict) else {}
    n["gemeldet"] = d.get("gemeldet") if isinstance(d.get("gemeldet"), dict) else {}
    n["sofort"] = d.get("sofort") if isinstance(d.get("sofort"), dict) else {}
    for w in n["wuensche"] + n["papierkorb"]:
        w.setdefault("status", "aktiv")
        w.setdefault("menge", 1)
        w.setdefault("alternativen", False)
        w.setdefault("verlauf", [])
        w.setdefault("gemeldet", {})
        w.setdefault("recherche", None)
        w.setdefault("recherche_angefordert", None)
    return n


IDENT_VOLL = ["titel", "hersteller", "marke", "modell", "modellnummer", "ean", "alternativen", "link"]
IDENT_MODELL = ["titel", "hersteller", "marke", "modell", "modellnummer"]
IDENT_SCHNELL = ["zielpreis", "spaetestens", "menge"]


def _wunsch_sauber(w, alt):
    n = _kopie(alt) if alt else {}
    for k, lim in (("titel", 120), ("hersteller", 80), ("marke", 80), ("modell", 120), ("modellnummer", 80)):
        if k in w:
            n[k] = _txt(w.get(k), lim)
    if "notiz" in w:
        n["notiz"] = _langtext(w.get("notiz"), 1000)
    if "ean" in w:
        n["ean"] = re.sub(r"\D", "", str(w.get("ean") or ""))[:14]
    n.pop("asin", None)
    if "menge" in w:
        m = _zahl(w.get("menge"), 0, 1, 9999)
        n["menge"] = m if m else 1
    if "zielpreis" in w:
        n["zielpreis"] = _zahl(w.get("zielpreis"), 2, 0.01, 10000000)
    if "spaetestens" in w:
        n["spaetestens"] = _datum(w.get("spaetestens"))
    if "alternativen" in w:
        n["alternativen"] = bool(w.get("alternativen"))
    if "kategorie" in w:
        n["kategorie"] = w.get("kategorie") if w.get("kategorie") in WARENGRUPPEN else ""
    if "link" in w:
        n["link"] = _url(w.get("link"))
    for k, v in (("titel", ""), ("hersteller", ""), ("marke", ""), ("modell", ""), ("modellnummer", ""), ("ean", ""),
                 ("menge", 1), ("zielpreis", None), ("spaetestens", None), ("alternativen", False),
                 ("kategorie", ""), ("link", ""), ("notiz", "")):
        n.setdefault(k, v)
    return n


def _ident_geaendert(alt, neu):
    for k in IDENT_VOLL:
        if (alt.get(k) or "") != (neu.get(k) or ""):
            return "voll"
    for k in IDENT_SCHNELL:
        if alt.get(k) != neu.get(k):
            return "schnell"
    return ""


def _finden(d, wid):
    for w in d["wuensche"]:
        if w.get("id") == wid:
            return w
    return None


def _wunsch_speichern(d, w, von, jetzt):
    wid = str(w.get("id") or "")
    alt = None
    if wid:
        alt = _finden(d, wid)
        if alt is None:
            return {"ok": False, "fehler": "Diesen Wunsch gibt es nicht (mehr)."}
    neu = _wunsch_sauber(w, alt)
    if not neu.get("titel"):
        return {"ok": False, "fehler": "Bitte eine Bezeichnung eingeben."}
    hinweise = []
    if neu.get("ean") and not _ean_ok(neu["ean"]):
        hinweise.append("Die EAN scheint nicht zu stimmen (Prüfziffer) – bitte prüfen.")
    if alt is not None and alt.get("ean_auto"):
        if neu.get("ean") != alt.get("ean"):
            neu["ean_auto"] = False
        elif [k for k in IDENT_MODELL if (alt.get(k) or "") != (neu.get(k) or "")]:
            neu["ean"] = ""
            neu["ean_auto"] = False
    if alt is None:
        stufe = "neu"
        neu.update({"id": _neue_id(), "status": "aktiv", "erstellt": jetzt, "erstellt_von": von, "recherche": None,
                    "recherche_angefordert": "voll", "verlauf": [], "gemeldet": {}})
        d["wuensche"].insert(0, neu)
    else:
        stufe = _ident_geaendert(alt, neu)
        if stufe == "voll":
            neu["recherche_angefordert"] = "voll"
        elif stufe == "schnell" and neu.get("recherche_angefordert") != "voll":
            neu["recherche_angefordert"] = "schnell"
        d["wuensche"][d["wuensche"].index(alt)] = neu
    neu["geaendert"] = jetzt
    neu["geaendert_von"] = von
    return {"ok": True, "wunsch": neu, "hinweise": hinweise, "stufe": stufe}


def _aktion(d, wid, aktion, preis, shop, datum, von, jetzt, heute):
    w = _finden(d, wid)
    if w is None:
        return {"ok": False, "fehler": "Diesen Wunsch gibt es nicht (mehr)."}
    a = str(aktion or "").lower()
    if a == "gekauft":
        w["status"] = "gekauft"
        w["gekauft"] = {"am": _datum(datum) or heute, "preis": _zahl(preis, 2, 0, 10000000), "shop": _txt(shop, 60),
                        "von": von}
    elif a in ("aktiv", "fortsetzen", "wieder_aktiv"):
        if w.get("status") == "gekauft":
            w["gekauft_frueher"] = w.get("gekauft")
            w.pop("gekauft", None)
        w["status"] = "aktiv"
        r = w.get("recherche") or {}
        st = _parse(r.get("stand"))
        if st is None or (_parse(jetzt) - st).days >= 1:
            w["recherche_angefordert"] = w.get("recherche_angefordert") or "schnell"
    elif a == "pausieren":
        w["status"] = "pausiert"
    elif a == "recherche":
        w["recherche_angefordert"] = "voll"
    elif a == "ids_uebernehmen":
        p = (w.get("recherche") or {}).get("produkt") or {}
        neu = 0
        for k in ("hersteller", "marke", "modell", "modellnummer", "ean"):
            if p.get(k) and not w.get(k):
                w[k] = p[k]
                neu += 1
                if k == "ean":
                    w["ean_auto"] = False
        kat = (w.get("recherche") or {}).get("kategorie")
        if kat and not w.get("kategorie"):
            w["kategorie"] = kat
        if not neu:
            return {"ok": True, "wunsch": w, "hinweise": ["Nichts zu übernehmen – die Felder sind schon ausgefüllt."]}
    else:
        return {"ok": False, "fehler": "Unbekannte Aktion: " + a}
    w["geaendert"] = jetzt
    w["geaendert_von"] = von
    return {"ok": True, "wunsch": w}


def _loeschen(d, wid, von, jetzt):
    w = _finden(d, wid)
    if w is None:
        return {"ok": False, "fehler": "Diesen Wunsch gibt es nicht (mehr)."}
    d["wuensche"].remove(w)
    w["geloescht"] = jetzt
    w["geloescht_von"] = von
    d["papierkorb"].insert(0, w)
    return {"ok": True}


def _wiederherstellen(d, wid):
    for w in d["papierkorb"]:
        if w.get("id") == wid:
            d["papierkorb"].remove(w)
            w.pop("geloescht", None)
            w.pop("geloescht_von", None)
            d["wuensche"].insert(0, w)
            return {"ok": True, "wunsch": w}
    return {"ok": False, "fehler": "Nicht (mehr) im Papierkorb."}


# ---------------------------------------------------------------- Recherche-Ergebnis (nativ)

def _sicherheit(x):
    s = str(x or "").lower().strip()
    if s.startswith("gr") or s == "green":
        return "gruen"
    if s.startswith("r") or s == "red":
        return "rot"
    return "gelb"


def _zwoelf(liste, lo, hi):
    if not isinstance(liste, list) or len(liste) != 12:
        return None
    aus = []
    for x in liste:
        v = _zahl(x, 0, lo, hi)
        if v is None:
            return None
        aus.append(v)
    return aus


def _monate(liste):
    aus = []
    for x in (liste if isinstance(liste, list) else [])[:6]:
        v = _zahl(x, 0, 1, 12)
        if v is not None and v not in aus:
            aus.append(v)
    return aus


def _prozent(x):
    return _zahl(x, 0, 0, 100)


def _art(a, heute):
    if a.get("bis") and a["bis"] < heute:
        return "abgelaufen"
    if a.get("von") and a["von"] > heute:
        return "angekuendigt"
    return "aktuell"


def _preis_eintrag(x):
    preis = _zahl(x.get("preis"), 2, 0, 10000000)
    shop = _txt(x.get("shop"), 60)
    if preis is None or not shop:
        return None
    versand = _zahl(x.get("versand"), 2, 0, 100000)
    return {"shop": shop, "preis": preis, "versand": versand if versand is not None else 0.0,
            "versand_unbekannt": versand is None, "gesamt": round(preis + (versand or 0), 2),
            "lieferbar": _txt(x.get("lieferbar"), 60), "sicherheit": _sicherheit(x.get("sicherheit")),
            "grund": _txt(x.get("grund"), 220), "url": _url(x.get("url")), "exakt": x.get("exakt") is not False,
            "hinweis": _txt(x.get("hinweis"), 220)}


def _angebot_eintrag(x):
    e = _preis_eintrag(x)
    if e is None:
        return None
    e.pop("lieferbar", None)
    e.update({"titel": _txt(x.get("titel"), 140), "von": _datum(x.get("von")), "bis": _datum(x.get("bis")),
              "sicher": x.get("sicher") is not False, "gut": bool(x.get("gut"))})
    return e


def _recherche_sauber(r, einst, alt_r, modus, w, heute, jetzt):
    alt_r = alt_r or {}
    aus_liste = einst.get("ausgeschlossen") or []
    voll = modus == "voll"
    neu = {"stand": jetzt, "voll_stand": jetzt if voll else (alt_r.get("voll_stand") or jetzt), "modus": modus}
    info = {"ausgeschlossen": 0, "unsicher": 0, "vergleichbar_entfernt": 0, "abgelaufen": 0,
            "unsicher_angekuendigt": 0, "preise": 0, "angebote": 0}

    p = r.get("produkt")
    if isinstance(p, dict):
        neu["produkt"] = {"name": _txt(p.get("name"), 160), "hersteller": _txt(p.get("hersteller"), 80),
                          "marke": _txt(p.get("marke"), 80), "modell": _txt(p.get("modell"), 120),
                          "modellnummer": _txt(p.get("modellnummer"), 80),
                          "ean": re.sub(r"\D", "", str(p.get("ean") or ""))[:14],
                          "sicher": bool(p.get("sicher")), "hinweis": _txt(p.get("hinweis"), 300)}
    elif alt_r.get("produkt"):
        neu["produkt"] = alt_r["produkt"]

    k = r.get("kategorie")
    neu["kategorie"] = k if k in WARENGRUPPEN else (alt_r.get("kategorie") or "")

    ref = r.get("referenz")
    if isinstance(ref, dict):
        neu["referenz"] = {"uvp": _zahl(ref.get("uvp"), 2, 0, 10000000),
                           "mittel_12m": _zahl(ref.get("mittel_12m"), 2, 0, 10000000),
                           "tief_12m": _zahl(ref.get("tief_12m"), 2, 0, 10000000),
                           "tief_datum": _datum(ref.get("tief_datum")), "quelle": _txt(ref.get("quelle"), 120)}
    elif alt_r.get("referenz"):
        neu["referenz"] = alt_r["referenz"]

    zv = _zahl(r.get("zielpreis_vorschlag"), 2, 0.01, 10000000)
    neu["zielpreis_vorschlag"] = zv if zv is not None else alt_r.get("zielpreis_vorschlag")

    e = r.get("empfehlung")
    if isinstance(e, dict):
        akt = str(e.get("aktion") or "").lower().strip()
        neu["empfehlung"] = {"aktion": akt if akt in AKTIONEN else "unklar", "bis": _datum(e.get("bis")),
                             "titel": _txt(e.get("titel"), 90), "text": _langtext(e.get("text"), 900)}
    elif alt_r.get("empfehlung"):
        neu["empfehlung"] = alt_r["empfehlung"]

    s = r.get("saison")
    if isinstance(s, dict):
        neu["saison"] = {"index": _zwoelf(s.get("index"), 0, 300), "beste_monate": _monate(s.get("beste_monate")),
                         "text": _langtext(s.get("text"), 900), "basis": _txt(s.get("basis"), 300)}
    elif alt_r.get("saison"):
        neu["saison"] = alt_r["saison"]

    wa = r.get("wahrscheinlichkeit")
    if isinstance(wa, dict):
        anl = wa.get("anlaesse") if isinstance(wa.get("anlaesse"), list) else []
        neu["wahrscheinlichkeit"] = {"monate": _zwoelf(wa.get("monate"), 0, 100), "tage_30": _prozent(wa.get("tage_30")),
                                     "tage_90": _prozent(wa.get("tage_90")), "rabatt": _txt(wa.get("rabatt"), 40),
                                     "anlaesse": [x for x in [_txt(a, 70) for a in anl[:8]] if x],
                                     "text": _langtext(wa.get("text"), 900), "basis": _txt(wa.get("basis"), 300)}
    elif alt_r.get("wahrscheinlichkeit"):
        neu["wahrscheinlichkeit"] = alt_r["wahrscheinlichkeit"]

    ausg = []
    for x in (r.get("ausgeblendet") if isinstance(r.get("ausgeblendet"), list) else [])[:20]:
        if isinstance(x, dict) and _txt(x.get("shop"), 60):
            e2 = {"shop": _txt(x.get("shop"), 60), "grund": _txt(x.get("grund"), 220) or "unsicherer Shop"}
            if _ausgeschlossen(e2, aus_liste):
                info["ausgeschlossen"] += 1
            else:
                ausg.append(e2)

    def pruefen(e2):
        if _ausgeschlossen(e2, aus_liste):
            info["ausgeschlossen"] += 1
            return False
        if e2["sicherheit"] == "rot":
            info["unsicher"] += 1
            ausg.append({"shop": e2["shop"], "grund": e2.get("grund") or "unsicherer Shop"})
            return False
        if not e2["exakt"] and not w.get("alternativen"):
            info["vergleichbar_entfernt"] += 1
            return False
        return True

    if isinstance(r.get("preise"), list):
        preise = []
        for x in r["preise"][:40]:
            e2 = _preis_eintrag(x) if isinstance(x, dict) else None
            if e2 is not None and pruefen(e2):
                preise.append(e2)
        menge = w.get("menge") or 1
        preise.sort(key=lambda z: (0 if z["exakt"] else 1, 0 if z["sicherheit"] == "gruen" else 1,
                                   z["preis"] * menge + (z.get("versand") or 0)))
        neu["preise"] = preise[:20]
        neu["preise_stand"] = jetzt
    else:
        neu["preise"] = alt_r.get("preise") or []
        neu["preise_stand"] = alt_r.get("preise_stand") or alt_r.get("stand")
    info["preise"] = len(neu["preise"])

    if isinstance(r.get("angebote"), list):
        ang = []
        for x in r["angebote"][:40]:
            e2 = _angebot_eintrag(x) if isinstance(x, dict) else None
            if e2 is None or not pruefen(e2):
                continue
            art = _art(e2, heute)
            if art == "abgelaufen":
                info["abgelaufen"] += 1
                continue
            if art == "angekuendigt" and not e2["sicher"]:
                info["unsicher_angekuendigt"] += 1
                continue
            e2["art"] = art
            ang.append(e2)
        ang.sort(key=lambda z: (0 if z["art"] == "aktuell" else 1, z.get("von") or "", z["gesamt"]))
        neu["angebote"] = ang[:20]
    else:
        neu["angebote"] = [a for a in (alt_r.get("angebote") or []) if _art(a, heute) != "abgelaufen"]
    info["angebote"] = len(neu["angebote"])

    gesehen = []
    ausg2 = []
    for a in ausg + ([] if voll else (alt_r.get("ausgeblendet") or [])):
        k2 = _schluessel(a.get("shop"))
        if k2 and k2 not in gesehen:
            gesehen.append(k2)
            ausg2.append(a)
    neu["ausgeblendet"] = ausg2[:15]

    if isinstance(r.get("quellen"), list):
        q = []
        for x in r["quellen"][:15]:
            if isinstance(x, dict) and _url(x.get("url")) and not _ausgeschlossen({"url": x.get("url")}, aus_liste):
                q.append({"titel": _txt(x.get("titel"), 120) or _domain(x.get("url")), "url": _url(x.get("url"))})
        neu["quellen"] = q
    else:
        neu["quellen"] = alt_r.get("quellen") or []
    neu["zusammenfassung"] = _txt(r.get("zusammenfassung"), 300) or ("" if voll else (alt_r.get("zusammenfassung") or ""))
    return neu, info


def _bester(r, w, einst, heute):
    """Günstigster Preis für genau diesen Artikel (Preise und laufende Angebote) – zuerst bei grünen Shops,
    nur wenn es dort nichts gibt bei gelben (dann mit vorsicht=True). Bei mehreren Stück zählt die Gesamtsumme."""
    gruen = []
    gelb = []
    gelb_ok = einst.get("gelbe_zeigen", True)
    for quelle, liste in (("preis", (r or {}).get("preise") or []), ("angebot", (r or {}).get("angebote") or [])):
        for p in liste:
            if p.get("sicherheit") == "rot" or (p.get("sicherheit") == "gelb" and not gelb_ok):
                continue
            if not p.get("exakt", True):
                continue
            if quelle == "angebot" and _art(p, heute) != "aktuell":
                continue
            (gruen if p.get("sicherheit") == "gruen" else gelb).append(p)
    kand = gruen or gelb
    if not kand:
        return None
    menge = w.get("menge") or 1
    b = min(kand, key=lambda z: z["preis"] * menge + (z.get("versand") or 0))
    return {"shop": b["shop"], "preis": b["preis"], "versand": b.get("versand") or 0, "gesamt": b["gesamt"],
            "url": b.get("url") or "", "stueck": round(b["preis"] + (b.get("versand") or 0) / menge, 2),
            "summe": round(b["preis"] * menge + (b.get("versand") or 0), 2), "vorsicht": b.get("sicherheit") != "gruen"}


def _ean_eintragen(w):
    """Trägt die EAN ein, wenn der Nutzer keine angegeben hat und die Recherche sie eindeutig gefunden hat."""
    p = (w.get("recherche") or {}).get("produkt") or {}
    e = p.get("ean") or ""
    if w.get("ean") or not p.get("sicher") or not _ean_ok(e):
        return ""
    w["ean"] = e
    w["ean_auto"] = True
    return e


def _verlauf_eintragen(w, einst, heute):
    b = _bester(w.get("recherche") or {}, w, einst, heute)
    if not b:
        return
    v = list(w.get("verlauf") or [])
    if v and v[-1].get("d") == heute:
        if b["stueck"] <= (v[-1].get("p") or 1e12):
            v[-1] = {"d": heute, "p": b["stueck"], "s": b["shop"]}
    else:
        v.append({"d": heute, "p": b["stueck"], "s": b["shop"]})
    w["verlauf"] = v[-VERLAUF_MAX:]


# ---------------------------------------------------------------- Meldungen (nativ)

def _angebot_key(a):
    return "|".join([_schluessel(a.get("shop"))[:30], _schluessel(a.get("titel"))[:50], str(a.get("von") or ""),
                     str(a.get("preis") or "")])


def _stueck(a, menge):
    try:
        return round(a["preis"] + (a.get("versand") or 0) / (menge or 1), 2)
    except Exception:
        return None


def _angebot_text(a, titel):
    t = ("⚠ " if a.get("sicherheit") == "gelb" else "") + a["shop"] + " – " + (a.get("titel") or titel) + " für " + _eur(a["preis"])
    if a.get("versand"):
        t += " + " + _eur(a["versand"]) + " Versand"
    if not a.get("exakt", True):
        t += " (vergleichbarer Artikel)"
    return t


def _meldungen(w, alt_r, neu_r, einst, heute):
    mb = einst.get("melden_bei") or {}
    gemeldet = w.get("gemeldet") or {}
    gelb_ok = einst.get("gelbe_zeigen", True)
    ziel = w.get("zielpreis")
    menge = w.get("menge") or 1
    zeilen = []
    keys = []
    for a in neu_r.get("angebote") or []:
        if a.get("sicherheit") == "gelb" and not gelb_ok:
            continue
        k = "a:" + _angebot_key(a)
        if k in gemeldet or k in keys:
            continue
        st = _stueck(a, menge)
        unter_ziel = ziel is not None and st is not None and st <= ziel and a.get("exakt", True)
        if not (a.get("gut") or unter_ziel):
            continue
        art = _art(a, heute)
        if art == "aktuell" and mb.get("angebot", True):
            bis = (" (bis " + _tag(a["bis"]) + ")") if a.get("bis") else ""
            zeilen.append("🏷️ Angebot: " + _angebot_text(a, w.get("titel")) + bis)
            keys.append(k)
        elif art == "angekuendigt" and mb.get("angekuendigt", True):
            zeilen.append("📅 Ab " + _tag(a["von"]) + ": " + _angebot_text(a, w.get("titel")))
            keys.append(k)
    b = _bester(neu_r, w, einst, heute)
    alt_akt = ((alt_r or {}).get("empfehlung") or {}).get("aktion")
    emp = neu_r.get("empfehlung") or {}
    jetzt_gemeldet = False
    if emp.get("aktion") == "jetzt" and alt_akt != "jetzt" and mb.get("jetzt", True):
        k = "j:" + heute
        if k not in gemeldet:
            t = "🟢 Jetzt kaufen"
            if b:
                t += ": " + _eur(b["stueck"]) + (" pro Stück" if menge > 1 else "") + " bei " + b["shop"]
                if b.get("vorsicht"):
                    t += " (⚠ Shop mit Vorsicht)"
            if emp.get("titel"):
                t += " – " + emp["titel"]
            zeilen.insert(0, t)
            keys.append(k)
            jetzt_gemeldet = True
    if ziel is not None and b and b["stueck"] <= ziel and mb.get("zielpreis", True):
        k = "z:" + _schluessel(b["shop"])[:30] + "|" + str(b["stueck"])
        if k not in gemeldet:
            if not jetzt_gemeldet:
                zeilen.append("🎯 Zielpreis erreicht: " + _eur(b["stueck"]) + (" pro Stück" if menge > 1 else "") +
                              " bei " + b["shop"] + " (Ziel " + _eur(ziel) + ")" +
                              (" – ⚠ Shop mit Vorsicht, bitte prüfen" if b.get("vorsicht") else ""))
            keys.append(k)
    return zeilen, keys


def _tages_meldungen(w, einst, heute):
    mb = einst.get("melden_bei") or {}
    gemeldet = w.get("gemeldet") or {}
    gelb_ok = einst.get("gelbe_zeigen", True)
    ziel = w.get("zielpreis")
    menge = w.get("menge") or 1
    zeilen = []
    keys = []
    for a in (w.get("recherche") or {}).get("angebote") or []:
        if a.get("sicherheit") == "gelb" and not gelb_ok:
            continue
        st = _stueck(a, menge)
        relevant = a.get("gut") or (ziel is not None and st is not None and st <= ziel and a.get("exakt", True))
        if not relevant or not mb.get("start", True):
            continue
        k = _angebot_key(a)
        if a.get("von") == heute and ("s:" + k) not in gemeldet:
            zeilen.append("⏰ Ab heute: " + _angebot_text(a, w.get("titel")))
            keys.append("s:" + k)
        elif a.get("bis") == heute and ("e:" + k) not in gemeldet:
            zeilen.append("⌛ Letzter Tag: " + _angebot_text(a, w.get("titel")))
            keys.append("e:" + k)
    sp = w.get("spaetestens")
    if sp and mb.get("frist", True):
        try:
            tage = (datetime.date.fromisoformat(sp) - datetime.date.fromisoformat(heute)).days
        except Exception:
            tage = None
        if tage is not None and 0 <= tage <= 3 and ("f:" + sp) not in gemeldet:
            b = _bester(w.get("recherche") or {}, w, einst, heute)
            t = "⏳ Spätestens " + ("heute" if tage == 0 else _tag(sp)) + " gebraucht"
            if b:
                t += " – günstigster sicherer Preis: " + _eur(b["stueck"]) + " bei " + b["shop"]
            zeilen.append(t)
            keys.append("f:" + sp)
    return zeilen, keys


def _gemeldet_merken(ziel, keys, heute):
    g = dict(ziel.get("gemeldet") or {})
    for k in keys:
        g[k] = heute
    grenze = (datetime.date.fromisoformat(heute) - datetime.timedelta(days=120)).isoformat()
    ziel["gemeldet"] = dict([(k, v) for k, v in g.items() if str(v) >= grenze])


def _aufraeumen(d, heute, jetzt):
    n = 0
    for w in d["wuensche"]:
        r = w.get("recherche")
        if r and r.get("angebote"):
            neu = []
            for a in r["angebote"]:
                art = _art(a, heute)
                if art == "abgelaufen":
                    n += 1
                    continue
                if a.get("art") != art:
                    a["art"] = art
                    n += 1
                neu.append(a)
            r["angebote"] = neu
    grenze = (_parse(jetzt) - datetime.timedelta(days=PAPIERKORB_TAGE)).isoformat()
    vorher = len(d["papierkorb"])
    d["papierkorb"] = [x for x in d["papierkorb"] if str(x.get("geloescht") or "9") >= grenze]
    n += vorher - len(d["papierkorb"])
    tage = d["einstellungen"].get("gekaufte_behalten_tage") or 365
    grenze2 = (datetime.date.fromisoformat(heute) - datetime.timedelta(days=tage)).isoformat()
    vorher = len(d["wuensche"])
    d["wuensche"] = [w for w in d["wuensche"]
                     if not (w.get("status") == "gekauft" and str((w.get("gekauft") or {}).get("am") or "9") < grenze2)]
    n += vorher - len(d["wuensche"])
    return n


def _lauf_veraltet(d, jetzt):
    """Text, wenn die Recherche seit über 36 h nicht gelaufen ist, obwohl aktive Wünsche da sind."""
    if not [w for w in d["wuensche"] if w.get("status") == "aktiv"]:
        return ""
    lauf = d.get("lauf") or {}
    st = _parse(lauf.get("stand"))
    if st is None:
        offen = [w for w in d["wuensche"] if w.get("status") == "aktiv" and w.get("erstellt")
                 and (_parse(jetzt) - (_parse(w["erstellt"]) or _parse(jetzt))).total_seconds() > 36 * 3600]
        return "Die Recherche ist noch nie gelaufen." if offen else ""
    stunden = (_parse(jetzt) - st).total_seconds() / 3600
    if stunden > 36:
        return "Die Recherche lief zuletzt am " + st.strftime("%d.%m. um %H:%M") + "."
    return ""


# ---------------------------------------------------------------- Sofort-Recherche (nativ)

def _token_sauber(t):
    """Gültig aussehender Token der Routine-Schnittstelle (sk-ant-…) oder None."""
    t = str(t or "").strip()
    return t if re.match(r"^sk-ant-[A-Za-z0-9_\-]{20,400}$", t) else None


def _routine_url(x):
    """Startadresse der geplanten Aufgabe – ganze URL oder nur die trig_…-Kennung – oder None."""
    s = str(x or "").strip()
    m = re.match(r"^(?:https://api\.anthropic\.com/v1/claude_code/routines/)?(trig_[A-Za-z0-9]{8,64})(?:/fire)?/?$", s)
    if not m:
        return None
    return "https://api.anthropic.com/v1/claude_code/routines/" + m.group(1) + "/fire"


def _ids_sauber(x):
    """Wunsch-Kennungen (kw…) aus Liste oder Text; None, wenn gar nichts übergeben wurde (= kein Filter)."""
    if x is None or x == "":
        return None
    teile = x if isinstance(x, list) else re.split(r"[\s,;]+", str(x))
    aus = []
    for t in teile:
        t = str(t or "").strip().lower()
        if re.match(r"^kw[a-z0-9]{6,24}$", t) and t not in aus:
            aus.append(t)
    return aus[:20]


def _sofort_laeuft(w, jetzt):
    """True, solange ein Sofort-Lauf für diesen Wunsch gestartet ist und noch kein neueres Ergebnis vorliegt."""
    g = _parse((w.get("sofort") or {}).get("gestartet"))
    if g is None or (jetzt - g).total_seconds() > SOFORT_LAUFZEIT_MIN * 60:
        return False
    st = _parse((w.get("recherche") or {}).get("stand"))
    return st is None or st < g


def _starts_stunde(starts, jetzt):
    """Sofort-Starts der letzten Stunde (für die eigene Bremse)."""
    grenze = jetzt - datetime.timedelta(hours=1)
    aus = []
    for s in starts or []:
        p = _parse(s)
        if p is not None and p > grenze:
            aus.append(s)
    return aus


def _sofort_fehlertext(r):
    st = r.get("status") or 0
    msg = _txt(r.get("meldung"), 160)
    if st == 401:
        return "Der Token wurde abgelehnt (ungültig oder inzwischen neu erzeugt) – bitte in den Einstellungen neu eintragen."
    if st == 403:
        return "Kein Zugriff auf die geplante Aufgabe (Abo oder „Claude Code im Web“ prüfen)."
    if st == 404:
        return "Die geplante Aufgabe wurde nicht gefunden – Adresse in den Einstellungen prüfen."
    if st == 429:
        return "Zu viele Starts in kurzer Zeit – die Wünsche kommen beim nächsten planmäßigen Lauf dran."
    if st == 400:
        return "Start abgelehnt" + (" (" + msg + ")" if msg else "") + " – ist die geplante Aufgabe pausiert?"
    if st >= 500:
        return "Claude ist gerade nicht erreichbar (HTTP " + str(st) + ") – die Wünsche kommen beim nächsten Lauf dran."
    return "Start fehlgeschlagen" + (": " + msg if msg else "") + " – die Wünsche kommen beim nächsten Lauf dran."


# ---------------------------------------------------------------- Übersichten (nativ)

def _modus(w, jetzt):
    r = w.get("recherche") or {}
    if not r:
        return "voll", "neu"
    if w.get("recherche_angefordert") == "voll":
        return "voll", "angefordert oder Angaben geändert"
    vs = _parse(r.get("voll_stand"))
    if vs is None or (jetzt - vs).total_seconds() >= VOLL_NACH_TAGEN * 86400 - 3 * 3600:
        return "voll", "letzte volle Recherche älter als " + str(VOLL_NACH_TAGEN) + " Tage"
    if w.get("recherche_angefordert"):
        return "schnell", "Zielpreis, Menge oder Frist geändert"
    st = _parse(r.get("stand"))
    if st is None or (jetzt - st).total_seconds() >= SCHNELL_NACH_STUNDEN * 3600:
        return "schnell", "tägliche Prüfung"
    return "keiner", "heute schon geprüft"


def _fuer_recherche(d, jetzt, ids=None):
    """Kompakte Liste für die Recherche. Mit ids (Sofort-Lauf) nur diese Wünsche; ohne ids werden Wünsche, für die
    gerade ein Sofort-Lauf läuft, im planmäßigen Lauf übersprungen."""
    heute = jetzt.date().isoformat()
    aus = []
    for w in d["wuensche"]:
        if w.get("status") != "aktiv":
            continue
        if ids is not None and w.get("id") not in ids:
            continue
        modus, grund = _modus(w, jetzt)
        if ids is None and modus != "keiner" and _sofort_laeuft(w, jetzt):
            modus, grund = "keiner", "Sofort-Recherche läuft gerade"
        r = w.get("recherche") or {}
        bisher = None
        if r:
            bisher = {"stand": r.get("stand"), "voll_stand": r.get("voll_stand"), "kategorie": r.get("kategorie"),
                      "produkt": r.get("produkt"), "empfehlung": r.get("empfehlung"), "referenz": r.get("referenz"),
                      "zielpreis_vorschlag": r.get("zielpreis_vorschlag"),
                      "beste_monate": (r.get("saison") or {}).get("beste_monate"),
                      "tage_30": (r.get("wahrscheinlichkeit") or {}).get("tage_30"),
                      "preise": [{"shop": p.get("shop"), "gesamt": p.get("gesamt"), "url": p.get("url"),
                                  "sicherheit": p.get("sicherheit"), "exakt": p.get("exakt", True)}
                                 for p in (r.get("preise") or [])][:8],
                      "angebote": [a for a in (r.get("angebote") or []) if _art(a, heute) != "abgelaufen"]}
        e = {"id": w["id"], "modus": modus, "grund": grund, "bisher": bisher,
             "eigener_verlauf": (w.get("verlauf") or [])[-10:]}
        for k in ("titel", "hersteller", "marke", "modell", "modellnummer", "ean", "menge", "zielpreis",
                  "spaetestens", "alternativen", "kategorie", "link", "notiz"):
            e[k] = w.get(k)
        e["ean_auto"] = bool(w.get("ean_auto"))
        aus.append(e)
    ein = d["einstellungen"]
    return {"ok": True, "heute": heute, "wochentag": WOCHENTAGE[jetzt.weekday()],
            "jetzt": jetzt.isoformat(timespec="minutes"), "region": ein.get("region"),
            "ausgeschlossen": ein.get("ausgeschlossen"), "warengruppen": WARENGRUPPEN, "sofort": ids is not None,
            "zu_pruefen": len([x for x in aus if x["modus"] != "keiner"]), "wuensche": aus}


def _zusammenfassung(d, heute, jetzt):
    ein = d["einstellungen"]
    aktiv = [w for w in d["wuensche"] if w.get("status") == "aktiv"]
    jetzt_kaufen = 0
    mit_angebot = 0
    mit_ankuendigung = 0
    naechstes = None
    offen = 0
    for w in aktiv:
        r = w.get("recherche") or {}
        if not r or w.get("recherche_angefordert") == "voll":
            offen += 1
        if (r.get("empfehlung") or {}).get("aktion") == "jetzt":
            jetzt_kaufen += 1
        akt = False
        ank = False
        for a in r.get("angebote") or []:
            if a.get("sicherheit") == "gelb" and not ein.get("gelbe_zeigen", True):
                continue
            art = _art(a, heute)
            if art == "aktuell":
                akt = True
            elif art == "angekuendigt":
                ank = True
                if naechstes is None or a["von"] < naechstes[0]:
                    naechstes = (a["von"], a["shop"] + " ab " + _tag(a["von"]) + ": " + (a.get("titel") or w.get("titel")))
        mit_angebot += 1 if akt else 0
        mit_ankuendigung += 1 if ank else 0
    gespart = 0.0
    for w in d["wuensche"]:
        g = w.get("gekauft") or {}
        ref = ((w.get("recherche") or {}).get("referenz") or {}).get("mittel_12m")
        if w.get("status") == "gekauft" and g.get("preis") is not None and ref and str(g.get("am") or "")[:4] == heute[:4]:
            gespart += ref * (w.get("menge") or 1) - g["preis"]
    lauf = d.get("lauf") or {}
    return {"aktiv": len(aktiv), "attrs": {
        "jetzt_kaufen": jetzt_kaufen, "mit_angebot": mit_angebot, "mit_ankuendigung": mit_ankuendigung,
        "recherche_offen": offen, "naechstes_angebot": naechstes[1] if naechstes else "",
        "pausiert": len([w for w in d["wuensche"] if w.get("status") == "pausiert"]),
        "gekauft": len([w for w in d["wuensche"] if w.get("status") == "gekauft"]),
        "gespart_jahr": round(gespart, 2), "letzte_recherche": lauf.get("stand") or "",
        "recherche_fehler": lauf.get("fehler") or "", "recherche_veraltet": _lauf_veraltet(d, jetzt)}}



# ---------------------------------------------------------------- Ergänzungen der Integration

_ROUTINE_IN_ADRESSE = re.compile(r"(trig_[A-Za-z0-9]{8,64})")
_UHRZEIT = re.compile(r"^([01]?\d|2[0-3])[:.]([0-5]\d)$")
_LINK = re.compile(r"^/[A-Za-z0-9_\-./?=&%#]{0,200}$")


def routine_eingabe(x):
    """Adresse der geplanten Aufgabe aus der Eingabe: Startadresse, nur ``trig_…`` oder eine kopierte Adresse
    wie ``https://claude.ai/code/routines/trig_…``. Leer → "", ungültig → None."""
    s = str(x or "").strip()
    if not s:
        return ""
    url = _routine_url(s)
    if url:
        return url
    if s.startswith("https://"):
        treffer = _ROUTINE_IN_ADRESSE.search(s)
        if treffer:
            return _routine_url(treffer.group(1))
    return None


def plan_liste(x):
    """Uhrzeiten der planmäßigen Recherche aus „05:37, 19:37“ (oder Liste) – sortiert, ohne Doppelte.
    Ungültige Angaben → None."""
    teile = x if isinstance(x, list) else re.split(r"[\s,;]+", str(x or "").strip())
    aus = []
    for teil in teile:
        text = str(teil or "").strip()
        if not text:
            continue
        m = _UHRZEIT.match(text)
        if not m:
            return None
        z = f"{int(m.group(1)):02d}:{m.group(2)}"
        if z not in aus:
            aus.append(z)
    return sorted(aus)[:12]


def link_sauber(x):
    """Dashboard-Adresse für Meldungen, z. B. „/kauf-wuensche/liste“. Leer → "", ungültig → None."""
    s = str(x or "").strip()
    if not s:
        return ""
    if s.startswith("/") and not s.startswith("//") and _LINK.match(s):
        return s
    return None


def neuer_schluessel(anzahl_bytes):
    """(Kennung, Base64-Schlüssel) für die verschlüsselte Token-Eingabe der Karte."""
    return secrets.token_hex(12), base64.b64encode(secrets.token_bytes(anzahl_bytes)).decode("ascii")


def entschluesseln(wert, schluessel):
    """Token aus Base64(Token XOR Einmalschlüssel); "" bei allem, was nicht passt."""
    try:
        geheim = base64.b64decode(str(wert or ""), validate=True)
        block = base64.b64decode(str(schluessel or ""), validate=True)
    except (ValueError, TypeError):
        return ""
    if not geheim or len(geheim) > len(block):
        return ""
    try:
        return bytes(a ^ b for a, b in zip(geheim, block, strict=False)).decode("ascii")
    except UnicodeDecodeError:
        return ""


# ------------------------------------------------------------ peBs-Verbund (ab 1.11.0)
# Zentrale im peBs Assistenten (ab 1.69.0, Beschreibung dort in docs/verbund.md). Aus einem Wunsch entstehen über
# „Weitergeben“ (Als Aufgabe „bis … kaufen“, Claude fragen) Aufgaben und Fragen. Ist er gekauft, meldet die Integration
# das der Zentrale mit den Schlüsseln seiner Bereiche – sie hakt die Aufgaben in peBs Familienaufgaben ab und legt
# Claude-Fragen ab; „wieder aktiv“ öffnet sie wieder.

VERBUND_QUELLE = "peBs Kaufwünsche"  # = KW_HERKUNFT in der Karte (Quelle in „Weitergeben“)
VERBUND_TEILE = ("empfehlung", "preise", "saison", "wahrscheinlichkeit", "artikel")  # ids in der Karte (_wg)


def wg_schluessel(quelle, eintrag_id):
    """Schlüssel eines Eintrags wie PebsWeitergeben.schluessel in der Karte (FNV-1a über UTF-16, Basis 36)."""
    h = 0x811C9DC5
    roh = f"{quelle}|{eintrag_id}".encode("utf-16-le")
    for i in range(0, len(roh), 2):
        h ^= roh[i] | (roh[i + 1] << 8)
        h = (h * 0x01000193) & 0xFFFFFFFF
    ziffern = "0123456789abcdefghijklmnopqrstuvwxyz"
    aus = ""
    while True:
        h, r = divmod(h, 36)
        aus = ziffern[r] + aus
        if not h:
            return f"w{aus}"


def _js_text(x):
    """Wie `${x}` in JavaScript: ganze Zahlen ohne „.0“, None → „undefined“."""
    if x is None:
        return "undefined"
    if isinstance(x, bool):
        return "true" if x else "false"
    if isinstance(x, float):
        return str(int(x)) if x.is_integer() else repr(x)
    return str(x)


def verbund_schluessel(w):
    """Schlüssel aus „Weitergeben“ aller Bereiche eines Wunsches (feste Bereiche und die Angebote der Recherche)."""
    ids = [f"{w.get('id')}:{t}" for t in VERBUND_TEILE]
    for a in ((w.get("recherche") or {}).get("angebote") or [])[:20]:
        if isinstance(a, dict):
            ids.append(f"{w.get('id')}:angebot:{_js_text(a.get('shop'))}|{_js_text(a.get('preis'))}|"
                       f"{a.get('von') or ''}|{a.get('bis') or ''}")
    return [(i, wg_schluessel(VERBUND_QUELLE, i)) for i in ids]


def verbund_meldungen(w, status_vorher):
    """Was der Zentrale zu melden ist (ohne herkunft): gekauft → erledigt, aus „gekauft“ wieder aktiv → offen."""
    if not w or status_vorher == w.get("status"):
        return []
    if w.get("status") == "gekauft":
        stand = "erledigt"
    elif status_vorher == "gekauft" and w.get("status") == "aktiv":
        stand = "offen"
    else:
        return []
    titel = f"Kaufwunsch: {w.get('titel') or ''}"[:200]
    return [{"id": i, "status": stand, "titel": titel, "schluessel": s} for i, s in verbund_schluessel(w)]
