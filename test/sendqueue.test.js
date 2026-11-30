const test = require('node:test');
const assert = require('node:assert/strict');
const { createLimiter, install, lowPriority } = require('../sendqueue.js');

const T0 = 1_700_000_000_000;
test.beforeEach(() => {
  test.mock.timers.enable({ apis: ['setTimeout', 'setInterval', 'Date'], now: T0 });
});
test.afterEach(() => {
  test.mock.timers.reset();
});

const flush = async () => {
  for (let i = 0; i < 10; i++) await new Promise((r) => setImmediate(r));
};
// vaqtni 10 ms qadamlar bilan yuritadi, har qadamdan keyin va'dalar bajarilishiga imkon beradi
const advance = async (ms) => {
  for (let t = 0; t < ms; t += 10) {
    test.mock.timers.tick(10);
    await flush();
  }
};
const err429 = (sec) => Object.assign(new Error('Too Many Requests'), { response: { error_code: 429, description: 'Too Many Requests', parameters: { retry_after: sec } } });

function recorder(limiter) {
  const log = [];
  const send = (chatId, tag, fail) =>
    limiter.enqueue(chatId, async () => {
      log.push({ tag, chatId, at: Date.now() - T0 });
      if (fail) throw fail();
      return tag;
    });
  return { log, send };
}

test('har xil chatlarga umumiy tezlik chegarasi saqlanadi (soniyasiga 25)', async () => {
  const lim = createLimiter({ globalRps: 25 });
  const { log, send } = recorder(lim);
  const ps = [];
  for (let i = 1; i <= 50; i++) ps.push(send(i, 'm' + i));
  await advance(3000);
  await Promise.all(ps);
  assert.equal(log.length, 50);
  // 50 ta so'rov 25/s tezlikda kamida ~1.9 soniya oladi
  assert.ok(log[49].at >= 1900, 'oxirgisi juda erta ketdi: ' + log[49].at);
  // hech bir 1 soniyalik oynada 25 tadan ko'p so'rov ketmagan
  for (const a of log) assert.ok(log.filter((b) => b.at >= a.at && b.at < a.at + 1000).length <= 26);
  lim.stop();
});

test('bitta shaxsiy chatga xabarlar 1 soniya oralig\'ida va tartib bilan ketadi', async () => {
  const lim = createLimiter({});
  const { log, send } = recorder(lim);
  const ps = [send(7, 'a'), send(7, 'b'), send(7, 'c')];
  await advance(3000);
  await Promise.all(ps);
  assert.deepEqual(log.map((x) => x.tag), ['a', 'b', 'c']);
  assert.ok(log[1].at - log[0].at >= 1000);
  assert.ok(log[2].at - log[1].at >= 1000);
  lim.stop();
});

test('guruhga (manfiy id) oraliq biroz uzunroq', async () => {
  const lim = createLimiter({});
  const { log, send } = recorder(lim);
  const ps = [send(-100, 'a'), send(-100, 'b')];
  await advance(3000);
  await Promise.all(ps);
  assert.ok(log[1].at - log[0].at >= 1100);
  lim.stop();
});

test('boshqa chatning xabari kutayotgan chat orqasida qolmaydi', async () => {
  const lim = createLimiter({});
  const { log, send } = recorder(lim);
  const p1 = send(1, 'a1');
  const p2 = send(1, 'a2'); // 1 soniyadan keyin
  await advance(100);
  const p3 = send(2, 'b1'); // darhol ketishi kerak
  await advance(200);
  assert.ok(log.find((x) => x.tag === 'b1'), 'b1 hali yuborilmadi');
  assert.ok(log.find((x) => x.tag === 'b1').at < 500);
  await advance(1500);
  await Promise.all([p1, p2, p3]);
  lim.stop();
});

test('429 dan keyin xuddi shu so\'rov muvaffaqiyatli qayta yuboriladi', async () => {
  const lim = createLimiter({});
  const log = [];
  let n = 0;
  const p = lim.enqueue(9, async () => {
    n++;
    log.push(Date.now() - T0);
    if (n === 1) throw err429(2);
    return 'ok';
  });
  await advance(3500);
  assert.equal(await p, 'ok');
  assert.equal(n, 2);
  assert.ok(log[1] - log[0] >= 2000, 'retry_after kutilmadi: ' + (log[1] - log[0]));
  assert.equal(lim.stats().retried, 1);
  lim.stop();
});

