/* Piano Post — calendario verticale dei contenuti, con Google Drive come archivio condiviso.
 *
 * Struttura su Drive (dentro ROOT_FOLDER_ID). Le cartelle vengono create SOLO quando servono:
 *   2026-11-27/
 *     1 - Da editare/   ← colonna "Da editare"   (creata al primo file)
 *     2 - Reference/    ← colonna "Reference"    (creata al primo file)
 *     3 - Finito/       ← colonna "Finito"       (creata al primo file)
 *     meta.json         ← note + dettagli del post (creato alla prima nota/modifica)
 *     commenti.json     ← formato precedente: se meta.json non esiste viene letto per retrocompatibilità
 *
 * Tutti i dati vivono su Drive: chi ha accesso alla cartella vede le stesse cose.
 *
 * Indice del file:
 *   1. Configurazione e utilità
 *   2. Autenticazione (token OAuth + rinnovo silenzioso)
 *   3. Client Drive (retry/backoff, limitatore di concorrenza)
 *   4. Upload resumable a chunk
 *   5. Stato e cartelle on-demand
 *   6. Sincronizzazione (query raggruppate + cache)
 *   7. File: upload, spostamento (drag & drop), cestino
 *   8. Metadati del giorno (meta.json) senza race condition
 *   9. Anteprima (lightbox)
 *  10. Interfaccia
 *  11. Avvio
 */
