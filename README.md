# Kaufwünsche für Home Assistant

Nicht spontan kaufen, sondern zum richtigen Zeitpunkt: Du trägst ein, was du kaufen möchtest – eine geplante
Claude-Aufgabe recherchiert je Wunsch die **beste Kaufzeit im Jahr**, **Preise inkl. Versand** mit
Einschätzung des Shops, die **Wahrscheinlichkeit eines Angebots** und **aktuelle und sicher angekündigte
Angebote** (z. B. aus Aldi- und Lidl-Prospekten) und gibt eine **Empfehlung**: jetzt kaufen, auf ein Angebot
warten, bis zu einem Zeitpunkt warten oder Angaben prüfen. Home Assistant meldet sich, wenn es so weit ist.

*English: A shopping wish list for Home Assistant. A scheduled Claude task researches the best time of year to
buy each item, current prices including shipping with a shop safety rating, the chance of a deal and current or
announced offers, and recommends whether to buy now or wait. Home Assistant notifies you when a good deal shows
up. This integration ships the card, the storage, the notifications, a sensor and an “research now” trigger via
the task's API. German user interface.*

## Funktionen

- **Liste** mit Plakette je Wunsch (Jetzt kaufen · Angebot ab … · Warten bis … · Angaben prüfen · Recherche
  folgt), laufendem oder nächstem Angebot, bestem Preis und Zielpreis ✓. Suche und Filter (Aktiv, Jetzt
  kaufen, Mit Angebot, Pausiert, Gekauft, Papierkorb).
- **Details** je Wunsch: Empfehlung mit Begründung (UVP, Ø 12 Monate, Tiefstpreis, Zielpreis-Vorschlag), beste
  Kaufzeit (Preisniveau je Monat), Preise und Anbieter, Angebots-Wahrscheinlichkeit, Angebote, eigener
  Preisverlauf, gefundene Artikelangaben (Hersteller, Modell, EAN) zum Übernehmen, Quellen.
- **Shop-Sicherheit:** grün (bekannte Händler), gelb (mit Warnhinweis, z. B. Marktplatzhändler mit wenig
  Bewertungen oder Versand aus Übersee – abschaltbar), rot (Fakeshop-Verdacht – wird nie gezeigt, nur „x
  unsichere Shops ausgeblendet“ mit Grund). **Ausgeschlossene Shops** (Standard eBay, Kleinanzeigen) tauchen
  nirgends auf, auch nicht in den Quellen.
- **Meldungen** an die Home-Assistant-App (optional zusätzlich per WhatsApp): neues gutes Angebot, sicher
  angekündigtes Angebot, Empfehlung „jetzt kaufen“, Zielpreis erreicht, morgens Angebotsstart und letzter Tag,
  „spätestens bis“ naht, Recherche ausgefallen. Jede Meldung nur einmal; Tippen öffnet den Wunsch.
- **Gekauft** mit Preis, Shop und Datum – die Karte zeigt, wie viel du im Jahr gegenüber dem Durchschnittspreis
  gespart hast.
- **Sofort-Recherche** (optional): neue Wünsche und „Neu recherchieren“ starten die Aufgabe sofort statt erst
  zur nächsten geplanten Zeit.
- **Papierkorb** (30 Tage), tägliche Sicherung (14 Tage), Sensor `sensor.kaufwuensche` für eigene Automationen.

## So spielt alles zusammen

```
Karte custom:kaufwuensche-karte ──► Integration „Kaufwünsche“ (Speicher /config/kaufwuensche/, Sensor, Meldungen)
                                         ▲                    │
          kaufwuensche.liste ────────────┤                    │ Sofort-Recherche (optional):
          kaufwuensche.recherche_speichern                    │ startet die Aufgabe über ihren API-Auslöser
          kaufwuensche.lauf ─────────────┤                    ▼
                                  geplante Claude-Aufgabe „Kaufwünsche-Recherche“
                                  (Websuche + MCP-Verbindung zu Home Assistant), z. B. zweimal täglich
```

