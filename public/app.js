/**
 * Rodoslov interactive family tree viewer.
 * Data model (from /api/tree):
 * - people: [{id, sex, names:[{surname,given,patronymic,...}], notes, ...}]
 * - events: [{id, personId, type, date:{raw,qualifier,precision,...}, place, description}]
 * - unions: [{id, type, partners:[personId,...], children:[personId,...]}]
 */

const state = {
  data: null,
  peopleById: new Map(),
  eventsByPerson: new Map(),
  unionsById: new Map(),
  unionsByPerson: new Map(), // personId -> unions[]
  parentUnionByChild: new Map(), // childId -> union (primary)
  selectedId: null,
  hoverId: null,
  query: '',
  sort: 'name', // 'name' | 'birth'
  view: 'tree', // 'tree' | 'list'
  components: [], // layout components
  nodePos: new Map(), // personId -> {x,y,w,h,componentIndex}
  pan: { x: 40, y: 40, scale: 1 },
  dragging: false,
  dragStart: null,
  didDrag: false,
  suppressNextClick: false,
  auth: { authenticated: false, login: null },
  formPhoto: '',
};

// ---------- Utilities ----------
const SURNAME_PALETTE = [
  '#5F87A3', // steel blue
  '#B06C68', // dusty rose
  '#6E8F64', // sage
  '#B88756', // ochre
  '#7B74A8', // violet
  '#4F9A8A', // teal
  '#A06E8A', // mauve
  '#8A8658', // olive
  '#648B96', // slate
  '#A86A58', // terracotta
  '#7A8C72', // moss
  '#9078A0', // plum
];

function hashString(str) {
  let h = 0;
  for (let i = 0; i < str.length; i++) h = ((h << 5) - h) + str.charCodeAt(i) | 0;
  return Math.abs(h);
}
function surnameColor(surname) {
  const s = normalizeSpace(surname).toLowerCase();
  if (!s || s === '—') return '#97A6A0';
  return SURNAME_PALETTE[hashString(s) % SURNAME_PALETTE.length];
}
function personLineColor(personId) {
  const p = getPerson(personId);
  if (!p) return '#97A6A0';
  const sn = personSurname(p);
  return surnameColor(sn);
}
function unionColor(u) {
  // prefer surname shared by partners/children
  const ids = [...(u.partners || []), ...(u.children || [])];
  for (const id of ids) {
    const p = getPerson(id);
    const sn = personSurname(p);
    if (sn && sn !== '—') return surnameColor(sn);
  }
  return '#97A6A0';
}

function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function normalizeSpace(s) {
  return String(s || '').replace(/\s+/g, ' ').trim();
}

function personName(person) {
  const n = (person && person.names && person.names[0]) || {};
  const surname = normalizeSpace(n.surname);
  const given = normalizeSpace(n.given);
  const patronymic = normalizeSpace(n.patronymic);
  return { surname, given, patronymic };
}

function personDisplayName(person) {
  const { surname, given, patronymic } = personName(person);
  const parts = [surname, given, patronymic].filter(Boolean);
  return parts.length ? parts.join(' ') : 'Без имени';
}

function personShortName(person) {
  const { surname, given, patronymic } = personName(person);
  const givenParts = [given, patronymic].filter(Boolean).join(' ');
  if (surname && givenParts) return surname + ' ' + givenParts;
  return surname || givenParts || 'Без имени';
}

function personSurname(person) {
  const { surname } = personName(person);
  return surname || '—';
}

function personGivenPatronymic(person) {
  const { given, patronymic } = personName(person);
  return [given, patronymic].filter(Boolean).join(' ') || '\u00A0';
}

function initials(person) {
  const { surname, given } = personName(person);
  const a = (surname || given || '?').trim()[0] || '?';
  const b = (surname && given ? given.trim()[0] : (surname || given || '').trim()[1]) || '';
  return (a + b).toUpperCase();
}

function sanitizePhotoUrl(url) {
  const s = normalizeSpace(url);
  if (!s) return '';
  if (s.startsWith('data:image/')) return s;
  if (s.startsWith('/')) return s;
  try {
    const u = new URL(s, window.location.origin);
    if (u.protocol === 'http:' || u.protocol === 'https:') return u.href;
  } catch {}
  return '';
}

function getPersonPhoto(personOrId) {
  const person = typeof personOrId === 'string' ? getPerson(personOrId) : personOrId;
  if (!person) return '';
  for (const key of ['photoUrl', 'photo', 'avatar', 'portrait', 'image', 'img', 'picture']) {
    const v = person[key];
    if (typeof v === 'string') {
      const safe = sanitizePhotoUrl(v);
      if (safe) return safe;
    }
    if (v && typeof v === 'object' && !Array.isArray(v)) {
      const safe = sanitizePhotoUrl(v.url || v.src || v.data || v.href || v.path || v.file);
      if (safe) return safe;
    }
  }
  const mediaRefs = []
    .concat(Array.isArray(person.media) ? person.media : [])
    .concat(Array.isArray(person.photos) ? person.photos : [])
    .concat(Array.isArray(person.images) ? person.images : []);
  for (const ref of mediaRefs) {
    if (typeof ref === 'string') {
      const safe = sanitizePhotoUrl(ref);
      if (safe) return safe;
      const media = (state.data?.media || []).find(m => m && m.id === ref);
      const murl = media ? sanitizePhotoUrl(media.url || media.src || media.data || media.path || media.file || media.href) : '';
      if (murl) return murl;
    } else if (ref && typeof ref === 'object') {
      const safe = sanitizePhotoUrl(ref.url || ref.src || ref.data || ref.path || ref.file || ref.href);
      if (safe) return safe;
      if (ref.id) {
        const media = (state.data?.media || []).find(m => m && m.id === ref.id);
        const murl = media ? sanitizePhotoUrl(media?.url || media?.src || media?.data || media?.path || media?.file || media?.href) : '';
        if (murl) return murl;
      }
    }
  }
  const linked = (state.data?.media || []).find(m => m && (m.personId === person.id || (Array.isArray(m.personIds) && m.personIds.includes(person.id)) || (Array.isArray(m.people) && m.people.includes(person.id))));
  if (linked) {
    const safe = sanitizePhotoUrl(linked.url || linked.src || linked.data || linked.path || linked.file || linked.href);
    if (safe) return safe;
  }
  return '';
}

function avatarHTML(person, extraClass = '', sizeClass = '') {
  const photo = getPersonPhoto(person);
  const cls = ['person-avatar', sexClass(person.sex), sizeClass, extraClass, photo ? 'has-photo' : ''].filter(Boolean).join(' ');
  if (photo) {
    return `<span class="${cls}" aria-hidden="true"><img class="avatar-img" src="${esc(photo)}" alt="" loading="lazy" data-initials="${esc(initials(person))}"></span>`;
  }
  return `<span class="${cls}" aria-hidden="true">${esc(initials(person))}</span>`;
}

function updatePhotoPreview() {
  const preview = document.getElementById('pfPhotoPreview');
  if (!preview) return;
  const src = sanitizePhotoUrl(state.formPhoto);
  if (src) {
    preview.innerHTML = `<img src="${esc(src)}" alt="Предпросмотр" class="preview-img">`;
  } else {
    preview.innerHTML = '<span>Фото</span>';
  }
}

async function fileToAvatarDataUrl(file, maxSize = 560, quality = 0.84) {
  return await new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onload = () => {
      const img = new Image();
      img.onload = () => {
        let { width, height } = img;
        if (!width || !height) { reject(new Error('Пустое изображение')); return; }
        if (width > maxSize || height > maxSize) {
          const scale = Math.min(maxSize / width, maxSize / height);
          width = Math.max(1, Math.round(width * scale));
          height = Math.max(1, Math.round(height * scale));
        }
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, width, height);
        ctx.drawImage(img, 0, 0, width, height);
        resolve(canvas.toDataURL('image/jpeg', quality));
      };
      img.onerror = () => reject(new Error('Не удалось открыть изображение'));
      img.src = reader.result;
    };
    reader.onerror = () => reject(new Error('Не удалось прочитать файл'));
    reader.readAsDataURL(file);
  });
}

function sexLabel(sex) {
  if (sex === 'male') return 'Мужчина';
  if (sex === 'female') return 'Женщина';
  return 'Пол не указан';
}

function sexClass(sex) {
  if (sex === 'male') return 'male';
  if (sex === 'female') return 'female';
  return 'unknown';
}

function eventTypeLabel(type) {
  const t = normalizeSpace(type).toLowerCase();
  if (t === 'рождение' || t === 'birth') return 'Рождение';
  if (t === 'смерть' || t === 'death') return 'Смерть';
  if (!t) return 'Событие';
  return type.charAt(0).toUpperCase() + type.slice(1);
}

function eventYear(event) {
  if (!event || !event.date) return null;
  const d = event.date;
  if (d && typeof d === 'object') {
    if (d.raw) {
      const m = String(d.raw).match(/-?\d{3,4}/);
      if (m) return parseInt(m[0], 10);
    }
    if (typeof d.lo === 'number' && Number.isFinite(d.lo)) {
      // Rata-die-like day number; common epoch in this schema appears to be days from 0000-12-31-ish.
      // Convert approximately to Gregorian year.
      const year = rataDieToYear(d.lo);
      if (year !== null) return year;
    }
  }
  if (typeof d === 'string') {
    const m = d.match(/-?\d{3,4}/);
    if (m) return parseInt(m[0], 10);
  }
  return null;
}

function rataDieToYear(rd) {
  // Algorithm: convert rata die (days since 0001-01-01 = 1 in some systems) to Gregorian.
  // The stored values (e.g. 665836 for 1824) match rata die with epoch 0000-12-31 (Rata Die where 0001-01-01 = 1).
  // We'll convert using the standard algorithm.
  try {
    const z = Math.floor(rd);
    if (!Number.isFinite(z) || z < 0 || z > 4000000) return null;
    // Gregorian from rata die (civil; RD 1 = 0001-01-01 proleptic Gregorian)
    const n = z - 1;
    const q400 = Math.floor(n / 146097);
    let d1 = n % 146097;
    const q100 = Math.floor(d1 / 36524);
    if (q100 === 4) { d1 = 36524 * 4 - 1; }
    d1 = d1 % 36524;
    const q4 = Math.floor(d1 / 1461);
    let d2 = d1 % 1461;
    const q1 = Math.floor(d2 / 365);
    if (q1 === 4) { d2 = 365 * 4 - 1; }
    d2 = d2 % 365;
    const year = 400 * q400 + 100 * Math.min(q100, 3) + 4 * q4 + Math.min(q1, 3);
    // month/day not needed; year is year-1 in 0-based, adjust:
    // Actually year computed is offset from year 1. Need to be careful.
    // Easier: use Date from JD. RD = JD - 1721424.5 (for noon-based JD). For integer days:
    // Use a simple conversion via JS Date as fallback around proleptic Gregorian.
    const jd = z + 1721424; // approximate
    return jdToYear(jd);
  } catch {
    return null;
  }
}

