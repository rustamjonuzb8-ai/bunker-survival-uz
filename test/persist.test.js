const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const H = require('./helpers.js');
const { server, world } = H;
const G = server._game;
const A = server._admin;
const GS = require('../gamestore.js');

const T0 = 1_700_000_000_000;
test.beforeEach(() => {
  H.reset();
  Object.keys(G.photoIds).forEach((k) => delete G.photoIds[k]);
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
});
test.afterEach(() => {
  test.mock.timers.reset();
});

const CHAT = -100777;
const group = () => H.groupChat(CHAT, 'Tiklash guruhi');
const advance = async (ms) => {
  test.mock.timers.tick(ms);
  await H.flush();
};
const groupTexts = () => [...world.sent.filter((m) => m.id === CHAT).map((m) => m.text), ...world.photos.filter((x) => x.id === CHAT).map((x) => x.caption)];
const dms = (uid) => world.sent.filter((m) => m.id === uid);

async function startGame(n = 4) {
  const users = [];
  for (let i = 1; i <= n; i++) users.push(H.user(3000 + i, 'T' + i));
  await H.say(users[0], '/bunker', group());
  const g = server.games[server.chatGame[CHAT]];
  for (const u of users) await H.say(u, '/start join_' + g.code, H.privateChat(u.id));
  await H.click(users[0], 'start_' + g.code, group());
  await H.flush();
  return { g, users };
}
const reveal = (g, u, key) => H.click(u, `rev_${g.code}_${key}`, H.privateChat(u.id));
const vote = (g, u, target) => H.click(u, `vote_${g.code}_${target.id}`, group());
async function allReveal(g, users, key) {
  for (const u of users) await reveal(g, u, key);
  await advance(500);
}

// serverning o'chishini taqlid qiladi: hozirgi holat saqlanadi, eski jarayonning taymerlari to'xtaydi, xotira tozalanadi
function crash() {
  const shards = GS.snapshotShards(server.games);
  const list = JSON.parse(JSON.stringify([].concat(...Object.values(shards))));
  const savedAt = Date.now();
  for (const g of Object.values(server.games)) {
    clearTimeout(g.timer);
    if (g.ticker) clearInterval(g.ticker);
    if (g.liveTimer) clearTimeout(g.liveTimer);
    g.finished = true; // eski jarayondagi qolgan chaqiruvlar hech narsa qilmasligi uchun
  }
  Object.keys(server.games).forEach((k) => delete server.games[k]);
  Object.keys(server.chatGame).forEach((k) => delete server.chatGame[k]);
  return { list, savedAt };
}
async function restart(snap) {
  const restored = G.restoreGameList(snap.list, snap.savedAt);
  assert.equal(restored.length, snap.list.length);
  for (const g of restored) await G.resumeGame(g, snap.savedAt);
  await H.flush();
  return restored;
}
const idle = async (g, limitSec = 3000) => {
  let sec = 0;
  while (!g.finished && sec < limitSec) {
    await advance(1000);
    sec++;
  }
};

// ---------- saqlash va tiklash: ma'lumot butunligi ----------
test('serialize/deserialize: Map, Set va havolalar to\'liq tiklanadi', async () => {
  const { g, users } = await startGame(4);
  await allReveal(g, users, 'job');
  await G.afterDiscuss(g);
  await allReveal(g, users, 'health');
  await G.afterDiscuss(g); // ovoz berish
  assert.equal(g.phase, 'vote');
  await vote(g, users[0], users[2]);
  await vote(g, users[1], users[2]);
  g.fx.dbl.add(users[0].id);
  g.fx.mark.push(users[3].id);
  g.firstTally = new Map([[users[2].id, 2]]);

  const s1 = GS.serializeGame(g);
  const text = JSON.stringify(s1); // JSON'dan o'tishi shart (Supabase jsonb)
  const g2 = GS.deserializeGame(JSON.parse(text));
  assert.ok(g2.votes instanceof Map && g2.votes.get(users[0].id) === users[2].id);
  assert.ok(g2.roundRevealed instanceof Set && g2.roundRevealed.size === 4);
  assert.ok(g2.ready instanceof Set);
  assert.ok(g2.fx.dbl instanceof Set && g2.fx.dbl.has(users[0].id));
  assert.deepEqual(g2.fx.mark, [users[3].id]);
  assert.ok(g2.firstTally instanceof Map);
  // voteCandidates va eliminated bir xil o'yinchi OBYEKTLARIGA ishora qiladi (nusxaga emas)
  for (const c of g2.voteCandidates) assert.ok(g2.players.includes(c));
  // qayta serialize qilinsa bir xil chiqadi
  assert.equal(JSON.stringify(GS.serializeGame(g2)), text);
  // taymerlar va jonli xabar navbati saqlanmaydi
  for (const k of ['timer', 'ticker', 'liveTimer', 'liveQ', 'closingPhase']) assert.equal(s1[k], undefined, k);
  assert.ok(text.length < 20000, 'nusxa juda katta: ' + text.length);
});

