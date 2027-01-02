/* Kaufwünsche – Karte für Home Assistant (custom:kaufwuensche-karte)
 * Liste zu kaufender Artikel mit Empfehlung, bester Kaufzeit, Preisen inkl. Versand und Shop-Einschätzung,
 * Angebots-Wahrscheinlichkeit sowie aktuellen und sicher angekündigten Angeboten.
 * Daten und Logik: Integration „Kaufwünsche“ (Dienste kaufwuensche.*, Sensor sensor.kaufwuensche) – sie lädt
 * diese Karte auf allen Dashboards. Ohne die Integration nutzt die Karte die frühere Pyscript-Fassung
 * (pyscript.kaufwuensche_*).
 * Den API-Token der Sofort-Recherche schickt die Karte an die Integration nur verschlüsselt (Token XOR
 * Einmalschlüssel aus kaufwuensche.schluessel_vorbereiten), damit er nicht im Ereignisverlauf landet.
 */
const KW_VERSION = "1.18.0";
const KW_SENSOR = "sensor.kaufwuensche";
const KW_HERKUNFT = "peBs Kaufwünsche";
const MONATE = ["Jan", "Feb", "Mär", "Apr", "Mai", "Jun", "Jul", "Aug", "Sep", "Okt", "Nov", "Dez"];
const WT = ["So", "Mo", "Di", "Mi", "Do", "Fr", "Sa"];
const KW_ICONS = {
  "Smart Home": "mdi:home-automation", "Elektronik & Computer": "mdi:laptop", "Haushalt & Wohnen": "mdi:sofa-outline",
  "Werkzeug & Baumarkt": "mdi:hammer-wrench", "Garten & Pool": "mdi:flower-outline", "Auto & Mobilität": "mdi:car-outline",
  "Kleidung & Schuhe": "mdi:tshirt-crew-outline", "Drogerie & Gesundheit": "mdi:bottle-tonic-plus-outline",
  "Lebensmittel & Getränke": "mdi:food-apple-outline", "Medien & Software": "mdi:play-box-multiple-outline",
  "Freizeit, Sport & Spiel": "mdi:soccer", "Büro & Schreibwaren": "mdi:pencil-outline",
  "Aquaristik & Tierbedarf": "mdi:fish", "Sonstiges": "mdi:shopping-outline",
};
const KW_MELDEARTEN = [
  ["jetzt", "„Jetzt kaufen“"], ["angebot", "Neues gutes Angebot"], ["angekuendigt", "Sicher angekündigtes Angebot"],
  ["start", "Angebotsstart und letzter Tag"], ["zielpreis", "Zielpreis erreicht"], ["frist", "„Spätestens bis“ naht"],
  ["lauf", "Recherche ist ausgefallen"],
];
const KW_FILTER = [
  ["aktiv", "Aktiv"], ["jetzt", "Jetzt kaufen"], ["angebot", "Mit Angebot"], ["pausiert", "Pausiert"],
  ["gekauft", "Gekauft"], ["papierkorb", "Papierkorb"],
];

