"""Attrappen der benötigten Home-Assistant-Schnittstellen für Tests ohne Home Assistant.

Nachgebildet ist nur, was die Integration nutzt – so lassen sich Ablauf, Fehlerfälle und Einrichtungsseiten
durchspielen. Ob die echte Home-Assistant-API genau so aussieht, prüfen diese Tests nicht.
"""

from __future__ import annotations

import asyncio
from collections.abc import Callable
import copy
from dataclasses import dataclass, field
from datetime import UTC, datetime, timedelta
from enum import Enum, StrEnum
import inspect
import os
import sys
import types
from typing import Any
from zoneinfo import ZoneInfo

ZEITZONE = ZoneInfo("Europe/Berlin")


class Uhr:
    """Von den Tests gesteuerte Uhr."""

    def __init__(self) -> None:
        self.jetzt = datetime(2026, 11, 23, 9, 0, tzinfo=ZEITZONE)

    def utcnow(self) -> datetime:
        return self.jetzt.astimezone(UTC)

    def now(self) -> datetime:
        return self.jetzt.astimezone(ZEITZONE)

    def stellen(self, wert: datetime) -> None:
        self.jetzt = wert

    def vor(self, **dauer: float) -> None:
        self.jetzt += timedelta(**dauer)


UHR = Uhr()


def _modul(name: str, **inhalt: Any) -> types.ModuleType:
    modul = sys.modules.get(name) or types.ModuleType(name)
    for schluessel, wert in inhalt.items():
        setattr(modul, schluessel, wert)
    sys.modules[name] = modul
    if "." in name:
        eltern, _, kurz = name.rpartition(".")
        setattr(_modul(eltern), kurz, modul)
    else:
        modul.__path__ = []  # type: ignore[attr-defined]
    return modul


# ---------------------------------------------------------------- voluptuous


class Invalid(Exception):
    pass


class Marker:
    def __init__(self, schema: str, default: Any = None, description: Any = None) -> None:
        self.schema = schema
        self.default = default
        self.description = description

    def __hash__(self) -> int:
        return hash(self.schema)

    def __eq__(self, anderes: object) -> bool:
        return str(anderes) == self.schema if not isinstance(anderes, Marker) else anderes.schema == self.schema

    def __str__(self) -> str:
        return self.schema


class Required(Marker):
    pass


class Optional(Marker):
    pass


class Schema:
    def __init__(self, schema: dict[Any, Any], extra: Any = None) -> None:
        self.schema = schema
        self.extra = extra

    def __call__(self, daten: Any) -> Any:
        return daten


# ---------------------------------------------------------------- aiohttp


class ClientError(Exception):
    pass


class ClientConnectorError(ClientError):
    pass


@dataclass
class ClientTimeout:
    total: float | None = None


class Antwort:
    def __init__(self, status: int, text: str) -> None:
        self.status = status
        self._text = text

    async def text(self, errors: str = "strict") -> str:
        return self._text

    async def __aenter__(self) -> Antwort:
        return self

    async def __aexit__(self, *_: Any) -> None:
        return None


class Sitzung:
    """Nachbau der aiohttp-Sitzung: merkt sich Aufrufe und liefert vorgegebene Antworten."""

    def __init__(self) -> None:
        self.aufrufe: list[dict[str, Any]] = []
        self.antworten: list[Any] = []

    def post(self, url: str, *, data: bytes, headers: dict[str, str], timeout: Any) -> Antwort:
        self.aufrufe.append({"url": url, "data": data.decode("utf-8"), "headers": dict(headers)})
        antwort = (
            self.antworten.pop(0)
            if self.antworten
            else (200, '{"claude_code_session_id": "s1", "claude_code_session_url": "https://claude.ai/code/s1"}')
        )
        if isinstance(antwort, Exception):
            raise antwort
        return Antwort(*antwort)


SITZUNG = Sitzung()


# ---------------------------------------------------------------- core


def callback(funktion: Callable[..., Any]) -> Callable[..., Any]:
    return funktion


class SupportsResponse(StrEnum):
    NONE = "none"
    OPTIONAL = "optional"
    ONLY = "only"


class HomeAssistantError(Exception):
    pass


class ServiceValidationError(HomeAssistantError):
    pass


class ConfigEntryNotReady(HomeAssistantError):
    pass


@dataclass
class State:
    entity_id: str
    state: str
    attributes: dict[str, Any] = field(default_factory=dict)


class Zustaende:
    def __init__(self) -> None:
        self._werte: dict[str, State] = {}

    def get(self, entity_id: str) -> State | None:
        return self._werte.get(entity_id)

    def setzen(self, entity_id: str, wert: Any, attribute: dict[str, Any] | None = None) -> None:
        self._werte[entity_id] = State(entity_id, str(wert), dict(attribute or {}))

    def async_remove(self, entity_id: str) -> bool:
        return self._werte.pop(entity_id, None) is not None