function jdToYear(jd) {
  // Algorithm from Meeus/Jones for Julian Day Number to Gregorian date
  const J = Math.floor(jd + 0.5);
  const f = J + 1401;
  const z = Math.floor((4 * f + 3) / 146097);
  const e = 4 * f + 3 - 146097 * z;
  const g = Math.floor((e % 1461) / 4);
  const h = 5 * g + 2;
  const day = Math.floor((h % 153) / 5) + 1;
  const month = ((Math.floor(h / 153) + 2) % 12) + 1;
  const year = 100 * z + Math.floor(e / 1461) - 4800 + Math.floor((14 - month) / 12);
  if (!Number.isFinite(year) || year < -5000 || year > 3000) return null;
  return year;
}

function formatDate(date) {
  if (!date) return '';
  if (typeof date === 'string') return date;
  if (typeof date === 'object') {
    if (date.raw) {
      const raw = String(date.raw).trim();
      if (raw) return raw;
    }
    const y = eventYear({ date });
    if (y !== null) {
      if (date.qualifier === 'about') return `ок. ${y}`;
      if (date.qualifier === 'before') return `до ${y}`;
      if (date.qualifier === 'after') return `после ${y}`;
      return String(y);
    }
  }
  return '';
}

function getPersonEvents(personId) {
  return state.eventsByPerson.get(personId) || [];
}

function getBirthYear(personId) {
  const evs = getPersonEvents(personId);
  for (const e of evs) {
    const t = normalizeSpace(e.type).toLowerCase();
    if (t === 'рождение' || t === 'birth') {
      const y = eventYear(e);
      if (y !== null) return y;
    }
  }
  // fallback: any event year
  for (const e of evs) {
    const y = eventYear(e);
    if (y !== null) return y;
  }
  return null;
}

function getDeathYear(personId) {
  const evs = getPersonEvents(personId);
  for (const e of evs) {
    const t = normalizeSpace(e.type).toLowerCase();
    if (t === 'смерть' || t === 'death') {
      const y = eventYear(e);
      if (y !== null) return y;
    }
  }
  return null;
}

function yearsLabel(personId) {
  const b = getBirthYear(personId);
  const d = getDeathYear(personId);
  if (b === null && d === null) return '';
  if (b !== null && d !== null) return `${b} — ${d}`;
  if (b !== null) return `р. ${b}`;
  return `ум. ${d}`;
}

function getPerson(id) {
  return state.peopleById.get(id) || null;
}

function familyLabelForPerson(personId) {
  // Prefer surname, else "Без фамилии", attach a small disambiguator from root-ish name if needed later.
  const p = getPerson(personId);
  if (!p) return 'Семья';
  const { surname } = personName(p);
  return surname || 'Без фамилии';
}

// ---------- Data indexing ----------
function indexData(data) {
  state.data = data;
  state.peopleById = new Map();
  state.eventsByPerson = new Map();
  state.unionsById = new Map();
  state.unionsByPerson = new Map();
  state.parentUnionByChild = new Map();

  for (const p of data.people || []) {
    state.peopleById.set(p.id, p);
  }
  for (const e of data.events || []) {
    if (!e || !e.personId) continue;
    if (!state.eventsByPerson.has(e.personId)) state.eventsByPerson.set(e.personId, []);
    state.eventsByPerson.get(e.personId).push(e);
  }
  // sort events by year then type
  for (const [pid, list] of state.eventsByPerson) {
    list.sort((a, b) => {
      const ya = eventYear(a); const yb = eventYear(b);
      if (ya !== null && yb !== null && ya !== yb) return ya - yb;
      if (ya !== null && yb === null) return -1;
      if (ya === null && yb !== null) return 1;
      return 0;
    });
  }

  for (const u of data.unions || []) {
    state.unionsById.set(u.id, u);
    const members = [...(u.partners || []), ...(u.children || [])];
    for (const pid of members) {
      if (!state.unionsByPerson.has(pid)) state.unionsByPerson.set(pid, []);
      const arr = state.unionsByPerson.get(pid);
      if (!arr.includes(u)) arr.push(u);
    }
    for (const cid of (u.children || [])) {
      if (!state.parentUnionByChild.has(cid)) state.parentUnionByChild.set(cid, u);
    }
  }
}

// ---------- Graph / layout ----------
/**
 * Layout model:
 * - Spouse clusters: people linked by marriage unions are placed next to each
 *   other in one vertical "family block" on the same generation column.
 * - Generations flow left -> right (oldest on the left).
 * - Connectors are strictly orthogonal and always terminate on card edges.
 */
const LAYOUT = {
  cardW: 215,
  cardH: 78,
  rowGap: 170,      // vertical space for connectors between generations
  spouseGap: 26,    // horizontal gap between spouses in one cluster
  clusterGap: 56,   // horizontal gap between distinct clusters in one row
  padX: 70,
  padY: 50,
};

