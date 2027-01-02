import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';
import os from 'node:os';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB_PATH = path.join(__dirname, 'data', 'rodoslov.db');
// Allow overriding DB location on hosting (e.g. a writable/persistent directory).
// If the requested path is not writable by the process, DB_PATH is updated to the actual working file.
let DB_PATH = process.env.DB_PATH
  ? path.resolve(process.env.DB_PATH)
  : (process.env.DATA_DIR ? path.resolve(process.env.DATA_DIR, 'rodoslov.db') : DEFAULT_DB_PATH);
const PUBLIC_DIR = path.join(__dirname, 'public');
const PORT = Number(process.env.PORT) || 3000;

// --- Auth config (pre-baked; no plaintext password in code) ---
const ADMIN_LOGIN = 'admin';
const ADMIN_SALT = '97eae589a8d4aee7d4e059790659a27a';
const ADMIN_HASH = '6af48642577ec43c8e97912f48bde943b21c16182ca9c58140f8ea438d6ffa6661a214efc3a190b66a19995119518f0b6f42010d073c6627de616c6f67e27999';
const SESSION_TTL_MS = 1000 * 60 * 60 * 12; // 12 hours
const SESSION_SECRET = process.env.SESSION_SECRET
  ? crypto.createHash('sha256').update(String(process.env.SESSION_SECRET)).digest()
  : crypto.randomBytes(32); // ephemeral per server start unless SESSION_SECRET is set

function safeEqualHex(a, b) {
  const ba = Buffer.from(String(a), 'hex');
  const bb = Buffer.from(String(b), 'hex');
  if (ba.length !== bb.length || ba.length === 0) return false;
  return crypto.timingSafeEqual(ba, bb);
}

function verifyPassword(password) {
  const hash = crypto.scryptSync(String(password), ADMIN_SALT, 64).toString('hex');
  return safeEqualHex(hash, ADMIN_HASH);
}

function signSession(payload) {
  const data = Buffer.from(JSON.stringify(payload)).toString('base64url');
  const sig = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  return `${data}.${sig}`;
}

function verifySession(token) {
  if (!token || typeof token !== 'string') return null;
  const parts = token.split('.');
  if (parts.length !== 2) return null;
  const [data, sig] = parts;
  const expected = crypto.createHmac('sha256', SESSION_SECRET).update(data).digest('base64url');
  const a = Buffer.from(sig);
  const b = Buffer.from(expected);
  if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
  try {
    const payload = JSON.parse(Buffer.from(data, 'base64url').toString('utf8'));
    if (!payload || payload.u !== ADMIN_LOGIN) return null;
    if (typeof payload.exp !== 'number' || Date.now() > payload.exp) return null;
    return payload;
  } catch {
    return null;
  }
}

function parseCookies(req) {
  const header = req.headers.cookie || '';
  const out = {};
  header.split(';').forEach(part => {
    const idx = part.indexOf('=');
    if (idx === -1) return;
    const k = part.slice(0, idx).trim();
    const v = part.slice(idx + 1).trim();
    if (k) out[k] = decodeURIComponent(v);
  });
  return out;
}

function getAuth(req) {
  const cookies = parseCookies(req);
  const session = verifySession(cookies.session);
  if (!session) return null;
  return { login: session.u };
}

function setSessionCookie(res, token, maxAgeSec) {
  const parts = [
    `session=${encodeURIComponent(token)}`,
    'Path=/',
    'HttpOnly',
    'SameSite=Strict',
    `Max-Age=${maxAgeSec}`,
  ];
  // Secure only makes sense over https; don't force it so local http works.
  res.setHeader('Set-Cookie', parts.join('; '));
}

function clearSessionCookie(res) {
  res.setHeader('Set-Cookie', 'session=; Path=/; HttpOnly; SameSite=Strict; Max-Age=0');
}

function requireAuth(req, res) {
  const auth = getAuth(req);
  if (!auth) {
    sendJson(res, 401, { error: 'Требуется вход' });
    return null;
  }
  return auth;
}

// --- DB helpers ---
let db = null;
let dbReadOnly = false;
let dbLocationKind = 'default';

function emptyState() {
  return { people: [], events: [], unions: [], media: [], placeCoords: {} };
}

function normalizeState(data) {
  const d = data && typeof data === 'object' ? data : {};
  return {
    people: Array.isArray(d.people) ? d.people : [],
    events: Array.isArray(d.events) ? d.events : [],
    unions: Array.isArray(d.unions) ? d.unions : [],
    media: Array.isArray(d.media) ? d.media : [],
    placeCoords: d.placeCoords && typeof d.placeCoords === 'object' ? d.placeCoords : {},
  };
}