@dataclass
class ServiceCall:
    domain: str
    service: str
    data: dict[str, Any]


class Dienste:
    def __init__(self, hass: FakeHass) -> None:
        self._hass = hass
        self.aufrufe: list[tuple[str, str, dict[str, Any]]] = []
        self.fehler: dict[tuple[str, str], Exception] = {}
        self.registriert: dict[tuple[str, str], tuple[Callable[..., Any], Any]] = {}
        self.vorhanden: set[tuple[str, str]] = {("notify", "mobile_app_handy"), ("notify", "mobile_app_tablet")}

    def has_service(self, domain: str, dienst: str) -> bool:
        return (domain, dienst) in self.vorhanden or (domain, dienst) in self.registriert

    def async_register(
        self, domain: str, dienst: str, handler: Callable[..., Any], schema: Any = None, supports_response: Any = None
    ) -> None:
        self.registriert[(domain, dienst)] = (handler, supports_response)

    async def async_call(
        self, domain: str, dienst: str, daten: dict[str, Any], blocking: bool = False, return_response: bool = False
    ) -> Any:
        await asyncio.sleep(0)
        if (domain, dienst) in self.registriert:
            handler, _ = self.registriert[(domain, dienst)]
            return await handler(ServiceCall(domain, dienst, dict(daten)))
        self.aufrufe.append((domain, dienst, copy.deepcopy(daten)))
        if (fehler := self.fehler.get((domain, dienst))) is not None:
            raise fehler
        if (domain, dienst) not in self.vorhanden:
            raise HomeAssistantError(f"Dienst {domain}.{dienst} fehlt")
        return None

    def gefiltert(self, domain: str, dienst: str | None = None) -> list[dict[str, Any]]:
        return [d for (dom, srv, d) in self.aufrufe if dom == domain and (dienst is None or srv == dienst)]


class Konfiguration:
    def __init__(self, ordner: str) -> None:
        self.config_dir = ordner

    def path(self, *teile: str) -> str:
        return os.path.join(self.config_dir, *teile)


class ConfigEntryState(Enum):
    LOADED = "loaded"
    NOT_LOADED = "not_loaded"
    SETUP_RETRY = "setup_retry"


class Eintraege:
    def __init__(self, hass: FakeHass) -> None:
        self._hass = hass
        self.liste: list[ConfigEntry] = []
        self.neu_geladen: list[str] = []

    def async_entries(self, domain: str) -> list[ConfigEntry]:
        return list(self.liste)

    async def async_forward_entry_setups(self, entry: ConfigEntry, plattformen: list[Any]) -> None:
        hass = self._hass
        for plattform in plattformen:
            modul = __import__(f"custom_components.kaufwuensche.{plattform}", fromlist=["x"])
            neue: list[Any] = []
            await modul.async_setup_entry(hass, entry, lambda entitaeten, neue=neue: neue.extend(entitaeten))
            for entitaet in neue:
                entitaet.hass = hass
                await entitaet.async_added_to_hass()
                entitaet.async_write_ha_state()
                hass.entitaeten[entitaet.entity_id] = entitaet

    async def async_unload_platforms(self, entry: ConfigEntry, plattformen: list[Any]) -> bool:
        for eid, entitaet in list(self._hass.entitaeten.items()):
            for rueckruf in getattr(entitaet, "_beim_entfernen", []):
                rueckruf()
            del self._hass.entitaeten[eid]
        return True

    async def async_reload(self, entry_id: str) -> None:
        self.neu_geladen.append(entry_id)


class Http:
    def __init__(self) -> None:
        self.pfade: list[Any] = []

    async def async_register_static_paths(self, pfade: list[Any]) -> None:
        self.pfade.extend(pfade)


class FakeHass:
    def __init__(self, ordner: str) -> None:
        self.states = Zustaende()
        self.services = Dienste(self)
        self.config = Konfiguration(ordner)
        self.config_entries = Eintraege(self)
        self.http = Http()
        self.data: dict[str, Any] = {}
        self.zeitplan: list[tuple[int, int, Callable[..., Any]]] = []
        self.spaeter: list[tuple[float, Callable[..., Any]]] = []
        self.signale: dict[str, list[Callable[[], None]]] = {}
        self.entitaeten: dict[str, Any] = {}
        self.extra_js: list[str] = []
        self.aufgaben: list[asyncio.Task[Any]] = []

    async def async_add_executor_job(self, funktion: Callable[..., Any], *args: Any) -> Any:
        return await asyncio.to_thread(funktion, *args)

    def async_create_task(self, koroutine: Any, *_: Any, **__: Any) -> asyncio.Task[Any]:
        aufgabe = asyncio.get_event_loop().create_task(koroutine)
        self.aufgaben.append(aufgabe)
        return aufgabe

    async def uhrzeit(self, stunde: int, minute: int) -> None:
        """Zeitplan auslösen, als wäre es jetzt stunde:minute."""
        UHR.stellen(UHR.now().replace(hour=stunde, minute=minute, second=0, microsecond=0))
        for h, m, aktion in list(self.zeitplan):
            if (h, m) == (stunde, minute):
                ergebnis = aktion(UHR.now())
                if inspect.iscoroutine(ergebnis):
                    await ergebnis

    async def spaeter_ausloesen(self) -> int:
        """Alle mit async_call_later geplanten Aufrufe ausführen (Uhr vorstellen). Gibt die Anzahl zurück."""
        anzahl = 0
        while self.spaeter:
            verzoegerung, aktion = self.spaeter.pop(0)
            UHR.vor(seconds=verzoegerung)
            ergebnis = aktion(UHR.now())
            if inspect.iscoroutine(ergebnis):
                await ergebnis
            anzahl += 1
        return anzahl


