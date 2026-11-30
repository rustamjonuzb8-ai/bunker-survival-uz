const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { createRemote, createStatsStore, putChunked, splitDB, joinDB, shardOf, USER_SHARDS } = require('../store.js');

const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bunker-st-')), 'data.json');
const mkUsers = (n, base = 5_000_000_000) => {
  const users = {};
  for (let i = 0; i < n; i++) users[base + i] = { id: base + i, name: 'U' + i, first: 1e12 + i, last: 1e12 + i, games: i % 4, started: true, blocked: false };
  return users;
};
const mkDB = (n) => ({ users: mkUsers(n), chats: { '-1001': { id: -1001, title: 'G', games: 2, active: true } }, gamesStarted: 7, gamesFinished: 5, gamesLog: [{ t: 1 }], settings: { values: { vote: 50 }, kickAfk: true } });

function fakeRemote(initial) {
  const rows = new Map(Object.entries(initial || {}).map(([k, v]) => [k, JSON.parse(JSON.stringify(v))]));
  const r = {
    enabled: true,
    rows,
    puts: [],
    failGet: false,
    failPut: null, // funksiya: (ids) => true bo'lsa xato
    async get(ids) {
      if (r.failGet) throw new Error('tarmoq yo\'q');
      const m = new Map();
      for (const id of ids) if (rows.has(id)) m.set(id, JSON.parse(JSON.stringify(rows.get(id))));
      return m;
    },
    async put(list) {
      const ids = list.map((x) => x.id);
      if (r.failPut && r.failPut(ids)) throw new Error('yozib bo\'lmadi');
      r.puts.push(ids);
      for (const x of list) rows.set(x.id, JSON.parse(JSON.stringify(x.data)));
    }
  };
  return r;
}
const quiet = () => {};

// ---------- bo'laklash ----------
test('splitDB/joinDB: hamma foydalanuvchi qaytadi, bo\'laklar 64 ta', () => {
  const DB = mkDB(2000);
  const rows = splitDB(DB);
  assert.equal(Object.keys(rows).length, USER_SHARDS + 1);
  assert.equal(rows.main.users, undefined);
  assert.equal(rows.main.fmt, 2);
  const m = new Map(Object.entries(rows));
  const back = joinDB(m);
  assert.equal(back.legacy, false);
  assert.deepEqual(back.db.users, DB.users);
  assert.equal(back.db.gamesStarted, 7);
  assert.deepEqual(back.db.chats, DB.chats);
  // bo'laklar taxminan teng
  const sizes = Object.entries(rows).filter(([k]) => k.startsWith('users_')).map(([, v]) => Object.keys(v).length);
  assert.ok(Math.max(...sizes) < 2000 / USER_SHARDS * 3, 'bo\'laklar juda notekis');
});

test('shardOf: har doim 0..63 oralig\'ida (katta va manfiy id ham)', () => {
  for (const id of [1, 7_000_000_000, 123456789012, -5, 0, '42']) {
    const s = shardOf(id);
    assert.ok(Number.isInteger(s) && s >= 0 && s < USER_SHARDS, String(id));
  }
});

test('joinDB: eski (bitta qator) format tanib olinadi', () => {
  const m = new Map([['main', { users: { 1: { id: 1 } }, gamesStarted: 3 }]]);
  const r = joinDB(m);
  assert.equal(r.legacy, true);
  assert.deepEqual(r.db.users, { 1: { id: 1 } });
  assert.equal(joinDB(new Map()), null);
});

// ---------- saqlash ----------
test('faqat o\'zgargan qatorlar yoziladi', async () => {
  const remote = fakeRemote();
  const store = createStatsStore({ remote, file: null, log: quiet });
  await store.load();
  const DB = mkDB(500);
  assert.equal(await store.save(DB), true);
  assert.equal(remote.puts.length, 1);
  const first = remote.puts[0];
  assert.ok(first.includes('main') && first.length <= USER_SHARDS + 1);
  // o'zgarish yo'q: so'rov ketmaydi
  await store.save(DB);
  assert.equal(remote.puts.length, 1);
  // bitta foydalanuvchi o'zgardi: faqat uning bo'lagi ketadi
  const id = Object.keys(DB.users)[0];
  DB.users[id].games += 1;
  await store.save(DB);
  assert.equal(remote.puts.length, 2);
  assert.deepEqual(remote.puts[1], ['users_' + shardOf(id)]);
  // hisoblagich o'zgardi: faqat main
  DB.gamesStarted++;
  await store.save(DB);
  assert.deepEqual(remote.puts[2], ['main']);
});