function buildComponents() {
  const people = (state.data.people || []).filter(p => p && p.names && p.names.length);
  const unions = (state.data.unions || []).filter(u => u && (u.partners || []).some(id => state.peopleById.has(id)));
  const pset = new Set(people.map(p => p.id));

  // 1. Union-find over partners: spouses belong to the same cluster
  const ufParent = new Map(people.map(p => [p.id, p.id]));
  function find(x) {
    const p = ufParent.get(x);
    if (p === x) return x;
    const r = find(p);
    ufParent.set(x, r);
    return r;
  }
  function ufUnion(a, b) {
    const ra = find(a), rb = find(b);
    if (ra !== rb) ufParent.set(ra, rb);
  }
  for (const u of unions) {
    const ps = (u.partners || []).filter(id => pset.has(id));
    for (let i = 1; i < ps.length; i++) ufUnion(ps[0], ps[i]);
  }

  const clusterMap = new Map();
  const clusterOf = new Map();
  for (const p of people) {
    const key = find(p.id);
    if (!clusterMap.has(key)) clusterMap.set(key, []);
    clusterMap.get(key).push(p.id);
    clusterOf.set(p.id, key);
  }

  // Sort members inside cluster: male left/first? for vertical stacking, put male above female
  const sexOrder = { male: 0, female: 1, unknown: 2 };
  for (const ids of clusterMap.values()) {
    ids.sort((a, b) => {
      const pa = getPerson(a), pb = getPerson(b);
      const sa = sexOrder[pa?.sex] ?? 3, sb = sexOrder[pb?.sex] ?? 3;
      if (sa !== sb) return sa - sb;
      return personDisplayName(pa).localeCompare(personDisplayName(pb), 'ru');
    });
  }

  // 2. Parent union per child (first recorded union that lists this child)
  const parentUnionByChild = new Map();
  for (const u of unions) {
    for (const cid of (u.children || [])) {
      if (pset.has(cid) && !parentUnionByChild.has(cid)) parentUnionByChild.set(cid, u);
    }
  }
  state.parentUnionByChild = parentUnionByChild;

  // 3. Build cluster objects and cluster parent/child relationships (via parent unions)
  const clusterList = [];
  for (const [key, ids] of clusterMap) {
    clusterList.push({
      key,
      members: ids,
      level: 0,
      unions: unions.filter(u => (u.partners || []).some(id => ids.includes(id))),
    });
  }
  const clusterByKey = new Map(clusterList.map(c => [c.key, c]));

  const parentClustersOf = new Map(clusterList.map(c => [c.key, new Set()]));
  const childClustersOf = new Map(clusterList.map(c => [c.key, new Set()]));
  for (const [cid, u] of parentUnionByChild) {
    const ps = (u.partners || []).filter(id => pset.has(id));
    const cCluster = clusterOf.get(cid);
    for (const pid of ps) {
      const pCluster = clusterOf.get(pid);
      if (pCluster && cCluster && pCluster !== cCluster) {
        parentClustersOf.get(cCluster).add(pCluster);
        childClustersOf.get(pCluster).add(cCluster);
      }
    }
  }

  // 4. Generation levels: one genealogical generation = one horizontal row.
  //    Anchored by descendant depth (longest chain down to the youngest leaves) so
  //    branches with different numbers of recorded ancestors still align with their
  //    true contemporaries; spouses share a cluster level and siblings stay together.
  const clusterKeys = clusterList.map(c => c.key);
  const indegree = new Map(clusterKeys.map(k => [k, parentClustersOf.get(k).size]));
  const queue = clusterKeys.filter(k => indegree.get(k) === 0);
  const topo = [];
  const inTopo = new Set();
  while (queue.length) {
    const k = queue.shift();
    if (inTopo.has(k)) continue;
    inTopo.add(k);
    topo.push(k);
    for (const ck of childClustersOf.get(k)) {
      indegree.set(ck, indegree.get(ck) - 1);
      if (indegree.get(ck) === 0) queue.push(ck);
    }
  }
  for (const k of clusterKeys) {
    if (!inTopo.has(k)) { topo.push(k); inTopo.add(k); }
  }
  const topoIndex = new Map(topo.map((k, i) => [k, i]));

  // Longest chain of descendants below each cluster (guarded against accidental cycles)
  const downDepth = new Map();
  for (let i = topo.length - 1; i >= 0; i--) {
    const k = topo[i];
    let best = 0;
    for (const ck of childClustersOf.get(k)) {
      if (topoIndex.get(ck) > topoIndex.get(k)) best = Math.max(best, (downDepth.get(ck) || 0) + 1);
    }
    downDepth.set(k, best);
  }
  const maxDown = Math.max(0, ...downDepth.values());
  const rawLevel = new Map(clusterKeys.map(k => [k, maxDown - downDepth.get(k)]));

  // Children of the same parent union belong on one level (the highest row required
  // by any sibling, so descendants of child-bearing siblings still fit below).
  const siblingsByUnion = new Map();
  for (const [cid, u] of parentUnionByChild) {
    const ck = clusterOf.get(cid);
    if (!ck) continue;
    if (!siblingsByUnion.has(u)) siblingsByUnion.set(u, new Set());
    siblingsByUnion.get(u).add(ck);
  }
  for (const keys of siblingsByUnion.values()) {
    const shared = Math.min(...[...keys].map(k => rawLevel.get(k)));
    for (const k of keys) rawLevel.set(k, shared);
  }

  // Completely isolated people (no parents and no children) stay on the top row.
  for (const k of clusterKeys) {
    if (parentClustersOf.get(k).size === 0 && childClustersOf.get(k).size === 0) rawLevel.set(k, 0);
  }

  // Guarantee every parent cluster is strictly above its child clusters.
  for (const k of topo) {
    let lv = rawLevel.get(k);
    for (const pk of parentClustersOf.get(k)) lv = Math.max(lv, (rawLevel.get(pk) || 0) + 1);
    rawLevel.set(k, lv);
  }

  // Compact levels so there are no empty rows, then map back to individual people.
  const sortedLevels = [...new Set(rawLevel.values())].sort((a, b) => a - b);
  const compactLevel = new Map(sortedLevels.map((lv, i) => [lv, i]));
  const gen = new Map();
  for (const c of clusterList) {
    const lv = compactLevel.get(rawLevel.get(c.key)) ?? 0;
    c.level = lv;
    for (const pid of c.members) gen.set(pid, lv);
  }

  // 5. Column assignment & vertical ordering (barycenter heuristic, multiple sweeps)
  const maxLevel = Math.max(0, ...clusterList.map(c => c.level));
  const columns = Array.from({ length: maxLevel + 1 }, () => []);
  for (const c of clusterList) columns[c.level].push(c);

  for (const col of columns) {
    col.sort((a, b) => {
      const ya = getBirthYear(a.members[0]) ?? 9999;
      const yb = getBirthYear(b.members[0]) ?? 9999;
      if (ya !== yb) return ya - yb;
      return personDisplayName(getPerson(a.members[0])).localeCompare(personDisplayName(getPerson(b.members[0])), 'ru');
    });
  }

  // Barycenter sweeps forward and backward to keep related families near each other
  for (let pass = 0; pass < 6; pass++) {
    for (let li = 1; li < columns.length; li++) {
      const prevOrder = new Map(columns[li - 1].map((c, i) => [c.key, i]));
      columns[li].sort((a, b) => {
        const pa = [...parentClustersOf.get(a.key)].filter(k => prevOrder.has(k)).map(k => prevOrder.get(k));
        const pb = [...parentClustersOf.get(b.key)].filter(k => prevOrder.has(k)).map(k => prevOrder.get(k));
        const av = pa.length ? pa.reduce((s, v) => s + v, 0) / pa.length : 1e6;
        const bv = pb.length ? pb.reduce((s, v) => s + v, 0) / pb.length : 1e6;
        if (av !== bv) return av - bv;
        const ya = getBirthYear(a.members[0]) ?? 9999;
        const yb = getBirthYear(b.members[0]) ?? 9999;
        return ya - yb;
      });
    }
    for (let li = columns.length - 2; li >= 0; li--) {
      const nextOrder = new Map(columns[li + 1].map((c, i) => [c.key, i]));
      columns[li].sort((a, b) => {
        const ca = [...childClustersOf.get(a.key)].filter(k => nextOrder.has(k)).map(k => nextOrder.get(k));
        const cb = [...childClustersOf.get(b.key)].filter(k => nextOrder.has(k)).map(k => nextOrder.get(k));
        const av = ca.length ? ca.reduce((s, v) => s + v, 0) / ca.length : 1e6;
        const bv = cb.length ? cb.reduce((s, v) => s + v, 0) / cb.length : 1e6;
        if (av !== bv) return av - bv;
        return 0;
      });
    }
  }

  // 6. Compute absolute coordinates (vertical tree: generations top -> bottom)
  const leftCorridorW = 220;
  const rightCorridorW = 220;
  const nodePadX = LAYOUT.padX + leftCorridorW;
  const rowStep = LAYOUT.cardH + LAYOUT.rowGap;

  const clusterWidth = c => c.members.length * LAYOUT.cardW + (c.members.length - 1) * LAYOUT.spouseGap;
  const rowWidths = columns.map(row => row.reduce((s, c) => s + clusterWidth(c), 0) + Math.max(0, row.length - 1) * LAYOUT.clusterGap);
  const maxRowWidth = Math.max(...rowWidths, LAYOUT.cardW);

  const nodePos = new Map();
  const clusterPos = new Map();
  const columnInfo = []; // rowInfo per generation (kept name for minimal downstream churn)

  for (let li = 0; li < columns.length; li++) {
    const row = columns[li];
    const y = LAYOUT.padY + li * rowStep;
    let x = nodePadX + (maxRowWidth - rowWidths[li]) / 2;
    const rowItems = [];

    for (const c of row) {
      const w = clusterWidth(c);
      const membersPos = [];
      c.members.forEach((pid, idx) => {
        const px = x + idx * (LAYOUT.cardW + LAYOUT.spouseGap);
        const pos = { x: px, y, w: LAYOUT.cardW, h: LAYOUT.cardH, level: li };
        nodePos.set(pid, pos);
        membersPos.push(pos);
      });
      const cp = { cluster: c, x, y, w, h: LAYOUT.cardH, level: li, membersPos };
      clusterPos.set(c.key, cp);
      rowItems.push(cp);
      x += w + LAYOUT.clusterGap;
    }
    columnInfo.push({ level: li, y, items: rowItems });
  }

  // 7. Collision-avoidance: keep unrelated clusters out of the horizontal span of child buses.
  function refreshColumnItems() {
    for (const row of columnInfo) {
      row.items.sort((a, b) => a.x - b.x);
      for (let i = 1; i < row.items.length; i++) {
        const prev = row.items[i - 1];
        const cur = row.items[i];
        const minX = prev.x + prev.w + LAYOUT.clusterGap;
        if (cur.x < minX) cur.x = minX;
      }
      for (const cp of row.items) {
        cp.membersPos.length = 0;
        cp.cluster.members.forEach((pid, idx) => {
          const px = cp.x + idx * (LAYOUT.cardW + LAYOUT.spouseGap);
          const pos = nodePos.get(pid);
          pos.x = px; pos.y = cp.y;
          cp.membersPos.push(pos);
        });
      }
    }
  }

  for (let pass = 0; pass < 10; pass++) {
    let moved = false;
    refreshColumnItems();

    for (const cp of clusterPos.values()) {
      for (const u of cp.cluster.unions) {
        const children = (u.children || []).filter(cid => nodePos.has(cid));
        if (!children.length) continue;
        const childXs = children.map(cid => nodePos.get(cid).x + nodePos.get(cid).w / 2);
        const leftX = Math.min(...childXs);
        const rightX = Math.max(...childXs);
        const childLevels = new Set(children.map(cid => nodePos.get(cid).level));
        for (const li of childLevels) {
          const items = columnInfo[li] ? columnInfo[li].items : [];
          for (const other of items) {
            if (children.some(cid => other.cluster.members.includes(cid))) continue;
            const pad = 12;
            if (!(other.x + other.w < leftX - pad || other.x > rightX + pad)) {
              const newX = rightX + pad;
              if (newX > other.x) { other.x = newX; moved = true; }
            }
          }
        }
      }
    }
    if (!moved) break;
  }

  refreshColumnItems();

  // Recompute bounds
  let maxX = 0, maxY = 0;
  for (const pos of nodePos.values()) {
    maxX = Math.max(maxX, pos.x + pos.w);
    maxY = Math.max(maxY, pos.y + pos.h);
  }
  state.corridorLeftStart = 20;
  state.corridorLeftEnd = nodePadX - 16;
  state.corridorRightStart = maxX + 16;
  state.corridorRightEnd = maxX + rightCorridorW - 16;
  maxX += rightCorridorW + LAYOUT.padX;
  maxY += LAYOUT.padY;

  state.nodePos = nodePos;
  state.clusterList = clusterList;
  state.clusterPos = clusterPos;
  state.columns = columnInfo;
  state.unions = unions;
  state.layout = {
    width: Math.max(800, maxX),
    height: Math.max(500, maxY),
    nodeW: LAYOUT.cardW,
    nodeH: LAYOUT.cardH,
  };

  // Build a pseudo-component for list view compatibility
  const levelOfPerson = gen;
  state.components = [{
    label: 'Родословное дерево',
    personIds: people.map(p => p.id),
    level: levelOfPerson,
    parentsOf: new Map(people.map(p => {
      const u = parentUnionByChild.get(p.id);
      return [p.id, u ? (u.partners || []).filter(id => pset.has(id)) : []];
    })),
    childrenOf: new Map(people.map(p => {
      const kids = unions.flatMap(u => (u.partners || []).some(id => id === p.id) ? (u.children || []).filter(cid => pset.has(cid)) : []);
      return [p.id, [...new Set(kids)]];
    })),
  }];
}