def async_track_time_change(
    hass: FakeHass, aktion: Callable[..., Any], hour: int, minute: int, second: int = 0
) -> Callable[[], None]:
    eintrag = (hour, minute, aktion)
    hass.zeitplan.append(eintrag)
    return lambda: hass.zeitplan.remove(eintrag)


def async_call_later(hass: FakeHass, verzoegerung: float, aktion: Callable[..., Any]) -> Callable[[], None]:
    eintrag = (verzoegerung, aktion)
    hass.spaeter.append(eintrag)

    def abbrechen() -> None:
        if eintrag in hass.spaeter:
            hass.spaeter.remove(eintrag)

    return abbrechen


def async_dispatcher_send(hass: FakeHass, signal: str) -> None:
    for rueckruf in list(hass.signale.get(signal, [])):
        rueckruf()


def async_dispatcher_connect(hass: FakeHass, signal: str, rueckruf: Callable[[], None]) -> Callable[[], None]:
    hass.signale.setdefault(signal, []).append(rueckruf)
    return lambda: hass.signale[signal].remove(rueckruf)


def async_get_clientsession(hass: FakeHass) -> Sitzung:
    return SITZUNG


def add_extra_js_url(hass: FakeHass, url: str) -> None:
    hass.extra_js.append(url)


def remove_extra_js_url(hass: FakeHass, url: str) -> None:
    hass.extra_js.remove(url)


@dataclass
class StaticPathConfig:
    url_path: str
    path: str
    cache_headers: bool = True


class ConfigEntry:
    def __init__(self, hass: FakeHass, options: dict[str, Any], *, entry_id: str = "eintrag1") -> None:
        self.hass = hass
        self.entry_id = entry_id
        self.title = "Kaufwünsche"
        self.options = options
        self.data: dict[str, Any] = {}
        self.runtime_data: Any = None
        self.state = ConfigEntryState.NOT_LOADED
        self.beim_entladen: list[Callable[[], Any]] = []

    def __class_getitem__(cls, _: Any) -> type[ConfigEntry]:
        return cls

    def async_on_unload(self, funktion: Callable[[], Any]) -> None:
        self.beim_entladen.append(funktion)

    def add_update_listener(self, zuhoerer: Any) -> Callable[[], None]:
        return lambda: None

    async def entladen(self) -> None:
        from custom_components import kaufwuensche  # noqa: PLC0415

        assert await kaufwuensche.async_unload_entry(self.hass, self)
        while self.beim_entladen:
            self.beim_entladen.pop()()
        self.state = ConfigEntryState.NOT_LOADED


class FlowHandler:
    hass: FakeHass

    def async_show_form(
        self,
        *,
        step_id: str,
        data_schema: Any = None,
        errors: dict[str, str] | None = None,
        description_placeholders: dict[str, str] | None = None,
        **_: Any,
    ) -> dict[str, Any]:
        return {
            "type": "form",
            "step_id": step_id,
            "data_schema": data_schema,
            "errors": errors or {},
            "description_placeholders": description_placeholders,
        }

    def async_create_entry(
        self, *, data: Any, title: str | None = None, options: Any = None, **_: Any
    ) -> dict[str, Any]:
        return {"type": "create_entry", "title": title, "data": data, "options": options}


class ConfigFlow(FlowHandler):
    def __init_subclass__(cls, domain: str | None = None, **kwargs: Any) -> None:
        super().__init_subclass__(**kwargs)
        cls.domain = domain

    async def async_set_unique_id(self, unique_id: str) -> None:
        self.unique_id = unique_id

    def _abort_if_unique_id_configured(self) -> None:
        return None


class OptionsFlow(FlowHandler):
    config_entry: ConfigEntry


# ---------------------------------------------------------------- Entitäten