function tryChmod(p, mode) {
  try { fs.chmodSync(p, mode); } catch {}
}

function logDbDiagnostics(contextMessage, e, targetPath = DB_PATH) {
  const dbDir = path.dirname(targetPath);
  const lines = [
    `${contextMessage}: ${String(e && e.message || e)}`,
    `  process uid=${process.getuid ? process.getuid() : '?'} gid=${process.getgid ? process.getgid() : '?'}`,
    `  active DB_PATH=${DB_PATH} (${dbLocationKind}), dbReadOnly=${dbReadOnly}`,
  ];
  for (const p of [targetPath, dbDir, __dirname]) {
    try {
      const st = fs.statSync(p);
      let writable = false;
      try { fs.accessSync(p, fs.constants.W_OK); writable = true; } catch {}
      lines.push(`  ${p}: mode=${(st.mode & 0o7777).toString(8)}, uid=${st.uid}, gid=${st.gid}, writableForProcess=${writable}`);
    } catch (se) {
      lines.push(`  ${p}: недоступен (${se.message})`);
    }
  }
  for (const suffix of ['-wal', '-shm', '-journal']) {
    const p = targetPath + suffix;
    if (fs.existsSync(p)) {
      try {
        const st = fs.statSync(p);
        lines.push(`  ${p}: size=${st.size}, mode=${(st.mode & 0o7777).toString(8)}, uid=${st.uid}, gid=${st.gid}`);
      } catch {}
    }
  }
  console.error(lines.join('\n'));
}

// Real filesystem write check: SQLite needs to create/write/remove journal files in the DB directory.
function canWriteInDir(dir) {
  try {
    const existedBefore = fs.existsSync(dir);
    fs.mkdirSync(dir, { recursive: true });
    // Only relax permissions on directories we create ourselves (e.g. storage/).
    if (!existedBefore) tryChmod(dir, 0o777);
    const probe = path.join(dir, `.wprobe-${process.pid}-${crypto.randomBytes(6).toString('hex')}`);
    fs.writeFileSync(probe, 'ok', { mode: 0o666 });
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

// Reads all app_state rows from a DB file, working around read-only folders, foreign ownership
// and missing/unwritable WAL shared-memory (-shm) files.
function readRowsFromDbFile(filePath) {
  if (!filePath || !fs.existsSync(filePath)) return [];
  if (fs.statSync(filePath).size === 0) return [];

  const mapRows = rows => rows.map(r => ({ key: String(r.key), value: String(r.value) }));
  const readAll = conn => {
    const tbl = conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_state'").get();
    if (!tbl) return [];
    return mapRows(conn.prepare('SELECT key, value FROM app_state').all());
  };

  // 1. If a non-empty WAL exists, replay it on a private writable copy so rows in -wal are not lost.
  const walPath = filePath + '-wal';
  try {
    if (fs.existsSync(walPath) && fs.statSync(walPath).size > 0) {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'rodoslov-wal-'));
      try {
        const tmpDb = path.join(tmpDir, 'snapshot.db');
        fs.writeFileSync(tmpDb, fs.readFileSync(filePath), { mode: 0o666 });
        fs.writeFileSync(tmpDb + '-wal', fs.readFileSync(walPath), { mode: 0o666 });
        const snap = new DatabaseSync(tmpDb);
        try {
          snap.exec('PRAGMA journal_mode = DELETE;');
          return readAll(snap);
        } finally {
          snap.close();
        }
      } finally {
        try { fs.rmSync(tmpDir, { recursive: true, force: true }); } catch {}
      }
    }
  } catch (e) {
    console.warn(`Не удалось воспроизвести -wal на временной копии (${e.message}); читаем основной файл.`);
  }

  // 2. Standard read-only connection (works for DELETE journal mode or accessible -shm).
  try {
    const ro = new DatabaseSync(filePath, { readOnly: true });
    try {
      ro.exec('PRAGMA busy_timeout = 1000;');
      return readAll(ro);
    } finally {
      ro.close();
    }
  } catch {}

  // 3. Read raw bytes into :memory: — never touches -shm/-wal or directory write permissions.
  const buf = fs.readFileSync(filePath);
  if (buf.length < 100 || buf.subarray(0, 15).toString('latin1') !== 'SQLite format 3') {
    throw new Error(`Файл ${filePath} не является базой SQLite`);
  }
  if (buf[18] === 2) buf[18] = 1; // file format write version: WAL -> legacy rollback
  if (buf[19] === 2) buf[19] = 1; // file format read version: WAL -> legacy rollback
  const mem = new DatabaseSync(':memory:');
  try {
    mem.deserialize(buf);
    return readAll(mem);
  } finally {
    mem.close();
  }
}