test('tugagan o\'yinlar saqlanmaydi, tugamaganlari saqlanadi', async () => {
  const { g } = await startGame(4);
  const other = server.createRoom(-100888, 5);
  let shards = GS.snapshotShards(server.games);
  assert.equal([].concat(...Object.values(shards)).length, 2);
  g.finished = true;
  shards = GS.snapshotShards(server.games);
  const all = [].concat(...Object.values(shards));
  assert.equal(all.length, 1);
  assert.equal(all[0].code, other.code);
});

// ---------- tiklangandan keyin o'yin davom etadi ----------
test('muhokama paytida qayta ishga tushsa: qolgan vaqt bilan davom etadi va keyingi bosqichga o\'tadi', async () => {
  const { g, users } = await startGame(4);
  await allReveal(g, users, 'job');
  assert.equal(g.phase, 'discuss');
  await advance(30000); // 90 s dan 30 s o'tdi
  const code = g.code;
  const oldLive = g.liveMsgId;
  const snap = crash();
  await advance(10 * 60 * 1000); // server 10 daqiqa o'chiq turdi
  await restart(snap);

  const r = server.games[code];
  assert.ok(r, "o'yin tiklanmadi");
  assert.equal(server.chatGame[CHAT], code);
  assert.equal(r.phase, 'discuss');
  assert.ok(groupTexts().some((t) => /qayta ishga tushdi/.test(t)), "guruhga xabar chiqmadi");
  // eski jonli xabar tugmalari yopildi, yangisi yuborildi
  assert.ok(world.retired.some((d) => d.chatId === CHAT && d.msgId === oldLive));
  assert.ok(r.liveMsgId && r.liveMsgId !== oldLive);
  // taymer: ~60 s qolgan edi. 55 s da hali muhokama, 70 s da 2-karta ochilishi boshlangan
  await advance(55000);
  assert.equal(r.phase, 'discuss');
  await advance(15000);
  assert.equal(r.phase, 'reveal');
  assert.equal(r.step, 2);
});

test('server uzoq o\'chiq tursa ham hech kim "karta ochmadi" deb chiqarilmaydi', async () => {
  const { g, users } = await startGame(4);
  assert.equal(g.phase, 'reveal');
  await advance(20000);
  const code = g.code;
  const before = users.map((u) => dms(u.id).length);
  const snap = crash();
  await advance(40 * 60 * 1000); // 40 daqiqa
  await restart(snap);
  const r = server.games[code];
  await advance(1000);
  assert.equal(r.phase, 'reveal');
  assert.equal(r.revealGrace, false);
  assert.equal(r.players.filter((p) => p.alive).length, 4);
  // hali ochmaganlarga karta qayta yuborildi
  users.forEach((u, i) => assert.ok(dms(u.id).length > before[i], 'karta qayta yuborilmadi: ' + u.id));
  // oddiy o'yin davom etadi: hamma ochsa muhokamaga o'tadi
  for (const u of users) await reveal(r, u, 'job');
  await advance(600);
  assert.equal(r.phase, 'discuss');
});

test('ovoz berish paytida qayta ishga tushsa: berilgan ovozlar saqlanadi va natija to\'g\'ri chiqadi', async () => {
  const { g, users } = await startGame(4);
  await allReveal(g, users, 'job');
  await G.afterDiscuss(g);
  await allReveal(g, users, 'health');
  await G.afterDiscuss(g);
  assert.equal(g.phase, 'vote');
  await vote(g, users[0], users[2]);
  await vote(g, users[1], users[2]);
  const code = g.code;
  const snap = crash();
  await restart(snap);
  const r = server.games[code];
  assert.equal(r.phase, 'vote');
  assert.equal(r.votes.size, 2);
  // qolgan ikkitasi ham ovoz beradi -> ovoz yopiladi
  await vote(r, users[2], users[3]);
  await vote(r, users[3], users[2]);
  await advance(700);
  assert.equal(r.eliminated.length, 1);
  assert.equal(r.eliminated[0].id, users[2].id);
});

test('ovozlar sanalayotganda uzilsa: ovozlar qayta sanaladi, o\'yinchi haydaladi', async () => {
  const { g, users } = await startGame(4);
  await allReveal(g, users, 'job');
  await G.afterDiscuss(g);
  await allReveal(g, users, 'health');
  await G.afterDiscuss(g);
  await vote(g, users[0], users[1]);
  await vote(g, users[2], users[1]);
  await vote(g, users[3], users[1]);
  // "sanash" bosqichida uzilgan holatni taqlid qilamiz
  g.phase = 'counting';
  const code = g.code;
  const snap = crash();
  await restart(snap);
  await advance(3000);
  const r = server.games[code];
  assert.equal(r.eliminated.length, 1);
  assert.equal(r.eliminated[0].id, users[1].id);
});