class Entity:
    hass: Any = None
    entity_id: str | None = None
    _attr_has_entity_name = False
    _attr_should_poll = True
    _attr_unique_id: str | None = None
    _attr_device_info: Any = None
    _attr_name: str | None = None
    _attr_icon: str | None = None

    @property
    def unique_id(self) -> str | None:
        return self._attr_unique_id

    async def async_added_to_hass(self) -> None:
        pass

    def async_on_remove(self, funktion: Callable[[], None]) -> None:
        self.__dict__.setdefault("_beim_entfernen", []).append(funktion)

    def async_write_ha_state(self) -> None:
        if self.hass is None:
            raise RuntimeError("Entität ist nicht hinzugefügt")
        attribute = dict(self.extra_state_attributes or {})
        self.hass.states.setzen(self.entity_id, self.native_value, attribute)
        self.__dict__["schreibvorgaenge"] = self.__dict__.get("schreibvorgaenge", 0) + 1


class SensorEntity(Entity):
    native_value: Any = None
    extra_state_attributes: Any = None


class Platform(StrEnum):
    SENSOR = "sensor"


class DeviceEntryType(StrEnum):
    SERVICE = "service"


@dataclass(kw_only=True)
class DeviceInfo:
    identifiers: set[tuple[str, str]]
    name: str
    manufacturer: str | None = None
    model: str | None = None
    entry_type: DeviceEntryType | None = None
    sw_version: str | None = None


class Registry:
    def __init__(self, hass: FakeHass) -> None:
        self._hass = hass

    def async_get(self, entity_id: str) -> Any:
        return self._hass.entitaeten.get(entity_id)


class _Selektor:
    def __init__(self, konfig: Any = None) -> None:
        self.konfig = konfig or {}


class TextSelectorType(StrEnum):
    PASSWORD = "password"


def _konfig(**werte: Any) -> dict[str, Any]:
    return dict(werte)


def installieren() -> None:
    """Attrappen als Module registrieren."""
    _modul(
        "voluptuous",
        Invalid=Invalid,
        Required=Required,
        Optional=Optional,
        Schema=Schema,
        Marker=Marker,
        ALLOW_EXTRA="allow_extra",
    )
    _modul("aiohttp", ClientError=ClientError, ClientConnectorError=ClientConnectorError, ClientTimeout=ClientTimeout)
    _modul("homeassistant")
    _modul("homeassistant.const", Platform=Platform)
    _modul(
        "homeassistant.core",
        callback=callback,
        HomeAssistant=FakeHass,
        ServiceCall=ServiceCall,
        ServiceResponse=dict,
        SupportsResponse=SupportsResponse,
        State=State,
    )
    _modul(
        "homeassistant.exceptions",
        HomeAssistantError=HomeAssistantError,
        ServiceValidationError=ServiceValidationError,
        ConfigEntryNotReady=ConfigEntryNotReady,
    )
    _modul(
        "homeassistant.config_entries",
        ConfigEntry=ConfigEntry,
        ConfigEntryState=ConfigEntryState,
        ConfigFlow=ConfigFlow,
        ConfigFlowResult=dict,
        OptionsFlow=OptionsFlow,
    )
    _modul("homeassistant.components")
    _modul(
        "homeassistant.components.frontend", add_extra_js_url=add_extra_js_url, remove_extra_js_url=remove_extra_js_url
    )
    _modul("homeassistant.components.http", StaticPathConfig=StaticPathConfig)
    _modul("homeassistant.components.sensor", SensorEntity=SensorEntity)
    _modul("homeassistant.helpers")
    _modul(
        "homeassistant.helpers.config_validation",
        config_entry_only_config_schema=lambda domain: {"nur_eintraege": domain},
    )
    _modul("homeassistant.helpers.typing", ConfigType=dict)
    _modul("homeassistant.helpers.aiohttp_client", async_get_clientsession=async_get_clientsession)
    _modul(
        "homeassistant.helpers.dispatcher",
        async_dispatcher_send=async_dispatcher_send,
        async_dispatcher_connect=async_dispatcher_connect,
    )
    _modul(
        "homeassistant.helpers.event",
        async_call_later=async_call_later,
        async_track_time_change=async_track_time_change,
    )
    _modul("homeassistant.helpers.entity_registry", async_get=Registry)
    _modul("homeassistant.helpers.device_registry", DeviceInfo=DeviceInfo, DeviceEntryType=DeviceEntryType)
    _modul("homeassistant.helpers.entity_platform", AddEntitiesCallback=Callable)
    _modul(
        "homeassistant.helpers.selector",
        BooleanSelector=_Selektor,
        TextSelector=_Selektor,
        TextSelectorConfig=_konfig,
        TextSelectorType=TextSelectorType,
    )
    _modul("homeassistant.util")
    _modul("homeassistant.util.dt", utcnow=UHR.utcnow, now=UHR.now)
