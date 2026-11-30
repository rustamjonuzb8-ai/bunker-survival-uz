// Doimiy saqlash: Supabase "store" jadvali (id + data) va oddiy fayl.
//
// Oldin butun statistika BITTA katta JSON qatori edi va har 3 soniyada qaytadan yozilar edi.
// Foydalanuvchi ko'paysa bu sekinlashadi va xotirani/trafikni yeydi. Endi:
//   - foydalanuvchilar 64 ta bo'lakka (users_0 ... users_63) bo'linadi;
//   - sozlamalar, hisoblagichlar va guruhlar "main" qatorida;
//   - faqat O'ZGARGAN qatorlar yoziladi;
//   - Supabase'dan o'qib bo'lmay qolsa, eski ma'lumotni bo'sh holat bilan USTIGA YOZIB YUBORMAYDI.
// Jadval tuzilmasi o'zgarmadi: id (matn) va data (jsonb).
const fs = require('fs');

const USER_SHARDS = 64;
const MAX_BODY_BYTES = 700 * 1024;

// ---------- Supabase REST ----------
function createRemote(opts) {
  const o = Object.assign({ url: '', key: '', fetchImpl: typeof fetch === 'function' ? fetch : null, timeoutMs: 10000 }, opts || {});
  const url = String(o.url || '').replace(/\/+$/, '');
  const enabled = !!(url && o.key && o.fetchImpl);
  const headers = () => {
    const h = { apikey: o.key };
    if (String(o.key).startsWith('eyJ')) h.Authorization = `Bearer ${o.key}`;
    return h;
  };
  const signal = () => (typeof AbortSignal !== 'undefined' && AbortSignal.timeout ? AbortSignal.timeout(o.timeoutMs) : undefined);

  // berilgan id'lar bo'yicha qatorlarni o'qiydi: Map(id -> data). Topilmagan id Map'da bo'lmaydi.
  // Xato bo'lsa (tarmoq, 401, 5xx) EXCEPTION tashlaydi: "yo'q" va "o'qib bo'lmadi" ni farqlash uchun.
  async function get(ids) {
    const q = `${url}/rest/v1/store?id=in.(${ids.join(',')})&select=id,data`;
    const r = await o.fetchImpl(q, { headers: headers(), signal: signal() });
    if (!r.ok) throw new Error('Supabase o\'qish xatosi: ' + r.status);
    const rows = await r.json();
    const m = new Map();
    for (const row of rows || []) if (row && row.id != null) m.set(row.id, row.data);
    return m;
  }
  // qatorlarni yozadi (bor bo'lsa yangilaydi). rows: [{ id, data }]
  async function put(rows) {
    if (!rows.length) return;
    const r = await o.fetchImpl(`${url}/rest/v1/store?on_conflict=id`, {
      method: 'POST',
      headers: Object.assign({}, headers(), { 'Content-Type': 'application/json', Prefer: 'resolution=merge-duplicates' }),
      body: JSON.stringify(rows),
      signal: signal()
    });
    if (!r.ok) {
      let t = '';
      try {
        t = await r.text();
      } catch (e) {}
      throw new Error(`Supabase yozish xatosi: ${r.status} ${t}`.trim());
    }
  }
  return { enabled, get, put };
}

// bir nechta qatorni hajmi bo'yicha bo'lib yozadi (juda katta so'rov rad etilmasligi uchun)
async function putChunked(remote, rows) {
  let chunk = [];
  let size = 0;
  for (const row of rows) {
    const s = JSON.stringify(row).length;
    if (chunk.length && size + s > MAX_BODY_BYTES) {
      await remote.put(chunk);
      chunk = [];
      size = 0;
    }
    chunk.push(row);
    size += s;
  }
  if (chunk.length) await remote.put(chunk);
}

// ---------- statistika: bo'laklarga bo'lish ----------
const shardOf = (id) => Math.abs(Number(id) || 0) % USER_SHARDS;
const userRowIds = () => Array.from({ length: USER_SHARDS }, (_, i) => 'users_' + i);

// DB -> { rowId: obyekt }. "main" da foydalanuvchilardan boshqa hamma narsa.
function splitDB(DB) {
  const rows = {};
  const rest = Object.assign({}, DB);
  delete rest.users;
  rest.fmt = 2;
  rows.main = rest;
  for (let i = 0; i < USER_SHARDS; i++) rows['users_' + i] = {};
  for (const [id, u] of Object.entries(DB.users || {})) rows['users_' + shardOf(id)][id] = u;
  return rows;
}
// qatorlar -> DB (eski "bitta qator" ko'rinishini ham tushunadi)
function joinDB(rows) {
  const main = rows.get('main');
  if (!main || typeof main !== 'object') return null;
  if (main.fmt === 2) {
    const db = Object.assign({}, main);
    delete db.fmt;
    db.users = {};
    for (let i = 0; i < USER_SHARDS; i++) Object.assign(db.users, rows.get('users_' + i) || {});
    return { db, legacy: false };
  }
  return { db: Object.assign({}, main), legacy: true };
}