function writeFreshDbFile(filePath, rows) {
  const fresh = new DatabaseSync(filePath);
  try {
    fresh.exec('PRAGMA journal_mode = DELETE;');
    fresh.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)');
    const ins = fresh.prepare('INSERT INTO app_state (key, value) VALUES (?, ?)');
    if (rows && rows.length) {
      for (const r of rows) ins.run(String(r.key), String(r.value));
    } else {
      ins.run('current', JSON.stringify(emptyState()));
    }
  } finally {
    fresh.close();
  }
  tryChmod(filePath, 0o666);
}

function testWriteTxOn(conn) {
  conn.exec('BEGIN IMMEDIATE');
  try {
    conn.exec("UPDATE app_state SET value = value WHERE 0");
    conn.exec('COMMIT');
    return true;
  } catch (e) {
    try { conn.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

function openRwVerified(filePath) {
  const conn = new DatabaseSync(filePath);
  try {
    conn.exec('PRAGMA busy_timeout = 5000;');
    const tbl = conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_state'").get();
    if (!tbl) {
      conn.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)');
    }
    // Rollback journal (DELETE) avoids -shm / shared memory, which fails on many hosting filesystems.
    try {
      conn.exec('PRAGMA journal_mode = DELETE;');
    } catch {
      // Another process may still hold WAL open; testWriteTxOn below decides if writes actually work.
    }
    testWriteTxOn(conn);
    return conn;
  } catch (e) {
    try { conn.close(); } catch {}
    throw e;
  }
}

// Opens filePath read-write with verified write transaction. If the file itself is read-only or owned
// by another user but its directory is writable by us, atomically replaces the file with a clean copy
// containing all previously readable rows (or seed rows for a brand-new file).
function openWritableAt(filePath, getSeedRows) {
  const dir = path.dirname(filePath);
  if (!canWriteInDir(dir)) {
    throw new Error(`Папка ${dir} недоступна для записи процессу Node.js`);
  }

  let existed = false;
  try { existed = fs.existsSync(filePath) && fs.statSync(filePath).size > 0; } catch {}

  try {
    const conn = openRwVerified(filePath);
    if (!existed) {
      const seed = getSeedRows ? getSeedRows() : [];
      if (seed.length) {
        try {
          const ins = conn.prepare('INSERT OR REPLACE INTO app_state (key, value) VALUES (?, ?)');
          for (const r of seed) ins.run(String(r.key), String(r.value));
        } catch (e) {
          console.warn(`Не удалось перенести начальные данные в ${filePath}: ${e.message}`);
        }
      }
    }
    tryChmod(filePath, 0o666);
    return conn;
  } catch {
    // Direct open/write failed — rebuild and rename into place using directory write permission.
  }

  const rows = existed ? readRowsFromDbFile(filePath) : (getSeedRows ? getSeedRows() : []);
  const tmpPath = path.join(dir, `.rodoslov-new-${process.pid}-${crypto.randomBytes(4).toString('hex')}.db`);
  try {
    writeFreshDbFile(tmpPath, rows);
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try { fs.rmSync(filePath + suffix, { force: true }); } catch {}
    }
    fs.renameSync(tmpPath, filePath);
  } finally {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
  }

  const conn = openRwVerified(filePath);
  tryChmod(filePath, 0o666);
  return conn;
}

function getCandidateDbPaths() {
  const list = [];
  const seen = new Set();
  const add = (p, kind) => {
    if (!p) return;
    const r = path.resolve(p);
    if (!seen.has(r)) { seen.add(r); list.push({ path: r, kind }); }
  };

  if (process.env.DB_PATH) add(process.env.DB_PATH, 'custom');
  else if (process.env.DATA_DIR) add(path.join(process.env.DATA_DIR, 'rodoslov.db'), 'custom');

  // ACLClouds Web Hosting (Node.js): code is unpacked into a fresh release folder on every deploy,
  // while /data is the persistent volume shown as root in the panel file manager ("Файлы").
  if (fs.existsSync('/data')) add('/data/rodoslov.db', 'persistent-data');

  // Live DB created by an earlier run on this host: prefer it over the bundled git DB so restarts never lose edits.
  const localStorageDb = path.join(__dirname, 'storage', 'rodoslov.db');
  if (fs.existsSync(localStorageDb)) add(localStorageDb, 'storage');

  add(DEFAULT_DB_PATH, 'default');

  add(localStorageDb, 'storage');
  if (path.resolve(process.cwd()) !== path.resolve(__dirname)) {
    add(path.join(process.cwd(), 'storage', 'rodoslov.db'), 'storage');
  }
  if (fs.existsSync('/app')) add(path.join('/app', 'storage', 'rodoslov.db'), 'storage');
  add(path.join(os.tmpdir(), 'rodoslov-storage', 'rodoslov.db'), 'tmp-storage');

  return list;
}

function getSeedRowsFromBundled(excludePath) {
  if (fs.existsSync(DEFAULT_DB_PATH) && path.resolve(DEFAULT_DB_PATH) !== path.resolve(excludePath)) {
    try { return readRowsFromDbFile(DEFAULT_DB_PATH); } catch {}
  }
  return [];
}

// Called by openWritableAt only when the target DB file does not exist yet (or is empty).
function getSeedRowsForTarget(cand) {
  // First move into /data on ACLClouds: carry over edits already made in the previous container's /tmp DB.
  if (cand.kind === 'persistent-data') {
    const prevTmpDb = path.join(os.tmpdir(), 'rodoslov-storage', 'rodoslov.db');
    if (fs.existsSync(prevTmpDb) && path.resolve(prevTmpDb) !== path.resolve(cand.path)) {
      try {
        const rows = readRowsFromDbFile(prevTmpDb);
        if (rows.some(r => r.key === 'current')) {
          console.log(`Переносим рабочую базу из временной папки (${prevTmpDb}) в постоянную ${cand.path}.`);
          return rows;
        }
      } catch (e) {
        console.warn(`Не удалось прочитать предыдущую базу из ${prevTmpDb} (${e.message}), берём данные из репозитория.`);
      }
    }
  }
  return getSeedRowsFromBundled(cand.path);
}

function openDatabase(forceReopen = false) {
  if (db && !forceReopen) return db;
  if (db) {
    try { db.close(); } catch {}
    db = null;
  }
  dbReadOnly = false;

  const candidates = getCandidateDbPaths();
  const errors = [];
  for (const cand of candidates) {
    try {
      const conn = openWritableAt(cand.path, () => getSeedRowsForTarget(cand));
      db = conn;
      dbReadOnly = false;
      DB_PATH = cand.path;
      dbLocationKind = cand.kind;
      if (cand.kind === 'tmp-storage') {
        console.warn(`ВНИМАНИЕ: БД размещена во временной папке ${cand.path} (/tmp на хостинге временный и очищается при перезапуске/передеплое). Задайте DB_PATH в постоянную записываемую папку!`);
      } else if (cand.kind === 'persistent-data') {
        console.log(`База данных размещена в постоянной папке хостинга: ${cand.path} (видна в файловом менеджере панели в разделе «Файлы»).`);
      } else if (cand.kind !== 'default' && cand.kind !== 'custom') {
        console.warn(`Папка data/ недоступна для записи процессу Node.js — рабочая база перенесена в ${cand.path}`);
      }
      return db;
    } catch (e) {
      errors.push(`  ${cand.path}: ${e.message}`);
    }
  }

  // All writable locations failed: serve an in-memory snapshot so the tree still opens for viewing.
  for (const cand of candidates) {
    try {
      if (!fs.existsSync(cand.path)) continue;
      const rows = readRowsFromDbFile(cand.path);
      const mem = new DatabaseSync(':memory:');
      mem.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)');
      const ins = mem.prepare('INSERT INTO app_state (key, value) VALUES (?, ?)');
      if (rows.length) for (const r of rows) ins.run(r.key, r.value);
      else ins.run('current', JSON.stringify(emptyState()));
      db = mem;
      dbReadOnly = true;
      DB_PATH = cand.path;
      dbLocationKind = 'readonly-snapshot';
      logDbDiagnostics('Все пути для записи БД недоступны; дерево открыто в режиме только чтения', new Error(errors.join(' | ')), cand.path);
      return db;
    } catch {}
  }

  throw new Error('Не удалось открыть базу данных ни для записи, ни для чтения:\n' + errors.join('\n'));
}