const KW_TOKEN_RE = /^sk-ant-[A-Za-z0-9_\-]{20,400}$/;
const kwB64enc = (bytes) => { let t = ""; bytes.forEach((b) => { t += String.fromCharCode(b); }); return btoa(t); };
const kwB64dec = (str) => Uint8Array.from(atob(String(str || "")), (c) => c.charCodeAt(0));
const kwEsc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const kwUrl = (u) => (/^https?:\/\/[^\s<>"'`\\]+$/i.test(String(u || "")) ? String(u) : "");
const kwEurF = new Intl.NumberFormat("de-DE", { style: "currency", currency: "EUR" });
const kwEur = (x) => (x === null || x === undefined || x === "" || isNaN(Number(x)) ? "–" : kwEurF.format(Number(x)));
const kwIso = (d) => d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
const kwHeute = () => kwIso(new Date());
const kwTag = (iso) => {
  if (!iso) return "";
  const d = new Date(String(iso).slice(0, 10) + "T12:00:00");
  if (isNaN(d)) return String(iso);
  return WT[d.getDay()] + " " + String(d.getDate()).padStart(2, "0") + "." + String(d.getMonth() + 1).padStart(2, "0") + ".";
};
const kwDatum = (iso) => {
  if (!iso) return "";
  const t = String(iso).slice(0, 10).split("-");
  return t.length === 3 ? t[2] + "." + t[1] + "." + t[0] : String(iso);
};
const kwStand = (iso) => {
  if (!iso) return "";
  const d = new Date(iso);
  if (isNaN(d)) return String(iso);
  const uhr = String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0");
  const h = new Date();
  const g = new Date(h.getTime() - 86400000);
  if (kwIso(d) === kwIso(h)) return "heute " + uhr;
  if (kwIso(d) === kwIso(g)) return "gestern " + uhr;
  return kwTag(kwIso(d)) + " " + uhr;
};
const kwArt = (a, heute) => {
  if (a.bis && a.bis < heute) return "abgelaufen";
  if (a.von && a.von > heute) return "angekuendigt";
  return "aktuell";
};
const kwTageBis = (iso, heute) => Math.round((new Date(iso + "T12:00:00") - new Date(heute + "T12:00:00")) / 86400000);
const kwEanOk = (e) => {
  if (!/^(\d{8}|\d{12,14})$/.test(e)) return false;
  const z = e.split("").map(Number);
  let s = 0;
  z.slice(0, -1).reverse().forEach((v, i) => { s += v * (i % 2 === 0 ? 3 : 1); });
  return (10 - (s % 10)) % 10 === z[z.length - 1];
};

// ------------------------------------------------------------------ Position halten (gleich in allen peBs-Karten)
// Was man antippt, bleibt beim Neuzeichnen der Karte genau an seiner Stelle auf dem Bildschirm – auch wenn sie kurz
// nachlädt (solange hält die Karte ihre Höhe). Verschwindet es (z. B. ein erledigter Eintrag), rückt das Nächste an
// seine Stelle. Zeichnet die Karte ohne Tippen neu (neue Daten), bleibt stehen, was oben im Bild ist. Rollt man selbst
// (Wischen, Mausrad, Tasten), tippt man außerhalb der Karte oder ändert sich die Größe des Bildes (Tastatur auf dem
// Handy), hält der Baustein nichts mehr fest; Elemente in einem Fenster über der Seite hält er nie. Von selbst rollt
// eine Karte nie mehr ganz nach oben: PebsPosition.zeigen(el) bringt Aufgeklapptes nur so weit ins Bild, dass sein
// Anfang zu sehen ist ({ ganz: true }: das ganze Element, wenn es passt); nur Sprünge aus einer anderen Karte dürfen
// mit { oben: true } an den oberen Rand. Erkannt werden Elemente am Merkmal (data-…, id, name, for, href; sonst Tag und
// Klassen) und ihrer Nummer darunter – so übersteht der Halt das Neuzeichnen (innerHTML).
// „Weitere zeigen“ (Attribut data-pebs-weiter am Knopf, bei Umschaltern nur im zugeklappten Zustand): gehalten wird,
// was über dem Knopf steht, nicht der Knopf oder das Nächste – neue Zeilen wachsen nach unten, die Ansicht bleibt stehen.
// Einbinden: PebsPosition.anbinden(this.shadowRoot) direkt nach attachShadow; mehrfaches Anbinden schadet nicht.
class PebsPosition {
  static anbinden(wurzel) {
    if (!wurzel || typeof MutationObserver === "undefined" || typeof wurzel.addEventListener !== "function") return null;
    let p = PebsPosition.gebunden.get(wurzel);
    if (!p) {
      try {
        p = new PebsPosition(wurzel);
      } catch (_e) {
        return null; // Tests ohne echtes DOM: ohne Halt
      }
      PebsPosition.gebunden.set(wurzel, p);
    }
    return p;
  }

  // Element ins Bild bringen, ohne zu springen: nur wenn sein Anfang nicht zu sehen ist, und nur so weit wie nötig.
  static zeigen(el, { oben = false, ganz = false, glatt = true } = {}) {
    if (!el?.isConnected || typeof el.getBoundingClientRect !== "function") return;
    for (const w of [el.shadowRoot, el.getRootNode?.()]) {
      const p = w && PebsPosition.gebunden.get(w);
      if (!p) continue;
      p.loslassen(); // die Karte will selbst dorthin – nichts mehr festhalten …
      p.frei = Date.now() + 1200; // … auch nicht beim gleich folgenden Neuzeichnen
    }
    const r = el.getBoundingClientRect();
    if (!r.height && !r.width) return;
    const kopf = PebsPosition.kopf(el);
    const hoehe = window.innerHeight || document.documentElement.clientHeight || 0;
    let dy = 0;
    if (oben || r.top < kopf) dy = r.top - kopf - 8;
    else {
      // so viel vom Anfang soll zu sehen sein: ein Drittel des Bildes – mit ganz das ganze Element, wenn es passt
      const passt = ganz && r.height <= hoehe - kopf - 16;
      const anfang = passt ? r.height : Math.min(r.height, Math.max(80, (hoehe - kopf) * 0.33));
      if (r.top + anfang > hoehe) dy = Math.min(r.top + anfang - hoehe + 8, r.top - kopf - 8);
    }
    if (Math.abs(dy) >= 1) PebsPosition.rollen(el, dy, glatt);
  }

  // Unterkante der Kopfleiste von Home Assistant (Titel und Tabs) – darunter beginnt das Sichtbare
  static kopf(start) {
    let n = start;
    for (let i = 0; i < 40 && n; i += 1) {
      const host = n.getRootNode?.()?.host;
      if (!host) break;
      if (host.localName === "hui-root") {
        const r = host.shadowRoot?.querySelector(".header")?.getBoundingClientRect();
        if (r) return r.height > 0 ? Math.max(0, r.bottom) : 0;
        break;
      }
      n = host;
    }
    try {
      const h = parseFloat(getComputedStyle(document.documentElement).getPropertyValue("--header-height"));
      return Number.isFinite(h) && h > 0 ? h : 56;
    } catch (_e) {
      return 56;
    }
  }

  // Der Bereich, in dem die Karte rollt (in Home Assistant meist die ganze Seite)
  static rollbar(start) {
    for (let n = start; n;) {
      n = n.assignedSlot || n.parentElement || n.parentNode?.host || null;
      if (!n || n === document.body || n === document.documentElement) break;
      let oy = "";
      try {
        oy = getComputedStyle(n).overflowY;
      } catch (_e) {
        oy = "";
      }
      if (["auto", "scroll", "overlay"].includes(oy) && n.scrollHeight > n.clientHeight + 1) return n;
    }
    return document.scrollingElement || document.documentElement;
  }

  // Rollen; gibt den Bereich zurück und wie weit er sich (sofort) bewegt hat
  static rollen(start, dy, glatt = false) {
    const s = PebsPosition.rollbar(start);
    const vorher = s.scrollTop;
    let ruhig = false;
    try {
      ruhig = matchMedia("(prefers-reduced-motion: reduce)").matches;
    } catch (_e) {
      ruhig = false;
    }
    try {
      s.scrollBy({ top: dy, behavior: glatt && !ruhig ? "smooth" : "instant" });
    } catch (_e) {
      s.scrollTop += dy;
    }
    return { s, bewegt: s.scrollTop - vorher };
  }

  // Merkmal eines Elements, das das Neuzeichnen übersteht (leer: keins)
  static merkmal(el) {
    if (!el || el.nodeType !== 1 || !el.attributes) return "";
    const teile = [];
    for (const a of el.attributes) {
      const stark = (a.name.startsWith("data-") && !a.name.startsWith("data-pebs")) ||
        ["id", "name", "for", "href"].includes(a.name);
      if (stark && a.value.length <= 300) teile.push(`[${a.name}="${window.CSS.escape(a.value)}"]`);
    }
    if (teile.length) return el.localName + teile.join("");
    const klassen = [...(el.classList || [])].filter((k) => !/^(auf|zu|offen|aktiv|an|aus|busy|laeuft|neu|gewaehlt|markiert)$/.test(k));
    return klassen.length ? el.localName + klassen.map((k) => `.${window.CSS.escape(k)}`).join("") : "";
  }

  static global() {
    if (PebsPosition.angemeldet) return;
    PebsPosition.angemeldet = true;
    const nutzer = () => {
      const t = Date.now();
      for (const p of PebsPosition.alle) {
        if (!p.wurzel.host?.isConnected) PebsPosition.alle.delete(p); // kommt beim nächsten Tippen wieder dazu
        p.bewegt = t;
        p.loslassen();
      }
    };
    let startY = null;
    window.addEventListener("wheel", nutzer, { passive: true, capture: true });
    window.addEventListener("touchstart", (ev) => { startY = ev.touches?.[0]?.clientY ?? null; }, { passive: true, capture: true });
    window.addEventListener("touchmove", (ev) => {
      const y = ev.touches?.[0]?.clientY;
      if (startY === null || y === undefined || Math.abs(y - startY) > 10) nutzer(); // kleines Zittern beim Tippen zählt nicht
    }, { passive: true, capture: true });
    window.addEventListener("keydown", (ev) => {
      const t = ev.composedPath?.()[0];
      if (t && (t.isContentEditable || ["input", "textarea", "select"].includes(t.localName))) return;
      if (["PageDown", "PageUp", "ArrowDown", "ArrowUp", "Home", "End", " "].includes(ev.key)) nutzer();
    }, true);
    // Ein Tipp außerhalb einer Karte (auch auf die Bildlaufleiste) beendet ihren Halt
    window.addEventListener("pointerdown", (ev) => {
      const pfad = ev.composedPath?.() || [];
      for (const p of PebsPosition.alle) if (!pfad.includes(p.wurzel)) p.loslassen();
    }, { passive: true, capture: true });
    // Tastatur auf dem Handy, Drehen, anderes Fenster: das Bild ändert sich – der Browser rollt dann selbst
    window.addEventListener("resize", nutzer, { passive: true });
    window.visualViewport?.addEventListener("resize", nutzer, { passive: true });
  }

  constructor(wurzel) {
    this.wurzel = wurzel;
    this.halt = null; // nach dem Tippen: { kette, seit, ende, max, hoehe }
    this.oben = null; // ohne Tippen: was oben im Bild ist
    this.bewegt = 0;
    this.gerollt = 0;
    this.min = null;
    this.box = null;
    this.uhr = null;
    this.bild = 0;
    this.frei = 0; // bis dahin hält der Baustein nichts fest (die Karte rollt selbst, zeigen)
    const merken = (ev) => this.tippen(ev);
    wurzel.addEventListener("pointerdown", merken, true);
    wurzel.addEventListener("click", merken, true);
    wurzel.addEventListener("change", merken, true);
    wurzel.addEventListener("keydown", (ev) => { if (ev.key === "Enter" || ev.key === " ") merken(ev); }, true);
    PebsPosition.global();
    this.zeichnenAbfangen();
    this.beob = new MutationObserver(() => this.neu());
    this.beob.observe(wurzel, { childList: true, subtree: true });
  }

  // Zeichnet die Karte alles neu (wurzel.innerHTML = …), ist die neue ha-card einen Moment lang leer. Der Browser
  // rollte dann ganz nach oben. Deshalb vorher die Höhe festhalten; neu() gibt sie wieder frei.
  zeichnenAbfangen() {
    const art = typeof ShadowRoot === "undefined" ? null : Object.getOwnPropertyDescriptor(ShadowRoot.prototype, "innerHTML")
      || Object.getOwnPropertyDescriptor(window.Element?.prototype || {}, "innerHTML");
    if (!art?.set || !(this.wurzel instanceof ShadowRoot)) return;
    const p = this;
    Object.defineProperty(this.wurzel, "innerHTML", {
      configurable: true,
      get() { return art.get.call(this); },
      set(html) {
        const host = this.host;
        if (!p.min && host?.isConnected && host.style) {
          const h = host.getBoundingClientRect().height;
          if (h && PebsPosition.rollbar(host).scrollTop >= 1) {
            p.min = { alt: host.style.minHeight };
            host.style.minHeight = `${Math.round(h)}px`;
          }
        }
        art.set.call(this, html);
      },
    });
  }

  // Die neue ha-card, solange sie ihren Inhalt noch nicht zeigt (Lit zeichnet erst im nächsten Schritt)
  unfertig() {
    const k = this.wurzel.querySelector("ha-card");
    return k?.shadowRoot && !k.shadowRoot.querySelector("slot") ? k : null;
  }

  tippen(ev) {
    const jetzt = Date.now();
    if (ev.type !== "pointerdown" && this.halt && jetzt - this.halt.seit < 800) return; // schon gemerkt
    const host = this.wurzel.host;
    if (!host?.isConnected) return;
    const pfad = ev.composedPath?.() || [];
    const ziel = pfad.find((n) => n?.nodeType === 1 && n.getRootNode?.() === this.wurzel);
    const kette = [];
    for (let el = ziel; el && kette.length < 8; el = el.parentElement) {
      const k = this.eintrag(el);
      if (k) kette.push(k);
    }
    // Eindeutige Merkmale (data-…, id) zuerst: Klassen allein treffen nach dem Aufklappen leicht die nächste Zeile
    kette.sort((a, b) => b.sel.includes("[") - a.sel.includes("["));
    const oben = this.obenFinden();
    if (oben) kette.push(oben); // zur Not: was oben im Bild ist
    const weiter = pfad.find((n) => n?.nodeType === 1 && n.hasAttribute?.("data-pebs-weiter"));
    const fest = weiter ? this.darueber(weiter) : null;
    if (fest) kette.splice(0, kette.length, fest);
    if (!kette.length) return;
    PebsPosition.alle.add(this);
    this.anschliessen();
    this.mindestEnde();
    this.halt = { kette, seit: jetzt, ende: jetzt + PebsPosition.FENSTER, max: jetzt + PebsPosition.MAX,
      hoehe: host.getBoundingClientRect().height || 0 };
    this.wecker();
  }

  // Was über einem Knopf „Weitere zeigen“ steht (am Knopf hochsteigen, bis davor etwas mit Merkmal kommt)
  darueber(knopf) {
    for (let n = knopf; n && n.getRootNode?.() === this.wurzel; n = n.parentElement) {
      const oben = n.getBoundingClientRect().top;
      for (let v = n.previousElementSibling; v; v = v.previousElementSibling) {
        const k = v.getBoundingClientRect().bottom <= oben + 1 ? this.eintrag(v) : null;
        if (k) return { ...k, danach: null, davor: null };
      }
    }
    return null;
  }

  eintrag(el) {
    const sel = PebsPosition.merkmal(el);
    if (!sel) return null;
    const r = el.getBoundingClientRect();
    if (!r.height && !r.width) return null;
    return { sel, nr: this.nummer(el, sel), top: r.top, danach: this.nachbar(el, "nextElementSibling"),
      davor: this.nachbar(el, "previousElementSibling") };
  }

  nachbar(el, richtung) {
    let n = el[richtung];
    for (let i = 0; n && i < 6; i += 1, n = n[richtung]) {
      const sel = PebsPosition.merkmal(n);
      const r = n.getBoundingClientRect();
      if (sel && (r.height || r.width)) return { sel, nr: this.nummer(n, sel), top: r.top };
    }
    return null;
  }

  nummer(el, sel) {
    try {
      return Math.max(0, [...this.wurzel.querySelectorAll(sel)].indexOf(el));
    } catch (_e) {
      return 0;
    }
  }

  finden(sel, nr) {
    try {
      return this.wurzel.querySelectorAll(sel)[nr] || null;
    } catch (_e) {
      return null;
    }
  }

  // Nach dem Neuzeichnen (MutationObserver – noch vor dem nächsten Bild)
  neu(versuch = 0) {
    const jetzt = Date.now();
    if (this.halt && jetzt > this.halt.ende) this.loslassen(false);
    const host = this.wurzel.host;
    if (!host?.isConnected) {
      this.mindestEnde();
      return;
    }
    const karte = versuch < 5 ? this.unfertig() : null;
    if (karte) { // erst messen, wenn die ha-card fertig ist – noch vor dem nächsten Bild, notfalls im nächsten
      const weiter = () => this.neu(versuch + 1);
      if (versuch < 4) Promise.resolve(karte.updateComplete).then(weiter, weiter);
      else requestAnimationFrame(weiter);
      return;
    }
    PebsPosition.alle.add(this);
    this.anschliessen(); // ab jetzt merkt sich der Baustein beim Rollen, was oben im Bild ist
    if (jetzt < this.frei) {
      // die Karte rollt gerade selbst (zeigen) – nichts festhalten
    } else if (this.halt) {
      this.halt.ende = Math.min(this.halt.max, Math.max(this.halt.ende, jetzt + PebsPosition.NACHLAUF));
      this.mindestHalten(); // erst die Höhe halten, dann messen – sonst rollt der Browser schon nach oben
      if (this.halten(this.halt.kette, true)) this.mindestEnde();
      this.wecker();
    } else if (this.oben && jetzt - this.bewegt > 400 && jetzt - this.gerollt > 200) {
      this.halten([this.oben], false); // nicht, während die Seite noch rollt (Schwung nach dem Wischen)
    }
    if (!this.halt) this.mindestEnde();
    this.oben = this.obenFinden();
  }

  halten(kette, tipp) {
    for (const k of kette) {
      let el = this.finden(k.sel, k.nr);
      let soll = k.top;
      if (!el && k.danach) el = this.finden(k.danach.sel, k.danach.nr); // das Nächste rückt an die Stelle
      if (!el && k.davor) {
        el = this.finden(k.davor.sel, k.davor.nr);
        soll = k.davor.top;
      }
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (!r.height && !r.width) continue;
      const dy = r.top - soll;
      if (Math.abs(dy) < 1) return true;
      const { s, bewegt } = PebsPosition.rollen(this.wurzel.host, dy, false);
      if (Math.abs(bewegt) >= 1 && Math.abs(el.getBoundingClientRect().top - r.top) < 0.5) {
        // bleibt beim Rollen stehen (z. B. in einem Fenster über der Seite): zurück, das Nächste versuchen
        try {
          s.scrollBy({ top: -bewegt, behavior: "instant" });
        } catch (_e) {
          s.scrollTop -= bewegt;
        }
        continue;
      }
      return true;
    }
    return !tipp;
  }

  // Was oben im Bild ist (nur wenn die Karte oben aus dem Bild ragt)
  obenFinden() {
    const host = this.wurzel.host;
    if (!host?.isConnected || typeof this.wurzel.elementFromPoint !== "function") return null;
    const kopf = PebsPosition.kopf(host);
    const h = host.getBoundingClientRect();
    if (h.top >= kopf || h.bottom <= kopf + 20) return null;
    const x = Math.min(Math.max(h.left + h.width / 2, 1), (window.innerWidth || 1) - 1);
    let el = this.wurzel.elementFromPoint(x, kopf + 12);
    for (; el && el.getRootNode?.() === this.wurzel; el = el.parentElement) {
      const k = this.eintrag(el);
      if (k) return k;
    }
    return null;
  }

  anschliessen() {
    const s = PebsPosition.rollbar(this.wurzel.host);
    if (s === this.box) return;
    const auf = s === document.scrollingElement || s === document.documentElement ? window : s;
    if (this.box) (this.box === document.scrollingElement || this.box === document.documentElement ? window : this.box)
      .removeEventListener("scroll", this.beimRollen);
    this.beimRollen = this.beimRollen || (() => {
      this.gerollt = Date.now();
      if (this.bild) return;
      this.bild = requestAnimationFrame(() => {
        this.bild = 0;
        if (!this.halt) this.oben = this.obenFinden();
      });
    });
    auf.addEventListener("scroll", this.beimRollen, { passive: true });
    this.box = s;
  }

  mindestHalten() {
    const host = this.wurzel.host;
    if (this.min || !host?.style || !this.halt?.hoehe) return;
    this.min = { alt: host.style.minHeight };
    host.style.minHeight = `${Math.round(this.halt.hoehe)}px`;
  }

  mindestEnde() {
    const host = this.wurzel.host;
    if (!this.min) return;
    if (host?.style) host.style.minHeight = this.min.alt;
    this.min = null;
  }

  wecker() {
    clearTimeout(this.uhr);
    const h = this.halt;
    if (!h) return;
    this.uhr = setTimeout(() => {
      if (this.halt === h && Date.now() >= h.ende) this.loslassen();
      else if (this.halt === h) this.wecker();
    }, Math.max(50, h.ende - Date.now() + 20));
  }

  loslassen(freigeben = true) {
    this.halt = null;
    clearTimeout(this.uhr);
    if (freigeben) this.mindestEnde();
  }
}
PebsPosition.gebunden = new WeakMap();
PebsPosition.alle = new Set();
PebsPosition.angemeldet = false;
PebsPosition.FENSTER = 2500; // so lange nach dem Tippen hält der Baustein fest …
PebsPosition.NACHLAUF = 1500; // … und nach jedem Neuzeichnen noch so lange (die Antwort des Diensts kommt später) …
PebsPosition.MAX = 10000; // … höchstens aber so lange

// ------------------------------------------------------------------ Rückmeldung beim Speichern (gleich in allen peBs-Karten)
// Der gedrückte Knopf blinkt „Wird gespeichert …“, danach steht dort „✓ Gespeichert“ oder „✗ Nicht gespeichert“ mit dem
// Grund darunter. Der Zustand hängt am Merkmal des Knopfs (Aktion, Formular, Kennung, Beschriftung) und übersteht so
// das Neuzeichnen der Karte. arbeit() meldet: false = nicht gespeichert, Text = nicht gespeichert mit Grund,
// Fehler werfen = nicht gespeichert mit Fehlertext, null = abgebrochen bzw. Rückfrage (keine Anzeige),
// alles andere = gespeichert.
class PebsSpeichern {
  constructor(wurzel) {
    this.wurzel = wurzel;
    this.stand = null;
    this.geaendert = new Set();
    try {
      const blatt = new CSSStyleSheet();
      blatt.replaceSync(PebsSpeichern.STIL);
      wurzel.adoptedStyleSheets = [...wurzel.adoptedStyleSheets, blatt];
    } catch (e) {
      /* ohne eigenen Stil: nur der Text am Knopf wechselt */
    }
    this.beobachter = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => this.anwenden());
  }

  static merkmal(knopf) {
    const attr = (el) => [...el.attributes]
      .filter((a) => /^(data-|id$|name$|value$|type$)/.test(a.name))
      .map((a) => `${a.name}=${a.value}`).join(",");
    const teile = [`${knopf.tagName}[${attr(knopf)}]`];
    const form = knopf.closest("form");
    if (form) {
      teile.push(`form[${attr(form)}]`);
      form.querySelectorAll('input[type="hidden"]').forEach((i) => teile.push(`${i.name}=${i.value}`));
    }
    for (let el = knopf.parentElement; el; el = el.parentElement) {
      const d = el.dataset || {};
      if (el !== form && (d.id || d.key || d.uid)) {
        teile.push(`${el.tagName}[${d.id || ""},${d.key || ""},${d.uid || ""}]`);
        break;
      }
    }
    teile.push(knopf._pebsSp ? knopf._pebsSp.text : (knopf.textContent || "").trim());
    return teile.join("|");
  }

  // arbeit ausführen und den Stand am Knopf zeigen; texte: {laeuft, ok, fehler} ersetzt die Standardtexte
  async speichern(knopf, arbeit, texte = {}) {
    if (!knopf || !knopf.isConnected) return arbeit();
    const merkmal = PebsSpeichern.merkmal(knopf);
    if (this.stand && this.stand.merkmal === merkmal && this.stand.phase === "laeuft") return undefined; // läuft schon
    this.beenden();
    const s = {
      merkmal, phase: "laeuft", grund: "",
      texte: { laeuft: "Wird gespeichert …", ok: "✓ Gespeichert", fehler: "✗ Nicht gespeichert", ...texte },
    };
    this.stand = s;
    this.anwenden();
    const beginn = Date.now();
    let ergebnis;
    let grund = "";
    try {
      ergebnis = await arbeit();
    } catch (e) {
      ergebnis = false;
      grund = String(e?.message || e || "");
    }
    if (ergebnis === null && !grund) {
      if (this.stand === s) this.beenden();
      return null;
    }
    if (typeof ergebnis === "string") grund = ergebnis;
    const ok = ergebnis !== false && typeof ergebnis !== "string" && !grund;
    const rest = 450 - (Date.now() - beginn); // „Wird gespeichert …“ kurz sichtbar lassen
    if (rest > 0) await new Promise((fertig) => setTimeout(fertig, rest));
    if (this.stand !== s) return ergebnis;
    s.phase = ok ? "ok" : "fehler";
    s.grund = ok ? "" : grund;
    this.anwenden();
    clearTimeout(this.uhr);
    this.uhr = setTimeout(() => {
      if (this.stand === s) this.beenden();
    }, ok ? 2500 : 6000);
    return ergebnis;
  }

  anwenden() {
    const s = this.stand;
    if (!s || !this.wurzel) return;
    this.beobachter?.disconnect();
    try {
      for (const k of this.wurzel.querySelectorAll("button")) {
        const merk = k._pebsSp ? k._pebsSp.merkmal : PebsSpeichern.merkmal(k);
        if (merk === s.merkmal) this.zeigen(k, s);
      }
    } finally {
      this.beobachter?.observe(this.wurzel, { childList: true, subtree: true });
    }
  }

  zeigen(k, s) {
    if (!k._pebsSp) {
      k._pebsSp = { merkmal: s.merkmal, html: k.innerHTML, text: (k.textContent || "").trim(), phase: "" };
      this.geaendert.add(k);
    }
    if (k._pebsSp.phase === s.phase) return;
    k._pebsSp.phase = s.phase;
    k.classList.remove("pebs-sp-laeuft", "pebs-sp-ok", "pebs-sp-fehler");
    k.classList.add(`pebs-sp-${s.phase}`);
    k.textContent = s.texte[s.phase];
    if (s.phase === "laeuft") k.setAttribute("aria-busy", "true");
    else k.removeAttribute("aria-busy");
    // Liegt der Knopf nach dem Neuzeichnen in einem zugeklappten Bereich, steht der Stand an dessen Überschrift
    let zu = null;
    for (let el = k.parentElement; el && el !== this.wurzel; el = el.parentElement) {
      if (el.tagName === "DETAILS" && !el.open) zu = el;
    }
    const ueberschrift = zu && zu.querySelector(":scope > summary");
    k._pebsSpMarke?.remove();
    k._pebsSpMarke = null;
    if (ueberschrift) {
      const m = document.createElement("span");
      m.className = `pebs-sp-marke pebs-sp-${s.phase}`;
      m.textContent = s.texte[s.phase];
      ueberschrift.appendChild(m);
      k._pebsSpMarke = m;
    }
    k._pebsSpGrund?.remove();
    if (s.phase === "fehler" && s.grund) {
      const g = document.createElement("span");
      g.className = "pebs-sp-grund";
      g.setAttribute("role", "alert");
      g.textContent = s.grund;
      if (k.parentElement) k.parentElement.appendChild(g); // unter die Knopfreihe, nicht zwischen die Knöpfe
      else k.insertAdjacentElement("afterend", g);
      k._pebsSpGrund = g;
    }
  }

  beenden() {
    clearTimeout(this.uhr);
    this.stand = null;
    this.beobachter?.disconnect();
    for (const k of this.geaendert) {
      k._pebsSpGrund?.remove();
      k._pebsSpMarke?.remove();
      if (k.isConnected && k._pebsSp) {
        k.innerHTML = k._pebsSp.html;
        k.classList.remove("pebs-sp-laeuft", "pebs-sp-ok", "pebs-sp-fehler");
        k.removeAttribute("aria-busy");
      }
      delete k._pebsSp;
      delete k._pebsSpGrund;
      delete k._pebsSpMarke;
    }
    this.geaendert.clear();
  }
}
PebsSpeichern.STIL = `
  .pebs-sp-laeuft { pointer-events:none; cursor:progress; animation:pebs-sp-blinken .9s ease-in-out infinite; }
  .pebs-sp-ok { background:var(--success-color, #43a047) !important; border-color:var(--success-color, #43a047) !important; color:#fff !important; }
  .pebs-sp-fehler { background:var(--error-color, #db4437) !important; border-color:var(--error-color, #db4437) !important; color:#fff !important; }
  .pebs-sp-marke { display:inline-block; margin-left:8px; padding:1px 8px; border-radius:10px; font-size:.78rem; font-weight:600; vertical-align:middle; }
  .pebs-sp-grund { display:block; flex-basis:100%; margin-top:4px; color:var(--error-color, #db4437); font-size:.8rem; line-height:1.3; }
  @keyframes pebs-sp-blinken { 50% { opacity:.35; } }
  @media (prefers-reduced-motion: reduce) { .pebs-sp-laeuft { animation:none; opacity:.6; } }
`;

// ------------------------------------------------------------------ Animierter Aktualisieren-Knopf (gleich in allen peBs-Karten)
// Knöpfe, die Daten neu holen, tragen data-pebs-ak. Gedrückt dreht sich das ⟳, ein Lichtstreifen läuft über den Knopf und
// dort steht „Wird aktualisiert …“; danach steht kurz „Aktualisiert“ mit ✓ (grün) oder „Nicht aktualisiert“ (rot, Grund
// darunter). Läuft eine Aktualisierung im Hintergrund (Zeitplan, anderes Gerät), setzt die Karte data-pebs-ak="laeuft" –
// dann dreht sich der Knopf ebenso (ohne ✓ am Ende). Der Zustand hängt am Merkmal des Knopfs (Aktion,
// Kennung, Beschriftung) und übersteht das Neuzeichnen der Karte; die Drehung läuft dabei ohne Sprung weiter. Eigene
// Texte: data-pebs-ak-text="Wird eingelesen …|Eingelesen|Nicht eingelesen" am Knopf oder optionen beim Drücken.
// Einbinden: PebsAktualisieren.anbinden(shadowRoot) – auch für Fenster mit eigener Wurzel; mehrfaches Anbinden schadet nicht.
// Drücken: PebsAktualisieren.anbinden(wurzel).aktualisieren(knopf, arbeit, optionen). arbeit() meldet: false = nicht
// aktualisiert, Text = nicht aktualisiert mit Grund, Fehler werfen = nicht aktualisiert mit Fehlertext, null = abgebrochen
// (keine Anzeige), alles andere = aktualisiert. optionen: { laeuft, ok, fehler } ersetzt die Texte; warten (ms, Standard
// 15 s): so lange weiterdrehen, wie die Karte den Knopf danach noch als laufend zeigt.
class PebsAktualisieren {
  static anbinden(wurzel) {
    if (!wurzel) return null;
    let a = PebsAktualisieren.gebunden.get(wurzel);
    if (!a) {
      a = new PebsAktualisieren(wurzel);
      PebsAktualisieren.gebunden.set(wurzel, a);
    }
    return a;
  }

  constructor(wurzel) {
    this.wurzel = wurzel;
    this.staende = new Map(); // Merkmal → { phase, beginn, texte, grund }
    this.extern = new Map(); // Merkmal → Beginn einer Aktualisierung, die die Karte als laufend zeigt
    this.geaendert = new Set();
    try {
      const blatt = new CSSStyleSheet();
      blatt.replaceSync(PebsAktualisieren.STIL);
      wurzel.adoptedStyleSheets = [...wurzel.adoptedStyleSheets, blatt];
    } catch (e) {
      /* ohne eigenen Stil: nur Symbol und Text wechseln */
    }
    this.beobachter = typeof MutationObserver === "undefined" ? null : new MutationObserver(() => this.anwenden());
    this.anwenden();
  }

  static merkmal(knopf) {
    if (knopf._pebsAk) return knopf._pebsAk.merkmal;
    const attr = (el) => [...el.attributes]
      .filter((a) => /^(data-|id$|name$|value$|type$)/.test(a.name) && !a.name.startsWith("data-pebs-"))
      .map((a) => `${a.name}=${a.value}`).join(",");
    const teile = [`${knopf.tagName}[${attr(knopf)}]`];
    for (let el = knopf.parentElement; el; el = el.parentElement) {
      const d = el.dataset || {};
      if (d.id || d.key || d.uid) {
        teile.push(`${el.tagName}[${d.id || ""},${d.key || ""},${d.uid || ""}]`);
        break;
      }
    }
    teile.push((knopf.textContent || "").trim());
    return teile.join("|");
  }

  static texte(knopf, s) {
    const [laeuft, ok, fehler] = String(knopf.getAttribute("data-pebs-ak-text") || "").split("|");
    const eigen = Object.fromEntries(Object.entries({ laeuft, ok, fehler }).filter(([, t]) => t));
    return { ...PebsAktualisieren.TEXTE, ...eigen, ...(s ? s.texte : {}) };
  }

  // Zeigt die Karte den Knopf (nach dem Neuzeichnen) als laufend?
  laeuftExtern(merkmal) {
    if (typeof this.wurzel.querySelectorAll !== "function") return false;
    return [...this.wurzel.querySelectorAll('[data-pebs-ak="laeuft"]')].some((k) => PebsAktualisieren.merkmal(k) === merkmal);
  }

  // arbeit ausführen und den Stand am Knopf zeigen
  async aktualisieren(knopf, arbeit, optionen = {}) {
    if (!knopf || !knopf.isConnected) return arbeit();
    if (!knopf.hasAttribute("data-pebs-ak")) knopf.setAttribute("data-pebs-ak", "");
    const merkmal = PebsAktualisieren.merkmal(knopf);
    const alt = this.staende.get(merkmal);
    if (alt && alt.phase === "laeuft") return undefined; // läuft schon
    clearTimeout(alt?.uhr);
    const { warten = 15000, ...texte } = optionen || {};
    const s = { merkmal, phase: "laeuft", beginn: this.extern.get(merkmal) ?? Date.now(), grund: "", texte };
    this.staende.set(merkmal, s);
    this.anwenden();
    const start = Date.now();
    let ergebnis;
    let grund = "";
    try {
      ergebnis = await arbeit();
    } catch (e) {
      ergebnis = false;
      grund = String(e?.message || e || "");
    }
    if (ergebnis === null && !grund) {
      if (this.staende.get(merkmal) === s) this.loesen(merkmal);
      return null;
    }
    if (typeof ergebnis === "string") grund = ergebnis;
    const ok = ergebnis !== false && typeof ergebnis !== "string" && !grund;
    const rest = 1000 - (Date.now() - start); // mindestens eine Umdrehung – man sieht, dass der Druck ankam
    if (rest > 0) await new Promise((fertig) => setTimeout(fertig, rest));
    // Zeigt die Karte noch „läuft“ (Arbeit im Hintergrund), weiterdrehen, bis sie fertig meldet
    const bis = Date.now() + warten;
    while (ok && this.staende.get(merkmal) === s && Date.now() < bis && this.laeuftExtern(merkmal)) {
      await new Promise((fertig) => setTimeout(fertig, 250));
    }
    if (this.staende.get(merkmal) !== s) return ergebnis;
    this.extern.delete(merkmal); // das ✓ kommt von hier, nicht noch einmal vom Ende im Hintergrund
    s.phase = ok ? "ok" : "fehler";
    s.grund = ok ? "" : grund;
    this.anwenden();
    s.uhr = setTimeout(() => {
      if (this.staende.get(merkmal) === s) this.loesen(merkmal);
    }, ok ? 2200 : 6000);
    return ergebnis;
  }

  loesen(merkmal) {
    clearTimeout(this.staende.get(merkmal)?.uhr);
    this.staende.delete(merkmal);
    this.anwenden();
  }

  anwenden() {
    if (!this.wurzel || typeof this.wurzel.querySelectorAll !== "function") return;
    this.beobachter?.disconnect();
    try {
      const jetzt = Date.now();
      const knoepfe = [...this.wurzel.querySelectorAll("[data-pebs-ak]")];
      const gesehen = new Map(); // Merkmal → läuft laut Karte
      for (const k of knoepfe) {
        const m = PebsAktualisieren.merkmal(k);
        gesehen.set(m, gesehen.get(m) || k.getAttribute("data-pebs-ak") === "laeuft");
      }
      // Lauf im Hintergrund zu Ende (oder Knopf nicht mehr zu sehen): einfach wieder normal – das ✓ gibt es nur nach dem Drücken
      for (const m of this.extern.keys()) {
        if (!gesehen.get(m)) this.extern.delete(m);
      }
      for (const [m, laeuft] of gesehen) {
        if (laeuft && !this.extern.has(m)) this.extern.set(m, this.staende.get(m)?.beginn ?? jetzt);
      }
      for (const k of this.geaendert) {
        if (!k.isConnected) {
          k._pebsAkGrund?.remove();
          this.geaendert.delete(k);
        }
      }
      for (const k of knoepfe) {
        const m = PebsAktualisieren.merkmal(k);
        const s = this.staende.get(m);
        const phase = s ? s.phase : this.extern.has(m) ? "laeuft" : "";
        this.zeigen(k, phase, s, s?.beginn ?? this.extern.get(m) ?? jetzt);
      }
    } finally {
      this.beobachter?.observe(this.wurzel, { childList: true, subtree: true, attributes: true, attributeFilter: ["data-pebs-ak"] });
    }
  }

  zeigen(k, phase, s, beginn) {
    if (!phase) {
      if (k._pebsAk) this.zuruecksetzen(k);
      return;
    }
    const grund = phase === "fehler" && s ? s.grund : "";
    if (!k._pebsAk) {
      k._pebsAk = {
        merkmal: PebsAktualisieren.merkmal(k), html: k.innerHTML, phase: "", grund: "",
        titel: k.getAttribute("title"), aria: k.getAttribute("aria-label"),
      };
      this.geaendert.add(k);
    }
    if (k._pebsAk.phase === phase && k._pebsAk.grund === grund) return;
    if (phase === "laeuft" && k._pebsAk.phase !== "laeuft") {
      k.style.setProperty("--pebs-ak-phase", `-${(Date.now() - beginn) % 1000}ms`); // Drehung ohne Sprung fortsetzen
    }
    k._pebsAk.phase = phase;
    k._pebsAk.grund = grund;
    const texte = PebsAktualisieren.texte(k, s);
    const vorlage = document.createElement("template");
    vorlage.innerHTML = k._pebsAk.html;
    const inhalt = vorlage.content;
    const symbol = { laeuft: "mdi:refresh", ok: "mdi:check", fehler: "mdi:alert-circle-outline" }[phase];
    let ikon = inhalt.querySelector("ha-icon");
    if (!ikon) {
      ikon = document.createElement("ha-icon");
      const anderes = inhalt.querySelector("ha-svg-icon, svg");
      if (anderes) anderes.replaceWith(ikon);
      else inhalt.prepend(ikon);
    }
    ikon.setAttribute("icon", symbol);
    ikon.classList.add("pebs-ak-ikon");
    // Beschriftung: der erste Text außerhalb des Symbols bekommt den neuen Text (Leerzeichen davor und danach bleiben),
    // weitere Texte werden leer
    let beschriftet = false;
    const gang = document.createTreeWalker(inhalt, NodeFilter.SHOW_TEXT);
    for (let t = gang.nextNode(); t; t = gang.nextNode()) {
      if (ikon.contains(t) || !t.nodeValue.trim()) continue;
      const [, vor, , nach] = t.nodeValue.match(/^(\s*)([\s\S]*?)(\s*)$/);
      t.nodeValue = beschriftet ? "" : vor + texte[phase] + nach;
      beschriftet = true;
    }
    k.replaceChildren(inhalt);
    k.classList.remove("pebs-ak-laeuft", "pebs-ak-ok", "pebs-ak-fehler");
    k.classList.add(`pebs-ak-${phase}`);
    k.classList.toggle("pebs-ak-rund", !beschriftet);
    if (phase === "laeuft") k.setAttribute("aria-busy", "true");
    else k.removeAttribute("aria-busy");
    const titel = grund ? `${texte[phase]}: ${grund}` : texte[phase];
    k.setAttribute("title", titel);
    if (!beschriftet) k.setAttribute("aria-label", titel);
    k._pebsAkGrund?.remove();
    k._pebsAkGrund = null;
    if (grund && beschriftet) {
      const g = document.createElement("span");
      g.className = "pebs-ak-grund";
      g.setAttribute("role", "alert");
      g.textContent = grund;
      if (k.parentElement) k.parentElement.appendChild(g); // unter die Knopfreihe, nicht zwischen die Knöpfe
      else k.insertAdjacentElement("afterend", g);
      k._pebsAkGrund = g;
    }
  }

  zuruecksetzen(k) {
    const a = k._pebsAk;
    k._pebsAkGrund?.remove();
    k.innerHTML = a.html;
    k.classList.remove("pebs-ak-laeuft", "pebs-ak-ok", "pebs-ak-fehler", "pebs-ak-rund");
    k.removeAttribute("aria-busy");
    k.style.removeProperty("--pebs-ak-phase");
    if (a.titel === null) k.removeAttribute("title");
    else k.setAttribute("title", a.titel);
    if (a.aria === null) k.removeAttribute("aria-label");
    else k.setAttribute("aria-label", a.aria);
    delete k._pebsAk;
    delete k._pebsAkGrund;
    this.geaendert.delete(k);
  }
}
PebsAktualisieren.gebunden = new WeakMap();
PebsAktualisieren.TEXTE = { laeuft: "Wird aktualisiert …", ok: "Aktualisiert", fehler: "Nicht aktualisiert" };
PebsAktualisieren.STIL = `
  [data-pebs-ak] { transition:transform .12s ease, background-color .25s ease, border-color .25s ease, color .25s ease; }
  [data-pebs-ak]:active { transform:scale(.94); }
  [data-pebs-ak] ha-icon { display:inline-flex; transition:transform .45s ease; }
  @media (hover: hover) {
    [data-pebs-ak]:not(.pebs-ak-laeuft, .pebs-ak-ok, .pebs-ak-fehler, :disabled):hover ha-icon { transform:rotate(180deg); }
  }
  .pebs-ak-laeuft, .pebs-ak-ok, .pebs-ak-fehler { position:relative; overflow:hidden; opacity:1 !important; }
  .pebs-ak-laeuft { pointer-events:none; cursor:progress; }
  .pebs-ak-laeuft .pebs-ak-ikon { animation:pebs-ak-drehen 1s linear infinite; animation-delay:var(--pebs-ak-phase, 0ms); }
  .pebs-ak-laeuft:not(.pebs-ak-rund)::after {
    content:""; position:absolute; inset:0; border-radius:inherit; pointer-events:none;
    background:linear-gradient(105deg, transparent 30%, rgba(255,255,255,.5) 50%, transparent 70%) no-repeat;
    background:linear-gradient(105deg, transparent 30%, color-mix(in srgb, currentColor 40%, transparent) 50%, transparent 70%) no-repeat;
    background-size:250% 100%; animation:pebs-ak-streifen 1.4s ease-in-out infinite;
  }
  .pebs-ak-laeuft.pebs-ak-rund { color:var(--primary-color, #03a9f4) !important; animation:pebs-ak-puls 1.2s ease-out infinite; }
  .pebs-ak-ok { background:var(--success-color, #43a047) !important; border-color:var(--success-color, #43a047) !important; color:#fff !important; }
  .pebs-ak-fehler { background:var(--error-color, #db4437) !important; border-color:var(--error-color, #db4437) !important; color:#fff !important;
    animation:pebs-ak-wackeln .45s ease-in-out; }
  .pebs-ak-ok .pebs-ak-ikon { animation:pebs-ak-hupf .5s cubic-bezier(.3, 1.6, .5, 1) both; }
  .pebs-ak-grund { display:block; flex-basis:100%; margin-top:4px; color:var(--error-color, #db4437); font-size:.8rem; line-height:1.3; }
  @keyframes pebs-ak-drehen { to { transform:rotate(360deg); } }
  @keyframes pebs-ak-streifen { from { background-position:130% 0; } to { background-position:-30% 0; } }
  @keyframes pebs-ak-puls {
    from { box-shadow:0 0 0 0 rgba(3, 169, 244, .45); box-shadow:0 0 0 0 color-mix(in srgb, var(--primary-color, #03a9f4) 45%, transparent); }
    to { box-shadow:0 0 0 10px rgba(3, 169, 244, 0); box-shadow:0 0 0 10px color-mix(in srgb, var(--primary-color, #03a9f4) 0%, transparent); }
  }
  @keyframes pebs-ak-hupf { from { transform:scale(.2) rotate(-120deg); opacity:0; } to { transform:none; opacity:1; } }
  @keyframes pebs-ak-wackeln { 20%, 60% { transform:translateX(-3px); } 40%, 80% { transform:translateX(3px); } }
  @media (prefers-reduced-motion: reduce) {
    .pebs-ak-laeuft .pebs-ak-ikon { animation-duration:2.5s; }
    .pebs-ak-laeuft::after, .pebs-ak-laeuft.pebs-ak-rund, .pebs-ak-ok .pebs-ak-ikon, .pebs-ak-fehler { animation:none; }
  }
`;

// ------------------------------------------------------------------ Zeile „Zuletzt aktualisiert“ (gleich in allen peBs-Karten)
// Steht neben jedem Aktualisieren-Knopf: immer mit Datum und Uhrzeit, z. B. „Zuletzt aktualisiert: 27.12.2026, 17:13 Uhr“.
// zeit: ISO-Text, Millisekunden oder leer (dann „noch nie“). Reiner Text ohne HTML.
const pebsStand = (zeit) => {
  const d = new Date(typeof zeit === "string" ? zeit.trim().replace(/^(\d{4}-\d{2}-\d{2}) (?=\d)/, "$1T") : zeit || NaN);
  if (Number.isNaN(d.getTime())) return "Zuletzt aktualisiert: noch nie";
  const z = (n) => String(n).padStart(2, "0");
  return `Zuletzt aktualisiert: ${z(d.getDate())}.${z(d.getMonth() + 1)}.${d.getFullYear()}, ${z(d.getHours())}:${z(d.getMinutes())} Uhr`;
};
// ------------------------------------------------------------------ Ende „Animierter Aktualisieren-Knopf“

// ------------------------------------------------------------------ Auswahllisten von A bis Z (gleich in allen peBs-Karten)
// Regel des Nutzers (30.12.2026): Auswahllisten sind alphabetisch von A bis Z sortiert – deutsch, Groß/klein egal, Umlaute
// beim Grundbuchstaben, Zahlen nach ihrem Wert. Sortiert werden alle <datalist> (Vorschläge beim Tippen) und jedes
// <select> mit dem Attribut data-pebs-az. Oben bleiben Einträge mit leerem Wert („alle“, „automatisch“, „bitte wählen“),
// unten Einträge zum Neuanlegen (Wert beginnt mit „+“ oder „__“, oder ist „-“). Die Auswahl bleibt erhalten. Kein
// data-pebs-az bekommen Listen mit eigener Reihenfolge: Zeiträume, Jahre, Sortierung, Zustand, Einheiten, Stufen.
// Eine <datalist> mit eigener Reihenfolge bekommt data-pebs-az="aus".
// Einbinden: PebsAz.anbinden(shadowRoot) – auch für Fenster mit eigener Wurzel; mehrfaches Anbinden schadet nicht.
class PebsAz {
  static vergleich(a, b) {
    return String(a ?? "").localeCompare(String(b ?? ""), "de", { sensitivity: "base", numeric: true });
  }

  static ordnen(wurzel) {
    for (const liste of wurzel.querySelectorAll("select[data-pebs-az], datalist")) {
      if (liste.getAttribute("data-pebs-az") === "aus") continue;
      const wahl = liste.tagName === "SELECT";
      const vorher = wahl ? liste.value : null;
      let bewegt = false;
      for (const eltern of [liste, ...liste.querySelectorAll("optgroup")]) {
        const alt = [...eltern.children].filter((o) => o.tagName === "OPTION");
        if (alt.length < 2) continue;
        const neu = alt.map((o, i) => {
          const wert = o.hasAttribute("value") ? o.getAttribute("value") : o.textContent.trim();
          const rang = !wahl ? 1 : wert === "" ? 0 : /^(\+|__)|^-$/.test(wert) ? 2 : 1;
          return { o, i, rang, text: (wahl ? o.textContent : wert || o.textContent).trim() };
        }).sort((a, b) => a.rang - b.rang || (a.rang === 1 ? PebsAz.vergleich(a.text, b.text) : 0) || a.i - b.i).map((x) => x.o);
        if (neu.every((o, i) => o === alt[i])) continue;
        const platz = alt.map((o) => { const p = document.createComment(""); eltern.replaceChild(p, o); return p; });
        platz.forEach((p, i) => eltern.replaceChild(neu[i], p));
        bewegt = true;
      }
      if (bewegt && wahl && liste.value !== vorher) liste.value = vorher;
    }
  }

  static anbinden(wurzel) {
    if (!wurzel || PebsAz.gebunden.has(wurzel) || typeof MutationObserver === "undefined") return;
    PebsAz.gebunden.add(wurzel);
    const beobachter = new MutationObserver(() => lauf());
    const lauf = () => {
      beobachter.disconnect(); // das eigene Umsortieren nicht wieder beobachten
      try { PebsAz.ordnen(wurzel); } catch (_e) { /* eine Liste, die sich nicht sortieren lässt, bleibt, wie sie ist */ }
      beobachter.observe(wurzel, { childList: true, subtree: true });
    };
    lauf();
  }
}
PebsAz.gebunden = new WeakSet();
// ------------------------------------------------------------------ Ende „Auswahllisten von A bis Z“

// ─── Auswahl als helles Feld mit Liste (gemeinsamer Baustein „PebsAuswahl“, Fassung 2 vom 1.1.2027) ───────────────────────────
// Wunsch des Nutzers (1.1.2027): Auswahlfelder sollen überall aussehen wie „Gerätekategorie“ in peBs Geräteverwaltung –
// helles Feld mit dem jetzigen Wert und Pfeil, antippen klappt darunter die Liste auf (ab 9 Einträgen mit Suchfeld).
// Gleich in allen peBs-Karten; Änderungen in allen Karten mitziehen.
// Einbinden: PebsAuswahl.anbinden(shadowRoot, "select.st-wahl") – das <select> bleibt im HTML der Karte (und in den
// Tests) unverändert; der Baustein blendet es aus, setzt beim Antippen einer Zeile seinen Wert und löst „change“ aus,
// die Karte merkt also nichts. Nach dem Neuzeichnen der Karte wird eine offene Liste wieder geöffnet.
// Fassung 2: (a) auch für <input list="…"> (Feld mit Vorschlägen): die Vorschläge stehen als Liste da, ein neuer Text
// wird über das Suchfeld angelegt („… neu anlegen“), der Baustein setzt den Wert und löst „input“ und „change“ aus
// (data-pebs-aw-neu="aus": nur Vorhandenes). (b) <select data-pebs-aw-neu>: Neues über das Suchfeld – der Baustein hängt
// eine <option> mit dem Text an und wählt sie; der Wert des Attributs nennt eine Option, die dann nicht gezeigt wird
// (z. B. „Neuer Grund …“). (c) Felder ohne st-wahl füllen die Zeile (pebs-aw-feld); data-pebs-aw-schmal: nur so breit
// wie der Text.
class PebsAuswahl {
  static anbinden(wurzel, auswahl = "select[data-pebs-auswahl]") {
    if (!wurzel || typeof wurzel.querySelectorAll !== "function" || typeof document === "undefined") return null;
    if (!wurzel.__pebsAuswahl) wurzel.__pebsAuswahl = new PebsAuswahl(wurzel, auswahl);
    return wurzel.__pebsAuswahl;
  }

  constructor(wurzel, auswahl) {
    this.wurzel = wurzel;
    this.auswahl = auswahl;
    this.offen = null; // { key, text, rollen }
    this.geplant = false;
    const an = (art, f) => { if (typeof wurzel.addEventListener === "function") wurzel.addEventListener(art, f, true); };
    an("click", (e) => this.klick(e));
    an("input", (e) => this.tippen(e));
    an("keydown", (e) => this.taste(e));
    if (typeof MutationObserver === "function") new MutationObserver(() => this.planen()).observe(wurzel, { childList: true, subtree: true });
    this.planen();
  }

  planen() {
    if (this.geplant) return;
    this.geplant = true;
    Promise.resolve().then(() => { this.geplant = false; try { this.pruefen(); } catch (e) { /* die Karte bleibt bedienbar */ } });
  }

  stil() {
    const w = this.wurzel;
    if (w.querySelector && w.querySelector("style[data-pebs-auswahl]")) return;
    const s = document.createElement("style");
    s.setAttribute("data-pebs-auswahl", "");
    s.textContent = PebsAuswahl.CSS;
    w.appendChild(s);
  }

  schluessel(sel, nr) {
    const teile = [...sel.attributes].filter((a) => a.name.startsWith("data-") && !["data-vorher", "data-spaeter", "data-pebs-aw", "data-pebs-x"].includes(a.name)).map((a) => `${a.name}=${a.value}`);
    return `${teile.join("|") || sel.name || sel.className.replace(/\s*pebs-aw-quelle/, "").replace(/\bst-(?!wahl)\S+/g, "").trim()}#${nr}`;
  }

  istFeld(sel) { return sel.tagName === "INPUT"; }

  // Einträge der Quelle: [{ gruppe }] und [{ wert, text, an, aus }]
  eintraege(sel) {
    if (this.istFeld(sel)) {
      const id = sel.getAttribute("list");
      const dl = id ? [...this.wurzel.querySelectorAll("datalist")].find((d) => d.id === id) : null;
      const werte = dl ? [...dl.querySelectorAll("option")].map((o) => o.value).filter(Boolean) : [];
      if (sel.value && !werte.some((w) => w.toLowerCase() === sel.value.toLowerCase())) werte.push(sel.value);
      const leer = sel.value && !sel.required ? [{ wert: "", text: (sel.getAttribute("placeholder") || "").trim() || "– kein Eintrag –", an: false }] : [];
      return [...leer, ...[...new Set(werte)].map((w) => ({ wert: w, text: w, an: w === sel.value }))];
    }
    const weg = sel.hasAttribute("data-pebs-aw-neu") ? sel.getAttribute("data-pebs-aw-neu") : null;
    const aus = [];
    const eine = (o) => { if (!o.hidden && !(weg && o.value === weg)) aus.push({ wert: o.value, text: o.textContent, an: o.selected, aus: o.disabled }); };
    for (const kind of sel.children) {
      if (kind.tagName === "OPTGROUP") { aus.push({ gruppe: kind.label }); [...kind.children].forEach(eine); } else if (kind.tagName === "OPTION") eine(kind);
    }
    return aus;
  }

  neuErlaubt(sel) { return this.istFeld(sel) ? sel.getAttribute("data-pebs-aw-neu") !== "aus" && !sel.readOnly : sel.hasAttribute("data-pebs-aw-neu"); }

  text(sel) {
    if (this.istFeld(sel)) return sel.value;
    const o = sel.options && sel.options[sel.selectedIndex];
    return o ? o.textContent : "";
  }

  pruefen() {
    const w = this.wurzel;
    const alle = [...w.querySelectorAll(this.auswahl)];
    if (!alle.length) { this.offen = null; return; }
    this.stil();
    const zahl = new Map();
    for (const sel of alle) {
      const roh = this.schluessel(sel, 0);
      const nr = zahl.get(roh) || 0;
      zahl.set(roh, nr + 1);
      const key = this.schluessel(sel, nr);
      let k = sel.nextElementSibling;
      if (!k || !k.classList || !k.classList.contains("pebs-aw-knopf")) {
        k = document.createElement("button");
        k.type = "button";
        k.innerHTML = `<span></span><ha-icon icon="mdi:chevron-down"></ha-icon>`;
        sel.classList.add("pebs-aw-quelle");
        sel.after(k);
      }
      const feld = !sel.classList.contains("st-wahl");
      const klassen = `pebs-aw-knopf ${feld ? (sel.hasAttribute("data-pebs-aw-schmal") ? "pebs-aw-schmal" : "pebs-aw-feld") : ""} ${[...sel.classList].filter((c) => /^st-/.test(c) && c !== "st-wahl").join(" ")}`.replace(/\s+/g, " ").trim();
      if (k.className !== klassen) k.className = klassen;
      if (k.dataset.pebsAw !== key) k.dataset.pebsAw = key;
      if (sel.dataset.pebsAw !== key) sel.dataset.pebsAw = key;
      const t = this.text(sel);
      const zeigen = t || (this.istFeld(sel) ? (sel.getAttribute("placeholder") || "").trim() || "Auswählen …" : "");
      if (k.firstElementChild.textContent !== zeigen) k.firstElementChild.textContent = zeigen;
      if (k.firstElementChild.classList.contains("pebs-aw-leer") !== !t) k.firstElementChild.classList.toggle("pebs-aw-leer", !t);
      const titel = sel.getAttribute("aria-label") || sel.title || "Auswahl";
      if (k.title !== (sel.title || "")) k.title = sel.title || "";
      if (k.getAttribute("aria-label") !== `${titel}: ${t}`) k.setAttribute("aria-label", `${titel}: ${t}`);
      if (k.disabled !== !!sel.disabled) k.disabled = !!sel.disabled;
      const auf = !!this.offen && this.offen.key === key;
      if (k.getAttribute("aria-expanded") !== String(auf)) {
        k.setAttribute("aria-expanded", String(auf));
        k.lastElementChild.setAttribute("icon", `mdi:chevron-${auf ? "up" : "down"}`);
      }
      const box = k.nextElementSibling && k.nextElementSibling.classList && k.nextElementSibling.classList.contains("pebs-aw-box") ? k.nextElementSibling : null;
      if (auf && !box) this.kasten(sel, k);
      if (!auf && box) box.remove();
    }
    if (this.offen && !alle.some((s) => s.dataset.pebsAw === this.offen.key)) this.offen = null;
  }

  zeilen(sel, text) {
    const esc = (s) => String(s == null ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
    const klein = String(text || "").trim().toLowerCase();
    const alle = this.eintraege(sel);
    let html = "";
    let kopf = "";
    for (const o of alle) {
      if (o.gruppe !== undefined) { kopf = `<div class="pebs-aw-gruppe">${esc(o.gruppe)}</div>`; continue; }
      if (klein && !o.text.toLowerCase().includes(klein)) continue;
      html += `${kopf}<button type="button" class="pebs-aw-zeile${o.an ? " an" : ""}" data-wert="${esc(o.wert)}"${o.aus ? " disabled" : ""}>${esc(o.text)}</button>`;
      kopf = "";
    }
    const neu = String(text || "").trim().replace(/\s+/g, " ");
    if (neu && this.neuErlaubt(sel) && !alle.some((o) => o.gruppe === undefined && o.wert !== "" && o.text.trim().toLowerCase() === klein)) html += `<button type="button" class="pebs-aw-zeile pebs-aw-neu" data-wert="${esc(neu)}" data-neu="1">„${esc(neu)}“ neu anlegen</button>`;
    if (!html && this.istFeld(sel) && !klein) return `<div class="pebs-aw-gruppe">noch nichts vorhanden – oben eintippen</div>`;
    return html || `<div class="pebs-aw-gruppe">nichts gefunden</div>`;
  }

  kasten(sel, k) {
    const o = this.offen;
    const box = document.createElement("div");
    box.className = "pebs-aw-box";
    box.dataset.pebsAwBox = o.key;
    const neu = this.neuErlaubt(sel);
    const viele = neu || this.eintraege(sel).length > 8;
    box.innerHTML = `${viele ? `<input type="search" class="pebs-aw-suche" maxlength="${Number(sel.getAttribute("maxlength")) || 80}" placeholder="${neu ? "Suchen oder neu …" : "Suchen …"}" aria-label="${neu ? "In der Liste suchen oder neu eingeben" : "In der Liste suchen"}" autocomplete="off">` : ""}<div class="pebs-aw-liste"></div>`;
    const liste = box.lastElementChild;
    if (viele) box.firstElementChild.value = o.text || "";
    liste.innerHTML = this.zeilen(sel, o.text);
    k.after(box);
    if (o.rollen) liste.scrollTop = o.rollen;
    liste.addEventListener("scroll", () => { if (this.offen) this.offen.rollen = liste.scrollTop; }, { passive: true });
    if (o.fokus && viele) { try { box.firstElementChild.focus({ preventScroll: true }); } catch (e) { /* ohne Fokus weiter */ } }
  }

  quelle(el) {
    const key = el && el.dataset && (el.dataset.pebsAw || (el.closest(".pebs-aw-box") || {}).dataset?.pebsAwBox);
    return key ? [...this.wurzel.querySelectorAll(this.auswahl)].find((s) => s.dataset.pebsAw === key) : null;
  }

  ziel(e) {
    const weg = typeof e.composedPath === "function" ? e.composedPath() : [e.target];
    for (const el of weg) {
      if (el === this.wurzel) break;
      if (el && el.classList && (el.classList.contains("pebs-aw-knopf") || el.classList.contains("pebs-aw-zeile") || el.classList.contains("pebs-aw-box"))) return el;
    }
    return null;
  }

  klick(e) {
    const el = this.ziel(e);
    if (!el) return;
    e.stopPropagation();
    if (el.classList.contains("pebs-aw-box")) return; // Suchfeld und Zwischenraum: nichts weiter
    e.preventDefault();
    if (el.classList.contains("pebs-aw-knopf")) {
      if (el.disabled) return;
      const key = el.dataset.pebsAw;
      this.offen = this.offen && this.offen.key === key ? null : { key, text: "", rollen: 0 };
      this.pruefen();
      const box = this.offen && el.nextElementSibling;
      if (box && typeof PebsPosition !== "undefined" && typeof PebsPosition.zeigen === "function") { try { PebsPosition.zeigen(box, { ganz: true }); } catch (x) { /* bleibt, wo es ist */ } }
      return;
    }
    const sel = this.quelle(el);
    if (!sel || el.disabled) return;
    this.waehlen(sel, el.dataset.wert);
  }

  waehlen(sel, wert) {
    const anders = sel.value !== wert;
    this.offen = null;
    if (!this.istFeld(sel) && ![...sel.options].some((o) => o.value === wert)) { // neu angelegt
      const o = document.createElement("option");
      o.value = wert;
      o.textContent = wert;
      o.setAttribute("data-pebs-aw-eigen", ""); // die Karte erkennt daran: eben neu angelegt
      sel.appendChild(o);
    }
    sel.value = wert;
    this.pruefen();
    if (anders && this.istFeld(sel)) sel.dispatchEvent(new Event("input", { bubbles: true }));
    if (anders) sel.dispatchEvent(new Event("change", { bubbles: true }));
    this.planen();
  }

  tippen(e) {
    const feld = e.target && e.target.classList && e.target.classList.contains("pebs-aw-suche") ? e.target : (typeof e.composedPath === "function" ? e.composedPath()[0] : null);
    if (!feld || !feld.classList || !feld.classList.contains("pebs-aw-suche") || !this.offen) return;
    e.stopPropagation();
    const sel = this.quelle(feld);
    if (!sel) return;
    this.offen.text = feld.value;
    this.offen.fokus = true;
    this.offen.rollen = 0;
    feld.nextElementSibling.innerHTML = this.zeilen(sel, feld.value);
  }

  taste(e) {
    const feld = typeof e.composedPath === "function" ? e.composedPath()[0] : e.target;
    if (!feld || !feld.classList || !feld.classList.contains("pebs-aw-suche") || !this.offen) return;
    if (e.key === "Escape") { e.stopPropagation(); this.offen = null; this.pruefen(); return; }
    if (e.key !== "Enter") return;
    e.preventDefault();
    e.stopPropagation();
    const z = feld.nextElementSibling.querySelectorAll("button.pebs-aw-zeile:not([disabled])");
    const sel = this.quelle(feld);
    if (z.length === 1 && sel) this.waehlen(sel, z[0].dataset.wert);
  }
}
PebsAuswahl.CSS = `
  select.pebs-aw-quelle, input.pebs-aw-quelle { display:none !important; }
  button.pebs-aw-knopf.pebs-aw-feld { display:flex; width:100%; justify-content:space-between; min-height:36px; font-size:inherit; }
  button.pebs-aw-knopf.pebs-aw-schmal { font-size:inherit; min-height:36px; }
  button.pebs-aw-knopf > span.pebs-aw-leer { color:var(--secondary-text-color, #727272); }
  button.pebs-aw-zeile.pebs-aw-neu { color:var(--primary-color, #257de0); font-weight:600; }
  button.pebs-aw-knopf { display:inline-flex; align-items:center; gap:6px; max-width:100%; min-height:30px; box-sizing:border-box; margin:0; font:inherit; font-size:.86rem; line-height:1.2; font-weight:400; text-align:left; padding:5px 8px 5px 10px; border-radius:10px; border:1px solid var(--divider-color, rgba(127,127,127,.35)); background:var(--card-background-color, #fff); color:var(--primary-text-color, #212121); cursor:pointer; }
  button.pebs-aw-knopf > span { min-width:0; overflow:hidden; text-overflow:ellipsis; white-space:nowrap; }
  button.pebs-aw-knopf ha-icon { --mdc-icon-size:18px; flex:none; color:var(--secondary-text-color, #727272); }
  button.pebs-aw-knopf[disabled] { opacity:.55; cursor:default; }
  button.pebs-aw-knopf:focus-visible, button.pebs-aw-zeile:focus-visible { outline:2px solid var(--primary-color, #257de0); outline-offset:1px; }
  button.pebs-aw-knopf.st-zu_pruefen > span { color: color-mix(in srgb, var(--warning-color, #ffa600) 70%, var(--primary-text-color, #212121)); font-weight:600; }
  button.pebs-aw-knopf.st-zu_klaeren > span { color: color-mix(in srgb, #e65100 75%, var(--primary-text-color, #212121)); font-weight:600; }
  button.pebs-aw-knopf.st-wartet > span, button.pebs-aw-knopf.st-spaeter > span { color: var(--primary-color, #257de0); font-weight:600; }
  button.pebs-aw-knopf.st-erledigt > span { color: var(--success-color, #43a047); }
  .pebs-aw-box { flex:1 1 100%; width:100%; box-sizing:border-box; border:1px solid var(--divider-color, rgba(127,127,127,.35)); border-radius:12px; padding:8px 10px; margin:6px 0; background:var(--secondary-background-color, rgba(127,127,127,.04)); color:var(--primary-text-color, #212121); font-size:.86rem; font-weight:400; font-style:normal; text-align:left; white-space:normal; cursor:default; }
  input.pebs-aw-suche { display:block; width:100%; box-sizing:border-box; font:inherit; font-size:.88rem; padding:7px 9px; margin:0 0 6px; border-radius:10px; border:1px solid var(--divider-color, rgba(127,127,127,.35)); background:var(--card-background-color, #fff); color:var(--primary-text-color, #212121); }
  .pebs-aw-liste { max-height:min(70vh, 560px); overflow-y:auto; overscroll-behavior:contain; }
  button.pebs-aw-zeile { display:block; width:100%; box-sizing:border-box; margin:0; text-align:left; font:inherit; color:inherit; background:none; border:0; border-top:1px solid var(--divider-color, rgba(127,127,127,.35)); border-radius:0; padding:9px 8px; cursor:pointer; overflow-wrap:anywhere; }
  button.pebs-aw-zeile:first-child, .pebs-aw-gruppe + button.pebs-aw-zeile { border-top:0; }
  button.pebs-aw-zeile.an { background:rgba(37,125,224,.12); }
  button.pebs-aw-zeile:hover { background:rgba(127,127,127,.12); }
  button.pebs-aw-zeile[disabled] { opacity:.5; cursor:default; }
  .pebs-aw-gruppe { font-size:.72rem; letter-spacing:.04em; text-transform:uppercase; color:var(--secondary-text-color, #727272); padding:8px 8px 3px; }
`;

// ------------------------------------------------------------------ ✕ zum Leeren (gleich in allen peBs-Karten)
// Jedes Eingabe- und Suchfeld (Text, Zahl, Suche, E-Mail, Telefon, Passwort, mehrzeilig) zeigt rechts ein ✕, sobald etwas
// drinsteht: in Suchfeldern immer, in den anderen Feldern, solange man darin schreibt (am Rechner auch beim Darüberfahren).
// Ein Tipp aufs ✕ leert das Feld und meldet das der Karte wie getippt: „input“ sofort, „change“ beim Verlassen des Felds –
// oder sofort, wenn das Feld nicht ausgewählt war. Ein Suchfeld, das nicht ausgewählt war, wird dabei nicht ausgewählt
// (am Handy geht keine Tastatur auf). Strg+Z direkt danach holt den Text zurück. Am Aufbau der Karte ändert sich nichts:
// Das ✕ ist ein Hintergrundbild im Feld, ein Tipp in seinen Bereich wird abgefangen. Ohne ✕ bleiben Datum und Uhrzeit,
// schreibgeschützte Felder und Felder mit data-pebs-x="aus" (z. B. mit eigenem Knopf zum Leeren).
// Einbinden: PebsLeeren.anbinden(shadowRoot) – auch für Fenster mit eigener Wurzel; mehrfaches Anbinden schadet nicht.
class PebsLeeren {
  static anbinden(wurzel) {
    if (!wurzel) return null;
    let l = PebsLeeren.gebunden.get(wurzel);
    if (!l) {
      l = new PebsLeeren(wurzel);
      PebsLeeren.gebunden.set(wurzel, l);
    }
    return l;
  }

  constructor(wurzel) {
    this.wurzel = wurzel;
    this.treffer = null;
    this.ueber = null;
    try {
      const blatt = new CSSStyleSheet();
      blatt.replaceSync(PebsLeeren.stil());
      wurzel.adoptedStyleSheets = [...(wurzel.adoptedStyleSheets || []), blatt];
    } catch (e) {
      return; // ältere Browser oder Tests ohne echtes DOM: ohne ✕
    }
    if (typeof wurzel.addEventListener !== "function") return;
    this.markieren(wurzel);
    if (typeof MutationObserver !== "undefined") {
      new MutationObserver((liste) => {
        for (const m of liste) for (const n of m.addedNodes) if (n.nodeType === 1) this.markieren(n);
      }).observe(wurzel, { childList: true, subtree: true });
    }
    const an = (art, f) => wurzel.addEventListener(art, f, true);
    an("pointerdown", (e) => this.runter(e));
    an("mousedown", (e) => {
      // Ohne frisches pointerdown hier prüfen: Am Handy schluckt der Griff zum Vergrößern niedriger Textfelder (unten rechts,
      // für Finger größer) die Berührung, nur mousedown und click kommen an (seit 28.12.2026).
      const t = this.treffer;
      if (!t || t.el !== e.target || Date.now() - t.zeit > 2500) this.runter(e);
      if (this.treffer && this.treffer.el === e.target) e.preventDefault(); // Fokus und Einfügemarke bleiben, wo sie sind
    });
    an("click", (e) => this.klick(e));
    an("pointerover", (e) => {
      if (e.pointerType === "mouse") this.breite(e.target);
    });
    an("pointermove", (e) => this.zeiger(e));
    an("pointerout", (e) => {
      if (e.target === this.ueber) this.zeiger(null);
    });
    an("focusin", (e) => this.breite(e.target));
    an("focusout", (e) => this.verlassen(e.target));
    an("input", (e) => {
      if (e.isTrusted && e.target) delete e.target._pebsLeerAlt; // danach selbst getippt: Strg+Z wie gewohnt
      if (e.target && e.target.localName === "textarea") this.breite(e.target); // Rollbalken kann dazukommen
    });
    an("change", (e) => {
      if (e.target) delete e.target._pebsLeerOffen;
    });
    an("keydown", (e) => this.taste(e));
  }

  static feld(el) {
    if (!el || el.nodeType !== 1) return false;
    if (el.localName === "textarea") return true;
    return el.localName === "input" && PebsLeeren.TYPEN.includes(el.type);
  }

  static suche(el) {
    if (el.type === "search" || el.getAttribute("role") === "searchbox") return true;
    const d = el.dataset ? Object.values(el.dataset) : [];
    const text = [el.name, el.getAttribute("class"), el.getAttribute("aria-label"), el.getAttribute("placeholder"), ...d].join(" ");
    return /such|search|filter/i.test(text);
  }

  // Felder kennzeichnen; ohne Platzhalter bekommen sie einen leeren, damit :placeholder-shown „leer“ anzeigt
  markieren(knoten) {
    const liste = PebsLeeren.feld(knoten) ? [knoten] : knoten.querySelectorAll ? knoten.querySelectorAll("input, textarea") : [];
    for (const el of liste) {
      if (!PebsLeeren.feld(el) || el.hasAttribute("data-pebs-x")) continue;
      const suche = PebsLeeren.suche(el);
      el.setAttribute("data-pebs-x", suche ? "suche" : "");
      if (!(el.getAttribute("placeholder") || "").trim()) el.setAttribute("placeholder", " ");
      if (suche && el.isConnected) this.breite(el);
    }
  }

  aktiv(el) {
    const a = el && el.getAttribute("data-pebs-x");
    return a !== null && a !== undefined && a !== "aus";
  }

  // Schmale Felder bekommen ein kleineres ✕; in mehrzeiligen Feldern rückt es links neben den Rollbalken
  breite(el) {
    if (!PebsLeeren.feld(el) || !this.aktiv(el)) return;
    if (el.localName === "textarea") {
      const st = getComputedStyle(el);
      const rb = el.offsetWidth - el.clientWidth - (parseFloat(st.borderLeftWidth) || 0) - (parseFloat(st.borderRightWidth) || 0);
      const neu = rb > 0 ? `${rb}px` : "";
      if (el.style.getPropertyValue("--pebs-x-rb") !== neu) {
        if (neu) el.style.setProperty("--pebs-x-rb", neu);
        else el.style.removeProperty("--pebs-x-rb");
      }
      return;
    }
    const w = el.offsetWidth;
    if (w) el.toggleAttribute("data-pebs-x-eng", w < 110);
  }

  leer(el) {
    try {
      return el.matches(":placeholder-shown");
    } catch (e) {
      return !el.value;
    }
  }

  // Ist das ✕ gerade zu sehen?
  sichtbar(el, e) {
    if (!this.aktiv(el) || el.readOnly || el.disabled || this.leer(el)) return false;
    if (el.getAttribute("data-pebs-x") === "suche" || this.wurzel.activeElement === el) return true;
    if (!e || e.pointerType !== "mouse") return false;
    try {
      return matchMedia("(any-hover: hover)").matches;
    } catch (x) {
      return true;
    }
  }

  // Liegt der Zeiger auf dem ✕? Rechts im Feld, bei mehrzeiligen Feldern oben rechts
  imX(el, e) {
    const r = el.getBoundingClientRect();
    if (!r.width) return false;
    const st = getComputedStyle(el);
    const rechts = el.localName === "textarea" // mehrzeilig: links vom Rollbalken
      ? r.left + (parseFloat(st.borderLeftWidth) || 0) + el.clientWidth
      : r.right - (parseFloat(st.borderRightWidth) || 0);
    const breite = el.hasAttribute("data-pebs-x-eng") ? 26 : 34;
    if (e.clientX < rechts - breite || e.clientX > rechts + 1) return false;
    if (el.localName === "textarea") return e.clientY <= r.top + (parseFloat(st.borderTopWidth) || 0) + 34;
    return true;
  }

  runter(e) {
    this.treffer = null;
    const el = e.target;
    if (e.button || !PebsLeeren.feld(el) || !this.sichtbar(el, e) || !this.imX(el, e)) return;
    this.treffer = { el, fokus: this.wurzel.activeElement === el, zeit: Date.now() };
  }

  klick(e) {
    const t = this.treffer;
    this.treffer = null;
    if (!t || t.el !== e.target || e.button || Date.now() - t.zeit > 2500 || !this.imX(t.el, e)) return;
    e.preventDefault();
    e.stopImmediatePropagation();
    this.leeren(t.el, t.fokus);
  }

  leeren(el, fokus) {
    el._pebsLeerAlt = el.value;
    el.value = "";
    this.melden(el, fokus);
    if (fokus && !el.isConnected) this.wiederfinden(el); // die Karte hat das Feld neu gezeichnet: dort weiterschreiben
  }

  // input sofort; change beim Verlassen des Felds wie beim Tippen – oder sofort, wenn es nicht ausgewählt ist
  melden(el, fokus) {
    let ereignis;
    try {
      ereignis = new InputEvent("input", { bubbles: true, composed: true, inputType: "deleteContentBackward" });
    } catch (x) {
      ereignis = new Event("input", { bubbles: true, composed: true });
    }
    el.dispatchEvent(ereignis);
    if (fokus && el.isConnected && this.wurzel.activeElement === el) el._pebsLeerOffen = true;
    else el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  verlassen(el) {
    if (!el || !el._pebsLeerOffen) return;
    delete el._pebsLeerOffen;
    el.dispatchEvent(new Event("change", { bubbles: true }));
  }

  wiederfinden(alt) {
    const merkmal = (el) => [el.localName, el.type, el.name, el.getAttribute("class"),
      ...[...el.attributes].filter((a) => a.name.startsWith("data-") && !a.name.startsWith("data-pebs-x")).map((a) => `${a.name}=${a.value}`)].join("|");
    const m = merkmal(alt);
    const gleich = [...this.wurzel.querySelectorAll("input, textarea")].filter((el) => merkmal(el) === m);
    if (gleich.length === 1) {
      try {
        gleich[0].focus({ preventScroll: true });
      } catch (x) {
        /* nichts */
      }
    }
  }

  // Strg+Z gleich nach dem Leeren holt den Text zurück
  taste(e) {
    const el = e.target;
    if (!el || el._pebsLeerAlt === undefined || el.value !== "") return;
    if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || String(e.key).toLowerCase() !== "z") return;
    e.preventDefault();
    const alt = el._pebsLeerAlt;
    delete el._pebsLeerAlt;
    el.value = alt;
    const offen = el._pebsLeerOffen;
    delete el._pebsLeerOffen;
    el.dispatchEvent(new Event("input", { bubbles: true, composed: true }));
    if (!offen) el.dispatchEvent(new Event("change", { bubbles: true })); // war das Leeren schon gemeldet, auch das Zurückholen
  }

  // Maus über dem ✕: Hand als Zeiger, ✕ dunkler
  zeiger(e) {
    const el = e && e.pointerType === "mouse" && PebsLeeren.feld(e.target) && this.sichtbar(e.target, e) && this.imX(e.target, e)
      ? e.target : null;
    if (el === this.ueber) return;
    if (this.ueber) this.ueber.removeAttribute("data-pebs-x-ueber");
    this.ueber = el;
    if (el) el.setAttribute("data-pebs-x-ueber", "");
  }

  static stil() {
    const bild = (deckung) => `url("data:image/svg+xml,${encodeURIComponent(
      `<svg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 24 24'><circle cx='12' cy='12' r='10' fill='#7a7a7a' fill-opacity='${deckung}'/>`
      + "<path d='M8.2 8.2l7.6 7.6M15.8 8.2l-7.6 7.6' stroke='#fff' stroke-width='2.2' stroke-linecap='round'/></svg>")}")`;
    const v = '[data-pebs-x]:not([data-pebs-x="aus"]):not(:placeholder-shown):read-write';
    const zu = (z) => [`${v}:is(:focus, [data-pebs-x="suche"])${z}`];
    const ueber = (z) => [`${v}:hover${z}`];
    const regel = (sel, inhalt) => `${sel.join(", ")} { ${inhalt} }`;
    const an = `padding-right:30px !important; background-image:${bild(0.6)} !important; background-repeat:no-repeat !important;
      background-size:18px 18px !important; background-position:right 7px center !important; background-origin:padding-box !important;`;
    const eng = "padding-right:24px !important; background-size:15px 15px !important; background-position:right 5px center !important;";
    const oben = "background-position:right calc(7px + var(--pebs-x-rb, 0px)) top 7px !important;";
    const ohneDreher = "-webkit-appearance:none; appearance:none; margin:0;";
    return `
      ${regel(zu(""), an)}
      ${regel(zu("[data-pebs-x-eng]"), eng)}
      ${regel(zu("").map((s) => `textarea${s}`), oben)}
      ${regel(zu("[data-pebs-x-eng]").map((s) => `input[type="number"]${s}::-webkit-inner-spin-button`), ohneDreher)}
      @media (any-hover: hover) {
        ${regel(ueber(""), an)}
        ${regel(ueber("[data-pebs-x-eng]"), eng)}
        ${regel(ueber("").map((s) => `textarea${s}`), oben)}
        ${regel(ueber("[data-pebs-x-eng]").map((s) => `input[type="number"]${s}::-webkit-inner-spin-button`), ohneDreher)}
        ${v}[data-pebs-x-ueber] { cursor:pointer !important; background-image:${bild(0.9)} !important; }
      }
      textarea[data-pebs-x]:not([data-pebs-x="aus"]):read-write { padding-right:30px !important; }
      input[type="search"][data-pebs-x]:not([data-pebs-x="aus"])::-webkit-search-cancel-button { -webkit-appearance:none; appearance:none; display:none; }
    `;
  }
}
PebsLeeren.TYPEN = ["text", "search", "number", "email", "url", "tel", "password"];
PebsLeeren.gebunden = new WeakMap();
// ------------------------------------------------------------------ Ende „✕ zum Leeren“