function createStatsStore(opts) {
  const o = Object.assign({ remote: createRemote({}), file: './data.json', fileEveryMs: 60000, log: console.log }, opts || {});
  const remote = o.remote;
  let remoteLoaded = !remote.enabled; // Supabase o'qilgandan keyingina unga yozamiz
  let legacyMain = null; // eski formatdan o'qilgan bo'lsa: nusxasi (zaxira uchun)
  const lastRows = new Map(); // rowId -> oxirgi MUVAFFAQIYATLI yozilgan JSON matni
  let lastFileAt = 0;
  let saving = null;
  let again = false;

  function readFile() {
    try {
      if (o.file && fs.existsSync(o.file)) return JSON.parse(fs.readFileSync(o.file, 'utf8'));
    } catch (e) {
      o.log("Fayl o'qish xatosi:", e.message);
    }
    return null;
  }
  function writeFile(DB) {
    try {
      if (o.file) fs.writeFileSync(o.file, JSON.stringify(DB));
    } catch (e) {}
  }
  function rememberRows(DB) {
    lastRows.clear();
    const rows = splitDB(DB);
    for (const id of Object.keys(rows)) lastRows.set(id, JSON.stringify(rows[id]));
  }

  // Boshlang'ich yuklash. Qaytaradi: { db|null, source: 'supabase'|'file'|'none', remoteOk }
  async function load() {
    if (remote.enabled) {
      try {
        const rows = await remote.get(['main', ...userRowIds()]);
        remoteLoaded = true;
        const j = joinDB(rows);
        if (j) {
          if (j.legacy) {
            legacyMain = j.db;
            lastRows.clear(); // hammasi yangi formatda qayta yoziladi
          } else rememberRows(j.db);
          return { db: j.db, source: 'supabase', remoteOk: true, legacy: j.legacy };
        }
        return { db: null, source: 'none', remoteOk: true }; // birinchi ishga tushish: hali hech narsa yo'q
      } catch (e) {
        remoteLoaded = false;
        o.log("Supabase o'qish xatosi:", e.message);
        return { db: readFile(), source: 'file', remoteOk: false };
      }
    }
    return { db: readFile(), source: 'file', remoteOk: true };
  }

  // Supabase boshida o'qilmagan bo'lsa, keyinroq qayta urinadi. Muvaffaqiyatli bo'lsa Supabase'dagi ma'lumotni
  // joriy xotiradagi bilan birlashtiradi (Supabase'dagi bor yozuvlar saqlanadi, yangi kelganlar qo'shiladi).
  async function reconcile(DB) {
    if (remoteLoaded || !remote.enabled) return false;
    const r = await load();
    if (!r.remoteOk) return false;
    if (r.db) {
      const rem = r.db;
      for (const [id, u] of Object.entries(DB.users || {})) {
        const old = (rem.users || {})[id];
        if (!old || (u.last || 0) >= (old.last || 0)) (rem.users = rem.users || {})[id] = Object.assign({}, old || {}, u);
      }
      for (const [id, c] of Object.entries(DB.chats || {})) {
        const old = (rem.chats || {})[id];
        if (!old || (c.last || 0) >= (old.last || 0)) (rem.chats = rem.chats || {})[id] = Object.assign({}, old || {}, c);
      }
      for (const k of Object.keys(DB)) if (!(k in rem)) rem[k] = DB[k];
      for (const k of Object.keys(DB)) delete DB[k];
      Object.assign(DB, rem);
    }
    // lastRows load() da Supabase'dagi holatga qarab o'rnatilgan: birlashtirilgan holat keyingi saqlashda yoziladi
    return true;
  }

  async function doSave(DB) {
    const t = Date.now();
    if (!remote.enabled || t - lastFileAt >= o.fileEveryMs) {
      lastFileAt = t;
      writeFile(DB);
    }
    if (!remote.enabled) return true;
    if (!remoteLoaded) return false; // eski ma'lumotni bo'sh holat bilan almashtirib yubormaslik uchun
    const rows = splitDB(DB);
    const changed = [];
    const strs = new Map();
    for (const id of Object.keys(rows)) {
      const s = JSON.stringify(rows[id]);
      strs.set(id, s);
      if (lastRows.get(id) !== s) changed.push({ id, data: rows[id] });
    }
    if (!changed.length) return true;
    // "main" eng oxirida yoziladi: eski formatdan o'tishda yarim yo'lda to'xtasa ham, eski ma'lumot butun qoladi
    changed.sort((a, b) => (a.id === 'main') - (b.id === 'main'));
    if (legacyMain) await remote.put([{ id: 'main_v1_backup', data: legacyMain }]);
    await putChunked(remote, changed);
    for (const row of changed) lastRows.set(row.id, strs.get(row.id));
    legacyMain = null;
    return true;
  }

  // Bir vaqtda faqat bitta yozish ketadi; yozish paytida yangi o'zgarish bo'lsa, tugagach yana yoziladi.
  async function save(DB) {
    if (saving) {
      again = true;
      return saving;
    }
    saving = (async () => {
      let ok = false;
      try {
        ok = await doSave(DB);
      } catch (e) {
        o.log('Saqlash xatosi:', e.message);
        ok = false;
      }
      saving = null;
      if (again) {
        again = false;
        return save(DB);
      }
      return ok;
    })();
    return saving;
  }

  return { load, save, reconcile, isRemoteLoaded: () => remoteLoaded, _lastRows: lastRows };
}

module.exports = { createRemote, createStatsStore, putChunked, splitDB, joinDB, shardOf, USER_SHARDS };
