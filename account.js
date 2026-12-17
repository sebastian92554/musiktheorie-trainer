/**
 * account.js — zentrale Account-Logik für die Musiktrainer
 * =========================================================
 * Server-Account zum geräteübergreifenden Speichern des Fortschritts.
 * Einbinden via <script src="account.js"></script> in allen Trainern + Landing.
 *
 * Backend: separates Apps-Script-Projekt (siehe _apps_script/account_backend.gs).
 * Transport: POST mit Content-Type text/plain → KEIN CORS-Preflight (Phase-0-Regel).
 *
 * Modell:
 *  - Anonym: Fortschritt nur lokal (localStorage, 24-h-Ablauf pro Trainer).
 *  - Account: login führt Server- und lokalen Stand zusammen (seit 17.12.2026; vorher „Server gewinnt“ –
 *    wer abgemeldet geübt hatte, verlor das Geübte beim Anmelden). Hat das Gerät Fortschritt, der nicht im
 *    Konto ist, fragt das UI vorher („Übernehmen“ / „Nur Konto laden“ – auf Schulgeräten kann er von jemand
 *    anderem sein). register seedet den Account aus dem aktuellen lokalen Stand.
 *  - Kein Token-System: Passwort wird in der Sitzung gehalten und bei jedem Schreib-/Lesezugriff mitgesendet
 *    (über HTTPS unbedenklich). Sitzung: „Angemeldet bleiben“ (Standard, eigene Geräte) → localStorage, bleibt
 *    bis zum Abmelden; abgehakt (Schulgeräte) → sessionStorage, endet mit dem Tab, dazu Idle-Logout nach 30 Min.
 *    Vorher lag die Sitzung immer im sessionStorage: Jeder neue Tab war abgemeldet, der Stand wirkte „nicht
 *    gespeichert“ (Rückmeldung einer Nutzerin, 17.12.2026).
 */