test('429 hamma chatlarga pauza qo\'yadi', async () => {
  const lim = createLimiter({});
  const log = [];
  let n = 0;
  const p1 = lim.enqueue(1, async () => {
    n++;
    if (n === 1) throw err429(3);
    return 'ok';
  });
  await advance(100);
  const p2 = lim.enqueue(2, async () => {
    log.push(Date.now() - T0);
    return 'ok2';
  });
  await advance(3500);
  await Promise.all([p1, p2]);
  assert.ok(log[0] >= 3000, 'boshqa chat pauzani kutmadi: ' + log[0]);
  lim.stop();
});

test('429 qayta-qayta kelsa, urinishlar tugagach xato qaytariladi (cheksiz kutmaydi)', async () => {
  const lim = createLimiter({ maxRetries: 2 });
  let n = 0;
  const p = lim.enqueue(3, async () => {
    n++;
    throw err429(1);
  });
  let caught = null;
  p.catch((e) => (caught = e));
  await advance(6000);
  assert.ok(caught && caught.response.error_code === 429);
  assert.equal(n, 3); // 1 + 2 qayta urinish
  lim.stop();
});

test('boshqa xatolar (masalan 403) darhol qaytariladi, qayta yuborilmaydi', async () => {
  const lim = createLimiter({});
  let n = 0;
  const p = lim.enqueue(4, async () => {
    n++;
    throw Object.assign(new Error('Forbidden'), { response: { error_code: 403 } });
  });
  let caught = null;
  p.catch((e) => (caught = e));
  await advance(200);
  assert.ok(caught);
  assert.equal(n, 1);
  lim.stop();
});

test('o\'yin xabarlari ommaviy tarqatishdan oldin ketadi', async () => {
  const lim = createLimiter({ globalRps: 10 });
  const { log, send } = recorder(lim);
  const lows = [];
  await lowPriority(async () => {
    for (let i = 1; i <= 30; i++) lows.push(send(1000 + i, 'lo' + i));
  });
  await advance(150); // bir necha past ustuvorlikdagi ketdi
  const hi = send(-5, 'GAME');
  await advance(400);
  const idx = log.findIndex((x) => x.tag === 'GAME');
  assert.ok(idx >= 0, "o'yin xabari yuborilmadi");
  assert.ok(idx <= 3, "o'yin xabari navbatning oxirida qoldi: " + idx);
  await advance(4000);
  await Promise.all([hi, ...lows]);
  lim.stop();
});

test('install: faqat yuboruvchi metodlar navbatdan o\'tadi, getUpdates va answerCallbackQuery darhol ketadi', async () => {
  const calls = [];
  const telegram = {
    callApi: async (method, payload) => {
      calls.push({ method, at: Date.now() - T0, chat: payload && payload.chat_id });
      return { ok: true };
    }
  };
  const lim = install(telegram, { privateGapMs: 1000 });
  const ps = [telegram.callApi('sendMessage', { chat_id: 1, text: 'a' }), telegram.callApi('sendMessage', { chat_id: 1, text: 'b' })];
  await advance(100);
  await telegram.callApi('getUpdates', { offset: 1 });
  await telegram.callApi('answerCallbackQuery', { callback_query_id: 'x' });
  assert.equal(calls.filter((c) => c.method === 'getUpdates').length, 1);
  assert.equal(calls.filter((c) => c.method === 'answerCallbackQuery').length, 1);
  assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 1); // ikkinchisi hali kutyapti
  await advance(1200);
  await Promise.all(ps);
  assert.equal(calls.filter((c) => c.method === 'sendMessage').length, 2);
  lim.stop();
});

test('fayl oqimi bilan yuborilgan so\'rov 429 da qayta yuborilmaydi (oqim bir marta o\'qiladi)', async () => {
  let n = 0;
  const telegram = {
    callApi: async () => {
      n++;
      throw err429(1);
    }
  };
  const lim = install(telegram, {});
  const stream = { pipe() {} };
  let caught = null;
  telegram.callApi('sendPhoto', { chat_id: 1, photo: { source: stream, filename: 'a.jpg' } }).catch((e) => (caught = e));
  await advance(3000);
  assert.ok(caught);
  assert.equal(n, 1);
  lim.stop();
});

test('navbat bo\'shaganda taymer qolmaydi va stats to\'g\'ri', async () => {
  const lim = createLimiter({});
  const { send } = recorder(lim);
  await Promise.all([(async () => { const p = send(1, 'a'); await advance(50); return p; })()]);
  const s = lim.stats();
  assert.equal(s.queued, 0);
  assert.equal(s.sent, 1);
  lim.stop();
});