// ------------------------------------------------------------------ Markieren und kopieren (gleich in allen peBs-Karten)
// Home Assistant sperrt im Dashboard das Markieren (hui-root: user-select:none). Der Baustein macht Texte und Zahlen der
// Karte wieder markierbar (am Handy lange drücken, am Rechner ziehen oder doppelklicken); Knöpfe, Reiter und Schalter
// bleiben ausgenommen. Solange etwas markiert oder ein Zettel offen ist, hält halten() das Neuzeichnen an und holt es
// danach nach. Der Klick am Ende einer Markierung löst nichts aus. In Diagrammen öffnet ein Tipp auf einen Teil mit
// data-tip (HTML) oder SVG-<title> einen Zettel mit den Werten: Er bleibt stehen, bis woanders getippt wird, lässt sich
// markieren und kopiert mit „Kopieren“ alles. zeigen(html|{text}, ereignis, element[, behaelter]) öffnet ihn auch für eigene Tooltips.
// Optionen: nurIn = nur diese Teile markierbar, tips = eigene Tooltips der Karte (bei offenem Zettel ausgeblendet),
// aktionen = weitere Teile, die selbst etwas tun (dort kein Zettel), titel = auch der Hinweistext (title) von HTML-Teilen.
class PebsMarkieren {
  constructor(wurzel, optionen = {}) {
    this.wurzel = wurzel;
    this.opt = optionen;
    this.wartet = new Map(); // aufgeschobenes Neuzeichnen, je Aufruf nur das letzte
    this.zettelEl = null;
    this.tippsBlatt = null;
    try {
      const blatt = new CSSStyleSheet();
      blatt.replaceSync(PebsMarkieren.stil(optionen));
      const neu = [blatt];
      if (optionen.tips) {
        this.tippsBlatt = new CSSStyleSheet();
        this.tippsBlatt.replaceSync(`${optionen.tips} { visibility:hidden !important; }`);
        this.tippsBlatt.disabled = true;
        neu.push(this.tippsBlatt);
      }
      wurzel.adoptedStyleSheets = [...(wurzel.adoptedStyleSheets || []), ...neu];
    } catch (e) {
      /* ältere Browser: ohne eigenen Stil */
    }
    if (!wurzel || typeof wurzel.addEventListener !== "function") return; // ohne echtes DOM (Tests)
    wurzel.addEventListener("pointerdown", (e) => this._runter(e), true);
    wurzel.addEventListener("click", (e) => this._klickVorher(e), true);
    wurzel.addEventListener("click", (e) => this._klickNachher(e));
    PebsMarkieren.global();
  }

  static stil(o) {
    return `${o.nurIn || ":host"} { -webkit-user-select:text; user-select:text; -webkit-touch-callout:default; }
    ${PebsMarkieren.NICHT_MARKIERBAR} { -webkit-user-select:none; user-select:none; }
    input, textarea, [contenteditable]:not([contenteditable="false"]) { -webkit-user-select:text; user-select:text; }
    .pebs-mk-zettel { position:absolute; z-index:30; box-sizing:border-box; min-width:130px; max-width:min(300px, calc(100% - 8px));
      padding:8px 10px 6px; border-radius:10px; border:1px solid var(--divider-color, #ddd); text-align:left; white-space:normal;
      background:var(--card-background-color, var(--ha-card-background, #fff)); color:var(--primary-text-color, #212121);
      box-shadow:0 4px 14px rgba(0,0,0,.22); font-size:.82rem; line-height:1.4; font-weight:normal; letter-spacing:normal;
      -webkit-user-select:text; user-select:text; pointer-events:auto; cursor:auto; }
    .pebs-mk-inhalt { overflow-wrap:anywhere; }
    .pebs-mk-inhalt.pebs-mk-text { white-space:pre-line; }
    .pebs-mk-leiste { display:flex; justify-content:flex-end; gap:6px; margin-top:6px; }
    .pebs-mk-zettel button { all:unset; display:inline-flex; align-items:center; box-sizing:border-box; padding:3px 10px; min-height:26px;
      border-radius:13px; border:1px solid var(--divider-color, #ddd); font:inherit; font-size:.78rem; line-height:1.2;
      color:var(--primary-color, #03a9f4); background:transparent; cursor:pointer; -webkit-user-select:none; user-select:none; }
    .pebs-mk-zettel button:focus-visible { outline:2px solid var(--primary-color, #03a9f4); outline-offset:1px; }
    .pebs-mk-zettel button.pebs-mk-zu { color:var(--secondary-text-color, #727272); }`;
  }

  // Markierter Text in dieser Karte?
  markiert() {
    let s = null;
    try {
      s = this.wurzel.getSelection ? this.wurzel.getSelection() : document.getSelection();
    } catch (e) {
      s = null;
    }
    if (!s || s.isCollapsed || !s.rangeCount || !String(s).trim()) return false;
    const drin = (n) => !!n && (n === this.wurzel.host || this.wurzel.contains(n));
    if (drin(s.anchorNode) || drin(s.focusNode)) return true;
    try {
      const r = s.getComposedRanges ? s.getComposedRanges({ shadowRoots: [this.wurzel] })[0] : null;
      return !!r && (drin(r.startContainer) || drin(r.endContainer));
    } catch (e) {
      return false;
    }
  }

  belegt() {
    if (this.zettelEl && !this.zettelEl.isConnected) this.zettelZu(false);
    return !!this.zettelEl || this.markiert();
  }

  // Am Anfang des Neuzeichnens: if (this._mk.halten(() => this._render())) return; – später kommt jeder Aufruf einmal dran
  halten(weiter) {
    if (!this.belegt()) return false;
    const k = String(weiter);
    this.wartet.delete(k);
    this.wartet.set(k, weiter);
    PebsMarkieren.wartende.add(this);
    return true;
  }

  nachholen() {
    if (PebsMarkieren.unten || this.belegt()) return;
    PebsMarkieren.wartende.delete(this);
    const alle = [...this.wartet.values()];
    this.wartet.clear();
    alle.forEach((f) => {
      try {
        f();
      } catch (e) {
        console.error(e);
      }
    });
  }

  // Knopf antippen beendet die Markierung, damit er wirkt; in Text tippen erledigt der Browser selbst
  _runter(e) {
    if (e.button || !this.markiert()) return;
    let weg = !!this.opt.nurIn;
    for (const el of e.composedPath()) {
      if (el === this.wurzel) break;
      if (!el || el.nodeType !== 1) continue;
      if (el.matches(PebsMarkieren.STEUERUNG)) {
        weg = true;
        break;
      }
      const st = getComputedStyle(el);
      const us = st.userSelect || st.webkitUserSelect;
      if (us && us !== "auto") {
        weg = us === "none";
        break;
      }
    }
    if (weg) {
      try {
        document.getSelection().removeAllRanges();
      } catch (e2) {
        /* nichts */
      }
    }
  }

  // Ende einer Markierung (ziehen, doppelt oder dreifach klicken): nicht auf- und zuklappen oder auswählen
  _klickVorher(e) {
    if (e.button || !this.markiert()) return;
    let zusammenfassung = false;
    for (const el of e.composedPath()) {
      if (el === this.wurzel) break;
      if (!el || el.nodeType !== 1) continue;
      if (el.matches(PebsMarkieren.STEUERUNG)) return;
      if (el.localName === "summary") zusammenfassung = true;
    }
    e.stopImmediatePropagation();
    e.stopPropagation();
    if (zusammenfassung) e.preventDefault();
  }

  _klickNachher(e) {
    if (e.button || this.markiert()) return;
    let quelle = null;
    for (const el of e.composedPath()) {
      if (el === this.wurzel) break;
      if (!el || el.nodeType !== 1) continue;
      if (el.classList.contains("pebs-mk-zettel") || el.matches(PebsMarkieren.AKTION)) return;
      if (this.opt.aktionen && el.matches(this.opt.aktionen)) return;
      if (!quelle) quelle = PebsMarkieren.quelle(el, this.opt.titel);
    }
    if (!quelle) return;
    // erst nach den Klick-Handlern der Karte: zeichnet sie dabei neu, war es eine Aktion – dann kein Zettel
    const pfad = e.composedPath();
    const ort = { clientX: e.clientX, clientY: e.clientY, composedPath: () => pfad };
    setTimeout(() => {
      if (quelle.el.isConnected && !this.markiert()) {
        this.zeigen(quelle.html != null ? quelle.html : { text: quelle.text }, ort, quelle.el);
      }
    }, 0);
  }

  static quelle(el, mitTitel) {
    const tip = el.getAttribute("data-tip");
    if (tip && tip.trim()) return { el, html: tip };
    if (typeof SVGElement !== "undefined" && el instanceof SVGElement) {
      const t = [...el.children].find((k) => k.localName === "title");
      const text = t ? t.textContent.trim() : "";
      if (text) return { el, text };
    }
    const titel = mitTitel ? (el.getAttribute("title") || "").trim() : "";
    return titel ? { el, text: titel } : null;
  }

  // Zettel mit den Werten (html: Text mit HTML der Karte, sonst { text }); behaelter: wohin (auch die Wurzel selbst)
  zeigen(inhaltWert, ereignis, el, behaelter) {
    this.zettelZu(false);
    const pfad = ereignis && ereignis.composedPath ? ereignis.composedPath() : [];
    // Kind ohne eigenes Schatten-DOM (dort würde der Zettel nicht gezeigt), sonst die Wurzel selbst
    const ohne = (x) => x && x.nodeType === 1 && !x.shadowRoot && !/^(style|link|script|template)$/.test(x.localName);
    behaelter = behaelter
      || pfad.find((x) => x && x.localName === "ha-card" && this.wurzel.contains(x))
      || (el && el.closest && el.closest("ha-card"))
      || this.wurzel.querySelector("ha-card")
      || [...this.wurzel.children].find(ohne)
      || this.wurzel;
    const mass = behaelter.host || behaelter; // an der Wurzel selbst: an der Karte messen
    const z = document.createElement("div");
    z.className = "pebs-mk-zettel";
    z.setAttribute("role", "dialog");
    z.setAttribute("aria-label", "Werte");
    z.innerHTML = '<div class="pebs-mk-inhalt"></div><div class="pebs-mk-leiste">'
      + '<button type="button" class="pebs-mk-kopieren">Kopieren</button>'
      + '<button type="button" class="pebs-mk-zu" title="Schließen" aria-label="Schließen">✕</button></div>';
    const inhalt = z.firstElementChild;
    if (typeof inhaltWert === "string") inhalt.innerHTML = inhaltWert;
    else {
      inhalt.textContent = (inhaltWert && inhaltWert.text) || "";
      inhalt.classList.add("pebs-mk-text");
    }
    z.querySelector(".pebs-mk-kopieren").addEventListener("click", async (ev) => {
      ev.stopPropagation();
      const k = ev.currentTarget;
      const ok = await PebsMarkieren.kopieren(inhalt.innerText.trim());
      k.textContent = ok ? "✓ Kopiert" : "✗ Nicht kopiert";
      clearTimeout(k._uhr);
      k._uhr = setTimeout(() => { k.textContent = "Kopieren"; }, 1800);
    });
    z.querySelector(".pebs-mk-zu").addEventListener("click", (ev) => {
      ev.stopPropagation();
      this.zettelZu();
    });
    if (getComputedStyle(mass).position === "static") mass.style.position = "relative";
    behaelter.appendChild(z);
    this.zettelEl = z;
    PebsMarkieren.offen.add(this);
    if (this.tippsBlatt) this.tippsBlatt.disabled = false;
    this._legen(z, mass, ereignis, el);
  }

  _legen(z, b, e, el) {
    const er = el && el.getBoundingClientRect ? el.getBoundingClientRect() : b.getBoundingClientRect();
    const x = e && e.clientX ? e.clientX : er.left + er.width / 2;
    const y = e && e.clientY ? e.clientY : er.top + er.height / 2;
    const br = b.getBoundingClientRect();
    const ox = br.left + b.clientLeft;
    const oy = br.top + b.clientTop;
    const zb = z.offsetWidth;
    const zh = z.offsetHeight;
    const bb = b.clientWidth;
    const bh = b.clientHeight;
    const links = Math.max(4, Math.min(x - ox - zb / 2, bb - zb - 4));
    let oben = y - oy + 16;
    if (oben + zh > bh - 4 && y - oy - zh - 16 >= 4) oben = y - oy - zh - 16;
    const st = getComputedStyle(b);
    const schneidet = st.overflowX !== "visible" || st.overflowY !== "visible";
    if (schneidet && (oben + zh > bh - 2 || oben < 2 || zb > bb - 8)) {
      // Karte zu klein und schneidet ab: über allem am Bildschirm festmachen
      z.style.position = "fixed";
      const fl = Math.max(4, Math.min(x - zb / 2, window.innerWidth - zb - 4));
      const fo = y + 16 + zh > window.innerHeight - 4 ? Math.max(4, y - zh - 16) : y + 16;
      z.style.left = `${fl}px`;
      z.style.top = `${fo}px`;
      const ist = z.getBoundingClientRect(); // ein Vorfahr mit transform verschiebt „fixed“ – ausgleichen
      z.style.left = `${2 * fl - ist.left}px`;
      z.style.top = `${2 * fo - ist.top}px`;
      return;
    }
    z.style.left = `${links}px`;
    z.style.top = `${oben}px`;
  }

  zettelZu(nachholen = true) {
    if (this.zettelEl) this.zettelEl.remove();
    this.zettelEl = null;
    PebsMarkieren.offen.delete(this);
    if (this.tippsBlatt) this.tippsBlatt.disabled = true;
    if (nachholen) PebsMarkieren.spaeter();
  }

  static async kopieren(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (e) {
      /* weiter mit dem alten Weg */
    }
    const feld = document.createElement("textarea");
    feld.value = text;
    feld.setAttribute("readonly", "");
    feld.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;";
    document.body.appendChild(feld);
    feld.select();
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (e) {
      ok = false;
    }
    feld.remove();
    return ok;
  }

  static spaeter(ms = 150) {
    clearTimeout(PebsMarkieren.uhr);
    PebsMarkieren.uhr = setTimeout(() => [...PebsMarkieren.wartende].forEach((m) => m.nachholen()), ms);
  }

  static global() {
    if (PebsMarkieren.bereit || typeof document === "undefined" || typeof document.addEventListener !== "function") return;
    PebsMarkieren.bereit = true;
    document.addEventListener("selectionchange", () => PebsMarkieren.spaeter());
    window.addEventListener("pointerdown", (e) => {
      PebsMarkieren.unten = true;
      const pfad = e.composedPath();
      [...PebsMarkieren.offen].forEach((m) => {
        if (!pfad.includes(m.zettelEl)) m.zettelZu();
      });
      // Tipp außerhalb einer wartenden Karte beendet deren Markierung – wo nichts markierbar ist, hebt der Browser
      // sie sonst nicht auf und die Karte bliebe angehalten
      if (!e.button) {
        [...PebsMarkieren.wartende].forEach((m) => {
          if (!pfad.includes(m.wurzel.host) && m.markiert()) {
            try {
              document.getSelection().removeAllRanges();
            } catch (e2) {
              /* nichts */
            }
          }
        });
      }
    }, true);
    const hoch = () => {
      PebsMarkieren.unten = false;
      PebsMarkieren.spaeter(300);
    };
    window.addEventListener("pointerup", hoch, true);
    window.addEventListener("pointercancel", hoch, true);
    window.addEventListener("keydown", (e) => {
      if (e.key === "Escape") [...PebsMarkieren.offen].forEach((m) => m.zettelZu());
    }, true);
  }
}
PebsMarkieren.wartende = new Set();
PebsMarkieren.offen = new Set();
PebsMarkieren.unten = false;
PebsMarkieren.LEER = { halten: () => false, zeigen() {}, zettelZu() {}, markiert: () => false };
PebsMarkieren.STEUERUNG = "button, a[href], input, select, textarea, label, option, [role=tab], [role=link], [role=menuitem], "
  + "[role=option], [role=checkbox], [role=switch], [role=slider], [contenteditable]:not([contenteditable=false]), ha-icon-button, "
  + "ha-button, mwc-button, ha-switch, ha-checkbox, ha-radio, ha-select, ha-textfield, ha-slider, ha-formfield";
PebsMarkieren.AKTION = `${PebsMarkieren.STEUERUNG}, summary, [role=button], [data-aktion], [data-action], [data-a], [data-tab], [data-pick], [onclick]`;
PebsMarkieren.NICHT_MARKIERBAR = "button, label, select, option, [role=tab], [role=switch], [role=checkbox], [draggable=true], "
  + "ha-icon, ha-svg-icon, ha-state-icon, ha-icon-button, ha-button, mwc-button, ha-switch, ha-checkbox, ha-radio, ha-slider, ha-select";
// ------------------------------------------------------------------ Ende „Markieren und kopieren“

// ------------------------------------------------------------------ Weitergeben (gleich in allen peBs-Karten)
// Unter jeder Einschätzung und jedem Eintrag – Befunden, Hinweisen, Empfehlungen, Fristen, Buchungen, Antworten von
// Claude … – stehen vier Knöpfe: „Kopieren“ legt Titel und Text in die Zwischenablage (auch ohne HTTPS). „Teilen“ schickt
// sie an eine App: in der Android-App von Home Assistant über die Android-Auswahl „Teilen mit …“ (ein intent:-Link, den
// die App an Android weiterreicht), im Browser mit HTTPS über die Teilen-Funktion des Systems, sonst wird kopiert.
// „Als Aufgabe“ öffnet das Formular „Neue Aufgabe“ von peBs Familienaufgaben vorausgefüllt über der Seite (ohne
// Familienaufgaben fehlt der Knopf). „Claude fragen“ schickt eine Frage samt Text des Eintrags an den peBs Assistenten
// (Dienst frage); dieselbe Claude-Aufgabe, die dort die Dokumente auswertet, beantwortet sie. Frage, Stand und Antwort
// stehen danach unter dem Eintrag (Websocket pebs_assistent/fragen) – die Antwort wieder mit Kopieren, Teilen, Als
// Aufgabe. Unter der letzten Antwort steht „Antworten“: Das Feld öffnet sich genau dort, die Antwort geht mit
// antwort_auf als weitere Frage zum selben Eintrag (Assistent ab 1.68.0). Mit erledigen = { domain, ziel, was } – nur
// bei Einträgen, die sich abhaken lassen, z. B. offenen Hinweisen – darf Claude den Eintrag abhaken, wenn die Frage
// sagt, dass er erledigt ist: Der Assistent ruft dann <domain>.eintrag_erledigt auf (ziel, auftrag, grund, antwort →
// ok, text, ziele); das Ergebnis steht unter der Antwort, mit „Rückgängig“ (Dienst auftrag, aktion erledigt_zurueck).
// Angelegte Aufgaben merkt sich peBs Familienaufgaben (ab 1.13.0, Feld „verweis“ = Schlüssel des Eintrags,
// Dienst verweise): Unter dem Eintrag steht dann auf jedem Gerät „Als Aufgabe angelegt: …“ mit Link, erledigte mit
// „erledigt“, gelöschte nicht mehr (bei älteren Fassungen nur auf dem Gerät, das sie angelegt hat).
// Karte: PebsWeitergeben.knoepfe(this, { id, titel, text, quelle, tags, aufgabe, notiz, kopieren, betreff, frist,
// geplant, fragen, dom }[, { klasse, kompakt }]) gibt die Leiste als HTML zurück – id = fester Schlüssel des Eintrags
// (sonst der Titel), quelle = Name der Integration, aufgabe = Titel der Aufgabe (sonst titel), notiz = Notiz der Aufgabe
// (sonst Titel, Text und Herkunft), kopieren = nur dieser Text beim Kopieren, frist bzw. geplant = Frist bzw. Termin der
// Aufgabe (JJJJ-MM-TT; vergangene Daten bleiben leer), fragen: false = ohne „Claude fragen“ (z. B. wo die Karte eigene
// Rückfragen hat), dom: true bzw. ein CSS-Selektor = den Text erst beim Tippen aus dem umgebenden Bereich lesen (was
// dort zu sehen ist, ohne Knöpfe und Eingabefelder) – für Abschnitte, deren Text sich schwer zusammensetzen lässt.
// Klicks und Eingaben fängt der Baustein selbst an this.shadowRoot ab, in der Erfassungsphase – so klappt ein
// umgebender Klick-Bereich nichts auf oder zu. PebsWeitergeben.text(...teile) setzt Zeilen ohne leere Teile zusammen.
class PebsWeitergeben {
  static knoepfe(karte, e, opt = {}) {
    if (!karte || !e || !(e.titel || e.text)) return "";
    const k = PebsWeitergeben.schluessel(e);
    PebsWeitergeben.ablegen(karte, k, e);
    PebsWeitergeben.binden(karte);
    if (!PebsWeitergeben.karten) PebsWeitergeben.karten = new Set();
    PebsWeitergeben.karten.add(karte);
    PebsWeitergeben.verweiseLaden(karte);
    const esc = PebsWeitergeben.esc;
    const knopf = (art, icon, text, hinweis) => `<button type="button" class="pebs-wg-knopf" data-pebs-wg="${art}" data-pebs-wg-k="${k}" title="${esc(hinweis)}"><ha-icon icon="${icon}"></ha-icon><span>${text}</span></button>`;
    const fragen = PebsWeitergeben.fragenDa(karte, e);
    if (fragen) PebsWeitergeben.fragenLaden(karte, e.quelle);
    const klassen = ["pebs-wg", opt.klasse || "", opt.kompakt ? "pebs-wg-kompakt" : ""].filter(Boolean).join(" ");
    return `<div class="${esc(klassen)}" data-pebs-wg-leiste="${k}">`
      + knopf("kopieren", "mdi:content-copy", "Kopieren", "Text in die Zwischenablage kopieren")
      + knopf("teilen", "mdi:share-variant", "Teilen", "An eine App senden, z. B. WhatsApp oder E-Mail")
      + (PebsWeitergeben.aufgabenDa(karte) ? knopf("aufgabe", "mdi:clipboard-plus-outline", "Als Aufgabe", "Als Aufgabe in peBs Familienaufgaben anlegen – das Formular öffnet sich vorausgefüllt") : "")
      + (fragen ? knopf("fragen", "mdi:chat-question-outline", "Claude fragen", "Frage zu diesem Eintrag an Claude – die Antwort erscheint hier") : "")
      + `<div class="pebs-wg-unten" data-pebs-wg-unten="${k}">${PebsWeitergeben.untenHtml(karte, k, e)}</div></div>`;
  }

  // Zeilen zusammensetzen: leere Teile fallen weg, Listen werden aufgelöst
  static text(...teile) {
    return teile.flat(3).map((t) => (t === null || t === undefined || t === false ? "" : String(t).trim())).filter(Boolean).join("\n");
  }

  static schluessel(e) {
    const s = `${e.quelle || ""}|${e.id || e.titel || e.text || ""}`;
    let h = 0x811c9dc5;
    for (let i = 0; i < s.length; i += 1) {
      h ^= s.charCodeAt(i);
      h = Math.imul(h, 0x01000193) >>> 0;
    }
    return `w${h.toString(36)}`;
  }

  static ablegen(karte, k, e) {
    if (!karte.__pebsWg) karte.__pebsWg = new Map();
    const m = karte.__pebsWg;
    m.delete(k);
    m.set(k, e);
    if (m.size > 800) [...m.keys()].slice(0, 400).forEach((alt) => m.delete(alt));
  }

  static binden(karte) {
    const w = karte.shadowRoot;
    if (!w || typeof w.addEventListener !== "function") return;
    if (!w.__pebsWgBlatt) {
      try {
        w.__pebsWgBlatt = new CSSStyleSheet();
        w.__pebsWgBlatt.replaceSync(PebsWeitergeben.STIL);
      } catch (x) {
        w.__pebsWgBlatt = "ohne"; // ältere Browser: ohne eigenen Stil
      }
    }
    // Setzt eine Karte ihre Stile später neu, den eigenen wieder dazunehmen
    if (w.__pebsWgBlatt !== "ohne" && Array.isArray(w.adoptedStyleSheets) && !w.adoptedStyleSheets.includes(w.__pebsWgBlatt)) {
      try {
        w.adoptedStyleSheets = [...w.adoptedStyleSheets, w.__pebsWgBlatt];
      } catch (x) {
        /* ohne eigenen Stil */
      }
    }
    if (w.__pebsWgAn) return;
    w.__pebsWgAn = true;
    w.addEventListener("click", (ev) => {
      const el = ev.target && ev.target.closest ? ev.target.closest("[data-pebs-wg]") : null;
      if (el) {
        ev.preventDefault();
        ev.stopPropagation();
        PebsWeitergeben.klick(karte, el);
      } else if (ev.target && ev.target.closest && ev.target.closest(".pebs-wg-form")) {
        ev.stopPropagation(); // Tipp ins Frage-Feld: nichts auf- oder zuklappen
      }
    }, true);
    // Eingaben im Frage-Feld merken (übersteht das Neuzeichnen der Karte) und nicht an die Karte weitergeben
    const eingabe = (ev) => {
      const el = ev.target;
      if (!el || !el.dataset || !el.dataset.pebsWgFeld) return;
      ev.stopPropagation();
      const f = karte.__pebsWgFrage;
      if (f) f[el.dataset.pebsWgFeld] = el.value;
      PebsWeitergeben.schreibmarke(karte, el);
    };
    w.addEventListener("input", eingabe, true);
    w.addEventListener("change", eingabe, true);
    w.addEventListener("keydown", (ev) => {
      if (ev.target && ev.target.dataset && ev.target.dataset.pebsWgFeld) ev.stopPropagation();
    }, true);
    ["focusin", "keyup", "pointerup"].forEach((art) => w.addEventListener(art, (ev) => PebsWeitergeben.schreibmarke(karte, ev.target), true));
    // Verlässt man das Frage-Feld selbst (es ist danach noch da), bleibt es beim Neuzeichnen unausgewählt
    w.addEventListener("focusout", (ev) => {
      const el = ev.target;
      if (!el || !el.dataset || el.dataset.pebsWgFeld !== "text") return;
      setTimeout(() => {
        const f = karte.__pebsWgFrage;
        if (f && el.isConnected && w.activeElement !== el) f.tippt = 0;
      }, 0);
    }, true);
    // Zeichnet die Karte neu, während im Frage-Feld getippt wird: Feld wieder auswählen, Schreibmarke an dieselbe Stelle
    if (!w.__pebsWgBeobachter && typeof MutationObserver === "function") {
      w.__pebsWgBeobachter = new MutationObserver(() => {
        const f = karte.__pebsWgFrage;
        if (!f || !f.tippt || Date.now() - f.tippt > 300000) return;
        const feld = w.querySelector(`[data-pebs-wg-unten="${f.k}"] textarea`);
        if (!feld || w.activeElement === feld || (w.activeElement && w.activeElement !== feld)) return;
        const pos = Math.min(typeof f.pos === "number" ? f.pos : feld.value.length, feld.value.length);
        try {
          feld.focus({ preventScroll: true }); // löst „focusin“ aus und würde die Stelle überschreiben – daher vorher gemerkt
          feld.setSelectionRange(pos, pos);
          f.pos = pos;
        } catch (x) {
          /* Feld nicht auswählbar */
        }
      });
      w.__pebsWgBeobachter.observe(w, { childList: true, subtree: true });
    }
  }

  // Merkt, dass im Frage-Feld getippt wird, und wo die Schreibmarke steht
  static schreibmarke(karte, el) {
    if (!el || !el.dataset || el.dataset.pebsWgFeld !== "text") return;
    const f = karte.__pebsWgFrage;
    if (!f) return;
    f.tippt = Date.now();
    if (typeof el.selectionStart === "number") f.pos = el.selectionStart;
  }

