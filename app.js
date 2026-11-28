/* Piano Post — calendario verticale dei contenuti, con Google Drive come archivio condiviso.
 *
 * Struttura creata su Drive (dentro ROOT_FOLDER_ID):
 *   2026-11-27/
 *     1 - Da editare/   ← colonna "Da editare"
 *     2 - Reference/    ← colonna "Reference"
 *     3 - Finito/       ← colonna "Finito"
 *     commenti.json     ← colonna "Commenti e note"
 * Tutti i dati vivono su Drive: chi ha accesso alla cartella vede le stesse cose.
 */
(() => {
  'use strict';

  const CFG = window.APP_CONFIG || {};
  const ROOT = CFG.ROOT_FOLDER_ID;
  const SCOPES = 'https://www.googleapis.com/auth/drive';
  const API = 'https://www.googleapis.com/drive/v3';
  const UPLOAD_API = 'https://www.googleapis.com/upload/drive/v3/files';
  const FOLDER_MIME = 'application/vnd.google-apps.folder';
  const NOTES_FILE = 'commenti.json';
  const FILE_FIELDS = 'id,name,mimeType,size,webViewLink,iconLink,createdTime,parents';
  const COLUMNS = [
    { key: 'edit',  label: 'Da editare', folder: '1 - Da editare' },
    { key: 'ref',   label: 'Reference',  folder: '2 - Reference' },
    { key: 'final', label: 'Finito',     folder: '3 - Finito' },
  ];
  const PAGE_DAYS = Number(CFG.DAYS_TO_SHOW) || 30;

  // ------------------------------------------------------------------ utilità
  const $ = (sel) => document.querySelector(sel);
  const qs = (o) => new URLSearchParams(o).toString();
  const qEsc = (s) => String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'");
  const uid = () => (crypto.randomUUID ? crypto.randomUUID() : String(Math.random()).slice(2));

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
    const d = new Date(iso);
    return d.toLocaleString('it-IT', { day: '2-digit', month: 'short', hour: '2-digit', minute: '2-digit' });
  }

  function toast(msg, isError = false) {
    const t = el('div', { class: 'toast' + (isError ? ' error' : ''), text: msg });
    $('#toasts').append(t);
    setTimeout(() => t.remove(), isError ? 7000 : 3500);
  }

  function fail(e) {
    console.error(e);
    toast(e && e.message ? e.message : String(e), true);
  }

  function setStatus(s) { $('#status').textContent = s || ''; }

  // Evita doppie creazioni (es. due file caricati insieme nello stesso giorno).
  const inflight = new Map();
  function once(k, fn) {
    if (!inflight.has(k)) inflight.set(k, fn().finally(() => inflight.delete(k)));
    return inflight.get(k);
  }

  // ---------------------------------------------------------- autenticazione
  let tokenClient = null;
  let accessToken = null;
  let tokenExpiry = 0;
  let pending = null;
  let tokenPromise = null;
  let me = { name: '', email: '' };

  function initAuth() {
    tokenClient = google.accounts.oauth2.initTokenClient({
      client_id: CFG.CLIENT_ID,
      scope: SCOPES,
      callback: (r) => {
        const p = pending; pending = null;
        if (!p) return;
        if (r.error) return p.reject(new Error(r.error_description || r.error));
        accessToken = r.access_token;
        tokenExpiry = Date.now() + (Number(r.expires_in || 3600) - 60) * 1000;
        p.resolve();
      },
      error_callback: (e) => {
        const p = pending; pending = null;
        if (p) p.reject(new Error(e && e.type === 'popup_closed' ? 'Accesso annullato' : (e.message || 'Accesso non riuscito')));
      },
    });
  }

  function requestToken(prompt = '') {
    if (tokenPromise) return tokenPromise;
    tokenPromise = new Promise((resolve, reject) => {
      pending = { resolve, reject };
      tokenClient.requestAccessToken({ prompt });
    }).finally(() => { tokenPromise = null; });
    return tokenPromise;
  }

  async function ensureToken() {
    if (!accessToken || Date.now() > tokenExpiry) await requestToken('');
  }

  // ------------------------------------------------------------ Drive API
  async function authFetch(url, opts = {}, retry = true) {
    await ensureToken();
    const headers = Object.assign({}, opts.headers, { Authorization: `Bearer ${accessToken}` });
    const res = await fetch(url, Object.assign({}, opts, { headers }));
    if (res.status === 401 && retry) { accessToken = null; return authFetch(url, opts, false); }
    if (!res.ok) {
      let msg = `Errore Google Drive (${res.status})`;
      try { const j = await res.json(); if (j.error && j.error.message) msg = j.error.message; } catch (_) {}
      throw new Error(msg);
    }
    return res;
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

  async function listChildren(parentIds, fields) {
    const out = [];
    for (let i = 0; i < parentIds.length; i += 30) {
      const chunk = parentIds.slice(i, i + 30);
      const q = `(${chunk.map((id) => `'${qEsc(id)}' in parents`).join(' or ')}) and trashed=false`;
      out.push(...(await listAll(q, fields)));
    }
    return out;
  }

  async function findOrCreateFolder(name, parentId) {
    const found = await listAll(
      `'${qEsc(parentId)}' in parents and name='${qEsc(name)}' and mimeType='${FOLDER_MIME}' and trashed=false`, 'id');
    if (found.length) return found[0].id;
    const f = await api('/files', { method: 'POST', params: { fields: 'id' }, body: { name, mimeType: FOLDER_MIME, parents: [parentId] } });
    return f.id;
  }

  async function resumableUpload(file, parentId, onProgress) {
    const init = await authFetch(`${UPLOAD_API}?${qs({ uploadType: 'resumable', supportsAllDrives: 'true', fields: FILE_FIELDS })}`, {
      method: 'POST',
      headers: {
        'Content-Type': 'application/json; charset=UTF-8',
        'X-Upload-Content-Type': file.type || 'application/octet-stream',
      },
      body: JSON.stringify({ name: file.name, parents: [parentId] }),
    });
    const location = init.headers.get('Location');
    if (!location) throw new Error('Impossibile avviare il caricamento su Drive');
    return new Promise((resolve, reject) => {
      const xhr = new XMLHttpRequest();
      xhr.open('PUT', location);
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
      xhr.onload = () => (xhr.status >= 200 && xhr.status < 300)
        ? resolve(JSON.parse(xhr.responseText))
        : reject(new Error(`Caricamento di "${file.name}" non riuscito (${xhr.status})`));
      xhr.onerror = () => reject(new Error(`Errore di rete durante il caricamento di "${file.name}"`));
      xhr.send(file);
    });
  }

  // -------------------------------------------------------------- stato
  let dayCount = PAGE_DAYS;
  const days = new Map();

  function day(key) {
    if (!days.has(key)) {
      days.set(key, {
        key, folderId: null, sub: {}, notesId: null, notes: [],
        files: { edit: [], ref: [], final: [] },
        uploads: { edit: [], ref: [], final: [] },
        ui: null,
      });
    }
    return days.get(key);
  }

  function visibleDates() {
    const t = new Date(); t.setHours(0, 0, 0, 0);
    return Array.from({ length: dayCount }, (_, i) => { const d = new Date(t); d.setDate(t.getDate() + i); return d; });
  }

  async function ensureDayFolder(key) {
    const d = day(key);
    if (d.folderId) return d.folderId;
    return once('day:' + key, async () => {
      d.folderId = await findOrCreateFolder(key, ROOT);
      renderDay(key);
      return d.folderId;
    });
  }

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

  // ------------------------------------------------- sincronizzazione Drive
  let syncing = false;

  async function sync() {
    if (syncing) return;
    syncing = true;
    setStatus('Sincronizzazione…');
    try {
      const keys = new Set(visibleDates().map(dateKey));

      // 1) cartelle dei giorni
      const dayFolders = (await listAll(
        `'${qEsc(ROOT)}' in parents and mimeType='${FOLDER_MIME}' and trashed=false`, 'id,name'))
        .filter((f) => keys.has(f.name));

      const fresh = new Map();
      const folderToKey = new Map();
      for (const f of dayFolders) {
        if (!fresh.has(f.name)) fresh.set(f.name, { folderId: f.id, sub: {}, notesId: null, notes: [], files: { edit: [], ref: [], final: [] } });
        folderToKey.set(f.id, f.name);
      }

      // 2) sottocartelle delle colonne + file dei commenti
      const subToCol = new Map();
      const children = await listChildren([...folderToKey.keys()], 'id,name,mimeType,parents');
      for (const c of children) {
        const key = folderToKey.get((c.parents || []).find((p) => folderToKey.has(p)));
        if (!key) continue;
        const entry = fresh.get(key);
        const col = COLUMNS.find((x) => x.folder === c.name);
        if (col && c.mimeType === FOLDER_MIME) {
          if (!entry.sub[col.key]) entry.sub[col.key] = c.id;
          subToCol.set(c.id, [key, col.key]);
        } else if (c.name === NOTES_FILE && !entry.notesId) {
          entry.notesId = c.id;
        }
      }

      // 3) i video dentro le colonne
      const files = await listChildren([...subToCol.keys()], FILE_FIELDS);
      for (const f of files) {
        const ref = subToCol.get((f.parents || []).find((p) => subToCol.has(p)));
        if (ref && f.mimeType !== FOLDER_MIME) fresh.get(ref[0]).files[ref[1]].push(f);
      }

      // 4) commenti
      await Promise.all([...fresh.values()].filter((e) => e.notesId).map(async (e) => {
        try { e.notes = await readNotes(e.notesId); } catch (_) { e.notes = []; }
      }));

      // applica allo stato (mantenendo i caricamenti in corso)
      for (const key of keys) {
        const d = day(key);
        const e = fresh.get(key) || { folderId: null, sub: {}, notesId: null, notes: [], files: { edit: [], ref: [], final: [] } };
        Object.assign(d, { folderId: e.folderId, sub: e.sub, notesId: e.notesId, notes: e.notes, files: e.files });
        renderDay(key);
        COLUMNS.forEach((c) => renderFiles(key, c.key));
        renderNotes(key);
      }
      setStatus('Aggiornato alle ' + new Date().toLocaleTimeString('it-IT', { hour: '2-digit', minute: '2-digit' }));
    } catch (e) {
      setStatus('');
      fail(e);
    } finally {
      syncing = false;
    }
  }

  // --------------------------------------------------------------- file
  function addFiles(key, colKey, fileList) {
    const d = day(key);
    const queue = [...fileList].map((file) => ({ id: uid(), file, pct: 0, bar: null }));
    if (!queue.length) return;
    d.uploads[colKey].push(...queue);
    renderFiles(key, colKey);

    (async () => {
      for (const up of queue) {
        try {
          const parent = await ensureSubfolder(key, colKey);
          const meta = await resumableUpload(up.file, parent, (p) => {
            up.pct = p;
            if (up.bar) up.bar.style.width = `${Math.round(p * 100)}%`;
          });
          d.files[colKey].push(meta);
          toast(`Caricato: ${up.file.name}`);
        } catch (e) {
          fail(e);
        } finally {
          d.uploads[colKey] = d.uploads[colKey].filter((u) => u !== up);
          renderFiles(key, colKey);
        }
      }
    })();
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

  // ------------------------------------------------------------ commenti
  async function readNotes(id) {
    const res = await authFetch(`${API}/files/${id}?${qs({ alt: 'media', supportsAllDrives: 'true' })}`);
    try { const j = JSON.parse(await res.text()); return Array.isArray(j) ? j : []; } catch (_) { return []; }
  }

  async function ensureNotesFile(key) {
    const d = day(key);
    if (d.notesId) return d.notesId;
    const folderId = await ensureDayFolder(key);
    const found = await listAll(`'${qEsc(folderId)}' in parents and name='${NOTES_FILE}' and trashed=false`, 'id');
    if (found.length) { d.notesId = found[0].id; return d.notesId; }
    const f = await api('/files', { method: 'POST', params: { fields: 'id' }, body: { name: NOTES_FILE, mimeType: 'application/json', parents: [folderId] } });
    d.notesId = f.id;
    return d.notesId;
  }

  // Rilegge sempre il file prima di scrivere, così non si sovrascrivono i commenti dei colleghi.
  function changeNotes(key, mutate) {
    return once('notes:' + key, async () => {
      const d = day(key);
      const id = await ensureNotesFile(key);
      const notes = mutate(await readNotes(id));
      await authFetch(`${UPLOAD_API}/${id}?${qs({ uploadType: 'media', supportsAllDrives: 'true' })}`, {
        method: 'PATCH',
        headers: { 'Content-Type': 'application/json; charset=UTF-8' },
        body: JSON.stringify(notes, null, 2),
      });
      d.notes = notes;
      renderNotes(key);
    });
  }

  const addNote = (key, text) => changeNotes(key, (n) => n.concat({
    id: uid(), author: me.name, email: me.email, text, time: new Date().toISOString(),
  }));

  const deleteNote = (key, noteId) => changeNotes(key, (n) => n.filter((x) => x.id !== noteId));

  // ------------------------------------------------------------ interfaccia
  function renderTable() {
    const rows = $('#rows');
    rows.textContent = '';
    let lastMonth = null;
    visibleDates().forEach((date, i) => {
      const month = date.toLocaleDateString('it-IT', { month: 'long', year: 'numeric' });
      if (month !== lastMonth) {
        if (lastMonth !== null) rows.append(el('div', { class: 'month-sep', text: month }));
        lastMonth = month;
      }
      rows.append(buildRow(date, i));
    });
  }

  function buildRow(date, index) {
    const key = dateKey(date);
    const d = day(key);
    const wd = date.getDay();
    const row = el('div', { class: 'row' + (index === 0 ? ' today' : '') + (wd === 0 || wd === 6 ? ' weekend' : '') });

    const dayCell = el('div', { class: 'cell day' });
    const fileCells = {};
    for (const c of COLUMNS) fileCells[c.key] = buildFileCell(key, c);

    const noteList = el('div', { class: 'note-list' });
    const ta = el('textarea', { rows: '1', placeholder: 'Aggiungi una nota…' });
    const send = el('button', { class: 'btn', title: 'Invia (Invio)', text: '➤' });
    const submit = async () => {
      const text = ta.value.trim();
      if (!text) return;
      ta.disabled = send.disabled = true;
      try { await addNote(key, text); ta.value = ''; autosize(ta); } catch (e) { fail(e); }
      ta.disabled = send.disabled = false;
      ta.focus();
    };
    ta.addEventListener('input', () => autosize(ta));
    ta.addEventListener('keydown', (e) => { if (e.key === 'Enter' && !e.shiftKey) { e.preventDefault(); submit(); } });
    send.addEventListener('click', submit);
    const notesCell = el('div', { class: 'cell notes' }, noteList, el('div', { class: 'note-form' }, ta, send));

    row.append(dayCell, ...COLUMNS.map((c) => fileCells[c.key].cell), notesCell);
    d.ui = { date, index, dayCell, fileCells, noteList };

    renderDay(key);
    COLUMNS.forEach((c) => renderFiles(key, c.key));
    renderNotes(key);
    return row;
  }

  function autosize(ta) { ta.style.height = 'auto'; ta.style.height = `${ta.scrollHeight}px`; }

  function buildFileCell(key, col) {
    const list = el('div', { class: 'file-list' });
    const input = el('input', { type: 'file', multiple: true, accept: 'video/*,image/*', hidden: true });
    input.addEventListener('change', () => { addFiles(key, col.key, input.files); input.value = ''; });
    const add = el('button', { class: 'add', text: '+ Aggiungi file', onclick: () => input.click() });
    const cell = el('div', { class: 'cell files', title: `Trascina qui i file (${col.label})` }, list, add, input);

    let depth = 0;
    cell.addEventListener('dragenter', (e) => { if (hasFiles(e)) { e.preventDefault(); depth++; cell.classList.add('drag'); } });
    cell.addEventListener('dragover', (e) => { if (hasFiles(e)) { e.preventDefault(); e.dataTransfer.dropEffect = 'copy'; } });
    cell.addEventListener('dragleave', () => { if (--depth <= 0) { depth = 0; cell.classList.remove('drag'); } });
    cell.addEventListener('drop', (e) => {
      if (!hasFiles(e)) return;
      e.preventDefault(); depth = 0; cell.classList.remove('drag');
      addFiles(key, col.key, e.dataTransfer.files);
    });
    return { cell, list };
  }

  const hasFiles = (e) => e.dataTransfer && [...e.dataTransfer.types].includes('Files');

  function renderDay(key) {
    const d = day(key);
    if (!d.ui) return;
    const { date, index, dayCell } = d.ui;
    dayCell.textContent = '';
    dayCell.append(
      el('span', { class: 'wd', text: date.toLocaleDateString('it-IT', { weekday: 'long' }) }),
      el('span', { class: 'num', text: String(date.getDate()) }),
      el('span', { class: 'mon', text: date.toLocaleDateString('it-IT', { month: 'short', year: 'numeric' }) }),
      index === 0 ? el('span', { class: 'badge', text: 'Oggi' }) : null,
      index === 1 ? el('span', { class: 'badge soft', text: 'Domani' }) : null,
      d.folderId ? el('a', {
        class: 'folder', target: '_blank', rel: 'noopener',
        href: `https://drive.google.com/drive/folders/${d.folderId}`, text: '📁 Apri cartella',
      }) : null,
    );
  }

  function renderFiles(key, colKey) {
    const d = day(key);
    if (!d.ui) return;
    const list = d.ui.fileCells[colKey].list;
    list.textContent = '';
    for (const f of d.files[colKey]) {
      list.append(el('div', { class: 'chip' },
        f.iconLink ? el('img', { src: f.iconLink, alt: '' }) : null,
        el('a', { href: f.webViewLink || '#', target: '_blank', rel: 'noopener', title: f.name, text: f.name }),
        el('span', { class: 'size', text: fmtSize(f.size) }),
        el('button', { class: 'icon-btn', title: 'Sposta nel cestino', text: '✕', onclick: () => trashFile(key, colKey, f) }),
      ));
    }
    for (const up of d.uploads[colKey]) {
      const bar = el('i');
      bar.style.width = `${Math.round(up.pct * 100)}%`;
      up.bar = bar;
      list.append(el('div', { class: 'upload' },
        el('div', { class: 'name', text: `⏫ ${up.file.name} · ${fmtSize(up.file.size)}` }),
        el('div', { class: 'bar' }, bar),
      ));
    }
  }

  function renderNotes(key) {
    const d = day(key);
    if (!d.ui) return;
    const list = d.ui.noteList;
    list.textContent = '';
    for (const n of d.notes) {
      const mine = n.email && me.email && n.email === me.email;
      list.append(el('div', { class: 'note' },
        el('div', { class: 'meta' },
          el('b', { text: n.author || n.email || 'Anonimo' }),
          el('span', { text: n.time ? fmtTime(n.time) : '' }),
          mine ? el('button', {
            class: 'icon-btn', title: 'Elimina nota', text: '✕',
            onclick: async () => { if (confirm('Eliminare questa nota?')) { try { await deleteNote(key, n.id); } catch (e) { fail(e); } } },
          }) : null,
        ),
        el('div', { class: 'text', text: n.text }),
      ));
    }
  }

  // ------------------------------------------------------------- avvio
  function show(screen) {
    for (const id of ['screen-setup', 'screen-login', 'screen-app']) $('#' + id).hidden = id !== screen;
    const inApp = screen === 'screen-app';
    for (const id of ['btn-refresh', 'btn-root', 'user', 'btn-logout']) $('#' + id).hidden = !inApp;
  }

  function waitForGoogle() {
    return new Promise((resolve) => {
      const check = () => (window.google && google.accounts && google.accounts.oauth2) ? resolve() : setTimeout(check, 50);
      check();
    });
  }

  async function login() {
    try {
      await requestToken('');
      const about = await api('/about', { params: { fields: 'user(displayName,emailAddress)' } });
      me = { name: about.user.displayName, email: about.user.emailAddress };
      $('#user').textContent = me.name;
      $('#btn-root').href = `https://drive.google.com/drive/folders/${ROOT}`;
      show('screen-app');
      renderTable();
      await sync();
      startAutoRefresh();
    } catch (e) {
      fail(e);
    }
  }

  function logout() {
    if (accessToken) google.accounts.oauth2.revoke(accessToken, () => {});
    accessToken = null;
    days.clear();
    show('screen-login');
  }

  let refreshTimer = null;
  function startAutoRefresh() {
    clearInterval(refreshTimer);
    const s = Number(CFG.AUTO_REFRESH_SECONDS) || 0;
    if (s > 0) refreshTimer = setInterval(() => { if (!document.hidden && accessToken) sync(); }, s * 1000);
  }

  async function main() {
    const configured = CFG.CLIENT_ID && !CFG.CLIENT_ID.startsWith('INSERISCI') && ROOT && !ROOT.startsWith('INSERISCI');
    if (!configured) return show('screen-setup');
    if (location.protocol === 'file:') {
      show('screen-setup');
      $('#screen-setup .card').innerHTML = '<h2>Avvia con avvia.bat</h2><p>L\'accesso a Google non funziona aprendo il file direttamente. Fai doppio clic su <code>avvia.bat</code> e usa l\'indirizzo <code>http://localhost:8080</code>.</p>';
      return;
    }
    show('screen-login');
    await waitForGoogle();
    initAuth();
    $('#btn-login').addEventListener('click', login);
    $('#btn-logout').addEventListener('click', logout);
    $('#btn-refresh').addEventListener('click', sync);
    $('#btn-more').addEventListener('click', () => { dayCount += PAGE_DAYS; renderTable(); sync(); });
  }

  main();
})();
