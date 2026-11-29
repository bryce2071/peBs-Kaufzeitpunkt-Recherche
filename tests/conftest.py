"""Gemeinsame Hilfen: Attrappen laden, leeres oder befülltes Home Assistant aufbauen, Dienste aufrufen."""

from __future__ import annotations

from datetime import datetime
import json
import os
from pathlib import Path
import sys
from typing import Any

import pytest

sys.path.insert(0, str(Path(__file__).resolve().parents[1]))
sys.path.insert(0, str(Path(__file__).resolve().parent))

import ha_attrappe  # noqa: E402

ha_attrappe.installieren()

TOKEN = "sk-ant-oat01-" + "A1b2C3d4E5" * 8
ROUTINE = "trig_01TestAufgabe0000000000"
ROUTINE_URL = f"https://api.anthropic.com/v1/claude_code/routines/{ROUTINE}/fire"


def ortszeit(tag: int, stunde: int, minute: int = 0) -> datetime:
    return datetime(2026, 11, tag, stunde, minute, tzinfo=ha_attrappe.ZEITZONE)


@pytest.fixture(autouse=True)
def _zuruecksetzen() -> None:
    ha_attrappe.UHR.stellen(ortszeit(23, 9))
    ha_attrappe.SITZUNG.aufrufe.clear()
    ha_attrappe.SITZUNG.antworten.clear()


@pytest.fixture
def hass(tmp_path: Path) -> ha_attrappe.FakeHass:
    return ha_attrappe.FakeHass(str(tmp_path))


def datei_schreiben(hass: ha_attrappe.FakeHass, name: str, inhalt: Any) -> str:
    pfad = hass.config.path("kaufwuensche", name)
    os.makedirs(os.path.dirname(pfad), exist_ok=True)
    with open(pfad, "w", encoding="utf-8") as datei:
        datei.write(inhalt if isinstance(inhalt, str) else json.dumps(inhalt, ensure_ascii=False))
    return pfad


def datei_lesen(hass: ha_attrappe.FakeHass, name: str = "kaufwuensche.json") -> Any:
    with open(hass.config.path("kaufwuensche", name), encoding="utf-8") as datei:
        return json.load(datei)


async def einrichten(hass: ha_attrappe.FakeHass, optionen: dict[str, Any] | None = None) -> ha_attrappe.ConfigEntry:
    """Integration wie Home Assistant einrichten und starten."""
    from custom_components import kaufwuensche  # noqa: PLC0415

    if not hass.services.registriert:
        assert await kaufwuensche.async_setup(hass, {}) is True
    entry = ha_attrappe.ConfigEntry(hass, dict(optionen or {}))
    hass.config_entries.liste.append(entry)
    assert await kaufwuensche.async_setup_entry(hass, entry) is True
    entry.state = ha_attrappe.ConfigEntryState.LOADED
    return entry


async def dienst(hass: ha_attrappe.FakeHass, name: str, **daten: Any) -> Any:
    return await hass.services.async_call("kaufwuensche", name, daten, blocking=True, return_response=True)


def sensor(hass: ha_attrappe.FakeHass) -> ha_attrappe.State:
    zustand = hass.states.get("sensor.kaufwuensche")
    assert zustand is not None
    return zustand