  static async klick(karte, el) {
    const art = el.dataset.pebsWg;
    if (art === "oeffnen") {
      PebsWeitergeben.navigieren(el.getAttribute("href"));
      return;
    }
    if (el.disabled) return;
    const k = el.dataset.pebsWgK;
    const e = karte.__pebsWg && karte.__pebsWg.get(k);
    if (art === "frage-weg") {
      await PebsWeitergeben.frageWeg(karte, el);
      return;
    }
    if (art === "erledigt-zurueck") {
      await PebsWeitergeben.erledigtZurueck(karte, el);
      return;
    }
    if (!e) return;
    if (e.dom) {
      e.text = PebsWeitergeben.bereichText(el, e);
      if (e.text.startsWith(`${e.titel}\n`)) e.text = e.text.slice(e.titel.length + 1);
    }
    if (art === "kopieren") {
      const ok = await PebsWeitergeben.kopieren(PebsWeitergeben.kopierText(e));
      PebsWeitergeben.meldung(karte, el, ok ? "Kopiert" : "Kopieren ging nicht", ok);
    } else if (art === "teilen") {
      await PebsWeitergeben.teilen(karte, el, e);
    } else if (art === "aufgabe") {
      await PebsWeitergeben.alsAufgabe(karte, el, e, k);
    } else if (art === "fragen") {
      PebsWeitergeben.fragenFormular(karte, k);
    } else if (art === "antworten") {
      PebsWeitergeben.fragenFormular(karte, k, el.dataset.pebsWgQ || "");
    } else if (art === "fragen-zu") {
      karte.__pebsWgFrage = null;
      PebsWeitergeben.aktualisieren(karte, k);
    } else if (art === "senden") {
      await PebsWeitergeben.fragenSenden(karte, el, e, k);
    }
  }

  // Sichtbarer Text des Bereichs um die Leiste (ohne Knöpfe, Felder, Symbole und Erklärungen)
  static bereichText(el, e) {
    const leiste = el && el.closest ? el.closest("[data-pebs-wg-leiste]") : null;
    if (!leiste) return e.text || "";
    const wurzel = (typeof e.dom === "string" && leiste.closest(e.dom)) || leiste.parentElement;
    return PebsWeitergeben.domText(wurzel);
  }

  static domText(wurzel) {
    if (!wurzel) return "";
    const BLOCK = /^(DIV|P|LI|TR|H[1-6]|SECTION|TABLE|THEAD|TBODY|UL|OL|DL|DT|DD|DETAILS|SUMMARY|FIGURE|ARTICLE|HEADER|FOOTER|BLOCKQUOTE|PRE|HA-CARD)$/;
    const WEG = /^(BUTTON|SELECT|OPTION|INPUT|TEXTAREA|SCRIPT|STYLE|SVG|HA-ICON|DATALIST|TEMPLATE|CANVAS|IMG)$/;
    // Anzeigeart laut Stil: Ausgeblendetes fällt weg; Kästchen in der Zeile (Chips, Marken) bekommen Abstand
    const anzeige = (n) => {
      try {
        return typeof getComputedStyle === "function" && n.isConnected ? getComputedStyle(n).display || "" : "";
      } catch (_) {
        return "";
      }
    };
    let aus = "";
    const gehe = (n) => {
      if (n.nodeType === 3) {
        aus += n.nodeValue.replace(/\s+/g, " ");
        return;
      }
      if (n.nodeType !== 1) return;
      const t = String(n.tagName).toUpperCase();
      const kl = n.classList;
      if (WEG.test(t) || (kl && (kl.contains("pebs-wg") || kl.contains("pebs-hilfe") || kl.contains("pebs-mk-zettel")))) return;
      if (t === "BR") {
        aus += "\n";
        return;
      }
      const d = n === wurzel ? "" : anzeige(n);
      if (d === "none") return;
      const block = BLOCK.test(t);
      const kaestchen = !block && d !== "" && d !== "inline" && d !== "contents" && !/^table-/.test(d);
      if (block) aus += "\n";
      else if (kaestchen) aus += " ";
      if (t === "DETAILS" && !n.open) {
        const kopf = [...n.children].find((c) => String(c.tagName).toUpperCase() === "SUMMARY");
        if (kopf) gehe(kopf);
        aus += "\n";
        return;
      }
      n.childNodes.forEach(gehe);
      if (t === "TH") aus += ": ";
      else if (t === "TD") aus += "  ";
      if (block) aus += "\n";
      else if (kaestchen) aus += " ";
    };
    gehe(wurzel);
    return aus.split("\n").map((z) => z.replace(/[ \t]+/g, " ").trim()).filter(Boolean).join("\n");
  }

  static kopierText(e) {
    if (e.kopieren !== undefined && e.kopieren !== null) return String(e.kopieren);
    return [e.titel, e.text].map((x) => String(x || "").trim()).filter(Boolean).join("\n\n");
  }

  static teilText(e) {
    const teile = [e.titel, e.text].map((x) => String(x || "").trim()).filter(Boolean);
    if (e.quelle) teile.push(`– aus ${e.quelle} (Home Assistant)`);
    return teile.join("\n\n");
  }

  static kuerzen(t, n) {
    const x = String(t || "").trim();
    return x.length <= n ? x : `${x.slice(0, n - 1).trimEnd()}…`;
  }

  // Zwischenablage – ohne HTTPS (lokale Adresse, VPN) gibt es navigator.clipboard nicht, dann über ein Textfeld
  static async kopieren(text) {
    try {
      if (navigator.clipboard && window.isSecureContext) {
        await navigator.clipboard.writeText(text);
        return true;
      }
    } catch (x) {
      /* weiter mit dem alten Weg */
    }
    const feld = document.createElement("textarea");
    feld.value = text;
    feld.setAttribute("readonly", "");
    feld.style.cssText = "position:fixed;top:0;left:0;width:1px;height:1px;opacity:0;";
    document.body.appendChild(feld);
    feld.select();
    try {
      feld.setSelectionRange(0, text.length);
    } catch (x) {
      /* nicht überall nötig */
    }
    let ok = false;
    try {
      ok = document.execCommand("copy");
    } catch (x) {
      ok = false;
    }
    feld.remove();
    return ok;
  }

  // Android-App von Home Assistant (WebView mit der Schnittstelle „externalApp“)
  static androidApp() {
    const ua = (typeof navigator !== "undefined" && navigator.userAgent) || "";
    return !!window.externalApp || (/Android/i.test(ua) && /Home ?Assistant\//i.test(ua));
  }

  // Die WebView der Android-App kennt navigator.share nicht – dort öffnet ein intent:-Link die Auswahl „Teilen mit …“
  static async teilen(karte, el, e) {
    const titel = e.betreff || e.titel || "";
    const text = PebsWeitergeben.teilText(e);
    if (PebsWeitergeben.androidApp()) {
      const k = encodeURIComponent;
      window.location.href = `intent:#Intent;action=android.intent.action.SEND;type=text/plain;S.android.intent.extra.SUBJECT=${k(titel)};S.android.intent.extra.TEXT=${k(text)};end`;
      return;
    }
    if (navigator.share) {
      try {
        await navigator.share({ title: titel, text });
        return;
      } catch (err) {
        if (err && err.name === "AbortError") return; // Auswahl geschlossen
      }
    }
    const ok = await PebsWeitergeben.kopieren(text);
    PebsWeitergeben.meldung(karte, el, ok ? "Kopiert – in der App einfügen" : "Teilen geht hier nicht", ok);
  }

  static aufgabenDa(karte) {
    const h = karte && karte._hass;
    return !!((h && h.services && h.services.familienaufgaben)
      || (typeof customElements !== "undefined" && customElements.get(PebsWeitergeben.FA_KARTE)));
  }

  // Sprunglink zur Aufgabe auf der Seite mit der Karte von peBs Familienaufgaben (Option „Link“ der Integration)
  static faLink(hass, id) {
    const st = (hass && hass.states) || {};
    let s = st["sensor.familienaufgaben"];
    if (!s) {
      const n = Object.keys(st).find((x) => x.startsWith("sensor.familienaufgaben") && "in_planung" in ((st[x] && st[x].attributes) || {}));
      s = n ? st[n] : null;
    }
    const basis = (s && s.attributes && s.attributes.link) || "/familienaufgaben";
    return `${basis}${basis.includes("?") ? "&" : "?"}aufgabe=${encodeURIComponent(id)}`;
  }

  // Formular von peBs Familienaufgaben vorausgefüllt über dieser Seite (ab Familienaufgaben 1.10.0); ältere Fassungen
  // legen nach Rückfrage direkt an. Abbrechen, Schließen oder die Zurück-Taste legen nichts an.
  static async alsAufgabe(karte, el, e, k) {
    const hass = karte._hass;
    const vorlage = {
      titel: PebsWeitergeben.kuerzen(String(e.aufgabe || e.titel || e.text || "").replace(/\s+/g, " "), 120),
      notiz: PebsWeitergeben.kuerzen(e.notiz || PebsWeitergeben.teilText(e), 5000),
      tags: Array.isArray(e.tags) ? e.tags : e.tags ? [e.tags] : [],
      quelle: e.quelle || "",
      verweis: k,
    };
    const tag = (x) => (/^\d{4}-\d{2}-\d{2}$/.test(String(x || "")) ? String(x) : "");
    if (tag(e.frist)) vorlage.frist = tag(e.frist);
    if (tag(e.geplant)) vorlage.geplant = tag(e.geplant);
    const K = typeof customElements !== "undefined" ? customElements.get(PebsWeitergeben.FA_KARTE) : null;
    let r = null;
    el.disabled = true;
    try {
      if (K && typeof K.neueAufgabe === "function") {
        r = await K.neueAufgabe(hass, vorlage); // null = abgebrochen
      } else if (hass && hass.services && hass.services.familienaufgaben && hass.services.familienaufgaben.speichern) {
        // eslint-disable-next-line no-alert
        if (!confirm(`Aufgabe „${vorlage.titel}“ in peBs Familienaufgaben anlegen?`)) return;
        const aufgabe = { titel: vorlage.titel, notiz: vorlage.notiz, tags: vorlage.tags, verweis: k };
        if (vorlage.frist && vorlage.frist >= PebsWeitergeben.heute()) aufgabe.frist = vorlage.frist;
        if (vorlage.geplant && vorlage.geplant >= PebsWeitergeben.heute()) aufgabe.geplant = vorlage.geplant;
        const w = await hass.callWS({ type: "call_service", domain: "familienaufgaben", service: "speichern", service_data: { aufgabe }, return_response: true });
        const a = (w && w.response) || {};
        if (!a.ok || !a.aufgabe) throw new Error(a.fehler || "Speichern ging nicht.");
        r = { id: a.aufgabe.id, titel: a.aufgabe.titel };
        PebsWeitergeben.meldung(karte, el, "Aufgabe angelegt", true);
      } else {
        PebsWeitergeben.meldung(karte, el, "peBs Familienaufgaben fehlt", false);
      }
    } catch (err) {
      PebsWeitergeben.meldung(karte, el, `Ging nicht: ${(err && err.message) || err}`, false);
    } finally {
      el.disabled = false;
    }
    if (r && r.id) {
      const mitVerweis = !!(hass && hass.services && hass.services.familienaufgaben && hass.services.familienaufgaben.verweise);
      PebsWeitergeben.merken(k, { id: r.id, titel: r.titel || vorlage.titel, link: r.link || PebsWeitergeben.faLink(hass, r.id), verweis: mitVerweis });
      PebsWeitergeben.aktualisieren(karte, k);
      PebsWeitergeben.verweiseLaden(karte, true);
    }
  }

  static heute() {
    const d = new Date();
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, "0")}-${String(d.getDate()).padStart(2, "0")}`;
  }

  // Angelegte Aufgaben aus peBs Familienaufgaben (ab 1.13.0): Verweis → { id, titel, status, link } – für alle Karten
  // der Seite zusammen, höchstens einmal je Minute (sofort = nach dem Anlegen); ohne den Dienst bleibt es beim Gerät
  static async verweiseLaden(karte, sofort = false) {
    const hass = karte && karte._hass;
    if (!hass || !hass.services || !hass.services.familienaufgaben || !hass.services.familienaufgaben.verweise) return;
    if (typeof hass.callWS !== "function") return;
    const s = PebsWeitergeben.server || (PebsWeitergeben.server = { zeit: 0, laeuft: null, liste: null });
    if (s.laeuft) {
      if (!sofort) return;
      await s.laeuft;
    }
    if (!sofort && Date.now() - s.zeit < 60000) return;
    const start = Date.now();
    s.zeit = start;
    s.laeuft = (async () => {
      try {
        const w = await hass.callWS({ type: "call_service", domain: "familienaufgaben", service: "verweise", service_data: {}, return_response: true });
        const v = w && w.response && w.response.verweise;
        if (v && typeof v === "object") {
          s.liste = v;
          s.stand = start;
        }
      } catch (x) {
        /* ohne Liste: nur, was dieses Gerät sich gemerkt hat */
      }
    })();
    await s.laeuft;
    s.laeuft = null;
    for (const kk of [...(PebsWeitergeben.karten || [])]) {
      if (!kk.isConnected) PebsWeitergeben.karten.delete(kk);
      else if (kk.shadowRoot && typeof kk.shadowRoot.querySelectorAll === "function") {
        kk.shadowRoot.querySelectorAll("[data-pebs-wg-unten]").forEach((u) => PebsWeitergeben.angelegtZeigen(kk, u.dataset.pebsWgUnten));
      }
    }
  }

  // Aufgabe zu einem Eintrag: aus peBs Familienaufgaben (jedes Gerät), sonst was sich dieses Gerät gemerkt hat
  static angelegt(k) {
    const liste = PebsWeitergeben.server && PebsWeitergeben.server.liste;
    const a = liste && liste[k];
    if (a && a.id) return { id: a.id, titel: a.titel, link: a.link, erledigt: a.status === "erledigt" };
    const g = PebsWeitergeben.gemerkt()[k] || null;
    // mit Verweis angelegt, laut der Liste (geholt nach dem Anlegen) aber nicht mehr da: inzwischen gelöscht
    if (g && (g.verweis || g.server) && liste && (PebsWeitergeben.server.stand || 0) > (g.zeit || 0)) return null;
    return g;
  }

  static angelegtHtml(k) {
    const a = PebsWeitergeben.angelegt(k);
    if (!a || !a.link) return "";
    const esc = PebsWeitergeben.esc;
    return `<span class="pebs-wg-angelegt"><ha-icon icon="mdi:clipboard-check-outline"></ha-icon><span>Als Aufgabe angelegt: <a href="${esc(a.link)}" data-pebs-wg="oeffnen" title="In peBs Familienaufgaben öffnen">${esc(a.titel || "öffnen")}</a>${a.erledigt ? " · erledigt" : ""}</span></span>`;
  }

  // Nur den Hinweis „Als Aufgabe angelegt“ unter einer Leiste erneuern (das Frage-Feld bleibt, wie es ist)
  static angelegtZeigen(karte, k) {
    const w = karte.shadowRoot;
    if (!w || typeof w.querySelectorAll !== "function") return;
    const neu = PebsWeitergeben.angelegtHtml(k);
    w.querySelectorAll(`[data-pebs-wg-unten="${k}"]`).forEach((u) => {
      const alt = u.querySelector(".pebs-wg-angelegt");
      if ((alt ? alt.outerHTML : "") === neu) return;
      if (alt) alt.remove();
      if (neu) u.insertAdjacentHTML("afterbegin", neu);
    });
  }

  // Angelegte Aufgaben je Eintrag auf diesem Gerät (Browser bzw. App) – peBs Familienaufgaben gleicht den Speicher ab,
  // daher nach 20 Sekunden neu lesen
  static gemerkt() {
    if (!PebsWeitergeben.liste || Date.now() - (PebsWeitergeben.listeZeit || 0) > 20000) {
      PebsWeitergeben.listeZeit = Date.now();
      let d = {};
      try {
        d = JSON.parse(window.localStorage.getItem(PebsWeitergeben.SPEICHER) || "{}") || {};
      } catch (x) {
        d = {};
      }
      PebsWeitergeben.liste = d && typeof d === "object" ? d : {};
    }
    return PebsWeitergeben.liste;
  }

  static merken(k, a) {
    PebsWeitergeben.liste = null; // andere Karten haben vielleicht inzwischen etwas gemerkt
    const d = PebsWeitergeben.gemerkt();
    d[k] = { ...a, zeit: Date.now() };
    const alle = Object.entries(d);
    if (alle.length > 300) alle.sort((x, y) => (x[1].zeit || 0) - (y[1].zeit || 0)).slice(0, alle.length - 300).forEach(([n]) => delete d[n]);
    try {
      window.localStorage.setItem(PebsWeitergeben.SPEICHER, JSON.stringify(d));
    } catch (x) {
      /* ohne Speicher nur bis zum Neuladen */
    }
  }

  // Unter den Knöpfen: angelegte Aufgabe, Hinweis nach dem Senden, Frage-Feld, Fragen mit Antworten
  static untenHtml(karte, k, e) {
    const esc = PebsWeitergeben.esc;
    let html = PebsWeitergeben.angelegtHtml(k);
    if (!e || e.fragen === false) return html;
    const h = PebsWeitergeben.hinweise.get(k);
    if (h && Date.now() - h.zeit < 120000) html += `<div class="pebs-wg-klein">${esc(h.text)}</div>`;
    const f = karte.__pebsWgFrage;
    if (f && f.k === k && !f.auf) html += PebsWeitergeben.formularHtml(f, k, e); // „Antworten“: unter der Antwort
    return html + PebsWeitergeben.fragenHtml(karte, k, e);
  }

  // Nach einer Änderung nur die Teile unter den Knöpfen neu zeichnen (die Karte selbst bleibt, wie sie ist)
  static aktualisieren(karte, k) {
    const w = karte.shadowRoot;
    if (!w || typeof w.querySelectorAll !== "function") return;
    const e = karte.__pebsWg && karte.__pebsWg.get(k);
    w.querySelectorAll(`[data-pebs-wg-unten="${k}"]`).forEach((u) => {
      u.innerHTML = PebsWeitergeben.untenHtml(karte, k, e);
    });
  }

  // ---- Claude fragen (über den peBs Assistenten)

  static fragenDa(karte, e) {
    if (!e || e.fragen === false || !e.quelle) return false;
    const h = karte && karte._hass;
    if (!(h && h.services && h.services.pebs_assistent && h.services.pebs_assistent.frage)) return false;
    const c = PebsWeitergeben.fragenCache.get(e.quelle);
    return !(c && c.darf === false);
  }

  static fragenLaden(karte, herkunft, jetzt = false) {
    const hass = karte && karte._hass;
    if (!hass || typeof hass.callWS !== "function") return Promise.resolve();
    let c = PebsWeitergeben.fragenCache.get(herkunft);
    if (!c) {
      c = { zeit: 0, liste: [], darf: true, laedt: null, karten: new Set() };
      PebsWeitergeben.fragenCache.set(herkunft, c);
    }
    c.karten.add(karte);
    if (c.laedt) return c.laedt;
    if (!jetzt && Date.now() - c.zeit < 120000) return Promise.resolve();
    c.laedt = hass.callWS({ type: "pebs_assistent/fragen", herkunft }).then((r) => {
      c.liste = (r && r.fragen) || [];
      c.sofort = !!(r && r.sofort);
      c.naechster = (r && r.naechster_lauf) || "";
      c.darf = true;
    }).catch((err) => {
      if (err && (err.code === "unauthorized" || /unauthori/i.test(String(err.message || err.code || "")))) c.darf = false;
    }).finally(() => {
      c.zeit = Date.now();
      c.laedt = null;
      [...c.karten].forEach((kt) => {
        if (kt.isConnected === false) {
          c.karten.delete(kt);
          return;
        }
        (kt.__pebsWg ? [...kt.__pebsWg.entries()] : []).forEach(([k, e]) => {
          if (e.quelle === herkunft) PebsWeitergeben.aktualisieren(kt, k);
        });
      });
      // Offene Fragen: in einer Minute wieder nachsehen
      clearTimeout(c.uhr);
      if (c.karten.size && c.liste.some((f) => (f.auftraege || []).some((x) => PebsWeitergeben.OFFEN.includes(x.status)))) {
        c.uhr = setTimeout(() => {
          const kt = [...c.karten].find((x) => x.isConnected !== false);
          if (kt) PebsWeitergeben.fragenLaden(kt, herkunft, true);
        }, 60000);
      }
    });
    return c.laedt;
  }

  // auf = Kennung der Antwort von Claude, auf die man antwortet („Antworten“) – das Feld steht dann unter ihr
  static fragenFormular(karte, k, auf = "") {
    const alt = karte.__pebsWgFrage;
    karte.__pebsWgFrage = alt && alt.k === k && (alt.auf || "") === auf ? null : { k, text: "", wann: "sofort", auf };
    if (alt && alt.k !== k) PebsWeitergeben.aktualisieren(karte, alt.k);
    PebsWeitergeben.aktualisieren(karte, k);
    if (karte.__pebsWgFrage) {
      const feld = karte.shadowRoot && karte.shadowRoot.querySelector(`[data-pebs-wg-unten="${k}"] textarea`);
      if (feld) feld.focus();
    }
  }

  static formularHtml(f, k, e) {
    const esc = PebsWeitergeben.esc;
    const c = PebsWeitergeben.fragenCache.get(e.quelle) || {};
    const optionen = [["sofort", c.sofort === false ? "Sofort (ohne Token: beim nächsten Lauf)" : "Sofort"], ["stunden:1", "In 1 Stunde"],
      ["stunden:3", "In 3 Stunden"], ["morgen", "Morgen früh"], ["lauf", "Mit dem nächsten Lauf"]];
    const platz = f.auf ? "Deine Antwort – z. B. „Passt so, ist für mich in Ordnung“"
      : "Frage an Claude zu diesem Eintrag – z. B. „Was ist das?“ oder „Was soll ich tun?“";
    const abhaken = e.erledigen ? " Schreibst du, dass die Sache für dich erledigt oder in Ordnung ist, hakt Claude den Eintrag selbst ab – mit „Rückgängig“ darunter." : "";
    return `<div class="pebs-wg-form${f.auf ? " pebs-wg-antwort" : ""}"><textarea data-pebs-wg-feld="text" rows="2" placeholder="${esc(platz)}">${esc(f.text || "")}</textarea>`
      + `<div class="pebs-wg-zeile"><select data-pebs-wg-feld="wann">${optionen.map(([w, t]) => `<option value="${w}"${w === f.wann ? " selected" : ""}>${esc(t)}</option>`).join("")}</select>`
      + `<button type="button" class="pebs-wg-knopf" data-pebs-wg="senden" data-pebs-wg-k="${k}"><ha-icon icon="mdi:send"></ha-icon><span>Senden</span></button>`
      + `<button type="button" class="pebs-wg-knopf pebs-wg-leise" data-pebs-wg="fragen-zu" data-pebs-wg-k="${k}"><span>Abbrechen</span></button></div>`
      + `<div class="pebs-wg-klein">${f.auf ? "Claude sieht dazu seine Antwort darüber und den Text dieses Eintrags." : "Claude bekommt dazu den Text dieses Eintrags (wie bei „Kopieren“) und kann in peBs Kontoauszüge und Paperless nachsehen – nur lesend."}${abhaken} Beantwortet wird über die Claude-Aufgabe des peBs Assistenten.</div></div>`;
  }

  static async fragenSenden(karte, el, e, k) {
    const f = karte.__pebsWgFrage || {};
    const feld = karte.shadowRoot && karte.shadowRoot.querySelector(`[data-pebs-wg-unten="${k}"] textarea`);
    const text = String((feld && feld.value) || f.text || "").trim();
    if (!text) {
      PebsWeitergeben.meldung(karte, el, "Bitte eine Frage eingeben", false);
      return;
    }
    const [wann, stunden] = String(f.wann || "sofort").split(":");
    if (e.dom) e.text = PebsWeitergeben.bereichText(el, e);
    el.disabled = true;
    try {
      const r = await karte._hass.callWS({
        type: "call_service", domain: "pebs_assistent", service: "frage", return_response: true,
        service_data: {
          herkunft: e.quelle, schluessel: k, titel: PebsWeitergeben.kuerzen(e.titel || "", 160),
          kontext: PebsWeitergeben.kuerzen([e.titel, e.text].filter(Boolean).join("\n\n"), 4000), text, wann,
          ...(stunden ? { stunden: Number(stunden) } : {}), pfad: `${window.location.pathname}${window.location.search}`.slice(0, 300),
          ...(f.auf ? { antwort_auf: f.auf } : {}), ...(e.erledigen ? { erledigen: e.erledigen } : {}),
          ...(PebsWeitergeben.reiterVon(karte) ? { reiter: PebsWeitergeben.reiterVon(karte) } : {}),
        },
      });
      const a = (r && r.response) || {};
      if (!a.ok) throw new Error(a.fehler || "Senden ging nicht.");
      karte.__pebsWgFrage = null;
      PebsWeitergeben.hinweise.set(k, { text: a.hinweis || "Gesendet.", zeit: Date.now() });
      PebsWeitergeben.aktualisieren(karte, k);
      await PebsWeitergeben.fragenLaden(karte, e.quelle, true);
    } catch (err) {
      PebsWeitergeben.meldung(karte, el, `Ging nicht: ${(err && err.message) || err}`, false);
    } finally {
      el.disabled = false;
    }
  }

  // ---- Fragen an Claude zählen (orange Zahl am Eintrag, am Bereich und am Reiter)

  static reiterVon(karte) {
    try {
      const r = karte && typeof karte.pebsReiter === "function" ? karte.pebsReiter() : "";
      const t = String(r || "").trim();
      return /^[^\s<>"'`\\/?#&]{1,40}$/.test(t) ? t : "";
    } catch (x) {
      return "";
    }
  }

  static claudeWerte(karte) {
    const h = karte && karte._hass;
    const st = h && h.states && h.states[PebsWeitergeben.CLAUDE_SENSOR];
    return (st && st.attributes) || {};
  }

  static claudeOffen(karte, ...eintraege) {
    const s = PebsWeitergeben.claudeWerte(karte).claude_schluessel;
    if (!s || typeof s !== "object") return 0;
    return eintraege.flat(4).filter(Boolean).reduce((n, e) => {
      const k = typeof e === "string" ? e : PebsWeitergeben.schluessel(e);
      return n + (Number(s[k]) || 0);
    }, 0);
  }

  static claudeAnzahl(karte, quelle, ...ids) {
    return PebsWeitergeben.claudeOffen(karte, ids.flat(4).filter((id) => id !== undefined && id !== null && id !== "").map((id) => ({ id: String(id), quelle })));
  }

  static claudeJeReiter(karte, quelle, reiter = [], rest = reiter[0]) {
    const r = PebsWeitergeben.claudeWerte(karte).claude_reiter;
    const q = r && typeof r === "object" && r[quelle] && typeof r[quelle] === "object" ? r[quelle] : {};
    const aus = {};
    reiter.forEach((x) => { aus[x] = 0; });
    Object.entries(q).forEach(([x, n]) => {
      const ziel = Object.prototype.hasOwnProperty.call(aus, x) ? x : rest;
      if (ziel !== undefined) aus[ziel] = (aus[ziel] || 0) + (Number(n) || 0);
    });
    return aus;
  }

  static claudeReiter(karte, quelle, reiter) {
    const r = PebsWeitergeben.claudeWerte(karte).claude_reiter;
    const q = r && typeof r === "object" ? r[quelle] : null;
    if (!q || typeof q !== "object") return 0;
    if (reiter === undefined || reiter === null) return Object.values(q).reduce((n, x) => n + (Number(x) || 0), 0);
    return Number(q[String(reiter)]) || 0;
  }

  static claudeZahl(karte, n, opt = {}) {
    const z = Number(n) || 0;
    if (z <= 0) return "";
    if (karte) PebsWeitergeben.binden(karte);
    const titel = opt.titel || `${z === 1 ? "1 Frage" : `${z} Fragen`} an Claude – offen oder die Antwort noch nicht gesehen`;
    return `<span class="pebs-claude-zahl" title="${PebsWeitergeben.esc(titel)}"><ha-icon icon="mdi:chat-question-outline"></ha-icon>${z > 99 ? "99+" : z}</span>`;
  }

  static claudeNeu(karte, hass) {
    const st = hass && hass.states && hass.states[PebsWeitergeben.CLAUDE_SENSOR];
    if (!karte || karte.__pebsClaudeObj === st) return false;
    karte.__pebsClaudeObj = st;
    const a = (st && st.attributes) || {};
    const stand = JSON.stringify([a.claude_schluessel || null, a.claude_reiter || null]);
    const erst = karte.__pebsClaudeStand === undefined;
    if (karte.__pebsClaudeStand === stand) return false;
    karte.__pebsClaudeStand = stand;
    return !erst;
  }

  static zeitText(iso) {
    if (!iso) return "";
    const d = new Date(iso);
    if (Number.isNaN(d.getTime())) return "";
    const heute = new Date();
    const uhr = d.toLocaleTimeString("de-DE", { hour: "2-digit", minute: "2-digit" });
    if (d.toDateString() === heute.toDateString()) return `heute ${uhr}`;
    const morgen = new Date(heute.getTime() + 86400000);
    if (d.toDateString() === morgen.toDateString()) return `morgen ${uhr}`;
    return `${d.toLocaleDateString("de-DE", { day: "2-digit", month: "2-digit" })} ${uhr}`;
  }

  static fragenHtml(karte, k, e) {
    const c = PebsWeitergeben.fragenCache.get(e.quelle);
    const f = c && (c.liste || []).find((x) => x.schluessel === k);
    if (!f || !(f.auftraege || []).length) return "";
    const esc = PebsWeitergeben.esc;
    const zt = PebsWeitergeben.zeitText;
    const lauf = `beim nächsten Lauf${c.naechster ? ` (${zt(c.naechster)})` : ""}`;
    const liste = f.auftraege.slice(-5);
    const offenesFeld = karte.__pebsWgFrage && karte.__pebsWgFrage.k === k ? karte.__pebsWgFrage : null;
    return liste.map((x, i) => {
      const stand = {
        geplant: `geplant für ${zt(x.faellig)}`,
        faellig: x.wann === "lauf" || !c.sofort ? `kommt ${lauf} dran` : "Claude wird gestartet …",
        laeuft: `Claude arbeitet daran${x.gestartet ? ` (seit ${zt(x.gestartet)})` : ""}`,
        beantwortet: `beantwortet ${zt(x.beantwortet)}`,
        abgebrochen: "abgebrochen",
        fehler: x.fehler || "nicht beantwortet",
      }[x.status] || x.status;
      const neu = x.status === "beantwortet" && (!x.gelesen || PebsWeitergeben.neuGezeigt.has(x.id));
      if (x.status === "beantwortet" && !x.gelesen && !PebsWeitergeben.neuGezeigt.has(x.id)) {
        PebsWeitergeben.neuGezeigt.add(x.id);
        karte._hass.callWS({ type: "call_service", domain: "pebs_assistent", service: "auftrag", service_data: { aktion: "gelesen", auftrag: x.id } }).catch(() => {});
      }
      const offen = PebsWeitergeben.OFFEN.includes(x.status);
      let html = `<div class="pebs-wg-auftrag${neu ? " pebs-wg-neu" : ""}"><div class="pebs-wg-q"><ha-icon icon="mdi:account-question-outline"></ha-icon><div><div class="pebs-wg-text">${esc(x.text)}</div><div class="pebs-wg-klein">${esc(stand)}${neu ? " · <b>neu</b>" : ""}</div></div></div>`;
      if (x.antwort) {
        const quellen = (x.quellen || []).map((q) => q.titel || (q.paperless_id ? `Paperless #${q.paperless_id}` : "")).filter(Boolean);
        const wg = PebsWeitergeben.knoepfe(karte, {
          id: `antwort:${x.id}`, titel: `Antwort von Claude: ${e.titel || ""}`, fragen: false, quelle: e.quelle, tags: e.tags,
          aufgabe: `${e.titel || ""}: ${String(x.text || "").split("\n")[0]}`, kopieren: x.antwort,
          text: [`Frage (${zt(x.erstellt)}):\n${x.text}`, `Antwort von Claude (${zt(x.beantwortet)}):\n${x.antwort}`, x.erledigt && x.erledigt.ok && !x.erledigt.zurueck ? `Von Claude abgehakt: ${x.erledigt.text}` : "", quellen.length ? `Quellen:\n${quellen.map((q) => `• ${q}`).join("\n")}` : "", `Zum Eintrag:\n${e.text || ""}`].filter(Boolean).join("\n\n"),
        }, { kompakt: true });
        html += `<div class="pebs-wg-a"><ha-icon icon="mdi:robot-outline"></ha-icon><div><div class="pebs-wg-text">${esc(x.antwort)}</div>${quellen.length ? `<div class="pebs-wg-klein">Quellen: ${esc(quellen.join(" · "))}</div>` : ""}${PebsWeitergeben.erledigtHtml(k, x)}${wg}</div></div>`;
      }
      // „Antworten“ nur unter der letzten Antwort – das Feld öffnet sich direkt darunter
      const antworten = i === liste.length - 1 && x.status === "beantwortet" ? `<button type="button" class="pebs-wg-knopf" data-pebs-wg="antworten" data-pebs-wg-k="${k}" data-pebs-wg-q="${esc(x.id)}" title="Claude auf diese Antwort antworten – direkt hier"><ha-icon icon="mdi:reply-outline"></ha-icon><span>Antworten</span></button>` : "";
      html += `<div class="pebs-wg-zeile">${antworten}<button type="button" class="pebs-wg-knopf pebs-wg-leise" data-pebs-wg="frage-weg" data-pebs-wg-k="${k}" data-pebs-wg-q="${esc(x.id)}" data-pebs-wg-aktion="${offen ? "abbrechen" : "entfernen"}"><span>${offen ? "Abbrechen" : "Entfernen"}</span></button></div>`;
      if (offenesFeld && offenesFeld.auf === x.id) html += PebsWeitergeben.formularHtml(offenesFeld, k, e);
      return `${html}</div>`;
    }).join("");
  }

  static async frageWeg(karte, el) {
    const k = el.dataset.pebsWgK;
    const e = karte.__pebsWg && karte.__pebsWg.get(k);
    el.disabled = true;
    try {
      await karte._hass.callWS({ type: "call_service", domain: "pebs_assistent", service: "auftrag", return_response: true, service_data: { aktion: el.dataset.pebsWgAktion, auftrag: el.dataset.pebsWgQ } });
    } catch (err) {
      PebsWeitergeben.meldung(karte, el, `Ging nicht: ${(err && err.message) || err}`, false);
    }
    if (e) await PebsWeitergeben.fragenLaden(karte, e.quelle, true);
  }

  // Ab Assistent 1.68.0: Claude hat den Eintrag abgehakt (bzw. es ging nicht, bzw. es ist zurückgenommen)
  static erledigtHtml(k, x) {
    const r = x && x.erledigt;
    if (!r || !r.text) return "";
    const esc = PebsWeitergeben.esc;
    const zt = PebsWeitergeben.zeitText;
    if (r.zurueck) return `<div class="pebs-wg-erl pebs-wg-erl-zurueck"><ha-icon icon="mdi:undo-variant"></ha-icon><span>${esc(r.zurueck_text || "Abhaken zurückgenommen")} · ${esc(zt(r.zurueck))}</span></div>`;
    if (!r.ok) return `<div class="pebs-wg-erl pebs-wg-erl-fehler"><ha-icon icon="mdi:alert-circle-outline"></ha-icon><span>Nicht abgehakt: ${esc(r.text)}</span></div>`;
    return `<div class="pebs-wg-erl"><ha-icon icon="mdi:check-circle-outline"></ha-icon><span>${esc(String(r.text).replace(/\.\s*$/, ""))} – von Claude${r.zeit ? `, ${esc(zt(r.zeit))}` : ""}</span>`
      + `<button type="button" class="pebs-wg-knopf pebs-wg-leise" data-pebs-wg="erledigt-zurueck" data-pebs-wg-k="${k}" data-pebs-wg-q="${esc(x.id)}" title="Den Eintrag wieder öffnen"><ha-icon icon="mdi:undo-variant"></ha-icon><span>Rückgängig</span></button></div>`;
  }

  static async erledigtZurueck(karte, el) {
    const k = el.dataset.pebsWgK;
    const e = karte.__pebsWg && karte.__pebsWg.get(k);
    el.disabled = true;
    try {
      const r = await karte._hass.callWS({ type: "call_service", domain: "pebs_assistent", service: "auftrag", return_response: true, service_data: { aktion: "erledigt_zurueck", auftrag: el.dataset.pebsWgQ } });
      const a = (r && r.response) || {};
      if (!a.ok) throw new Error(a.fehler || "Zurücknehmen ging nicht.");
      PebsWeitergeben.hinweise.set(k, { text: a.text || "Zurückgenommen.", zeit: Date.now() });
    } catch (err) {
      PebsWeitergeben.meldung(karte, el, `Ging nicht: ${(err && err.message) || err}`, false);
    } finally {
      el.disabled = false;
    }
    if (e) await PebsWeitergeben.fragenLaden(karte, e.quelle, true);
  }

  // Kurze Rückmeldung am Knopf (ist er inzwischen neu gezeichnet, am neuen)
  static meldung(karte, el, text, ok = true) {
    const w = karte.shadowRoot;
    if (el && !el.isConnected && w && typeof w.querySelector === "function") {
      el = w.querySelector(`[data-pebs-wg="${el.dataset.pebsWg}"][data-pebs-wg-k="${el.dataset.pebsWgK}"]`) || el;
    }
    if (!el || !el.isConnected) return;
    if (el.__pebsWgVorher === undefined) el.__pebsWgVorher = el.innerHTML;
    el.innerHTML = `<ha-icon icon="${ok ? "mdi:check" : "mdi:alert-circle-outline"}"></ha-icon><span>${PebsWeitergeben.esc(text)}</span>`;
    el.classList.toggle("pebs-wg-ok", !!ok);
    el.classList.toggle("pebs-wg-fehler", !ok);
    clearTimeout(el.__pebsWgUhr);
    el.__pebsWgUhr = setTimeout(() => {
      el.innerHTML = el.__pebsWgVorher;
      el.__pebsWgVorher = undefined;
      el.classList.remove("pebs-wg-ok", "pebs-wg-fehler");
    }, 2500);
  }

  static navigieren(pfad) {
    if (!pfad) return;
    if (/^https?:/i.test(pfad)) {
      window.open(pfad, "_blank", "noopener");
      return;
    }
    window.history.pushState(null, "", pfad);
    window.dispatchEvent(new CustomEvent("location-changed", { detail: { replace: false } }));
  }

  static esc(s) {
    return String(s === null || s === undefined ? "" : s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }
}
PebsWeitergeben.FA_KARTE = "familienaufgaben-karte";
PebsWeitergeben.SPEICHER = "pebs-weitergeben-aufgaben";
PebsWeitergeben.OFFEN = ["geplant", "faellig", "laeuft"];
PebsWeitergeben.liste = null;
PebsWeitergeben.fragenCache = new Map(); // Herkunft → { zeit, liste, darf, sofort, naechster, laedt, karten, uhr }
PebsWeitergeben.hinweise = new Map(); // Schlüssel → Hinweis nach dem Senden
PebsWeitergeben.neuGezeigt = new Set(); // Antworten, die beim Zeigen neu waren (bleiben bis zum Neuladen markiert)
PebsWeitergeben.CLAUDE_SENSOR = "sensor.pebs_assistent_in_arbeit"; // Zahlen der Fragen an Claude (Assistent ab 1.97.0)
PebsWeitergeben.STIL = `.pebs-claude-zahl { display:inline-flex; align-items:center; justify-content:center; gap:2px; box-sizing:border-box;
    min-width:20px; height:20px; padding:0 6px 0 4px; margin-inline-start:6px; border-radius:10px; font-size:12px; font-weight:600; line-height:1;
    letter-spacing:0; vertical-align:middle; flex:none; white-space:nowrap; background:var(--accent-color, #ff9800); color:var(--text-accent-color, #fff); }
  .pebs-claude-zahl ha-icon { --mdc-icon-size:13px; width:13px; height:13px; display:inline-flex; flex:none; margin:0; color:inherit; }
  .pebs-wg { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin:8px 0 2px; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf { all:unset; box-sizing:border-box; display:inline-flex; align-items:center; gap:5px; min-height:30px;
    padding:4px 12px; margin:0; border-radius:16px; border:1px solid var(--divider-color, #ddd); font:inherit; font-size:.85rem; line-height:1.2;
    white-space:nowrap; color:var(--primary-color, #03a9f4); background:transparent; cursor:pointer; -webkit-user-select:none; user-select:none; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf ha-icon { --mdc-icon-size:18px; width:18px; height:18px; display:inline-flex; flex:none; margin:0; color:inherit; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf:hover { background:rgba(var(--rgb-primary-color, 3, 169, 244), .08); }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf:focus-visible { outline:2px solid var(--primary-color, #03a9f4); outline-offset:1px; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf[disabled] { opacity:.55; cursor:progress; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf.pebs-wg-ok { color:var(--success-color, #43a047); border-color:currentColor; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf.pebs-wg-fehler { color:var(--error-color, #db4437); border-color:currentColor; white-space:normal; }
  .pebs-wg .pebs-wg-knopf.pebs-wg-knopf.pebs-wg-leise { color:var(--secondary-text-color, #727272); }
  .pebs-wg.pebs-wg-kompakt { margin:6px 0 0; gap:4px; }
  .pebs-wg.pebs-wg-kompakt .pebs-wg-knopf.pebs-wg-knopf { min-height:26px; padding:2px 9px; font-size:.78rem; }
  .pebs-wg.pebs-wg-kompakt .pebs-wg-knopf.pebs-wg-knopf ha-icon { --mdc-icon-size:16px; width:16px; height:16px; }
  .pebs-wg .pebs-wg-unten { flex-basis:100%; min-width:0; display:flex; flex-direction:column; gap:6px; }
  .pebs-wg .pebs-wg-unten:empty { display:none; }
  .pebs-wg .pebs-wg-angelegt { display:flex; align-items:center; gap:6px; font-size:.82rem; color:var(--secondary-text-color, #727272); }
  .pebs-wg .pebs-wg-angelegt ha-icon { --mdc-icon-size:16px; width:16px; height:16px; display:inline-flex; flex:none; margin:0; color:var(--success-color, #43a047); }
  .pebs-wg .pebs-wg-angelegt a { color:var(--primary-color, #03a9f4); cursor:pointer; text-decoration:none; }
  .pebs-wg .pebs-wg-klein { font-size:.78rem; line-height:1.35; color:var(--secondary-text-color, #727272); }
  .pebs-wg .pebs-wg-form { display:flex; flex-direction:column; gap:6px; padding:8px; border:1px solid var(--divider-color, #ddd); border-radius:10px; }
  .pebs-wg .pebs-wg-form textarea { box-sizing:border-box; width:100%; min-height:54px; resize:vertical; margin:0; font:inherit; font-size:.9rem;
    padding:6px 8px; border-radius:8px; border:1px solid var(--divider-color, #ddd); background:var(--card-background-color, #fff); color:var(--primary-text-color, #212121); }
  .pebs-wg .pebs-wg-form select { box-sizing:border-box; max-width:100%; margin:0; font:inherit; font-size:.85rem; padding:4px 6px; border-radius:8px;
    border:1px solid var(--divider-color, #ddd); background:var(--card-background-color, #fff); color:var(--primary-text-color, #212121); }
  .pebs-wg .pebs-wg-zeile { display:flex; flex-wrap:wrap; align-items:center; gap:6px; }
  .pebs-wg .pebs-wg-auftrag { border:1px solid var(--divider-color, #ddd); border-radius:10px; padding:6px 10px; font-size:.88rem; line-height:1.4; }
  .pebs-wg .pebs-wg-auftrag.pebs-wg-neu { border-color:var(--success-color, #43a047); }
  .pebs-wg .pebs-wg-q, .pebs-wg .pebs-wg-a { display:flex; align-items:flex-start; gap:8px; }
  .pebs-wg .pebs-wg-q > div, .pebs-wg .pebs-wg-a > div { min-width:0; flex:1; }
  .pebs-wg .pebs-wg-a { margin-top:6px; padding-top:6px; border-top:1px dashed var(--divider-color, #ddd); }
  .pebs-wg .pebs-wg-q > ha-icon, .pebs-wg .pebs-wg-a > ha-icon { --mdc-icon-size:18px; width:18px; height:18px; display:inline-flex; flex:none; margin:1px 0 0; color:var(--secondary-text-color, #727272); }
  .pebs-wg .pebs-wg-a > ha-icon { color:var(--primary-color, #03a9f4); }
  .pebs-wg .pebs-wg-text { white-space:pre-line; overflow-wrap:anywhere; }
  .pebs-wg .pebs-wg-auftrag .pebs-wg-zeile { margin-top:4px; }
  .pebs-wg .pebs-wg-auftrag .pebs-wg-form.pebs-wg-antwort { margin-top:6px; }
  .pebs-wg .pebs-wg-erl { display:flex; flex-wrap:wrap; align-items:center; gap:6px; margin-top:6px; padding:4px 8px; border-radius:8px;
    font-size:.85rem; line-height:1.35; background:rgba(67, 160, 71, .1); }
  .pebs-wg .pebs-wg-erl > span { flex:1; min-width:160px; overflow-wrap:anywhere; }
  .pebs-wg .pebs-wg-erl > ha-icon { --mdc-icon-size:18px; width:18px; height:18px; display:inline-flex; flex:none; margin:0; color:var(--success-color, #43a047); }
  .pebs-wg .pebs-wg-erl.pebs-wg-erl-fehler { background:rgba(219, 68, 55, .08); }
  .pebs-wg .pebs-wg-erl.pebs-wg-erl-fehler > ha-icon { color:var(--error-color, #db4437); }
  .pebs-wg .pebs-wg-erl.pebs-wg-erl-zurueck { background:transparent; padding-left:0; color:var(--secondary-text-color, #727272); }
  .pebs-wg .pebs-wg-erl.pebs-wg-erl-zurueck > ha-icon { color:inherit; }
  @media print { .pebs-wg { display:none !important; } }`;