(function (global) {
  'use strict';

  var API_URL = 'https://script.google.com/macros/s/AKfycbwOFSpkevlolg75xiy6d4wSYfZroD4yNn22NKI84aQBC8oBaf0K02UWDYmVz6lakjqd/exec';

  // Alle Fortschritts-Keys der 5 Trainer (Tracking-Flags sind NICHT dabei).
  var PROGRESS_KEYS = [
    'notentrainer_quickstart_v1',
    'intervalltrainer_quickstart_progress',
    'dreiklangstrainer_quickstart_v2',
    'tonleitertrainer_quickstart_v1',
    'rhythmustrainer_skilltree_v2'
  ];

  var SESSION_KEY = 'account_session'; // {username, password, remember} – localStorage (remember) oder sessionStorage
  var DAY_MS = 24 * 60 * 60 * 1000;    // Ablauf des anonymen Stands (wie loadProgress in den Trainern)

  // ---------- intern: Session ----------

  function _session() {
    try { return JSON.parse(localStorage.getItem(SESSION_KEY) || sessionStorage.getItem(SESSION_KEY) || 'null'); }
    catch (e) { return null; }
  }
  function _setSession(username, password, remember) {
    _clearSession();
    try { (remember ? localStorage : sessionStorage).setItem(SESSION_KEY, JSON.stringify({ username: username, password: password, remember: !!remember })); }
    catch (e) {}
  }
  function _clearSession() {
    try { sessionStorage.removeItem(SESSION_KEY); } catch (e) {}
    try { localStorage.removeItem(SESSION_KEY); } catch (e) {}
  }

  // ---------- intern: Bundle (alle 5 Keys) ----------

  // Sammelt vorhandene Fortschritts-Keys als {key: rohwert-string}.
  function _gatherBundle() {
    var bundle = {};
    for (var i = 0; i < PROGRESS_KEYS.length; i++) {
      var v = null;
      try { v = localStorage.getItem(PROGRESS_KEYS[i]); } catch (e) {}
      if (v != null) bundle[PROGRESS_KEYS[i]] = v;
    }
    return bundle;
  }

  function _parse(v) {
    try { var o = (typeof v === 'string') ? JSON.parse(v) : v; return (o && typeof o === 'object') ? o : null; }
    catch (e) { return null; }
  }
  function _lsGet(key) { try { return localStorage.getItem(key); } catch (e) { return null; } }
  // Ein Trainer-Stand ist { timestamp, <level>: { mastered: [], attempts: {}, scores: {} }, … } (alle fünf gleich).
  function _isLevel(v) { return !!v && typeof v === 'object' && !Array.isArray(v) && (Array.isArray(v.mastered) || !!v.scores); }
  function _fresh(p) { return !(p.timestamp && Date.now() - p.timestamp > DAY_MS); }
  // timestamp = jetzt: Ein Server-Stand, der älter als 24 h ist, gälte sonst in loadProgress als abgelaufen und würde
  // beim nächsten Laden durch einen leeren ersetzt – und der leere dann ins Konto gespeichert.
  function _stampNow(str) {
    var o = _parse(str); if (!o) return str;
    o.timestamp = Date.now();
    return JSON.stringify(o);
  }

  // Schreibt ein Bundle (JSON-String oder Objekt) zurück in localStorage – Server = Quelle der Wahrheit: Trainer, die
  // das Konto nicht kennt, werden lokal geleert (sonst käme fremder Stand eines Schulgeräts mit dem nächsten save ins Konto).
  function _restoreBundle(data) {
    var bundle = _parse(data);
    if (!bundle) return;
    for (var i = 0; i < PROGRESS_KEYS.length; i++) {
      var key = PROGRESS_KEYS[i];
      if (bundle[key] != null) {
        try { localStorage.setItem(key, _stampNow(bundle[key])); } catch (e) {}
      } else {
        try { localStorage.removeItem(key); } catch (e) {}
      }
    }
  }

  // Zusammenführen je Trainer: gemeisterte Übungen vereinigt, Sterne (scores) und attempts je Übung das Maximum,
  // sonstige Felder lokal vor Server. a = Server, b = lokal.
  function _mergeProgress(a, b) {
    var out = {}, k;
    for (k in a) out[k] = a[k];
    for (k in b) {
      if (!(k in out)) { out[k] = b[k]; continue; }
      if (_isLevel(out[k]) && _isLevel(b[k])) {
        var la = out[k], lb = b[k], m = (la.mastered || []).slice();
        (lb.mastered || []).forEach(function (id) { if (m.indexOf(id) < 0) m.push(id); });
        var merged = {}, f;
        for (f in la) merged[f] = la[f];
        for (f in lb) merged[f] = lb[f];
        merged.mastered = m;
        ['scores', 'attempts'].forEach(function (field) {
          var sa = la[field] || {}, sb = lb[field] || {}, o = {}, id;
          for (id in sa) o[id] = sa[id];
          for (id in sb) o[id] = (typeof o[id] === 'number' && typeof sb[id] === 'number') ? Math.max(o[id], sb[id]) : sb[id];
          merged[field] = o;
        });
        out[k] = merged;
      } else if (k !== 'timestamp') {
        out[k] = b[k];
      }
    }
    return out;
  }
  // Gemeisterte Übungen im (frischen) lokalen Stand, die der Server-Stand nicht hat – Grundlage für die Rückfrage.
  function _localExtra(serverData) {
    var server = _parse(serverData) || {}, n = 0;
    PROGRESS_KEYS.forEach(function (key) {
      var lo = _parse(_lsGet(key)); if (!lo || !_fresh(lo)) return;
      var so = _parse(server[key]) || {};
      for (var lv in lo) {
        if (!_isLevel(lo[lv])) continue;
        var sm = (_isLevel(so[lv]) && so[lv].mastered) || [];
        (lo[lv].mastered || []).forEach(function (id) { if (sm.indexOf(id) < 0) n++; });
      }
    });
    return n;
  }
  // Server-Stand und frischen lokalen Stand zusammenführen und in localStorage schreiben (timestamp = jetzt).
  function _mergeBundle(serverData) {
    var server = _parse(serverData) || {};
    PROGRESS_KEYS.forEach(function (key) {
      var so = _parse(server[key]), lo = _parse(_lsGet(key));
      if (lo && !_fresh(lo)) lo = null;
      var out = (so && lo) ? _mergeProgress(so, lo) : (so || lo);
      if (!out) return;
      out.timestamp = Date.now();
      try { localStorage.setItem(key, JSON.stringify(out)); } catch (e) {}
    });
  }

  // Leert alle Fortschritts-Keys (Logout → sauberes Gerät für den Nächsten).
  function _clearProgress() {
    for (var i = 0; i < PROGRESS_KEYS.length; i++) {
      try { localStorage.removeItem(PROGRESS_KEYS[i]); } catch (e) {}
    }
  }

  // ---------- intern: Transport ----------

  // POST text/plain → JSON. Promise<obj> oder reject bei Netz-/Transportfehler.
  function _post(body) {
    return fetch(API_URL, {
      method: 'POST',
      headers: { 'Content-Type': 'text/plain;charset=utf-8' }, // vermeidet Preflight
      body: JSON.stringify(body),
      redirect: 'follow'
    }).then(function (res) {
      return res.text();
    }).then(function (text) {
      try { return JSON.parse(text); }
      catch (e) { throw new Error('Ungültige Server-Antwort'); }
    });
  }

  // ---------- öffentliche API ----------

  var Account = {
    isLoggedIn: function () { return !!_session(); },
    currentUser: function () { var s = _session(); return s ? s.username : null; },

    // Registrieren: aktuellen lokalen Stand als Startdaten hochladen.
    // Erfolg → { ok:true, recovery_code:'XXXX-XXXX-XXXX' } (Code dem Nutzer EINMAL zeigen!).
    // opts.remember: Sitzung bleibt über den Tab hinaus (localStorage), siehe Kopf.
    register: function (username, password, opts) {
      opts = opts || {};
      return _post({ action: 'register', username: username, password: password, data: _gatherBundle() })
        .then(function (r) {
          if (r && r.ok) _setSession(username, password, opts.remember);
          return r;
        });
    },

    // Login: Server- und lokalen Stand zusammenführen (seit 17.12.2026; vorher „Server gewinnt“). Hat das Gerät
    // gemeisterte Übungen, die nicht im Konto sind, entscheidet opts.decide(anzahl) → Promise<boolean> (Rückfrage im UI);
    // ohne decide wird zusammengeführt. false → nur Konto laden (_restoreBundle). Der zusammengeführte Stand geht
    // sofort ins Konto, sonst gewänne beim nächsten Login wieder der alte Server-Stand.
    login: function (username, password, opts) {
      opts = opts || {};
      return _post({ action: 'login', username: username, password: password })
        .then(function (r) {
          if (!(r && r.ok)) return r;
          var extra = _localExtra(r.data);
          var decide = (extra > 0 && typeof opts.decide === 'function') ? opts.decide(extra) : Promise.resolve(extra > 0);
          return decide.then(function (merge) {
            if (merge) _mergeBundle(r.data); else _restoreBundle(r.data);
            _setSession(username, password, opts.remember);
            var upload = merge ? Account.save().catch(function () { return null; }) : Promise.resolve();
            return upload.then(function () { return r; });
          });
        });
    },

    // Aktuellen lokalen Stand (alle 5 Keys) auf den Server speichern.
    // Schutz: ein LEERES Bundle wird NIE geschrieben (sonst Gefahr, einen guten
    // Server-Stand mit leer zu überschreiben, z.B. nach geleertem localStorage).
    save: function () {
      var s = _session();
      if (!s) return Promise.resolve({ ok: false, error: 'not_logged_in' });
      var bundle = _gatherBundle();
      if (Object.keys(bundle).length === 0) return Promise.resolve({ ok: true, skipped: 'empty' });
      if (_saveState !== null) { _saveState = 'saving'; _renderBar(); }
      return _post({ action: 'save', username: s.username, password: s.password, data: bundle })
        .then(function (r) {
          if (_saveState !== null) { _saveState = (r && r.ok) ? 'saved' : 'unsaved'; _renderBar(); }
          return r;
        })
        .catch(function (e) {
          if (_saveState !== null) { _saveState = 'unsaved'; _renderBar(); }
          throw e;
        });
    },

    // Server-Stand neu in localStorage laden.
    load: function () {
      var s = _session();
      if (!s) return Promise.resolve({ ok: false, error: 'not_logged_in' });
      return _post({ action: 'load', username: s.username, password: s.password })
        .then(function (r) { if (r && r.ok) _restoreBundle(r.data); return r; });
    },

    resetPassword: function (username, recoveryCode, newPassword) {
      return _post({ action: 'reset_password', username: username, recovery_code: recoveryCode, new_password: newPassword });
    },

    deleteAccount: function () {
      var s = _session();
      if (!s) return Promise.resolve({ ok: false, error: 'not_logged_in' });
      return _post({ action: 'delete', username: s.username, password: s.password })
        .then(function (r) { if (r && r.ok) _clearSession(); return r; });
    },

    // Neuen Wiederherstellungs-Code erzeugen (nur angemeldet; der alte wird ungültig).
    // Erfolg → { ok:true, recovery_code:'XXXX-XXXX-XXXX' } (Code dem Nutzer EINMAL zeigen!).
    newRecoveryCode: function () {
      var s = _session();
      if (!s) return Promise.resolve({ ok: false, error: 'not_logged_in' });
      return _post({ action: 'new_recovery_code', username: s.username, password: s.password });
    },

    // Abmelden: letzter Sync (best effort) → Fortschritt + Session leeren.
    logout: function () {
      var s = _session();
      if (!s) { _clearProgress(); return Promise.resolve({ ok: true }); }
      return Account.save().catch(function () { return null; }).then(function () {
        _clearSession();
        _clearProgress();
        return { ok: true };
      });
    },

    // Best-effort-Save beim Verlassen der Seite (sendBeacon, keine Antwort nötig).
    flushBeacon: function () {
      var s = _session();
      if (!s || !global.navigator || !navigator.sendBeacon) return;
      var bundle = _gatherBundle();
      if (Object.keys(bundle).length === 0) return; // leeres Bundle nie schreiben
      try {
        var body = JSON.stringify({ action: 'save', username: s.username, password: s.password, data: bundle });
        navigator.sendBeacon(API_URL, new Blob([body], { type: 'text/plain;charset=UTF-8' }));
      } catch (e) {}
    }
  };

  // Auto-Flush beim Verlassen/Verstecken der Seite (fängt Tab-Wechsel + Schließen).
  if (global.addEventListener) {
    global.addEventListener('pagehide', Account.flushBeacon);
    global.addEventListener('visibilitychange', function () {
      if (global.document && document.visibilityState === 'hidden') Account.flushBeacon();
    });
  }

  // ====================================================================
  // Geteilte UI-Komponente: Modals (Anmelden/Registrieren/Reset) + Toast
  // + Statusleiste. Wird beim Laden selbst injiziert → alle Seiten zeigen
  // EXAKT dieselbe Account-UI. Alle Klassen/IDs sind "acc-"-namespaced,
  // damit nichts mit Trainer-/Landing-CSS kollidiert. Slate-Neutral-Look.
  // Status-Mount: ein Element mit class="account-bar" auf der Seite.
  // Optionaler Hook: Account.onSync = function(reason){...} (z.B. reload).
  // ====================================================================

  var CSS = `
.acc-overlay{position:fixed;inset:0;background:rgba(15,23,42,.55);display:none;align-items:center;justify-content:center;padding:1rem;z-index:1000}
.acc-overlay.active{display:flex}
.acc-modal{background:#fff;border-radius:16px;padding:1.5rem;width:100%;max-width:380px;box-shadow:0 20px 50px rgba(0,0,0,.25);font-family:-apple-system,system-ui,sans-serif;color:#1e293b;line-height:1.5}
.acc-modal h3{margin:0 0 .25rem;font-size:1.1rem}
.acc-modal p.sub{margin:0 0 1rem;color:#64748b;font-size:.88rem}
.acc-modal label{display:block;font-size:.82rem;font-weight:600;margin:.75rem 0 .25rem}
.acc-modal input{width:100%;padding:.6rem .7rem;border:1px solid #cbd5e1;border-radius:9px;font:inherit;box-sizing:border-box}
.acc-modal label.acc-check{display:flex;align-items:center;gap:.5rem;font-size:.88rem;font-weight:500;margin:.9rem 0 0;cursor:pointer}
.acc-check input{width:auto;margin:0;accent-color:#334155}
.acc-check-hint{margin:.2rem 0 0 1.55rem;font-size:.78rem;color:#64748b;line-height:1.4}
.acc-actions{display:flex;gap:.6rem;margin-top:1.25rem}
.acc-actions button{flex:1}
.acc-btn{font:inherit;font-weight:600;border:none;border-radius:9px;padding:.6rem 1.1rem;cursor:pointer;background:#334155;color:#fff}
.acc-btn:hover{background:#1e293b}
.acc-btn.ghost{background:#f1f5f9;color:#334155}
.acc-btn.ghost:hover{background:#e2e8f0}
.acc-btn.link{background:none;color:#334155;padding:.2rem;text-decoration:underline;font-weight:500;flex:none}
.acc-warn-red{background:#fef2f2;border:1px solid #fecaca;color:#b91c1c;border-radius:9px;padding:.6rem .75rem;font-size:.83rem;margin-top:.85rem}
.acc-hint-green{background:#ecfdf5;border:1px solid #6ee7b7;color:#065f46;border-radius:9px;padding:1.1rem .7rem;font-size:1.05rem;font-weight:700;text-align:center}
.acc-reccode{font-family:monospace;font-size:1.35rem;letter-spacing:1px;text-align:center;background:#f1f5f9;color:#1e293b;border:2px dashed #334155;border-radius:10px;padding:.85rem;margin:.5rem 0 .75rem}
.acc-msg{font-size:.85rem;margin-top:.85rem;min-height:1.2em}
.acc-msg.ok{color:#10b981}.acc-msg.bad{color:#ef4444}
.acc-toast{position:fixed;left:50%;bottom:24px;transform:translateX(-50%) translateY(20px);background:#0f172a;color:#fff;padding:.7rem 1.1rem;border-radius:10px;font-size:.9rem;opacity:0;pointer-events:none;transition:opacity .25s,transform .25s;z-index:1001;box-shadow:0 8px 24px rgba(0,0,0,.25);font-family:-apple-system,system-ui,sans-serif}
.acc-toast.show{opacity:1;transform:translateX(-50%) translateY(0)}
.acc-toast.bad{background:#b91c1c}
.account-bar{display:inline-flex;align-items:center;gap:.6rem;flex-wrap:wrap;font-family:-apple-system,system-ui,sans-serif}
.account-bar .acc-who{font-weight:600;font-size:.9rem;color:#334155}
.account-bar .acc-who small{color:#64748b;font-weight:400}
.acc-status{display:inline-flex;align-items:center}
.acc-status-saved{color:#16a34a}
.acc-status-saving{color:#64748b}
.acc-status-unsaved{color:#dc2626}
@keyframes acc-rot{to{transform:rotate(360deg)}}
.acc-spin{animation:acc-rot .8s linear infinite}
.acc-btn.danger{background:#dc2626;color:#fff}
.acc-btn.danger:hover{background:#b91c1c}
.acc-icon{background:none;color:#64748b;padding:.35rem;display:inline-flex;align-items:center}
.acc-icon:hover{background:#f1f5f9;color:#334155}
.acc-settings-list{display:flex;flex-direction:column;gap:.4rem;margin-top:.5rem}
.acc-settings-item{display:block;width:100%;text-align:left;background:#f8fafc;border:1px solid #e2e8f0;border-radius:9px;padding:.6rem .75rem;cursor:pointer;font:inherit;font-weight:600;color:#334155}
.acc-settings-item:hover{background:#f1f5f9}
.acc-settings-item.danger{color:#dc2626}
`;

  var HTML = `
<div class="acc-overlay" id="acc-m-register"><div class="acc-modal">
  <div id="acc-reg-form">
    <h3>Registrieren</h3>
    <p class="sub">Erstelle ein Konto, um deinen Fortschritt geräteübergreifend zu speichern.</p>
    <div class="acc-warn-red">Wähle <b>NICHT deinen echten Namen</b> — denk dir einen Fantasienamen aus.</div>
    <label>Nutzername</label>
    <input id="acc-reg-user" autocomplete="off" placeholder="z. B. NotenNinja">
    <label>Passwort</label>
    <input id="acc-reg-pw" type="password" autocomplete="new-password">
    <label class="acc-check"><input type="checkbox" id="acc-reg-remember" checked> Angemeldet bleiben</label>
    <p class="acc-check-hint">Auf einem Schulgerät oder fremden Gerät: Häkchen weg, dann endet die Anmeldung mit dem Tab.</p>
    <div class="acc-msg" id="acc-reg-msg"></div>
    <div class="acc-actions">
      <button class="acc-btn ghost" data-acc="close">Abbrechen</button>
      <button class="acc-btn" data-acc="reg-submit">Registrieren</button>
    </div>
  </div>
  <div id="acc-reg-success" style="display:none">
    <div class="acc-hint-green">Konto erstellt!</div>
    <p style="margin:.85rem 0 0;font-size:.9rem">Schreib dir diesen <b>Wiederherstellungs-Code</b> auf für den Fall, dass du dein Passwort vergessen solltest.</p>
    <div class="acc-reccode" id="acc-reg-code"></div>
    <button class="acc-btn ghost" id="acc-reg-copy" style="width:100%">Code kopieren</button>
    <div class="acc-warn-red" style="margin-top:.9rem">⚠️ <b>Wichtig:</b> Bewahre deinen <b>Nutzernamen</b> und diesen <b>Code</b> gut auf. Vergisst du den Nutzernamen — oder Passwort <b>und</b> Code — ist dein Konto nicht wiederherstellbar und dein gesamter Fortschritt <b>unwiderruflich verloren</b>.</div>
    <div class="acc-actions"><button class="acc-btn" data-acc="close">Fertig</button></div>
  </div>
</div></div>

<div class="acc-overlay" id="acc-m-login"><div class="acc-modal">
  <h3>Anmelden</h3>
  <p class="sub">Melde dich an, um deinen gespeicherten Fortschritt zu laden.</p>
  <label>Nutzername</label>
  <input id="acc-log-user" autocomplete="off">
  <label>Passwort</label>
  <input id="acc-log-pw" type="password" autocomplete="current-password">
  <label class="acc-check"><input type="checkbox" id="acc-log-remember" checked> Angemeldet bleiben</label>
  <p class="acc-check-hint">Auf einem Schulgerät oder fremden Gerät: Häkchen weg, dann endet die Anmeldung mit dem Tab.</p>
  <div style="margin-top:.6rem"><button class="acc-btn link" data-acc="open-reset">Passwort vergessen?</button></div>
  <div class="acc-msg" id="acc-log-msg"></div>
  <div class="acc-actions">
    <button class="acc-btn ghost" data-acc="close">Abbrechen</button>
    <button class="acc-btn" data-acc="login-submit">Anmelden</button>
  </div>
</div></div>

<div class="acc-overlay" id="acc-m-reset"><div class="acc-modal">
  <div id="acc-res-form">
    <h3>Passwort zurücksetzen</h3>
    <p class="sub">Mit deinem Wiederherstellungs-Code kannst du ein neues Passwort setzen.</p>
    <label>Nutzername</label>
    <input id="acc-res-user" autocomplete="off">
    <label>Wiederherstellungs-Code</label>
    <input id="acc-res-code" placeholder="XXXX-XXXX-XXXX" autocomplete="off">
    <label>Neues Passwort</label>
    <input id="acc-res-pw" type="password" autocomplete="new-password">
    <div class="acc-msg" id="acc-res-msg"></div>
    <div class="acc-actions">
      <button class="acc-btn ghost" data-acc="close">Abbrechen</button>
      <button class="acc-btn" data-acc="reset-submit">Zurücksetzen</button>
    </div>
  </div>
  <div id="acc-res-success" style="display:none">
    <div class="acc-hint-green">Passwort geändert!</div>
    <p style="margin:.85rem 0 0;font-size:.9rem">Dein alter Code ist jetzt ungültig. Schreib dir den <b>neuen Wiederherstellungs-Code</b> auf:</p>
    <div class="acc-reccode" id="acc-res-newcode"></div>
    <button class="acc-btn ghost" id="acc-res-copy" style="width:100%">Code kopieren</button>
    <div class="acc-warn-red" style="margin-top:.9rem">⚠️ <b>Wichtig:</b> Bewahre deinen <b>Nutzernamen</b> und diesen <b>Code</b> gut auf. Vergisst du den Nutzernamen — oder Passwort <b>und</b> Code — ist dein Konto nicht wiederherstellbar und dein Fortschritt <b>unwiderruflich verloren</b>.</div>
    <div class="acc-actions"><button class="acc-btn" data-acc="close">Fertig</button></div>
  </div>
</div></div>

<div class="acc-overlay" id="acc-m-settings"><div class="acc-modal">
  <h3>Einstellungen</h3>
  <div class="acc-settings-list">
    <button class="acc-settings-item" data-acc="open-newcode">Neuen Wiederherstellungs-Code erzeugen</button>
    <button class="acc-settings-item danger" data-acc="open-delete">Konto löschen</button>
    <!-- künftige Einträge hier (z.B. Auswertung) -->
  </div>
  <div class="acc-actions"><button class="acc-btn ghost" data-acc="close">Schließen</button></div>
</div></div>

<div class="acc-overlay" id="acc-m-delete"><div class="acc-modal">
  <h3>Konto löschen</h3>
  <p class="sub">Möchtest du dein Konto wirklich löschen?</p>
  <div class="acc-warn-red">⚠️ Dein Konto und dein gesamter gespeicherter Fortschritt werden <b>unwiderruflich gelöscht</b>. Lokales Üben bleibt weiter möglich.</div>
  <div class="acc-msg" id="acc-del-msg"></div>
  <div class="acc-actions">
    <button class="acc-btn ghost" data-acc="close">Abbrechen</button>
    <button class="acc-btn danger" data-acc="delete-confirm">Endgültig löschen</button>
  </div>
</div></div>

<div class="acc-overlay" id="acc-m-newcode"><div class="acc-modal">
  <div id="acc-nc-form">
    <h3>Neuen Wiederherstellungs-Code erzeugen</h3>
    <p class="sub">Mit dem Code kannst du ein neues Passwort setzen, falls du deins vergisst.</p>
    <div class="acc-warn-red">⚠️ Dein bisheriger Code wird ungültig.</div>
    <div class="acc-msg" id="acc-nc-msg"></div>
    <div class="acc-actions">
      <button class="acc-btn ghost" data-acc="close">Abbrechen</button>
      <button class="acc-btn" data-acc="newcode-submit">Neuen Code erzeugen</button>
    </div>
  </div>
  <div id="acc-nc-success" style="display:none">
    <div class="acc-hint-green">Neuer Code erzeugt!</div>
    <p style="margin:.85rem 0 0;font-size:.9rem">Dein alter Code ist jetzt ungültig. Schreib dir den <b>neuen Wiederherstellungs-Code</b> auf:</p>
    <div class="acc-reccode" id="acc-nc-code"></div>
    <button class="acc-btn ghost" id="acc-nc-copy" style="width:100%">Code kopieren</button>
    <div class="acc-warn-red" style="margin-top:.9rem">⚠️ <b>Wichtig:</b> Bewahre deinen <b>Nutzernamen</b> und diesen <b>Code</b> gut auf. Vergisst du den Nutzernamen — oder Passwort <b>und</b> Code — ist dein Konto nicht wiederherstellbar und dein Fortschritt <b>unwiderruflich verloren</b>.</div>
    <div class="acc-actions"><button class="acc-btn" data-acc="close">Fertig</button></div>
  </div>
</div></div>

<div class="acc-overlay" id="acc-m-confirm"><div class="acc-modal">
  <h3 id="acc-confirm-title"></h3>
  <p class="sub" id="acc-confirm-text" style="white-space:pre-line"></p>
  <div class="acc-actions">
    <button class="acc-btn ghost" data-acc="close" id="acc-confirm-cancel">Abbrechen</button>
    <button class="acc-btn" data-acc="confirm-ok" id="acc-confirm-ok">OK</button>
  </div>
</div></div>

<div class="acc-toast" id="acc-toast"></div>
`;

  function _el(id) { return document.getElementById(id); }
  function _show(id, on) { var e = _el(id); if (e) e.style.display = on ? '' : 'none'; }
  function _esc(s) { return String(s).replace(/[&<>]/g, function (c) { return { '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]; }); }

  var ERR = {
    bad_username: 'Nutzername: 3–30 Zeichen.',
    bad_password: 'Passwort: mindestens 4 Zeichen.',
    bad_data: 'Fortschritts-Daten ungültig.',
    username_taken: 'Name schon vergeben — bitte einen anderen wählen.',
    invalid_credentials: 'Name oder Passwort falsch.',
    invalid_recovery: 'Wiederherstellungs-Code stimmt nicht.',
    unknown_action: 'Unbekannte Aktion.',
    not_logged_in: 'Du bist nicht mehr angemeldet.',
    server_error: 'Serverfehler — bitte später erneut.'
  };
  function _errText(r) { return (r && r.error && ERR[r.error]) ? ERR[r.error] : 'Unerwarteter Fehler.'; }
  function _setMsg(id, text, ok) { var el = _el(id); if (!el) return; el.textContent = text; el.className = 'acc-msg ' + (ok ? 'ok' : 'bad'); }

  var _toastT;
  function _toast(msg, bad) {
    var t = _el('acc-toast'); if (!t) return;
    t.textContent = msg; t.className = 'acc-toast show' + (bad ? ' bad' : '');
    clearTimeout(_toastT);
    _toastT = setTimeout(function () { t.className = 'acc-toast' + (bad ? ' bad' : ''); }, 2200);
  }

  function _openModal(id) { _closeModals(); var m = _el(id); if (m) m.classList.add('active'); }
  // Registrieren: Öffnen und Abbruch des Fensters melden (seit 8.12.2026; die Konto-Blase wurde oft gezeigt, aber
  // niemand registrierte sich – ob das Fenster überhaupt aufgeht, war nicht zu sehen).
  var _regKeep = false;   // Erfolgsfall öffnet das Fenster mit dem Code neu – kein Abbruch
  function _openRegister() { _openModal('acc-m-register'); _track('reg_open'); }
  // Allgemeiner Bestätigungsdialog im selben Look (z. B. „Fortschritt zurücksetzen“ in den Trainern).
  // Account.confirm({ title, text, ok, cancel, danger }) → Promise<boolean>; Abbrechen, Escape und Tipp auf den Hintergrund lösen false aus.
  var _confirmResolve = null;
  Account.confirm = function (o) {
    o = o || {};
    _el('acc-confirm-title').textContent = o.title || '';
    _el('acc-confirm-text').textContent = o.text || '';
    var ok = _el('acc-confirm-ok'); ok.textContent = o.ok || 'OK'; ok.className = 'acc-btn' + (o.danger ? ' danger' : '');
    _el('acc-confirm-cancel').textContent = o.cancel || 'Abbrechen';
    return new Promise(function (resolve) { _openModal('acc-m-confirm'); _confirmResolve = resolve; });
  };
  function _closeModals() {
    if (_confirmResolve) { var rz = _confirmResolve; _confirmResolve = null; rz(false); }
    var regM = _el('acc-m-register'), regF = _el('acc-reg-form');
    if (!_regKeep && regM && regM.classList.contains('active') && regF && regF.style.display !== 'none') _track('reg_cancel');
    var ov = document.querySelectorAll('.acc-overlay');
    for (var i = 0; i < ov.length; i++) ov[i].classList.remove('active');
    ['acc-reg-msg', 'acc-log-msg', 'acc-res-msg', 'acc-del-msg', 'acc-nc-msg'].forEach(function (i) { var e = _el(i); if (e) e.textContent = ''; });
    _show('acc-reg-form', true); _show('acc-reg-success', false);
    _show('acc-res-form', true); _show('acc-res-success', false);
    _show('acc-nc-form', true); _show('acc-nc-success', false);
    // Gezeigte Codes nicht im DOM stehen lassen (Schulgeräte): nach „Fertig“ sind sie weg.
    ['acc-reg-code', 'acc-res-newcode', 'acc-nc-code'].forEach(function (i) { var e = _el(i); if (e) e.textContent = ''; });
    ['acc-reg-user', 'acc-reg-pw', 'acc-log-user', 'acc-log-pw', 'acc-res-user', 'acc-res-code', 'acc-res-pw']
      .forEach(function (i) { var e = _el(i); if (e) e.value = ''; });
  }

  function _wireCopy(btnId, code) {
    var b = _el(btnId); if (!b) return;
    b.textContent = 'Code kopieren';
    b.onclick = function () { if (navigator.clipboard) navigator.clipboard.writeText(code).then(function () { b.textContent = 'kopiert'; }); };
  }

  // Solange eine Anfrage läuft, schließt kein Weg das Fenster (Abbrechen, Escape, Hintergrund): Die Antwort auf „Registrieren“
  // bringt den einmaligen Wiederherstellungs-Code – käme sie in ein geschlossenes Fenster, wäre das Konto angelegt und der Code weg.
  var _busy = false;
  // Konto-Ereignis ins Tracking (seit 29.11.2026; Event 'account', payload.act, nie der Nutzername): über den Tracker der
  // Seite – Trainer: `tracker._send` (dieselbe sessionId wie die Konto-Blase, so ist „Blase → Registrierung“ zählbar),
  // Landing: `_trackLanding`. Beide sind top-level im Seitenskript deklariert, darum typeof statt window.*.
  function _track(act) {
    try {
      if (typeof tracker !== 'undefined' && tracker && typeof tracker._send === 'function' && tracker.sessionId) tracker._send('account', { act: act });
      else if (typeof _trackLanding === 'function') _trackLanding('account', 'Landing', { act: act });
    } catch (e) {}
  }
  function _doRegister() {
    if (_busy) return;
    var u = _el('acc-reg-user').value.trim(), p = _el('acc-reg-pw').value;
    _setMsg('acc-reg-msg', '…', true);
    _busy = true;
    Account.register(u, p, { remember: _checked('acc-reg-remember') }).then(function (r) {
      _busy = false;
      if (r && r.ok) {
        _regKeep = true; _openModal('acc-m-register'); _regKeep = false;   // falls doch geschlossen: Fenster mit dem Code wieder zeigen
        _el('acc-reg-code').textContent = r.recovery_code;
        _wireCopy('acc-reg-copy', r.recovery_code);
        _show('acc-reg-form', false); _show('acc-reg-success', true);
        _renderBar();
        _track('register');
      } else { _setMsg('acc-reg-msg', _errText(r), false); }
    }).catch(function () { _busy = false; _setMsg('acc-reg-msg', 'Keine Verbindung zum Server.', false); });
  }

  function _doLogin() {
    if (_busy) return;
    var u = _el('acc-log-user').value.trim(), p = _el('acc-log-pw').value;
    _setMsg('acc-log-msg', '…', true);
    _busy = true;
    Account.login(u, p, { remember: _checked('acc-log-remember'), decide: _askMerge }).then(function (r) {
      _busy = false;
      if (r && r.ok) { _closeModals(); _renderBar(); _track('login'); if (typeof Account.onSync === 'function') Account.onSync('login'); }
      else { _setMsg('acc-log-msg', _errText(r), false); }
    }).catch(function () { _busy = false; _setMsg('acc-log-msg', 'Keine Verbindung zum Server.', false); });
  }

  function _checked(id) { var e = _el(id); return !!(e && e.checked); }
  // Rückfrage vor dem Zusammenführen: Das Gerät hat gemeisterte Übungen, die nicht im Konto sind – eigenes Üben ohne
  // Anmeldung oder, auf einem Schulgerät, jemand anderes. Während der Rückfrage ist _busy aus, sonst ließe sich der
  // Dialog nicht schließen; Escape/Hintergrund = „Nur Konto laden“.
  function _askMerge(extra) {
    _busy = false;
    return Account.confirm({
      title: 'Fortschritt übernehmen?',
      text: 'Auf diesem Gerät ' + (extra === 1 ? 'ist eine Übung gespeichert, die' : 'sind ' + extra + ' Übungen gespeichert, die') +
        ' noch nicht in deinem Konto ' + (extra === 1 ? 'ist' : 'sind') + '. Soll das in dein Konto übernommen werden?\n\nHat hier jemand anderes geübt, wähle „Nur Konto laden“.',
      ok: 'Übernehmen', cancel: 'Nur Konto laden'
    }).then(function (ok) { _busy = true; return ok; });
  }

  function _doReset() {
    if (_busy) return;
    var u = _el('acc-res-user').value.trim(), c = _el('acc-res-code').value.trim(), p = _el('acc-res-pw').value;
    _setMsg('acc-res-msg', '…', true);
    _busy = true;
    Account.resetPassword(u, c, p).then(function (r) {
      _busy = false;
      if (r && r.ok) {
        _openModal('acc-m-reset');   // falls doch geschlossen: Fenster mit dem neuen Code wieder zeigen
        _el('acc-res-newcode').textContent = r.recovery_code;
        _wireCopy('acc-res-copy', r.recovery_code);
        _show('acc-res-form', false); _show('acc-res-success', true);
      } else { _setMsg('acc-res-msg', _errText(r), false); }
    }).catch(function () { _busy = false; _setMsg('acc-res-msg', 'Keine Verbindung zum Server.', false); });
  }

  function _doLogout() {
    Account.logout().then(function () { _renderBar(); _toast('Abgemeldet.'); _track('logout'); if (typeof Account.onSync === 'function') Account.onSync('logout'); });
  }

  function _doDelete() {
    if (_busy) return;
    _setMsg('acc-del-msg', '…', true);
    _busy = true;
    Account.deleteAccount().then(function (r) {
      _busy = false;
      if (r && r.ok) { _closeModals(); _renderBar(); _toast('Konto gelöscht.'); _track('delete'); }
      else { _setMsg('acc-del-msg', _errText(r), false); }
    }).catch(function () { _busy = false; _setMsg('acc-del-msg', 'Keine Verbindung zum Server.', false); });
  }

  // Neuer Wiederherstellungs-Code (Einstellungen): wie Registrieren/Reset – während der Anfrage gesperrt,
  // danach der Code einmalig im selben Fenster, das nur „Fertig“ schließt (_codeShowing).
  function _doNewCode() {
    if (_busy) return;
    _setMsg('acc-nc-msg', '…', true);
    _busy = true;
    Account.newRecoveryCode().then(function (r) {
      _busy = false;
      if (r && r.ok) {
        _openModal('acc-m-newcode');   // falls doch geschlossen: Fenster mit dem neuen Code wieder zeigen
        _el('acc-nc-code').textContent = r.recovery_code;
        _wireCopy('acc-nc-copy', r.recovery_code);
        _show('acc-nc-form', false); _show('acc-nc-success', true);
        _track('newcode');
      } else { _setMsg('acc-nc-msg', _errText(r), false); }
    }).catch(function () { _busy = false; _setMsg('acc-nc-msg', 'Keine Verbindung zum Server.', false); });
  }

  var _saveState = null; // null = aus | 'saved' | 'saving' | 'unsaved' (Office-365-artig)

  function _statusIcon() {
    if (!_saveState) return '';
    var icons = {
      saved: '<span class="acc-status acc-status-saved" title="Fortschritt gespeichert"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M19 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h11l5 5v11a2 2 0 0 1-2 2z"/><polyline points="17 21 17 13 7 13 7 21"/><polyline points="7 3 7 8 15 8"/></svg></span>',
      saving: '<span class="acc-status acc-status-saving" title="Wird gespeichert…"><svg class="acc-spin" width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round"><path d="M21 12a9 9 0 1 1-6.219-8.56"/></svg></span>',
      unsaved: '<span class="acc-status acc-status-unsaved" title="Nicht gespeichert"><svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M10.29 3.86 1.82 18a2 2 0 0 0 1.71 3h16.94a2 2 0 0 0 1.71-3L13.71 3.86a2 2 0 0 0-3.42 0z"/><line x1="12" y1="9" x2="12" y2="13"/><line x1="12" y1="17" x2="12.01" y2="17"/></svg></span>'
    };
    return ' ' + (icons[_saveState] || '');
  }

  function _renderBar() {
    var mounts = document.querySelectorAll('.account-bar');
    if (!mounts.length) return;
    var html = Account.isLoggedIn()
      ? '<span class="acc-who">' + _esc(Account.currentUser()) + ' <small>· angemeldet</small></span>' +
        _statusIcon() +
        '<button class="acc-btn ghost" data-acc="logout">Abmelden</button>' +
        '<button class="acc-btn acc-icon" data-acc="open-settings" title="Einstellungen" aria-label="Einstellungen"><svg width="16" height="16" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.65 1.65 0 0 0 .33 1.82l.06.06a2 2 0 0 1-2.83 2.83l-.06-.06a1.65 1.65 0 0 0-1.82-.33 1.65 1.65 0 0 0-1 1.51V21a2 2 0 0 1-4 0v-.09A1.65 1.65 0 0 0 9 19.4a1.65 1.65 0 0 0-1.82.33l-.06.06a2 2 0 0 1-2.83-2.83l.06-.06a1.65 1.65 0 0 0 .33-1.82 1.65 1.65 0 0 0-1.51-1H3a2 2 0 0 1 0-4h.09A1.65 1.65 0 0 0 4.6 9a1.65 1.65 0 0 0-.33-1.82l-.06-.06a2 2 0 0 1 2.83-2.83l.06.06a1.65 1.65 0 0 0 1.82.33H9a1.65 1.65 0 0 0 1-1.51V3a2 2 0 0 1 4 0v.09a1.65 1.65 0 0 0 1 1.51 1.65 1.65 0 0 0 1.82-.33l.06-.06a2 2 0 0 1 2.83 2.83l-.06.06a1.65 1.65 0 0 0-.33 1.82V9a1.65 1.65 0 0 0 1.51 1H21a2 2 0 0 1 0 4h-.09a1.65 1.65 0 0 0-1.51 1z"/></svg></button>'
      : '<button class="acc-btn ghost" data-acc="open-login">Anmelden</button>' +
        '<button class="acc-btn" data-acc="open-register">Registrieren</button>';
    for (var i = 0; i < mounts.length; i++) mounts[i].innerHTML = html;
  }

  function _onClick(e) {
    var t = e.target && e.target.closest ? e.target.closest('[data-acc]') : null;
    if (!t) return;
    switch (t.getAttribute('data-acc')) {
      case 'close': if (!_busy) _closeModals(); break;
      case 'reg-submit': _doRegister(); break;
      case 'login-submit': _doLogin(); break;
      case 'reset-submit': _doReset(); break;
      case 'open-login': _openModal('acc-m-login'); break;
      case 'open-register': _openRegister(); break;
      case 'open-reset': _openModal('acc-m-reset'); break;
      case 'logout': _doLogout(); break;
      case 'open-settings': _openModal('acc-m-settings'); break;
      case 'open-delete': _openModal('acc-m-delete'); break;
      case 'open-newcode': _openModal('acc-m-newcode'); break;
      case 'newcode-submit': _doNewCode(); break;
      case 'delete-confirm': _doDelete(); break;
      case 'confirm-ok': { var r = _confirmResolve; _confirmResolve = null; _closeModals(); if (r) r(true); break; }
    }
  }

  // ---- Idle-Auto-Logout (Schulgeräte-Schutz; nicht bei „Angemeldet bleiben“ – dort ist das Gerät das eigene) ----
  var IDLE_MS = 30 * 60 * 1000; // 30 Minuten Inaktivität
  var _lastActivity = Date.now();
  function _markActivity() { _lastActivity = Date.now(); }
  function _idleCheck() {
    var s = _session();
    if (s && !s.remember && (Date.now() - _lastActivity) > IDLE_MS) {
      Account.logout().then(function () {
        _renderBar();
        _toast('Wegen Inaktivität abgemeldet.');
        if (typeof Account.onSync === 'function') Account.onSync('idle');
      });
    }
  }

  function _mountUI() {
    if (_el('acc-toast')) return; // schon montiert
    var style = document.createElement('style'); style.textContent = CSS; document.head.appendChild(style);
    var wrap = document.createElement('div'); wrap.innerHTML = HTML;
    while (wrap.firstChild) document.body.appendChild(wrap.firstChild);
    document.addEventListener('click', _onClick);
    // Schließen wie auf den meisten Seiten: Escape und Tipp auf den dunklen Hintergrund (nur wenn Drücken und Loslassen
    // beide auf dem Hintergrund liegen, damit eine Textauswahl im Fenster den Dialog nicht schließt).
    // Ausnahme: Solange ein Wiederherstellungs-Code im Fenster steht (Registrieren, Passwort-Reset, neuer Code aus den
    // Einstellungen), schließt nur „Fertig“ – der Code wird genau einmal gezeigt (Server speichert nur den Hash), ein
    // versehentlicher Tipp daneben würde ihn unwiederbringlich verlieren. Ebenso gesperrt, solange eine Anfrage läuft (_busy).
    function _codeShowing() {
      if (_busy) return true;
      var pairs = [['acc-reg-success', 'acc-m-register'], ['acc-res-success', 'acc-m-reset'], ['acc-nc-success', 'acc-m-newcode']];
      for (var i = 0; i < pairs.length; i++) {
        var box = _el(pairs[i][0]), modal = _el(pairs[i][1]);
        if (box && modal && box.style.display !== 'none' && modal.classList.contains('active')) return true;
      }
      return false;
    }
    document.addEventListener('keydown', function (e) { if (e.key === 'Escape' && document.querySelector('.acc-overlay.active') && !_codeShowing()) _closeModals(); });
    var _downOnOverlay = false;
    document.addEventListener('mousedown', function (e) { _downOnOverlay = !!(e.target && e.target.classList && e.target.classList.contains('acc-overlay')); });
    document.addEventListener('click', function (e) { if (_downOnOverlay && e.target && e.target.classList && e.target.classList.contains('acc-overlay') && !_codeShowing()) _closeModals(); _downOnOverlay = false; });
    _renderBar();
    // Aktivität verfolgen + jede Minute auf 60-Min-Inaktivität prüfen
    ['mousemove', 'mousedown', 'keydown', 'touchstart', 'scroll'].forEach(function (ev) {
      document.addEventListener(ev, _markActivity, { passive: true });
    });
    setInterval(_idleCheck, 60000);
  }

  // UI-Hooks nach außen (z.B. für einen eigenen „Anmelden"-Button im Header)
  Account.openLogin = function () { _openModal('acc-m-login'); };
  Account.openRegister = function () { _openRegister(); };
  Account.renderBar = _renderBar;
  Account.toast = _toast;
  // Status-Anzeige aktivieren (Trainer rufen das beim Laden auf; Landing nicht).
  Account.enableSaveStatus = function () { _saveState = 'saved'; _renderBar(); };
  Account.saveStatus = function (s) { _saveState = s; _renderBar(); };

  if (global.document) {
    if (document.readyState === 'loading') document.addEventListener('DOMContentLoaded', _mountUI);
    else _mountUI();
  }

  global.Account = Account;
})(window);