test('yuklash: yozilganini qayta o\'qiganda xuddi shu ma\'lumot chiqadi va keraksiz qayta yozilmaydi', async () => {
  const remote = fakeRemote();
  const a = createStatsStore({ remote, file: null, log: quiet });
  await a.load();
  const DB = mkDB(300);
  await a.save(DB);
  const b = createStatsStore({ remote, file: null, log: quiet });
  const r = await b.load();
  assert.equal(r.source, 'supabase');
  assert.deepEqual(r.db.users, DB.users);
  const before = remote.puts.length;
  await b.save(Object.assign({}, r.db));
  assert.equal(remote.puts.length, before, 'o\'zgarmagan ma\'lumot qayta yozildi');
});

test('eski formatdan o\'tish: zaxira nusxa yoziladi, "main" eng oxirida, hech narsa yo\'qolmaydi', async () => {
  const old = { users: mkUsers(400), chats: {}, gamesStarted: 9 };
  const remote = fakeRemote({ main: old });
  const store = createStatsStore({ remote, file: null, log: quiet });
  const r = await store.load();
  assert.equal(r.legacy, true);
  assert.equal(await store.save(r.db), true);
  const order = [].concat(...remote.puts);
  assert.equal(order[0], 'main_v1_backup');
  assert.equal(order[order.length - 1], 'main');
  assert.deepEqual(remote.rows.get('main_v1_backup'), old);
  assert.equal(remote.rows.get('main').fmt, 2);
  assert.equal(remote.rows.get('main').users, undefined);
  // yangi ishga tushishda hamma foydalanuvchi o'z joyida
  const again = await createStatsStore({ remote, file: null, log: quiet }).load();
  assert.deepEqual(again.db.users, old.users);
  assert.equal(again.db.gamesStarted, 9);
});

test('o\'tish yarim yo\'lda uzilsa: "main" hali eski formatda qoladi (ma\'lumot butun)', async () => {
  // katta ma'lumot: bir necha so'rovga bo'linadi, shuning uchun oxirgisida uzilish mumkin
  const users = {};
  for (let i = 0; i < 200; i++) users[5_000_000_000 + i] = { id: 5_000_000_000 + i, name: 'x'.repeat(20000), last: i };
  const old = { users, gamesStarted: 4 };
  const remote = fakeRemote({ main: old });
  remote.failPut = (ids) => ids.includes('main');
  const store = createStatsStore({ remote, file: null, log: quiet });
  const r = await store.load();
  assert.equal(await store.save(r.db), false);
  assert.ok(remote.puts.length >= 2, 'so\'rov bo\'linmadi');
  assert.equal(remote.rows.get('main').fmt, undefined, '"main" yangilanib ketgan');
  assert.equal(Object.keys(remote.rows.get('main').users).length, 200);
  // keyingi urinish (xato tugagach) yakunlaydi
  remote.failPut = null;
  assert.equal(await store.save(r.db), true);
  assert.equal(remote.rows.get('main').fmt, 2);
  const again = await createStatsStore({ remote, file: null, log: quiet }).load();
  assert.equal(Object.keys(again.db.users).length, 200);
});

test('Supabase o\'qilmasa: ma\'lumot bo\'sh holat bilan USTIGA YOZILMAYDI; keyin birlashtiriladi', async () => {
  const saved = mkDB(300);
  const remote = fakeRemote();
  const seed = createStatsStore({ remote, file: null, log: quiet });
  await seed.load();
  await seed.save(saved);
  const snapshot = JSON.stringify([...remote.rows.entries()]);
  const putsBefore = remote.puts.length;

  // yangi jarayon, Supabase vaqtincha yo'q
  remote.failGet = true;
  const store = createStatsStore({ remote, file: null, log: quiet });
  const r = await store.load();
  assert.equal(r.remoteOk, false);
  assert.equal(r.db, null);
  const DB = { users: {}, chats: {}, gamesStarted: 0 };
  DB.users[9_000_000_001] = { id: 9_000_000_001, name: 'Yangi', last: Date.now(), started: true };
  assert.equal(await store.save(DB), false);
  assert.equal(remote.puts.length, putsBefore, 'bo\'sh holat Supabase\'ga yozildi!');
  assert.equal(JSON.stringify([...remote.rows.entries()]), snapshot);

  // tarmoq qaytdi: birlashtirish
  remote.failGet = false;
  assert.equal(await store.reconcile(DB), true);
  assert.equal(Object.keys(DB.users).length, 301); // 300 eski + 1 yangi
  assert.equal(DB.gamesStarted, 7);
  assert.equal(await store.save(DB), true);
  const check = await createStatsStore({ remote, file: null, log: quiet }).load();
  assert.equal(Object.keys(check.db.users).length, 301);
  assert.ok(check.db.users[9_000_000_001]);
});