// ------------------------------------------------------------------ Ende „Weitergeben“

// ------------------------------------------------------------------ Auf- und Zuklappen (gleich in allen peBs-Karten)
// Jeder aufklappbare Bereich (<details>) zeigt rechts in seiner Überschrift einen Doppelpfeil als Markierung: nach unten =
// lässt sich aufklappen, nach oben = ist offen. Die ganze Zeile der Überschrift reagiert auf Tipp und Klick, ein Tipp auf
// eine offene Überschrift klappt den Bereich wieder zu. Ist ein Bereich offen, steht an seinem Ende die Zeile „Zuklappen“
// mit Doppelpfeil nach oben – auch sie reagiert auf ganzer Breite. Danach rollt die Überschrift wieder ins Bild, falls sie
// nach oben hinausgeschoben war. Am Aufbau der Karte ändert sich nichts: Pfeil und Zeile unten sind reine Gestaltung
// (::after), der Tipp auf die Zeile unten wird an der Wurzel abgefangen; die Karte erfährt das Zuklappen wie gewohnt über
// „toggle“. Ausnehmen: <details data-pebs-klapp="aus"> (z. B. Menüs, die nur wie ein Aufklapp-Bereich gebaut sind).
// Bereiche mit eigenem Verfahren (die Karte merkt sich selbst, was offen ist, und zeichnet neu; ab 02.01.2027): In die Zeile
// oben kommt ${PebsKlappen.kopf(offen)} – Doppelpfeil rechts, mit kopf(offen, true) steht davor „aufklappen“ bzw.
// „zuklappen“, mit kopf(offen, false, true) sitzt der Pfeil oben (der aufgeklappte Inhalt steckt in derselben Zeile). Ans
// Ende des offenen Bereichs kommt ${PebsKlappen.fuss(`data-aktion="…"`)} mit genau den data-Angaben der Zeile oben: eine
// Zeile über die ganze Breite, die dasselbe auslöst; danach rollt die Zeile oben wieder ins Bild. Ein kleiner Knopf oder Link,
// der darunter etwas aufklappt, bekommt ${PebsKlappen.kopfKlein(offen)}: kleiner Doppelpfeil hinter dem Text.
// Einbinden: PebsKlappen.anbinden(shadowRoot) – auch für Fenster mit eigener Wurzel; mehrfaches Anbinden schadet nicht.
class PebsKlappen {
  static anbinden(wurzel) {
    if (!wurzel) return null;
    let k = PebsKlappen.gebunden.get(wurzel);
    if (!k) {
      k = new PebsKlappen(wurzel);
      PebsKlappen.gebunden.set(wurzel, k);
    }
    return k;
  }

  constructor(wurzel) {
    this.wurzel = wurzel;
    try {
      const blatt = new CSSStyleSheet();
      blatt.replaceSync(PebsKlappen.stil());
      wurzel.adoptedStyleSheets = [...(wurzel.adoptedStyleSheets || []), blatt];
    } catch (e) {
      return; // ältere Browser oder Tests ohne echtes DOM: ohne Pfeil und ohne Zeile unten
    }
    if (typeof wurzel.addEventListener !== "function") return;
    wurzel.addEventListener("click", (e) => this.klick(e));
    wurzel.addEventListener("click", (e) => this.fussKlick(e), true);
    wurzel.addEventListener("keydown", (e) => {
      if (e.defaultPrevented || (e.key !== "Enter" && e.key !== " ") || !e.target?.classList?.contains("pebs-klapp-fuss")) return;
      e.preventDefault();
      e.target.click();
    });
  }

  // Angaben für die Zeile oben eines Bereichs mit eigenem Verfahren
  static kopf(auf, wort = false, innen = false) {
    return ` data-pebs-kopf="${auf ? "auf" : "zu"}"${wort ? " data-pebs-wort" : ""}${innen ? " data-pebs-innen" : ""}`;
  }

  // kleiner Doppelpfeil hinter einem Knopf oder Link, der darunter etwas aufklappt
  static kopfKlein(auf) {
    return ` data-pebs-auf="${auf ? "auf" : "zu"}"`;
  }

  // Zeile „Zuklappen“ unten; angaben = dieselben data-Angaben wie in der Zeile oben
  static fuss(angaben, text = "Zuklappen") {
    return `<div class="pebs-klapp-fuss" role="button" tabindex="0" ${angaben}>${text}</div>`;
  }

  // Tipp auf „Zuklappen“ unten: Die Karte klappt selbst zu (gleiche data-Angaben) – hier rollt nur die Zeile oben ins Bild
  fussKlick(e) {
    const f = e.target?.closest?.(".pebs-klapp-fuss");
    if (!f || typeof requestAnimationFrame !== "function") return;
    const daten = [...f.attributes].filter((a) => a.name.startsWith("data-") && !/^data-pebs-(kopf|auf|wort|innen|weiter)$/.test(a.name));
    if (!daten.length) return;
    const passt = (el) => daten.every((a) => el.getAttribute(a.name) === a.value);
    const wahl = daten.map((a) => `[${a.name}]`).join("");
    const zeigen = (rest) => {
      const kopf = [...this.wurzel.querySelectorAll(`[data-pebs-kopf]${wahl}, [data-pebs-auf]${wahl}`)].find(passt);
      if (kopf && (kopf.getAttribute("data-pebs-kopf") || kopf.getAttribute("data-pebs-auf")) === "zu") {
        if (typeof PebsPosition !== "undefined" && PebsPosition.zeigen) return PebsPosition.zeigen(kopf);
        const r = kopf.getBoundingClientRect();
        const hoehe = window.innerHeight || document.documentElement.clientHeight;
        if (r.top < 64 || r.top > hoehe - 40) kopf.scrollIntoView({ block: "center", behavior: "auto" });
      } else if (rest) setTimeout(() => zeigen(rest - 1), 120);
    };
    requestAnimationFrame(() => requestAnimationFrame(() => zeigen(5)));
  }

  // Ein Klick, der den Bereich selbst trifft (nicht seinen Inhalt), und zwar in der Zeile ganz unten
  klick(e) {
    const d = e.target;
    if (!d || d.localName !== "details" || !d.open || d.getAttribute("data-pebs-klapp") === "aus") return;
    if (!PebsKlappen.inZeileUnten(d, e.clientY)) return;
    e.preventDefault();
    d.open = false;
    const kopf = d.querySelector(":scope > summary") || d;
    const zeigen = () => {
      const r = kopf.getBoundingClientRect();
      const hoehe = window.innerHeight || document.documentElement.clientHeight;
      if (r.top < 64 || r.bottom > hoehe) kopf.scrollIntoView({ block: "center", behavior: "auto" });
    };
    if (typeof requestAnimationFrame === "function") requestAnimationFrame(zeigen);
    else zeigen();
  }

  static inZeileUnten(d, y) {
    const r = d.getBoundingClientRect();
    let hoehe = 40, rand = 0;
    try {
      const zeile = getComputedStyle(d, "::after"), eigen = getComputedStyle(d);
      const px = (v) => parseFloat(v) || 0;
      hoehe = (px(zeile.height) || 20) + px(zeile.paddingTop) + px(zeile.paddingBottom) + px(zeile.borderTopWidth);
      rand = px(eigen.paddingBottom) + px(eigen.borderBottomWidth);
    } catch (e) {
      /* dann mit den üblichen Maßen */
    }
    return y >= r.bottom - rand - hoehe - 1 && y <= r.bottom;
  }

  static pfeil(pfad) {
    const svg = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 24 24"><path fill="#8a8a8a" d="${pfad}"/></svg>`;
    return `url("data:image/svg+xml,${encodeURIComponent(svg)}")`;
  }

  static stil() {
    const K = `details:not([data-pebs-klapp="aus"])`;
    const runter = PebsKlappen.pfeil("M16.59,5.59L18,7L12,13L6,7L7.41,5.59L12,10.17L16.59,5.59M16.59,11.59L18,13L12,19L6,13L7.41,11.59L12,16.17L16.59,11.59Z");
    const hoch = PebsKlappen.pfeil("M7.41,18.41L6,17L12,11L18,17L16.59,18.41L12,13.83L7.41,18.41M7.41,12.41L6,11L12,5L18,11L16.59,12.41L12,7.83L7.41,12.41Z");
    return `
      ${K} > summary { cursor: pointer; list-style: none; position: relative; box-sizing: border-box; padding-right: 30px;
        min-height: 28px; -webkit-tap-highlight-color: transparent; }
      ${K} > summary::-webkit-details-marker { display: none; }
      ${K} > summary::marker { content: ""; }
      ${K} > summary::after { content: ""; position: absolute; right: 4px; top: 50%; width: 22px; height: 22px;
        margin: -11px 0 0; padding: 0; border: 0; transform: none; background: ${runter} center / 22px 22px no-repeat; }
      ${K}[open] > summary::after { background-image: ${hoch}; }
      ${K}[open]::after { content: "Zuklappen"; display: block; box-sizing: content-box; height: 20px; line-height: 20px;
        margin: 8px 0 0; padding: 10px 30px 10px 4px; border-top: 1px solid var(--divider-color, rgba(127, 127, 127, 0.3));
        color: var(--secondary-text-color, #727272); font-size: 13px; font-weight: 400; text-align: left; cursor: pointer;
        background: ${hoch} right 4px center / 22px 22px no-repeat; -webkit-tap-highlight-color: transparent; }
      [data-pebs-kopf] { position: relative; box-sizing: border-box; cursor: pointer; padding-right: 34px !important;
        -webkit-tap-highlight-color: transparent; }
      [data-pebs-kopf][data-pebs-innen] { padding-right: 0 !important; }
      [data-pebs-kopf]::after { content: ""; position: absolute; right: 6px; top: 50%; width: 22px; height: 22px; margin: -11px 0 0;
        padding: 0; border: 0; transform: none; background: #8a8a8a; pointer-events: none;
        -webkit-mask: ${runter} center / 22px 22px no-repeat; mask: ${runter} center / 22px 22px no-repeat; }
      [data-pebs-kopf="auf"]::after { -webkit-mask-image: ${hoch}; mask-image: ${hoch}; }
      [data-pebs-kopf][data-pebs-innen]::after { top: 10px; margin: 0; }
      [data-pebs-kopf][data-pebs-wort] { padding-right: 112px !important; }
      [data-pebs-kopf][data-pebs-wort]::before { content: "aufklappen"; position: absolute; right: 31px; top: 50%; height: 20px;
        margin: -10px 0 0; line-height: 20px; font-size: 12px; font-weight: 600; color: var(--primary-color, #03a9f4);
        white-space: nowrap; pointer-events: none; }
      [data-pebs-kopf="auf"][data-pebs-wort]::before { content: "zuklappen"; }
      [data-pebs-kopf][data-pebs-wort]::after { background: var(--primary-color, #03a9f4); }
      [data-pebs-auf]::after { content: ""; display: inline-block; flex: none; width: 16px; height: 16px; margin: 0 -2px 0 4px; padding: 0;
        border: 0; vertical-align: -3px; background: currentColor; -webkit-mask: ${runter} center / 16px 16px no-repeat;
        mask: ${runter} center / 16px 16px no-repeat; }
      [data-pebs-auf="auf"]::after { -webkit-mask-image: ${hoch}; mask-image: ${hoch}; }
      :is(.kpi, .kachel)[data-pebs-auf] { position: relative; }
      :is(.kpi, .kachel)[data-pebs-auf]::after { position: absolute; top: 7px; right: 8px; margin: 0; background: #8a8a8a; }
      .pebs-klapp-fuss { display: block; box-sizing: border-box; width: 100%; margin: 8px 0 2px; padding: 8px 34px 8px 10px;
        min-height: 36px; line-height: 20px; border: 0; border-radius: 8px; font-size: 13px; font-weight: 600; text-align: left;
        color: var(--secondary-text-color, #727272); cursor: pointer; user-select: none; -webkit-user-select: none;
        background: ${hoch} right 6px center / 22px 22px no-repeat rgba(127, 127, 127, 0.14);
        -webkit-tap-highlight-color: transparent; }
      @media (max-width: 480px) {
        [data-pebs-kopf][data-pebs-wort] { padding-right: 34px !important; }
        [data-pebs-kopf][data-pebs-wort]::before { display: none; }
      }
    `;
  }
}
PebsKlappen.gebunden = new WeakMap();
// ------------------------------------------------------------------ Ende „Auf- und Zuklappen“

// ------------------------------------------------------------------ Fragezeichen und Zahnrad (gleich in allen peBs-Karten)
// Über der Karte steht rechts außen eine schmale Zeile mit zwei Zeichen: Fragezeichen = Erklärungen (grün umrandet),
// Zahnrad = Einstellungen (blau umrandet). Nur die Zeichen öffnen (nicht die Zeile, kein Pfeil nach unten); der Bereich
// geht direkt darunter auf und schiebt die Karte nach unten. Oben und unten hat er je eine Zeile in der Rahmenfarbe mit
// Pfeil nach oben, die auf ganzer Breite schließt. Die Erklärungen sind nach Abschnitten gegliedert (Balken über die
// ganze Breite): „Zu den Einstellungen“ (nur solange sie offen sind), „Zum Reiter …“ (nur der gerade offene), „Allgemein“.
// Muster: peBs FRITZ!Box-Infos 1.14.0 (Wünsche des Nutzers vom 30.12.2026); Stand des Bausteins: 30.12.2026.
//
// Einbinden (Karten, die alles neu zeichnen – shadowRoot.innerHTML = …):
//   direkt nach dem Zeichnen, vor dem Anbinden der Klicks:
//     PebsLeiste.zeichnen(this, { hilfe: () => [[titel, html], …], einst: () => html, geaendert: bool, neu: () => this._render() });
//   hilfe  – Abschnitte der Erklärungen; leere fallen weg. Fehlt hilfe, gibt es kein Fragezeichen.
//   einst  – eigene Einstellungen der Karte als HTML (wird in den blauen Bereich gesetzt). Fehlt einst, zeigt die Karte
//            das Zahnrad nur, wenn „peBs Menü-Zahlen“ Schalter für sie hat (es fragt dann pebsEinstellungenPlatz() ab).
//   einstHilfe – Erklärung zu den Einstellungen (HTML), steht bei offenen Einstellungen als erster Abschnitt.
//   geaendert – oranger Punkt am Zahnrad (nicht gespeicherte Änderungen).
//   schonen – true: Erklärungen und Einstellungen nur bei Änderung neu setzen, die Einstellungen nie, während darin
//            getippt wird (für Karten, die nur Teile neu zeichnen und ihre Klicks an der Wurzel abfangen).
//   neu    – zeichnet die Karte neu, wenn ein Bereich auf- oder zugeht. Fehlt neu (Karten, die ihr Gerüst nur einmal bauen),
//            zeichnet nur der Baustein seine Zeile und Bereiche neu.
//   In der Karte außerdem: pebsEinstellungenPlatz() { return PebsLeiste.platz(this); }
// Der Baustein hält seine Zeile und die beiden Bereiche in einem eigenen Knoten und setzt ihn nach jedem Zeichnen wieder
// an den Anfang – so überleben die Schalter von „peBs Menü-Zahlen“ das Neuzeichnen. Offen/zu merkt er sich selbst:
// PebsLeiste.offen(karte, "einst" | "hilfe") und PebsLeiste.oeffnen(karte, name, auf = true, zeichnen = true).
class PebsLeiste {
  static stand(karte) {
    return (karte._pl ||= { hilfe: false, einst: false, mz: 0, knoten: null, opt: {}, gebunden: false });
  }

  static offen(karte, name) { return !!PebsLeiste.stand(karte)[name === "hilfe" ? "hilfe" : "einst"]; }

  static oeffnen(karte, name, auf = true, zeichnen = true) {
    const p = PebsLeiste.stand(karte), n = name === "hilfe" ? "hilfe" : "einst";
    if (p[n] === !!auf) return;
    p[n] = !!auf;
    if (!zeichnen) return;
    if (typeof p.opt.neu === "function") p.opt.neu(); else PebsLeiste.zeichnen(karte, p.opt); // ohne „neu“ zeichnet nur der Baustein neu
  }

  // Für „peBs Menü-Zahlen“ (ab 2.14.0): Platz für seine Schalter, solange die Einstellungen offen sind
  static platz(karte) {
    const p = PebsLeiste.stand(karte), neu = !PebsLeiste.mzDa(p);
    p.mz = Date.now();
    if (neu && p.knoten) PebsLeiste.leiste(karte); // jetzt ist bekannt, dass es Schalter gibt: Zahnrad zeigen
    return p.einst && p.knoten ? p.knoten.querySelector("#pl-mz") : null;
  }

  static mzDa(p) { return Date.now() - p.mz < 20000; }

  static esc(s) { return String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c])); }

  static bauen(karte) {
    const p = PebsLeiste.stand(karte);
    if (p.knoten) return p.knoten;
    const k = p.knoten = document.createElement("div");
    k.id = "pl";
    const zu = (name, icon, text) => `<div id="pl-${name}" class="pl pl-${name}" hidden><button type="button" class="pl-zu" data-pl="${name}-zu" title="${text} schließen"><ha-icon icon="${icon}"></ha-icon><span>${text}</span><i class="pl-version"></i><b>▴</b></button><div id="pl-${name}-inhalt" class="pl-inhalt"></div>${name === "einst" ? `<div id="pl-mz" class="pl-inhalt pl-mz"></div>` : ""}<button type="button" class="pl-zu unten" data-pl="${name}-zu" data-unten="1" title="${text} schließen"><b>▴</b>${text} schließen</button></div>`;
    k.innerHTML = `<style>${PebsLeiste.stil()}</style><div id="pl-leiste"></div>${zu("hilfe", "mdi:help-circle-outline", "Erklärungen")}${zu("einst", "mdi:cog-outline", "Einstellungen")}`;
    return k;
  }

  static binden(karte) {
    const p = PebsLeiste.stand(karte), w = karte.shadowRoot;
    if (p.gebunden || !w || typeof w.addEventListener !== "function") return;
    p.gebunden = true;
    w.addEventListener("click", (ev) => {
      const el = (ev.composedPath?.() || []).find((x) => x?.dataset?.pl);
      if (!el || !p.knoten?.contains(el)) return;
      ev.stopPropagation();
      const a = el.dataset.pl;
      if (a === "hilfe") PebsLeiste.oeffnen(karte, "hilfe", !p.hilfe);
      else if (a === "einst") PebsLeiste.oeffnen(karte, "einst", !p.einst);
      else if (a === "hilfe-zu" || a === "einst-zu") {
        PebsLeiste.oeffnen(karte, a.startsWith("hilfe") ? "hilfe" : "einst", false);
        // unten geschlossen: die Zeile mit den Zeichen wieder ins Bild holen (nur so weit wie nötig)
        if (el.dataset.unten) {
          const z = p.knoten.querySelector("#pl-leiste");
          if (typeof PebsPosition !== "undefined" && PebsPosition.zeigen) PebsPosition.zeigen(z);
        }
      }
    }, true);
  }

  static leiste(karte) {
    const p = PebsLeiste.stand(karte), o = p.opt, ziel = p.knoten.querySelector("#pl-leiste");
    const mitHilfe = typeof o.hilfe === "function", mitEinst = typeof o.einst === "function" || PebsLeiste.mzDa(p);
    if (!mitEinst && p.einst) p.einst = false;
    const html = !mitHilfe && !mitEinst ? "" : `<div class="pl-leiste">${mitHilfe ? `<button type="button" class="pl-knopf pl-k-hilfe${p.hilfe ? " an" : ""}" data-pl="hilfe" aria-expanded="${p.hilfe}" aria-label="Erklärungen" title="Erklärungen zu dem, was gerade offen ist"><ha-icon icon="mdi:help-circle-outline"></ha-icon></button>` : ""}${mitEinst ? `<button type="button" class="pl-knopf pl-k-einst${p.einst ? " an" : ""}" data-pl="einst" aria-expanded="${p.einst}" aria-label="Einstellungen" title="Einstellungen${o.geaendert ? " – nicht gespeicherte Änderungen" : ""}"><ha-icon icon="mdi:cog-outline"></ha-icon>${o.geaendert ? `<span class="pl-punkt">•</span>` : ""}</button>` : ""}</div>`;
    if (p.leisteHtml !== html) { ziel.innerHTML = html; p.leisteHtml = html; }
  }

  static zeichnen(karte, opt = {}) {
    const w = karte.shadowRoot;
    if (!w || typeof document === "undefined" || typeof w.insertBefore !== "function") return; // Tests ohne echtes DOM: ohne Zeile
    const p = PebsLeiste.stand(karte);
    p.opt = opt;
    const k = PebsLeiste.bauen(karte);
    PebsLeiste.binden(karte);
    if (w.firstChild !== k) w.insertBefore(k, w.firstChild);
    // Versionsnummer der Karte rechts in der Kopfzeile beider Bereiche (opt.version), statt unten in den Erklärungen
    k.querySelectorAll(".pl-version").forEach((v) => { const nr = opt.version || karte.pebsVersion; const s = nr ? `Version ${nr}` : ""; if (v.textContent !== s) v.textContent = s; });
    PebsLeiste.leiste(karte);
    const teil = (titel, html) => (html ? `<div class="pl-teil"><div class="pl-titel">${titel}</div>${html}</div>` : "");
    const hilfe = k.querySelector("#pl-hilfe"), einst = k.querySelector("#pl-einst");
    // zuerst die Einstellungen: Ihre Erklärung („Zu den Einstellungen“) kann dabei erst entstehen
    einst.hidden = !p.einst;
    const eigen = p.einst && typeof opt.einst === "function" ? opt.einst() || "" : "";
    const ziel = k.querySelector("#pl-einst-inhalt");
    // schonen: Bereich nur bei Änderung neu setzen und nie, während darin getippt wird (Karten, die nur Teile neu zeichnen)
    const aktiv = w.activeElement, tippt = opt.schonen && aktiv && ziel.contains(aktiv) && /^(INPUT|TEXTAREA|SELECT)$/.test(aktiv.tagName);
    if (!(opt.schonen && (tippt || p.einstHtml === eigen))) { ziel.innerHTML = eigen; p.einstHtml = eigen; }
    ziel.hidden = !eigen;
    const hilfeAuf = p.hilfe && typeof opt.hilfe === "function";
    hilfe.hidden = !hilfeAuf;
    const hilfeHtml = hilfeAuf
      ? (p.einst && opt.einstHilfe ? teil("Zu den Einstellungen", typeof opt.einstHilfe === "function" ? opt.einstHilfe() : opt.einstHilfe) : "")
        + (opt.hilfe() || []).filter(Boolean).map(([t, h]) => teil(t, h)).join("")
      : "";
    // schonen: Aufgeklapptes bleibt offen, solange sich der Text nicht ändert
    if (!(opt.schonen && p.hilfeHtml === hilfeHtml)) { k.querySelector("#pl-hilfe-inhalt").innerHTML = hilfeHtml; p.hilfeHtml = hilfeHtml; }
  }

  static stil() {
    const grund = "var(--card-background-color, var(--ha-card-background, #fff))";
    return `
      #pl { display: block; color: var(--primary-text-color); font-size: 14px; }
      .pl-leiste { display: flex; justify-content: flex-end; align-items: center; gap: 2px; min-height: 32px; padding: 0 8px; }
      .pl-knopf { position: relative; flex: none; display: flex; align-items: center; justify-content: center; width: 40px; height: 32px; padding: 0; border: 0; border-radius: 8px; background: none; color: var(--secondary-text-color); cursor: pointer; --mdc-icon-size: 20px; }
      .pl-knopf:hover, .pl-knopf:focus-visible { color: var(--primary-color); background: color-mix(in srgb, var(--primary-color) 10%, transparent); outline: none; }
      .pl-knopf.pl-k-einst.an { color: #1976d2; } .pl-knopf.pl-k-hilfe.an { color: var(--success-color, #43a047); }
      .pl-punkt { position: absolute; top: -2px; right: 4px; font-size: 20px; line-height: 1; color: var(--accent-color, #ff9800); }
      .pl { --pl-farbe: #1976d2; --pl-grund: color-mix(in srgb, var(--primary-text-color) 7%, ${grund}); --pl-kopf: color-mix(in srgb, var(--primary-text-color) 28%, ${grund});
        margin: 0 8px 8px; border: 2px solid var(--pl-farbe); border-radius: 12px; overflow: hidden; background: var(--pl-grund); color: var(--primary-text-color); }
      .pl[hidden], .pl-inhalt[hidden] { display: none; }
      .pl-hilfe { --pl-farbe: var(--success-color, #43a047); --pl-grund: color-mix(in srgb, var(--success-color, #43a047) 9%, ${grund}); --pl-kopf: color-mix(in srgb, var(--success-color, #43a047) 46%, ${grund}); }
      .pl-zu { display: flex; align-items: center; gap: 8px; width: 100%; min-height: 26px; margin: 0; padding: 2px 12px; border: 0; border-radius: 0; background: var(--pl-farbe); font: inherit; font-size: 13px; font-weight: 600; color: #fff; cursor: pointer; text-align: left; --mdc-icon-size: 16px; }
      .pl-zu span { flex: 1; min-width: 0; } .pl-zu .pl-version { flex: none; font-style: normal; font-weight: 400; font-size: 12px; opacity: .9; } .pl-zu b { flex: none; font-size: 13px; padding: 0 6px; }
      .pl-zu.unten { justify-content: center; font-weight: 500; } .pl-zu.unten b { padding: 0 6px 0 0; }
      .pl-inhalt { padding: 6px 12px 8px; } .pl-mz:empty { display: none; } .pl-inhalt:not([hidden]) + .pl-mz { border-top: 1px solid var(--divider-color); }
      .pl-titel { margin: 10px -12px 4px; padding: 6px 12px; background: var(--pl-kopf); font-size: 12px; font-weight: 700; text-transform: uppercase; letter-spacing: .04em; color: var(--primary-text-color); }
      .pl-hilfe .pl-inhalt { padding-top: 0; } .pl-hilfe .pl-teil:first-child > .pl-titel { margin-top: 0; }
      .pl-einst #pl-einst-inhalt h3, .pl-einst #pl-einst-inhalt h4 { margin: 14px -12px 8px; padding: 6px 12px; background: var(--pl-kopf); font-size: 13.5px; font-weight: 700; display: flex; align-items: center; gap: 6px; }
      .pl-einst #pl-einst-inhalt > :first-child > h4:first-child, .pl-einst #pl-einst-inhalt > h4:first-child { margin-top: -6px; }
      /* Einstellungen, die die Karte bisher als eigenen Kasten (.einst) in sich zeigte: ohne dessen Rahmen */
      #pl .pl-einst .einst { border: 0; border-radius: 0; padding: 0; margin: 0; background: none; }
      /* Einstellungen, die die Karte bisher als Fenster (.dialog) zeigte: hier ohne Kasten, Schatten und feste Breite */
      #pl .pl-einst .dialog { position: static; width: auto; max-width: none; max-height: none; margin: 0; padding: 0; border: 0; border-radius: 0; box-shadow: none; background: none; overflow: visible; transform: none; animation: none; }
      /* … oder als Kasten in der Kopfzeile (.panel.settings mit eigener Überschrift .p-title) */
      #pl .pl-einst .panel { max-width: none; margin: 0; padding: 0; border: 0; border-radius: 0; box-shadow: none; background: none; }
      #pl .pl-einst .panel > .p-title:first-child { display: none; }
      /* Erklärungen als Zeilen – gleich, wie die Karte ihre zugeklappten Erklärungen baut (details.pebs-hilfe, .hilfe, .erkl …) */
      #pl .pl-hilfe details { margin: 0; padding: 0; border: 0; border-radius: 0; background: none; box-shadow: none; }
      #pl .pl-hilfe details + details { border-top: 1px solid color-mix(in srgb, var(--pl-farbe) 18%, transparent); }
      #pl .pl-hilfe details > summary { display: flex; align-items: center; gap: 6px; margin: 0; padding: 8px 0; font-size: 14px; font-weight: 400; color: var(--primary-text-color); cursor: pointer; list-style: none; }
      #pl .pl-hilfe details > summary::-webkit-details-marker { display: none; }
      #pl .pl-hilfe details > summary ha-icon { --mdc-icon-size: 18px; flex: none; color: var(--secondary-text-color); transform: none; }
      #pl .pl-hilfe details > summary .pebs-hilfe-pfeil, #pl .pl-hilfe details > summary .pfeil, #pl .pl-hilfe details > summary ha-icon[icon^="mdi:chevron"] { display: none; }
      #pl .pl-hilfe details > :not(summary) { font-size: 13.5px; line-height: 1.45; color: var(--primary-text-color); }
      #pl .pl-hilfe details ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 5px; }
      #pl .pl-hilfe details p { margin: 6px 0 0; }
      /* Aufklappbare Zeilen hinterlegt: zugeklappt grau, aufgeklappt oben und unten in der Farbe des Bereichs (hellgrün bzw. hellblau) */
      .pl { --pl-zeile: color-mix(in srgb, var(--primary-text-color) 9%, var(--pl-grund)); --pl-zeile-offen: color-mix(in srgb, var(--pl-farbe) 26%, var(--pl-grund)); }
      #pl .pl details > summary { background-color: var(--pl-zeile); }
      #pl .pl details[open] > summary, #pl .pl details[open]::after { background-color: var(--pl-zeile-offen); }
      #pl .pl details[open]::after { border-top: 0; color: var(--primary-text-color); }
      #pl .pl-hilfe details > summary { margin: 0 -12px; padding: 4px 42px 4px 12px; min-height: 0; }
      #pl .pl-hilfe details > summary::after { right: 12px; }
      #pl .pl-hilfe details[open]::after { margin: 10px -12px 0; padding: 2px 42px 2px 12px; background-position: right 12px center; }
      #pl .pl-einst details[open]::after { padding-top: 2px; padding-bottom: 2px; }
      /* Keine feinen Trennlinien zwischen den Abschnitten der Einstellungen: Die Überschriften-Balken trennen schon */
      #pl .pl-einst #pl-einst-inhalt section { border-top: 0; border-bottom: 0; margin: 0; padding: 0; }
      /* Kein Leerraum vor den Überschriften-Balken: oben direkt unter der Kopfzeile, dazwischen nur 6 px Luft zum Inhalt davor */
      #pl .pl-einst .pl-inhalt { padding-top: 0; }
      #pl .pl-einst #pl-einst-inhalt h3, #pl .pl-einst #pl-einst-inhalt h4 { margin-top: 6px; }
      #pl .pl-einst #pl-einst-inhalt > :first-child > h3:first-child, #pl .pl-einst #pl-einst-inhalt > :first-child > h4:first-child, #pl .pl-einst #pl-einst-inhalt > h3:first-child, #pl .pl-einst #pl-einst-inhalt > h4:first-child { margin-top: 0; }
      #pl .pl-einst #pl-einst-inhalt section > :last-child { margin-bottom: 0; }
      #pl .pl-einst #pl-einst-inhalt hr { display: none; }
      #pl .pl-hilfe details > :not(summary) { margin-top: 8px; }
      @media print { #pl { display: none; } }
    `;
  }
}
// ------------------------------------------------------------------ Ende „Fragezeichen und Zahnrad“

