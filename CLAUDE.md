# Hinweise für Claude

## Versionsnummern und Releases

- Jede Änderung an `custom_components/` bekommt eine neue Versionsnummer `x.y.z`: Fehlerbehebung → z, neue Funktion → y, große Umstellung → x.
- Die Nummer steht an diesen Stellen und muss überall gleich sein:
  - `custom_components/kaufwuensche/manifest.json` („version“)
  - `custom_components/kaufwuensche/const.py` (`VERSION`)
  - `custom_components/kaufwuensche/frontend/kaufwuensche-karte.js` (`KW_VERSION`)
- Nach dem Push auf `main` legt die Action „Release“ (`.github/workflows/release.yml`) Tag und GitHub-Release mit dieser Nummer an (ohne „v“, z. B. `1.4.0`). Die Commit-Texte seit dem letzten Release werden zu den Release-Notes, die Home Assistant im Update-Dialog zeigt – deshalb als Betreff „x.y.z: Was ist neu“ und darunter kurz auf Deutsch, was sich ändert.
- Ohne neue Nummer gibt es kein Release, und der Marketplace in Home Assistant bietet kein Update an; die Action schlägt dann fehl. Tags und Releases nicht von Hand anlegen oder verschieben.
- In Home Assistant installieren: warten, bis GitHub das Release in der Liste zeigt (`gh api repos/bryce2071/peBs-Kaufzeitpunkt-Recherche/releases --jq '.[0].tag_name'` ergibt `x.y.z`; das dauert manchmal einige Minuten, vorher sieht es der Marketplace nicht), dann im Marketplace `update_information` und `download` für dieses Repo, danach Home Assistant neu starten.

## Position halten (gemeinsamer Baustein)

- `PebsPosition` steht vor den übrigen gemeinsamen Bausteinen und ist in allen peBs-Karten gleich (zuletzt aus peBs
  Kostenaufstellung 1.6.0) – Änderungen in allen Karten mitziehen. Eingebunden mit `PebsPosition.anbinden(this.shadowRoot)`
  direkt nach `attachShadow`: Was angetippt wurde, bleibt beim Neuzeichnen an seiner Stelle (verschwindet es, rückt das
  Nächste nach); ohne Tippen bleibt stehen, was oben im Bild ist. Eigenes Rollen, Mausrad, Tasten und eine Größenänderung
  des Bildes (Handy-Tastatur) beenden den Halt.
- Von selbst rollt die Karte nur über `PebsPosition.zeigen(el)`: nur so weit, dass der Anfang zu sehen ist
  (`{ ganz: true }`: das ganze Element, wenn es passt) – kein `scrollIntoView` mit `block: "start"`/`"center"`, nie von
  selbst ganz nach oben. `{ oben: true }` nur für Sprünge aus einer anderen Karte (Link mit Parameter).
- `PebsPosition` ab 1.11.1: fängt `wurzel.innerHTML = …` ab und hält die Höhe der Karte, bis die neue `ha-card` ihren
  Inhalt zeigt (Lit zeichnet erst im nächsten Microtask – vorher rollte die Seite beim Tippen ganz nach oben); beim
  Tippen gelten zuerst Elemente mit `data-…`/`id`, dann erst Klassen. Gleich in allen peBs-Karten (seit 24.12.2026).

## peBs-Verbund (ab 1.11.0)

- Zentrale im peBs Assistenten (ab 1.69.0, Beschreibung dort in `docs/verbund.md`). Keine eigenen Einträge, kein
  `verbund_suchen`. `logik.wg_schluessel` = `PebsWeitergeben.schluessel` der Karte (Quelle `VERBUND_QUELLE` =
  `KW_HERKUNFT`), `logik.verbund_schluessel(w)`: Schlüssel aller Bereiche eines Wunsches wie in `_wg` der Karte
  (`<id>:<Bereich>` aus `VERBUND_TEILE` und `<id>:angebot:<shop>|<preis>|<von>|<bis>` – `_js_text` bildet `${…}` aus
  JavaScript nach). Ändern sich die ids in der Karte, hier mitziehen. `kern._aktion` meldet gekauft → erledigt und
  aus „gekauft“ wieder aktiv → offen (`logik.verbund_meldungen`) an `pebs_assistent.verbund_status` – die Zentrale
  hakt Aufgaben in peBs Familienaufgaben ab und legt Claude-Fragen ab. Erklärung in der Hilfe neben „Weitergeben“.
  Tests: `test_gekauft_schliesst_aufgaben_im_verbund`, `test_verbund_schluessel_wie_in_der_karte`.
