import http from 'node:http';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { DatabaseSync } from 'node:sqlite';
import crypto from 'node:crypto';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DEFAULT_DB_PATH = path.join(__dirname, 'data', 'rodoslov.db');
// Allow overriding DB location on hosting (e.g. a writable/persistent directory).
const DB_PATH = process.env.DB_PATH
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

function emptyState() {
  return { people: [], events: [], unions: [], media: [], placeCoords: {} };
}

function ensureSchema(conn) {
  conn.exec('PRAGMA busy_timeout = 5000;');

  const tbl = conn.prepare("SELECT name FROM sqlite_master WHERE type = 'table' AND name = 'app_state'").get();
  if (!tbl) {
    conn.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)');
  }
  const row = conn.prepare("SELECT value FROM app_state WHERE key = 'current'").get();
  if (!row) {
    conn.prepare("INSERT INTO app_state (key, value) VALUES ('current', ?)").run(JSON.stringify(emptyState()));
  }

  // Rollback journal (DELETE) avoids WAL shared-memory (-shm) files, which often fail
  // on hosting network filesystems or with mixed file ownership. Best-effort here;
  // if locked or read-only sidecar files block it, saveData/self-heal will handle it.
  try {
    conn.exec('PRAGMA journal_mode = DELETE;');
  } catch (e) {
    console.warn(`journal_mode=DELETE пока недоступен (${e.message}); будет использовано восстановление при записи.`);
  }
}

function openDatabase() {
  if (db) return db;

  const dbDir = path.dirname(DB_PATH);
  fs.mkdirSync(dbDir, { recursive: true });

  // If DB_PATH points to an empty persistent volume on hosting, seed it from the bundled DB.
  if (!fs.existsSync(DB_PATH) && DB_PATH !== DEFAULT_DB_PATH && fs.existsSync(DEFAULT_DB_PATH)) {
    fs.copyFileSync(DEFAULT_DB_PATH, DB_PATH);
  }

  try {
    const conn = new DatabaseSync(DB_PATH);
    try {
      conn.exec('PRAGMA busy_timeout = 5000;');
      ensureSchema(conn);
      db = conn;
      dbReadOnly = false;
      return db;
    } catch (e) {
      try { conn.close(); } catch {}
      throw e;
    }
  } catch (e) {
    logDbDiagnostics('База недоступна для записи при открытии (пробуем только чтение)', e);
  }

  // Fallback: strict read-only connection so the tree remains viewable on read-only filesystems.
  const ro = new DatabaseSync(DB_PATH, { readOnly: true });
  ro.exec('PRAGMA busy_timeout = 5000;');
  const row = ro.prepare("SELECT value FROM app_state WHERE key = 'current'").get();
  if (!row) {
    ro.close();
    throw new Error("Нет записи 'current' в app_state");
  }
  db = ro;
  dbReadOnly = true;
  return db;
}

function getDb() {
  return openDatabase();
}

process.on('exit', () => {
  try { if (db) db.close(); } catch {}
});

function logDbDiagnostics(contextMessage, e) {
  const dbDir = path.dirname(DB_PATH);
  const lines = [`${contextMessage}: ${String(e && e.message || e)}`, `  process uid=${process.getuid ? process.getuid() : '?'} gid=${process.getgid ? process.getgid() : '?'}`];
  for (const p of [DB_PATH, dbDir]) {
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
    const p = DB_PATH + suffix;
    if (fs.existsSync(p)) {
      try {
        const st = fs.statSync(p);
        lines.push(`  ${p}: mode=${(st.mode & 0o7777).toString(8)}, uid=${st.uid}, gid=${st.gid}`);
      } catch {}
    }
  }
  console.error(lines.join('\n'));
}

// Rebuild the DB file into a clean rollback-journal database in the same directory.
// Fixes read-only -wal/-shm leftovers from other users and clears hot journals, preserving
// all rows readable through the current connection. Requires write access to the directory.
function rebuildDatabaseFile() {
  const dbDir = path.dirname(DB_PATH);
  fs.accessSync(dbDir, fs.constants.W_OK);

  const d = getDb();
  const allRows = d.prepare('SELECT key, value FROM app_state').all();

  const tmpPath = path.join(dbDir, `.rodoslov-rebuild-${process.pid}-${Date.now()}.db`);
  try {
    const fresh = new DatabaseSync(tmpPath);
    try {
      fresh.exec('PRAGMA journal_mode = DELETE;');
      fresh.exec('CREATE TABLE app_state (key TEXT PRIMARY KEY NOT NULL, value TEXT NOT NULL)');
      const ins = fresh.prepare('INSERT INTO app_state (key, value) VALUES (?, ?)');
      if (allRows.length) {
        for (const r of allRows) ins.run(r.key, r.value);
      } else {
        ins.run('current', JSON.stringify(emptyState()));
      }
    } finally {
      fresh.close();
    }

    try { if (db) db.close(); } catch {}
    db = null;
    dbReadOnly = false;

    // Remove sidecar files (unlink depends on directory write permission, not file permission).
    for (const suffix of ['-wal', '-shm', '-journal']) {
      try { fs.rmSync(DB_PATH + suffix, { force: true }); } catch {}
    }
    fs.renameSync(tmpPath, DB_PATH);
  } finally {
    try { if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath); } catch {}
  }

  openDatabase();
}