function getDb() {
  return openDatabase(false);
}

process.on('exit', () => {
  try { if (db) db.close(); } catch {}
});

function testWriteTx() {
  if (dbReadOnly || !db) return false;
  try {
    testWriteTxOn(db);
    return true;
  } catch {
    return false;
  }
}

function checkDbWritable() {
  if (testWriteTx()) return true;
  // Try to relocate / self-heal to a writable location.
  try {
    openDatabase(true);
    return testWriteTx();
  } catch (e) {
    logDbDiagnostics('Проверка записи в БД не прошла', e);
    return false;
  }
}

function loadData() {
  try {
    const d = getDb();
    const row = d.prepare("SELECT value FROM app_state WHERE key = 'current'").get();
    if (row) return normalizeState(JSON.parse(row.value));
  } catch (e) {
    console.error(`Ошибка чтения из соединения БД (${e.message}); выполняем прямое чтение файла.`);
  }

  // Last-resort direct read that ignores broken -shm/-wal permissions.
  const rows = readRowsFromDbFile(DB_PATH);
  const cur = rows.find(r => r.key === 'current') || rows[0];
  if (!cur) {
    // DB is reachable but empty: initialize it.
    const empty = emptyState();
    saveData(empty);
    return empty;
  }
  return normalizeState(JSON.parse(cur.value));
}