// ---------- Rendering: tree ----------
function renderTree() {
  const nodesEl = document.getElementById('treeNodes');
  const linesEl = document.getElementById('treeLines');
  const emptyEl = document.getElementById('treeEmpty');
  nodesEl.innerHTML = '';
  linesEl.innerHTML = '';

  if (!state.nodePos || state.nodePos.size === 0) {
    emptyEl.hidden = false;
    return;
  }
  emptyEl.hidden = true;

  const { width, height } = state.layout;
  linesEl.setAttribute('width', width);
  linesEl.setAttribute('height', height);
  linesEl.setAttribute('viewBox', `0 0 ${width} ${height}`);
  linesEl.style.width = width + 'px';
  linesEl.style.height = height + 'px';

  // Render nodes
  const frag = document.createDocumentFragment();
  for (const [id, pos] of state.nodePos) {
    const person = getPerson(id);
    if (!person) continue;
    const node = document.createElement('button');
    node.className = `person-node ${sexClass(person.sex)}`;
    node.dataset.id = id;
    node.style.left = pos.x + 'px';
    node.style.top = pos.y + 'px';
    node.style.width = pos.w + 'px';
    node.style.minHeight = pos.h + 'px';

    const surname = personSurname(person);
    const given = personGivenPatronymic(person);
    const years = yearsLabel(id);
    const color = personLineColor(id);
    const photo = getPersonPhoto(person);
    node.style.setProperty('--line-color', color);
    node.classList.toggle('has-photo', !!photo);
    node.innerHTML = `
      <span class="node-avatar-wrap">${avatarHTML(person, 'node-avatar')}</span>
      <span class="node-text">
        <span class="node-surname">${esc(surname)}</span>
        <span class="node-given">${esc(given)}</span>
        <span class="node-years ${years ? '' : 'muted'}">${esc(years || 'Годы неизвестны')}</span>
      </span>
    `;
    node.addEventListener('click', (e) => {
      if (state.suppressNextClick) { state.suppressNextClick = false; return; }
      selectPerson(id, { scrollList: true, fromTree: true, openModal: true });
    });
    node.addEventListener('mouseenter', () => setHoverPerson(id));
    node.addEventListener('mouseleave', () => { if (!state.dragging) clearHoverPerson(id); });
    node.addEventListener('focus', () => setHoverPerson(id));
    node.addEventListener('blur', () => clearHoverPerson(id));
    frag.appendChild(node);
  }
  nodesEl.appendChild(frag);

  // Render strictly orthogonal connectors (vertical tree: top -> bottom).
  // Every link is an independent polyline; no two links share a segment (>1 common point).
  const paths = [];
  const dots = [];
  const clusterPos = state.clusterPos;
  const rowStep = LAYOUT.cardH + LAYOUT.rowGap;
  const rowTop = li => LAYOUT.padY + li * rowStep;
  const rowBottom = li => rowTop(li) + LAYOUT.cardH;

  // Global allocators so no two segments ever coincide.
  const usedGapY = new Map(); // gap index -> allocated horizontal lane Y values
  function allocGapY(gap, minY, maxY) {
    const used = usedGapY.get(gap) || [];
    let y = minY;
    while (y <= maxY && used.some(uy => Math.abs(uy - y) < 6)) y += 7;
    if (y > maxY) y = maxY + 7 * (used.length + 1);
    used.push(y);
    usedGapY.set(gap, used);
    return y;
  }

  const usedV = []; // X values of all non-corridor vertical segments
  function pickVerticalX(minX, maxX, preferred) {
    const center = Math.max(minX, Math.min(maxX, preferred));
    for (let step = 0; step <= 160; step += 5) {
      for (const sign of step === 0 ? [1] : [1, -1]) {
        const x = center + sign * step;
        if (x < minX || x > maxX) continue;
        if (!usedV.some(ux => Math.abs(ux - x) < 4.5)) {
          usedV.push(x);
          return x;
        }
      }
    }
    usedV.push(center);
    return center;
  }

  const usedCorridorLeft = [];
  const usedCorridorRight = [];
  function allocCorridorX(useLeft) {
    const arr = useLeft ? usedCorridorLeft : usedCorridorRight;
    const startX = useLeft ? state.corridorLeftStart + 6 : state.corridorRightEnd - 6;
    const endX = useLeft ? state.corridorLeftEnd : state.corridorRightStart;
    const dir = useLeft ? 1 : -1;
    let x = startX;
    while ((useLeft ? x <= endX : x >= endX) && arr.some(ux => Math.abs(ux - x) < 7)) x += dir * 8;
    arr.push(x);
    return x;
  }

  const usedMarriageY = [];
  const corridorMid = (state.corridorLeftEnd + state.corridorRightStart) / 2;

  for (const cp of clusterPos.values()) {
    const cluster = cp.cluster;
    const centerY = cp.y + cp.h / 2;
    const memberIndex = new Map(cluster.members.map((id, i) => [id, i]));

    const drawableUnions = cluster.unions.map(u => {
      const partners = (u.partners || []).filter(pid => memberIndex.has(pid));
      const children = (u.children || []).filter(cid => state.nodePos.has(cid));
      return { u, partners, children, color: unionColor(u) };
    }).filter(x => x.partners.length > 0 && (x.children.length > 0 || x.partners.length > 1));

    for (const { u, partners, children, color } of drawableUnions) {
      const partnerPositions = partners
        .map(pid => ({ pid, idx: memberIndex.get(pid), pos: cp.membersPos[memberIndex.get(pid)] }))
        .filter(x => x.pos)
        .sort((a, b) => a.idx - b.idx);

      // Marriage connectors between adjacent spouses (horizontal line, each with its own Y).
      let marriage = null; // { y, x1, x2 }
      if (partnerPositions.length >= 2) {
        for (let k = 0; k < partnerPositions.length - 1; k++) {
          const leftPos = partnerPositions[k].pos;
          const rightPos = partnerPositions[k + 1].pos;
          const x1 = leftPos.x + leftPos.w;
          const x2 = rightPos.x;
          if (x2 <= x1) continue;
          let y = centerY;
          for (let step = 0; step < 100; step += 6) {
            const candidates = step === 0 ? [centerY] : [centerY + step, centerY - step];
            const found = candidates.find(cy => cy >= cp.y + 10 && cy <= cp.y + cp.h - 10 && !usedMarriageY.some(uy => Math.abs(uy - cy) < 6));
            if (found !== undefined) { y = found; break; }
          }
          usedMarriageY.push(y);
          if (!marriage) marriage = { y, x1, x2 };
          paths.push(`<path class="union-line" data-union="${esc(u.id)}" d="M ${fmt(x1)} ${fmt(y)} L ${fmt(x2)} ${fmt(y)}" style="stroke:${color}"/>`);
          dots.push(`<circle class="union-dot" data-union="${esc(u.id)}" cx="${fmt((x1 + x2) / 2)}" cy="${fmt(y)}" r="3.2" style="stroke:${color}"/>`);
        }
      }

      if (!children.length) continue;

      // Departure span: marriage connector between spouses, or bottom edge of the single parent.
      const depY = marriage ? marriage.y : (partnerPositions[0].pos.y + partnerPositions[0].pos.h);
      const depMin = marriage ? marriage.x1 + 2 : partnerPositions[0].pos.x + 8;
      const depMax = marriage ? marriage.x2 - 2 : partnerPositions[0].pos.x + partnerPositions[0].pos.w - 8;
      const childTargets = children.map(cid => {
        const p = state.nodePos.get(cid);
        return { id: cid, x: p.x + p.w / 2, y: p.y, level: p.level };
      }).sort((a, b) => a.x - b.x);

      childTargets.forEach((c, childIndex) => {
        const depPreferred = depMin + (childIndex + 1) / (childTargets.length + 1) * (depMax - depMin);
        const x0 = pickVerticalX(depMin, depMax, depPreferred);
        const x1 = pickVerticalX(c.x - 28, c.x + 28, c.x);
        let d;
        if (c.level <= cp.level + 1) {
          const laneY = allocGapY(cp.level, rowBottom(cp.level) + 10, rowTop(cp.level + 1) - 12);
          d = `M ${fmt(x0)} ${fmt(depY)} L ${fmt(x0)} ${fmt(laneY)} L ${fmt(x1)} ${fmt(laneY)} L ${fmt(x1)} ${fmt(c.y)}`;
        } else {
          const laneY = allocGapY(cp.level, rowBottom(cp.level) + 10, rowTop(cp.level + 1) - 12);
          const approachY = allocGapY(c.level - 1, rowBottom(c.level - 1) + 10, rowTop(c.level) - 12);
          const useLeft = (x0 + x1) / 2 < corridorMid;
          const corridorX = allocCorridorX(useLeft);
          d = `M ${fmt(x0)} ${fmt(depY)} L ${fmt(x0)} ${fmt(laneY)} L ${fmt(corridorX)} ${fmt(laneY)} L ${fmt(corridorX)} ${fmt(approachY)} L ${fmt(x1)} ${fmt(approachY)} L ${fmt(x1)} ${fmt(c.y)}`;
        }
        paths.push(`<path class="child-line link-line" data-union="${esc(u.id)}" data-child="${esc(c.id)}" d="${d}" style="stroke:${color}"/>`);
        dots.push(`<circle class="junction-dot" data-union="${esc(u.id)}" cx="${fmt(x1)}" cy="${fmt(c.y)}" r="2.4" style="fill:${color}"/>`);
      });
    }
  }

  linesEl.innerHTML = `<g class="links-group">${paths.join('\n')}</g><g class="dots-group">${dots.join('\n')}</g>`;
  applyTransform();
  updateNodeHighlight();
}

function fmt(n) { return Number(n).toFixed(1); }

function getRelatedPersonIds(personId) {
  // "Whole branch": all ancestors + all descendants from the hovered person,
  // plus spouses of everyone in that branch (so family units stay visible).
  const related = new Set();
  const visitedUp = new Set();
  const visitedDown = new Set();

  function addSpouses(id) {
    const unions = state.unionsByPerson.get(id) || [];
    for (const u of unions) {
      for (const pid of (u.partners || [])) if (pid) related.add(pid);
    }
  }

  function goUp(id) {
    if (!id || visitedUp.has(id)) return;
    visitedUp.add(id);
    related.add(id);
    addSpouses(id);
    const pu = state.parentUnionByChild.get(id);
    if (pu) {
      for (const pid of (pu.partners || [])) {
        if (pid) goUp(pid);
      }
    }
  }

  function goDown(id) {
    if (!id || visitedDown.has(id)) return;
    visitedDown.add(id);
    related.add(id);
    addSpouses(id);
    const unions = state.unionsByPerson.get(id) || [];
    for (const u of unions) {
      if (!(u.partners || []).includes(id)) continue;
      for (const cid of (u.children || [])) {
        if (cid) goDown(cid);
      }
    }
  }

  // include the person and their spouses
  related.add(personId);
  addSpouses(personId);

  // ancestors (and ancestors' spouses)
  const pu = state.parentUnionByChild.get(personId);
  if (pu) {
    for (const pid of (pu.partners || [])) {
      if (pid) goUp(pid);
    }
  }

  // descendants (and descendants' spouses)
  const unions = state.unionsByPerson.get(personId) || [];
  for (const u of unions) {
    if ((u.partners || []).includes(personId)) {
      for (const cid of (u.children || [])) {
        if (cid) goDown(cid);
      }
    }
  }

  // Also include siblings? No, "branch" means lineage. But include own siblings' parents already included.
  return related;
}

function getRelatedUnionIds(personId) {
  const relatedPeople = getRelatedPersonIds(personId);
  const ids = new Set();
  for (const u of (state.data.unions || [])) {
    const partners = (u.partners || []).filter(Boolean);
    const children = (u.children || []).filter(Boolean);
    const partnerIn = partners.some(pid => relatedPeople.has(pid));
    const childIn = children.some(cid => relatedPeople.has(cid));
    if (partnerIn && childIn) { ids.add(u.id); continue; }
    if (!childIn && partners.length > 0 && partners.every(pid => relatedPeople.has(pid))) { ids.add(u.id); continue; }
  }
  return ids;
}

function setHoverPerson(id) {
  if (state.hoverId === id) return;
  state.hoverId = id;
  applyHoverHighlight();
}

function clearHoverPerson(id) {
  if (id && state.hoverId !== id) return;
  state.hoverId = null;
  applyHoverHighlight();
}