test('haydalgandan keyingi pauzada uzilsa: keyingi raund boshlanadi', async () => {
  const { g, users } = await startGame(5); // 5 o'yinchi: kamida 3 raund
  await allReveal(g, users, 'job');
  await G.afterDiscuss(g);
  await allReveal(g, users, 'health');
  await G.afterDiscuss(g);
  for (const u of users) await vote(g, u, users[(users.indexOf(u) + 1) % 5]); // aylana: hamma 1 ovoz -> teng
  await advance(700);
  // qayta ovoz yoki natija; oxirigacha tezlashtiramiz
  for (let i = 0; i < 400 && g.phase !== 'between'; i++) await advance(1000);
  assert.equal(g.phase, 'between');
  const round = g.round;
  const code = g.code;
  const snap = crash();
  await restart(snap);
  const r = server.games[code];
  await advance(11000);
  assert.ok(r.round === round + 1 || r.finished, 'keyingi raund boshlanmadi');
});

test('qayta ishga tushgan o\'yin oxirigacha o\'ynaladi va g\'oliblar chiqadi', async () => {
  A.ensureSettings().kickAfk = false;
  const { g } = await startGame(4);
  await advance(5000);
  const code = g.code;
  const snap = crash();
  await restart(snap);
  const r = server.games[code];
  await idle(r);
  assert.equal(r.finished, true);
  assert.ok(groupTexts().some((t) => /BUNKERGA KIRGANLAR/.test(t)));
  assert.equal(r.players.filter((p) => p.alive).length, 2);
});

test('lobby ham tiklanadi: qo\'shilish havolasi qayta ishga tushgandan keyin ham ishlaydi', async () => {
  const u1 = H.user(3101, 'A');
  const u2 = H.user(3102, 'B');
  await H.say(u1, '/bunker', group());
  const g = server.games[server.chatGame[CHAT]];
  await H.say(u1, '/start join_' + g.code, H.privateChat(u1.id));
  const code = g.code;
  const snap = crash();
  await restart(snap); // lobby uchun resumeGame hech narsa yubormaydi
  const r = server.games[code];
  assert.ok(r && r.phase === 'lobby');
  assert.equal(r.players.length, 1);
  assert.equal(world.sent.filter((m) => m.id === CHAT && /qayta ishga tushdi/.test(m.text)).length, 0);
  const ctx = await H.say(u2, '/start join_' + code, H.privateChat(u2.id));
  assert.match(ctx.replies[0].text, /qo'shildingiz/);
  assert.equal(r.players.length, 2);
});

test('juda eski nusxa (3 soatdan eski) tiklanmaydi', async () => {
  const { g } = await startGame(4);
  const snap = crash();
  await advance(4 * 3600 * 1000);
  const restored = G.restoreGameList(snap.list, snap.savedAt);
  assert.equal(restored.length, 0);
  assert.equal(Object.keys(server.games).length, 0);
});

test('bir xil kodli o\'yin ikki marta tiklanmaydi', async () => {
  const { g } = await startGame(4);
  const snap = crash();
  assert.equal(G.restoreGameList(snap.list, snap.savedAt).length, 1);
  assert.equal(G.restoreGameList(snap.list, snap.savedAt).length, 0);
});

// ---------- saqlovchi (fayl va Supabase) ----------
function fakeRemote(initial) {
  const rows = new Map(Object.entries(initial || {}));
  const r = {
    enabled: true,
    rows,
    putCalls: [],
    getCalls: 0,
    fail: false,
    async get(ids) {
      r.getCalls++;
      if (r.fail) throw new Error('tarmoq yo\'q');
      const m = new Map();
      for (const id of ids) if (rows.has(id)) m.set(id, JSON.parse(JSON.stringify(rows.get(id))));
      return m;
    },
    async put(list) {
      if (r.fail) throw new Error('tarmoq yo\'q');
      r.putCalls.push(list.map((x) => x.id));
      for (const x of list) rows.set(x.id, JSON.parse(JSON.stringify(x.data)));
    }
  };
  return r;
}
const tmpFile = () => path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'bunker-gs-')), 'games.json');