function doSave(data) {
  if (dbReadOnly || !db) {
    const err = new Error('База данных открыта в режиме только для чтения');
    err.status = 503;
    throw err;
  }
  const d = db;
  d.exec('BEGIN IMMEDIATE');
  try {
    const payload = JSON.stringify(data);
    const stmt = d.prepare("UPDATE app_state SET value = ? WHERE key = 'current'");
    const info = stmt.run(payload);
    if (info.changes === 0) {
      d.prepare("INSERT INTO app_state (key, value) VALUES ('current', ?)").run(payload);
    }
    d.exec('COMMIT');
  } catch (e) {
    try { d.exec('ROLLBACK'); } catch {}
    throw e;
  }
}

function saveData(data) {
  try {
    doSave(data);
    return;
  } catch (e1) {
    logDbDiagnostics('Первая попытка сохранения не удалась, переключаем БД на доступное место', e1);
    try {
      // Re-resolve a writable location (rebuilds in place or relocates to ./storage/) and write full state.
      openDatabase(true);
      doSave(data);
      return;
    } catch (e2) {
      logDbDiagnostics('Сохранение после переключения пути БД тоже не удалось', e2);
      const raw = String(e2 && e2.message || e2);
      const err = new Error(
        `Серверу недоступна запись в файл базы данных. Рабочее дерево временно открыто только для чтения. ` +
        `Проверьте права записи на папку приложения (на ACLClouds: папка /app должна быть доступна на запись, проверьте переменную DB_PATH) ` +
        `или задайте DB_PATH в папку с правами записи. [${raw}]`
      );
      err.status = 503;
      throw err;
    }
  }
}

function newId() {
  return crypto.randomUUID();
}

function normalizeStr(v, maxLen = 500) {
  if (v === null || v === undefined) return '';
  const s = String(v).trim();
  return s.length > maxLen ? s.slice(0, maxLen) : s;
}

function normalizePhoto(v) {
  const s = normalizeStr(v, 500000); // allow data URL (client resizes) but cap size
  if (!s) return '';
  if (s.startsWith('data:image/')) {
    // basic sanity check
    if (!/^data:image\/(png|jpeg|jpg|webp|gif);base64,[a-zA-Z0-9+/=\r\n]+$/.test(s)) {
      return { error: 'Некорректный формат фото' };
    }
    if (s.length > 450000) return { error: 'Фото слишком большое (после сжатия должно быть меньше ~300 КБ)' };
    return s;
  }
  if (s.startsWith('https://') || s.startsWith('http://')) {
    try {
      const u = new URL(s);
      if (u.protocol !== 'http:' && u.protocol !== 'https:') return { error: 'Некорректный URL фото' };
      return s;
    } catch {
      return { error: 'Некорректный URL фото' };
    }
  }
  return { error: 'Фото должно быть ссылкой (http/https) или загруженным изображением' };
}

