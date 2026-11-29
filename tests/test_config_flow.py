"""Einrichtungs- und Optionsdialog."""

from __future__ import annotations

import asyncio
import json
import os
import stat

from conftest import ROUTINE, ROUTINE_URL, TOKEN, datei_schreiben, dienst, einrichten, sensor
import ha_attrappe

from custom_components.kaufwuensche.config_flow import KaufwuenscheConfigFlow, KaufwuenscheOptionsFlow


def _flow(hass: ha_attrappe.FakeHass) -> KaufwuenscheConfigFlow:
    flow = KaufwuenscheConfigFlow()
    flow.hass = hass
    return flow


def _optionen(hass: ha_attrappe.FakeHass, entry: ha_attrappe.ConfigEntry) -> KaufwuenscheOptionsFlow:
    flow = KaufwuenscheOptionsFlow()
    flow.hass = hass
    flow.config_entry = entry
    return flow


def _sofort(hass: ha_attrappe.FakeHass) -> dict | None:
    pfad = hass.config.path("kaufwuensche", "sofort.json")
    if not os.path.exists(pfad):
        return None
    assert stat.S_IMODE(os.stat(pfad).st_mode) == 0o600
    with open(pfad, encoding="utf-8") as datei:
        return json.load(datei)


def test_einrichtung_wartet_auf_pyscript(hass: ha_attrappe.FakeHass) -> None:
    hass.services.vorhanden.add(("pyscript", "kaufwuensche_liste"))
    ergebnis = asyncio.run(_flow(hass).async_step_user({"plan": "05:37"}))
    assert ergebnis["type"] == "form" and ergebnis["errors"] == {"base": "pyscript_aktiv"}


def test_einrichtung_prueft_eingaben(hass: ha_attrappe.FakeHass) -> None:
    ergebnis = asyncio.run(
        _flow(hass).async_step_user(
            {"routine": "trig_x", "token": "sk-ant-falsch", "plan": "25:00", "link": "https://example.org"}
        )
    )
    assert ergebnis["errors"] == {
        "routine": "routine_ungueltig",
        "token": "token_ungueltig",
        "plan": "plan_ungueltig",
        "link": "link_ungueltig",
    }
    assert _sofort(hass) is None


def test_einrichtung_ohne_angaben(hass: ha_attrappe.FakeHass) -> None:
    form = asyncio.run(_flow(hass).async_step_user())
    assert form["type"] == "form" and form["description_placeholders"]["token"] == "noch keiner hinterlegt"
    ergebnis = asyncio.run(_flow(hass).async_step_user({}))
    assert ergebnis["type"] == "create_entry" and ergebnis["options"] == {"plan": "", "link": ""}
    assert _sofort(hass) is None


def test_einrichtung_mit_aufgabe_und_token(hass: ha_attrappe.FakeHass) -> None:
    ergebnis = asyncio.run(
        _flow(hass).async_step_user(
            {
                "routine": f"https://claude.ai/code/routines/{ROUTINE}",
                "token": TOKEN,
                "plan": "19:37,5:37",
                "link": "/kauf-wuensche/liste",
            }
        )
    )
    assert ergebnis["type"] == "create_entry" and ergebnis["data"] == {}
    assert ergebnis["options"] == {"plan": "05:37, 19:37", "link": "/kauf-wuensche/liste"}
    assert TOKEN not in json.dumps(ergebnis)
    gespeichert = _sofort(hass)
    assert gespeichert["token"] == TOKEN and gespeichert["url"] == ROUTINE_URL and gespeichert["gesetzt"]


def test_einrichtung_uebernimmt_vorhandene_adresse(hass: ha_attrappe.FakeHass) -> None:
    datei_schreiben(hass, "sofort.json", {"token": TOKEN, "url": ROUTINE_URL, "gesetzt": "2026-11-20T10:00:00+01:00"})
    form = asyncio.run(_flow(hass).async_step_user())
    feld = next(k for k in form["data_schema"].schema if str(k) == "routine")
    assert feld.description == {"suggested_value": ROUTINE_URL}
    assert form["description_placeholders"]["token"] == "hinterlegt seit 20.11.2026"
    # unverändert absenden → Token und Zeitpunkt bleiben
    asyncio.run(_flow(hass).async_step_user({"routine": ROUTINE_URL}))
    assert _sofort(hass) == {"token": TOKEN, "url": ROUTINE_URL, "gesetzt": "2026-11-20T10:00:00+01:00"}


def test_optionen_ueber_den_geladenen_kern(hass: ha_attrappe.FakeHass) -> None:
    async def ablauf() -> None:
        entry = await einrichten(hass, {"plan": "", "link": ""})
        form = await _optionen(hass, entry).async_step_init()
        assert form["description_placeholders"]["token"] == "noch keiner hinterlegt"
        ergebnis = await _optionen(hass, entry).async_step_init(
            {"routine": ROUTINE, "token": TOKEN, "token_entfernen": False, "plan": "06:00", "link": "/kw/liste"}
        )
        assert ergebnis == {
            "type": "create_entry",
            "title": None,
            "data": {"plan": "06:00", "link": "/kw/liste"},
            "options": None,
        }
        assert sensor(hass).attributes["sofort_aktiv"] is True
        assert (await dienst(hass, "liste"))["sofort"]["aktiv"] is True
        await _optionen(hass, entry).async_step_init({"token_entfernen": True})
        assert sensor(hass).attributes["sofort_aktiv"] is False
        assert _sofort(hass) == {"url": ROUTINE_URL}

    asyncio.run(ablauf())


def test_optionen_ohne_geladenen_kern(hass: ha_attrappe.FakeHass) -> None:
    entry = ha_attrappe.ConfigEntry(hass, {"plan": "05:37", "link": ""})
    ergebnis = asyncio.run(_optionen(hass, entry).async_step_init({"routine": ROUTINE, "token": TOKEN}))
    assert ergebnis["type"] == "create_entry"
    assert _sofort(hass)["token"] == TOKEN
    ergebnis = asyncio.run(_optionen(hass, entry).async_step_init({"token": "kaputt"}))
    assert ergebnis["errors"] == {"token": "token_ungueltig"}