function applyHoverHighlight() {
  const hoverId = state.hoverId;
  const q = state.query.trim().toLowerCase();
  const nodes = document.querySelectorAll('.person-node');
  const hasHover = !!hoverId;
  const relatedPeople = hasHover ? getRelatedPersonIds(hoverId) : null;
  const relatedUnions = hasHover ? getRelatedUnionIds(hoverId) : null;

  nodes.forEach(node => {
    const id = node.dataset.id;
    const isActive = id === state.selectedId;
    const isHover = id === hoverId;
    const isRelated = relatedPeople ? relatedPeople.has(id) : false;
    node.classList.toggle('active', isActive);
    node.classList.toggle('hovered', isHover);
    node.classList.toggle('related', hasHover && isRelated && !isHover);

    let dim = false;
    if (hasHover) {
      dim = !isRelated;
    } else if (q) {
      const p = getPerson(id);
      const hay = personDisplayName(p).toLowerCase();
      const match = hay.includes(q);
      dim = !match && !isActive;
      node.classList.toggle('match', match && !isActive);
    } else {
      node.classList.toggle('match', false);
    }
    node.classList.toggle('dimmed', dim);
  });

  // Highlight lines
  document.querySelectorAll('#treeLines [data-union]').forEach(el => {
    if (!hasHover) {
      el.classList.remove('dimmed', 'highlighted');
      return;
    }
    const uid = el.getAttribute('data-union');
    const rel = relatedUnions.has(uid);
    el.classList.toggle('highlighted', rel);
    el.classList.toggle('dimmed', !rel);
  });
}

function updateNodeHighlight() {
  applyHoverHighlight();
}

// ---------- Rendering: sidebar list ----------
function renderPeopleList() {
  const metaEl = document.getElementById('searchMeta');
  if (!metaEl) return;
  const people = state.data?.people || [];
  const q = state.query.trim().toLowerCase();
  const count = q ? people.filter(p => personDisplayName(p).toLowerCase().includes(q)).length : 0;
  metaEl.textContent = q ? `Найдено: ${count} из ${people.length}` : '';
}

// ---------- Rendering: details ----------
function buildPersonDetailHTML(personId) {
  const person = getPerson(personId);
  if (!person) return '';
  const years = yearsLabel(personId);

  const events = getPersonEvents(personId);
  const eventsHTML = events.length === 0
    ? `<p class="event-empty">События не указаны.</p>`
    : events.map(e => {
        const label = eventTypeLabel(e.type);
        const date = formatDate(e.date);
        const place = normalizeSpace(e.place);
        const desc = normalizeSpace(e.description);
        const main = [date, desc].filter(Boolean).join(' · ') || '—';
        return `
          <div class="event-row">
            <div class="event-type">${esc(label)}</div>
            <div class="event-value">
              <span>${esc(main)}</span>
              ${place ? `<span class="event-place">${esc(place)}</span>` : ''}
            </div>
          </div>
        `;
      }).join('');

  const notes = normalizeSpace(person.notes);
  const notesHTML = notes ? `
    <div class="detail-section">
      <h3 class="section-title">Заметки</h3>
      <p class="notes-text">${esc(person.notes)}</p>
    </div>` : '';

  const canEdit = !!state.auth.authenticated;
  const actionsHTML = canEdit ? `
    <div class="detail-actions">
      <button type="button" class="btn" id="modalEditPersonBtn" data-edit-id="${esc(person.id)}">Редактировать</button>
      <button type="button" class="btn btn-danger" id="modalDeletePersonBtn" data-delete-id="${esc(person.id)}">Удалить</button>
    </div>
  ` : `<p class="inline-note">Чтобы редактировать дерево, войдите в систему.</p>`;

  const photoUrl = getPersonPhoto(person);
  const photoSection = photoUrl ? `
    <div class="detail-section">
      <h3 class="section-title">Фотография</h3>
      <div class="detail-photo-wrap">
        <img class="detail-photo-img" src="${esc(photoUrl)}" alt="${esc(personDisplayName(person))}" loading="lazy">
      </div>
    </div>` : '';

  return `
    <div class="detail-header">
      ${avatarHTML(person, 'detail-avatar')}
      <div class="detail-header-text">
        <p class="detail-sex">${esc(sexLabel(person.sex))}</p>
        <h2 class="detail-name">${esc(personDisplayName(person))}</h2>
        <p class="detail-years">${esc(years || 'Даты жизни неизвестны')}</p>
        ${actionsHTML}
      </div>
    </div>
    ${photoSection}
    <div class="detail-section">
      <h3 class="section-title">События</h3>
      <div class="events-list">${eventsHTML}</div>
    </div>
    <div class="detail-section">
      <h3 class="section-title">Семья</h3>
      <div class="family-block">${buildFamilyHTML(personId)}</div>
    </div>
    ${notesHTML}
    <div class="detail-section detail-meta">
      <span class="meta-id">ID: ${esc(person.id)}</span>
    </div>
  `;
}

function wireFamilyLinks(container, opts = {}) {
  container.querySelectorAll('[data-person-id]').forEach(el => {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-person-id');
      if (id && state.peopleById.has(id)) {
        selectPerson(id, { scrollTree: true, scrollList: true, openModal: opts.inModal });
      }
    });
  });
}

function renderDetails() {
  // Detail side panel removed: details are shown in the modal on click.
  // Keep modal content in sync if it is currently open.
  const modal = document.getElementById('personModal');
  if (modal && !modal.hidden && state.selectedId) {
    renderPersonModal(state.selectedId);
  }
}

async function deletePersonById(id) {
  if (!state.auth.authenticated) { openAuthModal(); return; }
  const person = getPerson(id);
  const name = person ? personDisplayName(person) : 'этого человека';
  if (!confirm(`Удалить ${name} из дерева? Связи и события этого человека тоже будут удалены.`)) return;
  try {
    await apiFetch(`/api/people/${encodeURIComponent(id)}`, { method: 'DELETE' });
    closeEditModal();
    closePersonModal();
    const wasSelected = state.selectedId === id;
    await reloadData(true);
    if (wasSelected) {
      state.selectedId = pickDefaultPerson();
      renderPeopleList();
      renderDetails();
      updateNodeHighlight();
      if (state.selectedId) centerOnPerson(state.selectedId);
    }
  } catch (e2) {
    if (e2.status === 401) setAuth({ authenticated: false });
    alert(e2.message || 'Не удалось удалить');
  }
}

function renderPersonModal(personId) {
  const body = document.getElementById('modalBody');
  const person = getPerson(personId);
  if (!person) { closePersonModal(); return; }
  body.innerHTML = buildPersonDetailHTML(personId);
  wireFamilyLinks(body, { inModal: true });

  const editBtn = body.querySelector('#modalEditPersonBtn');
  if (editBtn) {
    editBtn.addEventListener('click', () => {
      const id = editBtn.getAttribute('data-edit-id');
      if (id) openEditModal(id);
    });
  }
  const delBtn = body.querySelector('#modalDeletePersonBtn');
  if (delBtn) {
    delBtn.addEventListener('click', async () => {
      const id = delBtn.getAttribute('data-delete-id');
      if (id) await deletePersonById(id);
    });
  }
}

function openPersonModal(personId) {
  const modal = document.getElementById('personModal');
  renderPersonModal(personId);
  modal.hidden = false;
  document.body.style.overflow = 'hidden';
  document.getElementById('modalClose').focus();
}

function closePersonModal() {
  const modal = document.getElementById('personModal');
  if (modal.hidden) return;
  modal.hidden = true;
  document.body.style.overflow = '';
}

function renderPersonLink(personId, extraLabel) {
  const p = getPerson(personId);
  if (!p) return '';
  const years = yearsLabel(personId);
  return `
    <button class="family-link" data-person-id="${esc(personId)}">
      <span class="family-dot ${sexClass(p.sex)}" aria-hidden="true"></span>
      <span class="family-link-name">${esc(personDisplayName(p))}${extraLabel ? ` <span style="color:#7A8580">(${esc(extraLabel)})</span>` : ''}</span>
      <span class="family-link-years">${esc(years)}</span>
    </button>
  `;
}

function buildFamilyHTML(personId) {
  const unions = state.unionsByPerson.get(personId) || [];
  const parentUnion = state.parentUnionByChild.get(personId) || null;

  const sections = [];

  // Parents
  if (parentUnion) {
    const parents = (parentUnion.partners || []).filter(Boolean);
    if (parents.length > 0) {
      sections.push(`
        <div class="family-group">
          <div class="family-group-title">Родители</div>
          <div class="family-links">
            ${parents.map(pid => renderPersonLink(pid)).join('')}
          </div>
        </div>
      `);
    }
    // Siblings
    const siblings = (parentUnion.children || []).filter(cid => cid && cid !== personId);
    if (siblings.length > 0) {
      sections.push(`
        <div class="family-group">
          <div class="family-group-title">Братья и сёстры</div>
          <div class="family-links">
            ${siblings.map(pid => renderPersonLink(pid)).join('')}
          </div>
        </div>
      `);
    }
  } else {
    sections.push(`
      <div class="family-group">
        <div class="family-group-title">Родители</div>
        <div class="family-empty">Не указаны в дереве.</div>
      </div>
    `);
  }

  // Partners & children per union
  const partnerUnions = unions.filter(u => (u.partners || []).includes(personId));
  if (partnerUnions.length > 0) {
    for (const u of partnerUnions) {
      const partners = (u.partners || []).filter(pid => pid !== personId);
      if (partners.length > 0) {
        sections.push(`
          <div class="family-group">
            <div class="family-group-title">${partnerUnions.length > 1 ? 'Супруг/партнёр' : 'Супруг/партнёр'}</div>
            <div class="family-links">
              ${partners.map(pid => renderPersonLink(pid)).join('')}
            </div>
          </div>
        `);
      }
      const kids = (u.children || []).filter(Boolean);
      if (kids.length > 0) {
        sections.push(`
          <div class="family-group">
            <div class="family-group-title">Дети${partnerUnions.length > 1 ? '' : ''}</div>
            <div class="family-links">
              ${kids.map(pid => renderPersonLink(pid)).join('')}
            </div>
          </div>
        `);
      }
    }
  } else {
    // maybe no partner union but still show children section as empty? no need
  }

  if (sections.length === 0) {
    return `<p class="family-empty">Семейные связи не указаны.</p>`;
  }
  return sections.join('');
}