function normalizePersonInput(body) {
  const src = body && typeof body === 'object' ? body : {};
  const sexRaw = normalizeStr(src.sex, 20).toLowerCase();
  const sex = sexRaw === 'male' || sexRaw === 'female' ? sexRaw : 'unknown';

  const namesIn = Array.isArray(src.names) ? src.names : [];
  const first = namesIn[0] && typeof namesIn[0] === 'object' ? namesIn[0] : {};
  const name = {
    surname: normalizeStr(first.surname ?? src.surname, 120),
    given: normalizeStr(first.given ?? src.given, 120),
    patronymic: normalizeStr(first.patronymic ?? src.patronymic, 120),
  };
  // keep at least a name object
  const names = [name];
  const notes = normalizeStr(src.notes, 5000);

  if (!name.surname && !name.given && !name.patronymic && !notes) {
    return { error: 'Укажите хотя бы имя или фамилию' };
  }

  let photo = '';
  const photoRaw = src.photo ?? src.photoUrl ?? '';
  if (photoRaw) {
    const normalized = normalizePhoto(photoRaw);
    if (normalized && typeof normalized === 'object' && normalized.error) return { error: normalized.error };
    photo = normalized;
  }

  return { value: { sex, names, notes, photo } };
}

function upsertLifeEvent(events, personId, type, yearStr) {
  const tNorm = type.toLowerCase();
  const existingIdx = events.findIndex(e => e.personId === personId && normalizeStr(e.type).toLowerCase() === tNorm);
  const year = normalizeStr(yearStr, 20);
  if (!year) {
    // remove existing if cleared
    if (existingIdx !== -1) events.splice(existingIdx, 1);
    return;
  }
  if (!/^-?\d{1,4}$/.test(year)) {
    return { error: `Некорректный год (${type})` };
  }
  const raw = year;
  const ev = {
    id: existingIdx !== -1 ? events[existingIdx].id : newId(),
    personId,
    type,
    date: { raw, qualifier: 'exact', precision: 'year', calendar: 'gregorian' },
    place: existingIdx !== -1 ? (events[existingIdx].place || '') : '',
    description: existingIdx !== -1 ? (events[existingIdx].description || '') : '',
    createdAt: existingIdx !== -1 ? (events[existingIdx].createdAt || new Date().toISOString()) : new Date().toISOString(),
  };
  // keep any extra fields? not necessary
  if (existingIdx !== -1) events[existingIdx] = { ...events[existingIdx], ...ev };
  else events.push(ev);
  return { ok: true };
}

// --- HTTP helpers ---
function sendJson(res, status, payload, extraHeaders) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
    ...(extraHeaders || {}),
  });
  res.end(body);
}

async function readJsonBody(req, limitBytes = 200_000) {
  return await new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', chunk => {
      size += chunk.length;
      if (size > limitBytes) {
        reject(new Error('Payload too large'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch {
        reject(new Error('Invalid JSON'));
      }
    });
    req.on('error', reject);
  });
}

function contentType(filePath) {
  const ext = path.extname(filePath).toLowerCase();
  return ({
    '.html': 'text/html; charset=utf-8',
    '.js': 'text/javascript; charset=utf-8',
    '.mjs': 'text/javascript; charset=utf-8',
    '.css': 'text/css; charset=utf-8',
    '.json': 'application/json; charset=utf-8',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.ico': 'image/x-icon',
  })[ext] || 'application/octet-stream';
}

function serveStatic(req, res, urlPath) {
  let rel = urlPath === '/' ? '/index.html' : urlPath;
  const safe = path.normalize(rel).replace(/^([.][.][/\\])+/, '');
  const filePath = path.join(PUBLIC_DIR, safe);
  if (!filePath.startsWith(PUBLIC_DIR)) {
    res.writeHead(403); res.end('Forbidden'); return;
  }
  fs.stat(filePath, (err, st) => {
    if (err || !st.isFile()) {
      const index = path.join(PUBLIC_DIR, 'index.html');
      fs.readFile(index, (e2, buf) => {
        if (e2) { res.writeHead(404); res.end('Not found'); return; }
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end(buf);
      });
      return;
    }
    fs.readFile(filePath, (e, buf) => {
      if (e) { res.writeHead(500); res.end('Error'); return; }
      res.writeHead(200, { 'Content-Type': contentType(filePath), 'Content-Length': buf.length });
      res.end(buf);
    });
  });
}