function testWriteTx() {
  const d = getDb();
  if (dbReadOnly) return false;
  d.exec('BEGIN IMMEDIATE');
  try {
    d.exec("UPDATE app_state SET value = value WHERE 0");
  } finally {
    try { d.exec('ROLLBACK'); } catch {}
  }
  return true;
}

function trySelfHealWrite() {
  try {
    rebuildDatabaseFile();
    testWriteTx();
    console.log(`База данных автоматически пересобрана в записываемом режиме: ${DB_PATH}`);
    return true;
  } catch (e) {
    logDbDiagnostics('Автоматическое восстановление записи в БД не удалось', e);
    return false;
  }
}

function checkDbWritable() {
  try {
    return testWriteTx();
  } catch (e) {
    return false;
  }
}

function loadData() {
  const d = getDb();
  const row = d.prepare("SELECT value FROM app_state WHERE key = 'current'").get();
  if (!row) throw new Error("No 'current' record in app_state");
  const data = JSON.parse(row.value);
  return {
    people: Array.isArray(data.people) ? data.people : [],
    events: Array.isArray(data.events) ? data.events : [],
    unions: Array.isArray(data.unions) ? data.unions : [],
    media: Array.isArray(data.media) ? data.media : [],
    placeCoords: data.placeCoords && typeof data.placeCoords === 'object' ? data.placeCoords : {},
  };
}

function doSave(data) {
  const d = getDb();
  d.exec('BEGIN IMMEDIATE');
  try {
    const stmt = d.prepare("UPDATE app_state SET value = ? WHERE key = 'current'");
    const info = stmt.run(JSON.stringify(data));
    if (info.changes === 0) {
      d.prepare("INSERT INTO app_state (key, value) VALUES ('current', ?)").run(JSON.stringify(data));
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
    const raw1 = String(e1 && e1.message || e1);
    if (/cannot start a transaction within a transaction/i.test(raw1)) {
      // Should not happen, but make sure no dangling transaction remains before self-heal.
      try { getDb().exec('ROLLBACK'); } catch {}
    }
    // If the directory is writable, try rebuilding a clean DB file (fixes read-only -wal/-shm
    // from another user and read-only files owned by us when the folder allows replacement).
    if (trySelfHealWrite()) {
      try {
        doSave(data);
        return;
      } catch (e2) {
        logDbDiagnostics('Повторное сохранение после пересборки не удалось', e2);
      }
    }
    logDbDiagnostics('Ошибка сохранения данных в SQLite', e1);
    const raw = String(e1 && e1.message || e1);
    const isAccess = /readonly|read-only|SQLITE_PERM|SQLITE_CANTOPEN|EACCES|EPERM|access denied|unable to open database file/i.test(raw) || dbReadOnly;
    const hint = isAccess
      ? 'Нет прав на запись в базу данных на сервере. Пользователю, под которым запущен Node.js, нужны права записи и в файл rodoslov.db, и в папку с ним (SQLite создаёт там файлы журнала). Также проверьте, нет ли рядом файлов rodoslov.db-wal / rodoslov.db-shm, принадлежащих другому пользователю. Если код на хостинге лежит на диске только для чтения, задайте переменную окружения DB_PATH с путём к базе на записываемом постоянном диске.'
      : `Ошибка SQLite при записи (${raw}). Проверьте права записи на файл БД и папку с ним или задайте записываемый путь через переменную окружения DB_PATH.`;
    const err = new Error(`${hint} [${raw}]`);
    err.status = 503;
    throw err;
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
      return sendJson(res, 200, { ok: true, dbWritable });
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
  console.log(`Database: ${DB_PATH}`);
  try {
    getDb();
    if (!checkDbWritable()) trySelfHealWrite();
    console.log(`Database writable: ${checkDbWritable()}`);
  } catch (e) {
    logDbDiagnostics('Не удалось открыть базу данных при старте', e);
  }
});
