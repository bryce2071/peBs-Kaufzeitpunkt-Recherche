"""Kaufwünsche – zu kaufende Artikel mit Preis-, Saison- und Angebotsrecherche.

Ziel: Dinge nicht spontan kaufen, sondern auf Angebote oder den günstigsten Zeitraum im Jahr warten.

Aufbau
- Karte ``custom:kaufwuensche-karte`` (wird automatisch geladen) mit Liste, Details, Einstellungen.
- Recherche: eine geplante Claude-Aufgabe holt die Liste über ``kaufwuensche.liste`` (``fuer_recherche``) und
  schreibt je Wunsch über ``kaufwuensche.recherche_speichern`` zurück (Vorlage im Repo unter ``docs/``).
- Diese Integration: Speicher, Filter (ausgeschlossene Shops wie eBay und Shops mit Einschätzung „rot“ werden nie
  gezeigt), eigener Preisverlauf, Meldungen (App, optional WhatsApp), Sensor ``sensor.kaufwuensche`` und die
  Sofort-Recherche über die Routine-Schnittstelle von Claude.
- Daten: ``<config>/kaufwuensche/`` – dieselben Dateien wie in der früheren Pyscript-Fassung.
"""

from __future__ import annotations

from pathlib import Path

import voluptuous as vol

from homeassistant.components import frontend
from homeassistant.components.http import StaticPathConfig
from homeassistant.config_entries import ConfigEntry, ConfigEntryState
from homeassistant.const import Platform
from homeassistant.core import HomeAssistant, ServiceCall, ServiceResponse, SupportsResponse
from homeassistant.exceptions import ConfigEntryNotReady, ServiceValidationError
from homeassistant.helpers import config_validation as cv
from homeassistant.helpers.typing import ConfigType

from .const import DIENSTE, DOMAIN, KARTE_URL, NUR_ANTWORT, PYSCRIPT_DIENST, STATIC_URL
from .kern import KaufwuenscheKern

PLATFORMS = [Platform.SENSOR]
CONFIG_SCHEMA = cv.config_entry_only_config_schema(DOMAIN)

# Geprüft wird in der Logik selbst (Karte und Recherche schicken verschachtelte Objekte).
_DIENST_SCHEMA = vol.Schema({}, extra=vol.ALLOW_EXTRA)

type KaufwuenscheConfigEntry = ConfigEntry[KaufwuenscheKern]


def pyscript_fassung_aktiv(hass: HomeAssistant) -> bool:
    """True, solange die frühere Pyscript-Fassung (pyscript/kaufwuensche.py) läuft."""
    return hass.services.has_service(*PYSCRIPT_DIENST)


async def async_setup(hass: HomeAssistant, config: ConfigType) -> bool:
    """Dienste einmalig anmelden (sie greifen auf den geladenen Eintrag zu)."""

    async def _ausfuehren(call: ServiceCall) -> ServiceResponse:
        kern: KaufwuenscheKern | None = None
        for eintrag in hass.config_entries.async_entries(DOMAIN):
            if eintrag.state is ConfigEntryState.LOADED:
                kern = eintrag.runtime_data
        if kern is None:
            raise ServiceValidationError("Kaufwünsche ist nicht eingerichtet oder noch nicht geladen.")
        return await kern.async_dienst(call.service, dict(call.data))

    for name in DIENSTE:
        hass.services.async_register(
            DOMAIN,
            name,
            _ausfuehren,
            schema=_DIENST_SCHEMA,
            supports_response=SupportsResponse.ONLY if name in NUR_ANTWORT else SupportsResponse.OPTIONAL,
        )
    return True


async def async_setup_entry(hass: HomeAssistant, entry: KaufwuenscheConfigEntry) -> bool:
    """Liste und Start-Daten laden, Karte bereitstellen, Sensor anlegen."""
    if pyscript_fassung_aktiv(hass):
        raise ConfigEntryNotReady(
            "Die Pyscript-Fassung (pyscript/kaufwuensche.py) läuft noch – bitte zuerst entfernen."
        )
    kern = KaufwuenscheKern(hass, entry)
    await kern.async_start()
    entry.runtime_data = kern
    # Zeitplan wieder abmelden – beim Entladen und falls der Start unten scheitert
    entry.async_on_unload(kern.async_stop)
    entry.async_on_unload(lambda: _frontend_abmelden(hass))
    await _frontend_anmelden(hass)
    await hass.config_entries.async_forward_entry_setups(entry, PLATFORMS)
    entry.async_on_unload(entry.add_update_listener(_optionen_geaendert))
    return True


async def async_unload_entry(hass: HomeAssistant, entry: KaufwuenscheConfigEntry) -> bool:
    """Entladen (z. B. nach geänderten Optionen)."""
    return await hass.config_entries.async_unload_platforms(entry, PLATFORMS)


async def _optionen_geaendert(hass: HomeAssistant, entry: KaufwuenscheConfigEntry) -> None:
    await hass.config_entries.async_reload(entry.entry_id)


async def _frontend_anmelden(hass: HomeAssistant) -> None:
    """Karte ausliefern und auf allen Dashboards laden (keine Dashboard-Ressource nötig)."""
    merker = hass.data.setdefault(DOMAIN, {})
    if not merker.get("statisch"):
        await hass.http.async_register_static_paths(
            [StaticPathConfig(STATIC_URL, str(Path(__file__).parent / "frontend"), True)]
        )
        merker["statisch"] = True
    frontend.add_extra_js_url(hass, KARTE_URL)
    merker["karte"] = True


def _frontend_abmelden(hass: HomeAssistant) -> None:
    merker = hass.data.setdefault(DOMAIN, {})
    if merker.pop("karte", False):
        frontend.remove_extra_js_url(hass, KARTE_URL)