// ---------- Rendering: list view ----------
function renderListView() {
  const container = document.getElementById('listViewInner');
  const comps = state.components;
  if (!comps.length) {
    container.innerHTML = `<div class="empty-hint">Нет данных.</div>`;
    return;
  }

  // Build a card per component
  const q = state.query.trim().toLowerCase();
  container.innerHTML = comps.map((comp, idx) => {
    // collect people in component, optionally filter
    let people = comp.personIds.map(id => getPerson(id)).filter(Boolean);
    if (q) {
      people = people.filter(p => personDisplayName(p).toLowerCase().includes(q));
      if (people.length === 0) return '';
    }
    // order by generation then name
    people.sort((a, b) => {
      const la = comp.level.get(a.id) || 0;
      const lb = comp.level.get(b.id) || 0;
      if (la !== lb) return la - lb;
      return personDisplayName(a).localeCompare(personDisplayName(b), 'ru');
    });

    const title = comp.label || `Семья ${idx + 1}`;
    const count = people.length;
    const cards = people.map(p => {
      const active = p.id === state.selectedId ? 'active' : '';
      const years = yearsLabel(p.id);
      const role = describeRole(p.id, comp);
      return `
        <button class="list-person ${active}" data-id="${esc(p.id)}">
          ${avatarHTML(p)}
          <span class="list-person-body">
            <div class="pname">${esc(personDisplayName(p))}</div>
            <div class="pyears">${esc(years || 'Годы неизвестны')}</div>
            ${role ? `<div class="prole">${esc(role)}</div>` : ''}
          </span>
        </button>
      `;
    }).join('');

    return `
      <article class="family-card">
        <div class="family-card-header">
          <h2 class="family-card-title">${esc(title)}</h2>
          <span class="family-card-count">${count} ${pluralPeople(count)}</span>
        </div>
        <div class="family-card-grid">
          ${cards}
        </div>
      </article>
    `;
  }).join('');

  container.querySelectorAll('.list-person').forEach(el => {
    el.addEventListener('click', () => {
      const id = el.getAttribute('data-id');
      selectPerson(id, { scrollList: true, openModal: true });
    });
  });
}

function describeRole(personId, comp) {
  const level = comp.level.get(personId) || 0;
  const hasParents = (comp.parentsOf.get(personId) || []).length > 0;
  const hasChildren = (comp.childrenOf.get(personId) || []).length > 0;
  if (!hasParents && hasChildren) return `Поколение ${level + 1} · основатель`;
  if (hasParents && hasChildren) return `Поколение ${level + 1}`;
  if (hasParents && !hasChildren) return `Поколение ${level + 1}`;
  if (!hasParents && !hasChildren) return '';
  return `Поколение ${level + 1}`;
}

function pluralPeople(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'человек';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'человека';
  return 'человек';
}

// ---------- Interaction ----------
function selectPerson(id, opts = {}) {
  state.selectedId = id;
  updateNodeHighlight();
  renderPeopleList();
  renderDetails();
  if (state.view === 'list') renderListView();

  // (top name inscription removed by request)

  if (opts.scrollTree) {
    centerOnPerson(id);
  }

  // On mobile, close sidebar after selection from list
  if (opts.fromList) closeSidebar();

  if (opts.openModal) openPersonModal(id);
}

function centerOnPerson(id, animate = false) {
  const pos = state.nodePos.get(id);
  const viewport = document.getElementById('treeViewport');
  if (!pos || !viewport) return;
  const vw = viewport.clientWidth;
  const vh = viewport.clientHeight;
  const targetScale = state.pan.scale < 0.7 ? 0.9 : state.pan.scale;
  const x = vw / 2 - (pos.x + pos.w / 2) * targetScale;
  const y = vh / 2 - (pos.y + pos.h / 2) * targetScale;
  state.pan.scale = targetScale;
  state.pan.x = x;
  state.pan.y = y;
  applyTransform();
  syncZoomLabel();
}

function applyTransform() {
  const canvas = document.getElementById('treeCanvas');
  if (!canvas) return;
  canvas.style.transform = `translate(${state.pan.x}px, ${state.pan.y}px) scale(${state.pan.scale})`;
}

function syncZoomLabel() {
  const el = document.getElementById('zoomLabel');
  if (el) el.textContent = Math.round(state.pan.scale * 100) + '%';
}

function zoomAt(clientX, clientY, factor) {
  const viewport = document.getElementById('treeViewport');
  const rect = viewport.getBoundingClientRect();
  const px = clientX - rect.left;
  const py = clientY - rect.top;
  const oldScale = state.pan.scale;
  const newScale = Math.min(2.2, Math.max(0.2, oldScale * factor));
  if (newScale === oldScale) return;
  // keep point under cursor fixed
  const worldX = (px - state.pan.x) / oldScale;
  const worldY = (py - state.pan.y) / oldScale;
  state.pan.scale = newScale;
  state.pan.x = px - worldX * newScale;
  state.pan.y = py - worldY * newScale;
  applyTransform();
  syncZoomLabel();
}

function fitToView() {
  const viewport = document.getElementById('treeViewport');
  if (!viewport || !state.layout) return;
  const vw = viewport.clientWidth;
  const vh = viewport.clientHeight;
  const { width, height } = state.layout;
  if (width <= 0 || height <= 0) return;
  const padding = 40;
  const scale = Math.min((vw - padding * 2) / width, (vh - padding * 2) / height, 1.1);
  const clamped = Math.max(0.2, Math.min(1.2, scale));
  state.pan.scale = clamped;
  state.pan.x = (vw - width * clamped) / 2;
  state.pan.y = (vh - height * clamped) / 2;
  applyTransform();
  syncZoomLabel();
}

function setupPanZoom() {
  const viewport = document.getElementById('treeViewport');
  if (!viewport) return;

  viewport.addEventListener('pointerdown', (e) => {
    if (e.button !== 0) return;
    // don't pan when clicking on node
    if (e.target.closest('.person-node')) return;
    state.dragging = true;
    state.didDrag = false;
    state.dragStart = { x: e.clientX, y: e.clientY, panX: state.pan.x, panY: state.pan.y, pointerId: e.pointerId };
    viewport.classList.add('dragging');
    viewport.setPointerCapture(e.pointerId);
  });

  viewport.addEventListener('pointermove', (e) => {
    if (!state.dragging || !state.dragStart) return;
    const dx = e.clientX - state.dragStart.x;
    const dy = e.clientY - state.dragStart.y;
    if (Math.abs(dx) > 2 || Math.abs(dy) > 2) state.didDrag = true;
    state.pan.x = state.dragStart.panX + dx;
    state.pan.y = state.dragStart.panY + dy;
    applyTransform();
  });

  function endDrag(e) {
    if (!state.dragging) return;
    state.dragging = false;
    viewport.classList.remove('dragging');
    if (state.didDrag) {
      // prevent accidental click after drag? pointer events are on viewport, nodes get click separately
      // We handle node click suppression via flag set on pointerup on node if dragged
    }
    state.dragStart = null;
  }
  viewport.addEventListener('pointerup', endDrag);
  viewport.addEventListener('pointercancel', endDrag);
  viewport.addEventListener('pointerleave', (e) => { if (e.pointerType !== 'mouse') endDrag(e); });

  // Suppress node click if it was a drag
  viewport.addEventListener('click', (e) => {
    if (state.didDrag) {
      // if click bubbled from a node after dragging, suppress
      if (e.target.closest('.person-node')) {
        e.stopPropagation();
        e.preventDefault();
      }
      state.didDrag = false;
    }
  }, true);

  viewport.addEventListener('wheel', (e) => {
    e.preventDefault();
    const delta = -e.deltaY;
    let factor;
    if (e.ctrlKey) {
      factor = delta > 0 ? 1.06 : 0.94;
    } else {
      factor = delta > 0 ? 1.12 : 0.89;
    }
    zoomAt(e.clientX, e.clientY, factor);
  }, { passive: false });

  // Touch drag already handled by pointer events. Double click to fit? no, keep simple.
}

function setupControls() {
  // Search
  const search = document.getElementById('searchInput');
  let t = null;
  search.addEventListener('input', () => {
    clearTimeout(t);
    t = setTimeout(() => {
      state.query = search.value;
      renderPeopleList();
      updateNodeHighlight();
      if (state.view === 'list') renderListView();
    }, 120);
  });
  search.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      search.value = '';
      state.query = '';
      renderPeopleList();
      updateNodeHighlight();
      if (state.view === 'list') renderListView();
      search.blur();
    }
  });

  // Keyboard shortcut /
  window.addEventListener('keydown', (e) => {
    if (e.key === '/' && !e.ctrlKey && !e.metaKey && !e.altKey) {
      const tag = (document.activeElement && document.activeElement.tagName) || '';
      if (tag === 'INPUT' || tag === 'TEXTAREA' || tag === 'SELECT' || document.activeElement?.isContentEditable) return;
      e.preventDefault();
      openSidebar();
      search.focus();
    }
  });


  // View toggle
  document.getElementById('viewToggle').addEventListener('click', (e) => {
    const btn = e.target.closest('[data-view]');
    if (!btn) return;
    const view = btn.getAttribute('data-view');
    if (!view) return;
    setView(view);
    closeSidebar();
  });

  // Person modal
  document.getElementById('modalClose').addEventListener('click', closePersonModal);
  document.getElementById('modalBackdrop').addEventListener('click', closePersonModal);

  // Auth modal
  document.getElementById('loginBtn').addEventListener('click', openAuthModal);
  document.getElementById('logoutBtn').addEventListener('click', handleLogout);
  document.getElementById('authClose').addEventListener('click', closeAuthModal);
  document.getElementById('authBackdrop').addEventListener('click', closeAuthModal);
  document.getElementById('loginCancel').addEventListener('click', closeAuthModal);
  document.getElementById('loginForm').addEventListener('submit', handleLoginSubmit);

  // Edit modal
  document.getElementById('addPersonBtn').addEventListener('click', () => openEditModal(null));
  document.getElementById('editClose').addEventListener('click', closeEditModal);
  document.getElementById('editBackdrop').addEventListener('click', closeEditModal);
  document.getElementById('editCancel').addEventListener('click', closeEditModal);
  document.getElementById('personForm').addEventListener('submit', handlePersonFormSubmit);
  document.getElementById('deletePersonBtn').addEventListener('click', handleDeletePerson);
  document.getElementById('pfRelationMode').addEventListener('change', syncRelationFields);
  document.getElementById('pfPhotoUrl').addEventListener('input', (e) => {
    state.formPhoto = e.target.value.trim();
    updatePhotoPreview();
  });
  document.getElementById('pfPhotoFile').addEventListener('change', async (e) => {
    const file = e.target.files && e.target.files[0];
    const err = document.getElementById('editError');
    if (!file) return;
    err.textContent = '';
    try {
      const dataUrl = await fileToAvatarDataUrl(file);
      state.formPhoto = dataUrl;
      document.getElementById('pfPhotoUrl').value = '';
      updatePhotoPreview();
    } catch (err2) {
      err.textContent = err2.message || 'Ошибка обработки фото';
      e.target.value = '';
    }
  });
  document.getElementById('pfPhotoClear').addEventListener('click', () => {
    state.formPhoto = '';
    document.getElementById('pfPhotoUrl').value = '';
    document.getElementById('pfPhotoFile').value = '';
    updatePhotoPreview();
  });
  document.getElementById('pfParent1').addEventListener('change', () => {
    const p1 = document.getElementById('pfParent1');
    const p2 = document.getElementById('pfParent2');
    if (p1.value && p2.value === p1.value) {
      // nudge parent2 to a different value if possible
      const alt = Array.from(p2.options).find(o => o.value && o.value !== p1.value);
      if (alt) p2.value = alt.value;
    }
  });

  window.addEventListener('keydown', (e) => {
    if (e.key !== 'Escape') return;
    const editModal = document.getElementById('editModal');
    const authModal = document.getElementById('authModal');
    const personModal = document.getElementById('personModal');
    if (!editModal.hidden) { e.preventDefault(); closeEditModal(); return; }
    if (!authModal.hidden) { e.preventDefault(); closeAuthModal(); return; }
    if (!personModal.hidden) { e.preventDefault(); closePersonModal(); return; }
  });

  // Mobile sidebar
  const menuBtn = document.getElementById('menuBtn');
  const overlay = document.getElementById('mobileOverlay');
  menuBtn.addEventListener('click', openSidebar);
  overlay.addEventListener('click', closeSidebar);
  const closeBtn = document.getElementById('sidebarClose');
  if (closeBtn) closeBtn.addEventListener('click', closeSidebar);
  window.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      const sidebar = document.querySelector('.sidebar');
      const anyModalOpen = !document.getElementById('personModal').hidden || !document.getElementById('authModal').hidden || !document.getElementById('editModal').hidden;
      if (sidebar && sidebar.classList.contains('open') && !anyModalOpen) {
        closeSidebar();
      }
    }
  });
  window.addEventListener('resize', () => {
    // re-fit on major layout changes? keep position, but ensure visible
    syncZoomLabel();
  });
}

