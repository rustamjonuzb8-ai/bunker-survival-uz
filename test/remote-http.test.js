// Haqiqiy fetch va haqiqiy HTTP orqali: Supabase (PostgREST) ga o'xshash kichik server bilan
const test = require('node:test');
const assert = require('node:assert/strict');
const http = require('http');
const { createRemote, createStatsStore } = require('../store.js');
const GS = require('../gamestore.js');

function startFake(opts) {
  const rows = new Map();
  const log = [];
  const o = Object.assign({ failGet: false }, opts);
  const srv = http.createServer((req, res) => {
    const u = new URL(req.url, 'http://x');
    let body = '';
    req.on('data', (c) => (body += c));
    req.on('end', () => {
      log.push({ method: req.method, path: u.pathname, search: u.search, apikey: req.headers.apikey, auth: req.headers.authorization });
      if (req.headers.apikey !== 'secret-key') {
        res.writeHead(401);
        return res.end('{"message":"Invalid API key"}');
      }
      if (req.method === 'GET') {
        if (o.failGet) {
          res.writeHead(503);
          return res.end('down');
        }
        const m = /^in\.\((.*)\)$/.exec(u.searchParams.get('id') || '');
        const ids = m ? m[1].split(',') : [];
        const out = ids.filter((id) => rows.has(id)).map((id) => ({ id, data: rows.get(id) }));
        res.writeHead(200, { 'Content-Type': 'application/json' });
        return res.end(JSON.stringify(out));
      }
      if (req.method === 'POST') {
        for (const r of JSON.parse(body)) rows.set(r.id, r.data);
        res.writeHead(201);
        return res.end();
      }
      res.writeHead(405);
      res.end();
    });
  });
  return new Promise((resolve) => srv.listen(0, '127.0.0.1', () => resolve({ srv, rows, log, o, url: `http://127.0.0.1:${srv.address().port}` })));
}

test('statistika: haqiqiy HTTP orqali yoziladi va qayta o\'qiladi', async () => {
  const f = await startFake();
  try {
    const remote = createRemote({ url: f.url, key: 'secret-key' });
    const store = createStatsStore({ remote, file: null, log: () => {} });
    assert.equal((await store.load()).db, null);
    const DB = { users: {}, chats: {}, gamesStarted: 3 };
    for (let i = 0; i < 100; i++) DB.users[7_000_000_000 + i] = { id: 7_000_000_000 + i, name: 'N' + i, last: i };
    assert.equal(await store.save(DB), true);
    assert.ok(f.rows.has('main') && f.rows.get('main').fmt === 2);
    const again = await createStatsStore({ remote, file: null, log: () => {} }).load();
    assert.deepEqual(again.db.users, DB.users);
    assert.equal(again.db.gamesStarted, 3);
    // sarlavhalar: eyJ bilan boshlanmaydigan kalitda Authorization yo'q
    assert.ok(f.log.every((r) => r.apikey === 'secret-key'));
  } finally {
    f.srv.close();
  }
});

test('noto\'g\'ri kalit yoki o\'chiq server: xato tashlaydi, saqlash false qaytaradi, ma\'lumot buzilmaydi', async () => {
  const f = await startFake();
  try {
    const good = createStatsStore({ remote: createRemote({ url: f.url, key: 'secret-key' }), file: null, log: () => {} });
    await good.load();
    await good.save({ users: { 1: { id: 1, last: 1 } }, chats: {}, gamesStarted: 1 });
    const before = JSON.stringify([...f.rows.entries()]);

    const bad = createStatsStore({ remote: createRemote({ url: f.url, key: 'wrong' }), file: null, log: () => {} });
    const r = await bad.load();
    assert.equal(r.remoteOk, false);
    assert.equal(await bad.save({ users: {}, chats: {}, gamesStarted: 0 }), false);
    assert.equal(JSON.stringify([...f.rows.entries()]), before);

    f.o.failGet = true;
    const down = createStatsStore({ remote: createRemote({ url: f.url, key: 'secret-key' }), file: null, log: () => {} });
    assert.equal((await down.load()).remoteOk, false);
    assert.equal(await down.save({ users: {}, chats: {}, gamesStarted: 0 }), false);
    assert.equal(JSON.stringify([...f.rows.entries()]), before);
  } finally {
    f.srv.close();
  }
});

test('o\'yinlar: haqiqiy HTTP orqali saqlanadi va tiklanadi', async () => {
  const f = await startFake();
  try {
    const remote = createRemote({ url: f.url, key: 'secret-key' });
    const games = {
      AB12: { code: 'AB12', chatId: -5, hostId: 1, players: [{ id: 1, name: 'A', alive: true, revealed: [] }], started: false, finished: false, phase: 'lobby', phaseId: 0, round: 0, eliminated: [], votes: new Map(), roundRevealed: new Set(), createdAt: 1 }
    };
    const p = GS.createGamePersister({ games, remote, file: null, log: () => {} });
    await p.read();
    p.markReady();
    await p.tick(false);
    const p2 = GS.createGamePersister({ games: {}, remote, file: null, log: () => {} });
    const r = await p2.read();
    assert.equal(r.source, 'supabase');
    assert.equal(r.games.length, 1);
    const g = GS.deserializeGame(r.games[0]);
    assert.equal(g.code, 'AB12');
    assert.ok(g.votes instanceof Map);
    assert.equal(g.players[0].name, 'A');
  } finally {
    f.srv.close();
  }
});