(() => {
  'use strict';

  // ================================================================ 1. CONFIG E UTILITÀ
  const CFG = window.APP_CONFIG || {};
  const ROOT = normalizeFolderId(CFG.ROOT_FOLDER_ID);
  const SCOPES = 'https://www.googleapis.com/auth/drive';
  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
  const FOLDER_MIME = 'application/vnd.google-apps.folder';
  const META_FILE = 'meta.json';
  const LEGACY_NOTES_FILE = 'commenti.json';
  const FILE_FIELDS = 'id,name,mimeType,size,webViewLink,iconLink,createdTime,parents';

  const COLUMNS = [
    { key: 'edit',  label: 'Da editare', folder: '1 - Da editare' },
    { key: 'ref',   label: 'Reference',  folder: '2 - Reference' },
    { key: 'final', label: 'Finito',     folder: '3 - Finito' },
  ];

  // Valori selezionabili nei "Dettagli post" (estendibili: basta aggiungere voci).
  const PLATFORMS = CFG.PLATFORMS || ['Instagram', 'TikTok', 'YouTube', 'Facebook', 'LinkedIn', 'X', 'Altro'];
  const STATUSES = CFG.STATUSES || ['Idea', 'In lavorazione', 'Da approvare', 'Approvato', 'Pubblicato'];

  const INITIAL_DAYS = Number(CFG.INITIAL_DAYS) || Number(CFG.DAYS_TO_SHOW) || 14;
  const MORE_DAYS = Number(CFG.MORE_DAYS) || 30;

  const MAX_RETRIES = 5;          // tentativi su 429 / 5xx / errori di rete
  const MAX_PARALLEL = 6;         // richieste Drive contemporanee
  const UPLOAD_CHUNK = 8 * 1024 * 1024; // deve essere multiplo di 256 KB
  const QUERY_CHUNK = 25;         // quanti nomi/ID mettere in una singola query `q`

  const $ = (sel) => document.querySelector(sel);
  const qs = (o) => new URLSearchParams(o).toString();
  const qEsc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const chunks = (arr, n) => Array.from({ length: Math.ceil(arr.length / n) }, (_, i) => arr.slice(i * n, i * n + n));

  function normalizeFolderId(value) {
    if (typeof value !== 'string') return '';
    const input = value.trim();
    if (!input) return '';
    if (!/^https?:\/\//i.test(input)) return input;
    try {
      const url = new URL(input);
      const match = url.hostname === 'drive.google.com' && url.pathname.match(/\/folders\/([^/]+)/);
      return match ? decodeURIComponent(match[1]) : '';
    } catch (_) {
      return '';
    }
  }

  const cleanNullPlaceholder = (value) =>
    typeof value === 'string' && /^(?:null)+$/i.test(value.trim()) ? '' : value;

  function el(tag, attrs = {}, ...children) {
    const n = document.createElement(tag);
    for (const [k, v] of Object.entries(attrs)) {
      if (v == null || v === false) continue;
      if (k === 'class') n.className = v;
      else if (k === 'text') n.textContent = v;
      else if (k.startsWith('on')) n.addEventListener(k.slice(2), v);
      else n.setAttribute(k, v === true ? '' : v);
    }
    for (const c of children.flat()) if (c != null) n.append(c);
    return n;
  }

  function dateKey(d) {
    return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
  }

  function fmtSize(b) {
    b = Number(b);
    if (!b) return '';
    const u = ['B', 'KB', 'MB', 'GB'];
    let i = 0;
    while (b >= 1024 && i < u.length - 1) { b /= 1024; i++; }
    return `${b.toFixed(b < 10 && i ? 1 : 0)} ${u[i]}`;
  }

  function fmtTime(iso) {
    return new Date(iso).toLocaleString('it-IT', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  }

  function toast(msg, isError = false) {
    const t = el('div', { class: 'toast' + (isError ? ' error' : ''), text: msg });
    $('#toasts').append(t);
    setTimeout(() => t.remove(), isError ? 7000 : 3500);
  }

  function fail(e) {
    console.error(e);
    // La sessione scaduta ha il suo banner "Riconnetti": niente avvisi ripetuti.
    if (e instanceof SessionError) return needReconnect();
    toast(e && e.message ? e.message : String(e), true);
  }

  function setStatus(s) { $('#status').textContent = s || ''; }

  // Evita doppie creazioni (es. due file caricati insieme nello stesso giorno).
  const inflight = new Map();
  function once(k, fn) {
    if (!inflight.has(k)) inflight.set(k, fn().finally(() => inflight.delete(k)));
    return inflight.get(k);
  }

  // Coda per chiave: le operazioni con la stessa chiave girano una dopo l'altra, mai in parallelo.
  const queues = new Map();
  function enqueue(k, fn) {
    const prev = queues.get(k) || Promise.resolve();
    const next = prev.catch(() => {}).then(fn);
    queues.set(k, next);
    next.catch(() => {}).finally(() => { if (queues.get(k) === next) queues.delete(k); });
    return next;
  }

  // Limitatore di concorrenza: al massimo `max` funzioni async attive insieme.
  function createLimiter(max) {
    let active = 0;
    const waiting = [];
    const pump = () => {
      if (active >= max || !waiting.length) return;
      active++;
      const { fn, resolve, reject } = waiting.shift();
      fn().then(resolve, reject).finally(() => { active--; pump(); });
    };
    return (fn) => new Promise((resolve, reject) => { waiting.push({ fn, resolve, reject }); pump(); });
  }
  const limit = createLimiter(MAX_PARALLEL);

  // Attesa crescente con jitter: 0.8s, 1.6s, 3.2s… (max 20s).
  const backoff = (attempt) => Math.min(20000, 800 * 2 ** attempt) + Math.random() * 400;

  // ================================================================ 2. AUTENTICAZIONE
  let tokenClient = null;
  let accessToken = null;
  let tokenExpiry = 0;
  let pending = null;
  let tokenPromise = null;
  let me = { name: '', email: '' };
  let reconnectNeeded = false;
  let renewTried = 0;           // scadenza del token per cui il rinnovo silenzioso anticipato è già stato tentato
  let tokenWatch = null;
  let askConsent = false;       // true se all'ultimo accesso mancava il permesso Drive
  let chooseAccount = false;    // true dopo "Esci": permette di cambiare account

  class SessionError extends Error {}

  // Sessione salvata sul dispositivo: { access_token, expires_at, user_email, user_name }.
  // Il token dura circa un'ora e vale solo per questo dispositivo; "Esci" lo cancella e lo revoca.
  const AUTH_KEY = 'piano-post.auth';
  const TOKEN_MARGIN = 5 * 60 * 1000;   // sotto questa soglia il token salvato non viene riusato e si rinnova
  const TOKEN_HARD_MARGIN = 60 * 1000;  // sotto questa soglia le richieste a Drive non lo usano più
  const tokenFresh = () => !!accessToken && Date.now() < tokenExpiry - TOKEN_MARGIN;
  const tokenUsable = () => !!accessToken && Date.now() < tokenExpiry - TOKEN_HARD_MARGIN;

  function loadAuth() {
    try { const a = JSON.parse(localStorage.getItem(AUTH_KEY)); return a && typeof a === 'object' ? a : null; } catch (_) { return null; }
  }
  function saveAuth() {
    try {
      localStorage.setItem(AUTH_KEY, JSON.stringify({
        access_token: accessToken, expires_at: tokenExpiry, user_email: me.email, user_name: me.name,
      }));
    } catch (_) { /* storage bloccato: l'app funziona, ma senza sessione salvata */ }
  }
  function clearAuth() { try { localStorage.removeItem(AUTH_KEY); } catch (_) {} }
  /** Toglie solo il token: l'email resta, così il prossimo accesso è un solo tocco. */
  function dropToken() { accessToken = null; tokenExpiry = 0; saveAuth(); }

  function initAuth() {
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: CFG.CLIENT_ID,
      scope: SCOPES,
      callback: (r) => {
        const p = pending; pending = null;
        if (!p) return;
        if (r.error) return p.reject(new Error(r.error_description || r.error));
        if (!google.accounts.oauth2.hasGrantedAllScopes(r, SCOPES)) {
          askConsent = true;
          return p.reject(new Error('Permesso Google Drive non concesso: riprova e spunta la casella di accesso a Drive'));
        }
        askConsent = chooseAccount = false;
        accessToken = r.access_token;
        tokenExpiry = Date.now() + Number(r.expires_in || 3600) * 1000; // scadenza esatta (~1 ora)
        saveAuth();
        p.resolve();
      },
      error_callback: (e) => {
        const p = pending; pending = null;
        if (p) p.reject(new Error(e && e.type === 'popup_closed' ? 'Accesso annullato' : (e.message || 'Accesso non riuscito')));
      },
    });
  }

  // Una sola richiesta di token alla volta: le chiamate concorrenti condividono la stessa promessa.
  function requestToken(prompt = '') {
    if (tokenPromise) return tokenPromise;
    tokenPromise = new Promise((resolve, reject) => {
      pending = { resolve, reject };
      const cfg = { prompt };
      if (me.email) cfg.login_hint = me.email; // rinnovo silenzioso sull'account già usato
      tokenClient.requestAccessToken(cfg);
    }).finally(() => { tokenPromise = null; });
    return tokenPromise;
  }

  async function ensureToken() {
    if (!tokenUsable()) await refreshToken();
  }

  // Rinnovo silenzioso. Se fallisce (cookie bloccati, popup bloccato…) l'utente deve riaccedere.
  async function refreshToken() {
    const expired = () => new SessionError('Sessione scaduta: premi "Riconnetti"');
    // Dopo un fallimento non si riaprono popup da soli: serve il clic su "Riconnetti".
    if (reconnectNeeded) throw expired();
    try {
      await requestToken('');
    } catch (e) {
      needReconnect();
      throw expired();
    }
  }

  function needReconnect() {
    reconnectNeeded = true;
    clearInterval(refreshTimer);
    $('#reconnect').hidden = false;
  }

  /**
   * Rinnovo silenzioso anticipato: negli ultimi 5 minuti di validità prova UNA volta a ottenere un
   * nuovo token con login_hint, senza schermate. Il browser può bloccarlo se non parte da un tocco:
   * in quel caso si continua col token attuale e, solo alla scadenza, compare "Riconnetti".
   */
  async function checkToken() {
    if (!accessToken || reconnectNeeded || document.hidden) return;
    if (tokenFresh() || renewTried === tokenExpiry) {
      if (!tokenUsable()) needReconnect();
      return;
    }
    renewTried = tokenExpiry;
    try { await requestToken(''); } catch (_) { if (!tokenUsable()) needReconnect(); }
  }
  function startTokenWatch() {
    clearInterval(tokenWatch);
    tokenWatch = setInterval(checkToken, 30 * 1000);
  }
  document.addEventListener('visibilitychange', () => { if (!document.hidden) checkToken(); });

  // La pagina non viene ridisegnata: le bozze di note restano dove sono.
  async function reconnect() {
    try {
      await requestToken(''); // chiamato dal clic, quindi il popup è consentito
      const about = await api('/about', { params: { fields: 'user(emailAddress)' } });
      if (me.email && about.user.emailAddress !== me.email) {
        dropToken();
        throw new Error(`Hai scelto un altro account (${about.user.emailAddress}): usa "Esci" per cambiare account`);
      }
    } catch (e) {
      return fail(e);
    }
    reconnectNeeded = false;
    $('#reconnect').hidden = true;
    startAutoRefresh();
    await sync();
  }

  // ================================================================ 3. CLIENT DRIVE
  const isIdempotent = (opts) => !opts.method || ['GET', 'PUT', 'PATCH', 'DELETE'].includes(opts.method.toUpperCase());

  /** Errore leggibile dalla risposta JSON di Drive. */
  async function toError(res) {
    let msg = `Errore Google Drive (${res.status})`;
    try { const j = await res.json(); if (j.error && j.error.message) msg = j.error.message; } catch (_) {}
    return Object.assign(new Error(msg), { status: res.status });
  }

  /** 429, 5xx e 403 per limiti di frequenza sono temporanei e quindi ritentabili. */
  async function isRetryable(res) {
    if (res.status === 429 || res.status >= 500) return true;
    if (res.status !== 403) return false;
    try {
      const j = await res.clone().json();
      const reasons = ((j.error && j.error.errors) || []).map((x) => x.reason);
      return reasons.some((r) => /rateLimitExceeded|userRateLimitExceeded|sharingRateLimitExceeded|backendError/i.test(r));
    } catch (_) { return false; }
  }

  function retryAfterMs(res) {
    const h = Number(res.headers.get('Retry-After'));
    return h > 0 ? h * 1000 : null;
  }

  /**
   * fetch autenticato verso Drive.
   *  - 401 → rinnova il token in silenzio e ripete la richiesta originale (una sola volta);
   *  - 429 / 5xx / rate limit → backoff esponenziale rispettando Retry-After.
   * I body usati (stringhe, Blob, File) sono riutilizzabili, quindi il retry non perde l'azione.
   */
  async function authFetch(url, opts = {}) {
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      await ensureToken();
      const usedToken = accessToken;
      const headers = Object.assign({}, opts.headers, { Authorization: `Bearer ${usedToken}` });
      let res;
      try {
        res = await limit(() => fetch(url, Object.assign({}, opts, { headers })));
      } catch (netErr) {
        if (isIdempotent(opts) && attempt < MAX_RETRIES) { await sleep(backoff(attempt)); continue; }
        throw new Error('Errore di rete: controlla la connessione');
      }

      if (res.status === 401 && !refreshed) {
        refreshed = true;
        // Se un'altra richiesta ha già rinnovato il token, basta riprovare con quello nuovo.
        if (accessToken === usedToken) { accessToken = null; await refreshToken(); }
        continue;
      }
      if (attempt < MAX_RETRIES && await isRetryable(res)) {
        await sleep(retryAfterMs(res) ?? backoff(attempt));
        continue;
      }
      if (!res.ok) throw await toError(res);
      return res;
    }
  }

  async function api(path, { method = 'GET', params = {}, body } = {}) {
    const res = await authFetch(`${API}${path}?${qs(Object.assign({ supportsAllDrives: 'true' }, params))}`, {
      method,
      headers: body ? { 'Content-Type': 'application/json; charset=UTF-8' } : {},
      body: body ? JSON.stringify(body) : undefined,
    });
    return res.status === 204 ? null : res.json();
  }

  async function listAll(q, fields) {
    const out = [];
    let pageToken;
    do {
      const params = {
        q, fields: `nextPageToken,files(${fields})`, pageSize: '1000',
        includeItemsFromAllDrives: 'true', corpora: 'allDrives', orderBy: 'createdTime',
      };
      if (pageToken) params.pageToken = pageToken;
      const r = await api('/files', { params });
      out.push(...(r.files || []));
      pageToken = r.nextPageToken;
    } while (pageToken);
    return out;
  }

  /** File/cartelle contenuti in più cartelle, con una query ogni QUERY_CHUNK genitori. */
  async function listChildren(parentIds, fields) {
    const parts = await Promise.all(chunks(parentIds, QUERY_CHUNK).map((chunk) => {
      const q = `(${chunk.map((id) => `'${qEsc(id)}' in parents`).join(' or ')}) and trashed=false`;
      return listAll(q, fields);
    }));
    return parts.flat();
  }

  async function findOrCreateFolder(name, parentId) {
    const found = await listAll(
      `'${qEsc(parentId)}' in parents and name='${qEsc(name)}' and mimeType='${FOLDER_MIME}' and trashed=false`, 'id');
    if (found.length) return found[0].id;
    const f = await api('/files', { method: 'POST', params: { fields: 'id' }, body: { name, mimeType: FOLDER_MIME, parents: [parentId] } });
    return f.id;
  }

  /** Corpo `multipart/related` (metadati JSON + contenuto) per creare/aggiornare un file in una sola chiamata. */
  function multipartBody(metadata, content, mime) {
    const b = 'pp' + uid().replace(/-/g, '');
    return {
      contentType: `multipart/related; boundary=${b}`,
      body: `--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metadata)}\r\n` +
            `--${b}\r\nContent-Type: ${mime}\r\n\r\n${content}\r\n--${b}--`,
    };
  }

  // ================================================================ 4. UPLOAD RESUMABLE
  /** PUT via XHR (serve per l'evento di progresso sui byte realmente inviati). Non lancia mai: status 0 = errore di rete. */
  function xhrPut(url, body, contentRange, onBytes) {
    return new Promise((resolve) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', url);
      if (contentRange) xhr.setRequestHeader('Content-Range', contentRange);
      if (onBytes) xhr.upload.onprogress = (e) => { if (e.lengthComputable) onBytes(e.loaded); };
      xhr.onload = () => resolve({ status: xhr.status, text: xhr.responseText, range: xhr.getResponseHeader('Range') });
      xhr.onerror = xhr.ontimeout = () => resolve({ status: 0 });
      xhr.send(body);
    });
  }

  // L'header "Range: bytes=0-N" indica quanti byte Drive ha ricevuto; senza header = nessuno.
  const receivedBytes = (range, fallback) => {
    const m = /bytes=0-(\d+)/.exec(range || '');
    return m ? Number(m[1]) + 1 : fallback;
  };

  /**
   * Upload "resumable" a chunk da 8 MB. Il progresso è calcolato sui byte caricati.
   * Su errori di rete o 5xx chiede a Drive a che punto è la sessione e riprende da lì.
   */
  async function resumableUpload(file, parentId, onProgress) {
    const init = await authFetch(`${UPLOAD_API}?${qs({ uploadType: 'resumable', supportsAllDrives: 'true', fields: FILE_FIELDS })}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': file.type || 'application/octet-stream',
        'X-Upload-Content-Length': String(file.size),
      },
      body: JSON.stringify({ name: file.name, parents: [parentId] }),
    });
    const session = init.headers.get('Location');
    if (!session) throw new Error('Impossibile avviare il caricamento su Drive');

    const total = file.size;
    let offset = 0;
    let failures = 0;
    while (true) {
      const end = Math.min(offset + UPLOAD_CHUNK, total);
      const range = total ? `bytes ${offset}-${end - 1}/${total}` : null; // file vuoto: nessun Content-Range
      const r = await xhrPut(session, file.slice(offset, end), range,
        (loaded) => onProgress(total ? (offset + loaded) / total : 0));

      if (r.status === 200 || r.status === 201) { onProgress(1); return JSON.parse(r.text); }
      if (r.status === 308) { offset = receivedBytes(r.range, end); failures = 0; continue; }

      // Errore temporaneo: riprendi dall'ultimo byte confermato da Drive.
      if ((r.status === 0 || r.status === 429 || r.status >= 500) && ++failures <= MAX_RETRIES) {
        await sleep(backoff(failures));
        const q = await xhrPut(session, null, `bytes */${total}`);
        if (q.status === 200 || q.status === 201) { onProgress(1); return JSON.parse(q.text); }
        if (q.status === 308) offset = receivedBytes(q.range, 0);
        continue;
      }
      throw new Error(`Caricamento di "${file.name}" non riuscito (${r.status || 'rete'})`);
    }
  }

  // ================================================================ 5. STATO E CARTELLE ON-DEMAND
  let dayCount = INITIAL_DAYS;
  const days = new Map();

  const emptyMeta = () => ({ version: 2, notes: [], post: { platform: '', caption: '', status: '' } });

  function day(key) {
    if (!days.has(key)) {
      days.set(key, {
        key, folderId: null, sub: {},
        metaId: null, legacyId: null, metaStamp: null, meta: emptyMeta(),
        files: { edit: [], ref: [], final: [] },
        uploads: { edit: [], ref: [], final: [] },
        ui: null,
      });
    }
    return days.get(key);
  }

  function dateAt(i) {
    const t = new Date(); t.setHours(0, 0, 0, 0);
    t.setDate(t.getDate() + i);
    return t;
  }
  const visibleKeys = () => Array.from({ length: dayCount }, (_, i) => dateKey(dateAt(i)));

  /** Cartella del giorno: creata solo la prima volta che serve davvero. */
  async function ensureDayFolder(key) {
    const d = day(key);
    if (d.folderId) return d.folderId;
    return once('day:' + key, async () => {
      d.folderId = await findOrCreateFolder(key, ROOT);
      renderDay(key);
      return d.folderId;
    });
  }

  /** Sottocartella di una colonna: creata solo quando c'è un file da metterci. */
  async function ensureSubfolder(key, colKey) {
    const d = day(key);
    if (d.sub[colKey]) return d.sub[colKey];
    const dayId = await ensureDayFolder(key);
    return once(`sub:${key}:${colKey}`, async () => {
      const col = COLUMNS.find((c) => c.key === colKey);
      d.sub[colKey] = await findOrCreateFolder(col.folder, dayId);
      return d.sub[colKey];
    });
  }

  // ================================================================ 6. SINCRONIZZAZIONE
  let syncing = false;
  let resyncQueued = false;

  /**
   * Legge da Drive lo stato dei giorni richiesti con poche query raggruppate:
   *   1) cartelle dei giorni (per nome, non si lista tutta la root)
   *   2) contenuto dei giorni (sottocartelle + meta.json/commenti.json)
   *   3) file dentro le sottocartelle
   *   4) meta.json solo se è cambiato (confronto su modifiedTime)
   */
  async function sync(onlyKeys) {
    if (syncing) { resyncQueued = true; return; }
    syncing = true;
    setStatus('Sincronizzazione…');
    try {
      const keys = new Set(onlyKeys || visibleKeys());
      const newEntry = () => ({ folderId: null, sub: {}, metaFile: null, legacyFile: null, files: { edit: [], ref: [], final: [] } });

      // 1) cartelle dei giorni
      const dayFolders = (await Promise.all(chunks([...keys], QUERY_CHUNK).map((names) => listAll(
        `'${qEsc(ROOT)}' in parents and mimeType='${FOLDER_MIME}' and trashed=false and (${names.map((n) => `name='${qEsc(n)}'`).join(' or ')})`,
        'id,name')))).flat();

      const fresh = new Map();
      const folderToKey = new Map();
      for (const f of dayFolders) {
        if (!fresh.has(f.name)) { fresh.set(f.name, newEntry()); fresh.get(f.name).folderId = f.id; }
        folderToKey.set(f.id, f.name);
      }

      // 2) sottocartelle delle colonne + file dei metadati
      const subToCol = new Map();
      const children = await listChildren([...folderToKey.keys()], 'id,name,mimeType,parents,modifiedTime');
      for (const c of children) {
        const key = folderToKey.get((c.parents || []).find((p) => folderToKey.has(p)));
        if (!key) continue;
        const entry = fresh.get(key);
        const col = COLUMNS.find((x) => x.folder === c.name);
        if (col && c.mimeType === FOLDER_MIME) {
          if (!entry.sub[col.key]) entry.sub[col.key] = c.id;
          subToCol.set(c.id, [key, col.key]);
        } else if (c.name === META_FILE && !entry.metaFile) {
          entry.metaFile = c;
        } else if (c.name === LEGACY_NOTES_FILE && !entry.legacyFile) {
          entry.legacyFile = c;
        }
      }

      // 3) file dentro le colonne
      const files = await listChildren([...subToCol.keys()], FILE_FIELDS);
      for (const f of files) {
        const ref = subToCol.get((f.parents || []).find((p) => subToCol.has(p)));
        if (ref && f.mimeType !== FOLDER_MIME) fresh.get(ref[0]).files[ref[1]].push(f);
      }

      // 4) metadati: si riscaricano solo se il file è cambiato rispetto alla cache
      await Promise.all([...fresh.entries()].map(async ([key, e]) => {
        const src = e.metaFile || e.legacyFile;
        if (!src) return;
        const stamp = `${src.id}:${src.modifiedTime}`;
        const d = day(key);
        if (d.metaStamp === stamp) { e.meta = d.meta; e.stamp = stamp; return; }
        try { e.meta = await readMeta(src.id); e.stamp = stamp; } catch (_) { e.meta = d.meta; e.stamp = d.metaStamp; }
      }));

      // applica allo stato (i caricamenti in corso restano intatti)
      for (const key of keys) {
        const d = day(key);
        const e = fresh.get(key) || newEntry();
        Object.assign(d, {
          folderId: e.folderId, sub: e.sub, files: e.files,
          metaId: e.metaFile ? e.metaFile.id : null,
          legacyId: e.legacyFile ? e.legacyFile.id : null,
          meta: e.meta || emptyMeta(), metaStamp: e.stamp || null,
        });
        renderDay(key);
        COLUMNS.forEach((c) => renderFiles(key, c.key));
        renderNotes(key);
        renderMeta(key);
      }
      setStatus('Aggiornato alle ' + new Date().toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' }));
    } catch (e) {
      setStatus('');
      fail(e);
    } finally {
      syncing = false;
      if (resyncQueued) { resyncQueued = false; sync(); }
    }
  }

  // ================================================================ 7. FILE
  let activeUploads = 0;
  let wakeLock = null;

  /** Tiene acceso lo schermo mentre si carica (dove il browser lo permette). */
  async function keepAwake() {
    try {
      if (activeUploads > 0 && !wakeLock && navigator.wakeLock && !document.hidden) {
        wakeLock = await navigator.wakeLock.request('screen');
        wakeLock.addEventListener('release', () => { wakeLock = null; });
      }
      if (activeUploads === 0 && wakeLock) await wakeLock.release();
    } catch (_) { /* non essenziale */ }
  }
  document.addEventListener('visibilitychange', keepAwake);
  window.addEventListener('beforeunload', (e) => {
    if (activeUploads > 0) { e.preventDefault(); e.returnValue = ''; }
  });

  function addFiles(key, colKey, fileList) {
    const d = day(key);
    const queue = [...fileList].map((file) => ({ id: uid(), file, pct: 0, bar: null, label: null }));
    if (!queue.length) return;
    d.uploads[colKey].push(...queue);
    renderFiles(key, colKey);
    activeUploads += queue.length;
    keepAwake();

    (async () => {
      for (const up of queue) {
        try {
          const parent = await ensureSubfolder(key, colKey); // solo ora la cartella viene creata
          const meta = await resumableUpload(up.file, parent, (p) => {
            up.pct = p;
            if (up.bar) up.bar.style.width = `${Math.round(p * 100)}%`;
            if (up.label) up.label.textContent = `${Math.round(p * 100)}%`;
          });
          d.files[colKey].push(meta);
          toast(`Caricato: ${up.file.name}`);
        } catch (e) {
          fail(e);
        } finally {
          d.uploads[colKey] = d.uploads[colKey].filter((u) => u !== up);
          renderFiles(key, colKey);
          activeUploads--;
          keepAwake();
        }
      }
    })();
  }

  /** Sposta un file in un'altra colonna/giorno: files.update con addParents + removeParents. */
  async function moveFile(src, toKey, toCol) {
    const { key: fromKey, colKey: fromCol, file } = src;
    if (fromKey === toKey && fromCol === toCol) return;
    const from = day(fromKey);
    const to = day(toKey);
    if (file._moving) return;
    file._moving = true;
    renderFiles(fromKey, fromCol);
    try {
      const dest = await ensureSubfolder(toKey, toCol);          // creata solo se non esiste
      const oldParents = (file.parents && file.parents.length ? file.parents : [from.sub[fromCol]]).filter(Boolean);
      const updated = await api(`/files/${file.id}`, {
        method: 'PATCH',
        params: { addParents: dest, removeParents: oldParents.join(','), fields: FILE_FIELDS },
        body: {},
      });
      from.files[fromCol] = from.files[fromCol].filter((x) => x.id !== file.id);
      to.files[toCol].push(updated);
      toast(`Spostato in "${COLUMNS.find((c) => c.key === toCol).label}"`);
    } catch (e) {
      fail(e);
    } finally {
      file._moving = false;
      renderFiles(fromKey, fromCol);
      renderFiles(toKey, toCol);
    }
  }

  /** Alternativa al drag & drop per il touch: scelta di giorno e colonna. */
  function openMove(key, colKey, file) {
    const dlg = $('#move');
    const daySel = $('#move-day');
    const colSel = $('#move-col');
    $('#move-title').textContent = file.name;
    daySel.replaceChildren(...visibleKeys().map((k, i) => el('option', {
      value: k, text: dateAt(i).toLocaleDateString('it-IT', { weekday: 'short', day: 'numeric', month: 'short' }),
    })));
    colSel.replaceChildren(...COLUMNS.map((c) => el('option', { value: c.key, text: c.label })));
    daySel.value = key;
    colSel.value = colKey;
    dlg.returnValue = '';
    dlg.onclose = () => {
      if (dlg.returnValue === 'ok') moveFile({ key, colKey, file }, daySel.value, colSel.value);
    };
    dlg.showModal();
  }

  async function trashFile(key, colKey, f) {
    if (!confirm(`Spostare "${f.name}" nel cestino di Google Drive?`)) return;
    try {
      await api(`/files/${f.id}`, { method: 'PATCH', params: { fields: 'id' }, body: { trashed: true } });
      const d = day(key);
      d.files[colKey] = d.files[colKey].filter((x) => x.id !== f.id);
      renderFiles(key, colKey);
      toast('File spostato nel cestino');
    } catch (e) { fail(e); }
  }

  // ================================================================ 8. METADATI (meta.json)
  /**
   * Formato meta.json (estendibile: i campi sconosciuti vengono conservati):
   *   { "version": 2,
   *     "notes": [{ id, author, email, text, time }],
   *     "post":  { platform, caption, status } }
   * Retrocompatibilità: commenti.json era un semplice array di note.
   */
  function normalizeMeta(raw) {
    const base = emptyMeta();
    if (Array.isArray(raw)) return Object.assign(base, { notes: raw });
    if (raw && typeof raw === 'object') {
      const normalized = Object.assign(base, raw, {
        version: 2,
        notes: Array.isArray(raw.notes) ? raw.notes : [],
        post: Object.assign(base.post, raw.post || {}),
      });
      for (const field of ['platform', 'caption', 'status']) {
        normalized.post[field] = cleanNullPlaceholder(normalized.post[field]);
      }
      return normalized;
    }
    return base;
  }

  /** Lettura fresca (mai dalla cache del browser). File vuoto = metadati vuoti; JSON rotto = errore, per non sovrascriverlo. */
  async function readMeta(id) {
    const res = await authFetch(`${API}/files/${id}?${qs({ alt: 'media', supportsAllDrives: 'true' })}`, { cache: 'no-store' });
    const text = (await res.text()).trim();
    if (!text) return emptyMeta();
    try { return normalizeMeta(JSON.parse(text)); } catch (_) { throw new Error('Il file dei metadati su Drive non è leggibile'); }
  }

  /** Cerca meta.json (o il vecchio commenti.json) nella cartella del giorno. */
  async function locateMeta(d, folderId) {
    const found = await listAll(
      `'${qEsc(folderId)}' in parents and (name='${META_FILE}' or name='${LEGACY_NOTES_FILE}') and trashed=false`, 'id,name');
    const meta = found.find((f) => f.name === META_FILE);
    const legacy = found.find((f) => f.name === LEGACY_NOTES_FILE);
    d.metaId = meta ? meta.id : null;
    d.legacyId = legacy ? legacy.id : null;
  }

  /**
   * Modifica sicura dei metadati: GET fresco → mutate() sui dati appena letti → PATCH multipart.
   * Le modifiche dello stesso giorno sono serializzate, così nessuna viene persa.
   * `mutate` riceve l'oggetto meta e può modificarlo (o restituirne uno nuovo); se lancia, nulla viene scritto.
   */
  function changeMeta(key, mutate) {
    return enqueue('meta:' + key, async () => {
      const d = day(key);
      const folderId = await ensureDayFolder(key);
      if (!d.metaId && !d.legacyId) await locateMeta(d, folderId);

      // 1) lettura fresca dalla fonte più recente (meta.json, altrimenti commenti.json)
      const sourceId = d.metaId || d.legacyId;
      const current = sourceId ? await readMeta(sourceId) : emptyMeta();

      // 2) applica la modifica ai dati freschi
      const next = mutate(current) || current;
      next.version = 2;

      // 3) salva: PATCH se meta.json esiste, altrimenti lo crea (commenti.json resta intatto)
      const content = JSON.stringify(next, null, 2);
      let saved;
      if (d.metaId) {
        const { body, contentType } = multipartBody({}, content, 'application/json');
        saved = await (await authFetch(`${UPLOAD_API}/${d.metaId}?${qs({ uploadType: 'multipart', supportsAllDrives: 'true', fields: 'id,modifiedTime' })}`, {
          method: 'PATCH', headers: { 'Content-Type': contentType }, body,
        })).json();
      } else {
        const { body, contentType } = multipartBody({ name: META_FILE, mimeType: 'application/json', parents: [folderId] }, content, 'application/json');
        saved = await (await authFetch(`${UPLOAD_API}?${qs({ uploadType: 'multipart', supportsAllDrives: 'true', fields: 'id,modifiedTime' })}`, {
          method: 'POST', headers: { 'Content-Type': contentType }, body,
        })).json();
        d.metaId = saved.id;
      }
      d.meta = next;
      d.metaStamp = `${saved.id}:${saved.modifiedTime}`;
      renderNotes(key);
      renderMeta(key);
      renderDay(key);
    });
  }

  const addNote = (key, text) => changeMeta(key, (m) => {
    m.notes.push({ id: uid(), author: me.name, email: me.email, text, time: new Date().toISOString() });
    return m;
  });

  // La regola "elimini solo le tue note" è verificata sui dati appena riletti, non su quelli in cache.
  const deleteNote = (key, noteId) => changeMeta(key, (m) => {
    const note = m.notes.find((n) => n.id === noteId);
    if (!note) return m; // già eliminata da qualcun altro
    if (!me.email || note.email !== me.email) throw new Error('Puoi eliminare solo le tue note');
    m.notes = m.notes.filter((n) => n.id !== noteId);
    return m;
  });

  const updatePost = (key, patch) => changeMeta(key, (m) => {
    m.post = Object.assign({}, m.post, patch);
    return m;
  });

  // ================================================================ 9. ANTEPRIMA (LIGHTBOX)
  const canPreview = (f) => /^(image|video)\//.test(f.mimeType) || f.mimeType === 'application/pdf';
  let previewUrl = null;
  let previewToken = 0;

  function closePreview() {
    previewToken++;
    $('#lightbox-body').textContent = ''; // rimuovere l'iframe ferma subito il video
    if (previewUrl) { URL.revokeObjectURL(previewUrl); previewUrl = null; }
  }

  function openPreview(f) {
    const dlg = $('#lightbox');
    const body = $('#lightbox-body');
    const token = ++previewToken;
    $('#lightbox-title').textContent = f.name;
    $('#lightbox-drive').href = f.webViewLink || `https://drive.google.com/file/d/${f.id}/view`;
    body.replaceChildren(el('div', { class: 'lb-msg', text: 'Caricamento…' }));
    if (!dlg.open) dlg.showModal();

    if (f.mimeType.startsWith('image/')) {
      // Le immagini si scaricano con il token: funzionano anche senza cookie di terze parti.
      authFetch(`${API}/files/${f.id}?${qs({ alt: 'media', supportsAllDrives: 'true' })}`)
        .then((r) => r.blob())
        .then((blob) => {
          if (token !== previewToken) return;
          previewUrl = URL.createObjectURL(blob);
          body.replaceChildren(el('img', { src: previewUrl, alt: f.name }));
        })
        .catch((e) => { if (token === previewToken) body.replaceChildren(el('div', { class: 'lb-msg', text: e.message })); });
    } else {
      // Video e PDF: il player di Drive gestisce streaming e conversione dei formati.
      body.replaceChildren(el('iframe', {
        src: `https://drive.google.com/file/d/${f.id}/preview`,
        allow: 'autoplay; fullscreen', allowfullscreen: true, title: f.name,
      }));
    }
  }

  // ================================================================ 10. INTERFACCIA
  // Elemento trascinato internamente (spostamento tra colonne): { key, colKey, file }.
  let dragged = null;
  let lastMonth = null;

  function appendRows(from, to) {
    const rows = $('#rows');
    for (let i = from; i < to; i++) {
      const date = dateAt(i);
      const month = date.toLocaleDateString('it-IT', { month: 'long', year: 'numeric' });
      if (i > 0 && month !== lastMonth) rows.append(el('div', { class: 'month-sep', text: month }));
      lastMonth = month;
      rows.append(buildRow(date, i));
    }
  }

  function renderTable() {
    $('#rows').textContent = '';
    lastMonth = null;
    appendRows(0, dayCount);
  }

  function selectEl(options, label, onchange) {
    const s = el('select', { 'aria-label': label, onchange: (e) => onchange(e.target.value) },
      el('option', { value: '', text: `${label}…` }),
      ...options.map((o) => el('option', { value: o, text: o })));
    return s;
  }

  function buildRow(date, index) {
    const key = dateKey(date);
    const d = day(key);
    const wd = date.getDay();
    const row = el('div', { class: 'row' + (index === 0 ? ' today' : '') + (wd === 0 || wd === 6 ? ' weekend' : '') });

    const dayCell = el('div', { class: 'cell day' });
    const fileCells = {};
    for (const c of COLUMNS) fileCells[c.key] = buildFileCell(key, c);

    // Dettagli del post (piattaforma / stato / caption), salvati in meta.json
    const platform = selectEl(PLATFORMS, 'Piattaforma', (v) => updatePost(key, { platform: v }).catch(fail));
    const status = selectEl(STATUSES, 'Stato', (v) => updatePost(key, { status: v }).catch(fail));
    const caption = el('textarea', { rows: '2', placeholder: 'Caption del post…' });
    caption.addEventListener('change', () => updatePost(key, { caption: caption.value }).catch(fail));
    const details = el('details', { class: 'post-meta' },
      el('summary', { text: 'Dettagli post' }),
      el('div', { class: 'post-fields' }, platform, status, caption));

    const noteList = el('div', { class: 'note-list' });
    const ta = el('textarea', { rows: '1', placeholder: 'Aggiungi una nota…' });
    const send = el('button', { class: 'btn', title: 'Invia', 'aria-label': 'Invia nota', text: '➤' });
    const submit = async () => {
      const text = ta.value.trim();
      if (!text) return;
      ta.disabled = send.disabled = true;
      try { await addNote(key, text); ta.value = ''; autosize(ta); } catch (e) { fail(e); }
      ta.disabled = send.disabled = false;
      ta.focus();
    };
    ta.addEventListener('input', () => autosize(ta));
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey && !isTouch()) { e.preventDefault(); submit(); } });
    send.addEventListener('click', submit);
    const notesCell = el('div', { class: 'cell notes', 'data-label': 'Commenti e note' }, noteList, el('div', { class: 'note-form' }, ta, send), details);

    row.append(dayCell, ...COLUMNS.map((c) => fileCells[c.key].cell), notesCell);
    d.ui = { date, index, dayCell, fileCells, noteList, post: { platform, status, caption } };

    renderDay(key);
    COLUMNS.forEach((c) => renderFiles(key, c.key));
    renderNotes(key);
    renderMeta(key);
    return row;
  }

  // Sulla tastiera del telefono Invio va a capo: si invia con il pulsante.
  const isTouch = () => matchMedia('(pointer: coarse)').matches;

  function autosize(ta) { ta.style.height = 'auto'; ta.style.height = `${ta.scrollHeight}px`; }

  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');

  function buildFileCell(key, col) {
    const list = el('div', { class: 'file-list' });
    const input = el('input', { type: 'file', multiple: true, accept: 'video/*,image/*', hidden: true });
    input.addEventListener('change', () => { addFiles(key, col.key, input.files); input.value = ''; });
    const add = el('button', { class: 'add', text: '+ Aggiungi file', onclick: () => input.click() });
    const cell = el('div', { class: 'cell files', 'data-label': col.label, title: `Trascina qui i file (${col.label})` }, list, add, input);

    // Accetta sia file dal computer (upload) sia chip interni (spostamento).
    const accepts = (e) => (dragged ? !(dragged.key === key && dragged.colKey === col.key) : hasFiles(e));
    let depth = 0;
    cell.addEventListener('dragenter', (e) => { if (accepts(e)) { e.preventDefault(); depth++; cell.classList.add('drag'); } });
    cell.addEventListener('dragover', (e) => {
      if (!accepts(e)) return;
      e.preventDefault();
      e.dataTransfer.dropEffect = dragged ? 'move' : 'copy';
    });
    cell.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; cell.classList.remove('drag'); } });
    cell.addEventListener('drop', (e) => {
      depth = 0; cell.classList.remove('drag');
      if (dragged) {
        e.preventDefault();
        const src = dragged; dragged = null;
        moveFile(src, key, col.key);
      } else if (hasFiles(e)) {
        e.preventDefault();
        addFiles(key, col.key, e.dataTransfer.files);
      }
    });
    return { cell, list };
  }

  function renderDay(key) {
    const d = day(key);
    if (!d.ui) return;
    const { date, index, dayCell } = d.ui;
    const status = d.meta.post && d.meta.post.status;
    dayCell.textContent = '';
    // append() nativo scrive "null" per i figli null: vanno filtrati prima.
    dayCell.append(...[
      el('span', { class: 'wd', text: date.toLocaleDateString('it-IT', { weekday: 'long' }) }),
      el('span', { class: 'num', text: String(date.getDate()) }),
      el('span', { class: 'mon', text: date.toLocaleDateString('it-IT', { month: 'short', year: 'numeric' }) }),
      index === 0 ? el('span', { class: 'badge', text: 'Oggi' }) : null,
      index === 1 ? el('span', { class: 'badge soft', text: 'Domani' }) : null,
      status ? el('span', { class: 'badge status', text: status }) : null,
      d.folderId ? el('a', {
        class: 'folder', target: '_blank', rel: 'noopener',
        href: `https://drive.google.com/drive/folders/${d.folderId}`, text: '📁 Apri cartella',
      }) : null,
    ].filter(Boolean));
  }

  function renderFiles(key, colKey) {
    const d = day(key);
    if (!d.ui) return;
    const list = d.ui.fileCells[colKey].list;
    list.textContent = '';
    for (const f of d.files[colKey]) {
      const chip = el('div', {
        class: 'chip' + (f._moving ? ' moving' : ''),
        draggable: f._moving ? null : 'true',
        ondragstart: (e) => {
          dragged = { key, colKey, file: f };
          e.dataTransfer.effectAllowed = 'move';
          e.dataTransfer.setData('text/plain', f.name); // richiesto da Firefox per avviare il drag
          chip.classList.add('dragging');
        },
        ondragend: () => { dragged = null; chip.classList.remove('dragging'); },
      },
        f.iconLink ? el('img', { src: f.iconLink, alt: '', draggable: 'false' }) : null,
        el('a', { href: f.webViewLink || '#', target: '_blank', rel: 'noopener', title: `${f.name} — apri su Drive`, text: f.name, draggable: 'false' }),
        el('span', { class: 'size', text: f._moving ? 'sposto…' : fmtSize(f.size) }),
        canPreview(f) ? el('button', { class: 'icon-btn preview', title: 'Anteprima', 'aria-label': 'Anteprima', text: '▶', onclick: () => openPreview(f) }) : null,
        el('button', { class: 'icon-btn move', title: 'Sposta in…', 'aria-label': 'Sposta in…', text: '⇄', onclick: () => openMove(key, colKey, f) }),
        el('button', { class: 'icon-btn', title: 'Sposta nel cestino', 'aria-label': 'Sposta nel cestino', text: '✕', onclick: () => trashFile(key, colKey, f) }),
      );
      list.append(chip);
    }
    for (const up of d.uploads[colKey]) {
      const bar = el('i');
      const pct = el('span', { class: 'pct', text: `${Math.round(up.pct * 100)}%` });
      bar.style.width = `${Math.round(up.pct * 100)}%`;
      up.bar = bar; up.label = pct;
      list.append(el('div', { class: 'upload' },
        el('div', { class: 'name' }, el('span', { text: `⏫ ${up.file.name} · ${fmtSize(up.file.size)}` }), pct),
        el('div', { class: 'bar' }, bar),
      ));
    }
  }

  function renderNotes(key) {
    const d = day(key);
    if (!d.ui) return;
    const list = d.ui.noteList;
    list.textContent = '';
    for (const n of d.meta.notes) {
      const mine = n.email && me.email && n.email === me.email;
      list.append(el('div', { class: 'note' },
        el('div', { class: 'meta' },
          el('b', { text: n.author || n.email || 'Anonimo' }),
          el('span', { text: n.time ? fmtTime(n.time) : '' }),
          mine ? el('button', {
            class: 'icon-btn', title: 'Elimina nota', 'aria-label': 'Elimina nota', text: '✕',
            onclick: async () => { if (confirm('Eliminare questa nota?')) { try { await deleteNote(key, n.id); } catch (e) { fail(e); } } },
          }) : null,
        ),
        el('div', { class: 'text', text: n.text }),
      ));
    }
  }

  /** Allinea i campi "Dettagli post" ai dati, senza toccare un campo mentre l'utente ci sta scrivendo. */
  function renderMeta(key) {
    const d = day(key);
    if (!d.ui) return;
    const post = d.meta.post || {};
    for (const [name, field] of Object.entries(d.ui.post)) {
      if (document.activeElement === field) continue;
      field.value = post[name] || '';
    }
  }

  // ================================================================ 11. AVVIO
  function show(screen) {
    for (const id of ['screen-setup', 'screen-login', 'screen-app']) $('#' + id).hidden = id !== screen;
    const inApp = screen === 'screen-app';
    for (const id of ['btn-refresh', 'btn-root', 'user', 'btn-logout']) $('#' + id).hidden = !inApp;
    if (!inApp) $('#reconnect').hidden = true;
  }

  function waitForGoogle(timeout = 15000) {
    return new Promise((resolve, reject) => {
      const start = Date.now();
      const check = () => {
        if (window.google && google.accounts && google.accounts.oauth2) return resolve();
        if (Date.now() - start > timeout) return reject(new Error('Accesso Google non caricato: controlla la connessione (o il blocco pubblicità) e ricarica la pagina'));
        setTimeout(check, 50);
      };
      check();
    });
  }

  /** Messaggio chiaro subito, invece di un calendario vuoto, se l'account non può usare la cartella. */
  async function checkRootAccess(email) {
    let f;
    try {
      f = await api(`/files/${encodeURIComponent(ROOT)}`, { params: { fields: 'mimeType,trashed,capabilities(canAddChildren)' } });
    } catch (e) {
      if (e.status === 404) throw new Error(`${email} non ha accesso alla cartella del team: chiedi di condividerla come Editor`);
      throw e;
    }
    if (f.mimeType !== FOLDER_MIME || f.trashed) throw new Error('ROOT_FOLDER_ID non indica una cartella valida: controlla config.js');
    if (!f.capabilities || !f.capabilities.canAddChildren) throw new Error(`${email} può solo leggere la cartella del team: serve il ruolo Editor`);
  }

  /** Con un token valido: verifica l'account e la cartella, poi apre il calendario. */
  async function enterApp() {
    try {
      const about = await api('/about', { params: { fields: 'user(displayName,emailAddress)' } });
      await checkRootAccess(about.user.emailAddress);
      me = { name: about.user.displayName, email: about.user.emailAddress };
    } catch (e) {
      // Sessione non valida: si tiene l'email. Account senza accesso: si cancella tutto.
      if (e instanceof SessionError) dropToken();
      else { accessToken = null; tokenExpiry = 0; me = { name: '', email: '' }; chooseAccount = true; clearAuth(); }
      throw e;
    }
    saveAuth();
    reconnectNeeded = false;
    renewTried = 0;
    $('#user').textContent = me.name;
    $('#btn-root').href = `https://drive.google.com/drive/folders/${ROOT}`;
    show('screen-app');
    renderTable();
    startTokenWatch();
    await sync();
    startAutoRefresh();
  }

  /** `silent`: nessun messaggio d'errore (rinnovo automatico all'apertura). Restituisce true se è entrato. */
  async function login(silent = false) {
    try {
      await requestToken(askConsent ? 'consent' : chooseAccount ? 'select_account' : '');
      await enterApp();
      return true;
    } catch (e) {
      if (!silent) fail(e);
      return false;
    }
  }

  /** Schermata di accesso: se si conosce l'account, il pulsante lo propone. */
  function showLogin(note) {
    const note$ = $('#login-note');
    note$.textContent = note || '';
    note$.hidden = !note;
    $('#btn-login').textContent = me.email ? `Continua come ${me.email}` : 'Accedi con Google';
    show('screen-login');
  }

  // "Esci / Cambia account": cancella la sessione salvata e revoca il token.
  // La revoca toglie il permesso dell'app a quell'account: al prossimo accesso Google chiede di nuovo il consenso.
  function logout() {
    if (activeUploads > 0 && !confirm('Ci sono caricamenti in corso. Uscire comunque?')) return;
    const token = accessToken;
    if (token) google.accounts.oauth2.revoke(token, () => {});
    accessToken = null;
    tokenExpiry = 0;
    me = { name: '', email: '' };
    clearAuth();
    chooseAccount = true; // al prossimo accesso si sceglie l'account
    reconnectNeeded = false;
    clearInterval(refreshTimer);
    clearInterval(tokenWatch);
    days.clear();
    showLogin();
  }

  // Se il rinnovo silenzioso fallisce, torna al login (rifiuti di rete a parte).
  window.addEventListener('unhandledrejection', (ev) => {
    if (ev.reason instanceof SessionError) { ev.preventDefault(); needReconnect(); }
  });

  let refreshTimer = null;
  function startAutoRefresh() {
    clearInterval(refreshTimer);
    const s = Number(CFG.AUTO_REFRESH_SECONDS) || 0;
    if (s > 0) refreshTimer = setInterval(() => {
      if (document.hidden || !accessToken) return;
      // A token scaduto il timer non tenta popup (il browser li bloccherebbe).
      if (!tokenUsable()) needReconnect(); else sync().catch(fail);
    }, s * 1000);
  }

  // ---------------------------------------------------------------- PWA
  function initPwa() {
    if ('serviceWorker' in navigator && window.isSecureContext) {
      navigator.serviceWorker.register('sw.js').catch((e) => console.warn('Service worker non registrato', e));
    }
    const btn = $('#btn-install');
    const standalone = matchMedia('(display-mode: standalone)').matches || navigator.standalone === true;
    if (standalone) return;
    // Android e PC (Chrome/Edge): installazione con un clic.
    let promptEvent = null;
    window.addEventListener('beforeinstallprompt', (e) => { e.preventDefault(); promptEvent = e; btn.hidden = false; });
    window.addEventListener('appinstalled', () => { btn.hidden = true; });
    // iPhone/iPad non hanno il prompt: si mostrano le istruzioni.
    const ios = /iPad|iPhone|iPod/.test(navigator.userAgent) || (navigator.platform === 'MacIntel' && navigator.maxTouchPoints > 1);
    if (ios) btn.hidden = false;
    btn.addEventListener('click', async () => {
      if (!promptEvent) return $('#ios-help').showModal();
      promptEvent.prompt();
      await promptEvent.userChoice;
      promptEvent = null;
      btn.hidden = true;
    });
  }

  async function main() {
    initPwa();
    // L'intestazione della tabella si ferma sotto la barra, qualunque sia la sua altezza.
    new ResizeObserver(() => document.documentElement.style.setProperty('--topbar-h', `${$('.topbar').offsetHeight}px`)).observe($('.topbar'));
    const configured = CFG.CLIENT_ID && !CFG.CLIENT_ID.startsWith('INSERISCI') && ROOT && !ROOT.startsWith('INSERISCI');
    if (!configured) return show('screen-setup');
    if (location.protocol === 'file:') {
      show('screen-setup');
      $('#screen-setup .card').innerHTML = '<h2>Avvia con avvia.bat</h2><p>L\'accesso a Google non funziona aprendo il file direttamente. Fai doppio clic su <code>avvia.bat</code> e usa l\'indirizzo <code>http://localhost:8080</code>.</p>';
      return;
    }
    show('screen-login');
    const loginBtn = $('#btn-login');
    loginBtn.disabled = true;
    try { await waitForGoogle(); } catch (e) { return fail(e); }
    initAuth();
    loginBtn.disabled = false;
    $('#btn-login').addEventListener('click', () => login());
    $('#btn-reconnect').addEventListener('click', reconnect);
    $('#btn-logout').addEventListener('click', logout);
    $('#btn-refresh').addEventListener('click', () => sync());
    $('#btn-more').addEventListener('click', () => {
      // Aggiunge solo le nuove righe: le bozze nelle righe esistenti non si perdono.
      const from = dayCount;
      dayCount += MORE_DAYS;
      appendRows(from, dayCount);
      sync(new Set(visibleKeys().slice(from)));
    });

    // Lightbox: chiusura con X, clic sullo sfondo o Esc (gestito dal <dialog>).
    const dlg = $('#lightbox');
    $('#lightbox-close').addEventListener('click', () => dlg.close());
    dlg.addEventListener('click', (e) => { if (e.target === dlg) dlg.close(); });
    dlg.addEventListener('close', closePreview);

    // Sessione salvata su questo dispositivo: riuso del token o rinnovo senza passare dal login.
    const saved = loadAuth();
    if (saved && saved.user_email) {
      me = { name: saved.user_name || '', email: saved.user_email };
      showLogin();
      if (saved.access_token && Number(saved.expires_at) - Date.now() > TOKEN_MARGIN) {
        accessToken = saved.access_token;
        tokenExpiry = Number(saved.expires_at);
        try { return await enterApp(); } catch (e) { if (!(e instanceof SessionError)) fail(e); showLogin(); return; }
      }
      loginBtn.disabled = true;
      loginBtn.textContent = 'Accesso in corso…';
      const ok = await login(true);   // rinnovo silenzioso con login_hint
      loginBtn.disabled = false;
      if (!ok) showLogin('Sessione scaduta: tocca il pulsante per ricollegarti.');
    }
  }

  main();
})();