function openSidebar() {
  const sidebar = document.querySelector('.sidebar');
  const overlay = document.getElementById('mobileOverlay');
  sidebar.classList.add('open');
  overlay.hidden = false;
  document.getElementById('menuBtn').setAttribute('aria-expanded', 'true');
}
function closeSidebar() {
  const sidebar = document.querySelector('.sidebar');
  const overlay = document.getElementById('mobileOverlay');
  sidebar.classList.remove('open');
  overlay.hidden = true;
  document.getElementById('menuBtn').setAttribute('aria-expanded', 'false');
}

function setView(view) {
  state.view = view;
  document.querySelectorAll('#viewToggle .view-btn').forEach(btn => {
    btn.classList.toggle('active', btn.getAttribute('data-view') === view);
  });
  const workspace = document.querySelector('.workspace');
  const listView = document.getElementById('listView');
  if (view === 'list') {
    workspace.style.display = 'none';
    listView.hidden = false;
    renderListView();
  } else {
    workspace.style.display = '';
    listView.hidden = true;
    // when coming back to tree, make sure sizes are right
    requestAnimationFrame(() => {
      if (state.selectedId) {
        // keep centered-ish; no-op
      }
    });
  }
}

// ---------- API / auth ----------
async function apiFetch(url, options = {}) {
  const res = await fetch(url, {
    headers: { 'Accept': 'application/json', ...(options.body ? { 'Content-Type': 'application/json' } : {}), ...(options.headers || {}) },
    ...options,
  });
  const text = await res.text();
  let data = null;
  try { data = text ? JSON.parse(text) : null; } catch { data = null; }
  if (!res.ok) {
    const msg = (data && data.error) ? data.error : (`Ошибка запроса (${res.status})`);
    const err = new Error(msg);
    err.status = res.status;
    err.data = data;
    throw err;
  }
  return data;
}

function setAuth(auth) {
  state.auth = { authenticated: !!(auth && auth.authenticated), login: auth && auth.user ? auth.user.login : null };
  syncAuthUI();
}

function syncAuthUI() {
  const authed = !!state.auth.authenticated;
  const loginBtn = document.getElementById('loginBtn');
  const logoutBtn = document.getElementById('logoutBtn');
  const addBtn = document.getElementById('addPersonBtn');
  const userEl = document.getElementById('authUser');
  if (loginBtn) loginBtn.hidden = authed;
  if (logoutBtn) logoutBtn.hidden = !authed;
  if (addBtn) addBtn.hidden = !authed;
  if (userEl) {
    userEl.hidden = !authed;
    userEl.textContent = authed ? `Вход: ${state.auth.login || 'admin'}` : '';
  }
  // refresh details modal buttons if open
  if (state.selectedId && !document.getElementById('personModal').hidden) {
    renderPersonModal(state.selectedId);
  }
}

async function refreshAuth() {
  try {
    const me = await apiFetch('/api/auth/me');
    setAuth(me);
  } catch {
    setAuth({ authenticated: false });
  }
}

function openAuthModal() {
  const modal = document.getElementById('authModal');
  const err = document.getElementById('loginError');
  const form = document.getElementById('loginForm');
  err.textContent = '';
  form.reset();
  modal.hidden = false;
  document.body.style.overflow = 'hidden';
  form.querySelector('[name="login"]').focus();
}

function closeAuthModal() {
  const modal = document.getElementById('authModal');
  if (modal.hidden) return;
  modal.hidden = true;
  if (document.getElementById('personModal').hidden && document.getElementById('editModal').hidden) {
    document.body.style.overflow = '';
  }
}

async function handleLoginSubmit(e) {
  e.preventDefault();
  const form = e.currentTarget;
  const err = document.getElementById('loginError');
  err.textContent = '';
  const fd = new FormData(form);
  const login = String(fd.get('login') || '').trim();
  const password = String(fd.get('password') || '');
  const submit = form.querySelector('button[type="submit"]');
  submit.disabled = true;
  try {
    const res = await apiFetch('/api/auth/login', {
      method: 'POST',
      body: JSON.stringify({ login, password }),
    });
    setAuth({ authenticated: true, user: res.user });
    closeAuthModal();
  } catch (e2) {
    err.textContent = e2.message || 'Не удалось войти';
  } finally {
    submit.disabled = false;
  }
}

async function handleLogout() {
  try { await apiFetch('/api/auth/logout', { method: 'POST' }); } catch {}
  setAuth({ authenticated: false });
}

// ---------- Editing ----------
function personOptionLabel(p) {
  const years = yearsLabel(p.id);
  return `${personDisplayName(p)}${years ? ` (${years})` : ''}`;
}

function fillPersonSelect(selectEl, { includeEmpty = false, emptyLabel = '— Не выбрано —', selectedId = '', excludeIds = [] } = {}) {
  if (!selectEl) return;
  const exclude = new Set(excludeIds.filter(Boolean));
  const people = (state.data?.people || []).slice()
    .filter(p => !exclude.has(p.id))
    .sort((a, b) => personDisplayName(a).localeCompare(personDisplayName(b), 'ru'));
  const options = [];
  if (includeEmpty) options.push(`<option value="">${esc(emptyLabel)}</option>`);
  for (const p of people) {
    options.push(`<option value="${esc(p.id)}">${esc(personOptionLabel(p))}</option>`);
  }
  selectEl.innerHTML = options.join('');
  if (selectedId && people.some(p => p.id === selectedId)) {
    selectEl.value = selectedId;
  } else if (includeEmpty) {
    selectEl.value = '';
  }
}

function syncRelationFields() {
  const mode = document.getElementById('pfRelationMode').value;
  const childRow = document.getElementById('childParentsRow');
  const singleRow = document.getElementById('singleRelatedRow');
  const hint = document.getElementById('relationHint');
  const singleLabel = document.getElementById('singleRelatedLabel');
  const singleHint = document.getElementById('singleRelatedHint');
  const relId = document.getElementById('pfRelatedId');
  const p1 = document.getElementById('pfParent1');
  const p2 = document.getElementById('pfParent2');

  childRow.hidden = mode !== 'childOf';
  singleRow.hidden = !(mode === 'spouseOf' || mode === 'parentOf');

  // required flags (only when visible/active)
  p1.required = mode === 'childOf';
  p2.required = mode === 'childOf';
  relId.required = (mode === 'spouseOf' || mode === 'parentOf');

  if (mode === '') {
    hint.textContent = 'Можно создать человека без связи и привязать позже.';
  } else if (mode === 'childOf') {
    hint.textContent = 'Для нового ребёнка нужно выбрать двух родителей. Они будут связаны как партнёры (если связи ещё нет), а ребёнок будет добавлен в их союз.';
  } else if (mode === 'spouseOf') {
    hint.textContent = 'Новый человек будет добавлен как супруг/партнёр выбранного человека.';
    singleLabel.textContent = 'Супруг/партнёр';
    singleHint.textContent = 'Выберите существующего человека.';
  } else if (mode === 'parentOf') {
    hint.textContent = 'Новый человек будет добавлен как родитель выбранного человека.';
    singleLabel.textContent = 'Ребёнок';
    singleHint.textContent = 'Выберите существующего ребёнка.';
  }
}