test('saqlovchi: tiklash tugamaguncha hech narsa yozilmaydi (eski holat bo\'sh bilan almashmaydi)', async () => {
  const games = {};
  const remote = fakeRemote();
  const file = tmpFile();
  fs.writeFileSync(file, JSON.stringify({ v: 1, savedAt: 1, games: [{ code: 'OLD1' }] }));
  const p = GS.createGamePersister({ games, remote, file, log: () => {} });
  await p.tick(false);
  await p.tick(true);
  assert.equal(remote.putCalls.length, 0);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).games[0].code, 'OLD1', 'fayl tayyor bo\'lmasdan bo\'sh holat bilan almashtirildi');
  await p.read();
  p.markReady();
  await p.tick(false);
  assert.equal(remote.putCalls.length, 0, "bo'sh holat yozilmasligi kerak (o'zgarish yo'q)");
});

test('saqlovchi: faqat o\'zgargan bo\'laklar yoziladi; o\'zgarish bo\'lmasa so\'rov yo\'q', async () => {
  const { g } = await startGame(4);
  const remote = fakeRemote();
  const file = tmpFile();
  const p = GS.createGamePersister({ games: server.games, remote, file, log: () => {} });
  await p.read();
  p.markReady();
  await p.tick(false);
  assert.equal(remote.putCalls.length, 1);
  assert.equal(remote.putCalls[0].length, 1, 'faqat bitta bo\'lak yozilishi kerak');
  await p.tick(false);
  assert.equal(remote.putCalls.length, 1, "o'zgarish yo'q: yozilmasligi kerak");
  g.round++;
  await p.tick(false);
  assert.equal(remote.putCalls.length, 2);
  // fayl ham yozilgan
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).games.length, 1);
});

test('saqlovchi: yozilgan holatdan o\'qib tiklash mumkin; tugagan o\'yin bazadan ham ketadi', async () => {
  const { g } = await startGame(4);
  const remote = fakeRemote();
  const p = GS.createGamePersister({ games: server.games, remote, file: tmpFile(), log: () => {} });
  await p.read();
  p.markReady();
  await p.tick(false);
  const p2 = GS.createGamePersister({ games: {}, remote, file: tmpFile(), log: () => {} });
  const r = await p2.read();
  assert.equal(r.source, 'supabase');
  assert.equal(r.games.length, 1);
  assert.equal(r.games[0].code, g.code);
  g.finished = true;
  await p.tick(false);
  const r2 = await GS.createGamePersister({ games: {}, remote, file: tmpFile(), log: () => {} }).read();
  assert.equal(r2.games.length, 0);
});

test('saqlovchi: Supabase o\'qilmasa, bazadagi o\'yinlar bo\'sh holat bilan USTIGA YOZILMAYDI', async () => {
  const { g } = await startGame(4);
  const remote = fakeRemote();
  const writer = GS.createGamePersister({ games: server.games, remote, file: tmpFile(), log: () => {} });
  await writer.read();
  writer.markReady();
  await writer.tick(false);
  const saved = JSON.stringify([...remote.rows.entries()]);

  // yangi jarayon: Supabase vaqtincha ishlamayapti
  remote.fail = true;
  const fresh = {};
  const file = tmpFile();
  const p = GS.createGamePersister({ games: fresh, remote, file, log: () => {} });
  const r = await p.read();
  assert.equal(r, null);
  p.markReady();
  remote.fail = false; // tarmoq qaytdi, lekin hali qayta o'qilmagan
  await p.tick(false);
  await p.tick(true);
  assert.equal(remote.putCalls.length, 1, "o'qilmagan holatda Supabase'ga yozilmasligi kerak");
  assert.equal(JSON.stringify([...remote.rows.entries()]), saved);
  // keyin qayta o'qiladi va o'yinlar qaytadi
  const again = await p.retryRemote();
  assert.ok(again && again.games.length === 1 && again.games[0].code === g.code);
});

test('saqlovchi: yozish xatosi bo\'lsa keyingi tick qayta uriniladi', async () => {
  const { g } = await startGame(4);
  const remote = fakeRemote();
  const logs = [];
  const p = GS.createGamePersister({ games: server.games, remote, file: tmpFile(), log: (...a) => logs.push(a.join(' ')) });
  await p.read();
  p.markReady();
  remote.fail = true;
  await p.tick(false);
  assert.equal(remote.rows.size, 0);
  assert.ok(logs.length >= 1);
  remote.fail = false;
  await p.tick(false);
  assert.equal(remote.rows.size, 1);
});

test('saqlovchi: Supabase yo\'q bo\'lsa fayl orqali ishlaydi', async () => {
  const { g } = await startGame(4);
  const file = tmpFile();
  const p = GS.createGamePersister({ games: server.games, remote: { enabled: false }, file, log: () => {} });
  const r0 = await p.read();
  assert.equal(r0.games.length, 0);
  p.markReady();
  await p.tick(false);
  const r = await GS.createGamePersister({ games: {}, remote: { enabled: false }, file, log: () => {} }).read();
  assert.equal(r.source, 'file');
  assert.equal(r.games.length, 1);
  assert.equal(r.games[0].code, g.code);
});
