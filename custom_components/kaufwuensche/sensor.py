"""Sensor der Kaufwünsche (gleiche Entitäts-ID wie die frühere Pyscript-Fassung).

``sensor.kaufwuensche``: Zustand = Zahl der aktiven Wünsche. Attribute: version (die Karte lädt bei Änderung neu),
jetzt_kaufen, mit_angebot, mit_ankuendigung, recherche_offen, naechstes_angebot, pausiert, gekauft, gespart_jahr,
letzte_recherche, recherche_fehler, recherche_veraltet, sofort_aktiv, sofort_letzter_start, sofort_fehler.
"""

from __future__ import annotations

from typing import Any

from homeassistant.components.sensor import SensorEntity
from homeassistant.config_entries import ConfigEntry
from homeassistant.core import HomeAssistant, callback
from homeassistant.helpers import entity_registry as er
from homeassistant.helpers.device_registry import DeviceEntryType, DeviceInfo
from homeassistant.helpers.dispatcher import async_dispatcher_connect
from homeassistant.helpers.entity_platform import AddEntitiesCallback

from .const import DOMAIN, NAME, SENSOR, SIGNAL_AKTUALISIERT, VERSION
from .kern import KaufwuenscheKern


async def async_setup_entry(hass: HomeAssistant, entry: ConfigEntry, async_add_entities: AddEntitiesCallback) -> None:
    kern: KaufwuenscheKern = entry.runtime_data
    # Der Zustand der früheren Pyscript-Fassung hat keinen Registry-Eintrag. Ohne Aufräumen
    # bekäme die neue Entität sonst eine andere ID (…_2).
    if er.async_get(hass).async_get(SENSOR) is None and hass.states.get(SENSOR) is not None:
        hass.states.async_remove(SENSOR)
    async_add_entities([KaufwuenscheSensor(kern, entry)])


class KaufwuenscheSensor(SensorEntity):
    """Zahl der aktiven Wünsche und Überblick für die Karte."""

    _attr_should_poll = False
    # Name = Gerät („Kaufwünsche“)
    _attr_has_entity_name = True
    _attr_name = None
    _attr_icon = "mdi:cart-heart"
    # „version“ ändert sich bei jedem Speichern – nur für die Karte, nicht für den Verlauf
    _unrecorded_attributes = frozenset({"version"})

    def __init__(self, kern: KaufwuenscheKern, entry: ConfigEntry) -> None:
        self._kern = kern
        self.entity_id = SENSOR
        self._attr_unique_id = f"{entry.entry_id}_wuensche"
        self._attr_device_info = DeviceInfo(
            identifiers={(DOMAIN, entry.entry_id)},
            name=NAME,
            manufacturer=NAME,
            model="Kaufwunschliste mit Recherche",
            entry_type=DeviceEntryType.SERVICE,
            sw_version=VERSION,
        )

    async def async_added_to_hass(self) -> None:
        self.async_on_remove(async_dispatcher_connect(self.hass, SIGNAL_AKTUALISIERT, self._aktualisiert))

    @callback
    def _aktualisiert(self) -> None:
        self.async_write_ha_state()

    @property
    def native_value(self) -> int | None:
        return self._kern.anzeige.get("wert")

    @property
    def extra_state_attributes(self) -> dict[str, Any]:
        return dict(self._kern.anzeige.get("attribute") or {})
