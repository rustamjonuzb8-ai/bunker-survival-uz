// Qoidalar videosi: "Qo'shilish" orqali botga kirgan o'yinchiga FAQAT BIR MARTA, faqat botning shaxsiy chatiga yuboriladi.
const test = require('node:test');
const assert = require('node:assert/strict');
const H = require('./helpers.js');
const { server, world } = H;

const CHAT = -100777;
const group = () => H.groupChat(CHAT, 'Video guruhi');
test.beforeEach(() => H.reset());

let seq = 0;
// har chaqiruvda yangi guruh = yangi xona (ochiq xonada /bunker yana yozilsa o'sha xona qaytadan ko'rsatiladi)
async function newRoom() {
  const chat = H.groupChat(CHAT - ++seq, 'Video guruhi ' + seq);
  await H.say(H.user(1, 'Ega'), '/bunker', chat);
  return server.games[server.chatGame[chat.id]];
}
const joined = (ctx) => ctx.replies.some((r) => /qo'shildingiz/.test(r.text));

test('birinchi marta "Qo\'shilish" orqali kirsa video keladi, qoidalar tugmasi bilan, keyin qo\'shilish xabari', async () => {
  const g = await newRoom();
  const u = H.user(2001, 'Ali');
  const ctx = await H.say(u, '/start join_' + g.code, H.privateChat(u.id));
  await H.flush();
  assert.equal(ctx.videos.length, 1, 'video bir marta yuborildi');
  assert.ok(H.allDataOf(ctx.videos[0]).includes('rules_open'), "qoidalar tugmasi bor");
  assert.ok(joined(ctx), "qo'shilish xabari ham keldi");
  assert.equal(g.players.length, 1);
  assert.equal(server._admin.getDB().users[2001].introSeen, true, 'belgi saqlandi');
});

test("ikkinchi marta (yangi xonaga) kirsa video QAYTA kelmaydi, lekin qo'shilish ishlaydi", async () => {
  const u = H.user(2002, 'Vali');
  let g = await newRoom();
  const first = await H.say(u, '/start join_' + g.code, H.privateChat(u.id));
  await H.flush();
  assert.equal(first.videos.length, 1);
  g = await newRoom();
  const second = await H.say(u, '/start join_' + g.code, H.privateChat(u.id));
  await H.flush();
  assert.equal(second.videos.length, 0, 'ikkinchi marta video yo\'q');
  assert.ok(joined(second));
  assert.equal(g.players.length, 1);
});

test("video hech qachon guruhga yuborilmaydi: faqat o'yinchining shaxsiy chatiga", async () => {
  const g = await newRoom();
  for (const id of [2003, 2004, 2005]) await H.say(H.user(id), '/start join_' + g.code, H.privateChat(id));
  await H.flush();
  assert.equal(world.videosSent.length, 3);
  assert.ok(world.videosSent.every((v) => [2003, 2004, 2005].includes(v.to)), 'hammasi shaxsiy chatlarga');
  assert.ok(!world.videosSent.some((v) => v.to < 0), 'guruhga video ketmadi');
});

test("guruh chatida (shaxsiy emas) video yuborilmaydi va belgi qo'yilmaydi", async () => {
  const g = await newRoom();
  const u = H.user(2006, 'Guruhchi');
  const ctx = await H.say(u, '/start join_' + g.code, H.groupChat(CHAT - 500, 'Boshqa guruh'));
  await H.flush();
  assert.equal(ctx.videos.length, 0);
  assert.notEqual(server._admin.getDB().users[2006] && server._admin.getDB().users[2006].introSeen, true);
});

test("video yuborilmasa qo'shilish baribir ishlaydi, belgi qo'yilmaydi va keyingi safar qayta uriniladi", async () => {
  const g = await newRoom();
  const u = H.user(2007, 'Xato');
  world.videoFail = true;
  const failed = await H.say(u, '/start join_' + g.code, H.privateChat(u.id));
  await H.flush();
  assert.equal(failed.videos.length, 0);
  assert.ok(joined(failed), "video xatosi qo'shilishni to'xtatmadi");
  assert.equal(g.players.length, 1);
  assert.ok(!server._admin.getDB().users[2007].introSeen, 'belgi qo\'yilmadi');
  world.videoFail = false;
  const g2 = await newRoom();
  const retry = await H.say(u, '/start join_' + g2.code, H.privateChat(u.id));
  await H.flush();
  assert.equal(retry.videos.length, 1, 'keyingi safar video keldi');
  assert.equal(server._admin.getDB().users[2007].introSeen, true);
});

test("eskirgan file_id bo'lsa video faylning o'zidan qayta yuboriladi", async () => {
  const warm = H.user(2008, 'Isitish');
  let g = await newRoom();
  await H.say(warm, '/start join_' + g.code, H.privateChat(warm.id)); // file_id keshlanadi
  await H.flush();
  const u = H.user(2009, 'Eski');
  g = await newRoom();
  world.videoBadId = true;
  const ctx = await H.say(u, '/start join_' + g.code, H.privateChat(u.id));
  await H.flush();
  assert.equal(ctx.videos.length, 1, 'baribir yuborildi');
  assert.equal(typeof ctx.videos[0].video, 'object', 'fayldan yuborildi');
  assert.ok(joined(ctx));
});

test('bir vaqtda ikki marta bosilsa ham video bir marta ketadi', async () => {
  const g = await newRoom();
  const u = H.user(2010, 'Tez');
  const [a, b] = await Promise.all([
    H.say(u, '/start join_' + g.code, H.privateChat(u.id)),
    H.say(u, '/start join_' + g.code, H.privateChat(u.id))
  ]);
  await H.flush();
  assert.equal(a.videos.length + b.videos.length, 1);
  assert.equal(g.players.length, 1, "o'yinchi ikki marta qo'shilmadi");
});

test("xona topilmasa ham birinchi marta video keladi, xato xabari ham keladi (o'yin buzilmaydi)", async () => {
  const u = H.user(2011, 'Eski havola');
  const ctx = await H.say(u, '/start join_ZZZZ', H.privateChat(u.id));
  await H.flush();
  assert.equal(ctx.videos.length, 1);
  assert.ok(ctx.replies.some((r) => /Xona topilmadi/.test(r.text)));
});

test("oddiy /start da video avvalgidek keladi, video xato bersa matn yuboriladi", async () => {
  const u = H.user(2012, 'Oddiy');
  const ok = await H.say(u, '/start', H.privateChat(u.id));
  await H.flush();
  assert.equal(ok.videos.length, 1);
  assert.equal(server._admin.getDB().users[2012].introSeen, true);
  // oddiy /start har safar yuboriladi (eski xatti-harakat saqlangan)
  const again = await H.say(u, '/start', H.privateChat(u.id));
  await H.flush();
  assert.equal(again.videos.length, 1);
  world.videoFail = true;
  const fail = await H.say(u, '/start', H.privateChat(u.id));
  await H.flush();
  assert.equal(fail.videos.length, 0);
  assert.ok(fail.replies.some((r) => /Men BUNKER o'yini botiman/.test(r.text)), 'matn ko\'rinishida salom');
});

test("oddiy /start da ko'rgan o'yinchi keyin \"Qo'shilish\" orqali kirsa video qayta kelmaydi", async () => {
  const u = H.user(2013, 'Ko\'rgan');
  await H.say(u, '/start', H.privateChat(u.id));
  await H.flush();
  const g = await newRoom();
  const ctx = await H.say(u, '/start join_' + g.code, H.privateChat(u.id));
  await H.flush();
  assert.equal(ctx.videos.length, 0);
  assert.ok(joined(ctx));
});

test("belgi foydalanuvchi yozuvida saqlanadi: statistika saqlashga (Supabase qatorlariga) ham tushadi", async () => {
  const g = await newRoom();
  const u = H.user(2014, 'Saqlanadi');
  await H.say(u, '/start join_' + g.code, H.privateChat(u.id));
  await H.flush();
  const { splitDB } = require('../store.js');
  if (typeof splitDB === 'function') {
    const rows = splitDB(server._admin.getDB());
    const shard = rows['users_' + (2014 % 64)];
    assert.equal(shard[2014].introSeen, true);
  } else {
    assert.equal(JSON.parse(JSON.stringify(server._admin.getDB().users[2014])).introSeen, true);
  }
});

test("havola bor bo'lsa fayl yuklanmaydi: Telegram'ga havola beriladi, keyin saqlangan file_id ishlatiladi", async () => {
  const DB = server._admin.getDB();
  delete DB.introVideo;
  process.env.SELF_URL = 'https://example.test/';
  try {
    const first = await H.say(H.user(2015), '/start', H.privateChat(2015));
    await H.flush();
    assert.match(first.videos[0].video, /^https:\/\/example\.test\/intro\.mp4\?v=\d+$/);
    assert.equal(DB.introVideo.id, 'VID_FILE_ID', 'file_id bazaga saqlandi');
    const second = await H.say(H.user(2016), '/start', H.privateChat(2016));
    await H.flush();
    assert.equal(second.videos[0].video, 'VID_FILE_ID');
  } finally {
    delete process.env.SELF_URL;
  }
});

test('/start menyusi video yuklanishini kutmaydi', async () => {
  let release;
  world.videoWait = new Promise(r => { release = r; });
  try {
    const ctx = await H.say(H.user(2112), '/start', H.privateChat(2112));
    assert.equal(ctx.videos.length, 0);
    assert.equal(ctx.replies.length, 1);
    assert.ok(H.allDataOf(ctx.replies[0]).includes('rules_open'));
    release();
    await H.flush();
    assert.equal(ctx.videos.length, 1);
    assert.equal(ctx.replies.length, 1);
  } finally {
    release();
    delete world.videoWait;
  }
});
