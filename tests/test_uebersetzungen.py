"""Passen Texte, Dienste und Dialoge zusammen?"""

from __future__ import annotations

import asyncio
import json
from pathlib import Path
import re
from typing import Any

import ha_attrappe
import yaml

from custom_components.kaufwuensche import const
from custom_components.kaufwuensche.config_flow import KaufwuenscheConfigFlow, KaufwuenscheOptionsFlow

ORDNER = Path(__file__).resolve().parents[1] / "custom_components" / "kaufwuensche"
DE = json.loads((ORDNER / "translations" / "de.json").read_text(encoding="utf-8"))
EN = json.loads((ORDNER / "translations" / "en.json").read_text(encoding="utf-8"))
DIENSTE = yaml.safe_load((ORDNER / "services.yaml").read_text(encoding="utf-8"))
MANIFEST = json.loads((ORDNER / "manifest.json").read_text(encoding="utf-8"))
QUELLTEXT = "\n".join(p.read_text(encoding="utf-8") for p in ORDNER.glob("*.py"))


def schluessel(baum: Any, pfad: str = "") -> set[str]:
    if not isinstance(baum, dict):
        return {pfad}
    ergebnis: set[str] = set()
    for name, wert in baum.items():
        ergebnis |= schluessel(wert, f"{pfad}/{name}")
    return ergebnis


def test_deutsch_und_englisch_gleich_aufgebaut() -> None:
    assert schluessel(DE) == schluessel(EN)


def test_dienste_vollstaendig_beschrieben() -> None:
    assert set(DIENSTE) == set(const.DIENSTE)
    for sprache in (DE, EN):
        assert set(sprache["services"]) == set(const.DIENSTE)
        for name, eintrag in DIENSTE.items():
            felder = set((eintrag or {}).get("fields", {}))
            text = sprache["services"][name]
            assert text["name"] and text["description"]
            assert set(text.get("fields", {})) == felder, name
            for feld in felder:
                assert text["fields"][feld]["name"] and text["fields"][feld]["description"], (name, feld)


def test_dialoge_uebersetzt(tmp_path: Path) -> None:
    hass = ha_attrappe.FakeHass(str(tmp_path))
    flow = KaufwuenscheConfigFlow()
    flow.hass = hass
    form = asyncio.run(flow.async_step_user())
    optionen = KaufwuenscheOptionsFlow()
    optionen.hass = hass
    optionen.config_entry = ha_attrappe.ConfigEntry(hass, {})
    form_optionen = asyncio.run(optionen.async_step_init())
    for sprache in (DE, EN):
        for art, schritt, formular in (("config", "user", form), ("options", "init", form_optionen)):
            felder = {str(feld) for feld in formular["data_schema"].schema}
            eintrag = sprache[art]["step"][schritt]
            assert set(eintrag["data"]) == felder, (art, schritt)
            assert set(eintrag["data_description"]) == felder, (art, schritt)
            platzhalter = set(re.findall(r"\{(\w+)\}", json.dumps(eintrag, ensure_ascii=False)))
            assert platzhalter <= set(formular["description_placeholders"]), (art, schritt)


def test_fehler_uebersetzt() -> None:
    fehler = set(re.findall(r'"(\w+_ungueltig|pyscript_aktiv)"', QUELLTEXT))
    assert fehler == {"routine_ungueltig", "token_ungueltig", "plan_ungueltig", "link_ungueltig", "pyscript_aktiv"}
    for sprache in (DE, EN):
        assert fehler <= set(sprache["config"]["error"])
        assert fehler <= set(sprache["options"]["error"])


def test_versionen_gleich() -> None:
    karte = (ORDNER / "frontend" / const.KARTE_DATEI).read_text(encoding="utf-8")
    assert MANIFEST["version"] == const.VERSION
    assert f'const KW_VERSION = "{const.VERSION}";' in karte
    assert MANIFEST["domain"] == const.DOMAIN and MANIFEST["single_config_entry"] is True