class KaufwuenscheKarte extends HTMLElement {
  // Rückmeldung beim Speichern (Knopf blinkt, dann ✓ oder ✗)
  get _sp() {
    if (!this.__sp) this.__sp = new PebsSpeichern(this.shadowRoot);
    return this.__sp;
  }

  constructor() {
    super();
    this._daten = null;
    this._fehler = "";
    this._filter = "aktiv";
    this._suche = "";
    this._offen = new Set();
    this._ausgeblendetOffen = new Set();
    this._dialog = null;
    this._version = undefined;
    this._laedt = false;
    this._nochmal = false;
    this._linkId = "";
    this._ortHandler = () => this._linkPruefen();
  }

  setConfig(config) {
    this._config = config || {};
  }

  getCardSize() {
    return 12;
  }

  connectedCallback() {
    window.addEventListener("location-changed", this._ortHandler);
    window.addEventListener("popstate", this._ortHandler);
    if (!this.shadowRoot) this._aufbauen();
  }

  disconnectedCallback() {
    window.removeEventListener("location-changed", this._ortHandler);
    window.removeEventListener("popstate", this._ortHandler);
    clearTimeout(this._laufTimer);
  }

  set hass(hass) {
    const erst = !this._hass;
    this._hass = hass;
    if (!this.shadowRoot) this._aufbauen();
    if (PebsWeitergeben.claudeNeu(this, hass) && !erst && this._daten) this._zeichnen();
    const s = hass.states[KW_SENSOR];
    const v = s ? s.attributes.version : null;
    if (this._daten === null && !this._laedt && !this._fehler) {
      this._version = v;
      this._laden();
    } else if (v !== undefined && v !== null && v !== this._version) {
      this._version = v;
      this._laden();
    }
  }

  // ------------------------------------------------------------ Daten
  // Dienste der Integration „Kaufwünsche“ (kaufwuensche.liste …) – fehlt sie, die der früheren
  // Pyscript-Fassung (pyscript.kaufwuensche_liste …)
  _integration() {
    const s = this._hass && this._hass.services;
    return !!(s && s.kaufwuensche && s.kaufwuensche.liste);
  }

  async _dienst(service, daten) {
    const name = String(service).replace(/^kaufwuensche_/, "");
    const [domain, dienst] = this._integration() ? ["kaufwuensche", name] : ["pyscript", "kaufwuensche_" + name];
    const r = await this._hass.callWS({
      type: "call_service", domain, service: dienst, service_data: daten || {}, return_response: true,
    });
    return r && r.response !== undefined ? r.response : r;
  }

  async _laden() {
    if (this._laedt) { this._nochmal = true; return; }
    this._laedt = true;
    try {
      const r = await this._dienst("kaufwuensche_liste", {});
      if (!r || !r.ok) throw new Error((r && r.fehler) || "keine Antwort");
      this._daten = r;
      this._fehler = "";
    } catch (err) {
      this._fehler = "Die Kaufwünsche konnten nicht geladen werden (" + (err && err.message ? err.message : err) + "). Ist die Integration „Kaufwünsche“ eingerichtet?";
    }
    this._laedt = false;
    this._linkPruefen(true);
    this._zeichnen();
    if (this._nochmal) { this._nochmal = false; this._laden(); }
  }

  async _ausfuehren(service, daten, erfolg) {
    try {
      const r = await this._dienst(service, daten);
      if (r && r.ok === false) { this._toast(r.fehler || "Das ging nicht.", true); return null; }
      if (r && r.hinweise && r.hinweise.length) this._toast(r.hinweise.join(" "), false, 6000);
      else if (erfolg) this._toast(erfolg);
      this._laden();
      return r || {};
    } catch (err) {
      this._toast("Fehler: " + (err && err.message ? err.message : err), true);
      return null;
    }
  }

  _von() {
    return (this._hass && this._hass.user && this._hass.user.name) || "";
  }

  _linkPruefen(nachLaden) {
    let id = "";
    try { id = new URLSearchParams(window.location.search).get("wunsch") || ""; } catch (e) { id = ""; }
    if (!id || !this._daten || (id === this._linkId && !nachLaden)) return;
    if (id === this._linkId) return;
    const w = (this._daten.wuensche || []).find((x) => x.id === id);
    if (!w) return;
    this._linkId = id;
    this._filter = w.status === "gekauft" ? "gekauft" : w.status === "pausiert" ? "pausiert" : "aktiv";
    this._suche = "";
    const feld = this.shadowRoot && this.shadowRoot.querySelector(".suche input");
    if (feld) feld.value = "";
    this._offen.add(id);
    this._hervorheben(id);
    this._zeichnen();
  }

  // ------------------------------------------------------------ Hilfen
  _einst() {
    return (this._daten && this._daten.einstellungen) || {};
  }

  _sichtbar(p) {
    if (!p) return false;
    if (p.sicherheit === "rot") return false;
    if (p.sicherheit === "gelb" && this._einst().gelbe_zeigen === false) return false;
    return true;
  }

  _bester(w, auchVergleichbare) {
    // Günstigster Preis für genau diesen Artikel: zuerst grüne Shops, nur ohne Treffer gelbe (vorsicht).
    const r = w.recherche || {};
    const heute = kwHeute();
    const gruen = [];
    const gelb = [];
    const rein = (p) => (p.sicherheit === "gruen" ? gruen : gelb).push(p);
    const passt = (p) => this._sichtbar(p) && (auchVergleichbare ? p.exakt === false : p.exakt !== false);
    (r.preise || []).forEach((p) => { if (passt(p)) rein(p); });
    (r.angebote || []).forEach((a) => { if (passt(a) && kwArt(a, heute) === "aktuell") rein(a); });
    const kand = gruen.length ? gruen : gelb;
    if (!kand.length) return null;
    const menge = w.menge || 1;
    const summe = (x) => x.preis * menge + (x.versand || 0);
    const b = kand.reduce((m, x) => (summe(x) < summe(m) ? x : m));
    return Object.assign({}, b, {
      stueck: Math.round((b.preis + (b.versand || 0) / menge) * 100) / 100,
      summe: Math.round(summe(b) * 100) / 100,
      vorsicht: b.sicherheit !== "gruen",
    });
  }

  _angebote(w) {
    const heute = kwHeute();
    const aktuell = [];
    const angekuendigt = [];
    ((w.recherche || {}).angebote || []).forEach((a) => {
      if (!this._sichtbar(a)) return;
      const art = kwArt(a, heute);
      if (art === "aktuell") aktuell.push(a);
      else if (art === "angekuendigt") angekuendigt.push(a);
    });
    angekuendigt.sort((x, y) => (x.von || "").localeCompare(y.von || ""));
    aktuell.sort((x, y) => x.gesamt - y.gesamt);
    return { aktuell, angekuendigt };
  }

  _aktion(w) {
    if (w.status === "gekauft") return "gekauft";
    if (w.status === "pausiert") return "pausiert";
    const e = (w.recherche || {}).empfehlung;
    if (!w.recherche || !e) return "ausstehend";
    return e.aktion || "unklar";
  }

  _sofort() {
    return (this._daten && this._daten.sofort) || {};
  }

  _laeuft(w) {
    // Sofort-Lauf gestartet und noch kein neueres Ergebnis (gilt höchstens laufzeit_min Minuten)
    const s = w.sofort || {};
    if (!s.gestartet || w.status !== "aktiv") return false;
    const g = new Date(s.gestartet);
    if (isNaN(g)) return false;
    if (Date.now() - g.getTime() > (this._sofort().laufzeit_min || 30) * 60000) return false;
    const st = (w.recherche || {}).stand;
    return !st || new Date(st) < g;
  }

  _wartet(w) {
    return w.status === "aktiv" && (this._sofort().wartend || []).includes(w.id);
  }

  _sofortText(s, knopf) {
    if (s === "geplant") return knopf ? "Recherche startet gleich – Ergebnis in etwa 10–15 Minuten." : "Gespeichert – die Recherche startet gleich (Ergebnis in etwa 10–15 Minuten).";
    if (s === "laeuft") return "Die Recherche läuft schon – das Ergebnis kommt in wenigen Minuten.";
    const n = this._naechsterLauf() || "bald";
    return knopf ? "Wird beim nächsten Durchgang (" + n + ") neu recherchiert." : "Gespeichert – die Recherche folgt " + n + ".";
  }

  _naechsterLauf() {
    const zeiten = (this._daten && this._daten.recherche_zeiten) || [];
    const jetzt = new Date();
    const hm = String(jetzt.getHours()).padStart(2, "0") + ":" + String(jetzt.getMinutes()).padStart(2, "0");
    const heute = zeiten.filter((z) => z > hm).sort();
    if (heute.length) return "heute " + heute[0];
    const s = zeiten.slice().sort();
    return s.length ? "morgen " + s[0] : "";
  }

  _passtSuche(w) {
    const q = this._suche.trim().toLowerCase();
    if (!q) return true;
    const r = w.recherche || {};
    const p = r.produkt || {};
    const text = [w.titel, w.hersteller, w.marke, w.modell, w.modellnummer, w.ean, w.notiz, w.kategorie,
      r.kategorie, p.name].join(" ").toLowerCase();
    return q.split(/\s+/).every((t) => text.includes(t));
  }

  _liste(filter) {
    const d = this._daten || {};
    if (filter === "papierkorb") return (d.papierkorb || []).filter((w) => this._passtSuche(w));
    const alle = (d.wuensche || []).filter((w) => this._passtSuche(w));
    const rang = { jetzt: 0, angebot: 1, ausstehend: 2, warten: 3, unklar: 4 };
    let l;
    if (filter === "jetzt") l = alle.filter((w) => w.status === "aktiv" && this._aktion(w) === "jetzt");
    else if (filter === "angebot") l = alle.filter((w) => { if (w.status !== "aktiv") return false; const a = this._angebote(w); return a.aktuell.length || a.angekuendigt.length; });
    else if (filter === "pausiert") l = alle.filter((w) => w.status === "pausiert");
    else if (filter === "gekauft") return alle.filter((w) => w.status === "gekauft").sort((x, y) => String((y.gekauft || {}).am || "").localeCompare(String((x.gekauft || {}).am || "")));
    else l = alle.filter((w) => w.status === "aktiv");
    return l.sort((x, y) => {
      const a = rang[this._aktion(x)] ?? 5;
      const b = rang[this._aktion(y)] ?? 5;
      if (a !== b) return a - b;
      const bx = ((x.recherche || {}).empfehlung || {}).bis || "9";
      const by = ((y.recherche || {}).empfehlung || {}).bis || "9";
      if (bx !== by) return bx.localeCompare(by);
      return String(y.erstellt || "").localeCompare(String(x.erstellt || ""));
    });
  }

  // ------------------------------------------------------------ Aufbau
  _aufbauen() {
    const root = this.attachShadow({ mode: "open" });
    PebsPosition.anbinden(root);
    this._mk = new PebsMarkieren(root);
    PebsLeeren.anbinden(root); // ✕ zum Leeren in allen Eingabe- und Suchfeldern
    PebsAuswahl.anbinden(root, 'select[name="kategorie"]'); // helles Feld mit Liste
    PebsAz.anbinden(root); // Auswahllisten von A bis Z
    PebsAktualisieren.anbinden(root); // animierte Aktualisieren-Knöpfe
    PebsKlappen.anbinden(root); // Doppelpfeil und „Zuklappen“ an jeder aufklappbaren Zeile
    root.innerHTML = `<style>${this._stil()}</style>
      <ha-card>
        <div class="rahmen">
          <div class="kopf">
            <div class="kopf-titel"><ha-icon icon="mdi:cart-heart"></ha-icon><span>Kaufwünsche</span></div>
          </div>
          <div class="info"></div>
          <div class="werkzeug">
            <label class="suche"><ha-icon icon="mdi:magnify"></ha-icon><input type="search" placeholder="Suchen …" aria-label="Suchen" enterkeyhint="search"></label>
            <button class="knopf haupt" data-a="neu"><ha-icon icon="mdi:plus"></ha-icon><span>Neu</span></button>
          </div>
          <div class="chips" role="tablist"></div>
          <div class="liste"></div>
        </div>
      </ha-card>
      <div class="huelle" hidden></div>
      <div class="toast" hidden></div>`;
    root.addEventListener("click", (ev) => this._klick(ev));
    this._plZeichnen();
    root.addEventListener("keydown", (ev) => {
      if ((ev.key === "Enter" || ev.key === " ") && ev.target.matches && ev.target.matches('[role="button"]')) {
        ev.preventDefault();
        ev.target.click();
      }
      if (ev.key === "Escape" && this._dialog) this._dialogZu();
    });
    root.addEventListener("input", (ev) => this._eingabe(ev));
    root.addEventListener("change", (ev) => this._eingabe(ev, true));
    root.querySelector(".huelle").addEventListener("click", (ev) => { if (ev.target.classList.contains("huelle")) this._dialogZu(); });
  }

  _zeichnen() {
    if (!this.shadowRoot) return;
    if (this._mk && this._mk.halten(() => this._zeichnen())) return;
    const root = this.shadowRoot;
    const info = root.querySelector(".info");
    const chips = root.querySelector(".chips");
    const liste = root.querySelector(".liste");
    if (this._fehler) {
      info.innerHTML = "";
      chips.innerHTML = "";
      liste.innerHTML = `<div class="leer fehler"><ha-icon icon="mdi:alert-circle-outline"></ha-icon><div>${kwEsc(this._fehler)}</div></div>`;
      return;
    }
    if (!this._daten) {
      liste.innerHTML = `<div class="leer">Lade …</div>`;
      return;
    }
    info.innerHTML = this._infoHtml();
    this._plZeichnen();
    chips.innerHTML = KW_FILTER.map(([f, name]) => {
      const n = this._liste(f).length;
      if (f === "papierkorb" && !n && this._filter !== "papierkorb") return "";
      if ((f === "pausiert" || f === "gekauft") && !n && this._filter !== f) return "";
      return `<button class="chip ${this._filter === f ? "an" : ""}" role="tab" aria-selected="${this._filter === f}" data-a="filter" data-f="${f}">${name}<span class="zahl">${n}</span></button>`;
    }).join("");
    const l = this._liste(this._filter);
    if (this._filter === "papierkorb") {
      liste.innerHTML = (l.length
        ? `<div class="pk-kopf"><span>Gelöschte Wünsche bleiben 30 Tage hier.</span><button class="knopf klein warn" data-a="pk-leeren">Papierkorb leeren</button></div>` + l.map((w) => this._papierkorbHtml(w)).join("")
        : `<div class="leer">Der Papierkorb ist leer.</div>`);
      return;
    }
    if (!l.length) {
      liste.innerHTML = this._leerHtml();
      return;
    }
    liste.innerHTML = l.map((w) => this._wunschHtml(w)).join("");
    // Solange ein Sofort-Lauf wartet oder läuft: jede Minute neu laden (Ergebnis, Ablauf nach laufzeit_min)
    clearTimeout(this._laufTimer);
    if ((this._daten.wuensche || []).some((w) => this._laeuft(w) || this._wartet(w))) this._laufTimer = setTimeout(() => this._laden(), 60000);
    if (this._scrollZu) {
      const el = liste.querySelector('.wunsch[data-id="' + CSS.escape(this._scrollZu) + '"]');
      if (el) {
        this._scrollZu = "";
        setTimeout(() => PebsPosition.zeigen(el, { ganz: true }), 60);
      }
    }
  }

  _infoHtml() {
    const d = this._daten;
    const aktiv = (d.wuensche || []).filter((w) => w.status === "aktiv");
    const jetzt = aktiv.filter((w) => this._aktion(w) === "jetzt").length;
    const mitAng = aktiv.filter((w) => { const a = this._angebote(w); return a.aktuell.length || a.angekuendigt.length; }).length;
    const jahr = kwHeute().slice(0, 4);
    let gespart = 0;
    (d.wuensche || []).forEach((w) => {
      const g = w.gekauft || {};
      const ref = (((w.recherche || {}).referenz) || {}).mittel_12m;
      if (w.status === "gekauft" && g.preis !== null && g.preis !== undefined && ref && String(g.am || "").slice(0, 4) === jahr) gespart += ref * (w.menge || 1) - g.preis;
    });
    const teile = [aktiv.length + " aktiv"];
    if (jetzt) teile.push(`<b class="t-jetzt">${jetzt} jetzt kaufen</b>`);
    if (mitAng) teile.push(mitAng + " mit Angebot");
    if (gespart > 0.5) teile.push(`gespart ${jahr}: <b>${kwEur(gespart)}</b>`);
    const lauf = d.lauf || {};
    const so = d.sofort || {};
    const sl = so.lauf || {};
    let laufZeile = lauf.stand ? "Recherche " + kwStand(lauf.stand) + (lauf.text ? " – " + lauf.text : "") : "Recherche noch nicht gelaufen";
    const n = this._naechsterLauf();
    if (n) laufZeile += " · nächste " + n;
    if (so.aktiv) laufZeile += " · sofort bei Bedarf";
    let warn = "";
    if (lauf.fehler) warn += `<div class="warnzeile"><ha-icon icon="mdi:alert-outline"></ha-icon><span>Letzte Recherche: ${kwEsc(lauf.fehler)}</span></div>`;
    if (so.aktiv && so.fehler) warn += `<div class="warnzeile"><ha-icon icon="mdi:flash-alert-outline"></ha-icon><span>Sofort-Recherche: ${kwEsc(so.fehler)}</span></div>`;
    if (sl.fehler && (!lauf.stand || sl.stand > lauf.stand)) warn += `<div class="warnzeile"><ha-icon icon="mdi:alert-outline"></ha-icon><span>Letzter Sofort-Lauf: ${kwEsc(sl.fehler)}</span></div>`;
    if (d.hinweis_lauf) warn += `<div class="warnzeile"><ha-icon icon="mdi:clock-alert-outline"></ha-icon><span>${kwEsc(d.hinweis_lauf)} Die geplante Aufgabe „Kaufwünsche-Recherche“ in Claude prüfen.</span></div>`;
    const sofortZeile = sl.stand && (!lauf.stand || sl.stand > lauf.stand) ? `<div class="info-lauf">Sofort-Lauf ${kwEsc(kwStand(sl.stand))}${sl.text ? " – " + kwEsc(String(sl.text).replace(/^Sofort-Lauf:\s*/, "")) : ""}</div>` : "";
    return `<div class="info-zeile">${teile.join(" · ")}</div><div class="info-lauf">${kwEsc(laufZeile)}</div>${sofortZeile}${warn}`;
  }

  _leerHtml() {
    const d = this._daten;
    if (this._suche.trim()) return `<div class="leer">Nichts gefunden für „${kwEsc(this._suche)}“.</div>`;
    if (this._filter === "aktiv" && !(d.wuensche || []).some((w) => w.status === "aktiv")) {
      return `<div class="leer gross"><ha-icon icon="mdi:cart-heart"></ha-icon>
        <div><b>Noch keine Kaufwünsche.</b><br>Trag ein, was du kaufen möchtest. Die Recherche sucht die beste Kaufzeit, sichere Shops mit Preisen inkl. Versand und aktuelle oder angekündigte Angebote – damit du nicht spontan kaufst, sondern zum richtigen Zeitpunkt.</div>
        <button class="knopf haupt" data-a="neu"><ha-icon icon="mdi:plus"></ha-icon><span>Ersten Wunsch eintragen</span></button></div>`;
    }
    const namen = { jetzt: "Gerade ist nichts dabei, das du jetzt kaufen solltest.", angebot: "Zurzeit keine Angebote für deine Wünsche.", pausiert: "Keine pausierten Wünsche.", gekauft: "Noch nichts gekauft." };
    return `<div class="leer">${namen[this._filter] || "Keine Einträge."}</div>`;
  }

  // ------------------------------------------------------------ Erklärungen
  /* Zugeklappte Erklärung; ob offen oder zu, bleibt beim Neuzeichnen erhalten. Leere Punkte (false, "") fallen weg. */
  _hilfe(key, titel, punkte, nachsatz = "") {
    if (!this._hilfeOffen) {
      this._hilfeOffen = new Set();
      const wurzel = this.shadowRoot || this;
      // Der Klick merkt den neuen Zustand sofort (falls gleich neu gezeichnet wird), „toggle“ gleicht danach ab.
      wurzel.addEventListener("click", (ev) => {
        const d = ev.target.closest ? ev.target.closest("summary")?.parentElement : null;
        if (d?.dataset?.hilfe) { if (d.open) this._hilfeOffen.delete(d.dataset.hilfe); else this._hilfeOffen.add(d.dataset.hilfe); }
      }, true);
      wurzel.addEventListener("toggle", (ev) => {
        const d = ev.target;
        if (d?.dataset?.hilfe) { if (d.open) this._hilfeOffen.add(d.dataset.hilfe); else this._hilfeOffen.delete(d.dataset.hilfe); }
      }, true);
    }
    return `<details class="pebs-hilfe" data-hilfe="${key}"${this._hilfeOffen.has(key) ? " open" : ""}><summary><ha-icon icon="mdi:help-circle-outline"></ha-icon><span>${titel}</span><ha-icon class="pebs-hilfe-pfeil" icon="mdi:chevron-down"></ha-icon></summary><div class="pebs-hilfe-text"><ul>${punkte.filter(Boolean).map((p) => `<li>${p}</li>`).join("")}</ul>${nachsatz ? `<p>${nachsatz}</p>` : ""}</div></details>`;
  }

  _hilfeAllgemein() {
    const so = this._sofort();
    return this._hilfe("allgemein", "Wichtig zu wissen", [
      "<b>Fragezeichen und Zahnrad (neu in 1.16):</b> Alle Erklärungen stehen jetzt hinter dem <b>Fragezeichen</b> rechts über der Karte – immer nur die zu dem, was gerade offen ist, und darunter „Allgemein“. Das <b>Zahnrad</b> daneben öffnet die Einstellungen; sie gehen jetzt direkt darunter auf statt in einem Fenster, dort stehen auch die Schalter „Im Menü mitzählen“. Nur die beiden Zeichen öffnen. Der Bereich geht direkt darunter auf (Erklärungen grün, Einstellungen blau umrandet) und lässt sich oben und unten über die Zeile mit dem Pfeil schließen.",
      "<b>Auf- und Zuklappen (neu in 1.16):</b> Jede aufklappbare Zeile zeigt rechts einen Doppelpfeil und reagiert auf ganzer Breite. Ist sie offen, steht an ihrem Ende die Zeile „Zuklappen“; ein Tipp auf die offene Überschrift schließt sie ebenfalls. Neu in 1.16.1: Aufklappbare Zeilen sind hinterlegt (zugeklappt grau, offen hellgrün bzw. in den Einstellungen hellblau) und schmaler, in den Einstellungen gibt es keine Trennlinien und Leerräume mehr vor den Überschriften, und die Versionsnummer steht rechts in der Kopfzeile neben dem Pfeil. Neu in 1.18: Auch jeder Kaufwunsch hat rechts den Doppelpfeil und am Ende die Zeile „Zuklappen“.",
      "Du trägst ein, was du kaufen möchtest. Eine geplante Claude-Aufgabe recherchiert je Wunsch die beste Kaufzeit im Jahr, Preise inklusive Versand mit Einschätzung des Shops, wie wahrscheinlich ein Angebot ist und aktuelle oder sicher angekündigte Angebote – auch aus Prospekten wie Aldi und Lidl.",
      `${this._rechercheText()}. Neue Wünsche und geänderte Angaben werden voll recherchiert, sonst alle 7 Tage voll und dazwischen nur die Preise geprüft. Höchstens 6 volle Recherchen je Lauf.`,
      so.aktiv ? "Die Sofort-Recherche ist an: „Neu recherchieren“ und – wenn eingestellt – neue Wünsche starten die Aufgabe gleich, das Ergebnis steht nach etwa 10–15 Minuten da. Jeder Lauf zählt zum Claude-Kontingent."
        : "Ohne Sofort-Recherche (Token in den Einstellungen) wird nur zu den festen Zeiten recherchiert.",
      "Shops: grün sind bekannte Händler, gelb kommen nur mit Warnhinweis (abschaltbar), rote mit Fakeshop-Verdacht werden nie gezeigt. Ausgeschlossene Shops – anfangs eBay und Kleinanzeigen – tauchen nirgends auf, auch nicht in den Quellen.",
      "Meldungen aufs Handy (auf Wunsch auch per WhatsApp): neues gutes Angebot, angekündigtes Angebot, „jetzt kaufen“, Zielpreis erreicht, Angebotsstart und letzter Tag, „spätestens bis“ naht. Jede Meldung kommt nur einmal, Tippen öffnet den Wunsch.",
      "Fällt die Recherche länger als 36 Stunden aus, steht oben eine Warnung. Die Wünsche liegen nur in deinem Home Assistant; Gelöschtes bleibt 30 Tage im Papierkorb.",
      "<b>Speichern</b> (Wunsch, gekauft, Einstellungen): Der Knopf blinkt „Wird gespeichert …“. Danach schließt sich das Fenster und unten steht kurz, was gespeichert ist – klappt es nicht, bleibt es offen, der Knopf zeigt rot „✗ Nicht gespeichert“ und der Grund steht im Fenster bzw. unten.",
      "<b>Markieren und kopieren:</b> Texte und Zahlen lange antippen (Handy, Tablet) oder mit der Maus ziehen bzw. doppelt klicken – dann wie gewohnt kopieren. Solange etwas markiert ist, aktualisiert sich die Karte nicht, damit die Markierung bleibt; danach holt sie es nach.",
      "<b>Volle Breite (neu in 1.15):</b> Die Karte nutzt immer die ganze Breite des Fensters – am Handy, am Tablet und am Rechner. Sie ist nicht mehr auf eine feste Breite begrenzt und steht nicht mehr schmal in der Mitte.",
      "<b>Auswahl als helles Feld mit Liste (neu in 1.17):</b> Die Warengruppe eines Kaufwunschs ist ein helles Feld mit dem jetzigen Wert und einem Pfeil – wie „Gerätekategorie“ in der Geräteverwaltung. Antippen klappt direkt darunter die Liste auf, der jetzige Wert ist blau hinterlegt; bei langen Listen grenzt oben ein Suchfeld ein (die Tastatur geht erst auf, wenn du hineintippst). Eine Zeile antippen übernimmt den Wert, noch einmal aufs Feld tippen klappt ohne Änderung zu.",
      "<b>Auswahllisten von A bis Z (neu in 1.14):</b> Auswahllisten mit Namen – zum Beispiel Personen, Kategorien, Konten oder Gruppen – sind alphabetisch sortiert, ebenso die Vorschläge, die beim Tippen in einem Feld erscheinen. Umlaute stehen bei ihrem Grundbuchstaben (Ä bei A), Groß- und Kleinschreibung spielt keine Rolle. Einträge wie „alle“, „automatisch“ oder „bitte wählen“ bleiben oben, ein Eintrag zum Neuanlegen bleibt unten. Listen mit eigener Reihenfolge – Zeiträume, Jahre, Sortierung, Zustand, Einheiten – bleiben, wie sie sind.",
      "<b>✕ zum Leeren:</b> Steht in einem Such- oder Eingabefeld etwas, zeigt es rechts ein ✕ – in Suchfeldern immer, in den anderen Feldern, während du darin schreibst (am Rechner auch beim Darüberfahren). Ein Tipp darauf leert das Feld; ein Suchfeld leert sich, ohne dass die Tastatur aufgeht. Strg+Z holt den Text gleich danach zurück. Datum und Uhrzeit haben kein ✕.",
      "<b>Fragen an Claude als orange Zahl (neu in 1.13):</b> Hast du über „Claude fragen“ etwas gefragt, steht eine orange Zahl mit Sprechblase am Wunsch und am Knopf „Claude fragen“ – genauso links im Menü und oben am Tab. Sie zählt vom Absenden, bis du die Antwort gesehen hast (Wunsch aufklappen). Grau ist sie, wenn „Fragen an Claude“ im Balken über der Karte nicht mitzählt.",
      "<b>Zuletzt aktualisiert (neu in 1.12):</b> Beim ⟳ steht immer mit Datum und Uhrzeit, wann die Daten zuletzt geholt wurden. Drückst du darauf, dreht es sich, bis es fertig ist – danach steht dort die neue Zeit.",
      "<b>Neu recherchieren:</b> Drückst du „Neu recherchieren“, dreht sich das ⟳ und ein Lichtstreifen läuft über den Knopf, bis die neue Recherche angefordert ist. Danach steht dort kurz „Angefordert“ mit ✓ (grün) – klappt es nicht, „Nicht angefordert“ (rot).",
      "<b>Weitergeben und fragen:</b> In den Details eines Wunschs stehen unter der Empfehlung, der besten Kaufzeit, den Preisen, der Angebots-Wahrscheinlichkeit, jedem Angebot und den Artikelangaben <b>Kopieren</b>, <b>Teilen</b>, <b>Als Aufgabe</b> und <b>Claude fragen</b>. Kopiert und geteilt wird, was dort zu sehen ist; Teilen schickt es an eine App (in der Android-App von Home Assistant „Teilen mit …“, dort „Nur einmal“ wählen), Als Aufgabe öffnet das Formular von peBs Familienaufgaben vorausgefüllt (Tag #Einkaufen, danach steht dort „Als Aufgabe angelegt: …“ mit Link – auf jedem Gerät, erledigte mit „erledigt“ dahinter), Claude fragen schickt die Frage samt Text an den peBs Assistenten – die Antwort steht darunter (die Recherche selbst startest du weiter mit „Neu recherchieren“). Unter der letzten Antwort von Claude steht <b>Antworten</b> (neu in 1.10): Das Feld öffnet sich genau dort, und Claude sieht beim Antworten seine Antwort davor.",
      "<b>Ansicht bleibt stehen (neu in 1.9):</b> Was du antippst, bleibt an seiner Stelle auf dem Bildschirm – auch wenn die Karte neu zeichnet oder kurz lädt. Verschwindet es (etwa weil es erledigt ist), rückt das Nächste an seinen Platz. Aufgeklapptes rollt nur so weit ins Bild, dass sein Anfang zu sehen ist – nie mehr von selbst ganz nach oben. Sobald du selbst rollst, hält die Karte nichts mehr fest.",
    ]);
  }

  _hilfeListe() {
    return this._hilfe("liste", "So funktioniert's", [
      "Die Plakette sagt, was zu tun ist: <b>Jetzt kaufen</b>, <b>Angebot ab …</b> (auf ein Angebot warten), <b>Warten bis …</b>, <b>Angaben prüfen</b> (Artikel nicht eindeutig oder zu wenig Daten – in den Details steht, was fehlt) oder <b>Recherche folgt</b>.",
      "Darunter stehen ein laufendes oder angekündigtes Angebot und der beste Preis inklusive Versand – mit ✓, wenn dein Zielpreis erreicht ist.",
      "Antippen klappt die Details auf: Empfehlung mit Begründung (UVP, Ø 12 Monate, Tiefstpreis, Vorschlag für den Zielpreis), beste Kaufzeit je Monat, Preise und Anbieter, Angebots-Wahrscheinlichkeit, Angebote, Preisverlauf, gefundene Artikelangaben zum Übernehmen und Quellen.",
      "Je genauer die Angaben – Modellname, Modellnummer oder EAN –, desto sicherer die Recherche. Mit Zielpreis kommt eine Meldung, sobald er erreicht ist; mit „Spätestens bis“ wird nicht länger gewartet.",
      "<b>Gekauft</b> mit Preis, Shop und Datum zeigt oben, wie viel du im Jahr gegenüber dem Durchschnittspreis gespart hast. <b>Pausieren</b> nimmt einen Wunsch aus der Recherche, <b>Fortsetzen</b> holt ihn zurück.",
      "Die Filter oben zeigen Aktiv, Jetzt kaufen, Mit Angebot, Pausiert, Gekauft und den Papierkorb.",
      "Unter der Empfehlung, der besten Kaufzeit, den Preisen, der Wahrscheinlichkeit, jedem Angebot und den Artikelangaben: <b>Kopieren</b>, <b>Teilen</b>, <b>Als Aufgabe</b> und <b>Claude fragen</b> – z. B. ein Angebot teilen oder als Aufgabe „bis … kaufen“ anlegen.",
      "<b>Aufgaben und Fragen schließen sich mit (peBs-Verbund, neu in 1.11):</b> Markierst du einen Wunsch als <b>gekauft</b>, hakt peBs Familienaufgaben die Aufgaben ab, die du darunter mit „Als Aufgabe“ angelegt hast (z. B. „bis … kaufen“), und Claude-Fragen dazu werden abgelegt – über die Zentrale im peBs Assistenten. Holst du ihn wieder auf „aktiv“, gehen die Aufgaben wieder auf.",
    ]);
  }

  // ------------------------------------------------------------ Wunsch
  // ab 1.13.0: orange Zahl der Fragen an Claude am Wunsch – alle Abschnitte mit „Claude fragen“ (Schlüssel wie in _wg)
  _cz(w) {
    const a = this._angebote(w);
    const ids = ["artikel", "empfehlung", "preise", "saison", "wahrscheinlichkeit",
      ...[...a.aktuell, ...a.angekuendigt].map((x) => `angebot:${x.shop}|${x.preis}|${x.von || ""}|${x.bis || ""}`)].map((id) => `${w.id}:${id}`);
    return PebsWeitergeben.claudeZahl(this, PebsWeitergeben.claudeAnzahl(this, KW_HERKUNFT, ids));
  }

  // Weitergeben (Kopieren, Teilen, Als Aufgabe, Claude fragen) – Text aus der Anzeige des Bereichs
  _wg(w, id, titel, bereich = ".abschnitt", kompakt = false) {
    return PebsWeitergeben.knoepfe(this, { id: `${w.id}:${id}`, titel: `${w.titel}: ${titel}`, dom: bereich, quelle: KW_HERKUNFT, tags: ["Einkaufen"] }, { kompakt });
  }

  _badge(w) {
    const akt = this._aktion(w);
    const e = (w.recherche || {}).empfehlung || {};
    if (akt === "gekauft") return `<span class="badge b-gekauft"><ha-icon icon="mdi:check"></ha-icon>Gekauft${(w.gekauft || {}).am ? " " + kwDatum(w.gekauft.am) : ""}</span>`;
    if (akt === "pausiert") return `<span class="badge b-grau"><ha-icon icon="mdi:pause"></ha-icon>Pausiert</span>`;
    if (akt === "ausstehend" && this._laeuft(w)) return `<span class="badge b-rand b-laeuft"><ha-icon icon="mdi:progress-clock"></ha-icon>Recherche läuft</span>`;
    if (akt === "ausstehend" && this._wartet(w)) return `<span class="badge b-rand b-laeuft"><ha-icon icon="mdi:timer-play-outline"></ha-icon>Recherche startet gleich</span>`;
    if (akt === "ausstehend") return `<span class="badge b-rand"><ha-icon icon="mdi:timer-sand"></ha-icon>Recherche folgt</span>`;
    if (akt === "jetzt") return `<span class="badge b-jetzt"><ha-icon icon="mdi:cart-check"></ha-icon>Jetzt kaufen</span>`;
    if (akt === "angebot") return `<span class="badge b-angebot"><ha-icon icon="mdi:calendar-star"></ha-icon>${e.bis ? "Angebot ab " + kwTag(e.bis) : "Angebot abwarten"}</span>`;
    if (akt === "warten") return `<span class="badge b-warten"><ha-icon icon="mdi:timer-sand"></ha-icon>${e.bis ? "Warten bis " + kwTag(e.bis) : "Warten"}</span>`;
    return `<span class="badge b-grau"><ha-icon icon="mdi:help-circle-outline"></ha-icon>Angaben prüfen</span>`;
  }

