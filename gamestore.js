// O'yin holatini saqlash va tiklash.
//
// Server qayta ishga tushsa (yangi kod yuklanganda, xato yoki Render uxlab uyg'onganda) xotiradagi barcha
// o'yinlar yo'qolar edi. Endi har o'zgarishdan keyin (2 soniya ichida) tugamagan o'yinlar saqlanadi:
// Supabase'da (games_0 ... games_15 qatorlari) va faylda. Server ko'tarilganda ular tiklanadi.
const fs = require('fs');

const GAME_SHARDS = 16;
const SNAPSHOT_VERSION = 1;

// o'yin obyektining xotiradagi (saqlanmaydigan) maydonlari: taymerlar va jonli xabar navbati
const RUNTIME_KEYS = new Set(['timer', 'ticker', 'liveTimer', 'liveQ', 'liveAt', 'liveSig', 'closingPhase']);
// maxsus ko'rinishda saqlanadigan maydonlar
const SPECIAL_KEYS = new Set(['players', 'eliminated', 'votes', 'roundRevealed', 'ready', 'voteCandidates', 'fx', 'firstTally']);

const isPlain = (v) => v !== null && typeof v === 'object' && (Object.getPrototypeOf(v) === Object.prototype || Object.getPrototypeOf(v) === null);
const ids = (list) => (list || []).map((p) => (p && typeof p === 'object' ? p.id : p));

function serializeGame(g) {
  const out = { _v: SNAPSHOT_VERSION };
  for (const k of Object.keys(g)) {
    if (RUNTIME_KEYS.has(k) || SPECIAL_KEYS.has(k)) continue;
    const v = g[k];
    if (v === undefined || typeof v === 'function') continue;
    if (v === null || ['string', 'number', 'boolean'].includes(typeof v)) out[k] = v;
    else if (Array.isArray(v) || isPlain(v)) {
      try {
        out[k] = JSON.parse(JSON.stringify(v));
      } catch (e) {
        /* aylana havola va shunga o'xshashlar saqlanmaydi */
      }
    }
  }
  out.players = (g.players || []).map((p) => JSON.parse(JSON.stringify(p)));
  out.eliminated = ids(g.eliminated);
  out.votes = g.votes instanceof Map ? [...g.votes.entries()] : [];
  out.roundRevealed = g.roundRevealed instanceof Set ? [...g.roundRevealed] : [];
  if (g.ready instanceof Set) out.ready = [...g.ready];
  if (Array.isArray(g.voteCandidates)) out.voteCandidates = ids(g.voteCandidates);
  if (g.fx) {
    out.fx = {
      dbl: [...(g.fx.dbl || [])],
      shield: [...(g.fx.shield || [])],
      veto: [...(g.fx.veto || [])],
      mark: [...(g.fx.mark || [])],
      log: JSON.parse(JSON.stringify(g.fx.log || []))
    };
  }
  if (g.firstTally instanceof Map) out.firstTally = [...g.firstTally.entries()];
  return out;
}

function deserializeGame(s) {
  const g = {};
  for (const k of Object.keys(s)) if (k !== '_v' && !SPECIAL_KEYS.has(k)) g[k] = s[k];
  g.players = (s.players || []).map((p) => Object.assign({}, p));
  const byId = new Map(g.players.map((p) => [p.id, p]));
  const refs = (list) => (list || []).map((id) => byId.get(id)).filter(Boolean);
  g.eliminated = refs(s.eliminated);
  g.votes = new Map(s.votes || []);
  g.roundRevealed = new Set(s.roundRevealed || []);
  if (s.ready) g.ready = new Set(s.ready);
  if (s.voteCandidates) g.voteCandidates = refs(s.voteCandidates);
  if (s.fx) {
    g.fx = { dbl: new Set(s.fx.dbl), shield: new Set(s.fx.shield), veto: new Set(s.fx.veto), mark: [...(s.fx.mark || [])], log: s.fx.log || [] };
  }
  if (s.firstTally) g.firstTally = new Map(s.firstTally);
  g.timer = null;
  return g;
}

const shardOfCode = (code) => {
  let h = 0;
  for (const ch of String(code)) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  return h % GAME_SHARDS;
};
const shardIds = () => Array.from({ length: GAME_SHARDS }, (_, i) => 'games_' + i);

// tugamagan o'yinlar -> { games_0: [..], ... }
function snapshotShards(games) {
  const shards = {};
  for (const id of shardIds()) shards[id] = [];
  for (const g of Object.values(games)) {
    if (!g || g.finished) continue;
    shards['games_' + shardOfCode(g.code)].push(serializeGame(g));
  }
  return shards;
}

