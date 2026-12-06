const test = require('node:test');
const assert = require('node:assert/strict');
const { server, world, reset } = require('./helpers');
const { install } = require('../sendqueue');

test('rasmlar asosiy holatda o\'chiq: matn yuboriladi', async () => {
  reset();
  delete process.env.PHOTOS;
  await server._game.sayPhoto(-100, 'win', 'salom');
  process.env.PHOTOS = '1';
  assert.equal(world.photos.length, 0);
  assert.equal(world.sent.at(-1).text, 'salom');
});

test('javob kelmasa kutish to\'xtaydi va keyingi so\'rov ketadi', async () => {
  let n = 0;
  const telegram = { callApi: () => (++n === 1 ? new Promise(() => {}) : Promise.resolve('ok')) };
  const q = install(telegram, { timeoutMs: 50, privateGapMs: 0 });
  const keep = setTimeout(() => {}, 2000);
  await assert.rejects(telegram.callApi('sendMessage', { chat_id: 1 }), /javob kelmadi/);
  assert.equal(await telegram.callApi('sendMessage', { chat_id: 1 }), 'ok');
  clearTimeout(keep);
  q.stop();
});

test('uzun ish keyingi xabarlarni qabul qilishni to\'xtatmaydi', async () => {
  let done = false;
  let release;
  const bot = { handleUpdate: () => new Promise((r) => (release = r)).then(() => (done = true)) };
  server._detachUpdates(bot);
  await bot.handleUpdate({});
  assert.equal(done, false);
  release();
});
