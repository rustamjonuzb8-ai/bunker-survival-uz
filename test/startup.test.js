const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const H = require('./helpers.js');
const { server, world } = H;
const G = server._game;
const GS = require('../gamestore.js');

const T0 = 1_700_000_000_000;
const GAMES_FILE = process.env.GAMES_FILE;
test.beforeEach(() => {
  H.reset();
  delete process.env.RESTORE_DELAY_SEC;
  try {
    fs.unlinkSync(GAMES_FILE);
  } catch (e) {}
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
});
test.afterEach(() => {
  test.mock.timers.reset();
  delete process.env.RESTORE_DELAY_SEC;
});

const CHAT = -100999;
const group = () => H.groupChat(CHAT, 'Start guruhi');
const advance = async (ms) => {
  test.mock.timers.tick(ms);
  await H.flush();
};

async function startGame(n = 4) {
  const users = [];
  for (let i = 1; i <= n; i++) users.push(H.user(4000 + i, 'S' + i));
  await H.say(users[0], '/bunker', group());
  const g = server.games[server.chatGame[CHAT]];
  for (const u of users) await H.say(u, '/start join_' + g.code, H.privateChat(u.id));
  await H.click(users[0], 'start_' + g.code, group());
  await H.flush();
  return { g, users };
}
const wipe = () => {
  for (const g of Object.values(server.games)) {
    clearTimeout(g.timer);
    if (g.ticker) clearInterval(g.ticker);
    if (g.liveTimer) clearTimeout(g.liveTimer);
    g.finished = true;
  }
  Object.keys(server.games).forEach((k) => delete server.games[k]);
  Object.keys(server.chatGame).forEach((k) => delete server.chatGame[k]);
};
// holatni faylga saqlash (xuddi ishlayotgan serverdek) va jarayonni "o'chirish"
async function saveAndWipe() {
  // alohida saqlovchi: serverning o'z saqlovchisi tiklashgacha "tayyor emas" holatda qolishi kerak
  const p = GS.createGamePersister({ games: server.games, remote: { enabled: false }, file: GAMES_FILE, log: () => {} });
  p.markReady();
  await p.tick(true);
  wipe();
}

test('ishga tushganda saqlangan o\'yin faylidan tiklanadi va davom etadi', async () => {
  const { g, users } = await startGame(4);
  const code = g.code;
  await saveAndWipe();
  assert.equal(Object.keys(server.games).length, 0);

  const app = server._start({ handlers: false, exit: () => {} });
  await app.ready;
  await app.restoredPromise();
  await H.flush();

  const r = server.games[code];
  assert.ok(r, "o'yin tiklanmadi");
  assert.equal(server.chatGame[CHAT], code);
  assert.equal(r.phase, 'reveal');
  assert.ok(world.sent.some((m) => m.id === CHAT && /qayta ishga tushdi/.test(m.text)));
  // o'yin haqiqatan davom etadi: hamma karta ochsa muhokamaga o'tadi
  for (const u of users) await H.click(u, `rev_${code}_job`, H.privateChat(u.id));
  await advance(700);
  assert.equal(r.phase, 'discuss');
  await app.shutdown('SIGTERM');
});

test('tiklash tugamaguncha kelgan tugma bosishlar kutib turadi, keyin to\'g\'ri ishlaydi', async () => {
  const { g, users } = await startGame(4);
  const code = g.code;
  for (const u of users) await H.click(u, `rev_${code}_job`, H.privateChat(u.id));
  await advance(700);
  assert.equal(g.phase, 'discuss');
  await saveAndWipe();

  process.env.RESTORE_DELAY_SEC = '5';
  const app = server._start({ handlers: false, exit: () => {} });
  await H.flush();
  assert.equal(Object.keys(server.games).length, 0, 'kutish tugamasdan tiklanib bo\'ldi');

  let done = false;
  const pending = H.click(users[1], `ready_${code}`, group()).then((ctx) => {
    done = true;
    return ctx;
  });
  await H.flush();
  assert.equal(done, false, 'tugma tiklashdan oldin ishlab ketdi');

  await advance(5000);
  await app.restoredPromise();
  const ctx = await pending;
  assert.equal(done, true);
  const r = server.games[code];
  assert.ok(r && r.ready.has(users[1].id), 'tayyorlik tiklangan o\'yinga yozilmadi');
  assert.ok(ctx.answers.some((a) => /tayyorsiz/.test(a.text || '')));
  await app.shutdown('SIGTERM');
});

test('SIGTERM: o\'yinlar va statistika saqlanadi, keyin chiqiladi', async () => {
  const { g } = await startGame(4);
  const codes = [];
  let exitCode = null;
  const app = server._start({ handlers: false, exit: (c) => (exitCode = c) });
  await app.ready;
  await app.restoredPromise();
  await H.flush();
  assert.equal(Object.keys(server.games).length, 1); // fayl yo'q edi: o'yin xotiradagi o'zi
  try {
    fs.unlinkSync(GAMES_FILE);
  } catch (e) {}
  codes.push(g.code);
  await app.shutdown('SIGTERM');
  assert.equal(exitCode, 0);
  const saved = JSON.parse(fs.readFileSync(GAMES_FILE, 'utf8'));
  assert.equal(saved.games.length, 1);
  assert.equal(saved.games[0].code, codes[0]);
});

test('ikki marta shutdown chaqirilsa, bir marta chiqiladi', async () => {
  let n = 0;
  const app = server._start({ handlers: false, exit: () => n++ });
  await app.ready;
  await app.restoredPromise();
  await Promise.all([app.shutdown('SIGTERM'), app.shutdown('SIGINT')]);
  assert.equal(n, 1);
});

test('qayta ulanishda ham Telegram navbati saqlanadi, uzilish holatda ko‘rinadi', async () => {
  const { bot } = server;
  const old = bot.launch;
  const orig = bot.telegram.callApi;
  let failed = false;
  const flags = [];
  bot.telegram.callApi = async () => {
    if (failed) throw new Error('offline');
    return [];
  };
  bot.launch = async opts => {
    flags.push(opts.dropPendingUpdates);
    if (flags.length === 1) throw new Error('offline');
  };
  const app = server._start({ handlers: false, exit() {} });
  try {
    await H.flush();
    await advance(3000);
    await app.ready;
    assert.deepEqual(flags, [false, false]);
    const poll = () => bot.telegram.callApi('getUpdates', {timeout: 50});
    assert.equal(app.status().ok, false);
    await poll();
    assert.equal(app.status().ok, true);
    failed = true;
    await assert.rejects(poll(), /offline/);
    assert.equal(app.status().ok, false);
    failed = false;
    await poll();
    assert.equal(app.status().ok, true);
    test.mock.timers.tick(121000);
    assert.equal(app.status().ok, false);
  } finally {
    await app.shutdown('SIGTERM');
    bot.launch = old;
    bot.telegram.callApi = orig;
  }
});

test('yopilishdan oldin boshlangan buyruqni kutish mumkin', async () => {
  let finish;
  const b = {handleUpdate: () => new Promise(r => { finish = r; })};
  const drain = server._detachUpdates(b);
  await b.handleUpdate({});
  let done = false;
  const waiting = drain().then(() => { done = true; });
  await H.flush();
  assert.equal(done, false);
  finish();
  await waiting;
  assert.equal(done, true);
});