function openEditModal(personId = null) {
  if (!state.auth.authenticated) { openAuthModal(); return; }
  const modal = document.getElementById('editModal');
  const form = document.getElementById('personForm');
  const err = document.getElementById('editError');
  const title = document.getElementById('editModalTitle');
  const kicker = document.getElementById('editModalKicker');
  const deleteBtn = document.getElementById('deletePersonBtn');
  const relationBlock = document.getElementById('relationBlock');
  err.textContent = '';
  form.reset();

  const person = personId ? getPerson(personId) : null;
  document.getElementById('personIdInput').value = person ? person.id : '';
  title.textContent = person ? 'Редактировать человека' : 'Добавить человека';
  kicker.textContent = person ? 'Редактирование' : 'Новый человек';
  deleteBtn.hidden = !person;
  relationBlock.style.display = person ? 'none' : '';

  if (person) {
    const n = (person.names && person.names[0]) || {};
    document.getElementById('pfSurname').value = n.surname || '';
    document.getElementById('pfGiven').value = n.given || '';
    document.getElementById('pfPatronymic').value = n.patronymic || '';
    document.getElementById('pfSex').value = person.sex || 'unknown';
    document.getElementById('pfBirthYear').value = getBirthYear(person.id) ?? '';
    document.getElementById('pfDeathYear').value = getDeathYear(person.id) ?? '';
    document.getElementById('pfNotes').value = person.notes || '';
    state.formPhoto = getPersonPhoto(person);
    document.getElementById('pfPhotoUrl').value = (person.photoUrl || (typeof person.photo === 'string' ? person.photo : '')) || '';
    document.getElementById('pfPhotoUrl').value = String(document.getElementById('pfPhotoUrl').value).startsWith('data:') ? '' : document.getElementById('pfPhotoUrl').value;
    document.getElementById('pfPhotoFile').value = '';
    updatePhotoPreview();
  } else {
    document.getElementById('pfSex').value = 'unknown';
    state.formPhoto = '';
    document.getElementById('pfPhotoUrl').value = '';
    document.getElementById('pfPhotoFile').value = '';
    updatePhotoPreview();
    const preselect = state.selectedId || '';

    fillPersonSelect(document.getElementById('pfRelatedId'), { includeEmpty: true, emptyLabel: '— Выберите человека —', selectedId: preselect });
    fillPersonSelect(document.getElementById('pfParent1'), { includeEmpty: true, emptyLabel: '— Выберите родителя —', selectedId: preselect });
    fillPersonSelect(document.getElementById('pfParent2'), { includeEmpty: true, emptyLabel: '— Выберите родителя —', selectedId: '' });

    // Default to child creation flow when a person is selected (common case); otherwise no link.
    document.getElementById('pfRelationMode').value = preselect ? 'childOf' : '';
    syncRelationFields();

    // Keep parent2 different from parent1 when possible.
    const p1 = document.getElementById('pfParent1');
    const p2 = document.getElementById('pfParent2');
    if (p1.value && p2.value === p1.value) {
      const alt = Array.from(p2.options).find(o => o.value && o.value !== p1.value);
      if (alt) p2.value = alt.value;
    }
  }

  modal.hidden = false;
  document.body.style.overflow = 'hidden';
  document.getElementById('pfSurname').focus();
}

function closeEditModal() {
  const modal = document.getElementById('editModal');
  if (modal.hidden) return;
  modal.hidden = true;
  if (document.getElementById('personModal').hidden && document.getElementById('authModal').hidden) {
    document.body.style.overflow = '';
  }
}

async function reloadData(preserveSelection = true) {
  const selected = preserveSelection ? state.selectedId : null;
  const data = await loadData();
  indexData(data);
  if (typeof data.canEdit === 'boolean') {
    state.auth.authenticated = data.canEdit;
    // keep login if we already know it
    if (!data.canEdit) state.auth.login = null;
    syncAuthUI();
  }
  renderStats();
  buildComponents();
  renderTree();
  renderPeopleList();
  if (selected && state.peopleById.has(selected)) {
    state.selectedId = selected;
  } else if (state.selectedId && !state.peopleById.has(state.selectedId)) {
    state.selectedId = pickDefaultPerson();
  }
  renderDetails();
  if (state.view === 'list') renderListView();
  updateNodeHighlight();
  if (state.selectedId) {
    // keep modal in sync
    const modal = document.getElementById('personModal');
    if (!modal.hidden) renderPersonModal(state.selectedId);
  }
}

async function handlePersonFormSubmit(e) {
  e.preventDefault();
  if (!state.auth.authenticated) { openAuthModal(); return; }
  const form = e.currentTarget;
  const err = document.getElementById('editError');
  err.textContent = '';
  const fd = new FormData(form);
  const id = String(fd.get('id') || '').trim();
  const payload = {
    surname: String(fd.get('surname') || '').trim(),
    given: String(fd.get('given') || '').trim(),
    patronymic: String(fd.get('patronymic') || '').trim(),
    sex: String(fd.get('sex') || 'unknown'),
    birthYear: String(fd.get('birthYear') || '').trim(),
    deathYear: String(fd.get('deathYear') || '').trim(),
    notes: String(fd.get('notes') || '').trim(),
    photo: state.formPhoto || '',
  };
  if (!id) {
    payload.relationMode = String(fd.get('relationMode') || '').trim();
    payload.relatedId = String(fd.get('relatedId') || '').trim();
    payload.parent1Id = String(fd.get('parent1Id') || '').trim();
    payload.parent2Id = String(fd.get('parent2Id') || '').trim();

    // client-side guard for the requested rule
    if (payload.relationMode === 'childOf') {
      if (!payload.parent1Id || !payload.parent2Id) {
        err.textContent = 'Для создания ребёнка выберите двух родителей.';
        return;
      }
      if (payload.parent1Id === payload.parent2Id) {
        err.textContent = 'Родители должны быть разными людьми.';
        return;
      }
    } else if ((payload.relationMode === 'spouseOf' || payload.relationMode === 'parentOf') && !payload.relatedId) {
      err.textContent = 'Выберите человека для связи.';
      return;
    }
  }

  const saveBtn = document.getElementById('savePersonBtn');
  saveBtn.disabled = true;
  try {
    if (id) {
      await apiFetch(`/api/people/${encodeURIComponent(id)}`, { method: 'PUT', body: JSON.stringify(payload) });
      await reloadData(true);
      state.selectedId = id;
      renderPeopleList();
      renderDetails();
      updateNodeHighlight();
      openPersonModal(id);
    } else {
      const res = await apiFetch('/api/people', { method: 'POST', body: JSON.stringify(payload) });
      const newId = res && res.person ? res.person.id : null;
      await reloadData(true);
      if (newId && state.peopleById.has(newId)) {
        selectPerson(newId, { scrollTree: true, scrollList: true, openModal: true });
      }
    }
    closeEditModal();
  } catch (e2) {
    err.textContent = e2.message || 'Не удалось сохранить';
    if (e2.status === 401) { setAuth({ authenticated: false }); }
  } finally {
    saveBtn.disabled = false;
  }
}

async function handleDeletePerson() {
  if (!state.auth.authenticated) { openAuthModal(); return; }
  const id = document.getElementById('personIdInput').value.trim();
  if (!id) return;
  const person = getPerson(id);
  const name = person ? personDisplayName(person) : 'этого человека';
  if (!confirm(`Удалить ${name} из дерева? Связи и события этого человека тоже будут удалены.`)) return;
  const err = document.getElementById('editError');
  err.textContent = '';
  const btn = document.getElementById('deletePersonBtn');
  btn.disabled = true;
  try {
    await apiFetch(`/api/people/${encodeURIComponent(id)}`, { method: 'DELETE' });
    closeEditModal();
    closePersonModal();
    const wasSelected = state.selectedId === id;
    await reloadData(true);
    if (wasSelected) {
      state.selectedId = pickDefaultPerson();
      renderPeopleList();
      renderDetails();
      updateNodeHighlight();
      if (state.selectedId) centerOnPerson(state.selectedId);
    }
  } catch (e2) {
    err.textContent = e2.message || 'Не удалось удалить';
    if (e2.status === 401) setAuth({ authenticated: false });
  } finally {
    btn.disabled = false;
  }
}

// ---------- Boot ----------
async function loadData() {
  const res = await fetch('/api/tree', { headers: { 'Accept': 'application/json' } });
  if (!res.ok) {
    let msg = 'Ошибка загрузки данных';
    try { const j = await res.json(); if (j && j.error) msg = j.error; } catch {}
    throw new Error(msg);
  }
  return await res.json();
}

function renderStats() {
  const d = state.data;
  if (!d) return;
  const people = (d.people || []).length;
  const unions = (d.unions || []).length;
  const events = (d.events || []).length;
  const parts = [
    `${people} ${pluralPeople(people)}`,
    `${unions} ${pluralUnions(unions)}`,
  ];
  document.getElementById('statsLine').textContent = parts.join(' · ');
}

function pluralUnions(n) {
  const mod10 = n % 10;
  const mod100 = n % 100;
  if (mod10 === 1 && mod100 !== 11) return 'союз';
  if (mod10 >= 2 && mod10 <= 4 && (mod100 < 12 || mod100 > 14)) return 'союза';
  return 'союзов';
}


function showError(message) {
  document.getElementById('statsLine').textContent = 'Ошибка загрузки';
  const empty = document.getElementById('treeEmpty');
  empty.hidden = false;
  empty.innerHTML = `<p>Не удалось загрузить дерево. ${esc(message)}</p>`;
}

async function main() {
  document.addEventListener('error', (e) => {
    const target = e.target;
    if (!target || !target.classList) return;
    if (target.classList.contains('avatar-img')) {
      const span = target.closest('.person-avatar');
      if (span) {
        span.classList.remove('has-photo');
        span.textContent = target.getAttribute('data-initials') || '?';
      }
      return;
    }
    if (target.classList.contains('preview-img')) {
      const preview = document.getElementById('pfPhotoPreview');
      if (preview) preview.innerHTML = '<span>Недоступно</span>';
      return;
    }
    if (target.classList.contains('detail-photo-img')) {
      const wrap = target.closest('.detail-photo-wrap');
      if (wrap) wrap.hidden = true;
    }
  }, true);

  setupControls();
  setupPanZoom();
  syncZoomLabel();

  try {
    await refreshAuth();
    const data = await loadData();
    indexData(data);
    if (typeof data.canEdit === 'boolean') {
      state.auth.authenticated = data.canEdit;
      syncAuthUI();
    }
    renderStats();
    buildComponents();
    renderTree();
    renderPeopleList();
    renderDetails();

    // Default selection: first person with most connections / or first root
    const defaultId = pickDefaultPerson();
    if (defaultId) {
      selectPerson(defaultId, { scrollList: false, scrollTree: false });
    }

    // Start at a readable scale centered on the selected person;
    // "Вписать" remains available for a full overview.
    requestAnimationFrame(() => {
      state.pan.scale = 0.9;
      if (state.selectedId) centerOnPerson(state.selectedId);
      else fitToView();
    });

    // Re-fit on resize when in tree view
    let resizeTimer = null;
    window.addEventListener('resize', () => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(() => {
        // don't auto-fit if user has panned a lot; but on first/simple cases it's fine
        // only auto-fit when scale/pan are at initial-ish state
      }, 150);
    });

  } catch (err) {
    console.error(err);
    showError(err.message || String(err));
  }
}

function pickDefaultPerson() {
  const people = state.data?.people || [];
  if (people.length === 0) return null;
  // Prefer a root with children (interesting starting point)
  let best = null;
  let bestScore = -1;
  for (const p of people) {
    const unions = state.unionsByPerson.get(p.id) || [];
    const asPartner = unions.filter(u => (u.partners || []).includes(p.id));
    const childrenCount = asPartner.reduce((s, u) => s + (u.children || []).length, 0);
    const hasParents = state.parentUnionByChild.has(p.id);
    const score = childrenCount * 3 + asPartner.length * 2 + (hasParents ? 0 : 1);
    if (score > bestScore) { bestScore = score; best = p.id; }
  }
  return best || people[0].id;
}

main();