  _wunschHtml(w) {
    const offen = this._offen.has(w.id);
    const r = w.recherche || null;
    const kat = w.kategorie || (r && r.kategorie) || "";
    const unter = [w.marke || w.hersteller, w.modell, w.modellnummer && w.modellnummer !== w.modell ? w.modellnummer : ""].filter(Boolean).join(" · ");
    const best = this._bester(w);
    const ang = this._angebote(w);
    let preis = "";
    if (w.status === "gekauft") {
      const g = w.gekauft || {};
      preis = `<div class="w-preis">${g.preis !== null && g.preis !== undefined ? kwEur(g.preis) : ""}${g.shop ? " bei " + kwEsc(g.shop) : ""}</div>`;
    } else if (best) {
      const ziel = w.zielpreis;
      const zielTxt = ziel ? ` · Ziel ${kwEur(ziel)}${best.stueck <= ziel ? ' <span class="ok">✓</span>' : ""}` : "";
      const vorsicht = best.vorsicht ? ' <span class="tag t-gelb">Shop mit Vorsicht</span>' : "";
      preis = `<div class="w-preis">ab <b>${kwEur(best.stueck)}</b>${(w.menge || 1) > 1 ? "/Stk" : ""} bei ${kwEsc(best.shop)}${vorsicht}${zielTxt}</div>`;
    } else if (r && w.alternativen && this._bester(w, true)) {
      const v = this._bester(w, true);
      preis = `<div class="w-preis">vergleichbar ab <b>${kwEur(v.stueck)}</b>${(w.menge || 1) > 1 ? "/Stk" : ""} bei ${kwEsc(v.shop)}${v.vorsicht ? ' <span class="tag t-gelb">Shop mit Vorsicht</span>' : ""}</div>`;
    } else if (r && ((r.preise || []).length || (r.angebote || []).length)) {
      preis = `<div class="w-preis dim">nur vergleichbare Artikel gefunden</div>`;
    }
    let hinweis = "";
    if (w.status === "aktiv" && ang.aktuell.length && this._aktion(w) !== "jetzt") {
      const a = ang.aktuell[0];
      hinweis = `<span class="mini m-angebot"><ha-icon icon="mdi:tag-outline"></ha-icon>${kwEsc(a.shop)} ${kwEur(a.preis)}${a.bis ? " bis " + kwTag(a.bis) : ""}</span>`;
    } else if (w.status === "aktiv" && ang.angekuendigt.length) {
      const a = ang.angekuendigt[0];
      hinweis = `<span class="mini m-ankuendigung"><ha-icon icon="mdi:calendar-clock"></ha-icon>${kwEsc(a.shop)} ab ${kwTag(a.von)}: ${kwEur(a.preis)}</span>`;
    }
    let neu = "";
    if (w.status === "aktiv" && r) {
      if (this._laeuft(w)) neu = `<span class="mini m-laeuft"><ha-icon icon="mdi:progress-clock"></ha-icon>wird gerade recherchiert</span>`;
      else if (this._wartet(w)) neu = `<span class="mini m-laeuft"><ha-icon icon="mdi:timer-play-outline"></ha-icon>Recherche startet gleich</span>`;
      else if (w.recherche_angefordert === "voll") neu = `<span class="mini m-grau"><ha-icon icon="mdi:refresh"></ha-icon>wird neu recherchiert</span>`;
    }
    return `<div class="wunsch ${offen ? "offen" : ""} ${this._hervor === w.id ? "hervor" : ""} s-${kwEsc(this._aktion(w))}" data-id="${kwEsc(w.id)}">
      <div class="w-kopf" role="button" tabindex="0" aria-expanded="${offen}" data-a="umschalten" data-id="${kwEsc(w.id)}"${PebsKlappen.kopf(offen)}>
        <div class="w-icon"><ha-icon icon="${KW_ICONS[kat] || "mdi:cart-outline"}"></ha-icon></div>
        <div class="w-haupt">
          <div class="w-titel">${kwEsc(w.titel)}${this._cz(w)}${(w.menge || 1) > 1 ? `<span class="menge">× ${w.menge}</span>` : ""}</div>
          ${unter ? `<div class="w-unter">${kwEsc(unter)}</div>` : ""}
          <div class="w-zeile">${this._badge(w)}${hinweis}${neu}</div>
          ${preis}
        </div>
      </div>
      ${offen ? `${this._detailHtml(w)}${PebsKlappen.fuss(`data-a="umschalten" data-id="${kwEsc(w.id)}"`)}` : ""}
    </div>`;
  }

  _detailHtml(w) {
    const r = w.recherche;
    const teile = [];
    if (w.status === "gekauft") teile.push(this._gekauftHtml(w));
    const lauft = this._laeuft(w);
    const sitzung = lauft && kwUrl((w.sofort || {}).url) ? ` <a href="${kwEsc(kwUrl(w.sofort.url))}" target="_blank" rel="noopener noreferrer">Lauf in Claude ansehen</a>` : "";
    const wann = lauft ? `Die Recherche läuft gerade (gestartet ${kwEsc(kwStand(w.sofort.gestartet))}) – das Ergebnis erscheint in etwa 10–15 Minuten.`
      : this._wartet(w) ? "Die Recherche startet gleich – das Ergebnis erscheint in etwa 10–15 Minuten."
      : `Die Recherche läuft beim nächsten Durchgang (${kwEsc(this._naechsterLauf() || "bald")}).`;
    if (!r) {
      teile.push(`<div class="abschnitt"><div class="hinweisbox"><ha-icon icon="${lauft || this._wartet(w) ? "mdi:progress-clock" : "mdi:timer-sand"}"></ha-icon><div>${wann} Danach stehen hier die beste Kaufzeit, Preise mit Shop-Einschätzung, die Angebots-Wahrscheinlichkeit und alle Angebote.${sitzung}</div></div></div>`);
    } else {
      if (lauft || this._wartet(w)) teile.push(`<div class="abschnitt"><div class="hinweisbox blau"><ha-icon icon="mdi:progress-clock"></ha-icon><div>${wann.replace("Die Recherche", "Die neue Recherche")} Bis dahin siehst du den letzten Stand.${sitzung}</div></div></div>`);
      if (w.status !== "gekauft") teile.push(this._empfehlungHtml(w));
      teile.push(this._saisonHtml(w));
      teile.push(this._preiseHtml(w));
      teile.push(this._wahrscheinlichkeitHtml(w));
      teile.push(this._angeboteHtml(w));
      teile.push(this._verlaufHtml(w));
    }
    teile.push(this._artikelHtml(w));
    if (r && r.quellen && r.quellen.length) {
      teile.push(`<div class="abschnitt"><h4><ha-icon icon="mdi:link-variant"></ha-icon>Quellen</h4><div class="quellen">${r.quellen.map((q) => kwUrl(q.url) ? `<a href="${kwEsc(kwUrl(q.url))}" target="_blank" rel="noopener noreferrer">${kwEsc(q.titel || q.url)}</a>` : "").join("")}</div></div>`);
    }
    teile.push(this._aktionenHtml(w));
    return `<div class="w-detail">${teile.join("")}</div>`;
  }

  _empfehlungHtml(w) {
    const r = w.recherche || {};
    const e = r.empfehlung || {};
    const akt = this._aktion(w);
    const ref = r.referenz || {};
    const refTeile = [];
    if (ref.uvp) refTeile.push("UVP " + kwEur(ref.uvp));
    if (ref.mittel_12m) refTeile.push("Ø 12 Monate " + kwEur(ref.mittel_12m));
    if (ref.tief_12m) refTeile.push("Tiefstpreis " + kwEur(ref.tief_12m) + (ref.tief_datum ? " (" + kwDatum(ref.tief_datum) + ")" : ""));
    const ziel = [];
    if (w.zielpreis) ziel.push("Dein Zielpreis " + kwEur(w.zielpreis) + ((w.menge || 1) > 1 ? "/Stk" : ""));
    if (r.zielpreis_vorschlag && r.zielpreis_vorschlag !== w.zielpreis) ziel.push("Vorschlag " + kwEur(r.zielpreis_vorschlag));
    if (w.spaetestens) ziel.push("spätestens " + kwTag(w.spaetestens) + (kwTageBis(w.spaetestens, kwHeute()) < 0 ? " (vorbei)" : ""));
    const stand = r.stand ? pebsStand(r.stand) + (r.modus === "schnell" ? " (Preise und Angebote geprüft" + (r.voll_stand ? ", volle Recherche " + kwStand(r.voll_stand) : "") + ")" : "") : "";
    const titel = e.titel || { jetzt: "Jetzt kaufen", angebot: "Angebot abwarten", warten: "Warten", unklar: "Angaben prüfen" }[akt] || "";
    return `<div class="abschnitt"><div class="empf e-${kwEsc(akt)}">
      <div class="empf-kopf"><b>${kwEsc(titel)}</b></div>
      ${e.text ? `<div class="empf-text">${kwEsc(e.text).replace(/\n/g, "<br>")}</div>` : (r.zusammenfassung ? `<div class="empf-text">${kwEsc(r.zusammenfassung)}</div>` : "")}
      ${refTeile.length ? `<div class="klein-zeile">${refTeile.join(" · ")}</div>` : ""}
      ${ziel.length ? `<div class="klein-zeile">${ziel.join(" · ")}</div>` : ""}
      ${stand ? `<div class="klein-zeile dim">${kwEsc(stand)}</div>` : ""}
      ${this._wg(w, "empfehlung", `Empfehlung – ${titel}`)}
    </div></div>`;
  }

  _saisonHtml(w) {
    const s = (w.recherche || {}).saison;
    if (!s) return "";
    const idx = s.index;
    const beste = s.beste_monate || [];
    const mon = new Date().getMonth();
    let streifen = "";
    if (idx && idx.length === 12) {
      streifen = `<div class="streifen">${idx.map((v, i) => {
        const diff = Math.round(v - 100);
        let k = "s0";
        if (diff <= -8) k = "s-2"; else if (diff <= -3) k = "s-1"; else if (diff >= 8) k = "s2"; else if (diff >= 3) k = "s1";
        return `<div class="zelle ${k} ${beste.includes(i + 1) ? "beste" : ""} ${i === mon ? "jetzt" : ""}" title="${MONATE[i]}: ${diff > 0 ? "+" : ""}${diff} % zum Jahresmittel">
          <span class="m">${MONATE[i]}</span><span class="v">${diff > 0 ? "+" : diff < 0 ? "−" : "±"}${Math.abs(diff)}</span></div>`;
      }).join("")}</div><div class="legende"><span><i class="lg s-2"></i>günstiger</span><span><i class="lg s0"></i>Ø</span><span><i class="lg s2"></i>teurer</span><span>Werte: % zum Jahresmittel · Rahmen = beste Monate</span></div>`;
    }
    const besteTxt = beste.length ? "Am günstigsten: " + beste.map((m) => MONATE[m - 1]).join(", ") : "";
    return `<div class="abschnitt"><h4><ha-icon icon="mdi:calendar-month-outline"></ha-icon>Beste Kaufzeit im Jahr</h4>
      ${besteTxt ? `<div class="hervorzeile">${kwEsc(besteTxt)}</div>` : ""}
      ${streifen}
      ${s.text ? `<div class="text">${kwEsc(s.text).replace(/\n/g, "<br>")}</div>` : ""}
      ${s.basis ? `<div class="basis">Grundlage: ${kwEsc(s.basis)}</div>` : ""}${this._wg(w, "saison", "Beste Kaufzeit im Jahr", ".abschnitt", true)}</div>`;
  }

  _sicherheitHtml(p) {
    const s = p.sicherheit || "gelb";
    const t = s === "gruen" ? "Sicherer Shop" : "Vorsicht";
    return `<span class="ampel a-${s}" title="${kwEsc(t + (p.grund ? ": " + p.grund : ""))}"></span>`;
  }

  _preiseHtml(w) {
    const r = w.recherche || {};
    const menge = w.menge || 1;
    const preise = (r.preise || []).filter((p) => this._sichtbar(p)).slice().sort((x, y) =>
      ((x.exakt === false) - (y.exakt === false)) || ((x.sicherheit !== "gruen") - (y.sicherheit !== "gruen")) ||
      ((x.preis * menge + (x.versand || 0)) - (y.preis * menge + (y.versand || 0))));
    const gelbAus = this._einst().gelbe_zeigen === false ? (r.preise || []).filter((p) => p.sicherheit === "gelb").length : 0;
    const zeilen = preise.map((p) => {
      const url = kwUrl(p.url);
      const name = url ? `<a href="${kwEsc(url)}" target="_blank" rel="noopener noreferrer">${kwEsc(p.shop)}</a>` : kwEsc(p.shop);
      const versand = p.versand_unbekannt ? "Versand unbekannt" : p.versand ? "+ " + kwEur(p.versand) + " Versand" : "versandkostenfrei";
      const extra = [];
      if (p.exakt === false) extra.push('<span class="tag">vergleichbar</span>');
      if (p.sicherheit === "gelb") extra.push(`<span class="tag t-gelb">${kwEsc(p.grund || "Vorsicht")}</span>`);
      if (p.lieferbar) extra.push(`<span class="dim">${kwEsc(p.lieferbar)}</span>`);
      if (p.hinweis) extra.push(`<span class="dim">${kwEsc(p.hinweis)}</span>`);
      return `<div class="preis-zeile">
        <div class="pz-shop">${this._sicherheitHtml(p)}<div><div class="pz-name">${name}</div>${extra.length ? `<div class="pz-extra">${extra.join(" ")}</div>` : ""}</div></div>
        <div class="pz-preis"><b>${kwEur(menge > 1 ? p.preis * menge + (p.versand || 0) : p.gesamt)}</b><div class="dim">${menge > 1 ? kwEur(p.preis) + "/Stk · " : ""}${versand}</div></div>
      </div>`;
    }).join("");
    const ausg = r.ausgeblendet || [];
    const offen = this._ausgeblendetOffen.has(w.id);
    let fuss = "";
    if (ausg.length) {
      fuss += `<button class="link-knopf" data-a="ausgeblendet" data-id="${kwEsc(w.id)}"${PebsKlappen.kopfKlein(offen)}><ha-icon icon="mdi:shield-alert-outline"></ha-icon>${ausg.length} unsichere${ausg.length === 1 ? "r Shop" : " Shops"} ausgeblendet</button>`;
      if (offen) fuss += `<ul class="ausg">${ausg.map((a) => `<li><b>${kwEsc(a.shop)}</b>: ${kwEsc(a.grund)}</li>`).join("")}</ul>${PebsKlappen.fuss(`data-a="ausgeblendet" data-id="${kwEsc(w.id)}"`)}`;
    }
    if (gelbAus) fuss += `<div class="basis">${gelbAus} Angebot${gelbAus === 1 ? "" : "e"} mit gelber Einschätzung ausgeblendet (Einstellungen).</div>`;
    const stand = r.preise_stand ? `<div class="basis">Preise geprüft ${kwEsc(kwStand(r.preise_stand))}${menge > 1 ? " · Summen für " + menge + " Stück" : ""} · Ampel: <span class="ampel a-gruen"></span> sicher <span class="ampel a-gelb"></span> mit Vorsicht</div>` : "";
    return `<div class="abschnitt"><h4><ha-icon icon="mdi:storefront-outline"></ha-icon>Preise und Anbieter</h4>
      ${zeilen || `<div class="text dim">Keine Preise bei sicheren Shops gefunden.</div>`}
      ${stand}${fuss}${this._wg(w, "preise", "Preise und Anbieter", ".abschnitt", true)}</div>`;
  }

  _wahrscheinlichkeitHtml(w) {
    const p = (w.recherche || {}).wahrscheinlichkeit;
    if (!p) return "";
    const mon = new Date().getMonth();
    let balken = "";
    if (p.monate && p.monate.length === 12) {
      balken = `<div class="balken">${p.monate.map((v, i) => `<div class="bk ${i === mon ? "jetzt" : ""}" title="${MONATE[i]}: ${v} %">
        <div class="bk-saeule"><div class="bk-fuell" style="height:${Math.max(2, Math.min(100, v))}%"></div></div>
        <span class="bk-wert">${v}</span><span class="bk-m">${MONATE[i].slice(0, 1)}</span></div>`).join("")}</div>
        <div class="legende"><span>Wahrscheinlichkeit eines guten Angebots je Monat in %</span></div>`;
    }
    const zahlen = [];
    if (p.tage_30 !== null && p.tage_30 !== undefined) zahlen.push(`<div class="kennzahl"><b>${p.tage_30} %</b><span>in 30 Tagen</span></div>`);
    if (p.tage_90 !== null && p.tage_90 !== undefined) zahlen.push(`<div class="kennzahl"><b>${p.tage_90} %</b><span>in 90 Tagen</span></div>`);
    if (p.rabatt) zahlen.push(`<div class="kennzahl"><b>${kwEsc(p.rabatt)}</b><span>typischer Rabatt</span></div>`);
    return `<div class="abschnitt"><h4><ha-icon icon="mdi:chart-bell-curve-cumulative"></ha-icon>Angebots-Wahrscheinlichkeit</h4>
      ${zahlen.length ? `<div class="kennzahlen">${zahlen.join("")}</div>` : ""}
      ${p.anlaesse && p.anlaesse.length ? `<div class="anlaesse">${p.anlaesse.map((a) => `<span class="tag">${kwEsc(a)}</span>`).join("")}</div>` : ""}
      ${balken}
      ${p.text ? `<div class="text">${kwEsc(p.text).replace(/\n/g, "<br>")}</div>` : ""}
      ${p.basis ? `<div class="basis">Grundlage: ${kwEsc(p.basis)}</div>` : ""}${this._wg(w, "wahrscheinlichkeit", "Angebots-Wahrscheinlichkeit", ".abschnitt", true)}</div>`;
  }

  _angebotKarte(a, art, w) {
    const url = kwUrl(a.url);
    const tags = [];
    if (a.exakt === false) tags.push('<span class="tag">vergleichbar</span>');
    else tags.push('<span class="tag t-gruen">genau dieser Artikel</span>');
    if (a.gut) tags.push('<span class="tag t-gut">gutes Angebot</span>');
    if (a.sicherheit === "gelb") tags.push(`<span class="tag t-gelb">${kwEsc(a.grund || "Vorsicht")}</span>`);
    let zeit = "";
    if (art === "angekuendigt") zeit = "ab " + kwTag(a.von) + (a.bis ? " bis " + kwTag(a.bis) : "");
    else if (a.bis) zeit = "bis " + kwTag(a.bis);
    else if (a.von) zeit = "seit " + kwTag(a.von);
    return `<div class="angebot ${art}">
      <div class="ang-kopf">${this._sicherheitHtml(a)}<b>${kwEsc(a.shop)}</b>${zeit ? `<span class="ang-zeit">${kwEsc(zeit)}</span>` : ""}</div>
      ${a.titel ? `<div class="ang-titel">${kwEsc(a.titel)}</div>` : ""}
      <div class="ang-preis"><b>${kwEur(a.preis)}</b>${a.versand_unbekannt ? '<span class="dim"> + Versand unbekannt</span>' : a.versand ? `<span class="dim"> + ${kwEur(a.versand)} Versand</span>` : ""}</div>
      <div class="ang-tags">${tags.join(" ")}</div>
      ${a.hinweis || (a.gut && a.grund && a.sicherheit !== "gelb") ? `<div class="dim">${kwEsc([a.hinweis, a.sicherheit !== "gelb" ? a.grund : ""].filter(Boolean).join(" · "))}</div>` : ""}
      ${url ? `<a class="ang-link" href="${kwEsc(url)}" target="_blank" rel="noopener noreferrer">Zum Angebot<ha-icon icon="mdi:open-in-new"></ha-icon></a>` : ""}
      ${w ? this._wg(w, `angebot:${a.shop}|${a.preis}|${a.von || ""}|${a.bis || ""}`, `Angebot ${a.shop} ${kwEur(a.preis)}${zeit ? ` (${zeit})` : ""}`, ".angebot", true) : ""}
    </div>`;
  }

  _angeboteHtml(w) {
    const a = this._angebote(w);
    const teile = [];
    if (a.aktuell.length) teile.push(`<div class="unterkopf">Jetzt</div><div class="angebote">${a.aktuell.map((x) => this._angebotKarte(x, "aktuell", w)).join("")}</div>`);
    if (a.angekuendigt.length) teile.push(`<div class="unterkopf">Sicher angekündigt</div><div class="angebote">${a.angekuendigt.map((x) => this._angebotKarte(x, "angekuendigt", w)).join("")}</div>`);
    return `<div class="abschnitt"><h4><ha-icon icon="mdi:tag-multiple-outline"></ha-icon>Angebote</h4>
      ${teile.length ? teile.join("") : `<div class="text dim">Zurzeit keine laufenden oder sicher angekündigten Angebote.</div>`}</div>`;
  }

  _verlaufHtml(w) {
    const v = (w.verlauf || []).filter((x) => typeof x.p === "number");
    if (v.length < 2) return "";
    const pr = v.map((x) => x.p);
    const min = Math.min(...pr);
    const max = Math.max(...pr);
    const spanne = max - min || 1;
    const B = 300;
    const H = 60;
    const punkte = v.map((x, i) => [(i / (v.length - 1)) * B, H - 6 - ((x.p - min) / spanne) * (H - 12)]);
    const pfad = punkte.map((p, i) => (i ? "L" : "M") + p[0].toFixed(1) + " " + p[1].toFixed(1)).join(" ");
    const letzt = punkte[punkte.length - 1];
    return `<div class="abschnitt"><h4><ha-icon icon="mdi:chart-line"></ha-icon>Eigener Preisverlauf</h4>
      <svg class="verlauf" viewBox="0 0 ${B} ${H}" preserveAspectRatio="none" aria-label="Preisverlauf"><path d="${pfad}" fill="none" stroke="var(--primary-color)" stroke-width="2" vector-effect="non-scaling-stroke"/><circle cx="${letzt[0]}" cy="${letzt[1]}" r="3" fill="var(--primary-color)"/></svg>
      <div class="verlauf-achse"><span>${kwDatum(v[0].d)}</span><span>tief ${kwEur(min)} · hoch ${kwEur(max)}</span><span>${kwDatum(v[v.length - 1].d)}</span></div>
      <div class="basis">Günstigster sicherer Preis je Recherche-Tag (pro Stück).</div></div>`;
  }

  _artikelHtml(w) {
    const p = ((w.recherche || {}).produkt) || {};
    const felder = [["Hersteller", "hersteller"], ["Marke", "marke"], ["Modellname", "modell"], ["Modellnummer", "modellnummer"], ["EAN", "ean"]];
    let vorschlag = false;
    const zeilen = felder.map(([name, k]) => {
      const eigen = w[k] || "";
      const vor = p[k] || "";
      if (!eigen && !vor) return "";
      let wert = kwEsc(eigen);
      if (!eigen && vor) { wert = `<span class="vorschlag">${kwEsc(vor)}</span>`; vorschlag = true; }
      else if (vor && vor !== eigen && k === "ean") wert += ` <span class="dim">(gefunden: ${kwEsc(vor)})</span>`;
      if (k === "ean" && eigen && w.ean_auto) wert += ` <span class="dim">(automatisch ermittelt)</span>`;
      return `<div class="feld"><span>${name}</span><span>${wert}</span></div>`;
    }).join("");
    const mehr = [];
    mehr.push(`<div class="feld"><span>Stückzahl</span><span>${w.menge || 1}</span></div>`);
    if (w.zielpreis) mehr.push(`<div class="feld"><span>Zielpreis</span><span>${kwEur(w.zielpreis)}/Stk</span></div>`);
    if (w.spaetestens) mehr.push(`<div class="feld"><span>Spätestens</span><span>${kwDatum(w.spaetestens)}</span></div>`);
    const kat = w.kategorie || (w.recherche || {}).kategorie;
    if (kat) mehr.push(`<div class="feld"><span>Warengruppe</span><span>${kwEsc(kat)}</span></div>`);
    mehr.push(`<div class="feld"><span>Vergleichbare</span><span>${w.alternativen ? "werden auch gezeigt" : "nur genau dieses Modell"}</span></div>`);
    if (kwUrl(w.link)) mehr.push(`<div class="feld"><span>Link</span><span><a href="${kwEsc(kwUrl(w.link))}" target="_blank" rel="noopener noreferrer">${kwEsc(new URL(w.link).hostname)}</a></span></div>`);
    if (w.notiz) mehr.push(`<div class="feld"><span>Notiz</span><span>${kwEsc(w.notiz).replace(/\n/g, "<br>")}</span></div>`);
    if (w.erstellt) mehr.push(`<div class="feld"><span>Eingetragen</span><span>${kwDatum(w.erstellt)}${w.erstellt_von ? " von " + kwEsc(w.erstellt_von) : ""}</span></div>`);
    const name = p.name ? `<div class="hervorzeile">${kwEsc(p.name)}</div>` : "";
    const unsicher = p.name && p.sicher === false ? `<div class="hinweisbox gelb"><ha-icon icon="mdi:help-circle-outline"></ha-icon><div>Artikel nicht eindeutig erkannt${p.hinweis ? ": " + kwEsc(p.hinweis) : ""}. Mit EAN oder Modellnummer wird die Suche genauer.</div></div>` : (p.hinweis ? `<div class="basis">${kwEsc(p.hinweis)}</div>` : "");
    return `<div class="abschnitt"><h4><ha-icon icon="mdi:barcode"></ha-icon>Artikel</h4>${name}${unsicher}
      <div class="felder">${zeilen}${mehr.join("")}</div>
      ${vorschlag && w.status !== "gekauft" ? `<button class="knopf klein" data-a="ids" data-id="${kwEsc(w.id)}"><ha-icon icon="mdi:content-copy"></ha-icon><span>Gefundene Angaben übernehmen</span></button>` : ""}${this._wg(w, "artikel", "Artikel", ".abschnitt", true)}</div>`;
  }

  _gekauftHtml(w) {
    const g = w.gekauft || {};
    const ref = (((w.recherche || {}).referenz) || {}).mittel_12m;
    let spar = "";
    if (g.preis !== null && g.preis !== undefined && ref) {
      const d = ref * (w.menge || 1) - g.preis;
      spar = d > 0.5 ? `<div class="klein-zeile ok">gespart ca. ${kwEur(d)} gegenüber dem Durchschnittspreis</div>` : d < -0.5 ? `<div class="klein-zeile dim">${kwEur(-d)} über dem Durchschnittspreis</div>` : "";
    }
    return `<div class="abschnitt"><div class="empf e-gekauft"><div class="empf-kopf">${this._badge(w)}<b>${g.preis !== null && g.preis !== undefined ? kwEur(g.preis) : ""}${g.shop ? " bei " + kwEsc(g.shop) : ""}</b></div>${spar}</div></div>`;
  }

  _aktionenHtml(w) {
    const id = kwEsc(w.id);
    const k = [];
    if (w.status === "gekauft") {
      k.push(`<button class="knopf" data-a="fortsetzen" data-id="${id}"><ha-icon icon="mdi:cart-arrow-up"></ha-icon><span>Wieder auf die Liste</span></button>`);
    } else {
      k.push(`<button class="knopf" data-a="bearbeiten" data-id="${id}"><ha-icon icon="mdi:pencil-outline"></ha-icon><span>Bearbeiten</span></button>`);
      if (w.status === "aktiv") k.push(`<button class="knopf" data-a="recherche" data-id="${id}" data-pebs-ak data-pebs-ak-text="Wird angefordert …|Angefordert|Nicht angefordert"><ha-icon icon="mdi:refresh"></ha-icon><span>Neu recherchieren</span></button>`);
      k.push(`<button class="knopf gruen" data-a="gekauft" data-id="${id}"><ha-icon icon="mdi:check"></ha-icon><span>Gekauft</span></button>`);
      k.push(w.status === "pausiert"
        ? `<button class="knopf" data-a="fortsetzen" data-id="${id}"><ha-icon icon="mdi:play"></ha-icon><span>Fortsetzen</span></button>`
        : `<button class="knopf" data-a="pausieren" data-id="${id}"><ha-icon icon="mdi:pause"></ha-icon><span>Pausieren</span></button>`);
    }
    k.push(`<button class="knopf warn" data-a="loeschen" data-id="${id}"><ha-icon icon="mdi:delete-outline"></ha-icon><span>Löschen</span></button>`);
    return `<div class="aktionen">${k.join("")}</div>`;
  }

  _papierkorbHtml(w) {
    return `<div class="wunsch pk"><div class="w-kopf statisch"><div class="w-icon"><ha-icon icon="mdi:delete-outline"></ha-icon></div>
      <div class="w-haupt"><div class="w-titel">${kwEsc(w.titel)}</div><div class="w-unter">gelöscht ${kwEsc(kwStand(w.geloescht))}${w.geloescht_von ? " von " + kwEsc(w.geloescht_von) : ""}</div></div>
      <button class="knopf klein" data-a="wiederherstellen" data-id="${kwEsc(w.id)}"><ha-icon icon="mdi:restore"></ha-icon><span>Zurückholen</span></button></div></div>`;
  }

  // ------------------------------------------------------------ Ereignisse
  _finden(id) {
    return ((this._daten && this._daten.wuensche) || []).find((w) => w.id === id);
  }

  _klick(ev) {
    const el = ev.target.closest ? ev.target.closest("[data-a]") : null;
    if (!el) return;
    const a = el.dataset.a;
    const id = el.dataset.id;
    const w = id ? this._finden(id) : null;
    switch (a) {
      case "umschalten":
        if (this._offen.has(id)) this._offen.delete(id); else this._offen.add(id);
        this._zeichnen();
        break;
      case "filter":
        this._filter = el.dataset.f;
        this._zeichnen();
        break;
      case "ausgeblendet":
        if (this._ausgeblendetOffen.has(id)) this._ausgeblendetOffen.delete(id); else this._ausgeblendetOffen.add(id);
        this._zeichnen();
        break;
      case "neu":
        this._formular(null);
        break;
      case "bearbeiten":
        if (w) this._formular(w);
        break;
      case "form-speichern":
        this._sp.speichern(el, () => this._formSpeichern());
        break;
      case "abbrechen":
        this._dialogZu();
        break;
      case "recherche":
        // Animierter Knopf: ⟳ dreht sich, bis die neue Recherche angefordert ist, danach ✓ bzw. ✗
        PebsAktualisieren.anbinden(this.shadowRoot).aktualisieren(el, () => this._recherche(id));
        break;
      case "token-loeschen":
        this._tokenLoeschen();
        break;
      case "pausieren":
        this._ausfuehren("kaufwuensche_aktion", { id, aktion: "pausieren", von: this._von() }, "Pausiert – wird nicht mehr recherchiert.");
        break;
      case "fortsetzen":
        this._ausfuehren("kaufwuensche_aktion", { id, aktion: "aktiv", von: this._von() }, "Wieder aktiv.");
        break;
      case "ids":
        this._ausfuehren("kaufwuensche_aktion", { id, aktion: "ids_uebernehmen", von: this._von() }, "Angaben übernommen.");
        break;
      case "gekauft":
        if (w) this._gekauftDialog(w);
        break;
      case "gekauft-speichern":
        this._sp.speichern(el, () => this._gekauftSpeichern());
        break;
      case "loeschen":
        if (w) this._loeschenDialog(w);
        break;
      case "loeschen-ok":
        this._dialogZu();
        this._offen.delete(id);
        this._ausfuehren("kaufwuensche_loeschen", { id, von: this._von() }, "In den Papierkorb gelegt.");
        break;
      case "wiederherstellen":
        this._ausfuehren("kaufwuensche_wiederherstellen", { id }, "Zurückgeholt.");
        break;
      case "pk-leeren":
        this._ausfuehren("kaufwuensche_papierkorb_leeren", {}, "Papierkorb geleert.");
        break;
      case "einstellungen":
        this._einstellungenDialog();
        break;
      case "einst-speichern":
        this._sp.speichern(el, () => this._einstellungenSpeichern());
        break;
      case "test":
        this._testMeldung();
        break;
      default:
        break;
    }
  }

  _eingabe(ev, change) {
    const t = ev.target;
    if (t.matches && t.matches(".suche input")) {
      if (change) return;
      this._suche = t.value;
      clearTimeout(this._sucheTimer);
      this._sucheTimer = setTimeout(() => this._zeichnen(), 120);
      return;
    }
    if (!this._dialog || this._dialog.art !== "form") return;
    const f = this.shadowRoot.querySelector(".huelle form");
    if (!f) return;
    const name = t.name;
    if (name === "alternativen") this._dialog.altBeruehrt = true;
    if (["modell", "modellnummer", "ean"].includes(name) && !this._dialog.altBeruehrt && !this._dialog.wunsch) {
      f.alternativen.checked = !(f.modell.value.trim() || f.modellnummer.value.trim() || f.ean.value.trim());
    }
    if (name === "ean") {
      const e = t.value.replace(/\D/g, "");
      const hilfe = this.shadowRoot.querySelector(".hilfe-ean");
      if (hilfe) {
        const falsch = e && !kwEanOk(e);
        hilfe.classList.toggle("fehlerhilfe", !!falsch);
        hilfe.textContent = falsch ? "Diese EAN stimmt nicht (Prüfziffer) – bitte prüfen." : this._eanHilfe(false);
      }
    }
  }

  async _recherche(id) {
    const r = await this._ausfuehren("kaufwuensche_aktion", { id, aktion: "recherche", von: this._von() });
    if (r) this._toast(this._sofortText(r.sofort, true), false, 5000);
    return !!r; // für den animierten Knopf
  }

  async _tokenLoeschen() {
    const r = await this._ausfuehren("kaufwuensche_einstellungen", { einstellungen: { sofort_token_loeschen: true } }, "Token entfernt – Sofort-Recherche ist aus.");
    if (r) this._dialogZu();
  }

  // ------------------------------------------------------------ Dialoge
  _dialogAuf(art, html, extra) {
    this._dialog = Object.assign({ art }, extra || {});
    const h = this.shadowRoot.querySelector(".huelle");
    h.innerHTML = `<div class="dialog" role="dialog" aria-modal="true">${html}</div>`;
    h.hidden = false;
    const erstes = h.querySelector("input:not([type=checkbox]), select, textarea");
    if (erstes && window.matchMedia("(pointer: fine)").matches) setTimeout(() => erstes.focus(), 50);
  }

  _dialogZu() {
    this._dialog = null;
    const h = this.shadowRoot.querySelector(".huelle");
    h.hidden = true;
    h.innerHTML = "";
  }

  _formular(w) {
    const x = w || { menge: 1, alternativen: true };
    const gruppen = (this._daten && this._daten.warengruppen) || Object.keys(KW_ICONS);
    const f = (name, label, wert, attr, hilfe, klasse) => `<label class="f ${klasse || ""}"><span>${label}</span><input name="${name}" value="${kwEsc(wert ?? "")}" ${attr || ""}>${hilfe ? `<small class="${name === "ean" ? "hilfe-ean" : ""}">${hilfe}</small>` : ""}</label>`;
    this._dialogAuf("form", `<form onsubmit="return false" novalidate>
      <h3>${w ? "Kaufwunsch bearbeiten" : "Neuer Kaufwunsch"}</h3>
      ${f("titel", "Bezeichnung *", x.titel, 'required maxlength="120" placeholder="z. B. Akku-Bohrschrauber" autocomplete="off"')}
      <div class="zwei">${f("hersteller", "Hersteller", x.hersteller, 'maxlength="80" autocomplete="off"')}${f("marke", "Marke", x.marke, 'maxlength="80" autocomplete="off"')}</div>
      <div class="zwei">${f("modell", "Modellname", x.modell, 'maxlength="120" autocomplete="off"')}${f("modellnummer", "Modellnummer (Hersteller)", x.modellnummer, 'maxlength="80" autocomplete="off"')}</div>
      ${f("ean", "EAN / GTIN", x.ean, 'inputmode="numeric" maxlength="20" autocomplete="off"', this._eanHilfe(!!(w && w.ean_auto && w.ean)))}
      <div class="zwei">${f("menge", "Stückzahl", x.menge || 1, 'type="number" min="1" max="9999" step="1" inputmode="numeric"')}${f("zielpreis", "Zielpreis pro Stück (€)", x.zielpreis ?? "", 'type="number" min="0" step="0.01" inputmode="decimal" placeholder="optional"', "Ab diesem Preis kommt eine Meldung. Leer = es wird einer vorgeschlagen.")}</div>
      <div class="zwei">${f("spaetestens", "Spätestens bis", x.spaetestens || "", 'type="date"', "Optional – dann wird nicht länger gewartet.")}
        <label class="f"><span>Warengruppe</span><select data-pebs-az name="kategorie"><option value="">automatisch</option>${gruppen.map((g) => `<option ${x.kategorie === g ? "selected" : ""}>${kwEsc(g)}</option>`).join("")}</select></label></div>
      <label class="check"><input type="checkbox" name="alternativen" ${x.alternativen ? "checked" : ""}><span>Auch vergleichbare Artikel zeigen <small>(z. B. Eigenmarken von Aldi oder Lidl)</small></span></label>
      ${f("link", "Link zum Produkt", x.link, 'type="url" maxlength="800" placeholder="optional" autocomplete="off"')}
      <label class="f"><span>Notiz</span><textarea name="notiz" rows="2" maxlength="1000">${kwEsc(x.notiz || "")}</textarea></label>
      <div class="fehlertext" hidden></div>
      <div class="dialog-knoepfe"><button type="button" class="knopf" data-a="abbrechen">Abbrechen</button><button type="button" class="knopf haupt" data-a="form-speichern"><ha-icon icon="mdi:content-save-outline"></ha-icon><span>Speichern</span></button></div>
    </form>`, { wunsch: w ? w.id : null, altBeruehrt: !!w });
  }

  _eanHilfe(auto) {
    return auto
      ? "Automatisch ermittelt – bei Bedarf ändern. Ändert sich das Modell, wird sie neu gesucht."
      : "13 Ziffern unter dem Strichcode. Leer lassen geht auch – die Recherche trägt sie ein, wenn sie eindeutig ist.";
  }

