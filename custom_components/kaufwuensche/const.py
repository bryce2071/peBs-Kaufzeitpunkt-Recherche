"""Konstanten der Integration Kaufwünsche."""

from __future__ import annotations

DOMAIN = "kaufwuensche"
NAME = "Kaufwünsche"
VERSION = "1.11.0"

# Daten: <config>/kaufwuensche/ (dieselben Dateien wie in der früheren Pyscript-Fassung)
ORDNER = "kaufwuensche"
DATEI = "kaufwuensche.json"  # Wünsche, Papierkorb, Einstellungen, Stand der Läufe
SOFORT_DATEI = "sofort.json"  # API-Token und Adresse der geplanten Aufgabe, Rechte 600
SICHERUNGEN = 14  # tägliche Sicherungen sicherung-JJJJ-MM-TT.json

# Anzeige
SENSOR = "sensor.kaufwuensche"
SIGNAL_AKTUALISIERT = f"{DOMAIN}_aktualisiert"

# Karte (wird auf allen Dashboards automatisch geladen)
STATIC_URL = "/kaufwuensche_dateien"
KARTE_DATEI = "kaufwuensche-karte.js"
KARTE_URL = f"{STATIC_URL}/{KARTE_DATEI}?v={VERSION}"

# Routine-Schnittstelle von Claude (geplante Aufgabe sofort starten)
ROUTINE_BETA = "experimental-cc-routine-2026-04-01"
ANTHROPIC_VERSION = "2023-06-01"
ROUTINEN_SEITE = "https://claude.ai/code/routines"
SOFORT_PAUSE = 45  # Sekunden sammeln, damit mehrere Änderungen kurz hintereinander nur einen Lauf starten
SOFORT_MAX_STUNDE = 10  # eigene Bremse (die Schnittstelle erlaubt 30 Starts pro Stunde und Aufgabe)
SOFORT_MAX_IDS = 6  # so viele volle Recherchen schafft ein Lauf

# Zeitplan (Ortszeit): Stunde, Minute
ZEIT_AUFRAEUMEN = (0, 2)  # abgelaufene Angebote, Papierkorb und alte Gekaufte entfernen
ZEIT_SICHERUNG = (3, 40)  # Sicherung des Tages
ZEIT_MORGENS = (7, 30)  # Angebotsstart, letzter Tag, Frist, ausgefallene Recherche melden

# Optionen der Integration
OPT_PLAN = "plan"  # Uhrzeiten der planmäßigen Recherche (nur Anzeige in der Karte), z. B. „05:37, 19:37“
OPT_LINK = "link"  # Dashboard-Adresse der Liste – Tippen auf eine Meldung öffnet den Wunsch

# Felder nur im Dialog – Adresse und Token landen in sofort.json, nie in den Optionen des Eintrags
FELD_ROUTINE = "routine"
FELD_TOKEN = "token"
FELD_TOKEN_ENTFERNEN = "token_entfernen"

# Einmalschlüssel für die Token-Eingabe in der Karte: 5 Minuten gültig, einmal verwendbar
SCHLUESSEL_S = 300
SCHLUESSEL_BYTES = 512

# Dienste (kaufwuensche.<name>)
DIENSTE = (
    "liste",
    "speichern",
    "aktion",
    "loeschen",
    "wiederherstellen",
    "papierkorb_leeren",
    "einstellungen",
    "recherche_speichern",
    "lauf",
    "test",
    "schluessel_vorbereiten",
    "schluessel_setzen",
)
NUR_ANTWORT = ("liste", "schluessel_vorbereiten")

# Frühere Pyscript-Fassung (pyscript/kaufwuensche.py): solange sie läuft, wartet die Integration
PYSCRIPT_DIENST = ("pyscript", "kaufwuensche_liste")

# Optional: Meldungen zusätzlich per WhatsApp über eine WhatsApp-Brücke mit diesem Dienst
WHATSAPP_DIENST = ("wa_bridge", "send_message")
MELDEN_ZEITLIMIT_S = 30
