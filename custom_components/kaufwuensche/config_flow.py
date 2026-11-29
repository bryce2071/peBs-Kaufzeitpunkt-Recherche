"""Einrichtung und Optionen der Kaufwünsche."""

from __future__ import annotations

from typing import Any

import voluptuous as vol

from homeassistant.config_entries import (
    ConfigEntry,
    ConfigEntryState,
    ConfigFlow,
    ConfigFlowResult,
    OptionsFlow,
)
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers.selector import (
    BooleanSelector,
    TextSelector,
    TextSelectorConfig,
    TextSelectorType,
)

from . import logik
from .const import (
    DOMAIN,
    FELD_ROUTINE,
    FELD_TOKEN,
    FELD_TOKEN_ENTFERNEN,
    NAME,
    OPT_LINK,
    OPT_PLAN,
    PYSCRIPT_DIENST,
    ROUTINEN_SEITE,
)
from .kern import StartDaten, async_start_daten_lesen, async_start_daten_schreiben

_TEXT = TextSelector()
_GEHEIM = TextSelector(TextSelectorConfig(type=TextSelectorType.PASSWORD))


def _pyscript_aktiv(hass: HomeAssistant) -> bool:
    return hass.services.has_service(*PYSCRIPT_DIENST)


def _pruefen(eingabe: dict[str, Any]) -> tuple[dict[str, Any], str, str, dict[str, str]]:
    """Optionen, Adresse der Aufgabe ("" = unverändert), neuer Token ("" = keiner) und Fehler je Feld."""
    fehler: dict[str, str] = {}
    routine = logik.routine_eingabe(eingabe.get(FELD_ROUTINE))
    if routine is None:
        fehler[FELD_ROUTINE] = "routine_ungueltig"
    token_roh = str(eingabe.get(FELD_TOKEN) or "").strip()
    token = logik._token_sauber(token_roh) or ""
    if token_roh and not token:
        fehler[FELD_TOKEN] = "token_ungueltig"
    plan = logik.plan_liste(eingabe.get(OPT_PLAN))
    if plan is None:
        fehler[OPT_PLAN] = "plan_ungueltig"
    link = logik.link_sauber(eingabe.get(OPT_LINK))
    if link is None:
        fehler[OPT_LINK] = "link_ungueltig"
    optionen = {OPT_PLAN: ", ".join(plan or []), OPT_LINK: link or ""}
    return optionen, routine or "", token, fehler


def _token_stand(start: StartDaten) -> str:
    if not start.token:
        return "noch keiner hinterlegt"
    seit = start.gesetzt[:10]
    return f"hinterlegt seit {seit[8:10]}.{seit[5:7]}.{seit[:4]}" if len(seit) == 10 else "hinterlegt"


class KaufwuenscheConfigFlow(ConfigFlow, domain=DOMAIN):
    """Einrichtung: alles optional – vorhandene Daten in <config>/kaufwuensche/ werden übernommen."""

    VERSION = 1

    async def async_step_user(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        await self.async_set_unique_id(DOMAIN)
        self._abort_if_unique_id_configured()
        errors: dict[str, str] = {}
        start = await async_start_daten_lesen(self.hass)
        werte = user_input or {}
        if _pyscript_aktiv(self.hass):
            errors["base"] = "pyscript_aktiv"
        elif user_input is not None:
            optionen, routine, token, errors = _pruefen(user_input)
            if not errors:
                neu = start.geaendert(token=token or None, url=routine or None)
                if neu != start:
                    await async_start_daten_schreiben(self.hass, neu)
                return self.async_create_entry(title=NAME, data={}, options=optionen)
        schema = vol.Schema(
            {
                vol.Optional(FELD_ROUTINE, description={"suggested_value": werte.get(FELD_ROUTINE, start.url)}): _TEXT,
                vol.Optional(FELD_TOKEN): _GEHEIM,
                vol.Optional(OPT_PLAN, description={"suggested_value": werte.get(OPT_PLAN, "")}): _TEXT,
                vol.Optional(OPT_LINK, description={"suggested_value": werte.get(OPT_LINK, "")}): _TEXT,
            }
        )
        return self.async_show_form(
            step_id="user",
            data_schema=schema,
            errors=errors,
            description_placeholders={"routinen": ROUTINEN_SEITE, "token": _token_stand(start)},
        )

    @staticmethod
    @callback
    def async_get_options_flow(config_entry: ConfigEntry) -> OptionsFlow:
        return KaufwuenscheOptionsFlow()


class KaufwuenscheOptionsFlow(OptionsFlow):
    """Geplante Aufgabe, API-Token, Uhrzeiten und Link ändern."""

    async def async_step_init(self, user_input: dict[str, Any] | None = None) -> ConfigFlowResult:
        errors: dict[str, str] = {}
        start = await self._start_daten()
        aktuell = {**self.config_entry.options, **(user_input or {})}
        if _pyscript_aktiv(self.hass):
            errors["base"] = "pyscript_aktiv"
        elif user_input is not None:
            optionen, routine, token, errors = _pruefen(user_input)
            if not errors:
                entfernen = bool(user_input.get(FELD_TOKEN_ENTFERNEN))
                if routine or token or entfernen:
                    await self._start_daten_aendern(token=token or None, url=routine or None, token_entfernen=entfernen)
                return self.async_create_entry(data=optionen)
        schema = vol.Schema(
            {
                vol.Optional(
                    FELD_ROUTINE, description={"suggested_value": aktuell.get(FELD_ROUTINE, start.url)}
                ): _TEXT,
                vol.Optional(FELD_TOKEN): _GEHEIM,
                vol.Optional(FELD_TOKEN_ENTFERNEN, default=False): BooleanSelector(),
                vol.Optional(OPT_PLAN, description={"suggested_value": aktuell.get(OPT_PLAN, "")}): _TEXT,
                vol.Optional(OPT_LINK, description={"suggested_value": aktuell.get(OPT_LINK, "")}): _TEXT,
            }
        )
        return self.async_show_form(
            step_id="init",
            data_schema=schema,
            errors=errors,
            description_placeholders={"routinen": ROUTINEN_SEITE, "token": _token_stand(start)},
        )

    def _geladen(self) -> bool:
        return self.config_entry.state is ConfigEntryState.LOADED

    async def _start_daten(self) -> StartDaten:
        if self._geladen():
            return self.config_entry.runtime_data.start_daten
        return await async_start_daten_lesen(self.hass)

    async def _start_daten_aendern(self, *, token: str | None, url: str | None, token_entfernen: bool) -> None:
        """Über den geladenen Kern (Speicher, Datei und Sensor) – sonst nur die Datei."""
        if self._geladen():
            await self.config_entry.runtime_data.async_start_daten_aendern(
                token=token, url=url, token_entfernen=token_entfernen
            )
            return
        alt = await async_start_daten_lesen(self.hass)
        neu = alt.geaendert(token=token, url=url, token_entfernen=token_entfernen)
        if neu != alt:
            await async_start_daten_schreiben(self.hass, neu)
