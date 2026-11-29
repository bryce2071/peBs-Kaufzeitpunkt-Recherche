"""Dateizugriffe der Kaufwünsche (blockierend, laufen über ``hass.async_add_executor_job``).

Gleiche Dateien und gleiches Format wie die frühere Pyscript-Fassung:
- ``<config>/kaufwuensche/kaufwuensche.json`` – Wünsche, Papierkorb, Einstellungen, Stand der Läufe
- ``<config>/kaufwuensche/sicherung-JJJJ-MM-TT.json`` – tägliche Sicherung (14 Tage)
- ``<config>/kaufwuensche/sofort.json`` – API-Token und Adresse der geplanten Aufgabe, Rechte 600
"""

from __future__ import annotations

import contextlib
import glob
import json
import os
import shutil
import stat
from typing import Any


def datei_lesen(pfad: str) -> dict[str, Any]:
    """{"daten": …} bzw. {"fehlt": True} oder {"defekt": Grund}."""
    if not os.path.exists(pfad):
        return {"fehlt": True}
    try:
        with open(pfad, encoding="utf-8") as datei:
            daten = json.load(datei)
        if not isinstance(daten, dict):
            raise ValueError("kein JSON-Objekt")
    except (OSError, ValueError) as err:
        return {"defekt": str(err)[:200]}
    return {"daten": daten}


def defekt_beiseite(pfad: str, zeit: str) -> bool:
    """Legt eine nicht lesbare Datei als ``….defekt-<zeit>`` beiseite."""
    try:
        os.replace(pfad, f"{pfad}.defekt-{zeit}")
    except OSError:
        return False
    return True


def letzte_sicherung(ordner: str) -> dict[str, Any]:
    """Neueste lesbare Sicherung: {"daten": …, "datei": Name} oder {}."""
    for pfad in sorted(glob.glob(os.path.join(ordner, "sicherung-*.json")), reverse=True):
        try:
            with open(pfad, encoding="utf-8") as datei:
                daten = json.load(datei)
        except (OSError, ValueError):
            continue
        if isinstance(daten, dict):
            return {"daten": daten, "datei": os.path.basename(pfad)}
    return {}


def datei_schreiben(pfad: str, text: str, seq: int, zustand: dict[str, Any]) -> bool:
    """Schreibt atomar. Ein älterer Stand (kleinere ``seq``) überschreibt nie einen neueren."""
    with zustand["lock"]:
        if seq < zustand.get("geschrieben", 0):
            return False
        os.makedirs(os.path.dirname(pfad), exist_ok=True)
        tmp = pfad + ".tmp"
        with open(tmp, "w", encoding="utf-8") as datei:
            datei.write(text)
            datei.flush()
            os.fsync(datei.fileno())
        os.replace(tmp, pfad)
        zustand["geschrieben"] = seq
        return True


def sichern(pfad: str, ordner: str, tag: str, anzahl: int) -> bool:
    """Kopiert die Datei nach ``sicherung-<tag>.json`` und behält die neuesten ``anzahl`` Sicherungen."""
    if not os.path.exists(pfad):
        return False
    shutil.copy2(pfad, os.path.join(ordner, f"sicherung-{tag}.json"))
    for alt in sorted(glob.glob(os.path.join(ordner, "sicherung-*.json")), reverse=True)[anzahl:]:
        with contextlib.suppress(OSError):
            os.remove(alt)
    return True


def sofort_lesen(pfad: str) -> dict[str, Any]:
    """Token und Adresse der geplanten Aufgabe; fehlt die Datei oder ist sie unlesbar: {}.
    Hat die Datei lockerere Rechte als 600 (z. B. von Hand angelegt), werden sie dabei verschärft."""
    if not os.path.exists(pfad):
        return {}
    with contextlib.suppress(OSError):
        if stat.S_IMODE(os.stat(pfad).st_mode) != 0o600:
            os.chmod(pfad, 0o600)
    try:
        with open(pfad, encoding="utf-8") as datei:
            daten = json.load(datei)
    except (OSError, ValueError):
        return {}
    return daten if isinstance(daten, dict) else {}


def sofort_schreiben(pfad: str, daten: dict[str, Any] | None) -> bool:
    """Schreibt Token/Adresse atomar mit Rechten 600 (nur der Besitzer darf lesen); ``None`` löscht die Datei."""
    if daten is None:
        if os.path.exists(pfad):
            os.remove(pfad)
        return True
    os.makedirs(os.path.dirname(pfad), exist_ok=True)
    tmp = pfad + ".tmp"
    fd = os.open(tmp, os.O_WRONLY | os.O_CREAT | os.O_TRUNC, 0o600)
    with os.fdopen(fd, "w", encoding="utf-8") as datei:
        json.dump(daten, datei)
        datei.flush()
        os.fsync(datei.fileno())
    with contextlib.suppress(OSError):
        os.chmod(tmp, 0o600)
    os.replace(tmp, pfad)
    return True