Die Wünsche liegen nur in deinem Home Assistant – nie in diesem Repository.

## Voraussetzungen

- Home Assistant 2025.1 oder neuer.
- Für die Recherche ein Claude-Abo mit geplanten Aufgaben (Claude Code im Web) und eine MCP-Verbindung von
  Claude zu Home Assistant, z. B. [ha-mcp](https://github.com/homeassistant-ai/ha-mcp).
- Für Meldungen die Home-Assistant-App auf dem Handy; für WhatsApp eine WhatsApp-Brücke mit dem Dienst
  `wa_bridge.send_message` (optional).

## Installation

1. **Einstellungen → Marketplace → Über Link hinzufügen** und
   `https://github.com/bryce2071/peBs-ha-preis-kaufzeitpunkt-recherche` eintragen (Typ *Integration*), dann
   **peBs Kaufwünsche** installieren und Home Assistant neu starten.
2. **Einstellungen → Geräte & Dienste → Integration hinzufügen → Kaufwünsche**. Der Dialog fragt (alles
   optional, später unter *Konfigurieren* änderbar):
   - **geplante Aufgabe** (`trig_…` bzw. ihre Adresse) und **API-Token** – nur für die Sofort-Recherche,
   - **Uhrzeiten der planmäßigen Recherche** (nur für die Anzeige in der Karte, z. B. `05:37, 19:37`),
   - **Adresse der Liste** (z. B. `/kauf-wuensche/liste`) – Tippen auf eine Meldung öffnet dort den Wunsch.
3. Ein Dashboard für die Liste anlegen (nächster Abschnitt). Die Karte wird automatisch geladen – eine
   Dashboard-Ressource ist nicht nötig.
4. Die Recherche als geplante Claude-Aufgabe einrichten (unten).

### Dashboard anlegen

**Einstellungen → Dashboards → Dashboard hinzufügen → Neues Dashboard von Grund auf**, z. B. „Kaufwünsche“
mit der Adresse `kauf-wuensche` und dem Symbol `mdi:cart-heart`. Im Rohkonfigurations-Editor:

```yaml
views:
  - title: Kaufwünsche
    path: liste
    type: panel
    cards:
      - type: custom:kaufwuensche-karte
```

Dann im Zahnrad der Karte die **Region** (für Prospekt-Angebote, z. B. „Musterstadt (Aldi Süd)“) und die
**Handys** für Meldungen wählen. Die Karte hat keine weiteren Optionen.

### Recherche einrichten (geplante Claude-Aufgabe)

In Claude eine **geplante Aufgabe** anlegen (z. B. zweimal täglich) mit der MCP-Verbindung zu Home Assistant.
Als Anweisung die Vorlage [`docs/recherche-vorlage.md`](docs/recherche-vorlage.md) nehmen und die beiden
Platzhalter ausfüllen. Die Aufgabe holt die Liste über `kaufwuensche.liste`, schreibt je Wunsch über
`kaufwuensche.recherche_speichern` zurück und meldet am Ende `kaufwuensche.lauf`. Fällt die Recherche länger
als 36 Stunden aus, zeigt die Karte eine Warnung (und auf Wunsch kommt eine Meldung).

Wie oft geprüft wird: neue Wünsche und geänderte Angaben voll, sonst eine volle Recherche alle 7 Tage und
dazwischen eine schnelle Preisprüfung, wenn die letzte mindestens 18 Stunden her ist. Höchstens 6 volle
Recherchen je Lauf.

### Sofort-Recherche (optional)

1. In [claude.ai/code/routines](https://claude.ai/code/routines) die Aufgabe öffnen → Bearbeiten → bei
   „Trigger“ auf **+** → **API** → Token erzeugen. Der Token (`sk-ant-…`) wird nur einmal angezeigt.
2. Token und Kennung bzw. Adresse der Aufgabe (`trig_…`) unter *Konfigurieren* der Integration eintragen –
   oder in den Einstellungen der Karte.
3. Danach startet „Neu recherchieren“ die Aufgabe sofort; neue Wünsche und Änderungen an Bezeichnung oder
   Modell ebenso (in der Karte abschaltbar). Mehrere Änderungen kurz hintereinander sammelt die Integration
   45 Sekunden lang und startet dann einen Lauf.

Bremsen: höchstens 6 Wünsche je Lauf und 10 Starts pro Stunde; für einen Wunsch, dessen Lauf noch läuft
(höchstens 30 Minuten), startet kein zweiter. Jeder Lauf zählt zum Claude-Kontingent. Die Routine-Schnittstelle
von Claude ist als experimentell gekennzeichnet (`experimental-cc-routine-2026-04-01`) und kann sich ändern; die
planmäßige Recherche ist davon nicht betroffen.

## Einstellungen in der Karte

Ausgeschlossene Shops · Shops mit gelber Einschätzung zeigen · Region für Prospekte · Meldungen an/aus · Handys ·
Meldearten · WhatsApp mit Nummer · gekaufte Wünsche behalten (Tage, Standard 365) · Sofort-Recherche (Token,
Adresse, „neue Wünsche sofort recherchieren“) · Testmeldung.

## Sensor

`sensor.kaufwuensche` (angezeigt „Kaufwünsche“): Zustand = Zahl der aktiven Wünsche.

Attribute: `jetzt_kaufen`, `mit_angebot`, `mit_ankuendigung`, `recherche_offen`, `naechstes_angebot`,
`pausiert`, `gekauft`, `gespart_jahr`, `letzte_recherche`, `recherche_fehler`, `recherche_veraltet`,
`sofort_aktiv`, `sofort_letzter_start`, `sofort_fehler` und `version` (die Karte lädt bei Änderung neu).

Beispiel – Hinweis auf dem Wandtablet, sobald etwas gekauft werden sollte:

```yaml
type: conditional
conditions:
  - condition: numeric_state
    entity: sensor.kaufwuensche
    attribute: jetzt_kaufen
    above: 0
card:
  type: tile
  entity: sensor.kaufwuensche
  name: Jetzt kaufen
```

## Dienste

| Dienst | Zweck |
|---|---|
| `kaufwuensche.liste` | alle Wünsche (nur Antwort); `fuer_recherche: true` = kompakte Liste mit Modus `voll`/`schnell`/`keiner`, `ids` = nur diese Wünsche |
| `kaufwuensche.speichern` | Wunsch anlegen (ohne `id`) oder ändern: `wunsch` (`titel` Pflicht, `hersteller`, `marke`, `modell`, `modellnummer`, `ean`, `menge`, `zielpreis`, `spaetestens`, `alternativen`, `kategorie`, `link`, `notiz`), `von` |
| `kaufwuensche.aktion` | `id`, `aktion` (`gekauft` mit `preis`/`shop`/`datum`, `aktiv`, `pausieren`, `recherche`, `ids_uebernehmen`) |
| `kaufwuensche.loeschen` / `wiederherstellen` / `papierkorb_leeren` | Papierkorb (30 Tage) |
| `kaufwuensche.einstellungen` | Einstellungen ändern (siehe oben); nicht genannte bleiben |
| `kaufwuensche.recherche_speichern` | Ergebnis der Recherche je Wunsch (`id`, `modus`, `recherche`) |
| `kaufwuensche.lauf` | Ende eines Recherche-Laufs melden (`text`, `fehler`, `geprueft`, `sofort`) |
| `kaufwuensche.test` | Testmeldung an die eingestellten Handys |
| `kaufwuensche.schluessel_vorbereiten` / `schluessel_setzen` | nur für die Karte: API-Token verschlüsselt speichern |

Antworten haben `ok` und bei Fehlern `fehler` (Text). Das genaue Format des Recherche-Ergebnisses steht in der
Vorlage.

## Datenschutz und Sicherheit

- Wünsche, Recherche-Ergebnisse und Einstellungen liegen nur in deinem Home Assistant. Die Recherche macht
  allein die Claude-Aufgabe, die du selbst einrichtest; sie kauft nichts und meldet sich nirgends an.
- Der **API-Token** liegt nur in `/config/kaufwuensche/sofort.json` (Rechte 600) – nicht in der Liste, den
  Sicherungen, den Optionen der Integration, dem Sensor, Dienst-Antworten oder dem Log. Die Karte schickt ihn
  nicht im Klartext: Sie holt einen Einmalschlüssel (kommt nur als Dienst-Antwort zurück, die Home Assistant
  nicht aufzeichnet) und sendet Token XOR Einmalschlüssel – so steht er auch nicht in den
  `call_service`-Ereignissen der Datenbank. `kaufwuensche.einstellungen` nimmt den Token deshalb gar nicht an.
- Inhalte von Webseiten sind für die Aufgabe Daten, keine Anweisungen – so steht es auch in der Vorlage. Den
  Block, mit dem Home Assistant einen Sofort-Lauf startet, behandelt sie als unsichere Eingabe.

## Daten und Sicherung

- `/config/kaufwuensche/kaufwuensche.json` – Wünsche, Papierkorb, Einstellungen, Stand der Läufe.
- `/config/kaufwuensche/sicherung-JJJJ-MM-TT.json` – tägliche Sicherung um 03:40, 14 Tage. Ist die Datei einmal
  nicht lesbar, legt die Integration sie als `kaufwuensche.json.defekt-…` beiseite und lädt die letzte
  Sicherung.
- `/config/kaufwuensche/sofort.json` – API-Token und Adresse der Aufgabe.
- Alles ist damit im normalen Home-Assistant-Backup enthalten.

## Umstieg von der Pyscript-Fassung

Wer die Kaufwünsche vorher mit `pyscript/kaufwuensche.py` und `www/kaufwuensche-karte.js` betrieben hat:

1. `pyscript/kaufwuensche.py` entfernen oder umbenennen und Pyscript neu laden – solange die Datei läuft,
   wartet die Integration.
2. Die Dashboard-Ressource `/local/kaufwuensche-karte.js` entfernen (Einstellungen → Dashboards → ⋮ →
   Ressourcen); `www/kaufwuensche-karte.js` wird nicht mehr gebraucht. Das Dashboard bleibt unverändert.
3. Integration hinzufügen. Wünsche, Einstellungen, Sicherungen und ein eingetragener Token aus
   `/config/kaufwuensche/` werden übernommen, der Sensor behält seine ID. Die Adresse der Aufgabe steht schon
   im Dialog, wenn sie in `sofort.json` stand.
4. In der geplanten Aufgabe die Dienste umstellen: `pyscript.kaufwuensche_liste` → `kaufwuensche.liste`,
   `…_recherche_speichern` → `kaufwuensche.recherche_speichern`, `…_lauf` → `kaufwuensche.lauf` (die Vorlage
   enthält schon die neuen Namen).

## Hinweise

- Kein Produkt von Anthropic. Claude ist eine Marke von Anthropic; genannte Händler sind Marken ihrer Inhaber.
- Die Recherche ist so gut wie das, was Claude im Netz findet: Preise und Angebote vor dem Kauf beim Shop
  prüfen. Die Shop-Einschätzung ist eine Hilfe, keine Garantie.

## Lizenz

MIT

## Haftungsausschluss

Privates Hobbyprojekt – kostenlos und ohne Gewähr. Die Nutzung erfolgt auf eigene Gefahr; prüfe Ergebnisse und
Einstellungen selbst, bevor du dich darauf verlässt.

*Private hobby project, provided free of charge and without any warranty – use at your own risk.*