  // Ergebnis für die Rückmeldung am Knopf: true = gespeichert, false = nicht (Grund im Dialog bzw. als Meldung)
  async _formSpeichern() {
    const f = this.shadowRoot.querySelector(".huelle form");
    if (!f) return null;
    const fehler = f.querySelector(".fehlertext");
    const titel = f.titel.value.trim();
    if (!titel) {
      fehler.textContent = "Bitte eine Bezeichnung eingeben.";
      fehler.hidden = false;
      f.titel.focus();
      return false;
    }
    const link = f.link.value.trim();
    if (link && !kwUrl(link)) {
      fehler.textContent = "Der Link muss mit http:// oder https:// beginnen.";
      fehler.hidden = false;
      f.link.focus();
      return false;
    }
    const wunsch = {
      titel, hersteller: f.hersteller.value, marke: f.marke.value, modell: f.modell.value, modellnummer: f.modellnummer.value,
      ean: f.ean.value, menge: f.menge.value || 1, zielpreis: f.zielpreis.value === "" ? null : f.zielpreis.value,
      spaetestens: f.spaetestens.value || null, kategorie: f.kategorie.value, alternativen: f.alternativen.checked,
      link, notiz: f.notiz.value,
    };
    if (this._dialog.wunsch) wunsch.id = this._dialog.wunsch;
    const knopf = f.querySelector('[data-a="form-speichern"]');
    knopf.disabled = true;
    const neu = !wunsch.id;
    const r = await this._ausfuehren("kaufwuensche_speichern", { wunsch, von: this._von() });
    knopf.disabled = false;
    if (r) {
      if (!(r.hinweise && r.hinweise.length)) {
        if (r.sofort === "geplant") this._toast(neu ? this._sofortText("geplant", false) : "Gespeichert – wird gleich neu recherchiert.", false, 5000);
        else this._toast(neu ? this._sofortText("", false) : "Gespeichert.");
      }
      this._dialogZu();
      if (r.wunsch && r.wunsch.id && neu) {
        this._filter = "aktiv";
        this._hervorheben(r.wunsch.id);
      }
      return true;
    }
    return false;
  }

  _hervorheben(id) {
    this._hervor = id;
    this._scrollZu = id;
    clearTimeout(this._hervorTimer);
    this._hervorTimer = setTimeout(() => {
      this._hervor = "";
      const el = this.shadowRoot.querySelector(".wunsch.hervor");
      if (el) el.classList.remove("hervor");
    }, 3500);
  }

  _gekauftDialog(w) {
    const b = this._bester(w);
    const heute = kwHeute();
    this._dialogAuf("gekauft", `<form onsubmit="return false">
      <h3>„${kwEsc(w.titel)}“ gekauft</h3>
      <div class="zwei"><label class="f"><span>Bezahlt gesamt (€)</span><input name="preis" type="number" min="0" step="0.01" inputmode="decimal" value="${b ? b.summe : ""}"><small>inkl. Versand${(w.menge || 1) > 1 ? ", für " + w.menge + " Stück" : ""}</small></label>
      <label class="f"><span>Wo gekauft</span><input name="shop" maxlength="60" value="${kwEsc(b ? b.shop : "")}"></label></div>
      <label class="f"><span>Kaufdatum</span><input name="datum" type="date" value="${heute}"></label>
      <div class="dialog-knoepfe"><button type="button" class="knopf" data-a="abbrechen">Abbrechen</button><button type="button" class="knopf haupt gruen" data-a="gekauft-speichern"><ha-icon icon="mdi:check"></ha-icon><span>Als gekauft markieren</span></button></div>
    </form>`, { wunsch: w.id });
  }

  async _gekauftSpeichern() {
    const f = this.shadowRoot.querySelector(".huelle form");
    if (!f) return null;
    const id = this._dialog.wunsch;
    const r = await this._ausfuehren("kaufwuensche_aktion", { id, aktion: "gekauft", preis: f.preis.value === "" ? null : Number(f.preis.value), shop: f.shop.value, datum: f.datum.value, von: this._von() }, "Als gekauft markiert.");
    if (r) { this._dialogZu(); this._offen.delete(id); }
    return !!r;
  }

  _loeschenDialog(w) {
    this._dialogAuf("loeschen", `<h3>Löschen?</h3><p>„${kwEsc(w.titel)}“ kommt in den Papierkorb und lässt sich 30 Tage lang zurückholen.</p>
      <div class="dialog-knoepfe"><button type="button" class="knopf" data-a="abbrechen">Abbrechen</button><button type="button" class="knopf haupt rot" data-a="loeschen-ok" data-id="${kwEsc(w.id)}"><ha-icon icon="mdi:delete-outline"></ha-icon><span>Löschen</span></button></div>`);
  }

  // ab 1.16.0: Die Einstellungen sind kein Fenster mehr, sondern der blaue Bereich hinter dem Zahnrad über der Karte
  _einstellungenDialog() { PebsLeiste.oeffnen(this, "einst", true); }

  pebsEinstellungenPlatz() { return PebsLeiste.platz(this); }
  get pebsVersion() { return KW_VERSION; } // steht rechts in der Kopfzeile des grünen und des blauen Bereichs

  /* Zeile mit Fragezeichen und Zahnrad über der Karte (Baustein PebsLeiste) */
  _plZeichnen() {
    PebsLeiste.zeichnen(this, {
      hilfe: () => [["Zur Liste", this._hilfeListe()], ["Allgemein", this._hilfeAllgemein()]],
      einst: this._daten ? () => `<div class="dialog">${this._einstellungenHtml()}</div>` : undefined,
      schonen: true,
      neu: () => this._plZeichnen(),
    });
  }

  _einstellungenHtml() {
    const e = this._einst();
    const mb = e.melden_bei || {};
    const dienste = Object.keys((this._hass.services && this._hass.services.notify) || {}).filter((s) => s.startsWith("mobile_app_")).sort();
    (e.geraete || []).forEach((g) => { if (!dienste.includes(g)) dienste.push(g); });
    const geraete = dienste.length
      ? dienste.map((s) => `<label class="check"><input type="checkbox" name="geraet" value="${kwEsc(s)}" ${(e.geraete || []).includes(s) ? "checked" : ""}><span>${kwEsc(s.replace(/^mobile_app_/, "").replace(/_/g, " "))}</span></label>`).join("")
      : `<div class="dim">Keine Handys mit der Home-Assistant-App gefunden.</div>`;
    return `<form onsubmit="return false" data-einst="1">
      <label class="f"><span>Ausgeschlossene Shops</span><input name="ausgeschlossen" value="${kwEsc((e.ausgeschlossen || []).join(", "))}"><small>Mit Komma getrennt. Diese Shops tauchen nirgends auf – auch nicht in Quellen.</small></label>
      <label class="check"><input type="checkbox" name="gelbe_zeigen" ${e.gelbe_zeigen !== false ? "checked" : ""}><span>Shops mit gelber Einschätzung zeigen <small>(z. B. Marktplatzhändler mit wenig Bewertungen oder Versand aus Übersee – immer mit Warnhinweis). Rote Shops werden nie gezeigt.</small></span></label>
      <label class="f"><span>Region für Prospekte</span><input name="region" maxlength="120" value="${kwEsc(e.region || "")}"><small>Für regionale Angebote (Aldi Süd/Nord, Kaufland, Baumärkte).</small></label>
      <h4>Meldungen</h4>
      <label class="check"><input type="checkbox" name="melden" ${e.melden !== false ? "checked" : ""}><span>Meldungen schicken</span></label>
      <div class="gruppe"><div class="gruppe-titel">An diese Handys</div>${geraete}</div>
      <div class="gruppe"><div class="gruppe-titel">Melden bei</div>${KW_MELDEARTEN.map(([k, name]) => `<label class="check"><input type="checkbox" name="mb_${k}" ${mb[k] !== false ? "checked" : ""}><span>${name}</span></label>`).join("")}</div>
      <label class="check"><input type="checkbox" name="whatsapp" ${e.whatsapp ? "checked" : ""}><span>Zusätzlich per WhatsApp</span></label>
      <label class="f"><span>WhatsApp-Nummer</span><input name="whatsapp_nummer" inputmode="tel" value="${kwEsc(e.whatsapp_nummer || "")}" placeholder="z. B. 0176 …"><small>Mit deiner eigenen Nummer landen Meldungen ohne Ton in „Notiz an mich“.</small></label>
      <label class="f"><span>Gekaufte behalten (Tage)</span><input name="gekaufte_behalten_tage" type="number" min="7" max="3650" value="${kwEsc(e.gekaufte_behalten_tage || 365)}"></label>
      ${this._sofortEinstHtml(e)}
      <div class="basis">${this._rechercheText()}${this._sofort().aktiv ? ", dazu sofort bei Bedarf" : ""}.</div>
      <div class="dialog-knoepfe"><button type="button" class="knopf" data-a="test"><ha-icon icon="mdi:bell-ring-outline"></ha-icon><span>Testmeldung</span></button><span class="platz"></span><button type="button" class="knopf haupt" data-a="einst-speichern"><span>Speichern</span></button></div>
    </form>`;
  }

  _rechercheText() {
    const zeiten = (this._daten && this._daten.recherche_zeiten) || [];
    const aufgabe = "geplante Aufgabe „Kaufwünsche-Recherche“ in Claude";
    return zeiten.length ? `Recherche: täglich ${kwEsc(zeiten.join(" und "))} Uhr (${aufgabe})` : `Recherche: ${aufgabe}`;
  }

  _sofortEinstHtml(e) {
    const so = this._sofort();
    let status;
    if (!so.aktiv && so.token) {
      status = `<div class="sofort-status"><ha-icon icon="mdi:flash-off"></ha-icon><div><b>Aus</b> – Token gespeichert${so.gesetzt ? " am " + kwEsc(kwDatum(so.gesetzt)) : ""}, aber die Adresse der geplanten Aufgabe fehlt.</div></div>`;
    } else if (so.aktiv) {
      const t = ["<b>An</b> – Token gespeichert" + (so.gesetzt ? " am " + kwEsc(kwDatum(so.gesetzt)) : "")];
      if (so.letzter_start) t.push("letzter Start " + kwEsc(kwStand(so.letzter_start)));
      status = `<div class="sofort-status an"><ha-icon icon="mdi:flash"></ha-icon><div>${t.join(" · ")}${so.fehler ? `<div class="rot-text">${kwEsc(so.fehler)}</div>` : ""}</div></div>`;
    } else {
      status = `<div class="sofort-status"><ha-icon icon="mdi:flash-off"></ha-icon><div><b>Aus</b> – ohne Token wird nur zu den festen Zeiten recherchiert.</div></div>`;
    }
    return `<h4>Sofort-Recherche</h4>${status}
      <label class="f"><span>API-Token der geplanten Aufgabe</span><input name="sofort_token" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="${so.aktiv || so.token ? "gespeichert – zum Ersetzen neuen Token einfügen" : "sk-ant-oat01-…"}">
        <small>Erzeugen in claude.ai/code/routines → „Kaufwünsche-Recherche“ → Bearbeiten → bei „Trigger“ auf + → API → Token erzeugen. Er wird dort nur einmal angezeigt und bleibt nur hier in Home Assistant gespeichert. Jeder Sofort-Lauf zählt zum Claude-Kontingent; höchstens ${kwEsc(so.max_stunde || 10)} Starts pro Stunde.</small></label>
      <label class="check"><input type="checkbox" name="sofort_neue" ${e.sofort_neue !== false ? "checked" : ""}><span>Neue Wünsche und geänderte Bezeichnung oder Modellangaben sofort recherchieren <small>(sonst nur mit „Neu recherchieren“)</small></span></label>
      <label class="f"><span>Adresse der geplanten Aufgabe</span><input name="sofort_url" value="${kwEsc(so.url || so.standard_url || "")}" placeholder="https://api.anthropic.com/v1/claude_code/routines/trig_…/fire" autocomplete="off" autocapitalize="off" spellcheck="false"><small>Wird beim Erzeugen des Tokens angezeigt; die Kennung trig_… allein reicht auch. Nur ändern, wenn die Aufgabe neu angelegt wurde.</small></label>
      ${so.aktiv || so.token ? `<button type="button" class="knopf klein warn" data-a="token-loeschen"><ha-icon icon="mdi:key-remove"></ha-icon><span>Token entfernen</span></button>` : ""}`;
  }

  _einstellungenLesen() {
    const f = this.shadowRoot.querySelector('#pl-einst-inhalt form[data-einst]');
    const mb = {};
    KW_MELDEARTEN.forEach(([k]) => { mb[k] = f["mb_" + k].checked; });
    const e = {
      ausgeschlossen: f.ausgeschlossen.value, gelbe_zeigen: f.gelbe_zeigen.checked, region: f.region.value,
      melden: f.melden.checked, geraete: Array.from(f.querySelectorAll('input[name="geraet"]:checked')).map((x) => x.value),
      melden_bei: mb, whatsapp: f.whatsapp.checked, whatsapp_nummer: f.whatsapp_nummer.value,
      gekaufte_behalten_tage: f.gekaufte_behalten_tage.value,
      sofort_neue: f.sofort_neue.checked, sofort_url: f.sofort_url.value,
    };
    const token = f.sofort_token.value.trim();
    if (token) e.sofort_token = token;
    return e;
  }

  async _einstellungenSpeichern() {
    const e = this._einstellungenLesen();
    const mitToken = !!e.sofort_token;
    if (!(await this._tokenVorab(e))) return false;
    const r = await this._ausfuehren("kaufwuensche_einstellungen", { einstellungen: e }, mitToken ? "Gespeichert – die Sofort-Recherche ist an." : "Einstellungen gespeichert.");
    if (!r) return false;
    if (mitToken && r.sofort && !r.sofort.aktiv) this._toast("Token gespeichert – es fehlt noch die Adresse der geplanten Aufgabe.", true, 6000);
    this._dialogZu();
    return true;
  }

  // Bei der Integration geht ein neuer Token vorab verschlüsselt raus – nie mit den Einstellungen.
  // Der Einmalschlüssel kommt nur als Dienst-Antwort zurück, die Home Assistant nicht aufzeichnet.
  async _tokenVorab(e) {
    if (!e.sofort_token || !this._integration()) return true;
    const token = e.sofort_token;
    delete e.sofort_token;
    if (!KW_TOKEN_RE.test(token)) {
      this._toast("Der Token sieht nicht richtig aus – er beginnt mit „sk-ant-“ und enthält nur Buchstaben, Ziffern, - und _.", true, 6000);
      return false;
    }
    try {
      const prep = await this._dienst("schluessel_vorbereiten", {});
      const pad = kwB64dec(prep && prep.schluessel);
      const raw = new TextEncoder().encode(token);
      if (!prep || !prep.id || pad.length < raw.length) throw new Error("Vorbereitung fehlgeschlagen");
      const r = await this._dienst("schluessel_setzen", { id: prep.id, wert: kwB64enc(raw.map((b, i) => b ^ pad[i])) });
      if (!r || !r.ok) throw new Error((r && r.fehler) || "nicht gespeichert");
      return true;
    } catch (err) {
      this._toast("Token nicht gespeichert: " + (err && err.message ? err.message : err), true, 6000);
      return false;
    }
  }

  async _testMeldung() {
    const e = this._einstellungenLesen();
    if (!(await this._tokenVorab(e))) return;
    const r = await this._ausfuehren("kaufwuensche_einstellungen", { einstellungen: e });
    if (!r) return;
    try {
      const t = await this._dienst("kaufwuensche_test", {});
      if (t && t.ok) this._toast("Testmeldung verschickt (" + t.gesendet_an + (t.gesendet_an === 1 ? " Weg" : " Wege") + ").");
      else this._toast((t && t.fehler) || "Testmeldung ging nicht raus.", true);
    } catch (err) {
      this._toast("Fehler: " + (err && err.message ? err.message : err), true);
    }
  }

  _toast(text, fehler, dauer) {
    const t = this.shadowRoot && this.shadowRoot.querySelector(".toast");
    if (!t) return;
    t.textContent = text;
    t.classList.toggle("rot", !!fehler);
    t.hidden = false;
    clearTimeout(this._toastTimer);
    this._toastTimer = setTimeout(() => { t.hidden = true; }, dauer || (fehler ? 6000 : 3500));
  }

  // ------------------------------------------------------------ Stil
  _stil() {
    return `
    :host { display: block; --kw-gruen: var(--success-color, #43a047); --kw-gelb: var(--warning-color, #fb8c00); --kw-rot: var(--error-color, #db4437); --kw-blau: var(--info-color, #039be5); --kw-rand: var(--divider-color, rgba(127,127,127,.25)); --kw-weich: var(--secondary-background-color, rgba(127,127,127,.08)); }
    ha-card { background: none; box-shadow: none; border: none; }
    .rahmen { padding: 12px 12px 80px; box-sizing: border-box; }
    ha-icon { --mdc-icon-size: 18px; flex: none; }
    button { font: inherit; color: inherit; }
    a { color: var(--primary-color); text-decoration: none; }
    a:hover { text-decoration: underline; }
    .kopf { display: flex; align-items: center; justify-content: space-between; margin: 4px 2px 2px; }
    .kopf-titel { display: flex; align-items: center; gap: 8px; font-size: 22px; font-weight: 500; }
    .kopf-titel ha-icon { --mdc-icon-size: 26px; color: var(--primary-color); }
    .rund { border: none; background: none; width: 40px; height: 40px; border-radius: 50%; display: grid; place-items: center; cursor: pointer; color: var(--secondary-text-color); }
    .rund:hover { background: var(--kw-weich); }
    .rund ha-icon { --mdc-icon-size: 22px; }
    .info { margin: 0 2px 10px; color: var(--secondary-text-color); font-size: 14px; line-height: 1.45; }
    .info-zeile { color: var(--primary-text-color); }
    .t-jetzt { color: var(--kw-gruen); }
    .warnzeile { display: flex; gap: 6px; align-items: flex-start; color: var(--kw-rot); margin-top: 4px; }
    .werkzeug { display: flex; gap: 8px; margin-bottom: 10px; }
    .suche { flex: 1; display: flex; align-items: center; gap: 6px; padding: 0 10px; border: 1px solid var(--kw-rand); border-radius: 10px; background: var(--card-background-color); min-height: 40px; }
    .suche ha-icon { color: var(--secondary-text-color); }
    .suche input { flex: 1; border: none; outline: none; background: none; color: var(--primary-text-color); font: inherit; font-size: 15px; min-width: 0; padding: 8px 0; }
    .knopf { display: inline-flex; align-items: center; justify-content: center; gap: 6px; padding: 8px 14px; min-height: 40px; border-radius: 10px; border: 1px solid var(--kw-rand); background: var(--card-background-color); cursor: pointer; font-size: 14px; white-space: nowrap; }
    .knopf:hover { background: var(--kw-weich); }
    .knopf:disabled { opacity: .5; cursor: default; }
    .knopf.haupt { background: var(--primary-color); color: var(--text-primary-color, #fff); border-color: transparent; }
    .knopf.haupt:hover { filter: brightness(1.08); }
    .knopf.gruen { color: var(--kw-gruen); border-color: color-mix(in srgb, var(--kw-gruen) 45%, transparent); }
    .knopf.haupt.gruen { background: var(--kw-gruen); color: #fff; }
    .knopf.warn { color: var(--kw-rot); }
    .knopf.haupt.rot { background: var(--kw-rot); color: #fff; }
    .knopf.klein { min-height: 32px; padding: 4px 10px; font-size: 13px; }
    .chips { display: flex; gap: 8px; overflow-x: auto; padding: 2px 2px 10px; scrollbar-width: none; }
    .chips::-webkit-scrollbar { display: none; }
    .chip { flex: none; display: inline-flex; align-items: center; gap: 6px; border: 1px solid var(--kw-rand); background: var(--card-background-color); border-radius: 18px; padding: 6px 12px; cursor: pointer; font-size: 14px; }
    .chip.an { background: var(--primary-color); color: var(--text-primary-color, #fff); border-color: transparent; }
    .chip .zahl { font-size: 12px; opacity: .8; }
    .leer { text-align: center; color: var(--secondary-text-color); padding: 32px 16px; }
    .leer.gross { display: flex; flex-direction: column; align-items: center; gap: 14px; line-height: 1.5; max-width: 520px; margin: 0 auto; }
    .leer.gross ha-icon { --mdc-icon-size: 48px; color: var(--primary-color); opacity: .7; }
    .leer.gross b { color: var(--primary-text-color); }
    .leer.fehler { color: var(--kw-rot); display: flex; gap: 8px; justify-content: center; }
    .wunsch { background: var(--card-background-color, #fff); border: 1px solid var(--kw-rand); border-radius: 14px; margin-bottom: 10px; overflow: hidden; transition: box-shadow .3s; }
    .wunsch.hervor { box-shadow: 0 0 0 3px var(--primary-color); }
    .w-kopf { display: flex; gap: 12px; padding: 12px; cursor: pointer; align-items: flex-start; outline: none; }
    .w-kopf:focus-visible { background: var(--kw-weich); }
    .w-kopf.statisch { cursor: default; align-items: center; }
    .w-icon { width: 38px; height: 38px; border-radius: 10px; background: var(--kw-weich); display: grid; place-items: center; flex: none; color: var(--secondary-text-color); }
    .w-icon ha-icon { --mdc-icon-size: 22px; }
    .s-jetzt .w-icon { background: color-mix(in srgb, var(--kw-gruen) 16%, transparent); color: var(--kw-gruen); }
    .s-angebot .w-icon { background: color-mix(in srgb, var(--kw-blau) 16%, transparent); color: var(--kw-blau); }
    .s-warten .w-icon { background: color-mix(in srgb, var(--kw-gelb) 16%, transparent); color: var(--kw-gelb); }
    .w-haupt { flex: 1; min-width: 0; }
    .w-titel { font-size: 16px; font-weight: 500; line-height: 1.3; overflow-wrap: anywhere; }
    .menge { margin-left: 8px; font-size: 13px; font-weight: 400; color: var(--secondary-text-color); white-space: nowrap; }
    .w-unter { font-size: 13px; color: var(--secondary-text-color); margin-top: 1px; overflow-wrap: anywhere; }
    .w-zeile { display: flex; flex-wrap: wrap; gap: 6px; margin-top: 6px; }
    .w-preis { font-size: 14px; margin-top: 6px; color: var(--primary-text-color); }
    .w-preis .ok, .ok { color: var(--kw-gruen); }
    .badge { display: inline-flex; align-items: center; gap: 4px; font-size: 12.5px; font-weight: 500; padding: 3px 9px 3px 7px; border-radius: 12px; white-space: nowrap; }
    .badge ha-icon { --mdc-icon-size: 15px; }
    .b-jetzt { background: var(--kw-gruen); color: #fff; }
    .b-angebot { background: var(--kw-blau); color: #fff; }
    .b-warten { background: color-mix(in srgb, var(--kw-gelb) 22%, transparent); color: var(--primary-text-color); }
    .b-warten ha-icon { color: var(--kw-gelb); }
    .b-gekauft { background: color-mix(in srgb, var(--kw-gruen) 18%, transparent); color: var(--primary-text-color); }
    .b-gekauft ha-icon { color: var(--kw-gruen); }
    .b-grau { background: var(--kw-weich); color: var(--secondary-text-color); }
    .b-rand { border: 1px dashed var(--kw-rand); color: var(--secondary-text-color); }
    .mini { display: inline-flex; align-items: center; gap: 4px; font-size: 12.5px; padding: 3px 8px; border-radius: 12px; background: var(--kw-weich); white-space: nowrap; max-width: 100%; overflow: hidden; text-overflow: ellipsis; }
    .mini ha-icon { --mdc-icon-size: 15px; }
    .m-angebot ha-icon { color: var(--kw-gruen); }
    .m-ankuendigung ha-icon { color: var(--kw-blau); }
    .m-grau { color: var(--secondary-text-color); }
    .w-detail { border-top: 1px solid var(--kw-rand); padding: 4px 12px 12px; }
    .abschnitt { padding: 12px 0; border-bottom: 1px solid var(--kw-rand); }
    .abschnitt:last-of-type { border-bottom: none; }
    h4 { display: flex; align-items: center; gap: 6px; margin: 0 0 8px; font-size: 14px; font-weight: 600; color: var(--secondary-text-color); text-transform: uppercase; letter-spacing: .03em; }
    h4 ha-icon { --mdc-icon-size: 17px; }
    .unterkopf { font-size: 13px; font-weight: 600; margin: 4px 0 6px; }
    .text { font-size: 14px; line-height: 1.5; margin-top: 8px; }
    .basis { font-size: 12.5px; color: var(--secondary-text-color); margin-top: 6px; line-height: 1.4; }
    .dim { color: var(--secondary-text-color); font-size: 12.5px; }
    .klein-zeile { font-size: 13px; margin-top: 6px; line-height: 1.4; }
    .hervorzeile { font-size: 15px; font-weight: 500; margin-bottom: 8px; }
    .empf { border-left: 4px solid var(--kw-rand); background: var(--kw-weich); border-radius: 8px; padding: 10px 12px; }
    .empf.e-jetzt { border-color: var(--kw-gruen); }
    .empf.e-angebot { border-color: var(--kw-blau); }
    .empf.e-warten { border-color: var(--kw-gelb); }
    .empf.e-gekauft { border-color: var(--kw-gruen); }
    .empf-kopf { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; font-size: 16px; }
    .empf-text { font-size: 14px; line-height: 1.5; margin-top: 8px; }
    .streifen { display: grid; grid-template-columns: repeat(12, 1fr); gap: 3px; }
    .zelle { border-radius: 6px; padding: 6px 0 5px; text-align: center; display: flex; flex-direction: column; gap: 2px; border: 2px solid transparent; min-width: 0; }
    .zelle .m { font-size: 11px; opacity: .85; }
    .zelle .v { font-size: 12px; font-weight: 600; }
    .zelle.beste { border-color: var(--primary-text-color); }
    .zelle.jetzt .m { text-decoration: underline; font-weight: 700; }
    .s-2 { background: #1b5e20; color: #fff; }
    .s-1 { background: #43a047; color: #fff; }
    .s0 { background: var(--kw-weich); color: var(--primary-text-color); }
    .s1 { background: #fb8c00; color: #1a1a1a; }
    .s2 { background: #c62828; color: #fff; }
    .legende { display: flex; flex-wrap: wrap; gap: 10px; font-size: 12px; color: var(--secondary-text-color); margin-top: 6px; }
    .legende span { display: inline-flex; align-items: center; gap: 4px; }
    .lg { display: inline-block; width: 12px; height: 12px; border-radius: 3px; }
    .preis-zeile { display: flex; justify-content: space-between; gap: 10px; padding: 8px 0; border-bottom: 1px dashed var(--kw-rand); }
    .preis-zeile:last-of-type { border-bottom: none; }
    .pz-shop { display: flex; gap: 8px; align-items: flex-start; min-width: 0; }
    .pz-name { font-size: 15px; font-weight: 500; overflow-wrap: anywhere; }
    .pz-extra { display: flex; flex-wrap: wrap; gap: 4px 6px; margin-top: 3px; align-items: center; }
    .pz-preis { text-align: right; white-space: nowrap; font-size: 15px; }
    .ampel { display: inline-block; width: 11px; height: 11px; border-radius: 50%; flex: none; margin-top: 5px; vertical-align: middle; }
    .basis .ampel { margin: 0 2px 0 6px; width: 9px; height: 9px; }
    .a-gruen { background: var(--kw-gruen); }
    .a-gelb { background: var(--kw-gelb); }
    .tag { display: inline-block; font-size: 12px; padding: 2px 8px; border-radius: 10px; background: var(--kw-weich); color: var(--secondary-text-color); }
    .t-gelb { background: color-mix(in srgb, var(--kw-gelb) 20%, transparent); color: var(--primary-text-color); }
    .t-gruen { background: color-mix(in srgb, var(--kw-gruen) 15%, transparent); color: var(--primary-text-color); }
    .t-gut { background: var(--kw-gruen); color: #fff; }
    .link-knopf { display: inline-flex; align-items: center; gap: 4px; border: none; background: none; padding: 6px 0 0; color: var(--secondary-text-color); cursor: pointer; font-size: 13px; }
    .ausg { margin: 6px 0 0; padding-left: 20px; font-size: 13px; color: var(--secondary-text-color); line-height: 1.5; }
    .kennzahlen { display: flex; flex-wrap: wrap; gap: 8px; margin-bottom: 8px; }
    .kennzahl { flex: 1 1 90px; background: var(--kw-weich); border-radius: 10px; padding: 8px 10px; display: flex; flex-direction: column; }
    .kennzahl b { font-size: 20px; font-weight: 600; }
    .kennzahl span { font-size: 12px; color: var(--secondary-text-color); }
    .anlaesse { display: flex; flex-wrap: wrap; gap: 6px; margin-bottom: 10px; }
    .balken { display: grid; grid-template-columns: repeat(12, 1fr); gap: 3px; align-items: end; }
    .bk { display: flex; flex-direction: column; align-items: center; gap: 2px; min-width: 0; }
    .bk-saeule { width: 100%; height: 64px; background: var(--kw-weich); border-radius: 4px; display: flex; align-items: flex-end; overflow: hidden; }
    .bk-fuell { width: 100%; background: color-mix(in srgb, var(--kw-blau) 75%, transparent); border-radius: 4px 4px 0 0; }
    .bk.jetzt .bk-fuell { background: var(--primary-color); }
    .bk-wert { font-size: 10.5px; color: var(--secondary-text-color); }
    .bk-m { font-size: 11px; }
    .bk.jetzt .bk-m { font-weight: 700; text-decoration: underline; }
    .angebote { display: grid; grid-template-columns: repeat(auto-fill, minmax(230px, 1fr)); gap: 8px; margin-bottom: 8px; }
    .angebot { border: 1px solid var(--kw-rand); border-radius: 10px; padding: 10px; display: flex; flex-direction: column; gap: 4px; }
    .angebot.aktuell { border-color: color-mix(in srgb, var(--kw-gruen) 55%, transparent); }
    .angebot.angekuendigt { border-color: color-mix(in srgb, var(--kw-blau) 55%, transparent); }
    .ang-kopf { display: flex; align-items: center; gap: 6px; flex-wrap: wrap; }
    .ang-kopf .ampel { margin-top: 0; }
    .ang-zeit { margin-left: auto; font-size: 12.5px; font-weight: 500; color: var(--kw-blau); }
    .angebot.aktuell .ang-zeit { color: var(--kw-gruen); }
    .ang-titel { font-size: 14px; }
    .ang-preis { font-size: 17px; }
    .ang-tags { display: flex; flex-wrap: wrap; gap: 4px; }
    .ang-link { display: inline-flex; align-items: center; gap: 4px; font-size: 13.5px; margin-top: 2px; }
    .ang-link ha-icon { --mdc-icon-size: 14px; }
    svg.verlauf { width: 100%; height: 64px; display: block; }
    .verlauf-achse { display: flex; justify-content: space-between; font-size: 12px; color: var(--secondary-text-color); }
    .felder { display: grid; grid-template-columns: 1fr; gap: 0; }
    .feld { display: flex; justify-content: space-between; gap: 12px; font-size: 14px; padding: 5px 0; border-bottom: 1px dashed var(--kw-rand); }
    .feld span:first-child { color: var(--secondary-text-color); flex: none; }
    .feld span:last-child { text-align: right; overflow-wrap: anywhere; }
    .vorschlag { font-style: italic; color: var(--kw-blau); }
    .quellen { display: flex; flex-direction: column; gap: 4px; font-size: 13.5px; }
    .hinweisbox { display: flex; gap: 8px; font-size: 14px; line-height: 1.45; background: var(--kw-weich); padding: 10px; border-radius: 10px; }
    .hinweisbox.gelb { background: color-mix(in srgb, var(--kw-gelb) 14%, transparent); margin-bottom: 8px; }
    .hinweisbox.blau { background: color-mix(in srgb, var(--kw-blau) 12%, transparent); }
    .hinweisbox.blau ha-icon, .b-laeuft ha-icon, .m-laeuft ha-icon { color: var(--kw-blau); }
    .sofort-status { display: flex; gap: 8px; align-items: flex-start; font-size: 14px; line-height: 1.45; background: var(--kw-weich); padding: 10px; border-radius: 10px; margin-bottom: 10px; }
    .sofort-status.an { background: color-mix(in srgb, var(--kw-gruen) 12%, transparent); }
    .sofort-status.an > ha-icon { color: var(--kw-gruen); }
    .rot-text { color: var(--kw-rot); margin-top: 4px; }
    .aktionen { display: flex; flex-wrap: wrap; gap: 8px; padding-top: 12px; }
    .pk-kopf { display: flex; justify-content: space-between; align-items: center; gap: 10px; font-size: 13px; color: var(--secondary-text-color); margin: 0 2px 10px; }
    .huelle { position: fixed; inset: 0; background: rgba(0,0,0,.45); z-index: 20; display: flex; align-items: flex-start; justify-content: center; overflow-y: auto; padding: 24px 10px; box-sizing: border-box; }
    .huelle[hidden] { display: none; }
    .dialog { background: var(--card-background-color, #fff); color: var(--primary-text-color); border-radius: 16px; width: 100%; max-width: 560px; padding: 16px 16px 12px; box-sizing: border-box; box-shadow: 0 10px 40px rgba(0,0,0,.35); }
    .dialog h3 { margin: 0 0 12px; font-size: 19px; font-weight: 500; }
    .dialog h4 { margin: 16px 0 8px; }
    .dialog p { line-height: 1.5; }
    .f { display: flex; flex-direction: column; gap: 4px; margin-bottom: 10px; min-width: 0; }
    .f > span { font-size: 13px; color: var(--secondary-text-color); }
    .f input, .f select, .f textarea { font: inherit; font-size: 15px; padding: 9px 10px; border: 1px solid var(--kw-rand); border-radius: 8px; background: var(--primary-background-color, transparent); color: var(--primary-text-color); width: 100%; box-sizing: border-box; min-height: 40px; }
    .f input:focus, .f select:focus, .f textarea:focus { outline: 2px solid var(--primary-color); outline-offset: -1px; }
    .f small { font-size: 12px; color: var(--secondary-text-color); line-height: 1.35; }
    .f small.fehlerhilfe { color: var(--kw-rot); }
    .zwei { display: grid; grid-template-columns: 1fr 1fr; gap: 0 10px; }
    .check { display: flex; gap: 10px; align-items: flex-start; font-size: 14.5px; margin: 6px 0 10px; cursor: pointer; line-height: 1.4; }
    .check input { width: 18px; height: 18px; margin: 1px 0 0; flex: none; accent-color: var(--primary-color); }
    .check small { color: var(--secondary-text-color); font-size: 12.5px; }
    .gruppe { border: 1px solid var(--kw-rand); border-radius: 10px; padding: 8px 10px 2px; margin-bottom: 10px; }
    .gruppe-titel { font-size: 13px; color: var(--secondary-text-color); margin-bottom: 2px; }
    .gruppe .check { margin: 6px 0; }
    .fehlertext { color: var(--kw-rot); font-size: 14px; margin: 4px 0 8px; }
    .dialog-knoepfe { display: flex; gap: 8px; justify-content: flex-end; flex-wrap: wrap; margin-top: 8px; position: sticky; bottom: -12px; background: var(--card-background-color, #fff); padding: 8px 0 4px; }
    .dialog-knoepfe .platz { flex: 1; }
    .toast { position: fixed; left: 50%; bottom: 24px; transform: translateX(-50%); background: var(--primary-text-color, #222); color: var(--card-background-color, #fff); padding: 10px 16px; border-radius: 10px; font-size: 14px; z-index: 30; max-width: calc(100% - 32px); box-shadow: 0 4px 16px rgba(0,0,0,.3); line-height: 1.4; }
    .toast.rot { background: var(--kw-rot); color: #fff; }
    .toast[hidden] { display: none; }
    details.pebs-hilfe { border: 1px dashed var(--divider-color, var(--kw-rand)); border-radius: 10px; padding: 6px 10px; margin: 8px 0; }
    details.pebs-hilfe > summary { cursor: pointer; list-style: none; display: flex; gap: 6px; align-items: center; color: var(--primary-color); font-size: 13px; font-weight: 500; }
    details.pebs-hilfe > summary::-webkit-details-marker { display: none; }
    details.pebs-hilfe > summary ha-icon { --mdc-icon-size: 18px; flex: none; }
    details.pebs-hilfe .pebs-hilfe-pfeil { margin-left: auto; transition: transform .2s; }
    details.pebs-hilfe[open] .pebs-hilfe-pfeil { transform: rotate(180deg); }
    .pebs-hilfe-text { font-size: 13.5px; line-height: 1.45; padding-top: 6px; color: var(--primary-text-color); }
    .pebs-hilfe-text ul { margin: 0; padding-left: 18px; display: flex; flex-direction: column; gap: 5px; }
    .pebs-hilfe-text p { margin: 6px 0 0; } .pebs-hilfe-text b { font-weight: 600; }
    @media (max-width: 520px) {
      .rahmen { padding: 8px 8px 80px; }
      .zwei { grid-template-columns: 1fr; }
      .w-kopf { gap: 10px; padding: 10px; }
      .w-icon { width: 34px; height: 34px; }
      .zelle .v { font-size: 10.5px; }
      .zelle .m { font-size: 10px; }
      .knopf span { white-space: nowrap; }
      .werkzeug .knopf.haupt span { display: inline; }
      .huelle { padding: 0; align-items: flex-start; }
      .dialog { border-radius: 0; max-width: none; min-height: 100%; }
      .angebote { grid-template-columns: 1fr; }
    }
    `;
  }
}

if (!customElements.get("kaufwuensche-karte")) customElements.define("kaufwuensche-karte", KaufwuenscheKarte);
window.customCards = window.customCards || [];
if (!window.customCards.some((c) => c.type === "kaufwuensche-karte")) {
  window.customCards.push({ type: "kaufwuensche-karte", name: "Kaufwünsche", description: "Kaufwunschliste mit Preis-, Saison- und Angebotsrecherche" });
}
console.info("%c KAUFWÜNSCHE %c " + KW_VERSION + " ", "background:#039be5;color:#fff;border-radius:3px 0 0 3px", "background:#555;color:#fff;border-radius:0 3px 3px 0");
