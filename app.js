/* Fuß Glück Buch – App für das iPhone.
 * Alles, was eingetragen wird, landet zuerst auf dem Handy (IndexedDB) und wird
 * übertragen, sobald Internet da ist. Die Google-Tabelle bleibt die eigentliche Buchhaltung.
 */
(function () {
  'use strict';

  var CFG = window.FG_CONFIG || {};
  var VERSION = '1.1';

  /* ================================================================ */
  /* Speicher auf dem Handy                                           */
  /* ================================================================ */
  var DB = (function () {
    var dbp = null;
    function open() {
      if (dbp) return dbp;
      dbp = new Promise(function (ok, nein) {
        var req = indexedDB.open('fussglueck', 1);
        req.onupgradeneeded = function () {
          var db = req.result;
          if (!db.objectStoreNames.contains('kv')) db.createObjectStore('kv');
          if (!db.objectStoreNames.contains('warteschlange')) db.createObjectStore('warteschlange', { keyPath: 'id' });
        };
        req.onsuccess = function () { ok(req.result); };
        req.onerror = function () { nein(req.error); };
      });
      return dbp;
    }
    function tx(store, modus, fn) {
      return open().then(function (db) {
        return new Promise(function (ok, nein) {
          var t = db.transaction(store, modus);
          var s = t.objectStore(store);
          var ergebnis;
          var r = fn(s);
          if (r) r.onsuccess = function () { ergebnis = r.result; };
          t.oncomplete = function () { ok(ergebnis); };
          t.onerror = function () { nein(t.error); };
          t.onabort = function () { nein(t.error || new Error('Speichern abgebrochen')); };
        });
      });
    }
    return {
      get: function (k) { return tx('kv', 'readonly', function (s) { return s.get(k); }); },
      set: function (k, v) { return tx('kv', 'readwrite', function (s) { return s.put(v, k); }); },
      del: function (k) { return tx('kv', 'readwrite', function (s) { return s.delete(k); }); },
      alleVorgaenge: function () { return tx('warteschlange', 'readonly', function (s) { return s.getAll(); }); },
      vorgangSpeichern: function (v) { return tx('warteschlange', 'readwrite', function (s) { return s.put(v); }); },
      vorgangLoeschen: function (id) { return tx('warteschlange', 'readwrite', function (s) { return s.delete(id); }); }
    };
  })();

  /* ================================================================ */
  /* Zustand                                                          */
  /* ================================================================ */
  var S = {
    pin: '',
    d: null,            // letzter Stand vom Server
    q: [],              // Einträge, die noch übertragen werden müssen
    view: 'laden',
    erfolg: null,
    t: null, a: null, f: null, k: null, endeFuer: '',
    uebersicht: null, jahr: null,
    stornoFuer: '', bezahltFuer: '', alleLetzten: false,
    neueLinks: {},
    ergebnisse: {},     // Antworten des Servers zu übertragenen Einträgen (z. B. Nr., Rechnungslink)
    sync: { laeuft: false, letzte: 0, offline: false, unterwegs: {} }
  };

  /* ================================================================ */
  /* Hilfsfunktionen                                                  */
  /* ================================================================ */
  var EURO = new Intl.NumberFormat('de-DE', { style: 'currency', currency: 'EUR' });
  function euro(x) { return EURO.format(Number(x) || 0); }
  function datumDe(iso) { if (!iso) return ''; var p = String(iso).split('-'); return p[2] + '.' + p[1] + '.' + p[0]; }
  function zahl(v) { if (typeof v === 'number') return v; var s = String(v || '').replace(/\s|€/g, ''); if (s.indexOf(',') >= 0) s = s.replace(/\./g, '').replace(',', '.'); var n = parseFloat(s); return isNaN(n) ? 0 : n; }
  function rund(x) { return Math.round((Number(x) || 0) * 100) / 100; }
  function zwei(n) { return (n < 10 ? '0' : '') + n; }
  function heute() { var d = new Date(); return d.getFullYear() + '-' + zwei(d.getMonth() + 1) + '-' + zwei(d.getDate()); }
  function uhrzeit(ms) { var d = new Date(ms); return zwei(d.getHours()) + ':' + zwei(d.getMinutes()); }
  function neueId(praefix) {
    var u = (window.crypto && crypto.randomUUID) ? crypto.randomUUID() :
      'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, function (c) { var r = Math.random() * 16 | 0; return (c === 'x' ? r : (r & 3 | 8)).toString(16); });
    return praefix + u;
  }
  function kopie(o) { return JSON.parse(JSON.stringify(o)); }

  var RHYTHMEN = [
    { wert: 'monatlich', chip: 'Jeden Monat', text: 'jeden Monat', monate: 1 },
    { wert: 'vierteljährlich', chip: 'Alle 3 Monate', text: 'alle 3 Monate', monate: 3 },
    { wert: 'halbjährlich', chip: 'Alle 6 Monate', text: 'alle 6 Monate', monate: 6 },
    { wert: 'jährlich', chip: 'Jedes Jahr', text: 'jedes Jahr', monate: 12 }
  ];
  function rhythmus(wert) { return RHYTHMEN.filter(function (r) { return r.wert === wert; })[0] || RHYTHMEN[0]; }
  // Abbuchungstage ab Beginn bis "bis" (wie in der Tabelle berechnet)
  function faelligkeiten(beginn, monate, bis) {
    var b = beginn.split('-').map(Number), tag = b[2], out = [];
    for (var k = 0; k < 1200; k++) {
      var m0 = (b[1] - 1) + k * monate, j = b[0] + Math.floor(m0 / 12), m = m0 % 12 + 1;
      var letzter = new Date(Date.UTC(j, m, 0)).getUTCDate();
      var iso = j + '-' + zwei(m) + '-' + zwei(Math.min(tag, letzter));
      if (iso > bis) break;
      out.push(iso);
    }
    return out;
  }

  function h(tag, props) {
    var el = document.createElement(tag);
    if (props) {
      Object.keys(props).forEach(function (k) {
        var v = props[k];
        if (v === null || v === undefined || v === false) return;
        if (k === 'class') el.className = v;
        else if (k.slice(0, 2) === 'on') el.addEventListener(k.slice(2), v);
        else if (k === 'value' || k === 'checked' || k === 'disabled') el[k] = v;
        else el.setAttribute(k, v === true ? '' : v);
      });
    }
    for (var i = 2; i < arguments.length; i++) anhaengen(el, arguments[i]);
    return el;
  }
  function anhaengen(el, kind) {
    if (kind === null || kind === undefined || kind === false) return;
    if (Array.isArray(kind)) { kind.forEach(function (k) { anhaengen(el, k); }); return; }
    el.appendChild(kind.nodeType ? kind : document.createTextNode(String(kind)));
  }

  var warteEl = null;
  function warte(an, text) {
    if (an) {
      if (!warteEl) { warteEl = h('div', { class: 'warte', role: 'status' }, h('div', null, text || 'Einen Moment …')); document.body.appendChild(warteEl); }
    } else if (warteEl) { warteEl.remove(); warteEl = null; }
  }
  var toastTimer = null;
  function toast(text, fehler) {
    var alt = document.querySelector('.toast'); if (alt) alt.remove();
    var el = h('div', { class: 'toast' + (fehler ? ' fehler' : ''), role: 'alert' }, text);
    document.body.appendChild(el);
    clearTimeout(toastTimer);
    toastTimer = setTimeout(function () { el.remove(); }, fehler ? 7000 : 3500);
  }

  /* ================================================================ */
  /* Verbindung zur Google-Tabelle                                    */
  /* ================================================================ */
  function NetzFehler(text) { var e = new Error(text || 'Keine Verbindung'); e.netz = true; return e; }

  function api(daten, wartezeit) {
    if (!CFG.apiUrl || /HIER_DIE_ADRESSE/.test(CFG.apiUrl)) {
      return Promise.reject(new Error('Die App ist noch nicht fertig eingerichtet: In der Datei config.js fehlt die Adresse.'));
    }
    var ctrl = window.AbortController ? new AbortController() : null;
    var timer = setTimeout(function () { if (ctrl) ctrl.abort(); }, wartezeit || 45000);
    // Ohne eigene Header schicken, sonst fragt der Browser erst bei Google nach (CORS)
    return fetch(CFG.apiUrl, {
      method: 'POST',
      body: JSON.stringify(Object.assign({ pin: S.pin }, daten)),
      redirect: 'follow',
      signal: ctrl ? ctrl.signal : undefined
    }).then(function (r) {
      clearTimeout(timer);
      if (!r.ok) throw NetzFehler('Server antwortet nicht (' + r.status + ')');
      return r.json().catch(function () { throw NetzFehler('Unerwartete Antwort vom Server'); });
    }, function () {
      clearTimeout(timer);
      throw NetzFehler();
    }).then(function (j) {
      if (!j || !j.ok) {
        var e = new Error((j && j.fehler) || 'Unbekannter Fehler');
        if (e.message === 'PIN_FALSCH') e.pin = true;
        throw e;
      }
      return j.wert;
    });
  }

  function startUebernehmen(d) {
    S.d = d;
    DB.set('start', d);
  }

  /* ================================================================ */
  /* Warteschlange und Übertragung                                    */
  /* ================================================================ */
  function eintragen(typ, daten, id) {
    var v = { id: id || neueId('op-'), typ: typ, daten: daten, t: Date.now(), status: 'wartet', fehler: '' };
    S.q.push(v);
    return DB.vorgangSpeichern(v).then(function () {
      setTimeout(uebertragen, 50);
      return v;
    });
  }

  function wartende() { return S.q.filter(function (v) { return v.status === 'wartet'; }); }
  function fehlerhafte() { return S.q.filter(function (v) { return v.status === 'fehler'; }); }

  var MAX_PAKET = 4 * 1024 * 1024; // Fotos nicht alle auf einmal schicken

  function uebertragen(optionen) {
    optionen = optionen || {};
    if (!S.pin || S.sync.laeuft) return Promise.resolve();
    var auswahl = S.q.filter(function (v) { return v.status === 'wartet' || (optionen.auchFehler && v.status === 'fehler'); })
      .sort(function (a, b) { return a.t - b.t; });
    if (!auswahl.length) {
      // Nichts zu senden: nur den Stand auffrischen, aber nicht ständig
      if (!optionen.erzwingen && Date.now() - S.sync.letzte < 20000) return Promise.resolve();
      S.sync.laeuft = true; sanftNeuZeichnen();
      return api({ aktion: 'start' }, 30000).then(function (d) {
        startUebernehmen(d);
        S.sync.letzte = Date.now(); S.sync.offline = false;
      }).catch(fehlerBeimUebertragen).then(function () {
        S.sync.laeuft = false; sanftNeuZeichnen();
      });
    }

    var paket = [], groesse = 0;
    auswahl.forEach(function (v) {
      var g = JSON.stringify(v.daten).length;
      if (paket.length && groesse + g > MAX_PAKET) return;
      paket.push(v); groesse += g;
    });

    S.sync.laeuft = true;
    paket.forEach(function (v) { S.sync.unterwegs[v.id] = true; });
    sanftNeuZeichnen();

    return api({ aktion: 'sync', vorgaenge: paket.map(function (v) { return { id: v.id, typ: v.typ, daten: v.daten }; }) }, 120000)
      .then(function (w) {
        var arbeit = [];
        w.ergebnisse.forEach(function (e) {
          var v = S.q.filter(function (x) { return x.id === e.id; })[0];
          if (!v) return;
          if (e.ok) {
            S.ergebnisse[v.id] = e.wert || {};
            S.q = S.q.filter(function (x) { return x.id !== v.id; });
            arbeit.push(DB.vorgangLoeschen(v.id));
          } else {
            v.status = 'fehler'; v.fehler = e.fehler || 'Unbekannter Fehler';
            arbeit.push(DB.vorgangSpeichern(v));
          }
        });
        startUebernehmen(w.start);
        S.sync.letzte = Date.now(); S.sync.offline = false;
        return Promise.all(arbeit).then(function () { return true; });
      })
      .catch(function (e) { fehlerBeimUebertragen(e); return false; })
      .then(function (weiter) {
        S.sync.laeuft = false; S.sync.unterwegs = {};
        sanftNeuZeichnen();
        // Gab es mehr als in ein Paket gepasst hat? Dann gleich weiter.
        if (weiter && wartende().length) return uebertragen();
      });
  }

  function fehlerBeimUebertragen(e) {
    if (e && e.netz) { S.sync.offline = true; return; }
    if (e && e.pin) { abmelden(true); toast('Die PIN hat sich geändert. Bitte neu eingeben. Ihre Einträge bleiben erhalten.', true); return; }
    S.sync.offline = false;
    toast(fehlertext(e), true);
  }

  function fehlertext(err) {
    return String((err && err.message) || err || 'Unbekannter Fehler').replace(/^(Error|Exception|Ausnahme):\s*/i, '');
  }

  function vorgangVerwerfen(id) {
    if (S.sync.unterwegs[id]) { toast('Dieser Eintrag wird gerade übertragen. Bitte kurz warten.', true); return; }
    var abhaengig = S.q.some(function (v) { return v.id !== id && v.daten && (v.daten.kundenNr === id || v.daten.nr === id); });
    if (abhaengig) { toast('Zu dieser Kundin gibt es noch Einträge, die warten. Bitte zuerst diese löschen.', true); return; }
    S.q = S.q.filter(function (v) { return v.id !== id; });
    DB.vorgangLoeschen(id).then(function () { render(); toast('Eintrag gelöscht. Er wird nicht übertragen.'); });
  }

  /* ================================================================ */
  /* Daten, wie sie die App anzeigt (Server + noch nicht Übertragenes) */
  /* ================================================================ */
  function kunden() {
    var liste = S.d ? kopie(S.d.kunden) : [];
    S.q.filter(function (v) { return v.typ === 'kunde'; }).sort(function (a, b) { return a.t - b.t; }).forEach(function (v) {
      var d = v.daten;
      if (d.nr) {
        var k = liste.filter(function (x) { return x.nr === d.nr; })[0];
        if (k) Object.assign(k, { name: d.name, strasse: d.strasse, ort: d.ort, km: zahl(d.km), anfahrt: d.anfahrt, telefon: d.telefon, wartet: true });
      } else {
        liste.push({ nr: v.id, name: d.name, strasse: d.strasse, ort: d.ort, km: zahl(d.km), anfahrt: d.anfahrt, telefon: d.telefon, wartet: true, neu: true });
      }
    });
    return liste.sort(function (a, b) { return a.name.localeCompare(b.name, 'de'); });
  }
  function kundeName(nr) { var k = kunden().filter(function (x) { return x.nr === nr; })[0]; return k ? k.name : ''; }

  function vertraege() {
    var liste = S.d && S.d.vertraege ? kopie(S.d.vertraege) : [];
    liste.forEach(function (v) {
      var ende = S.q.filter(function (x) { return x.typ === 'vertragEnde' && x.daten.nr === v.nr; })[0];
      if (ende) { v.endeWartet = ende.daten.ende; }
    });
    S.q.filter(function (x) { return x.typ === 'vertrag'; }).forEach(function (x) {
      var d = x.daten, anteil = zahl(d.anteil) || 100;
      var heute_ = heute(), kommend = faelligkeiten(d.beginn, rhythmus(d.rhythmus).monate, (Number(heute_.slice(0, 4)) + 5) + heute_.slice(4)).filter(function (i) { return i > heute_; });
      liste.push({ vorgang: x, nr: x.id, wofuer: d.wofuer, kategorie: d.kategorie, voll: d.betrag, anteil: anteil, betrag: rund(d.betrag * anteil / 100),
        rhythmus: d.rhythmus, beginn: d.beginn, ende: d.ende, naechste: kommend[0] || '' });
    });
    return liste;
  }
  function proMonat(v) { return v.betrag / rhythmus(v.rhythmus).monate; }

  function offeneStorno(art, nr) { return S.q.filter(function (v) { return v.typ === 'storno' && v.daten.art === art && v.daten.nr === nr; })[0]; }
  function offenesBezahlt(nr) { return S.q.filter(function (v) { return v.typ === 'bezahlt' && v.daten.nr === nr; })[0]; }

  function letzteEintraege() {
    var lokal = S.q.filter(function (v) { return v.typ === 'termin' || v.typ === 'ausgabe' || v.typ === 'fahrt'; })
      .sort(function (a, b) { return b.t - a.t; })
      .map(function (v) {
        var d = v.daten;
        var e = { art: { termin: 'einnahme', ausgabe: 'ausgabe', fahrt: 'fahrt' }[v.typ], datum: d.datum, vorgang: v };
        if (v.typ === 'termin') { e.text = kundeName(d.kundenNr) || 'Kundin'; e.betrag = d.betrag; e.bezahlt = d.zahlart === 'Bar'; }
        if (v.typ === 'ausgabe') { e.text = d.wofuer; e.betrag = d.betrag; e.kategorie = d.kategorie; }
        if (v.typ === 'fahrt') { e.text = d.zweck; e.km = d.km; }
        return e;
      });
    var server = S.d ? S.d.stand.letzte.map(function (e) {
      var x = Object.assign({}, e);
      if (!x.storniert && offeneStorno(x.art, x.nr)) x.stornoWartet = true;
      if (x.art === 'einnahme' && !x.bezahlt && offenesBezahlt(x.nr)) x.bezahltWartet = true;
      return x;
    }) : [];
    return lokal.concat(server);
  }

  function offeneZahlungen() {
    var server = S.d ? S.d.stand.offene.filter(function (o) { return !offenesBezahlt(o.nr) && !offeneStorno('einnahme', o.nr); }) : [];
    var lokal = S.q.filter(function (v) { return v.typ === 'termin' && v.daten.zahlart === 'Überweisung'; }).map(function (v) {
      return { vorgang: v, datum: v.daten.datum, kunde: kundeName(v.daten.kundenNr), betrag: v.daten.betrag };
    });
    return lokal.concat(server);
  }

  /* ================================================================ */
  /* Rahmen                                                           */
  /* ================================================================ */
  var FORMULARE = { termin: 1, ausgabe: 1, fahrt: 1, kunde: 1, pin: 1 };

  function zu(view) {
    var t = document.querySelector('.toast'); if (t && !t.classList.contains('fehler')) t.remove();
    S.view = view; S.stornoFuer = ''; S.bezahltFuer = ''; S.endeFuer = ''; render(); window.scrollTo(0, 0);
  }

  // Nach einer Übertragung im Hintergrund: Formulare nicht neu aufbauen (sonst springt der Cursor)
  function sanftNeuZeichnen() {
    if (FORMULARE[S.view] || S.view === 'laden') statusZeichnen(); else render();
  }

  function statusInfo() {
    var w = wartende().length, f = fehlerhafte().length;
    if (S.sync.laeuft && (w || Object.keys(S.sync.unterwegs).length)) return { klasse: 'laeuft wartet', text: 'Wird übertragen …' };
    if (f) return { klasse: 'fehler', text: f === 1 ? '1 Eintrag braucht Ihre Hilfe' : f + ' Einträge brauchen Ihre Hilfe' };
    if (w) return { klasse: 'wartet', text: (w === 1 ? '1 Änderung wartet' : w + ' Änderungen warten') + (S.sync.offline ? ' auf Internet' : ' auf Übertragung') };
    if (S.sync.laeuft) return { klasse: 'laeuft', text: 'Wird aktualisiert …' };
    if (S.sync.offline) return { klasse: '', text: 'Ohne Internet · alles auf dem Handy gesichert' };
    return { klasse: '', text: 'Alles übertragen' + (S.sync.letzte ? ' · Stand ' + uhrzeit(S.sync.letzte) : '') };
  }

  function statusLeiste() {
    var i = statusInfo();
    return h('button', { class: 'status ' + i.klasse, id: 'status', 'aria-live': 'polite', onclick: function () {
      if (fehlerhafte().length && S.view !== 'home') { zu('home'); return; }
      uebertragen({ erzwingen: true }).then(function () {
        if (S.sync.offline) toast('Gerade kein Internet. Die Einträge sind auf dem Handy gesichert und werden später übertragen.');
      });
    } }, h('i', { 'aria-hidden': 'true' }), i.text);
  }

  function statusZeichnen() {
    var alt = document.getElementById('status');
    if (alt) alt.replaceWith(statusLeiste());
  }

  function render() {
    var y = window.scrollY;
    var app = document.getElementById('app');
    var titel = { termin: 'Termin erledigt', ausgabe: 'Ausgabe', fahrt: 'Fahrt', uebersicht: 'Jahresübersicht', offene: 'Offene Zahlungen', kunden: 'Kundinnen & Kunden', kunde: 'Kundin bearbeiten', erfolg: 'Gespeichert', vertraege: 'Verträge' }[S.view];
    var startseite = S.view === 'home' || S.view === 'pin' || S.view === 'laden';
    var zurueck = !startseite ? h('button', { class: 'zurueck', onclick: function () { zu(S.view === 'kunde' ? 'kunden' : 'home'); } }, '‹ Zurück') : null;
    var kopfInhalt = startseite ?
      [h('h1', null, 'Fuß Glück'), h('img', { class: 'logo', src: 'icons/logo-fuesse.png', alt: '' })] :
      [zurueck, h('h1', { class: 'seite' }, titel)];
    var inhalt = ({ laden: function () { return h('p', { class: 'klein' }, 'Lade …'); }, pin: viewPin, home: viewHome, termin: viewTermin, ausgabe: viewAusgabe, fahrt: viewFahrt, uebersicht: viewUebersicht, offene: viewOffene, kunden: viewKunden, kunde: viewKunde, erfolg: viewErfolg, vertraege: viewVertraege })[S.view]();
    app.replaceChildren(
      h('header', null, h('div', { class: 'kopf' }, kopfInhalt), S.view !== 'pin' && S.view !== 'laden' ? statusLeiste() : null),
      h('main', null, inhalt)
    );
    window.scrollTo(0, y);
  }

  /* ================================================================ */
  /* Anmelden                                                         */
  /* ================================================================ */
  function viewPin() {
    var eingabe = h('input', { type: 'password', inputmode: 'numeric', autocomplete: 'current-password', id: 'pin', 'aria-label': 'PIN' });
    function los() {
      var p = eingabe.value.trim();
      if (!p) { toast('Bitte die PIN eingeben.', true); return; }
      S.pin = p;
      warte(true, 'Verbinde …');
      api({ aktion: 'start' }, 30000).then(function (d) {
        warte(false);
        DB.set('pin', p);
        startUebernehmen(d);
        S.sync.letzte = Date.now(); S.sync.offline = false;
        zu('home');
        if (S.q.length) uebertragen();
      }).catch(function (e) {
        warte(false); S.pin = '';
        if (e.pin) toast('Die PIN stimmt nicht. Bitte noch einmal versuchen.', true);
        else if (e.netz) toast('Für die erste Anmeldung braucht die App einmal Internet. Danach geht es auch ohne.', true);
        else toast(fehlertext(e), true);
      });
    }
    eingabe.addEventListener('keydown', function (e) { if (e.key === 'Enter') los(); });
    setTimeout(function () { eingabe.focus(); }, 80);
    return [
      h('div', { class: 'willkommen' }, h('img', { src: 'icons/logo-fuesse.png', alt: '' }), h('h2', null, 'Willkommen')),
      h('p', null, 'Bitte einmal die PIN eingeben. Die App merkt sie sich, danach geht es ohne.'),
      h('label', { class: 'feld', for: 'pin' }, 'PIN'),
      eingabe,
      h('button', { class: 'knopf', onclick: los }, 'Öffnen')
    ];
  }

  function abmelden(nurPin) {
    S.pin = '';
    DB.del('pin');
    if (!nurPin) { S.d = null; DB.del('start'); }
    zu('pin');
  }

  /* ================================================================ */
  /* Startseite                                                       */
  /* ================================================================ */
  function marke(farbe) { return h('span', { class: 'marke', 'aria-hidden': 'true', style: 'background:' + farbe }); }

  function viewHome() {
    var d = S.d;
    var offene = offeneZahlungen();
    var offenSumme = offene.reduce(function (s, o) { return s + o.betrag; }, 0);
    var fehler = fehlerhafte();
    return [
      fehler.length ? h('div', { class: 'hinweis fehler' }, h('b', null, 'Bitte prüfen: '),
        fehler.length === 1 ? 'Ein Eintrag konnte nicht gespeichert werden.' : fehler.length + ' Einträge konnten nicht gespeichert werden.',
        ' Unten steht, was fehlt. Sie können den Eintrag löschen und neu eintragen.') : null,
      d.einstellungen.adresseFehlt ? h('div', { class: 'hinweis' }, 'Bitte im Blatt „Einstellungen“ Name und Adresse eintragen. Sonst fehlen sie auf den Rechnungen.') : null,
      h('div', { class: 'kacheln' },
        h('button', { class: 'kachel gross', onclick: neuerTermin }, marke('var(--gelb)'), h('span', null, 'Termin erledigt', h('br'), h('small', null, 'Einnahme eintragen'))),
        h('button', { class: 'kachel', onclick: neueAusgabe }, marke('var(--pfirsich)'), h('span', null, 'Ausgabe', h('br'), h('small', null, 'mit Belegfoto'))),
        h('button', { class: 'kachel', onclick: neueFahrt }, marke('var(--himmel)'), h('span', null, 'Fahrt', h('br'), h('small', null, 'Einkauf, Kurs …'))),
        h('button', { class: 'kachel', onclick: function () { oeffneUebersicht(); } }, marke('var(--blatt)'), h('span', null, 'Übersicht', h('br'), h('small', null, 'Jahr & Steuer'))),
        h('button', { class: 'kachel', onclick: function () { zu('kunden'); } }, marke('var(--rand)'), h('span', null, 'Kunden', h('br'), h('small', null, kunden().length + ' gespeichert')))
      ),
      offene.length ? h('button', { class: 'knopf hell', onclick: function () { zu('offene'); } },
        offene.length === 1 ? '1 offene Überweisung, ' + euro(offenSumme) : offene.length + ' offene Überweisungen, ' + euro(offenSumme)) : null,
      vertragsKnopf(),
      h('h3', null, 'Zuletzt eingetragen'),
      eintragsListe()
    ];
  }

  function vertragsKnopf() {
    var v = vertraege().filter(function (x) { return !x.endeWartet && x.naechste; });
    if (!v.length) return h('button', { class: 'knopf leise', onclick: neuerVertrag }, 'Regelmäßige Ausgabe anlegen (z. B. Handyvertrag)');
    var summe = v.reduce(function (s, x) { return s + proMonat(x); }, 0);
    return h('button', { class: 'knopf hell', onclick: function () { zu('vertraege'); } },
      (v.length === 1 ? '1 laufender Vertrag' : v.length + ' laufende Verträge') + ', ' + euro(summe) + ' im Monat');
  }

  function eintragsListe() {
    var alle = letzteEintraege();
    if (!alle.length) return h('p', { class: 'klein' }, 'Noch nichts eingetragen. Tippen Sie oben auf „Termin erledigt“ oder „Ausgabe“.');
    var zeigen = S.alleLetzten ? alle : alle.slice(0, 8);
    return [
      h('ul', { class: 'liste' }, zeigen.map(eintrag)),
      alle.length > 8 ? h('button', { class: 'knopf leise', onclick: function () { S.alleLetzten = !S.alleLetzten; render(); } }, S.alleLetzten ? 'Weniger anzeigen' : 'Mehr anzeigen') : null
    ];
  }

  function eintrag(e) {
    var betrag = e.art === 'fahrt' ? e.km + ' km' : (e.art === 'ausgabe' ? '−' : '') + euro(e.betrag);
    var tags = [], aktionen = [], extra = null, klasse = '';

    if (e.vorgang) {
      // Noch nicht übertragen
      var v = e.vorgang;
      if (v.status === 'fehler') {
        klasse = 'hatfehler';
        tags.push(h('span', { class: 'tag fehler' }, 'nicht gespeichert'));
        extra = h('div', { class: 'hinweis fehler', style: 'margin:10px 0 0' }, v.fehler);
        aktionen.push(h('button', { class: 'mini', onclick: function () { uebertragen({ auchFehler: true }); } }, 'Nochmal versuchen'));
      } else {
        klasse = 'wartet';
        tags.push(h('span', { class: 'tag wartet' }, S.sync.unterwegs[v.id] ? 'wird übertragen' : 'wartet auf Internet'));
      }
      if (e.art === 'einnahme' && !e.bezahlt) tags.push(h('span', { class: 'tag offen' }, 'offen'));
      if (!S.sync.unterwegs[v.id]) {
        if (S.stornoFuer === v.id) {
          extra = [extra, h('div', { class: 'karte', style: 'background:var(--salbei)' },
            h('p', { class: 'klein' }, 'Der Eintrag ist noch nicht übertragen. Wenn Sie ihn löschen, kommt er nicht in die Buchhaltung.'),
            h('div', { class: 'zeile' },
              h('button', { class: 'mini voll', onclick: function () { S.stornoFuer = ''; vorgangVerwerfen(v.id); } }, 'Ja, löschen'),
              h('button', { class: 'mini', onclick: function () { S.stornoFuer = ''; render(); } }, 'Abbrechen')))];
        } else {
          aktionen.push(h('button', { class: 'mini', onclick: function () { S.stornoFuer = v.id; render(); } }, 'Löschen'));
        }
      }
      return h('li', { class: klasse },
        h('div', { class: 'oben' },
          h('span', { class: 'titel' }, h('span', { class: 'punkt marke-' + e.art, 'aria-hidden': 'true' }), e.text),
          h('span', { class: 'betrag' }, betrag)),
        h('div', { class: 'klein' }, datumDe(e.datum), tags),
        aktionen.length ? h('div', { class: 'aktionen' }, aktionen) : null,
        extra);
    }

    var schluessel = e.art + ':' + e.nr;
    if (e.storniert) tags.push(h('span', { class: 'tag' }, 'storniert'));
    else if (e.stornoWartet) tags.push(h('span', { class: 'tag wartet' }, 'Storno wartet'));
    else if (e.art === 'einnahme' && e.bezahltWartet) tags.push(h('span', { class: 'tag wartet' }, 'bezahlt, wartet'));
    else if (e.art === 'einnahme' && !e.bezahlt) tags.push(h('span', { class: 'tag offen' }, 'offen'));
    if (e.art === 'ausgabe' && e.vertrag) tags.push(h('span', { class: 'tag' }, 'Vertrag, automatisch'));
    else if (e.art === 'ausgabe' && e.kategorie) tags.push(h('span', { class: 'tag' }, e.kategorie));
    var link = S.neueLinks[schluessel] || e.link;
    if (!e.storniert && !e.stornoWartet) {
      if (e.art === 'einnahme') {
        aktionen.push(link ? h('a', { class: 'mini voll', href: link, target: '_blank', rel: 'noopener' }, 'Rechnung öffnen') :
          h('button', { class: 'mini', onclick: function () { rechnungErstellen(e.nr, schluessel); } }, 'Rechnung erstellen'));
      }
      if (e.art === 'ausgabe' && link) aktionen.push(h('a', { class: 'mini', href: link, target: '_blank', rel: 'noopener' }, 'Beleg ansehen'));
      aktionen.push(h('button', { class: 'mini', onclick: function () { S.stornoFuer = S.stornoFuer === schluessel ? '' : schluessel; render(); } }, 'Stornieren'));
    }
    if (S.stornoFuer === schluessel) {
      var grund = h('input', { type: 'text', placeholder: 'Grund, z. B. doppelt eingetragen', 'aria-label': 'Grund' });
      extra = h('div', { class: 'karte', style: 'background:var(--salbei)' },
        h('p', { class: 'klein' }, 'Der Eintrag bleibt sichtbar, zählt aber nicht mehr mit. So bleibt die Buchhaltung nachvollziehbar.'),
        grund,
        h('div', { class: 'zeile', style: 'margin-top:10px' },
          h('button', { class: 'mini voll', onclick: function () {
            S.stornoFuer = '';
            eintragen('storno', { art: e.art, nr: e.nr, grund: grund.value }).then(function () { render(); toast('Storniert.'); });
          } }, 'Ja, stornieren'),
          h('button', { class: 'mini', onclick: function () { S.stornoFuer = ''; render(); } }, 'Abbrechen')));
    }
    return h('li', { class: e.storniert ? 'storniert' : '' },
      h('div', { class: 'oben' },
        h('span', { class: 'titel' }, h('span', { class: 'punkt marke-' + e.art, 'aria-hidden': 'true' }), e.text),
        h('span', { class: 'betrag' }, betrag)),
      h('div', { class: 'klein' }, datumDe(e.datum) + ', ', h('span', { style: 'white-space:nowrap' }, 'Nr. ' + e.nr), tags),
      aktionen.length ? h('div', { class: 'aktionen' }, aktionen) : null,
      extra);
  }

  function rechnungErstellen(nr, schluessel) {
    warte(true, 'Rechnung wird erstellt …');
    api({ aktion: 'rechnung', nr: nr }, 60000).then(function (r) {
      warte(false);
      S.neueLinks[schluessel] = r.url;
      S.d.stand = r.stand; DB.set('start', S.d);
      render();
      toast('Rechnung erstellt. Tippen Sie auf „Rechnung öffnen“.');
    }).catch(function (e) {
      warte(false);
      if (e.netz) toast('Für die Rechnung braucht die App Internet. Bitte später noch einmal versuchen.', true);
      else if (e.pin) fehlerBeimUebertragen(e);
      else toast(fehlertext(e), true);
    });
  }

  /* ================================================================ */
  /* Termin                                                           */
  /* ================================================================ */
  function neuerTermin() {
    S.t = { kundenNr: '', suche: '', neu: false, neuK: { name: '', strasse: '', ort: '', telefon: '' }, datum: heute(),
      leistungen: [], anfahrt: '', km: '', betragManuell: null, zahlart: 'Bar', quittung: '', rechnung: false };
    zu('termin');
  }
  function leistungenNach(typ) { return S.d.leistungen.filter(function (l) { return l.typ === typ; }); }
  function preisVon(name) { var l = S.d.leistungen.filter(function (x) { return x.name === name; })[0]; return l ? l.preis : 0; }
  function terminPositionen() {
    var t = S.t, pos = t.leistungen.map(function (n) { return { name: n, preis: preisVon(n) }; });
    if (t.anfahrt) pos.push({ name: t.anfahrt, preis: preisVon(t.anfahrt) });
    return pos;
  }
  function terminBetrag() {
    if (S.t.betragManuell !== null && S.t.betragManuell !== '') return zahl(S.t.betragManuell);
    return rund(terminPositionen().reduce(function (s, p) { return s + p.preis; }, 0));
  }
  function kundeWaehlen(k) {
    var t = S.t;
    t.kundenNr = k.nr; t.neu = false; t.suche = '';
    if (k.anfahrt && leistungenNach('anfahrt').some(function (l) { return l.name === k.anfahrt; })) t.anfahrt = k.anfahrt;
    t.km = k.km ? String(k.km) : '';
    render();
  }

  function viewTermin() {
    var t = S.t;
    var alleKunden = kunden();
    var gewaehlt = alleKunden.filter(function (k) { return k.nr === t.kundenNr; })[0];

    var kundenTeil;
    if (gewaehlt && !t.neu) {
      kundenTeil = h('div', { class: 'karte zeile' },
        h('div', null, h('b', null, gewaehlt.name), h('div', { class: 'klein' }, [gewaehlt.strasse, gewaehlt.ort].filter(Boolean).join(', '))),
        h('button', { class: 'mini', style: 'flex:0 0 auto', onclick: function () { t.kundenNr = ''; render(); } }, 'Ändern'));
    } else if (t.neu) {
      kundenTeil = h('div', { class: 'karte' },
        h('b', null, 'Neue Kundin / neuer Kunde'),
        feldText('Name', t.neuK, 'name', { autocomplete: 'off' }),
        feldText('Straße und Hausnummer', t.neuK, 'strasse'),
        feldText('PLZ und Ort', t.neuK, 'ort'),
        feldText('Telefon (optional)', t.neuK, 'telefon', { type: 'tel' }),
        h('p', { class: 'klein', style: 'margin-top:10px' }, 'Anfahrt und Kilometer unten werden für die nächsten Termine gemerkt.'),
        alleKunden.length ? h('button', { class: 'knopf leise', onclick: function () { t.neu = false; render(); } }, 'Doch aus der Liste wählen') : null);
    } else {
      var suche = h('input', { type: 'search', placeholder: 'Name suchen …', value: t.suche, 'aria-label': 'Kundin suchen' });
      var listeEl = h('ul', { class: 'liste kundenwahl' });
      var fuellen = function () {
        var q = t.suche.toLowerCase().trim();
        var treffer = alleKunden.filter(function (k) { return !q || k.name.toLowerCase().indexOf(q) >= 0; }).slice(0, 8);
        listeEl.replaceChildren.apply(listeEl, treffer.map(function (k) {
          return h('li', { onclick: function () { kundeWaehlen(k); }, tabindex: '0', role: 'button', onkeydown: function (e) { if (e.key === 'Enter') kundeWaehlen(k); } },
            h('div', { class: 'titel' }, k.name), h('div', { class: 'klein' }, [k.ort, k.km ? k.km + ' km' : ''].filter(Boolean).join(', ')));
        }));
      };
      suche.addEventListener('input', function () { t.suche = suche.value; fuellen(); });
      fuellen();
      kundenTeil = [
        alleKunden.length ? suche : null,
        listeEl,
        h('button', { class: 'knopf hell', onclick: function () { t.neu = true; t.neuK.name = t.suche; render(); } }, '+ Neue Kundin / neuer Kunde')
      ];
    }

    var leistungChips = leistungenNach('leistung').map(function (l) {
      var an = t.leistungen.indexOf(l.name) >= 0;
      return h('button', { class: 'chip' + (an ? ' an' : ''), 'aria-pressed': an ? 'true' : 'false', onclick: function () {
        if (an) t.leistungen.splice(t.leistungen.indexOf(l.name), 1); else t.leistungen.push(l.name);
        t.betragManuell = null; render();
      } }, l.name, h('span', { class: 'preis' }, euro(l.preis)));
    });
    var anfahrtChips = leistungenNach('anfahrt').concat([{ name: '', preis: 0 }]).map(function (l) {
      var an = t.anfahrt === l.name;
      return h('button', { class: 'chip' + (an ? ' an' : ''), 'aria-pressed': an ? 'true' : 'false', onclick: function () { t.anfahrt = l.name; t.betragManuell = null; render(); } },
        l.name || 'Keine Anfahrt', l.name ? h('span', { class: 'preis' }, euro(l.preis)) : null);
    });

    var betragEl = h('b', null, euro(terminBetrag()));
    var betragEingabe = h('input', { type: 'text', inputmode: 'decimal', autocomplete: 'off', value: t.betragManuell !== null ? t.betragManuell : '', placeholder: 'z. B. ' + String(terminBetrag()).replace('.', ','), 'aria-label': 'Betrag ändern' });
    betragEingabe.addEventListener('input', function () { t.betragManuell = betragEingabe.value === '' ? null : betragEingabe.value; betragEl.textContent = euro(terminBetrag()); });

    var zahlChips = ['Bar', 'Überweisung'].map(function (z) {
      var an = t.zahlart === z;
      return h('button', { class: 'chip' + (an ? ' an' : ''), 'aria-pressed': an ? 'true' : 'false', onclick: function () { t.zahlart = z; t.rechnung = z === 'Überweisung'; render(); } }, z === 'Bar' ? 'Bar bezahlt' : 'Per Überweisung');
    });

    var rechnungBox = h('input', { type: 'checkbox', checked: t.rechnung, style: 'width:26px;height:26px;flex:0 0 auto', onchange: function (e) { t.rechnung = e.target.checked; } });

    return [
      h('label', { class: 'feld' }, 'Kundin / Kunde'),
      kundenTeil,
      feldDatum('Datum', t, 'datum'),
      h('label', { class: 'feld' }, 'Leistung'),
      h('div', { class: 'chips' }, leistungChips),
      h('label', { class: 'feld' }, 'Anfahrt'),
      h('div', { class: 'chips' }, anfahrtChips),
      feldZahl('Gefahrene km (hin und zurück)', t, 'km', 'Für die Kilometerpauschale. Bei einer Tour mit mehreren Kunden nur die zusätzlichen km.'),
      h('div', { class: 'summe' }, h('span', null, 'Betrag'), betragEl),
      h('details', { style: 'margin-top:10px' }, h('summary', { class: 'klein', style: 'cursor:pointer;min-height:40px' }, 'Anderen Betrag eintragen (z. B. Gutschein, Nachlass)'), betragEingabe),
      h('label', { class: 'feld' }, 'Bezahlung'),
      h('div', { class: 'chips' }, zahlChips),
      feldText('Quittungs-Nr. vom Block (optional)', t, 'quittung', { inputmode: 'numeric' }),
      h('label', { style: 'display:flex;gap:12px;align-items:center;margin-top:18px' }, rechnungBox, 'Rechnung als PDF erstellen'),
      h('button', { class: 'knopf', id: 'termin-speichern', onclick: terminSpeichern }, 'Termin speichern')
    ];
  }

  function terminSpeichern() {
    var t = S.t;
    if (!t.kundenNr && !t.neu) { toast('Bitte eine Kundin oder einen Kunden auswählen.', true); return; }
    if (t.neu && !t.neuK.name.trim()) { toast('Bitte den Namen eintragen.', true); return; }
    if (!t.leistungen.length) { toast('Bitte mindestens eine Leistung antippen.', true); return; }
    var betrag = terminBetrag();
    if (!(betrag > 0)) { toast('Der Betrag muss größer als 0 sein.', true); return; }
    if (!t.datum) { toast('Bitte ein Datum eintragen.', true); return; }

    var schritt = Promise.resolve(t.kundenNr);
    var anzeigeName = '';
    if (t.neu) {
      // Neue Kundin zuerst als eigener Eintrag mit vorläufiger Nummer, damit weitere Termine sie wiederfinden
      var tmp = neueId('tmp-');
      anzeigeName = t.neuK.name.trim();
      schritt = eintragen('kunde', { name: anzeigeName, strasse: t.neuK.strasse, ort: t.neuK.ort, telefon: t.neuK.telefon, km: zahl(t.km), anfahrt: t.anfahrt }, tmp)
        .then(function () { return tmp; });
    } else {
      anzeigeName = (kunden().filter(function (k) { return k.nr === t.kundenNr; })[0] || {}).name || '';
    }
    var daten = { datum: t.datum, positionen: terminPositionen(), betrag: betrag, km: zahl(t.km), zahlart: t.zahlart, quittung: t.quittung, rechnung: t.rechnung };
    schritt.then(function (nr) {
      daten.kundenNr = nr;
      return eintragen('termin', daten);
    }).then(function (v) {
      S.erfolg = { art: 'termin', id: v.id, titel: euro(betrag) + ' von ' + anzeigeName, text: t.zahlart === 'Bar' ? 'Bar bezahlt.' : 'Wartet auf Überweisung.', linkFeld: 'rechnungUrl', linkText: 'Rechnung öffnen' };
      zu('erfolg');
    }).catch(speicherFehler);
  }

  function speicherFehler(e) {
    toast('Konnte nicht auf dem Handy speichern: ' + fehlertext(e) + '. Bitte die App neu öffnen.', true);
  }

  /* ================================================================ */
  /* Ausgabe                                                          */
  /* ================================================================ */
  function neueAusgabe() {
    S.a = { wie: 'einmalig', datei: null, datum: heute(), wofuer: '', betrag: '', kategorie: '', nd: String(S.d.einstellungen.nd), anteil: '100', ende: '' };
    zu('ausgabe');
  }
  function neuerVertrag() { neueAusgabe(); S.a.wie = 'monatlich'; render(); }

  function dateiLesen(file) {
    return new Promise(function (ok, nein) {
      if (file.type === 'application/pdf') {
        if (file.size > 8 * 1024 * 1024) { nein(new Error('Die PDF-Datei ist größer als 8 MB.')); return; }
        var fr = new FileReader();
        fr.onload = function () { ok({ name: file.name, mime: 'application/pdf', data: String(fr.result).split(',')[1], vorschau: '' }); };
        fr.onerror = function () { nein(new Error('Die Datei konnte nicht gelesen werden.')); };
        fr.readAsDataURL(file);
        return;
      }
      var url = URL.createObjectURL(file);
      var img = new Image();
      img.onload = function () {
        var max = 1600, w = img.naturalWidth, hh = img.naturalHeight, f = Math.min(1, max / Math.max(w, hh));
        var c = document.createElement('canvas'); c.width = Math.round(w * f); c.height = Math.round(hh * f);
        var ctx = c.getContext('2d'); ctx.fillStyle = '#fff'; ctx.fillRect(0, 0, c.width, c.height); ctx.drawImage(img, 0, 0, c.width, c.height);
        URL.revokeObjectURL(url);
        var data = c.toDataURL('image/jpeg', 0.72);
        ok({ name: 'beleg.jpg', mime: 'image/jpeg', data: data.split(',')[1], vorschau: data });
      };
      img.onerror = function () { URL.revokeObjectURL(url); nein(new Error('Das Foto konnte nicht gelesen werden. Bitte als JPG oder PDF versuchen.')); };
      img.src = url;
    });
  }

  function viewAusgabe() {
    var a = S.a, d = S.d;
    var regel = a.wie !== 'einmalig';
    var dateiInput = h('input', { type: 'file', accept: 'image/*,application/pdf', 'aria-label': 'Beleg auswählen' });
    dateiInput.addEventListener('change', function () {
      var file = dateiInput.files && dateiInput.files[0];
      if (!file) return;
      warte(true, 'Foto wird vorbereitet …');
      dateiLesen(file).then(function (x) { warte(false); a.datei = x; render(); }).catch(function (e) { warte(false); toast(fehlertext(e), true); });
    });
    var belegTeil = a.datei ?
      h('div', { class: 'karte' },
        a.datei.vorschau ? h('img', { class: 'vorschau', src: a.datei.vorschau, alt: 'Vorschau des Belegs' }) : h('b', null, 'PDF: ' + a.datei.name),
        h('button', { class: 'mini', style: 'margin-top:10px', onclick: function () { a.datei = null; render(); } }, 'Anderen Beleg wählen')) :
      h('div', { class: 'knopf hell datei-knopf', style: 'margin-top:4px' }, regel ? 'Vertrag fotografieren (optional)' : 'Beleg fotografieren oder auswählen', dateiInput);

    var wieChips = [{ wert: 'einmalig', chip: 'Einmalig' }].concat(RHYTHMEN).map(function (r) {
      var an = a.wie === r.wert;
      return h('button', { class: 'chip' + (an ? ' an' : ''), 'aria-pressed': an ? 'true' : 'false', onclick: function () {
        a.wie = r.wert;
        if (r.wert !== 'einmalig' && a.kategorie === 'Geräte & Werkzeug') a.kategorie = '';
        render();
      } }, r.chip);
    });

    var istAnlage = !regel && a.kategorie === 'Geräte & Werkzeug' && zahl(a.betrag) > d.einstellungen.grenze;
    var ndHinweis = h('div', { id: 'nd-hinweis' });
    function hinweisAktualisieren() {
      var an = !regel && a.kategorie === 'Geräte & Werkzeug' && zahl(a.betrag) > d.einstellungen.grenze;
      ndHinweis.replaceChildren(an ? h('div', { class: 'hinweis' },
        h('b', null, 'Teures Gerät: '), 'Über ' + euro(d.einstellungen.grenze) + ' wird der Betrag über mehrere Jahre verteilt abgesetzt (Abschreibung). Die App rechnet das automatisch.',
        feldZahl('Nutzungsdauer in Jahren', a, 'nd', 'Vorschlag aus den Einstellungen. Im Zweifel bei der Steuerberatung nachfragen.')) : []);
    }
    hinweisAktualisieren();

    var kategorieChips = d.kategorien.filter(function (k) { return !regel || k.name !== 'Geräte & Werkzeug'; }).map(function (k) {
      var an = a.kategorie === k.name;
      return h('button', { class: 'chip block' + (an ? ' an' : ''), 'aria-pressed': an ? 'true' : 'false', onclick: function () { a.kategorie = k.name; render(); } },
        k.name, h('small', null, k.hinweis));
    });

    // Bei einem Vertrag: Wie viele Abbuchungen trägt die App gleich nach?
    var nachtragEl = h('div', { class: 'klein', style: 'margin-top:6px' });
    function nachtragAktualisieren() {
      if (!regel || !a.datum) { nachtragEl.textContent = ''; return; }
      var bis = a.ende && a.ende < heute() ? a.ende : heute();
      var n = a.datum <= bis ? faelligkeiten(a.datum, rhythmus(a.wie).monate, bis).length : 0;
      nachtragEl.textContent = n > 1 ? 'Das Datum liegt zurück: Die App trägt die ' + n + ' Abbuchungen bis heute gleich mit ein.' :
        n === 1 ? 'Die erste Abbuchung wird gleich eingetragen, die nächsten dann automatisch.' :
        'Die App trägt jede Abbuchung an ihrem Tag automatisch ein.';
    }
    nachtragAktualisieren();
    var datumFeld = feldDatum(regel ? 'Erste Abbuchung am' : 'Datum auf dem Beleg', a, 'datum');
    datumFeld[1].addEventListener('change', nachtragAktualisieren);

    var anteilTeil = null, endeTeil = null, anteilText = null;
    if (regel) {
      var anteilEl = h('div', { class: 'klein', style: 'margin-top:6px' });
      anteilText = function () {
        var p = zahl(a.anteil) || 100, b = zahl(a.betrag);
        anteilEl.textContent = p < 100 && b > 0 ? 'Gebucht werden ' + euro(rund(b * p / 100)) + ' pro Abbuchung.' :
          'Zum Beispiel beim privaten Handy, das auch geschäftlich genutzt wird: nur den geschäftlichen Anteil, etwa 50 %.';
      };
      anteilText();
      anteilTeil = [feldZahl('Davon geschäftlich (%)', a, 'anteil', null, { inputmode: 'numeric' }, anteilText), anteilEl];
      var endeFeld = feldDatum('Endet am (optional)', a, 'ende');
      endeFeld[1].addEventListener('change', nachtragAktualisieren);
      endeTeil = [endeFeld, h('div', { class: 'klein', style: 'margin-top:6px' }, 'Leer lassen, wenn der Vertrag weiterläuft. Beenden geht später auch unter „Verträge“.')];
    }

    return [
      h('label', { class: 'feld', style: 'margin-top:4px' }, 'Wie oft wird bezahlt?'),
      h('div', { class: 'chips' }, wieChips),
      regel ? h('p', { class: 'klein', style: 'margin-top:10px' }, 'Für Abbuchungen wie Handy, Versicherung oder Software: Einmal anlegen, dann wird jede Abbuchung automatisch als Ausgabe eingetragen.') : null,
      h('label', { class: 'feld' }, regel ? 'Vertrag oder erste Rechnung' : 'Beleg'),
      belegTeil,
      datumFeld,
      nachtragEl,
      feldText(regel ? 'Wofür' : 'Wofür / wo gekauft', a, 'wofuer', { placeholder: regel ? 'z. B. Handyvertrag Telekom' : 'z. B. Desinfektionsmittel, dm' }),
      feldZahl(regel ? 'Betrag pro Abbuchung (inkl. MwSt.)' : 'Betrag (so wie auf dem Beleg, inkl. MwSt.)', a, 'betrag', null, { inputmode: 'decimal', placeholder: 'z. B. 23,80' }, function () { hinweisAktualisieren(); if (anteilText) anteilText(); }),
      anteilTeil,
      h('label', { class: 'feld' }, 'Kategorie'),
      h('div', { class: 'chips' }, kategorieChips),
      ndHinweis,
      endeTeil,
      !a.datei && !regel ? h('p', { class: 'klein', style: 'margin-top:14px' }, 'Tipp: Den Papierbeleg trotzdem im Ordner aufheben (8 Jahre).') : null,
      h('button', { class: 'knopf', id: 'ausgabe-speichern', onclick: ausgabeSpeichern }, regel ? 'Vertrag speichern' : (istAnlage ? 'Gerät speichern' : 'Ausgabe speichern'))
    ];
  }

  function ausgabeSpeichern() {
    var a = S.a;
    if (a.wie !== 'einmalig') { vertragSpeichern(); return; }
    if (!a.wofuer.trim()) { toast('Bitte eintragen, wofür das Geld ausgegeben wurde.', true); return; }
    if (!(zahl(a.betrag) > 0)) { toast('Bitte den Betrag eintragen.', true); return; }
    if (!a.kategorie) { toast('Bitte eine Kategorie antippen.', true); return; }
    if (!a.datum) { toast('Bitte ein Datum eintragen.', true); return; }
    var betrag = zahl(a.betrag);
    eintragen('ausgabe', { datum: a.datum, wofuer: a.wofuer, betrag: betrag, kategorie: a.kategorie, nutzungsdauer: zahl(a.nd),
      datei: a.datei ? { name: a.datei.name, mime: a.datei.mime, data: a.datei.data } : null })
      .then(function (v) {
        S.erfolg = { art: 'ausgabe', id: v.id, titel: euro(betrag) + ' gespeichert', text: a.kategorie + (a.datei ? ', mit Beleg.' : ', ohne Foto.'), linkFeld: 'beleg', linkText: 'Beleg ansehen' };
        zu('erfolg');
      }).catch(speicherFehler);
  }

  function vertragSpeichern() {
    var a = S.a;
    if (!a.wofuer.trim()) { toast('Bitte eintragen, wofür der Vertrag ist.', true); return; }
    if (!(zahl(a.betrag) > 0)) { toast('Bitte den Betrag eintragen.', true); return; }
    if (!a.kategorie) { toast('Bitte eine Kategorie antippen.', true); return; }
    if (!a.datum) { toast('Bitte das Datum der ersten Abbuchung eintragen.', true); return; }
    var anteil = Math.round(zahl(a.anteil) || 100);
    if (anteil < 1 || anteil > 100) { toast('Der geschäftliche Anteil muss zwischen 1 und 100 % liegen.', true); return; }
    if (a.ende && a.ende < a.datum) { toast('Das Ende liegt vor der ersten Abbuchung.', true); return; }
    var betrag = zahl(a.betrag), r = rhythmus(a.wie);
    eintragen('vertrag', { wofuer: a.wofuer, betrag: betrag, anteil: anteil, kategorie: a.kategorie, rhythmus: a.wie, beginn: a.datum, ende: a.ende || '',
      datei: a.datei ? { name: a.datei.name, mime: a.datei.mime, data: a.datei.data } : null })
      .then(function (v) {
        S.erfolg = { art: 'vertrag', id: v.id, titel: 'Vertrag gespeichert',
          text: a.wofuer + ': ' + euro(rund(betrag * anteil / 100)) + ' ' + r.text + ' ab ' + datumDe(a.datum) + '. Jede Abbuchung wird automatisch als Ausgabe eingetragen.' };
        zu('erfolg');
      }).catch(speicherFehler);
  }

  /* ================================================================ */
  /* Verträge                                                         */
  /* ================================================================ */
  function viewVertraege() {
    var liste = vertraege();
    var summe = liste.filter(function (v) { return !v.endeWartet && v.naechste; }).reduce(function (s, v) { return s + proMonat(v); }, 0);
    return [
      h('p', { class: 'klein' }, 'Diese Ausgaben trägt die App bei jeder Abbuchung automatisch ein. Sie zählen ganz normal in der Übersicht mit.'),
      liste.length ? h('div', { class: 'summe', style: 'margin-top:8px' }, h('span', null, 'Zusammen im Monat'), h('b', null, euro(summe))) : null,
      h('ul', { class: 'liste', style: 'margin-top:12px' }, liste.map(function (v) {
        var r = rhythmus(v.rhythmus), aktionen = [], extra = null, tags = [];
        if (v.vorgang) {
          tags.push(h('span', { class: 'tag ' + (v.vorgang.status === 'fehler' ? 'fehler' : 'wartet') }, v.vorgang.status === 'fehler' ? 'nicht gespeichert' : 'wartet auf Internet'));
          if (v.vorgang.status === 'fehler') extra = h('div', { class: 'hinweis fehler', style: 'margin:10px 0 0' }, v.vorgang.fehler);
          if (!S.sync.unterwegs[v.vorgang.id]) aktionen.push(h('button', { class: 'mini', onclick: function () { vorgangVerwerfen(v.vorgang.id); } }, 'Löschen'));
        } else if (v.endeWartet) {
          tags.push(h('span', { class: 'tag wartet' }, 'endet am ' + datumDe(v.endeWartet) + ', wartet'));
        } else {
          if (v.link) aktionen.push(h('a', { class: 'mini', href: v.link, target: '_blank', rel: 'noopener' }, 'Vertrag ansehen'));
          if (S.endeFuer === v.nr) {
            var wann = { datum: heute() };
            extra = h('div', { class: 'karte', style: 'background:var(--salbei)' },
              h('p', { class: 'klein' }, 'Ab dem Tag nach diesem Datum wird nichts mehr eingetragen. Bisherige Abbuchungen bleiben.'),
              feldDatum('Letzter Tag des Vertrags', wann, 'datum'),
              h('div', { class: 'zeile', style: 'margin-top:10px' },
                h('button', { class: 'mini voll', onclick: function () {
                  S.endeFuer = '';
                  eintragen('vertragEnde', { nr: v.nr, ende: wann.datum }).then(function () { render(); toast('Vertrag beendet.'); }).catch(speicherFehler);
                } }, 'Vertrag beenden'),
                h('button', { class: 'mini', onclick: function () { S.endeFuer = ''; render(); } }, 'Abbrechen')));
          } else if (v.naechste) {
            aktionen.push(h('button', { class: 'mini', onclick: function () { S.endeFuer = v.nr; render(); } }, 'Beenden'));
          }
        }
        return h('li', { class: v.vorgang ? (v.vorgang.status === 'fehler' ? 'hatfehler' : 'wartet') : '' },
          h('div', { class: 'oben' }, h('span', { class: 'titel' }, h('span', { class: 'punkt marke-ausgabe', 'aria-hidden': 'true' }), v.wofuer), h('span', { class: 'betrag' }, euro(v.betrag))),
          h('div', { class: 'klein' }, r.text.charAt(0).toUpperCase() + r.text.slice(1) + (v.anteil < 100 ? ', ' + v.anteil + ' % von ' + euro(v.voll) : '') + ', ' + v.kategorie),
          h('div', { class: 'klein' }, v.naechste ? 'Nächste Abbuchung: ' + datumDe(v.naechste) : 'Keine weitere Abbuchung', v.ende ? ' · endet ' + datumDe(v.ende) : '', tags),
          aktionen.length ? h('div', { class: 'aktionen' }, aktionen) : null,
          extra);
      })),
      !liste.length ? h('p', { class: 'klein' }, 'Noch keine Verträge angelegt.') : null,
      h('button', { class: 'knopf', onclick: neuerVertrag }, '+ Neuer Vertrag')
    ];
  }

  /* ================================================================ */
  /* Fahrt                                                            */
  /* ================================================================ */
  function neueFahrt() { S.f = { datum: heute(), zweck: '', km: '' }; zu('fahrt'); }
  function viewFahrt() {
    var f = S.f;
    var vorschlaege = ['Einkauf Material', 'Fortbildung', 'Zur Bank / Post'].map(function (z) {
      var an = f.zweck === z;
      return h('button', { class: 'chip' + (an ? ' an' : ''), onclick: function () { f.zweck = z; render(); } }, z);
    });
    return [
      h('p', { class: 'klein' }, 'Fahrten zu Terminen werden automatisch mit dem Termin gespeichert. Hier nur andere geschäftliche Fahrten eintragen.'),
      feldDatum('Datum', f, 'datum'),
      h('label', { class: 'feld' }, 'Zweck'),
      h('div', { class: 'chips' }, vorschlaege),
      feldText('oder eigener Text', f, 'zweck', { placeholder: 'z. B. Großhandel Freiburg' }),
      feldZahl('Gefahrene km (hin und zurück)', f, 'km'),
      h('p', { class: 'klein', style: 'margin-top:12px' }, 'Wird mit ' + S.d.einstellungen.kmSatz.toFixed(2).replace('.', ',') + ' € pro km als Betriebsausgabe gerechnet.'),
      h('button', { class: 'knopf', id: 'fahrt-speichern', onclick: function () {
        if (!f.zweck.trim()) { toast('Bitte den Zweck eintragen.', true); return; }
        if (!(zahl(f.km) > 0)) { toast('Bitte die Kilometer eintragen.', true); return; }
        var km = Math.round(zahl(f.km));
        eintragen('fahrt', { datum: f.datum, zweck: f.zweck, km: km }).then(function (v) {
          S.erfolg = { art: 'fahrt', id: v.id, titel: km + ' km gespeichert', text: f.zweck + '.' };
          zu('erfolg');
        }).catch(speicherFehler);
      } }, 'Fahrt speichern')
    ];
  }

  /* ================================================================ */
  /* Gespeichert                                                      */
  /* ================================================================ */
  function viewErfolg() {
    var e = S.erfolg;
    var nochmal = { termin: ['Nächster Termin', neuerTermin], ausgabe: ['Weitere Ausgabe', neueAusgabe], fahrt: ['Weitere Fahrt', neueFahrt], vertrag: ['Alle Verträge ansehen', function () { zu('vertraege'); }] }[e.art];
    var fertig = S.ergebnisse[e.id];
    var v = S.q.filter(function (x) { return x.id === e.id; })[0];
    var zustand;
    if (fertig) {
      zustand = h('div', { class: 'hinweis ruhig' }, 'In der Tabelle gespeichert' + (fertig.nr ? ' als Nr. ' + fertig.nr : '') + '.' + (e.art === 'vertrag' ? ' Fällige Abbuchungen sind schon eingetragen.' : ''));
    } else if (v && v.status === 'fehler') {
      zustand = h('div', { class: 'hinweis fehler' }, 'Nicht gespeichert: ' + v.fehler);
    } else {
      zustand = h('div', { class: 'hinweis' }, S.sync.offline ?
        'Auf dem Handy gesichert. Wird übertragen, sobald Internet da ist.' : 'Auf dem Handy gesichert. Wird gerade übertragen …');
    }
    var link = fertig && e.linkFeld ? fertig[e.linkFeld] : '';
    return [
      h('div', { class: 'haken' + (fertig ? '' : ' wartet'), 'aria-hidden': 'true' }, '✓'),
      h('h2', null, e.titel),
      h('p', null, e.text),
      zustand,
      link ? h('a', { class: 'knopf hell', href: link, target: '_blank', rel: 'noopener' }, e.linkText) : null,
      h('button', { class: 'knopf', onclick: nochmal[1] }, nochmal[0]),
      h('button', { class: 'knopf leise', onclick: function () { zu('home'); } }, 'Zur Startseite')
    ];
  }

  /* ================================================================ */
  /* Offene Zahlungen                                                 */
  /* ================================================================ */
  function viewOffene() {
    var offene = offeneZahlungen();
    if (!offene.length) return [h('p', null, 'Alles bezahlt. Es gibt keine offenen Überweisungen.'), h('button', { class: 'knopf', onclick: function () { zu('home'); } }, 'Zur Startseite')];
    return [
      h('p', { class: 'klein' }, 'Wenn das Geld auf dem Konto ist, auf „Ist bezahlt“ tippen. Erst dann zählt es als Einnahme.'),
      h('ul', { class: 'liste' }, offene.map(function (o) {
        if (o.vorgang) {
          return h('li', { class: 'wartet' },
            h('div', { class: 'oben' }, h('span', { class: 'titel' }, o.kunde), h('span', { class: 'betrag' }, euro(o.betrag))),
            h('div', { class: 'klein' }, 'Termin am ' + datumDe(o.datum), h('span', { class: 'tag wartet' }, 'wartet auf Internet')),
            h('p', { class: 'klein', style: 'margin:8px 0 0' }, 'Als bezahlt markieren geht, sobald der Termin übertragen ist.'));
        }
        var auf = S.bezahltFuer === o.nr;
        var wann = { datum: heute() };
        return h('li', null,
          h('div', { class: 'oben' }, h('span', { class: 'titel' }, o.kunde), h('span', { class: 'betrag' }, euro(o.betrag))),
          h('div', { class: 'klein' }, 'Termin am ' + datumDe(o.datum) + ', Nr. ' + o.nr),
          auf ? h('div', null, feldDatum('Geld eingegangen am', wann, 'datum'),
            h('div', { class: 'zeile', style: 'margin-top:10px' },
              h('button', { class: 'mini voll', onclick: function () {
                S.bezahltFuer = '';
                eintragen('bezahlt', { nr: o.nr, datum: wann.datum }).then(function () { render(); toast('Als bezahlt gespeichert.'); }).catch(speicherFehler);
              } }, 'Speichern'),
              h('button', { class: 'mini', onclick: function () { S.bezahltFuer = ''; render(); } }, 'Abbrechen'))) :
            h('div', { class: 'aktionen' },
              h('button', { class: 'mini voll', onclick: function () { S.bezahltFuer = o.nr; render(); } }, 'Ist bezahlt'),
              o.rechnung ? h('a', { class: 'mini', href: o.rechnung, target: '_blank', rel: 'noopener' }, 'Rechnung') : null));
      }))
    ];
  }

  /* ================================================================ */
  /* Kunden                                                           */
  /* ================================================================ */
  function viewKunden() {
    var k = kunden();
    return [
      h('button', { class: 'knopf', style: 'margin-top:0', onclick: function () { S.k = { nr: '', name: '', strasse: '', ort: '', km: '', anfahrt: '', telefon: '' }; zu('kunde'); } }, '+ Neue Kundin / neuer Kunde'),
      k.length ? h('ul', { class: 'liste kundenwahl', style: 'margin-top:16px' }, k.map(function (x) {
        return h('li', { tabindex: '0', role: 'button', class: x.wartet ? 'wartet' : '', onclick: function () { S.k = Object.assign({}, x, { km: x.km ? String(x.km) : '' }); zu('kunde'); } },
          h('div', { class: 'oben' }, h('span', { class: 'titel' }, x.name), h('span', { class: 'klein' }, x.km ? x.km + ' km' : '')),
          h('div', { class: 'klein' }, [x.strasse, x.ort, x.telefon].filter(Boolean).join(', '), x.wartet ? h('span', { class: 'tag wartet' }, 'wartet') : null));
      })) : h('p', { class: 'klein', style: 'margin-top:16px' }, 'Noch keine Kunden gespeichert. Sie können sie auch direkt beim ersten Termin anlegen.')
    ];
  }

  function viewKunde() {
    var k = S.k;
    var anfahrtChips = leistungenNach('anfahrt').concat([{ name: '' }]).map(function (l) {
      var an = k.anfahrt === l.name;
      return h('button', { class: 'chip' + (an ? ' an' : ''), onclick: function () { k.anfahrt = l.name; render(); } }, l.name || 'Keine');
    });
    return [
      h('h2', null, k.nr ? k.name : 'Neue Kundin / neuer Kunde'),
      feldText('Name', k, 'name'),
      feldText('Straße und Hausnummer', k, 'strasse'),
      feldText('PLZ und Ort', k, 'ort'),
      feldText('Telefon', k, 'telefon', { type: 'tel' }),
      feldZahl('km hin und zurück', k, 'km', 'Wird bei jedem Termin automatisch als Fahrt eingetragen.'),
      h('label', { class: 'feld' }, 'Anfahrt'),
      h('div', { class: 'chips' }, anfahrtChips),
      h('button', { class: 'knopf', id: 'kunde-speichern', onclick: function () {
        if (!String(k.name || '').trim()) { toast('Bitte einen Namen eintragen.', true); return; }
        var daten = { name: k.name, strasse: k.strasse, ort: k.ort, telefon: k.telefon, km: zahl(k.km), anfahrt: k.anfahrt };
        var neu = !k.nr;
        if (!neu) daten.nr = k.nr;
        eintragen('kunde', daten, neu ? neueId('tmp-') : undefined).then(function () { zu('kunden'); toast('Gespeichert.'); }).catch(speicherFehler);
      } }, 'Speichern'),
      k.nr ? h('p', { class: 'klein', style: 'margin-top:14px' }, 'Kundinnen, die nicht mehr kommen, im Blatt „Kunden“ bei „Aktiv“ auf „Nein“ setzen. Daten zur Gesundheit bitte nicht hier speichern.') : null
    ];
  }

  /* ================================================================ */
  /* Übersicht (wird bei Google berechnet, braucht Internet)          */
  /* ================================================================ */
  function oeffneUebersicht(jahr) {
    S.jahr = jahr || S.jahr || (S.d.jahre && S.d.jahre[0]) || new Date().getFullYear();
    warte(true, 'Rechne …');
    api({ aktion: 'uebersicht', jahr: S.jahr }, 45000).then(function (u) {
      warte(false);
      u.stand = Date.now();
      S.uebersicht = u;
      DB.set('uebersicht-' + S.jahr, u);
      zu('uebersicht');
    }).catch(function (e) {
      warte(false);
      if (e.pin) { fehlerBeimUebertragen(e); return; }
      if (!e.netz) { toast(fehlertext(e), true); return; }
      DB.get('uebersicht-' + S.jahr).then(function (u) {
        if (u) { S.uebersicht = u; S.uebersicht.alt = true; zu('uebersicht'); }
        else toast('Für die Übersicht braucht die App Internet. Bitte später noch einmal versuchen.', true);
      });
    });
  }

  function viewUebersicht() {
    var u = S.uebersicht, d = S.d;
    var jahre = (d.jahre && d.jahre.length) ? d.jahre : [u.jahr];
    var jahrWahl = h('select', { 'aria-label': 'Jahr', onchange: function (e) { oeffneUebersicht(Number(e.target.value)); } },
      jahre.map(function (j) { return h('option', { value: String(j), selected: j === u.jahr ? 'selected' : null }, String(j)); }));
    var anteil = Math.min(100, Math.round(u.einnahmen / u.kuGrenze * 100));
    var w = wartende().length;
    return [
      jahrWahl,
      u.alt ? h('div', { class: 'hinweis' }, 'Ohne Internet: Das ist der Stand vom ' + new Date(u.stand).toLocaleDateString('de-DE') + ', ' + uhrzeit(u.stand) + ' Uhr.') : null,
      w ? h('div', { class: 'hinweis' }, (w === 1 ? '1 Eintrag ist' : w + ' Einträge sind') + ' noch nicht übertragen und hier noch nicht mitgezählt.') : null,
      h('div', { class: 'zahlen', style: 'margin-top:14px' },
        h('div', { class: 'zahl' }, 'Einnahmen', h('b', null, euro(u.einnahmen)), h('span', { class: 'klein' }, u.anzahl + ' bezahlte Termine')),
        h('div', { class: 'zahl' }, 'Ausgaben', h('b', null, euro(u.ausgabenSumme)), h('span', { class: 'klein' }, 'inkl. Fahrten & Abschreibung')),
        h('div', { class: 'zahl breit' }, 'Gewinn ' + u.jahr, h('b', null, euro(u.gewinn)))),
      u.offen > 0 ? h('div', { class: 'hinweis' }, u.offenAnzahl + ' Überweisung(en) über ' + euro(u.offen) + ' sind noch offen. Sie zählen erst, wenn das Geld da ist.') : null,
      h('div', { class: 'karte' },
        h('b', null, 'Kleinunternehmer-Grenze'),
        h('div', null, euro(u.einnahmen) + ' von ' + euro(u.kuGrenze)),
        h('div', { class: 'balken', role: 'img', 'aria-label': anteil + ' Prozent der Grenze erreicht' }, h('i', { style: 'width:' + anteil + '%' })),
        h('p', { class: 'klein', style: 'margin:8px 0 0' }, anteil >= 80 ? 'Achtung: Die Grenze von 25.000 € im Jahr ist bald erreicht. Bitte mit der Steuerberatung sprechen.' : 'Unter 25.000 € im Jahr bleibt es bei der Kleinunternehmerregelung.')),
      h('h3', null, 'Für die Steuererklärung (Anlage EÜR)'),
      h('div', { class: 'karte' },
        h('table', { class: 'elster' }, u.elster.map(function (z) {
          return h('tr', null, h('td', null, z.label, z.hinweis ? [h('br'), h('small', null, z.hinweis)] : null), h('td', { class: 'r' }, euro(z.betrag)));
        })),
        h('p', { class: 'klein', style: 'margin:10px 0 0' }, 'Die Namen entsprechen den Zeilen in ELSTER. Die Zeilennummern ändern sich jedes Jahr, deshalb stehen sie hier nicht.')),
      u.anlagen.length ? [h('h3', null, 'Geräte mit Abschreibung'), h('ul', { class: 'liste' }, u.anlagen.map(function (a) {
        return h('li', null, h('div', { class: 'oben' }, h('span', { class: 'titel' }, a.wofuer), h('span', { class: 'betrag' }, euro(a.afa))),
          h('div', { class: 'klein' }, 'Gekauft am ' + datumDe(a.datum) + ' für ' + euro(a.kosten) + ', ' + a.nd + ' Jahre'));
      }))] : null,
      u.kategorien.length ? [h('h3', null, 'Ausgaben nach Kategorie'), h('div', { class: 'karte' }, h('table', { class: 'elster' }, u.kategorien.map(function (k) {
        return h('tr', null, h('td', null, k.name), h('td', { class: 'r' }, euro(k.summe)));
      })))] : null,
      h('button', { class: 'knopf hell', onclick: function () {
        warte(true, 'Speichere Übersicht …');
        api({ aktion: 'uebersichtSpeichern', jahr: u.jahr }, 60000).then(function (r) { warte(false); S.neueLinks['uebersicht' + u.jahr] = r.url; render(); toast('Als Blatt „' + r.name + '“ gespeichert.'); })
          .catch(function (e) { warte(false); toast(e.netz ? 'Dafür braucht die App Internet.' : fehlertext(e), true); });
      } }, 'Als Tabellenblatt speichern'),
      S.neueLinks['uebersicht' + u.jahr] ? h('a', { class: 'knopf leise', href: S.neueLinks['uebersicht' + u.jahr], target: '_blank', rel: 'noopener' }, 'Tabelle öffnen') : null,
      h('p', { class: 'klein', style: 'margin-top:28px;text-align:center' }, 'Fuß Glück Buch, Version ' + VERSION),
      h('button', { class: 'knopf leise', onclick: function () {
        if (S.q.length) { toast('Es warten noch Änderungen. Bitte erst mit Internet übertragen, dann abmelden.', true); return; }
        abmelden(false);
      } }, 'Abmelden')
    ];
  }

  /* ================================================================ */
  /* Formularfelder                                                   */
  /* ================================================================ */
  var feldZaehler = 0;
  function feldText(label, obj, key, extra) {
    var id = 'f' + (++feldZaehler);
    var el = h('input', Object.assign({ type: 'text', id: id, value: obj[key] || '' }, extra || {}));
    el.addEventListener('input', function () { obj[key] = el.value; });
    return [h('label', { class: 'feld', for: id }, label), el];
  }
  function feldZahl(label, obj, key, hilfe, extra, beiAenderung) {
    var id = 'f' + (++feldZaehler);
    var el = h('input', Object.assign({ type: 'text', inputmode: 'numeric', autocomplete: 'off', id: id, value: obj[key] || '' }, extra || {}));
    el.addEventListener('input', function () { obj[key] = el.value; if (beiAenderung) beiAenderung(); });
    return [h('label', { class: 'feld', for: id }, label), el, hilfe ? h('div', { class: 'klein', style: 'margin-top:6px' }, hilfe) : null];
  }
  function feldDatum(label, obj, key) {
    var id = 'f' + (++feldZaehler);
    var el = h('input', { type: 'date', id: id, value: obj[key] || '' });
    el.addEventListener('input', function () { obj[key] = el.value; });
    el.addEventListener('change', function () { obj[key] = el.value; });
    return [h('label', { class: 'feld', for: id }, label), el];
  }

  /* ================================================================ */
  /* Start                                                            */
  /* ================================================================ */
  function starten() {
    if ('serviceWorker' in navigator) {
      navigator.serviceWorker.register('sw.js').catch(function () {});
    }
    // iOS darf die Daten der App dann nicht von sich aus löschen
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(function () {});

    Promise.all([DB.get('pin'), DB.get('start'), DB.alleVorgaenge()]).then(function (r) {
      S.pin = r[0] || '';
      S.d = r[1] || null;
      S.q = (r[2] || []).sort(function (a, b) { return a.t - b.t; });
      if (S.pin && S.d) {
        zu('home');
        uebertragen({ erzwingen: true });
      } else {
        zu('pin');
      }
    }).catch(function (e) {
      document.getElementById('app').replaceChildren(h('main', null,
        h('h2', null, 'Die App kann ihren Speicher nicht öffnen'),
        h('p', null, 'Bitte die App schließen und neu öffnen. Wenn das nicht hilft: In Safari ist eventuell „Privat“ eingeschaltet.'),
        h('p', { class: 'klein' }, fehlertext(e))));
    });

    // Übertragen, sobald es wieder geht
    window.addEventListener('online', function () { uebertragen({ erzwingen: true }); });
    document.addEventListener('visibilitychange', function () { if (document.visibilityState === 'visible') uebertragen(); });
    setInterval(function () {
      if (document.visibilityState === 'visible' && wartende().length) uebertragen();
    }, 30000);
  }

  // Für die automatischen Tests
  window.__fg = { S: S, uebertragen: uebertragen, eintragen: eintragen };

  starten();
})();