function createGamePersister(opts) {
  const o = Object.assign({ games: {}, remote: { enabled: false }, file: './games.json', log: console.log, maxAgeMs: 3 * 3600 * 1000 }, opts || {});
  const remote = o.remote;
  const lastStr = new Map(); // rowId -> oxirgi muvaffaqiyatli yozilgan o'yinlar matni (remote)
  let lastFileStr = null;
  let ready = false; // tiklash tugamaguncha hech narsa yozilmaydi (aks holda eski holat bo'sh bilan almashadi)
  let remoteOk = !remote.enabled;
  let writing = null;
  let again = false;

  const readFile = () => {
    try {
      if (o.file && fs.existsSync(o.file)) return JSON.parse(fs.readFileSync(o.file, 'utf8'));
    } catch (e) {
      o.log("O'yinlar faylini o'qib bo'lmadi:", e.message);
    }
    return null;
  };

  // Saqlangan o'yinlarni o'qiydi. Qaytaradi: { games: [serialized...], savedAt, source } yoki null (o'qib bo'lmadi)
  async function read() {
    if (remote.enabled) {
      try {
        const rows = await remote.get(shardIds());
        remoteOk = true;
        let list = [];
        let savedAt = 0;
        for (const id of shardIds()) {
          const row = rows.get(id);
          if (!row) {
            lastStr.set(id, '[]'); // qator yo'q = bo'sh
            continue;
          }
          list = list.concat(row.games || []);
          savedAt = Math.max(savedAt, row.savedAt || 0);
          lastStr.set(id, JSON.stringify(row.games || []));
        }
        return { games: list, savedAt, source: 'supabase' };
      } catch (e) {
        remoteOk = false;
        o.log("Supabase'dan o'yinlar o'qilmadi:", e.message);
        const f = readFile();
        return f ? { games: f.games || [], savedAt: f.savedAt || 0, source: 'file', remoteFailed: true } : null;
      }
    }
    const f = readFile();
    return { games: (f && f.games) || [], savedAt: (f && f.savedAt) || 0, source: f ? 'file' : 'none' };
  }

  function markReady() {
    ready = true;
  }
  // ishga tushishda: tiklash tugamaguncha yozish taqiqlanadi
  function reset() {
    ready = false;
    remoteOk = !remote.enabled;
    lastStr.clear();
    lastFileStr = null;
  }

  async function write(force) {
    if (!ready) return;
    const shards = snapshotShards(o.games);
    const savedAt = Date.now();
    const strs = {};
    for (const id of shardIds()) strs[id] = JSON.stringify(shards[id]);
    const all = shardIds().map((id) => strs[id]).join('|');
    // fayl: hammasi bir joyda, faqat o'zgarganda
    if (o.file && (force || all !== lastFileStr)) {
      try {
        fs.writeFileSync(o.file, JSON.stringify({ v: SNAPSHOT_VERSION, savedAt, games: [].concat(...shardIds().map((id) => shards[id])) }));
        lastFileStr = all;
      } catch (e) {}
    }
    if (!remote.enabled || !remoteOk) return;
    const rows = [];
    for (const id of shardIds()) {
      if (force || lastStr.get(id) !== strs[id]) rows.push({ id, data: { savedAt, games: shards[id] } });
    }
    if (!rows.length) return;
    await remote.put(rows);
    for (const r of rows) lastStr.set(r.id, strs[r.id]);
  }

  // bir vaqtda bitta yozish; ketayotgan paytda yangi o'zgarish bo'lsa, tugagach yana yoziladi
  async function tick(force) {
    if (writing) {
      again = true;
      return writing;
    }
    writing = (async () => {
      try {
        await write(force);
      } catch (e) {
        o.log("O'yinlarni saqlashda xato:", e.message);
      }
      writing = null;
      if (again) {
        again = false;
        return tick(false);
      }
    })();
    return writing;
  }

  // Supabase boshida o'qilmagan bo'lsa, keyingi urinish. true = endi o'qildi.
  async function retryRemote() {
    if (!remote.enabled || remoteOk) return null;
    return read().then((r) => (remoteOk ? r : null));
  }

  return { read, tick, markReady, reset, retryRemote, isRemoteOk: () => remoteOk, maxAgeMs: o.maxAgeMs };
}

module.exports = { serializeGame, deserializeGame, snapshotShards, createGamePersister, shardOfCode, GAME_SHARDS };