const server = http.createServer(async (req, res) => {
  const url = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  const { pathname } = url;

  try {
    if (req.method === 'GET' && pathname === '/api/health') {
      const dbWritable = checkDbWritable();
      let journalMode = null;
      try { journalMode = db.prepare('PRAGMA journal_mode').get().journal_mode; } catch {}
      return sendJson(res, 200, {
        ok: true,
        dbWritable,
        dbPath: DB_PATH,
        storage: dbLocationKind,
        journalMode,
      });
    }

    // --- Auth ---
    if (req.method === 'GET' && pathname === '/api/auth/me') {
      const auth = getAuth(req);
      return sendJson(res, 200, { authenticated: !!auth, user: auth ? { login: auth.login } : null });
    }

    if (req.method === 'POST' && pathname === '/api/auth/login') {
      const body = await readJsonBody(req);
      const login = normalizeStr(body.login, 100);
      const password = String(body.password ?? '');
      if (!login || !password) return sendJson(res, 400, { error: 'Введите логин и пароль' });
      if (login !== ADMIN_LOGIN || !verifyPassword(password)) {
        return sendJson(res, 401, { error: 'Неверный логин или пароль' });
      }
      const token = signSession({ u: ADMIN_LOGIN, exp: Date.now() + SESSION_TTL_MS });
      // Set cookie header via helper then send json
      setSessionCookie(res, token, Math.floor(SESSION_TTL_MS / 1000));
      return sendJson(res, 200, { ok: true, user: { login: ADMIN_LOGIN } });
    }

    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      clearSessionCookie(res);
      return sendJson(res, 200, { ok: true });
    }

    // --- Public data ---
    if (req.method === 'GET' && pathname === '/api/tree') {
      const data = loadData();
      const auth = getAuth(req);
      return sendJson(res, 200, { ...data, canEdit: !!auth });
    }

    if (req.method === 'GET' && pathname.startsWith('/api/person/')) {
      const id = pathname.slice('/api/person/'.length);
      const data = loadData();
      const person = data.people.find(p => p.id === id);
      if (!person) return sendJson(res, 404, { error: 'Not found' });
      const events = data.events.filter(e => e.personId === id);
      const unions = data.unions.filter(u => (u.partners || []).includes(id) || (u.children || []).includes(id));
      return sendJson(res, 200, { person, events, unions });
    }

    if (req.method === 'GET' && pathname === '/api/stats') {
      const data = loadData();
      return sendJson(res, 200, {
        people: data.people.length,
        events: data.events.length,
        unions: data.unions.length,
        media: data.media.length,
      });
    }

    // --- Protected mutations ---
    if (req.method === 'POST' && pathname === '/api/people') {
      if (!requireAuth(req, res)) return;
      const body = await readJsonBody(req);
      const norm = normalizePersonInput(body);
      if (norm.error) return sendJson(res, 400, { error: norm.error });

      const data = loadData();
      const now = new Date().toISOString();
      const person = {
        id: newId(),
        sex: norm.value.sex,
        names: norm.value.names,
        notes: norm.value.notes,
        photo: norm.value.photo || '',
        createdAt: now,
        updatedAt: now,
      };
      data.people.push(person);

      // Optional birth/death years from form
      const birthRes = upsertLifeEvent(data.events, person.id, 'рождение', body.birthYear);
      if (birthRes && birthRes.error) return sendJson(res, 400, { error: birthRes.error });
      const deathRes = upsertLifeEvent(data.events, person.id, 'смерть', body.deathYear);
      if (deathRes && deathRes.error) return sendJson(res, 400, { error: deathRes.error });

      // Optional family relations (only for new person creation)
      const relMode = normalizeStr(body.relationMode, 40); // 'childOf' | 'parentOf' | 'spouseOf' | ''
      const relatedId = normalizeStr(body.relatedId, 100);
      const parent1Id = normalizeStr(body.parent1Id, 100);
      const parent2Id = normalizeStr(body.parent2Id, 100);

      const personExists = (id) => data.people.some(p => p.id === id);

      if (relMode === 'childOf') {
        if (!parent1Id || !parent2Id) {
          return sendJson(res, 400, { error: 'Для создания ребёнка нужно выбрать двух родителей' });
        }
        if (parent1Id === parent2Id) {
          return sendJson(res, 400, { error: 'Нужно выбрать двух разных родителей' });
        }
        if (!personExists(parent1Id) || !personExists(parent2Id)) {
          return sendJson(res, 400, { error: 'Один из родителей не найден' });
        }

        // Reuse an existing union for the same two parents when possible.
        let union = data.unions.find(u => {
          const partners = Array.isArray(u.partners) ? u.partners : [];
          return partners.includes(parent1Id) && partners.includes(parent2Id);
        });
        if (union) {
          union.children = Array.isArray(union.children) ? union.children : [];
          if (!union.children.includes(person.id)) union.children.push(person.id);
          if (!union.type) union.type = 'marriage';
        } else {
          data.unions.push({
            id: newId(),
            type: 'marriage',
            partners: [parent1Id, parent2Id],
            children: [person.id],
          });
        }
      } else if (relMode === 'parentOf') {
        if (!relatedId) return sendJson(res, 400, { error: 'Выберите ребёнка для связи' });
        if (!personExists(relatedId)) return sendJson(res, 400, { error: 'Связанный человек не найден' });
        data.unions.push({ id: newId(), type: 'marriage', partners: [person.id], children: [relatedId] });
      } else if (relMode === 'spouseOf') {
        if (!relatedId) return sendJson(res, 400, { error: 'Выберите партнёра для связи' });
        if (!personExists(relatedId)) return sendJson(res, 400, { error: 'Связанный человек не найден' });
        data.unions.push({ id: newId(), type: 'marriage', partners: [person.id, relatedId], children: [] });
      } else if (relMode) {
        return sendJson(res, 400, { error: 'Неизвестный тип связи' });
      }

      saveData(data);
      return sendJson(res, 201, { ok: true, person });
    }

    if (req.method === 'PUT' && pathname.startsWith('/api/people/')) {
      if (!requireAuth(req, res)) return;
      const id = pathname.slice('/api/people/'.length);
      const body = await readJsonBody(req);
      const norm = normalizePersonInput(body);
      if (norm.error) return sendJson(res, 400, { error: norm.error });

      const data = loadData();
      const person = data.people.find(p => p.id === id);
      if (!person) return sendJson(res, 404, { error: 'Человек не найден' });

      person.sex = norm.value.sex;
      person.names = norm.value.names;
      person.notes = norm.value.notes;
      person.photo = norm.value.photo || '';
      person.updatedAt = new Date().toISOString();

      const birthRes = upsertLifeEvent(data.events, person.id, 'рождение', body.birthYear);
      if (birthRes && birthRes.error) return sendJson(res, 400, { error: birthRes.error });
      const deathRes = upsertLifeEvent(data.events, person.id, 'смерть', body.deathYear);
      if (deathRes && deathRes.error) return sendJson(res, 400, { error: deathRes.error });

      saveData(data);
      return sendJson(res, 200, { ok: true, person });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/people/')) {
      if (!requireAuth(req, res)) return;
      const id = pathname.slice('/api/people/'.length);
      const data = loadData();
      const before = data.people.length;
      data.people = data.people.filter(p => p.id !== id);
      if (data.people.length === before) return sendJson(res, 404, { error: 'Человек не найден' });

      data.events = data.events.filter(e => e.personId !== id);
      // Remove person from unions; drop unions that become empty/meaningless
      const newUnions = [];
      for (const u of data.unions) {
        const partners = (u.partners || []).filter(pid => pid !== id);
        const children = (u.children || []).filter(cid => cid !== id);
        if (partners.length === 0 && children.length === 0) continue;
        // keep union even if one side remains (it may still carry info) but drop totally degenerate
        if (partners.length === 0 && children.length === 0) continue;
        // also drop if only 1 child and no partners? keep it is harmless but maybe useless; better keep.
        newUnions.push({ ...u, partners, children });
      }
      data.unions = newUnions;

      saveData(data);
      return sendJson(res, 200, { ok: true });
    }

    // static
    if (req.method === 'GET') {
      return serveStatic(req, res, pathname);
    }

    res.writeHead(405);
    res.end('Method not allowed');
  } catch (e) {
    if (!(e && e.status === 503)) console.error(e);
    const status = e && e.message === 'Payload too large' ? 413
      : (e && e.message === 'Invalid JSON' ? 400 : (e && e.status ? e.status : 500));
    return sendJson(res, status, { error: String(e.message || e) });
  }
});

server.listen(PORT, () => {
  console.log(`Rodoslov viewer running at http://localhost:${PORT}`);
  try {
    getDb();
    const writable = checkDbWritable();
    console.log(`Database: ${DB_PATH} (storage=${dbLocationKind}, writable=${writable})`);
    if (dbLocationKind !== 'default' && dbLocationKind !== 'custom' && dbLocationKind !== 'persistent-data') {
      console.log(`База размещена по альтернативному пути ${DB_PATH}, чтобы обойти ограничения прав на ${DEFAULT_DB_PATH}.`);
    }
  } catch (e) {
    logDbDiagnostics('Не удалось открыть базу данных при старте', e);
  }
});