test('yozish xatosi bo\'lsa false qaytaradi va keyingi urinishda hammasi yoziladi', async () => {
  const remote = fakeRemote();
  const store = createStatsStore({ remote, file: null, log: quiet });
  await store.load();
  const DB = mkDB(50);
  remote.failPut = () => true;
  assert.equal(await store.save(DB), false);
  assert.equal(remote.rows.size, 0);
  remote.failPut = null;
  assert.equal(await store.save(DB), true);
  assert.deepEqual((await createStatsStore({ remote, file: null, log: quiet }).load()).db.users, DB.users);
});

test('bir vaqtda ikkita saqlash: ketma-ket bajariladi va oxirgi holat yoziladi', async () => {
  const remote = fakeRemote();
  let active = 0;
  let maxActive = 0;
  const origPut = remote.put;
  remote.put = async (list) => {
    active++;
    maxActive = Math.max(maxActive, active);
    await new Promise((r) => setTimeout(r, 20));
    await origPut(list);
    active--;
  };
  const store = createStatsStore({ remote, file: null, log: quiet });
  await store.load();
  const DB = mkDB(20);
  const p1 = store.save(DB);
  DB.gamesStarted = 99;
  const p2 = store.save(DB);
  await Promise.all([p1, p2]);
  assert.equal(maxActive, 1, 'ikkita yozish bir vaqtda ketdi');
  assert.equal(remote.rows.get('main').gamesStarted, 99);
});

test('Supabase yo\'q bo\'lsa: oddiy fayl (eski xulq) ishlaydi', async () => {
  const file = tmpFile();
  const store = createStatsStore({ remote: { enabled: false }, file, log: quiet });
  assert.equal((await store.load()).db, null);
  const DB = mkDB(10);
  assert.equal(await store.save(DB), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')).users, DB.users);
  const r = await createStatsStore({ remote: { enabled: false }, file, log: quiet }).load();
  assert.equal(r.source, 'file');
  assert.deepEqual(r.db.users, DB.users);
});

test('putChunked: katta ma\'lumot bir necha kichik so\'rovga bo\'linadi', async () => {
  const calls = [];
  const remote = { put: async (rows) => calls.push(rows.length) };
  const big = 'x'.repeat(300 * 1024);
  await putChunked(remote, [1, 2, 3, 4, 5].map((i) => ({ id: 'r' + i, data: { big } })));
  assert.ok(calls.length >= 2, 'bo\'linmadi: ' + calls);
  assert.equal(calls.reduce((a, b) => a + b, 0), 5);
});

// ---------- Supabase REST so'rovlari ----------
test('createRemote: manzil, sarlavhalar va xatolar', async () => {
  const reqs = [];
  const fetchImpl = async (url, init) => {
    reqs.push({ url, init });
    if (url.includes('fail')) return { ok: false, status: 500, text: async () => 'boom', json: async () => [] };
    return { ok: true, status: 200, json: async () => [{ id: 'main', data: { a: 1 } }], text: async () => '' };
  };
  const r = createRemote({ url: 'https://x.supabase.co/', key: 'eyJabc', fetchImpl });
  assert.equal(r.enabled, true);
  const m = await r.get(['main', 'users_0']);
  assert.deepEqual(m.get('main'), { a: 1 });
  assert.equal(reqs[0].url, 'https://x.supabase.co/rest/v1/store?id=in.(main,users_0)&select=id,data');
  assert.equal(reqs[0].init.headers.Authorization, 'Bearer eyJabc');
  assert.equal(reqs[0].init.headers.apikey, 'eyJabc');
  await r.put([{ id: 'a', data: { b: 2 } }]);
  assert.equal(reqs[1].url, 'https://x.supabase.co/rest/v1/store?on_conflict=id');
  assert.equal(reqs[1].init.method, 'POST');
  assert.match(reqs[1].init.headers.Prefer, /merge-duplicates/);
  assert.deepEqual(JSON.parse(reqs[1].init.body), [{ id: 'a', data: { b: 2 } }]);

  const bad = createRemote({ url: 'https://fail.supabase.co', key: 'sb_publishable_x', fetchImpl });
  await assert.rejects(() => bad.get(['main']), /500/);
  await assert.rejects(() => bad.put([{ id: 'a', data: {} }]), /500 boom/);
  // yangi turdagi kalit (eyJ bilan boshlanmaydi): Authorization yuborilmaydi
  assert.equal(reqs[reqs.length - 1].init.headers.Authorization, undefined);

  assert.equal(createRemote({ url: '', key: '' }).enabled, false);
});
