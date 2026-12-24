const express = require('express');
const { Telegraf, Markup } = require('telegraf');

const TOKEN = process.env.BOT_TOKEN;
const BOT_USERNAME = process.env.BOT_USERNAME || 'Bunkeruz1_bot';
const WINNERS = 2; // bunkerda doim 2 ta joy
// Quyidagi qiymatlar admin paneldagi "Sozlamalar" bo'limidan o'zgartiriladi (applySettings)
const ENV_DEFAULTS = {
  maxPlayers: Math.max(4, Math.min(30, Number(process.env.MAX_PLAYERS || 12))),
  minPlayers: Math.max(3, Number(process.env.MIN_PLAYERS || 4)),
  reveal: Number(process.env.REVEAL_SEC || 60),
  discuss1: Number(process.env.DISCUSS1_SEC || 90), // 1-kartadan keyin
  discuss2: Number(process.env.DISCUSS2_SEC || 80), // 2-kartadan keyin
  vote: Number(process.env.VOTE_SEC || 45),
  revote: Number(process.env.REVOTE_SEC || 30),
  between: Number(process.env.BETWEEN_SEC || 4),
  kickGrace: Number(process.env.KICK_GRACE_SEC || 10) // karta ochish vaqti tugagach, chiqarishdan oldingi oxirgi imkoniyat
};
let MIN_PLAYERS = ENV_DEFAULTS.minPlayers;
let MAX_PLAYERS = ENV_DEFAULTS.maxPlayers;
let REVOTE_SEC = ENV_DEFAULTS.revote;
let REVEAL_SEC = ENV_DEFAULTS.reveal;
let DISCUSS1_SEC = ENV_DEFAULTS.discuss1;
let DISCUSS2_SEC = ENV_DEFAULTS.discuss2;
let VOTE_SEC = ENV_DEFAULTS.vote;
let BETWEEN_SEC = ENV_DEFAULTS.between;
let KICK_GRACE_SEC = ENV_DEFAULTS.kickGrace;

const bot = new Telegraf(TOKEN || 'no-token');
const games = {};     // kod -> o'yin
const chatGame = {};  // chatId -> kod

// Server qayta ishga tushganda saqlangan o'yinlar tiklanguncha kelgan yangilanishlar kutib turadi
let restoreGate = null;
bot.use((ctx, next) => (restoreGate ? restoreGate.then(next) : next()));

// ---------- STATISTIKA VA ADMIN PANEL ----------
const fs = require('fs');
const path = require('path');
const { install: installSendQueue, lowPriority } = require('./sendqueue');
const { createRemote, createStatsStore } = require('./store');
const { createGamePersister, deserializeGame } = require('./gamestore');
const ADMIN_ID = Number(process.env.ADMIN_ID || 0);
const SB_URL = (process.env.SUPABASE_URL || '').replace(/\/+$/, '');
const SB_KEY = process.env.SUPABASE_KEY || '';
const DATA_FILE = process.env.DATA_FILE || './data.json';
const DAY_MS = 86400000;
const BROADCAST_DELAY_MS = Number(process.env.BROADCAST_DELAY_MS || 60);
const START_TIME = Date.now();
let DB = { users: {}, chats: {}, gamesStarted: 0, gamesFinished: 0, gamesLog: [] };
let saveTimer = null;
let pendingBroadcast = '';
let broadcasting = false;
let adminInput = null; // admin shaxsiy xabar yozishni kutayotgan holat: { id, label, isG }
let pendingDirect = null; // yuborilishi tasdiqlanishini kutayotgan xabar: { id, label, text, isG }

// --- sozlamalar ---
const SETTING_DEFS = [
  { key: 'minPlayers', label: "Eng kam o'yinchi", btn: 'Eng kam', unit: 'kishi', step: 1, min: 3, max: 30 },
  { key: 'maxPlayers', label: "Eng ko'p o'yinchi", btn: "Eng ko'p", unit: 'kishi', step: 1, min: 4, max: 30, presets: [12, 20, 30] },
  { key: 'reveal', label: 'Karta ochish', btn: 'Karta ochish', unit: 'soniya', step: 10, min: 20, max: 180 },
  { key: 'discuss1', label: '1-muhokama', btn: '1-muhokama', unit: 'soniya', step: 10, min: 20, max: 300 },
  { key: 'discuss2', label: '2-muhokama', btn: '2-muhokama', unit: 'soniya', step: 10, min: 20, max: 300 },
  { key: 'vote', label: 'Ovoz berish', btn: 'Ovoz berish', unit: 'soniya', step: 5, min: 15, max: 120 },
  { key: 'revote', label: 'Qayta ovoz', btn: 'Qayta ovoz', unit: 'soniya', step: 5, min: 15, max: 120 },
  { key: 'between', label: "Raund oralig'i", btn: 'Oraliq', unit: 'soniya', step: 1, min: 1, max: 30 },
  { key: 'kickGrace', label: 'Chiqarishdan oldin kutish', btn: 'Kutish', unit: 'soniya', step: 5, min: 5, max: 60 }
];
// sozlamalar bo'limlari: har biri bitta telefon ekraniga sig'adi
const SETTING_SECTIONS = [
  { id: 'players', title: "👥 O'yinchilar soni", keys: ['minPlayers', 'maxPlayers'], toggles: [] },
  { id: 'time', title: '⏱ Vaqtlar', keys: ['reveal', 'discuss1', 'discuss2', 'vote', 'revote', 'between'], toggles: [] },
  { id: 'kick', title: '🚪 Chiqarish qoidalari', keys: ['kickGrace'], toggles: ['kickAfk'] },
  { id: 'bot', title: '🔔 Xabarlar va texnik ish', keys: [], toggles: ['notifyUsers', 'notifyGroups', 'maintenance'] }
];
const sectionOf = (key) => SETTING_SECTIONS.find((x) => x.keys.includes(key) || x.toggles.includes(key));
const TOGGLE_DEFS = [
  { key: 'kickAfk', label: 'Karta ochmaganni o\'yindan chiqarish', def: true },
  { key: 'maintenance', label: 'Texnik ish (yangi o\'yin ochilmaydi)', def: false },
  { key: 'notifyUsers', label: 'Yangi foydalanuvchi haqida xabar', def: true },
  { key: 'notifyGroups', label: 'Yangi guruh haqida xabar', def: true }
];
function ensureSettings() {
  const s = DB.settings && typeof DB.settings === 'object' ? DB.settings : {};
  if (!s.values || typeof s.values !== 'object') s.values = {};
  TOGGLE_DEFS.forEach((t) => {
    if (typeof s[t.key] !== 'boolean') s[t.key] = t.def;
  });
  DB.settings = s;
  return s;
}
function getSetting(key) {
  const d = SETTING_DEFS.find((x) => x.key === key);
  const v = ensureSettings().values[key];
  if (typeof v === 'number' && Number.isFinite(v)) return Math.min(d.max, Math.max(d.min, v));
  return ENV_DEFAULTS[key];
}
function applySettings() {
  MAX_PLAYERS = getSetting('maxPlayers');
  MIN_PLAYERS = Math.min(getSetting('minPlayers'), MAX_PLAYERS);
  REVEAL_SEC = getSetting('reveal');
  DISCUSS1_SEC = getSetting('discuss1');
  DISCUSS2_SEC = getSetting('discuss2');
  VOTE_SEC = getSetting('vote');
  REVOTE_SEC = getSetting('revote');
  BETWEEN_SEC = getSetting('between');
  KICK_GRACE_SEC = getSetting('kickGrace');
}

const esc = (s) => String(s == null ? '' : s).replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const fmtTime = (ts) => new Date(ts + 5 * 3600000).toISOString().slice(5, 16).replace('T', ' ');
const userLink = (u) =>
  `<a href="tg://user?id=${u.id}">${esc(u.name || u.first_name || 'Nomalum')}</a>${u.username ? ' @' + esc(u.username) : ''}`;
const remote = createRemote({ url: SB_URL, key: SB_KEY });
const useSb = () => remote.enabled;
const statsStore = createStatsStore({ remote, file: DATA_FILE });
const GAMES_FILE = process.env.GAMES_FILE || './games.json';
const gamePersister = createGamePersister({ games, remote, file: GAMES_FILE });

// --- saqlash va yuklash ---
async function loadDB() {
  await loadDBRaw();
  ensureSettings();
  applySettings();
}
async function loadDBRaw() {
  const r = await statsStore.load();
  if (r.db) {
    DB = Object.assign(DB, r.db);
    console.log(r.source === 'supabase' ? "Statistika Supabase'dan yuklandi" : 'Statistika fayldan yuklandi');
  }
}
function saveSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(saveNow, 3000);
  if (saveTimer.unref) saveTimer.unref();
}
let saveFailures = 0;
async function saveNow() {
  if (saveTimer) clearTimeout(saveTimer);
  saveTimer = null;
  const ok = await statsStore.save(DB);
  if (ok) {
    saveFailures = 0;
  } else if (remote.enabled && !saveTimer) {
    // yozilmadi (tarmoq xatosi yoki Supabase hali o'qilmagan): kutib qayta uriniladi
    saveFailures++;
    saveTimer = setTimeout(saveNow, Math.min(60000, 5000 * saveFailures));
    if (saveTimer.unref) saveTimer.unref();
  }
  return ok;
}

// --- kuzatish ---
function trackUser(from, isStart) {
  if (!from || from.is_bot) return false;
  const now = Date.now();
  let u = DB.users[from.id];
  if (!u) u = DB.users[from.id] = { id: from.id, first: now, games: 0, started: false, blocked: false };
  u.name = from.first_name || '';
  u.username = from.username || '';
  u.last = now;
  let newStart = false;
  if (isStart) {
    if (!u.started) {
      u.started = true;
      newStart = true;
    }
    u.blocked = false;
  }
  saveSoon();
  return newStart;
}
function trackChat(chat) {
  if (!chat || chat.type === 'private') return false;
  let isNew = false;
  let c = DB.chats[chat.id];
  if (!c) {
    c = DB.chats[chat.id] = { id: chat.id, first: Date.now(), games: 0, active: true };
    isNew = true;
  }
  c.title = chat.title || '';
  c.last = Date.now();
  c.active = true;
  saveSoon();
  return isNew;
}
async function notifyAdmin(html) {
  if (!ADMIN_ID) return;
  try {
    await bot.telegram.sendMessage(ADMIN_ID, html, { parse_mode: 'HTML', disable_web_page_preview: true });
  } catch (e) {}
}
// --- guruh ma'lumotlari (Telegram'dan jonli olinadi) ---
async function memberCount(chatId) {
  try {
    return await bot.telegram.callApi('getChatMemberCount', { chat_id: chatId });
  } catch (e) {
    return null;
  }
}
async function botUserId() {
  if (bot.botInfo && bot.botInfo.id) return bot.botInfo.id;
  const me = await bot.telegram.getMe();
  return me.id;
}
// havola: ochiq guruh -> t.me/username; yopiq guruh -> saqlangan yoki yangi yaratilgan taklif havolasi
// (yangi havola yaratish uchun bot guruhda admin bo'lishi va "havola orqali taklif qilish" huquqi bo'lishi kerak)
async function ensureChatLink(chat, force) {
  const c = DB.chats[chat.id];
  if (chat.username) return `https://t.me/${chat.username}`;
  if (c && c.link && !force) return c.link;
  try {
    const link = await bot.telegram.exportChatInviteLink(chat.id);
    if (c && link) {
      c.link = link;
      saveSoon();
    }
    return link || '';
  } catch (e) {
    return force ? '' : (c && c.link) || '';
  }
}
// guruh haqida: nomi, a'zolar soni va kirish havolasi
async function chatInfoHtml(chat) {
  const members = await memberCount(chat.id);
  const link = await ensureChatLink(chat, false);
  return (
    `\n🏘 Guruh: <b>${esc(chat.title || '')}</b>` +
    `\n👥 A'zolar: <b>${members == null ? '?' : members}</b>` +
    (link
      ? `\n🔗 Kirish havolasi: ${link}`
      : `\n🔗 Havola yo'q: botni guruhda <b>admin</b> qiling ("havola orqali taklif qilish" huquqi bilan), keyin havola o'zi keladi.`)
  );
}
const startedCount = () => Object.values(DB.users).filter((u) => u.started).length;

async function trackMiddleware(ctx, next) {
  // taqiqlangan foydalanuvchi botdan foydalana olmaydi (bot egasi bundan mustasno)
  const me = ctx.from && DB.users[ctx.from.id];
  if (me && me.banned && ctx.from.id !== ADMIN_ID && ctx.updateType !== 'my_chat_member') {
    try {
      if (ctx.callbackQuery) await ctx.answerCbQuery('Siz botdan foydalanishdan chetlatilgansiz.', { show_alert: true });
      else if (ctx.chat && ctx.chat.type === 'private') await ctx.reply('Siz botdan foydalanishdan chetlatilgansiz.');
    } catch (e) {}
    return;
  }
  const st = ensureSettings();
  try {
    const text = ctx.message && typeof ctx.message.text === 'string' ? ctx.message.text : '';
    const isPrivate = ctx.chat && ctx.chat.type === 'private';
    const interactive = !!ctx.callbackQuery || isPrivate || text.startsWith('/');
    if (interactive) {
      const isStart = isPrivate && text.startsWith('/start');
      const newStart = trackUser(ctx.from, isStart);
      const newChat = trackChat(ctx.chat);
      if (newStart && ctx.from.id !== ADMIN_ID && st.notifyUsers) {
        notifyAdmin(`🆕 Yangi foydalanuvchi: ${userLink(ctx.from)}\nJami: <b>${startedCount()}</b>`);
      }
      if (newChat && st.notifyGroups) {
        const total = Object.values(DB.chats).filter((c) => c.active).length;
        chatInfoHtml(ctx.chat).then((info) => notifyAdmin(`🏘 Bot yangi guruhda ishlatildi:` + info + `\nJami guruh: <b>${total}</b>`));
      }
    }
  } catch (e) {
    console.log('kuzatish xatosi:', safeError(e));
  }
  return next();
}
bot.use(trackMiddleware);

function recordGameStart(g) {
  g.players.forEach((p) => {
    const u = DB.users[p.id];
    if (u) u.games = (u.games || 0) + 1;
  });
  const c = DB.chats[g.chatId];
  if (c) c.games = (c.games || 0) + 1;
  DB.gamesStarted = (DB.gamesStarted || 0) + 1;
  saveSoon();
}
function recordGameEnd(g) {
  DB.gamesFinished = (DB.gamesFinished || 0) + 1;
  DB.gamesLog = (DB.gamesLog || []).concat([{ t: Date.now(), chat: g.chatId, players: g.players.length, rounds: g.round }]).slice(-500);
  saveSoon();
}

// --- admin ko'rinishlari ---
const isAdmin = (ctx) => !!(ADMIN_ID && ctx.from && ctx.from.id === ADMIN_ID);
const PER_PAGE = 8;
const short = (s, n) => {
  s = String(s == null ? '' : s);
  return s.length > n ? s.slice(0, n - 1) + '…' : s;
};
const menuKb = () =>
  Markup.inlineKeyboard([
    [Markup.button.callback('📊 Statistika', 'adm_stats'), Markup.button.callback('🏘 Guruhlar', 'adm_g_0')],
    [Markup.button.callback('👥 Foydalanuvchilar', 'adm_u_all_0'), Markup.button.callback('🎮 O\'yinlar', 'adm_live')],
    [Markup.button.callback('📢 Xabar yuborish', 'adm_bc'), Markup.button.callback('⚙️ Sozlamalar', 'adm_set')]
  ]);
const backKb = (name) =>
  Markup.inlineKeyboard([[Markup.button.callback('⬅️ Menyu', 'adm_menu'), Markup.button.callback('🔄 Yangilash', `adm_${name}`)]]);
const MENU_TEXT = '🛠 BUNKER boshqaruv paneli\n\nKerakli bo\'limni tanlang:';

function paginate(list, page, per) {
  per = per || PER_PAGE;
  const pages = Math.max(1, Math.ceil(list.length / per));
  const p = Math.min(Math.max(0, Number(page) || 0), pages - 1);
  return { items: list.slice(p * per, p * per + per), page: p, pages };
}
function navRow(prefix, p) {
  const row = [];
  if (p.page > 0) row.push(Markup.button.callback('⬅️', `${prefix}${p.page - 1}`));
  row.push(Markup.button.callback(`${p.page + 1}/${p.pages}`, 'adm_noop'));
  if (p.page < p.pages - 1) row.push(Markup.button.callback('➡️', `${prefix}${p.page + 1}`));
  return row;
}
const broadcastTargets = () => Object.values(DB.users).filter((u) => u.started && !u.blocked && !u.banned);

function viewStats() {
  const now = Date.now();
  const users = Object.values(DB.users);
  const started = users.filter((u) => u.started);
  const blocked = started.filter((u) => u.blocked).length;
  const banned = users.filter((u) => u.banned).length;
  const within = (d) => users.filter((u) => now - u.last < d * DAY_MS).length;
  const newIn = (d) => started.filter((u) => now - u.first < d * DAY_MS).length;
  const chats = Object.values(DB.chats);
  const activeChats = chats.filter((c) => c.active).length;
  const live = Object.values(games).filter((g) => !g.finished).length;
  const text =
    `📊 <b>BUNKER statistikasi</b>\n\n` +
    `👥 Botga start bosganlar: <b>${started.length}</b>\n` +
    `   🆕 24 soatda: ${newIn(1)} | 7 kunda: ${newIn(7)}\n` +
    `   🚫 Botni bloklaganlar: ${blocked}\n` +
    `   ⛔ Taqiqlanganlar: ${banned}\n\n` +
    `🔥 Faol foydalanuvchilar:\n   24 soat: <b>${within(1)}</b> | 7 kun: <b>${within(7)}</b> | 30 kun: <b>${within(30)}</b>\n\n` +
    `🏘 Guruhlar: <b>${activeChats}</b> (jami qo'shilgan: ${chats.length})\n\n` +
    `🎮 O'yinlar: boshlangan <b>${DB.gamesStarted || 0}</b>, tugagan <b>${DB.gamesFinished || 0}</b>\n` +
    `   Hozir o'ynalayotgan: <b>${live}</b>\n` +
    `   🚪 Karta ochmagani uchun chiqarilganlar: <b>${DB.kickedAfk || 0}</b>\n\n` +
    (ensureSettings().maintenance ? `🛠 <b>Texnik ish rejimi YOQILGAN</b> (yangi o'yin ochilmaydi)\n\n` : '') +
    `🕒 Server ishga tushgan: ${fmtTime(START_TIME)}\n` +
    `💾 Saqlash: ${useSb() ? 'Supabase (doimiy)' : 'vaqtinchalik fayl (qayta ishga tushsa o\'chishi mumkin)'}`;
  return { text, kb: backKb('stats') };
}

// ----- foydalanuvchilar -----
const USER_FILTERS = { all: 'Hammasi', new: 'Yangi', active: 'Faol', banned: 'Taqiq' };
function userList(filter) {
  const now = Date.now();
  const all = Object.values(DB.users);
  const byLast = (a, b) => (b.last || 0) - (a.last || 0);
  if (filter === 'new') return all.filter((u) => u.started).sort((a, b) => (b.first || 0) - (a.first || 0));
  if (filter === 'active') return all.filter((u) => now - (u.last || 0) < 7 * DAY_MS).sort(byLast);
  if (filter === 'banned') return all.filter((u) => u.banned).sort(byLast);
  return all.sort(byLast);
}
const userLabel = (u) => short(`${u.banned ? '⛔ ' : ''}${u.name || 'Nomalum'}${u.username ? ' @' + u.username : ''} · ${u.games || 0}`, 48);
function viewUsers(filter, page) {
  if (!USER_FILTERS[filter]) filter = 'all';
  const list = userList(filter);
  const p = paginate(list, page);
  const tabs = Object.keys(USER_FILTERS).map((k) => Markup.button.callback((k === filter ? '• ' : '') + USER_FILTERS[k], `adm_u_${k}_0`));
  const rows = [tabs];
  p.items.forEach((u) => rows.push([Markup.button.callback(userLabel(u), `adm_ui_${u.id}`)]));
  rows.push(navRow(`adm_u_${filter}_`, p));
  rows.push([Markup.button.callback('⬅️ Menyu', 'adm_menu'), Markup.button.callback('🔄 Yangilash', `adm_u_${filter}_${p.page}`)]);
  const text =
    `👥 <b>Foydalanuvchilar</b> (${USER_FILTERS[filter]}): <b>${list.length}</b> ta\n\n` +
    (list.length ? `Kerakli odamni bosing (raqam - o'ynagan o'yinlari).` : `Bu bo'limda hech kim yo'q.`) +
    `\n\n🔎 Qidirish: <code>/odam ism</code>, <code>/odam @username</code> yoki <code>/odam ID</code>`;
  return { text, kb: Markup.inlineKeyboard(rows) };
}
function viewUser(id) {
  const u = DB.users[id];
  const back = [Markup.button.callback('⬅️ Foydalanuvchilar', 'adm_u_all_0')];
  if (!u) return { text: 'Foydalanuvchi topilmadi.', kb: Markup.inlineKeyboard([back]) };
  const text =
    `👤 <b>${esc(u.name || 'Nomalum')}</b>${u.username ? ' @' + esc(u.username) : ''}\n` +
    `🆔 <code>${u.id}</code>\n\n` +
    `📅 Birinchi kirgan: ${u.first ? fmtTime(u.first) : '-'}\n` +
    `🕒 Oxirgi faollik: ${u.last ? fmtTime(u.last) : '-'}\n` +
    `🎮 O'ynagan o'yinlari: <b>${u.games || 0}</b>\n` +
    `▶️ Start bosgan: ${u.started ? 'ha' : 'yo\'q'} | 🚫 Botni bloklagan: ${u.blocked ? 'ha' : 'yo\'q'}\n` +
    `⛔ Holat: <b>${u.banned ? 'TAQIQLANGAN' : 'oddiy'}</b>\n\n` +
    `<a href="tg://user?id=${u.id}">Profilini ochish</a>`;
  const rows = [
    [
      u.banned ? Markup.button.callback('✅ Taqiqni olib tashlash', `adm_uu_${u.id}`) : Markup.button.callback('⛔ Taqiqlash', `adm_ub_${u.id}`),
      Markup.button.callback('📩 Xabar yozish', `adm_m_u_${u.id}`)
    ],
    [Markup.button.callback('⬅️ Foydalanuvchilar', 'adm_u_all_0'), Markup.button.callback('🔄 Yangilash', `adm_ui_${u.id}`)]
  ];
  return { text, kb: Markup.inlineKeyboard(rows) };
}
function findUsers(q) {
  q = String(q || '').trim().toLowerCase().replace(/^@/, '');
  if (!q) return [];
  const all = Object.values(DB.users);
  if (/^\d+$/.test(q) && DB.users[q]) return [DB.users[q]];
  return all
    .filter((u) => String(u.id) === q || (u.username || '').toLowerCase() === q || (u.name || '').toLowerCase().includes(q) || (u.username || '').toLowerCase().includes(q))
    .sort((a, b) => (b.last || 0) - (a.last || 0))
    .slice(0, PER_PAGE);
}

// ----- guruhlar -----
function viewGroups(page) {
  const list = Object.values(DB.chats).sort((a, b) => (b.active ? 1 : 0) - (a.active ? 1 : 0) || (b.last || 0) - (a.last || 0));
  const p = paginate(list, page);
  const rows = p.items.map((c) => [Markup.button.callback(short(`${c.active ? '🏘' : '🚫'} ${c.title || c.id} · 🎮${c.games || 0}`, 48), `adm_gi_${c.id}`)]);
  rows.push(navRow('adm_g_', p));
  rows.push([Markup.button.callback('⬅️ Menyu', 'adm_menu'), Markup.button.callback('🔄 Yangilash', `adm_g_${p.page}`)]);
  const active = list.filter((c) => c.active).length;
  const text =
    `🏘 <b>Guruhlar</b>: faol <b>${active}</b>, jami ${list.length}\n\n` +
    (list.length ? `Guruhni bosing: a'zolar soni, kirish havolasi va boshqaruv tugmalari chiqadi.\n🚫 - bot chiqib ketgan guruh. 🎮 - o'yinlar soni.` : `Hali hech qaysi guruhda ishlatilmagan.`);
  return { text, kb: Markup.inlineKeyboard(rows) };
}
const isGone = (e) => !!(e && e.response && (e.response.error_code === 400 || e.response.error_code === 403));
async function viewGroup(id) {
  const c = DB.chats[id];
  const back = [Markup.button.callback('⬅️ Guruhlar', 'adm_g_0')];
  if (!c) return { text: 'Guruh topilmadi.', kb: Markup.inlineKeyboard([back]) };
  let info = null;
  let offline = false;
  try {
    info = await bot.telegram.getChat(id);
  } catch (e) {
    if (isGone(e)) {
      c.active = false;
      saveSoon();
    } else {
      offline = true;
    }
  }
  let members = null;
  let botStatus = null;
  let canInvite = false;
  let link = '';
  if (info) {
    c.title = info.title || c.title;
    c.active = true;
    members = await memberCount(id);
    try {
      const m = await bot.telegram.getChatMember(id, await botUserId());
      botStatus = m.status;
      canInvite = m.status === 'administrator' && m.can_invite_users !== false;
    } catch (e) {}
    link = await ensureChatLink({ id, username: info.username }, false);
  } else if (c.link) {
    link = c.link;
  }
  const g = games[chatGame[id]];
  const live = g && !g.finished ? g : null;
  const adminLine =
    botStatus === 'administrator'
      ? canInvite
        ? '✅ admin (havola yarata oladi)'
        : '⚠️ admin, lekin "havola orqali taklif qilish" huquqi yo\'q'
      : botStatus
        ? '⚪ oddiy a\'zo (havola uchun admin qilish kerak)'
        : '❓ aniqlanmadi';
  const text =
    `🏘 <b>${esc(c.title || id)}</b>\n` +
    `🆔 <code>${id}</code>${info && info.username ? ' @' + esc(info.username) : ''}\n\n` +
    (info
      ? `👥 A'zolar: <b>${members == null ? '?' : members}</b>\n🤖 Botning huquqi: ${adminLine}\n`
      : offline
        ? `⚠️ Telegram javob bermadi, keyinroq "Yangilash" ni bosing.\n`
        : `🚫 Bot bu guruhda yo'q (chiqarilgan yoki guruh yopilgan).\n`) +
    (link ? `🔗 Havola: ${link}\n` : info ? `🔗 Havola yo'q: botni guruhda admin qiling ("havola orqali taklif qilish" huquqi bilan).\n` : '') +
    `\n🎮 O'yinlar: <b>${c.games || 0}</b>\n` +
    `📅 Qo'shilgan: ${c.first ? fmtTime(c.first) : '-'} | oxirgi: ${c.last ? fmtTime(c.last) : '-'}\n` +
    (live ? `▶️ Hozirgi o'yin: <b>${esc(live.code)}</b>, ${live.players.length} kishi, raund ${live.round}` : `▶️ Hozirgi o'yin: yo'q`);
  const rows = [];
  if (link && /^https?:\/\//.test(link)) rows.push([Markup.button.url('🚪 Guruhga kirish', link)]);
  if (info) {
    const r = [Markup.button.callback('📩 Guruhga xabar', `adm_m_g_${id}`)];
    if (botStatus === 'administrator' && !info.username) r.push(Markup.button.callback('🔗 Yangi havola', `adm_gn_${id}`));
    rows.push(r);
    const r2 = [];
    if (live) r2.push(Markup.button.callback('🛑 O\'yinni to\'xtatish', `adm_gs_${id}`));
    r2.push(Markup.button.callback('🚪 Guruhdan chiqish', `adm_gl_${id}`));
    rows.push(r2);
  }
  rows.push([Markup.button.callback('⬅️ Guruhlar', 'adm_g_0'), Markup.button.callback('🔄 Yangilash', `adm_gi_${id}`)]);
  return { text, kb: Markup.inlineKeyboard(rows) };
}
function viewGroupLeave(id) {
  const c = DB.chats[id];
  return {
    text: `🚪 <b>${esc((c && c.title) || id)}</b> guruhidan chiqaymi?\n\nBot guruhdan chiqadi va u yerdagi o'yin to'xtatiladi. Qaytadan kirish uchun guruh a'zolari botni yana qo'shishi kerak.`,
    kb: Markup.inlineKeyboard([[Markup.button.callback('✅ Ha, chiqish', `adm_gy_${id}`), Markup.button.callback('❌ Yo\'q', `adm_gi_${id}`)]])
  };
}

// ----- o'yinlar va xabar yuborish -----
function viewLive() {
  const live = Object.values(games).filter((g) => !g.finished);
  const PH = { lobby: 'xona ochiq', reveal: 'karta ochish', summary: 'natija', discuss: 'muhokama', vote: 'ovoz berish', between: 'raund oralig\'i' };
  const body = live.length
    ? live
        .map((g) => {
          const c = DB.chats[g.chatId];
          return `• <b>${esc(g.code)}</b> | ${esc((c && c.title) || g.chatId)} | ${PH[g.phase] || g.phase} | raund ${g.round} | ${g.players.length} kishi`;
        })
        .join('\n')
    : 'Hozir o\'ynalayotgan o\'yin yo\'q.';
  const rows = live.slice(0, 8).map((g) => [Markup.button.callback(`🛑 ${g.code} ni to'xtatish`, `adm_stop_${g.code}`)]);
  rows.push([Markup.button.callback('⬅️ Menyu', 'adm_menu'), Markup.button.callback('🔄 Yangilash', 'adm_live')]);
  return { text: `🎮 <b>Hozirgi o'yinlar</b>\n\n${body}`, kb: Markup.inlineKeyboard(rows) };
}
function viewBroadcast() {
  const n = broadcastTargets().length;
  return {
    text: `📢 <b>Xabar yuborish</b>\n\nBotga start bosgan <b>${n}</b> kishiga xabar yuboriladi (taqiqlanganlarga yuborilmaydi).\n\nBuyruq bilan yozing:\n<code>/xabar Salom! Yangi o'yin qo'shildi 🎉</code>\n\nAvval ko'rib chiqish chiqadi, "Yuborish" tugmasini bosgandan keyingina ketadi.\n\nBitta odamga yoki bitta guruhga yozish uchun uning kartochkasidagi "Xabar" tugmasidan foydalaning.`,
    kb: backKb('bc')
  };
}

// ----- sozlamalar -----
const SETTING_HELP = {
  minPlayers: "O'yin boshlanishi uchun eng kam o'yinchi",
  maxPlayers: "Xonaga qo'shila oladigan eng ko'p o'yinchi",
  reveal: 'Har bir karta ochish uchun vaqt',
  discuss1: '1-kartadan keyingi muhokama',
  discuss2: '2-kartadan keyingi muhokama',
  vote: 'Ovoz berish vaqti',
  revote: "Ovozlar teng bo'lsa, qayta ovoz vaqti",
  between: "Raundlar orasidagi tanaffus",
  kickGrace: "Karta ochish tugagach, ochmaganga ogohlantirishdan keyingi oxirgi imkoniyat"
};
const settingRow = (d) => [
  Markup.button.callback('➖', `adm_s_${d.key}_d`),
  Markup.button.callback(short(`${d.btn || d.label}: ${getSetting(d.key)}`, 26), 'adm_noop'),
  Markup.button.callback('➕', `adm_s_${d.key}_u`)
];
function viewSettings(section) {
  const s = ensureSettings();
  const sec = SETTING_SECTIONS.find((x) => x.id === section);
  if (!sec) {
    const rows = SETTING_SECTIONS.map((x) => [Markup.button.callback(x.title, `adm_ss_${x.id}`)]);
    rows.push([Markup.button.callback('♻️ Hammasini asl holiga', 'adm_s_reset'), Markup.button.callback('⬅️ Menyu', 'adm_menu')]);
    const sum =
      `👥 O'yinchi: <b>${getSetting('minPlayers')}–${getSetting('maxPlayers')}</b> kishi\n` +
      `⏱ Karta ${getSetting('reveal')} s · muhokama ${getSetting('discuss1')}/${getSetting('discuss2')} s · ovoz ${getSetting('vote')} s\n` +
      `🚪 Karta ochmaganni chiqarish: <b>${s.kickAfk ? 'yoqilgan' : "o'chiq"}</b> (kutish ${getSetting('kickGrace')} s)\n` +
      `🛠 Texnik ish: <b>${s.maintenance ? 'YOQILGAN' : "o'chiq"}</b>`;
    return { text: `⚙️ <b>Sozlamalar</b>\n\n${sum}\n\nQaysi bo'limni o'zgartirasiz?`, kb: Markup.inlineKeyboard(rows) };
  }
  const defs = sec.keys.map((k) => SETTING_DEFS.find((d) => d.key === k));
  const rows = [];
  let help = '';
  defs.forEach((d) => {
    rows.push(settingRow(d));
    if (d.presets) rows.push(d.presets.map((v) => Markup.button.callback(`${getSetting(d.key) === v ? '• ' : ''}${v}`, `adm_sv_${d.key}_${v}`)));
    help += `• <b>${d.label}</b> (${getSetting(d.key)} ${d.unit}, asl: ${ENV_DEFAULTS[d.key]}): ${SETTING_HELP[d.key]}\n`;
  });
  const tdefs = sec.toggles.map((k) => TOGGLE_DEFS.find((t) => t.key === k));
  tdefs.forEach((t) => {
    rows.push([Markup.button.callback(`${s[t.key] ? '✅' : '⬜'} ${t.label}`, `adm_t_${t.key}`)]);
    help += `• <b>${t.label}</b>: ${s[t.key] ? 'YOQILGAN' : "o'chiq"}\n`;
  });
  let warn = '';
  if (sec.id === 'players' && getSetting('maxPlayers') > POOL_MIN) {
    warn = `\n⚠️ ${POOL_MIN} tadan ko'p o'yinchida ba'zi kartalar takrorlanishi mumkin.`;
  }
  rows.push([Markup.button.callback('⬅️ Sozlamalar', 'adm_set'), Markup.button.callback('🏠 Menyu', 'adm_menu')]);
  return {
    text: `${sec.title}\n\n${help}${warn}\n➖ ➕ qiymatni o'zgartiradi. Yangi qiymat keyingi bosqichdan kuchga kiradi va saqlanib qoladi.`,
    kb: Markup.inlineKeyboard(rows)
  };
}

const VIEWS = {
  stats: viewStats,
  active: () => viewUsers('active', 0),
  new: () => viewUsers('new', 0),
  chats: () => viewGroups(0),
  live: viewLive,
  bc: viewBroadcast,
  set: viewSettings
};
const viewNew = VIEWS.new;
const viewActive = VIEWS.active;
const viewChats = VIEWS.chats;

function safeError(e) {
  return String(e?.message || e).replaceAll(TOKEN || 'no-token', '[hidden]').replace(/https?:\/\/[^\s]+/g, '[url]');
}
// Faqat takrorlash xavfsiz bo‘lgan tahrir va callback javoblari.
async function retryEdit(run) {
  try { return await run(); }
  catch (e) {
    if (!(e?.name === 'FetchError' || e?.response?.error_code >= 500 ||
      ['ECONNRESET', 'ETIMEDOUT', 'EAI_AGAIN', 'EPIPE'].includes(e?.code))) throw e;
    await new Promise(resolve => setTimeout(resolve, 350));
    return run();
  }
}
async function showView(ctx, v) {
  v = await v;
  const extra = Object.assign({ parse_mode: 'HTML', disable_web_page_preview: true }, v.kb);
  try {
    await retryEdit(() => ctx.editMessageText(v.text, extra));
  } catch (e) {
    if (!/not modified/i.test(e.message || '')) throw e;
  }
}
async function sendView(ctx, v) {
  v = await v;
  await ctx.reply(v.text, Object.assign({ parse_mode: 'HTML', disable_web_page_preview: true }, v.kb));
}

// --- buyruqlar ---
bot.command('id', (ctx) => ctx.reply(`Sizning Telegram ID'ingiz: ${ctx.from.id}`));

bot.command('admin', async (ctx) => {
  if (ctx.chat.type !== 'private') return;
  if (!ADMIN_ID) {
    return ctx.reply(
      `Boshqaruv paneli hali sozlanmagan.\n\nSizning Telegram ID'ingiz: ${ctx.from.id}\n\nRender → Environment → ADMIN_ID nomi bilan shu raqamni qo'shing va saqlang.`
    );
  }
  if (!isAdmin(ctx)) return ctx.reply('Bu buyruq faqat bot egasi uchun.');
  await ctx.reply('⌨️ Boshqaruv tugmalari pastda doim turadi 👇', adminKeyboard());
  await ctx.reply(MENU_TEXT, menuKb());
});

// pastda doim turadigan tugmalar (faqat bot egasida)
const ADMIN_BTNS = {
  '📊 Statistika': () => viewStats(),
  '🏘 Guruhlar': () => viewGroups(0),
  '👥 Foydalanuvchilar': () => viewUsers('all', 0),
  "🎮 O'yinlar": () => viewLive(),
  '📢 Xabar yuborish': () => viewBroadcast(),
  '⚙️ Sozlamalar': () => viewSettings()
};
const adminKeyboard = () =>
  Markup.keyboard([
    ['📊 Statistika', '🏘 Guruhlar'],
    ['👥 Foydalanuvchilar', "🎮 O'yinlar"],
    ['📢 Xabar yuborish', '⚙️ Sozlamalar']
  ])
    .resize()
    .persistent();
bot.hears(Object.keys(ADMIN_BTNS), async (ctx, next) => {
  if (ctx.chat.type !== 'private' || !isAdmin(ctx)) return next();
  adminInput = null; // tugma bosilsa, kutilayotgan "xabar yozish" bekor bo'ladi
  await sendView(ctx, ADMIN_BTNS[ctx.message.text]());
});

// admin tugmalari uchun umumiy o'ram: faqat bot egasi bosa oladi, xatolar botni yiqitmaydi
function adminAction(re, fn) {
  bot.action(re, async (ctx) => {
    if (!isAdmin(ctx)) return ctx.answerCbQuery('Faqat bot egasi uchun.', { show_alert: true });
    const answer = ctx.answerCbQuery.bind(ctx);
    ctx.answerCbQuery = (...args) => retryEdit(() => answer(...args));
    try {
      await fn(ctx);
    } catch (e) {
      console.log('admin xatosi:', safeError(e));
      try {
        await ctx.answerCbQuery('Aloqa uzildi. Panelni qayta ochib, natijani tekshiring.', { show_alert: true });
      } catch (_) {}
    }
  });
}
const idOf = (ctx) => Number(ctx.match[1]);

adminAction(/^adm_(stats|active|new|chats|live|bc|set)$/, async (ctx) => {
  await ctx.answerCbQuery();
  await showView(ctx, VIEWS[ctx.match[1]]());
});
adminAction('adm_noop', (ctx) => ctx.answerCbQuery());
adminAction('adm_menu', async (ctx) => {
  await ctx.answerCbQuery();
  try {
    await ctx.editMessageText(MENU_TEXT, menuKb());
  } catch (e) {}
});
adminAction(/^adm_stop_([A-Z0-9]+)$/, async (ctx) => {
  const g = games[ctx.match[1]];
  if (g && !g.finished) {
    closeGame(g);
    say(g.chatId, '🛑 O\'yin bot egasi tomonidan to\'xtatildi. Yangi o\'yin uchun /bunker yozing.');
    await ctx.answerCbQuery('To\'xtatildi');
  } else {
    await ctx.answerCbQuery('Bu o\'yin allaqachon tugagan.');
  }
  await showView(ctx, viewLive());
});

// ----- guruhlar -----
adminAction(/^adm_g_(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  await showView(ctx, viewGroups(ctx.match[1]));
});
adminAction(/^adm_gi_(-?\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  await showView(ctx, viewGroup(idOf(ctx)));
});
adminAction(/^adm_gn_(-?\d+)$/, async (ctx) => {
  const id = idOf(ctx);
  let info;
  try {
    info = await bot.telegram.getChat(id);
  } catch (e) {
    return ctx.answerCbQuery('Guruhga ulanib bo\'lmadi: ' + short(safeError(e), 120), { show_alert: true });
  }
  const link = await ensureChatLink({ id, username: info.username }, true);
  await ctx.answerCbQuery(link ? 'Yangi havola olindi' : 'Havola yaratib bo\'lmadi: bot admin emas yoki huquqi yo\'q', { show_alert: !link });
  await showView(ctx, viewGroup(id));
});
adminAction(/^adm_gl_(-?\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  await showView(ctx, viewGroupLeave(idOf(ctx)));
});
adminAction(/^adm_gy_(-?\d+)$/, async (ctx) => {
  const id = idOf(ctx);
  try {
    await bot.telegram.leaveChat(id);
  } catch (e) {
    return ctx.answerCbQuery('Chiqib bo\'lmadi: ' + short(safeError(e), 120), { show_alert: true });
  }
  const c = DB.chats[id];
  if (c) c.active = false;
  const g = games[chatGame[id]];
  if (g && !g.finished) closeGame(g);
  saveSoon();
  await ctx.answerCbQuery('Guruhdan chiqildi');
  await showView(ctx, viewGroups(0));
});
adminAction(/^adm_gs_(-?\d+)$/, async (ctx) => {
  const id = idOf(ctx);
  const g = games[chatGame[id]];
  if (g && !g.finished) {
    closeGame(g);
    say(id, '🛑 O\'yin bot egasi tomonidan to\'xtatildi. Yangi o\'yin uchun /bunker yozing.');
    await ctx.answerCbQuery('To\'xtatildi');
  } else {
    await ctx.answerCbQuery('Bu guruhda faol o\'yin yo\'q.');
  }
  await showView(ctx, viewGroup(id));
});

// ----- foydalanuvchilar -----
adminAction(/^adm_u_(all|new|active|banned)_(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  await showView(ctx, viewUsers(ctx.match[1], ctx.match[2]));
});
adminAction(/^adm_ui_(\d+)$/, async (ctx) => {
  await ctx.answerCbQuery();
  await showView(ctx, viewUser(idOf(ctx)));
});
adminAction(/^adm_ub_(\d+)$/, async (ctx) => {
  const id = idOf(ctx);
  const u = DB.users[id];
  if (!u) return ctx.answerCbQuery('Foydalanuvchi topilmadi.', { show_alert: true });
  if (id === ADMIN_ID) return ctx.answerCbQuery('Bot egasini taqiqlab bo\'lmaydi.', { show_alert: true });
  u.banned = true;
  saveSoon();
  await ctx.answerCbQuery('Taqiqlandi');
  await showView(ctx, viewUser(id));
});
adminAction(/^adm_uu_(\d+)$/, async (ctx) => {
  const id = idOf(ctx);
  const u = DB.users[id];
  if (!u) return ctx.answerCbQuery('Foydalanuvchi topilmadi.', { show_alert: true });
  u.banned = false;
  saveSoon();
  await ctx.answerCbQuery('Taqiq olib tashlandi');
  await showView(ctx, viewUser(id));
});
bot.command('odam', async (ctx) => {
  if (ctx.chat.type !== 'private' || !isAdmin(ctx)) return;
  const q = ctx.message.text.replace(/^\/odam(@\w+)?\s*/i, '').trim();
  if (!q) return ctx.reply('Kimni qidiramiz? Masalan:\n/odam Ali\n/odam @username\n/odam 123456789');
  const found = findUsers(q);
  if (!found.length) return ctx.reply('Hech kim topilmadi.');
  if (found.length === 1) return sendView(ctx, viewUser(found[0].id));
  const rows = found.map((u) => [Markup.button.callback(userLabel(u), `adm_ui_${u.id}`)]);
  rows.push([Markup.button.callback('⬅️ Menyu', 'adm_menu')]);
  await ctx.reply(`🔎 Topildi: ${found.length} ta`, Markup.inlineKeyboard(rows));
});

// ----- bitta odamga yoki bitta guruhga xabar -----
adminAction(/^adm_m_(g|u)_(-?\d+)$/, async (ctx) => {
  const isG = ctx.match[1] === 'g';
  const id = Number(ctx.match[2]);
  const rec = isG ? DB.chats[id] : DB.users[id];
  const label = isG ? (rec && rec.title) || String(id) : (rec && rec.name) || String(id);
  adminInput = { id, label, isG };
  pendingDirect = null;
  await ctx.answerCbQuery();
  await showView(ctx, {
    text: `✍️ <b>${esc(label)}</b> ga yuboriladigan xabarni shu yerga yozing.`,
    kb: Markup.inlineKeyboard([[Markup.button.callback('❌ Bekor qilish', 'adm_mcancel')]])
  });
});
adminAction('adm_mcancel', async (ctx) => {
  adminInput = null;
  pendingDirect = null;
  await ctx.answerCbQuery('Bekor qilindi');
  try {
    await ctx.editMessageText('❌ Xabar yuborish bekor qilindi.');
  } catch (e) {}
});
adminAction('adm_mgo', async (ctx) => {
  const d = pendingDirect;
  if (!d) return ctx.answerCbQuery('Yuboriladigan xabar yo\'q.', { show_alert: true });
  pendingDirect = null;
  let res;
  try {
    await bot.telegram.sendMessage(d.id, d.text);
    res = `✅ Yuborildi: ${d.label}`;
    await ctx.answerCbQuery('Yuborildi');
  } catch (e) {
    if (!d.isG && e && e.response && e.response.error_code === 403 && DB.users[d.id]) {
      DB.users[d.id].blocked = true;
      saveSoon();
    }
    res = `❌ Yuborilmadi (${d.label}): ${short(e.message, 200)}`;
    await ctx.answerCbQuery('Yuborilmadi', { show_alert: true });
  }
  try {
    await ctx.editMessageText(res);
  } catch (e) {}
});

// ----- sozlamalar -----
adminAction(/^adm_ss_(players|time|kick|bot)$/, async (ctx) => {
  await ctx.answerCbQuery();
  await showView(ctx, viewSettings(ctx.match[1]));
});
// eng kam o'yinchi eng ko'pidan oshmasligi, eng ko'pi esa eng kamidan kam bo'lmasligi uchun chegaralar
function limitsOf(d) {
  let lo = d.min;
  let hi = d.max;
  if (d.key === 'minPlayers') hi = Math.min(hi, getSetting('maxPlayers'));
  if (d.key === 'maxPlayers') lo = Math.max(lo, getSetting('minPlayers'));
  return { lo, hi };
}
function setSettingValue(d, next) {
  ensureSettings().values[d.key] = next;
  applySettings();
  saveSoon();
}
adminAction(new RegExp(`^adm_s_(${SETTING_DEFS.map((d) => d.key).join('|')})_(d|u)$`), async (ctx) => {
  const d = SETTING_DEFS.find((x) => x.key === ctx.match[1]);
  const up = ctx.match[2] === 'u';
  const cur = getSetting(d.key);
  const { lo, hi } = limitsOf(d);
  const next = Math.min(hi, Math.max(lo, cur + (up ? d.step : -d.step)));
  if (next === cur) return ctx.answerCbQuery(`Chegara: ${up ? 'eng ko\'pi' : 'eng kami'} ${cur} ${d.unit}`);
  setSettingValue(d, next);
  await ctx.answerCbQuery(`${d.label}: ${next} ${d.unit}`);
  await showView(ctx, viewSettings(sectionOf(d.key).id));
});
adminAction(/^adm_sv_(\w+)_(\d+)$/, async (ctx) => {
  const d = SETTING_DEFS.find((x) => x.key === ctx.match[1] && x.presets);
  const v = Number(ctx.match[2]);
  if (!d || !d.presets.includes(v)) return ctx.answerCbQuery();
  if (v < limitsOf(d).lo) return ctx.answerCbQuery("Eng kam o'yinchi sonidan kam bo'lmaydi", { show_alert: true });
  setSettingValue(d, v);
  await ctx.answerCbQuery(`${d.label}: ${v} ${d.unit}`);
  await showView(ctx, viewSettings(sectionOf(d.key).id));
});
adminAction('adm_s_reset', async (ctx) => {
  ensureSettings().values = {};
  applySettings();
  saveSoon();
  await ctx.answerCbQuery('Asl holiga qaytarildi');
  await showView(ctx, viewSettings());
});
adminAction(new RegExp(`^adm_t_(${TOGGLE_DEFS.map((t) => t.key).join('|')})$`), async (ctx) => {
  const s = ensureSettings();
  const key = ctx.match[1];
  s[key] = !s[key];
  saveSoon();
  await ctx.answerCbQuery(s[key] ? 'Yoqildi' : 'O\'chirildi');
  await showView(ctx, viewSettings(sectionOf(key).id));
});

// ----- hammaga xabar -----
bot.command('xabar', async (ctx) => {
  if (ctx.chat.type !== 'private' || !isAdmin(ctx)) return;
  const text = ctx.message.text.replace(/^\/xabar(@\w+)?\s*/i, '').trim();
  if (!text) return ctx.reply('Xabar matnini buyruq bilan birga yozing:\n/xabar Salom! Yangi o\'yin qo\'shildi 🎉');
  pendingBroadcast = text;
  await ctx.reply(
    `📢 Quyidagi xabar ${broadcastTargets().length} kishiga yuboriladi:\n\n${text}`,
    Markup.inlineKeyboard([[Markup.button.callback('✅ Yuborish', 'adm_bc_go'), Markup.button.callback('❌ Bekor qilish', 'adm_bc_cancel')]])
  );
});
adminAction('adm_bc_cancel', async (ctx) => {
  pendingBroadcast = '';
  await ctx.answerCbQuery('Bekor qilindi');
  try {
    await ctx.editMessageText('❌ Xabar yuborish bekor qilindi.');
  } catch (e) {}
});
adminAction('adm_bc_go', async (ctx) => {
  if (!pendingBroadcast) return ctx.answerCbQuery('Yuboriladigan xabar yo\'q.', { show_alert: true });
  if (broadcasting) return ctx.answerCbQuery('Yuborish davom etmoqda.', { show_alert: true });
  await ctx.answerCbQuery('Yuborish boshlandi...');
  try {
    await ctx.editMessageText('⏳ Xabar yuborilmoqda...');
  } catch (e) {}
  const text = pendingBroadcast;
  pendingBroadcast = '';
  broadcasting = true;
  let ok = 0;
  let fail = 0;
  try {
    for (const u of broadcastTargets()) {
      try {
        await lowPriority(() => bot.telegram.sendMessage(u.id, text));
        ok++;
      } catch (e) {
        fail++;
        if (e && e.response && e.response.error_code === 403) u.blocked = true;
      }
      await new Promise((r) => setTimeout(r, BROADCAST_DELAY_MS));
    }
  } finally {
    broadcasting = false;
    saveSoon();
  }
  await notifyAdmin(`📢 Xabar yuborildi.\n✅ Yetib bordi: <b>${ok}</b>\n❌ Yetmadi: <b>${fail}</b>`);
});

// bot guruhdan chiqarilsa yoki foydalanuvchi botni bloklasa
bot.on('my_chat_member', async (ctx) => {
  try {
    const st = ctx.myChatMember.new_chat_member.status;
    const gone = st === 'kicked' || st === 'left';
    if (ctx.chat.type === 'private') {
      const u = DB.users[ctx.from.id];
      if (u) u.blocked = gone;
    } else if (gone) {
      const c = DB.chats[ctx.chat.id];
      if (c) c.active = false;
      const g = games[chatGame[ctx.chat.id]];
      if (g && !g.finished) closeGame(g);
    } else {
      // bot guruhga qo'shildi yoki admin qilindi -> egaga guruh haqida xabar
      const old = ctx.myChatMember.old_chat_member.status;
      const wasIn = old === 'member' || old === 'administrator' || old === 'creator';
      const promoted = old !== 'administrator' && st === 'administrator';
      trackChat(ctx.chat); // o'rtadagi "yangi guruh" xabari takrorlanmasligi uchun
      if ((!wasIn || promoted) && ensureSettings().notifyGroups) {
        const head = wasIn ? '⭐ Bot guruhda admin qilindi' : '➕ Bot yangi guruhga qo\'shildi';
        const adder = ctx.from ? `\nQo'shgan: ${userLink(ctx.from)}` : '';
        notifyAdmin(head + adder + (await chatInfoHtml(ctx.chat)));
      }
    }
    saveSoon();
  } catch (e) {
    console.log('my_chat_member xatosi:', safeError(e));
  }
});


// ---------- MA'LUMOTLAR ----------
// Kartalar cards.js da: har kategoriyada 30 tadan variant (30 o'yinchigacha takrorlanmaydi)
const { JOBS, HEALTH, TRAITS, HOBBIES, BAGGAGE, SECRETS, AGES, POWERS, POWER_MECH, clash, clashes } = require('./cards');
const OUT_IMAGES = 3; // assets/out_0..out_2
const DISASTERS = [
  "Yadro urushi: tashqarida zaharli nur, 5 yil yashash kerak",
  "Zombi kasalligi: shaharlar vayron bo'ldi",
  "Osmondan tosh yog'di: quyosh bir necha yil ko'rinmaydi",
  "Katta toshqin: quruqlik deyarli qolmadi",
  "O'lat kasalligi: yer yuzi aholisining ko'pchiligi nobud bo'ldi",
  "Vulqon otildi: osmonni kul qopladi, qattiq sovuq boshlandi"
];

// Fisher-Yates: har bir tartib teng ehtimollik bilan chiqadi (sort(() => random - 0.5) tekis emas)
function shuffle(arr) {
  const r = arr.slice();
  for (let i = r.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [r[i], r[j]] = [r[j], r[i]];
  }
  return r;
}
function drawer(arr) {
  let pool = [];
  return () => {
    if (!pool.length) pool = shuffle(arr);
    return pool.pop();
  };
}
function makeDraws() {
  return {
    job: drawer(JOBS), health: drawer(HEALTH), trait: drawer(TRAITS),
    hobby: drawer(HOBBIES), baggage: drawer(BAGGAGE), secret: drawer(SECRETS),
    age: drawer(AGES), power: drawer(POWERS)
  };
}

const POOL_MIN = Math.min(JOBS.length, HEALTH.length, TRAITS.length, HOBBIES.length, BAGGAGE.length, SECRETS.length, AGES.length, POWERS.length);
// almashtirish (swap) mumkin bo'lgan kartalar va ularning ro'yxatlari
const POOLS = { job: JOBS, health: HEALTH, trait: TRAITS, hobby: HOBBIES, baggage: BAGGAGE, secret: SECRETS };

const ATTRS = [
  { key: 'job', icon: '👷', label: 'Kasb' },
  { key: 'age', icon: '🎂', label: 'Yosh' },
  { key: 'sex', icon: '👫', label: 'Jins' },
  { key: 'health', icon: '❤️', label: 'Sog\'liq' },
  { key: 'trait', icon: '🧠', label: 'Xarakter' },
  { key: 'hobby', icon: '🎯', label: 'Hobbi' },
  { key: 'baggage', icon: '🧳', label: 'Bagaj' },
  { key: 'secret', icon: '🤫', label: 'Sir' },
  { key: 'power', icon: '⚡', label: 'Imkoniyat' }
];

const pick = (arr) => arr[Math.floor(Math.random() * arr.length)];
const makeCode = () => Math.random().toString(36).slice(2, 7).toUpperCase().padEnd(5, 'X');
const attrOf = (k) => ATTRS.find((a) => a.key === k);

// Bir kartadagi mantiqsiz juftliklarni tuzatadi ("Jarroh" + "Bir qo'li ishlamaydi" kabi, cards.js dagi CLASHES).
// Avval boshqa o'yinchi bilan o'sha xususiyatni almashtiradi (qiymatlar takrorlanmaydi), bo'lmasa hech kimda yo'q qiymat oladi.
function fixClashes(players) {
  const keys = Object.keys(POOLS);
  const cnt = (p) => clashes(p.card).length;
  for (let guard = 0; guard < 500; guard++) {
    const p = players.find((x) => cnt(x) > 0);
    if (!p) return true;
    const before = cnt(p);
    // mantiqsiz juftlikdagi almashtirsa bo'ladigan xususiyatlar (yosh almashtirilmaydi: jins unga bog'liq)
    const pair = [...new Set([].concat(...clashes(p.card)))].filter((k) => POOLS[k]);
    let fixed = false;
    // har bir almashtirish mantiqsizliklar sonini KAMAYTIRADI, boshqa o'yinchiga yangisini qo'shmaydi
    for (const key of shuffle(pair.length ? pair : keys)) {
      for (const q of shuffle(players.filter((x) => x !== p))) {
        const qBefore = cnt(q);
        const a = p.card[key];
        p.card[key] = q.card[key];
        q.card[key] = a;
        if (cnt(p) < before && cnt(q) <= qBefore) { fixed = true; break; }
        q.card[key] = p.card[key];
        p.card[key] = a;
      }
      if (fixed) break;
      for (const v of shuffle(POOLS[key].filter((v) => !players.some((x) => x.card[key] === v)))) {
        const a = p.card[key];
        p.card[key] = v;
        if (cnt(p) < before) { fixed = true; break; }
        p.card[key] = a;
      }
      if (fixed) break;
    }
    if (!fixed) return false; // juda kam ehtimol: o'yin to'xtamasin
  }
  return false;
}
const attrLine = (card, a) => `${a.icon} ${a.label}: ${card[a.key]}`;

// Ism xabarda o'qishga qulay bo'lishi uchun: bezakli shrift harflari (𝘾𝙡𝙖𝙨𝙨𝙞𝙘) oddiy harfga o'tadi,
// ortiqcha bo'shliq olib tashlanadi, juda uzun ism qisqartiriladi. O'yinchining haqiqiy ismi o'zgarmaydi.
function shortName(s, max) {
  const limit = max || 18;
  const t = String(s == null ? '' : s).normalize('NFKC').replace(/\s+/g, ' ').trim() || 'Nomalum';
  const chars = Array.from(t);
  return chars.length > limit ? chars.slice(0, limit - 1).join('').trimEnd() + '…' : t;
}

function makeCard(draws) {
  const d = draws || makeDraws();
  const age = d.age();
  const ageNum = parseInt(age, 10);
  const female = Math.random() < 0.5;
  const sex = female ? (ageNum < 30 ? 'Qiz' : 'Ayol') : 'Erkak';
  return {
    job: d.job(),
    age,
    sex,
    health: d.health(),
    trait: d.trait(),
    hobby: d.hobby(),
    baggage: d.baggage(),
    secret: d.secret(),
    power: d.power()
  };
}

// ---------- TELEGRAM YORDAMCHILARI ----------
async function say(chatId, text, extra) {
  // Telegram limiti 4096 belgi: uzun xabarni bo'laklarga ajratamiz
  const parts = [];
  let rest = String(text);
  while (rest.length > 3800) {
    let cut = rest.lastIndexOf('\n\n', 3800);
    if (cut < 1000) cut = rest.lastIndexOf('\n', 3800);
    if (cut < 1000) cut = 3800;
    parts.push(rest.slice(0, cut));
    rest = rest.slice(cut).replace(/^\n+/, '');
  }
  parts.push(rest);
  let last = null;
  for (let i = 0; i < parts.length; i++) {
    // bo'laklarga bo'linsa ham HTML belgilash hamma bo'lakda ishlashi kerak (aks holda <b> yozuvi ko'rinib qoladi)
    const partExtra = i === parts.length - 1 ? extra : extra && extra.parse_mode ? { parse_mode: extra.parse_mode, disable_web_page_preview: true } : undefined;
    try {
      last = await bot.telegram.sendMessage(chatId, parts[i], partExtra);
    } catch (e) {
      console.log('send xato:', safeError(e));
      // HTML belgilash Telegram'ga yoqmasa xabar yo'qolmasin: belgilarsiz oddiy matn qilib qayta yuboriladi
      if (partExtra && partExtra.parse_mode && /parse entities|can't find end/i.test(String((e && e.message) || ''))) {
        const plain = parts[i].replace(/<[^>]+>/g, '').replace(/&lt;/g, '<').replace(/&gt;/g, '>').replace(/&amp;/g, '&');
        try {
          last = await bot.telegram.sendMessage(chatId, plain);
        } catch (e2) {
          console.log('send xato (oddiy matn):', safeError(e2));
        }
      }
    }
  }
  return last;
}
async function edit(chatId, msgId, text, extra) {
  try {
    await bot.telegram.editMessageText(chatId, msgId, undefined, text, extra);
  } catch (e) {}
}

// ---------- RASMLAR ----------
// assets/ papkasidagi rasmlar to'g'ridan-to'g'ri fayldan yuboriladi (internet manzili kerak emas).
// Birinchi yuborishdan keyin Telegram bergan file_id eslab qolinadi: keyingi safar qayta yuklanmaydi.
const ASSET_DIR = path.join(__dirname, 'assets');
const photoIds = {};
const PHOTO_CAPTION_MAX = 1000; // Telegram limiti 1024 belgi
// Rasmlar o'chirilgan (yuborilishi tez-tez uzilib, o'yinni kechiktirgan). Qayta yoqish: PHOTOS=1
// Rasm bilan yuboradi; rasm o'chirilgan bo'lsa, bo'lmasa, juda uzun bo'lsa yoki yuborilmasa oddiy matn sifatida yuboradi (o'yin to'xtamaydi)
async function sayPhoto(chatId, name, caption, extra) {
  const file = path.join(ASSET_DIR, name + '.jpg');
  if (process.env.PHOTOS === '1' && caption.length <= PHOTO_CAPTION_MAX && fs.existsSync(file)) {
    let stream = null;
    try {
      let src = photoIds[name];
      if (!src) {
        stream = fs.createReadStream(file);
        src = { source: stream, filename: name + '.jpg' };
      }
      const m = await bot.telegram.sendPhoto(chatId, src, Object.assign({ caption }, extra));
      if (!photoIds[name] && m && m.photo && m.photo.length) photoIds[name] = m.photo[m.photo.length - 1].file_id;
      return m;
    } catch (e) {
      console.log('rasm yuborilmadi:', safeError(e));
      delete photoIds[name]; // file_id eskirgan bo'lishi mumkin: keyingi safar fayldan yuboriladi
      if (stream) stream.destroy();
    }
  }
  return say(chatId, caption, extra);
}

// ---------- O'YIN YORDAMCHILARI ----------
const alive = (g) => g.players.filter((p) => p.alive);
const findPlayer = (g, id) => g.players.find((p) => p.id === id);

// Taymer ichidagi xato butun botni yiqitmasligi uchun: har qanday xato faqat logga yoziladi
function later(ms, fn) {
  const t = setTimeout(() => {
    Promise.resolve()
      .then(fn)
      .catch((e) => console.log('taymer xatosi:', safeError(e)));
  }, ms);
  if (t && t.unref) t.unref();
  return t;
}

// "Hamma tayyor" bo'lganda 0,5 soniyadan keyin bosqichni yopish. Taymer FAQAT o'zi ochilgan bosqichga tegishli:
// bosqich almashgan bo'lsa (masalan, qayta ovoz boshlangan bo'lsa), eski taymer yangisini yopib yubormaydi.
function closeSoon(g, fn) {
  if (g.closingPhase === g.phaseId) return; // shu bosqich uchun allaqachon rejalashtirilgan
  g.closingPhase = g.phaseId;
  const id = g.phaseId;
  later(500, () => {
    if (g.finished || g.phaseId !== id) return;
    return fn(g);
  });
}

function newPhase(g, phase) {
  g.phase = phase;
  g.phaseId++;
  clearTimeout(g.timer);
  g.deadline = null;
  liveStopTimers(g);
  return g.phaseId;
}
function setTimer(g, sec, fn) {
  const id = g.phaseId;
  g.phaseSec = sec;
  g.deadline = Date.now() + sec * 1000;
  g.timer = setTimeout(() => {
    if (g.phaseId !== id || g.finished) return;
    Promise.resolve()
      .then(() => fn(g))
      .catch((e) => console.log('taymer xatosi:', safeError(e)));
  }, sec * 1000);
}
function closeGame(g) {
  g.finished = true;
  g.phase = 'ended';
  g.phaseId++;
  clearTimeout(g.timer);
  g.deadline = null;
  liveRetire(g);
}

// ---------- JONLI XABAR ----------
// Har bosqichda guruhda BITTA xabar turadi va o'zi yangilanadi: chat to'lib ketmaydi.
// Bosqich almashganda eski tugmalar yopilib, yangisi chatning pastiga chiqadi (signal ham boradi).
// Telegram guruhga tahrirlashni cheklaydi (daqiqasiga ~20 ta), shuning uchun yangilashlar siyraklashtiriladi.
const LIVE_MIN_EDIT_MS = Number(process.env.LIVE_MIN_EDIT_MS || 3500);
const LIVE_TICK_MS = Number(process.env.LIVE_TICK_MS || 10000);

const fmtLeft = (ms) => {
  const s = Math.max(0, Math.ceil(ms / 1000));
  return s >= 60 ? `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}` : `${s} s`;
};
// taymer chizig'i: 10 ta bo'lak, qolgan vaqtga mutanosib
function barLine(g) {
  if (!g.deadline) return '';
  const left = Math.max(0, g.deadline - Date.now());
  const total = Math.max(1, (g.phaseSec || 1) * 1000);
  const filled = Math.min(10, Math.max(0, Math.ceil((left / total) * 10)));
  return `⏳ ${'▓'.repeat(filled)}${'░'.repeat(10 - filled)} ${fmtLeft(left)}`;
}
// muhokamani erta tugatish uchun kerakli "tayyorman" soni: tiriklarning yarmidan ko'pi
const readyNeed = (g) => Math.floor(alive(g).length / 2) + 1;
const voteCounts = (g) => {
  const m = new Map();
  for (const t of g.votes.values()) m.set(t, (m.get(t) || 0) + 1);
  return m;
};

function liveRender(g) {
  if (!g || g.finished || !g.started || !g.disaster) return null;
  const head = `🛡 <b>BUNKER</b> · xona <code>${g.code}</code>\n☢️ ${esc(g.disaster)}\n🚪 Joy: <b>${g.capacity}</b> · 👥 Tirik: <b>${alive(g).length}</b> · 🔔 Raund <b>${g.round}</b>`;
  const bar = barLine(g);
  let body = '';
  let rows = [];
  if (g.phase === 'reveal') {
    const list = alive(g)
      .map((p) => `${g.roundRevealed && g.roundRevealed.has(p.id) ? '✅' : '⏳'} ${esc(p.name)}`)
      .join('\n');
    const done = alive(g).filter((p) => g.roundRevealed && g.roundRevealed.has(p.id)).length;
    const warn = g.revealGrace
      ? `\n\n⚠️ <b>Vaqt tugadi!</b> Ochmaganlar ${KICK_GRACE_SEC} soniyada ochmasa, o'yindan chiqariladi.`
      : '';
    body = `📂 <b>${g.step}-karta ochiladi</b>\nHar kim botdagi shaxsiy chatida bitta xususiyatini tanlab ochadi.\n\n${list}\n\nOchganlar: <b>${done}/${alive(g).length}</b>${warn}`;
    rows = [[Markup.button.url('🪪 Kartamni ochish', `https://t.me/${BOT_USERNAME}`)]];
  } else if (g.phase === 'discuss') {
    // 2-karta faqat ochiladigan karta qolgan bo'lsagina bor (afterDiscuss ham shunday hal qiladi)
    const first = g.step === 1 && !nothingToReveal(g);
    const k = g.ready ? g.ready.size : 0;
    const title = g.noReveal ? 'MUHOKAMA' : `MUHOKAMA · ${g.step}-kartadan keyin`;
    const next = first
      ? 'Keyin 2-karta ochiladi.'
      : nothingToReveal(g)
        ? 'Barcha kartalar ochildi. Muhokamadan keyin ovoz beramiz.'
        : 'Keyin ovoz berish boshlanadi.';
    body =
      `💬 <b>${title}</b>\nGuruhning ovozli chatida gaplashing: kim bunkerga loyiq emas? Kimning sirini fosh qilasiz?\n\n` +
      `${next}\n✅ Tayyor: <b>${k}/${alive(g).length}</b> (tugatish uchun <b>${readyNeed(g)}</b> kishi kerak)`;
    rows = [
      [Markup.button.callback(`✅ Tayyorman (${k}/${readyNeed(g)})`, `ready_${g.code}`)],
      [Markup.button.callback('⚡ Imkoniyatim', `pw_${g.code}`)],
      [Markup.button.callback(first ? '⏭ Xona egasi: 2-kartaga o\'tish' : '⏭ Xona egasi: ovozga o\'tish', `skip_${g.code}`)]
    ];
  } else if (g.phase === 'vote') {
    const counts = voteCounts(g);
    const who = voters(g)
      .map((p) => `${g.votes.has(p.id) ? '✅' : '⏳'} ${esc(p.name)}`)
      .join('  ');
    const title = g.revote
      ? `🔁 <b>QAYTA OVOZ</b>\nOvozlar teng bo'ldi. Faqat teng chiqqanlar o'rtasida ovoz beriladi.`
      : `🗳 <b>OVOZ BERISH</b>`;
    body = `${title}\n\nKimni bunkerdan haydaymiz? Tugmani bosing (o'zingizga ovoz bera olmaysiz, ovozni o'zgartirish mumkin).\n\nOvoz berdi: <b>${g.votes.size}/${voters(g).length}</b>\n${who}`;
    const list = g.voteCandidates;
    for (let i = 0; i < list.length; i += 2) {
      rows.push(list.slice(i, i + 2).map((p) => Markup.button.callback(short(`❌ ${p.name} (${counts.get(p.id) || 0})`, 30), `vote_${g.code}_${p.id}`)));
    }
    rows.push([Markup.button.callback('⚡ Imkoniyatim', `pw_${g.code}`)]);
  } else {
    return null;
  }
  const text = `${head}\n\n${body}${bar ? '\n\n' + bar : ''}`;
  const extra = Object.assign({ parse_mode: 'HTML', disable_web_page_preview: true }, rows.length ? Markup.inlineKeyboard(rows) : {});
  return { text, extra, sig: text + JSON.stringify(extra.reply_markup || null) };
}

// jonli xabar ustidagi barcha amallar navbat bilan bajariladi (bir-biriga xalaqit bermaydi)
function liveEnqueue(g, fn) {
  g.liveQ = (g.liveQ || Promise.resolve()).then(fn).catch((e) => console.log('jonli xabar xatosi:', safeError(e)));
  return g.liveQ;
}
function liveStopTimers(g) {
  if (g.ticker) clearInterval(g.ticker);
  g.ticker = null;
  if (g.liveTimer) clearTimeout(g.liveTimer);
  g.liveTimer = null;
}
// Xabar matni va tarix saqlanadi. Faqat eski tugmalar yopiladi.
async function retireButtons(telegram, chatId, id) {
  if (!id) return;
  try {
    await retryEdit(() => telegram.editMessageReplyMarkup(chatId, id, undefined, { inline_keyboard: [] }));
  } catch (e) {
    if (!/not modified|not found/i.test(e.message)) console.warn('Tugmalarni yopib bo‘lmadi:', safeError(e));
  }
}
async function liveDropNow(g) {
  const id = g.liveMsgId;
  g.liveMsgId = null;
  g.liveSig = '';
  await retireButtons(bot.telegram, g.chatId, id);
}
async function liveSendNew(g) {
  const r = liveRender(g);
  if (!r) return;
  const m = await say(g.chatId, r.text, r.extra);
  if (m && m.message_id) {
    g.liveMsgId = m.message_id;
    g.liveSig = r.sig;
    g.liveAt = Date.now();
  }
}
// yangi bosqich: eski tugmalarni yopib, yangisini yuboradi va taymer chizig'ini yurgizadi
function liveOpen(g) {
  return liveEnqueue(g, async () => {
    if (g.finished) return;
    await liveDropNow(g);
    await liveSendNew(g);
    // yuborilmay qolsa tugmalar yo'qolmasligi uchun yana bir marta urinamiz
    if (!g.finished && !g.liveMsgId) await liveSendNew(g);
    if (g.finished || !g.liveMsgId) return;
    if (g.ticker) clearInterval(g.ticker);
    g.ticker = setInterval(() => liveRefresh(g), LIVE_TICK_MS);
    if (g.ticker.unref) g.ticker.unref();
  });
}
function liveRetire(g) {
  liveStopTimers(g);
  return liveEnqueue(g, () => liveDropNow(g));
}
async function liveEditNow(g) {
  if (g.finished || !g.liveMsgId) return;
  const r = liveRender(g);
  if (!r || r.sig === g.liveSig) return;
  try {
    await bot.telegram.editMessageText(g.chatId, g.liveMsgId, undefined, r.text, r.extra);
    g.liveSig = r.sig;
    g.liveAt = Date.now();
  } catch (e) {
    const resp = e && e.response;
    const d = (resp && resp.description) || (e && e.message) || '';
    if (/not modified/i.test(d)) {
      g.liveSig = r.sig;
      g.liveAt = Date.now();
    } else if (resp && resp.error_code === 429) {
      g.liveAt = Date.now() + (((resp.parameters && resp.parameters.retry_after) || 5) * 1000);
    } else if (/not found|can't be edited|MESSAGE_ID_INVALID/i.test(d)) {
      // xabar o'chirib yuborilgan: yangisini chiqaramiz
      g.liveMsgId = null;
      await liveSendNew(g);
    } else {
      console.log('jonli xabar tahrir xatosi:', safeError(d));
    }
  }
}
// o'zgarish bo'lganda chaqiriladi; tez-tez chaqirilsa ham Telegram'ga kamida LIVE_MIN_EDIT_MS oralig'ida boradi
function liveRefresh(g) {
  if (g.finished || !g.liveMsgId) return;
  const wait = LIVE_MIN_EDIT_MS - (Date.now() - (g.liveAt || 0));
  if (wait <= 0) return liveEnqueue(g, () => liveEditNow(g));
  if (g.liveTimer) return;
  g.liveTimer = later(wait, () => {
    g.liveTimer = null;
    return liveEnqueue(g, () => liveEditNow(g));
  });
}

function lobbyText(g) {
  const list = g.players.length
    ? g.players.map((p, i) => `${i + 1}. ${p.name}`).join('\n')
    : 'Hali hech kim yo\'q';
  return `🛡 BUNKER - xona ${g.code}\n\nO'yinchilar (${g.players.length}/${MAX_PLAYERS}):\n${list}\n\n"Qo'shilish" tugmasini bosing, bot sizga shaxsiy chatda karta beradi.\nKamida ${MIN_PLAYERS} o'yinchi kerak.`;
}
function lobbyKeyboard(g) {
  return Markup.inlineKeyboard([
    [Markup.button.url('➕ Qo\'shilish', `https://t.me/${BOT_USERNAME}?start=join_${g.code}`)],
    [Markup.button.callback('▶️ Boshlash', `start_${g.code}`)],
    [Markup.button.url('📖 O\'yin qoidasi', `https://t.me/${BOT_USERNAME}?start=rules`)]
  ]);
}
async function refreshLobby(g) {
  await edit(g.chatId, g.msgId, lobbyText(g), lobbyKeyboard(g));
}

function createRoom(chatId, hostId) {
  const old = games[chatGame[chatId]];
  if (old) closeGame(old);
  let code = makeCode();
  while (games[code]) code = makeCode();
  const g = {
    code, chatId, hostId,
    players: [], started: false, finished: false,
    phase: 'lobby', phaseId: 0, timer: null,
    round: 0, msgId: null, eliminated: [],
    votes: new Map(), roundRevealed: new Set(),
    voteMsgId: null, createdAt: Date.now()
  };
  games[code] = g;
  chatGame[chatId] = code;
  return g;
}

function joinPlayer(g, id, name) {
  if (!g || g.finished) return { ok: false, text: 'Xona topilmadi yoki yopilgan.' };
  if (g.started) return { ok: false, text: 'O\'yin allaqachon boshlangan.' };
  if (findPlayer(g, id)) return { ok: false, text: 'Siz allaqachon qo\'shilgansiz. Guruhga qayting.' };
  if (g.players.length >= MAX_PLAYERS) return { ok: false, text: 'Xona to\'lgan.' };
  g.players.push({ id, name, card: null, revealed: [], alive: true, votesAgainst: 0 });
  return { ok: true, text: '✅ Siz xonaga qo\'shildingiz. Guruhga qayting, o\'yin boshlanganda karta shu yerga keladi.' };
}

// ---------- O'YIN OQIMI ----------
// "Avtomexanik (har qanday mashinani tuzatadi)" -> asosiy qism va izoh
function splitHint(v) {
  const m = String(v).match(/^(.*?)\s*\((.*)\)\s*$/);
  return m ? { main: m[1], hint: m[2] } : { main: String(v), hint: '' };
}
// Karta matni (HTML): qalin sarlavha, izoh alohida qatorda kursivda
function cardText(g, p, prompt) {
  const lines = ATTRS.map((a) => {
    const open = p.revealed.includes(a.key);
    const { main, hint } = splitHint(p.card[a.key]);
    return `${open ? '👁' : '🔒'} <b>${a.label}:</b> ${esc(main)}` + (hint ? `\n      <i>${esc(hint)}</i>` : '');
  }).join('\n');
  let t = `🪪 <b>SIZNING KARTANGIZ</b> · raund ${g.round}\n━━━━━━━━━━━━━━\n${lines}\n━━━━━━━━━━━━━━\n🔒 faqat siz ko'rasiz   👁 hammaga ochiq`;
  if (prompt) t += `\n\n👉 <b>${g.step}-karta:</b> bitta xususiyatni tanlab oching (${REVEAL_SEC} soniya)`;
  return t;
}

// Guruhga qaytish havolasi: ochiq guruh (username) yoki yopiq superguruh (t.me/c/...)
function groupLink(g) {
  if (g.chatUsername) return `https://t.me/${g.chatUsername}`;
  const id = String(g.chatId);
  if (id.startsWith('-100')) return `https://t.me/c/${id.slice(4)}`;
  return null;
}
function backRow(g) {
  const link = g && groupLink(g);
  return link ? [Markup.button.url('⬅️ Guruhga qaytish', link)] : null;
}
// HTML rejimidagi xabar uchun qo'shimcha parametrlar (tugmalar bilan)
function htmlKb(rows) {
  const clean = rows.filter(Boolean);
  return clean.length ? Object.assign({ parse_mode: 'HTML' }, Markup.inlineKeyboard(clean)) : { parse_mode: 'HTML' };
}
function revealKeyboard(g, p) {
  const left = ATTRS.filter((a) => !p.revealed.includes(a.key));
  const rows = [];
  for (let i = 0; i < left.length; i += 2) {
    rows.push(left.slice(i, i + 2).map((a) => Markup.button.callback(`${a.icon} ${a.label}`, `rev_${g.code}_${a.key}`)));
  }
  rows.push(backRow(g));
  return htmlKb(rows);
}

async function beginGame(g) {
  if (g.finished) return;
  g.started = true;
  g.disasterIdx = Math.floor(Math.random() * DISASTERS.length);
  g.disaster = DISASTERS[g.disasterIdx];
  g.capacity = WINNERS;
  const draws = makeDraws();
  g.players.forEach((p) => {
    p.card = makeCard(draws);
    p.revealed = [];
    p.fresh = null;
    p.alive = true;
    p.votesAgainst = 0;
    p.pw = { mech: POWER_MECH.get(p.card.power), used: false };
  });
  if (!fixClashes(g.players)) console.log('mantiqsiz juftlik to\'liq tuzatilmadi (o\'yin davom etadi)');
  g.fx = newFx();
  recordGameStart(g);
  await edit(g.chatId, g.msgId, `🛡 Xona ${g.code} - o'yin boshlandi`);
  await sayPhoto(
    g.chatId,
    `disaster_${g.disasterIdx}`,
    `🛡 O'YIN BOSHLANDI!\n\n☢️ Falokat: ${g.disaster}\n\n🚪 Bunkerda joy: ${g.capacity} kishi\n👥 O'yinchilar: ${g.players.length}\n\nOxirida faqat ${g.capacity} kishi bunkerga kiradi. Har raundda bitta o'yinchi haydaladi.`
  );
  await startRound(g);
}

// hamma tirik o'yinchining barcha kartasi allaqachon ochiq bo'lsa, ochadigan hech narsa qolmagan
const nothingToReveal = (g) => alive(g).every((p) => p.revealed.length >= ATTRS.length);

async function startRound(g) {
  if (g.finished) return;
  if (alive(g).length <= g.capacity) return finishGame(g);
  g.round++;
  g.step = 1;
  g.fx = newFx();
  g.noReveal = false;
  // hamma kartasi ochilgach, raundlarda ochish bosqichi o'tkazib yuboriladi (faqat muhokama va ovoz)
  if (nothingToReveal(g)) {
    g.step = 2;
    g.noReveal = true;
    return startDiscuss(g);
  }
  await startReveal(g);
}

async function startReveal(g) {
  if (g.finished) return;
  g.roundRevealed = new Set();
  g.revealGrace = false;
  newPhase(g, 'reveal');
  const need = [];
  for (const p of alive(g)) {
    p.fresh = null;
    if (p.revealed.length >= ATTRS.length) g.roundRevealed.add(p.id);
    else need.push(p);
  }
  if (!need.length) return endReveal(g);
  setTimer(g, REVEAL_SEC, revealTimeout);
  await liveOpen(g);
  if (g.finished || g.phase !== 'reveal') return; // vaqt tugab bo'lgan bo'lsa eskirgan karta yubormaymiz
  // kartalar birga navbatga qo'yiladi: bitta o'yinchiga sekin yuborilsa, qolganlar kutib turmaydi
  await Promise.all(need.map((p) => say(p.id, cardText(g, p, true), revealKeyboard(g, p))));
}

// Xususiyat ochish: natija { ok, text }
async function revealAttr(g, userId, key) {
  if (!g || g.finished || g.phase !== 'reveal') return { ok: false, text: 'Bu raundda ochish vaqti tugagan.' };
  const p = findPlayer(g, userId);
  if (!p || !p.alive) return { ok: false, text: 'Siz o\'yinda emassiz.' };
  if (g.roundRevealed.has(p.id)) return { ok: false, text: 'Bu bosqichda allaqachon ochgansiz.' };
  const a = attrOf(key);
  if (!a || p.revealed.includes(key)) return { ok: false, text: 'Bu xususiyat allaqachon ochilgan.' };
  p.revealed.push(key);
  p.fresh = key;
  g.roundRevealed.add(p.id);
  liveRefresh(g);
  if (alive(g).every((x) => g.roundRevealed.has(x.id))) {
    closeSoon(g, endReveal);
  }
  return { ok: true, text: 'Ochildi!' };
}

// Karta ochish vaqti tugadi. Ochmaganlar bo'lsa: guruhga ogohlantirish, KICK_GRACE_SEC soniya oxirgi imkoniyat
async function revealTimeout(g) {
  if (g.finished || g.phase !== 'reveal') return;
  const late = alive(g).filter((p) => !g.roundRevealed.has(p.id));
  if (!late.length || !ensureSettings().kickAfk) return endReveal(g);
  g.revealGrace = true;
  setTimer(g, KICK_GRACE_SEC, revealKick);
  liveRefresh(g);
  await say(
    g.chatId,
    `⏰ ${late.map((p) => p.name).join(', ')}, kartangizni oching! Hamma sizni kutyapti.\n⚠️ ${KICK_GRACE_SEC} soniyada ochmasangiz, o'yindan chiqarilasiz.`
  );
  for (const p of late) {
    if (g.finished || g.phase !== 'reveal') break;
    await say(p.id, `⏰ Vaqt tugadi! ${KICK_GRACE_SEC} soniyada yuqoridagi kartangizdan bitta xususiyatni oching, aks holda o'yindan chiqarilasiz.`);
  }
}

// Oxirgi imkoniyatdan keyin ham ochmaganlar o'yindan chiqariladi, o'yin davom etadi
async function revealKick(g) {
  if (g.finished || g.phase !== 'reveal') return;
  const late = alive(g).filter((p) => !g.roundRevealed.has(p.id));
  if (!late.length) return endReveal(g);
  g.revealGrace = false;
  for (const p of late) {
    p.alive = false;
    p.kicked = true; // kartasi o'yin oxirida ochiladi
    g.eliminated.push(p);
  }
  DB.kickedAfk = (DB.kickedAfk || 0) + late.length;
  saveSoon();
  // "O'yin davom etadi" faqat haqiqatan davom etsa yoziladi (joylardan ko'p odam qolgan bo'lsa)
  const goesOn = alive(g).length > g.capacity;
  let text = late.map((p) => `🚪 ${p.name} o'yindan chiqdi (vaqtida karta ochmadi).`).join('\n');
  text += goesOn ? "\nO'yin davom etadi." : "\nQolganlar bunkerdagi joydan ko'p emas, shuning uchun o'yin yakunlanadi.";
  // xona egasi chiqib ketsa, adminlik birinchi qo'shilgan tirik o'yinchiga o'tadi
  if (late.some((p) => p.id === g.hostId)) {
    const next = g.players.find((p) => p.alive);
    if (next) {
      g.hostId = next.id;
      text += `\n\n👑 Xona egasi chiqib ketdi. Endi xona egasi: ${next.name}`;
    }
  }
  await say(g.chatId, text);
  for (const p of late) await say(p.id, `🚪 Siz vaqtida karta ochmadingiz va o'yindan chiqarildingiz. Kartangiz o'yin oxirida hammaga ochiladi.`);
  if (g.finished) return;
  if (alive(g).length <= g.capacity) {
    newPhase(g, 'summary');
    await liveRetire(g);
    return finishGame(g);
  }
  return endReveal(g);
}

async function endReveal(g) {
  if (g.finished || g.phase !== 'reveal') return;
  g.revealGrace = false;
  newPhase(g, 'summary');
  await liveRetire(g);
  // Vaqtida tanlamaganlar uchun karta o'zi ochilmaydi, shunchaki o'tkazib yuboriladi
  const skipped = alive(g).filter((p) => !g.roundRevealed.has(p.id));
  skipped.forEach((p) => g.roundRevealed.add(p.id));
  // yangi ochilgani to'liq izoh bilan, avvalgilari qisqa ko'rinadi (xabar uzun bo'lib ketmasligi uchun)
  const summary = alive(g)
    .map((p) => {
      const open = ATTRS.filter((a) => p.revealed.includes(a.key))
        .map((a) => (p.fresh === a.key ? `   ${attrLine(p.card, a)} 🆕` : `   ${a.icon} ${a.label}: ${splitHint(p.card[a.key]).main}`))
        .join('\n');
      return `👤 ${p.name}\n${open || '   (hali hech narsa ochmagan)'}`;
    })
    .join('\n\n');
  const skipLine = skipped.length ? `\n\n⏰ Vaqtida karta ochmadi: ${skipped.map((p) => p.name).join(', ')}. Ular bu bosqichda yangi ma'lumot ochmadi.` : '';
  await say(g.chatId, `📋 RAUND ${g.round} (${g.step}-karta) HOLATI\n\n${summary}${skipLine}\n\n🚪 Bunkerda joy: ${g.capacity} | 👥 Tirik: ${alive(g).length}`);
  await startDiscuss(g);
}

async function startDiscuss(g) {
  if (g.finished) return;
  newPhase(g, 'discuss');
  g.ready = new Set();
  setTimer(g, g.step === 1 ? DISCUSS1_SEC : DISCUSS2_SEC, afterDiscuss);
  await liveOpen(g);
}

// Muhokamadan keyin: 1-karta bo'lsa 2-kartaga, 2-karta bo'lsa ovoz berishga
async function afterDiscuss(g) {
  if (g.finished || g.phase !== 'discuss') return;
  if (g.step === 1) {
    g.step = 2;
    if (nothingToReveal(g)) return startVote(g);
    return startReveal(g);
  }
  return startVote(g);
}

// Ovoz beruvchilar: faqat tirik o'yinchilar
function voters(g) {
  return alive(g);
}

async function startVote(g, tied, again) {
  if (g.finished) return;
  if (!tied && !again && g.phase !== 'discuss') return;
  newPhase(g, 'vote');
  g.votes = new Map();
  g.revote = !!tied;
  g.voteCandidates = tied || alive(g);
  setTimer(g, tied ? REVOTE_SEC : VOTE_SEC, endVote);
  await liveOpen(g);
}

// ---------- MAXSUS IMKONIYAT ----------
// Har o'yinchi o'z imkoniyatini O'YIN DAVOMIDA FAQAT BIR MARTA ishlatadi. Qoidalar:
//  - faqat tirik o'yinchi, faqat o'z vaqtida (ovozga ta'sir qiluvchilar faqat ovoz berish bosqichida)
//  - o'ziga qarshi yoki o'ziga tegishli nishon bo'lmaydi (veto, mark, peek, force: faqat boshqa tirik o'yinchi)
//  - ishlatish bir lahzada belgilanadi (ikki marta bosilsa, ikkinchisi rad etiladi)
//  - ovoz hisobi ochiq formula: har ovoz 1 ta; dbl egasining ovozi 2 ta; veto qilinganning ovozi 0; mark nishonga +1
//  - ovoz natijasida hamma ishlatilgan imkoniyatlar ochiq e'lon qilinadi (yashirin manipulyatsiya yo'q)
const newFx = () => ({ dbl: new Set(), shield: new Set(), veto: new Set(), mark: [], log: [] });
const VOTE_PHASE = ['vote'];
const ANY_PHASE = ['discuss', 'vote'];
const POWER_INFO = {
  dbl: { phases: VOTE_PHASE, target: null, when: 'ovoz berish paytida' },
  shield: { phases: VOTE_PHASE, target: null, when: 'ovoz berish paytida' },
  veto: { phases: VOTE_PHASE, target: 'player', when: 'ovoz berish paytida' },
  mark: { phases: VOTE_PHASE, target: 'player', when: 'ovoz berish paytida' },
  peek: { phases: ANY_PHASE, target: 'player', when: 'muhokama yoki ovoz berish paytida' },
  peekSecret: { phases: ANY_PHASE, target: 'player', when: 'muhokama yoki ovoz berish paytida' },
  force: { phases: ANY_PHASE, target: 'player', when: 'muhokama yoki ovoz berish paytida' },
  swap: { phases: ANY_PHASE, target: 'attr', when: 'muhokama yoki ovoz berish paytida' }
};

// Tortilgan ovozlar: 1 ta ovoz = 1; dbl = 2; veto qilinganniki = 0; mark = nishonga +1
function weightedTally(g) {
  const m = new Map();
  for (const [voter, target] of g.votes) {
    if (g.fx.veto.has(voter)) continue;
    m.set(target, (m.get(target) || 0) + (g.fx.dbl.has(voter) ? 2 : 1));
  }
  for (const t of g.fx.mark) {
    if (g.voteCandidates && g.voteCandidates.some((c) => c.id === t)) m.set(t, (m.get(t) || 0) + 1);
  }
  return m;
}

// Raund natijasida ishlatilgan ta'sirlar ro'yxati (hamma ko'radi)
// html=true bo'lsa matn HTML ko'rinishida (ismlar xavfsiz yoziladi, sarlavha qalin)
function fxSummary(g, html) {
  const nm = (s) => (html ? `<b>${esc(shortName(s))}</b>` : s);
  const lines = g.fx.log
    .filter((e) => ['dbl', 'shield', 'veto', 'mark'].includes(e.mech))
    .map((e) => {
      if (e.mech === 'dbl') return `⚖️ ${nm(e.who)} imkoniyatini ishlatdi: ovozi 2 ta sanaldi`;
      if (e.mech === 'shield') return `🛡 ${nm(e.who)} imkoniyatini ishlatdi: bu raundda himoyalangan`;
      if (e.mech === 'veto') return `🚫 ${nm(e.who)} imkoniyatini ishlatdi: ${nm(e.target)} ning ovozi sanalmadi`;
      return `🎯 Bitta qo'shimcha ovoz qo'shildi (kim va kimga ekani sir)`; // anonim: kartada "hech kim sezmaydi"
    });
  const title = html ? '⚡ <b>Bu raundda ishlatilgan imkoniyatlar:</b>' : '⚡ Bu raundda ishlatilgan imkoniyatlar:';
  return lines.length ? `${title}\n${lines.join('\n')}\n\n` : '';
}

// Imkoniyatni ishlatish: natija { ok, text, group? }. Hech qanday kutish (await) yo'q: holat bir lahzada o'zgaradi.
function usePower(g, userId, arg) {
  if (!g || g.finished || !g.started) return { ok: false, text: "O'yin hozir yo'q." };
  const p = findPlayer(g, userId);
  if (!p || !p.alive) return { ok: false, text: "Faqat tirik o'yinchi imkoniyat ishlatadi." };
  if (!p.pw || !POWER_INFO[p.pw.mech]) return { ok: false, text: "Sizda imkoniyat yo'q." };
  if (p.pw.used) return { ok: false, text: 'Imkoniyatingiz allaqachon ishlatilgan (bir marta beriladi).' };
  const info = POWER_INFO[p.pw.mech];
  if (!info.phases.includes(g.phase)) return { ok: false, text: `Bu imkoniyatni faqat ${info.when} ishlatish mumkin.` };
  const mech = p.pw.mech;
  let t = null;
  if (info.target === 'player') {
    t = findPlayer(g, Number(arg));
    if (!t || !t.alive) return { ok: false, text: "Bu o'yinchi o'yinda emas." };
    if (t.id === p.id) return { ok: false, text: "O'zingizga ishlata olmaysiz." };
    if (mech === 'mark' && !(g.voteCandidates || []).some((c) => c.id === t.id)) return { ok: false, text: "Bu o'yinchi hozir ovozga qo'yilmagan." };
  }
  const hidden = t ? ATTRS.filter((a) => !t.revealed.includes(a.key)) : [];
  let key = null;
  if (info.target === 'attr') {
    const a = ATTRS.find((x) => x.key === arg);
    if (!a || !POOLS[a.key] || p.revealed.includes(a.key)) return { ok: false, text: 'Bu kartani almashtirib bo\'lmaydi (faqat ochilmagan karta almashtiriladi).' };
    key = a.key;
  }
  if ((mech === 'peek' || mech === 'force') && !hidden.length) return { ok: false, text: 'Uning hamma kartasi allaqachon ochiq.' };
  if (mech === 'peekSecret' && t.revealed.includes('secret')) return { ok: false, text: 'Uning siri allaqachon ochiq.' };
  // almashtirish: yangi karta mantiqsiz juftlik hosil qilmasligi kerak (masalan, "Ovozi yo'q" + "Qo'shiq aytish")
  let swapChoice = null;
  if (mech === 'swap') {
    const cur = p.card[key];
    // faqat ALMASHTIRILAYOTGAN karta mantiqsiz juftlik hosil qilmasligi tekshiriladi; kartaning boshqa joyidagi eski juftlik
    // (masalan, boshlanishda to'liq tuzatilmagan) bu imkoniyatni to'sib qo'ymasligi kerak
    const fits = (v) => !clashes(Object.assign({}, p.card, { [key]: v })).some((pair) => pair.includes(key));
    let free = POOLS[key].filter((v) => !g.players.some((q) => q.card[key] === v) && fits(v));
    if (!free.length) free = POOLS[key].filter((v) => v !== cur && fits(v));
    if (!free.length) return { ok: false, text: 'Hozir mos yangi karta topilmadi. Imkoniyatingiz sarflanmadi.' };
    swapChoice = pick(free);
  }

  // hamma tekshiruvdan o'tdi: endi bir lahzada belgilaymiz
  p.pw.used = true;
  const rec = { mech, who: p.name, target: t ? t.name : null };
  if (mech === 'dbl') { g.fx.dbl.add(p.id); g.fx.log.push(rec); return { ok: true, text: 'Tayyor: bu raundda ovozingiz 2 ta sanaladi. Endi ovoz bering.' }; }
  if (mech === 'shield') { g.fx.shield.add(p.id); g.fx.log.push(rec); liveRefresh(g); return { ok: true, text: 'Tayyor: bu raundda sizni haydab bo\'lmaydi.' }; }
  if (mech === 'veto') { g.fx.veto.add(t.id); g.fx.log.push(rec); return { ok: true, text: `Tayyor: ${t.name} ning ovozi bu raundda sanalmaydi.` }; }
  if (mech === 'mark') { g.fx.mark.push(t.id); g.fx.log.push(rec); return { ok: true, text: `Tayyor: ${t.name} ga yashirin +1 ovoz qo'shildi.` }; }
  if (mech === 'peek') {
    const a = pick(hidden);
    return { ok: true, text: `🔍 ${t.name} ning yopiq kartasi:\n${attrLine(t.card, a)}\n\n(faqat siz ko'rdingiz)` };
  }
  if (mech === 'peekSecret') return { ok: true, text: `🔍 ${t.name} ning siri:\n${attrLine(t.card, attrOf('secret'))}\n\n(faqat siz ko'rdingiz)` };
  if (mech === 'force') {
    const a = pick(hidden);
    t.revealed.push(a.key);
    liveRefresh(g);
    return { ok: true, text: 'Tayyor: karta hammaga ochildi.', group: `⚡ ${p.name} imkoniyatini ishlatdi: ${t.name} ning yopiq kartasi ochildi!\n${attrLine(t.card, a)}` };
  }
  // swap: yangi qiymat hech kimda yo'q bo'lganlardan, bo'lmasa joriysidan boshqasi
  p.card[key] = swapChoice;
  return { ok: true, text: `🔄 ${attrOf(key).label} kartangiz almashtirildi.\nYangisi: ${p.card[key]}\n\n(faqat siz ko'rdingiz)` };
}

// Ovoz berish: natija { ok, text }
async function castVote(g, voterId, targetId) {
  if (!g || g.finished || g.phase !== 'vote') return { ok: false, text: 'Ovoz berish vaqti tugagan.' };
  const voter = findPlayer(g, voterId);
  const target = findPlayer(g, targetId);
  if (!voter || !voter.alive) return { ok: false, text: 'Faqat tirik o\'yinchilar ovoz beradi.' };
  if (!target || !target.alive || !g.voteCandidates.includes(target)) {
    return { ok: false, text: 'Bu o\'yinchiga ovoz berib bo\'lmaydi.' };
  }
  if (voterId === targetId) return { ok: false, text: 'O\'zingizga ovoz bera olmaysiz.' };
  g.votes.set(voterId, targetId);
  liveRefresh(g);
  if (g.votes.size >= voters(g).length) closeSoon(g, endVote);
  return { ok: true, text: `Ovoz qabul qilindi: ${target.name}` };
}

async function endVote(g) {
  if (g.finished || g.phase !== 'vote') return;
  newPhase(g, 'counting');
  await liveRetire(g);
  const tally = weightedTally(g);
  const wasRevote = g.revote;
  // Hamma nomzod himoyalangan bo'lsa: hech kim haydalmaydi. Qalqonlar sarflangan, ovoz qaytadan o'tadi.
  // (Har kimning imkoniyati bir martalik, shuning uchun bu cheksiz takrorlanmaydi.)
  if (g.voteCandidates.every((p) => g.fx.shield.has(p.id))) {
    const fxText = fxSummary(g);
    const again = wasRevote ? g.voteCandidates : null;
    g.fx = newFx();
    await say(g.chatId, `${fxText}🛡 Hamma nomzod himoyalangan, shuning uchun bu safar hech kim haydalmadi. Qalqonlar sarflandi, ovoz berish qaytadan boshlanadi.`);
    return startVote(g, again, true);
  }
  if (!wasRevote) {
    // butun o'yin davomidagi ovozlar hisobi (tengsizlikni hal qilish uchun)
    for (const [id, c] of tally) {
      const p = findPlayer(g, id);
      if (p) p.votesAgainst = (p.votesAgainst || 0) + c;
    }
    g.firstTally = new Map(tally);
  }
  // himoyalanganlar (shield) haydalmaydi: ularga tushgan ovozlar hisobga olinmaydi.
  const pool = g.voteCandidates.filter((p) => !g.fx.shield.has(p.id));
  const poolMax = Math.max(...pool.map((p) => tally.get(p.id) || 0));
  const noVotes = poolMax === 0;
  let candidates = noVotes ? pool : pool.filter((p) => (tally.get(p.id) || 0) === poolMax);
  let note = '';
  // 1) Teng bo'lsa: faqat teng chiqqanlar o'rtasida qayta ovoz
  if (candidates.length > 1 && !wasRevote && !noVotes) {
    await say(g.chatId, `⚖️ Ovozlar teng bo'ldi: ${candidates.map((p) => p.name).join(', ')}.\nHozir faqat shular o'rtasida qayta ovoz beriladi.`);
    return startVote(g, candidates);
  }
  // 2) Yana teng bo'lsa: o'yin davomida ko'proq ovoz olgan haydaladi, 3) oxirgi chora - tasodif
  let out;
  if (candidates.length === 1) {
    out = candidates[0];
  } else {
    const maxAgainst = Math.max(...candidates.map((p) => p.votesAgainst || 0));
    const worst = candidates.filter((p) => (p.votesAgainst || 0) === maxAgainst);
    out = pick(worst);
    // Haqiqiy sabab: avval o'yin davomidagi ovozlar tekshiriladi, faqat u ham teng bo'lsagina qur'a
    const why =
      worst.length === 1
        ? `O'yin davomida eng ko'p ovoz ${out.name} olgani uchun u chiqdi.`
        : maxAgainst === 0
          ? "O'yin davomida hech kim ovoz olmagani uchun tasodif bilan tanlandi."
          : "O'yin davomidagi ovozlar ham teng bo'lgani uchun tasodif bilan tanlandi.";
    if (noVotes) note = `${tally.size === 0 ? "Bu safar ovoz bo'lmadi." : "Ovozlar faqat himoyalangan o'yinchilarga tushdi."} ${why}`;
    else note = `Qayta ovozda ham teng bo'ldi. ${why}`;
  }

  const base = wasRevote && g.firstTally ? g.firstTally : tally;
  // Ovoz olganlar ko'pdan kamga; ovoz olmaganlar bitta qatorda (o'qish oson bo'lishi uchun)
  const voteBlock = (list, counts) => {
    const got = list.filter((p) => (counts.get(p.id) || 0) > 0).sort((a, b) => (counts.get(b.id) || 0) - (counts.get(a.id) || 0));
    const none = list.filter((p) => !((counts.get(p.id) || 0) > 0));
    const rows = got.map((p) => {
      const n = counts.get(p.id) || 0;
      return p.id === out.id ? `🔴 <b>${esc(shortName(p.name))}</b> — <b>${n} ovoz</b>` : `▫️ ${esc(shortName(p.name))} — ${n} ovoz`;
    });
    if (got.length && none.length) rows.push('', `Ovoz olmaganlar: ${none.map((p) => esc(shortName(p.name))).join(', ')}`);
    return rows.join('\n');
  };
  let results = voteBlock(alive(g), base);
  if (wasRevote) {
    results += `${results ? '\n\n' : ''}<b>Qayta ovoz:</b>\n` + voteBlock(g.voteCandidates, tally);
  }
  newPhase(g, 'between');
  out.alive = false;
  g.eliminated.push(out);
  const fxText = fxSummary(g, true);
  g.fx = newFx();

  // Karta: qalin sarlavha, izoh alohida qatorda kursivda (ochish xabaridagi karta bilan bir xil)
  const fullCard = ATTRS.map((a) => {
    const { main, hint } = splitHint(out.card[a.key]);
    return `${a.icon} <b>${a.label}:</b> ${esc(main)}` + (hint ? `\n      <i>${esc(hint)}</i>` : '');
  }).join('\n');
  const last = alive(g).length <= g.capacity;
  const outName = esc(shortName(out.name));
  const head =
    `📊 <b>OVOZ NATIJASI</b>\n\n${results ? results + '\n\n' : ''}` +
    `${note ? '<i>' + esc(note) + '</i>\n\n' : ''}` +
    `☠️ <b>BUNKERDAN HAYDALDI: ${outName}</b>`;
  const tail =
    `${fxText}🪪 <b>Uning to'liq kartasi:</b>\n━━━━━━━━━━━━━━\n${fullCard}\n━━━━━━━━━━━━━━` +
    (last ? '' : `\n\n⏳ Keyingi raund ${BETWEEN_SEC} soniyadan keyin boshlanadi...`);
  const img = `out_${Math.floor(Math.random() * OUT_IMAGES)}`;
  const HTML = { parse_mode: 'HTML' };
  if (process.env.PHOTOS !== '1') {
    // rasm o'chiq: natija va karta BITTA xabarda (chat kam to'lib, bot yengil ishlaydi)
    await say(g.chatId, `${head}\n\n${tail}`, HTML);
  } else if (head.length <= PHOTO_CAPTION_MAX) {
    // rasm ostida natija, keyingi xabarda haydalganning kartasi
    await sayPhoto(g.chatId, img, head, HTML);
    await say(g.chatId, tail, HTML);
  } else {
    // natija rasm ostiga sig'masa (ko'p o'yinchi): rasm qisqa, natija alohida xabarda
    await sayPhoto(g.chatId, img, `☠️ BUNKERDAN HAYDALDI: ${outName}`, HTML);
    await say(g.chatId, `${head}\n\n${tail}`, HTML);
  }
  await say(out.id, '☠️ Siz bunkerdan haydaldingiz. Guruhda o\'yinni kuzatishda davom eting.');

  if (last) return finishGame(g);
  setTimer(g, BETWEEN_SEC, startRound);
}

async function finishGame(g) {
  if (g.finished) return;
  closeGame(g);
  recordGameEnd(g);
  const winners = alive(g);
  const winText = winners
    .map((p) => `👤 ${p.name}\n` + ATTRS.map((a) => `   ${attrLine(p.card, a)}`).join('\n'))
    .join('\n\n');
  const outText = g.eliminated.length
    ? g.eliminated.map((p, i) => `${i + 1}. ${p.name} (${p.card.job})${p.kicked ? ' 🚪 karta ochmay chiqib ketdi' : ''}`).join('\n')
    : 'Hech kim';
  const winNames = winners.map((p) => p.name).join(', ');
  // Bunkerda 2 ta joy qoidasi o'zgarmaydi. Lekin faol o'yinchi 2 tadan kam qolsa, sababi ochiq yoziladi.
  let reason = '';
  if (winners.length === 0) {
    reason = "Partiya faollik bo'lmagani uchun yakunlandi: qolganlarning hammasi karta ochmay o'yindan chiqarildi, bunkerga hech kim kirmadi.";
    await say(g.chatId, `🏁 O'YIN TUGADI!\n\n${reason}`);
  } else {
    if (winners.length < g.capacity) {
      reason = `ℹ️ Bunkerda ${g.capacity} ta joy bor edi, lekin boshqalar karta ochmay o'yindan chiqarildi. ${winners.length === 1 ? `${winNames} yagona faol qolgani uchun yolg'iz g'olib bo'ldi.` : `${winNames} faol qolgani uchun g'olib bo'ldi.`}\n\n`;
    }
    await sayPhoto(g.chatId, 'win', `🏁 O'YIN TUGADI!\n\n🏆 BUNKERGA KIRGANLAR: ${winNames}`);
  }
  await say(
    g.chatId,
    `☢️ Falokat: ${g.disaster}\n\n${winners.length ? `${reason}🏆 BUNKERGA KIRGANLAR (omon qoldi):\n\n${winText}\n\n` : ''}☠️ Haydalganlar (tartib bilan):\n${outText}\n\n📊 Statistika: ${g.round} raund, ${g.players.length} o'yinchi, ${g.capacity} ta joy.\n\nYangi o'yin uchun /bunker yozing.`,
    Markup.inlineKeyboard([[Markup.button.url('➕ Botni boshqa guruhga qo\'shish', `https://t.me/${BOT_USERNAME}?startgroup=true`)]])
  );
  // karta ochmay chiqib ketganlarning kartasi o'yin oxirida ochiladi (xabar uzun bo'lsa bo'laklarga bo'linadi)
  const kicked = g.eliminated.filter((p) => p.kicked);
  if (kicked.length) {
    const blocks = kicked.map((p) => `👤 ${p.name}\n` + ATTRS.map((a) => `   ${attrLine(p.card, a)}`).join('\n'));
    let chunk = '🚪 Karta ochmay chiqib ketganlarning kartasi:';
    for (const b of blocks) {
      if (chunk.length + b.length + 2 > 3800) {
        await say(g.chatId, chunk);
        chunk = '';
      }
      chunk += (chunk ? '\n\n' : '') + b;
    }
    if (chunk) await say(g.chatId, chunk);
  }
}

// ---------- O'YINLARNI TIKLASH ----------
// Server qayta ishga tushganda saqlangan o'yinlar xotiraga qaytariladi va bosqich taymerlari qayta ishga tushadi.
// Server o'chiq turgan vaqt o'yinchilarning aybi emas: bosqichda qolgan vaqt saqlangan paytdagi qoldiq bilan
// davom etadi (kamida RESUME_MIN_MS), shuning uchun hech kim "karta ochmadi" deb chiqarib yuborilmaydi.
const RESUME_MIN_MS = 10000;
function resumeTimer(g, ms, fn) {
  const id = g.phaseId;
  clearTimeout(g.timer);
  g.timer = setTimeout(() => {
    if (g.phaseId !== id || g.finished) return;
    Promise.resolve()
      .then(() => fn(g))
      .catch((e) => console.log('taymer xatosi:', safeError(e)));
  }, ms);
  if (g.timer.unref) g.timer.unref();
}

async function resumeGame(g, savedAt) {
  if (!g || g.finished || g.phase === 'lobby' || g.phase === 'ended') return;
  const now = Date.now();
  const remain = g.deadline ? Math.max(RESUME_MIN_MS, g.deadline - (savedAt || now)) : null;
  if (g.deadline) g.deadline = now + remain;
  await say(g.chatId, "♻️ Bot qayta ishga tushdi. O'yin davom etadi, bosqich vaqti qayta hisoblandi.");
  if (g.finished) return;
  switch (g.phase) {
    case 'reveal': {
      resumeTimer(g, remain == null ? REVEAL_SEC * 1000 : remain, g.revealGrace ? revealKick : revealTimeout);
      await liveOpen(g);
      // karta yuborish paytida uzilgan bo'lishi mumkin: hali ochmaganlarga kartani qayta yuboramiz
      for (const p of alive(g)) {
        if (g.finished || g.phase !== 'reveal') break;
        if (!g.roundRevealed.has(p.id) && p.revealed.length < ATTRS.length) await say(p.id, cardText(g, p, true), revealKeyboard(g, p));
      }
      if (alive(g).every((x) => g.roundRevealed.has(x.id))) closeSoon(g, endReveal);
      break;
    }
    case 'discuss':
      resumeTimer(g, remain == null ? DISCUSS1_SEC * 1000 : remain, afterDiscuss);
      await liveOpen(g);
      if (g.ready && g.ready.size >= readyNeed(g)) closeSoon(g, afterDiscuss);
      break;
    case 'vote':
      resumeTimer(g, remain == null ? VOTE_SEC * 1000 : remain, endVote);
      await liveOpen(g);
      if (g.votes.size >= voters(g).length) closeSoon(g, endVote);
      break;
    case 'counting':
      // ovozlar sanalayotganda uzilgan: ovozlar saqlangan, qaytadan sanaymiz
      g.phase = 'vote';
      later(1500, () => endVote(g));
      break;
    case 'summary':
      later(1500, () => (alive(g).length <= g.capacity ? finishGame(g) : startDiscuss(g)));
      break;
    case 'between':
      resumeTimer(g, remain == null ? BETWEEN_SEC * 1000 : remain, startRound);
      break;
    default:
      break;
  }
}

// saqlangan o'yinlar ro'yxatini xotiraga qaytaradi (bor kodlar tegilmaydi). Qaytaradi: tiklangan o'yinlar
function restoreGameList(list, savedAt) {
  const restored = [];
  if (savedAt && Date.now() - savedAt > gamePersister.maxAgeMs) return restored; // juda eski nusxa: o'yinchilar allaqachon ketgan
  for (const s of list || []) {
    try {
      if (!s || !s.code || games[s.code]) continue;
      const g = deserializeGame(s);
      if (g.finished) continue;
      games[g.code] = g;
      const cur = games[chatGame[g.chatId]];
      if (!cur || cur.finished || (cur.createdAt || 0) <= (g.createdAt || 0)) chatGame[g.chatId] = g.code;
      restored.push(g);
    } catch (e) {
      console.log("O'yinni tiklab bo'lmadi:", safeError(e));
    }
  }
  return restored;
}
function restoreAndResume(r) {
  const list = restoreGameList(r.games, r.savedAt);
  if (list.length) console.log(`${list.length} ta o'yin tiklandi (${r.source})`);
  for (const g of list) resumeGame(g, r.savedAt).catch((e) => console.log('tiklash xatosi:', safeError(e)));
  return list;
}

// ---------- BUYRUQLAR ----------
const RULES_BTN = "📖 O'yin qoidasi";

function rulePages() {
  return [
`📖 QOIDALAR 1/7 - O'YIN G'OYASI

Dunyo falokatga uchradi. Siz va do'stlaringiz omon qolish uchun bunkerga yashirindingiz, lekin joy cheklangan: hammaga yetmaydi.

🎯 Maqsad: oxirigacha bunkerdan haydalmay qolish.

Qanday qilib? O'zingizni foydali ko'rsating, boshqalarning kamchiligini fosh qiling va ovoz berishda o'zingizni himoya qiling.`,

`📖 QOIDALAR 2/7 - BOSHLASH

1️⃣ Botni guruhga qo'shing.
2️⃣ Guruhda /bunker yozing.
3️⃣ Hamma "➕ Qo'shilish" tugmasini bosadi, botga Start bosadi va guruhga qaytadi.
4️⃣ Xona egasi "▶️ Boshlash" tugmasini bosadi.

👥 Kamida ${MIN_PLAYERS}, ko'pi bilan ${MAX_PLAYERS} o'yinchi.
🔒 Kartangiz faqat botning shaxsiy chatiga keladi, boshqalar ko'rmaydi.
🎙 Gaplashish uchun guruhning ovozli chatini yoqing.`,

`📖 QOIDALAR 3/7 - KARTANGIZ

Har o'yinchida 9 ta xususiyat bor:

👷 Kasb: bunkerda nima qila olasiz
🎂 Yosh va 👫 Jins
❤️ Sog'liq: kasallik yoki zaif joyingiz (sizni zaif qilishi mumkin)
🧠 Xarakter: boshqalar bilan munosabat
🎯 Hobbi: qo'shimcha ko'nikma
🧳 Bagaj: bunkerga olib kirgan narsangiz
🤫 Sir: eng xavfli xususiyat, ochilsa sizga qarshi ishlatiladi
⚡ Imkoniyat: bir martalik maxsus kuch (7-sahifada)

💡 Boshqalar faqat siz OCHGAN xususiyatlarni ko'radi. Qaysini qachon ochishni o'zingiz hal qilasiz.`,

`📖 QOIDALAR 4/7 - RAUND

Har raund shunday o'tadi:

1️⃣ 1-karta: hamma bitta xususiyatini ochadi (${REVEAL_SEC} soniya)
2️⃣ Muhokama (${DISCUSS1_SEC} soniya)
3️⃣ 2-karta: yana bitta xususiyat (${REVEAL_SEC} soniya)
4️⃣ Muhokama (${DISCUSS2_SEC} soniya)
5️⃣ Ovoz berish (${VOTE_SEC} soniya), bitta o'yinchi haydaladi

⏰ Karta ochish vaqti tugasa, guruhga ogohlantirish chiqadi. Yana ${KICK_GRACE_SEC} soniyada ham ochmasangiz, o'yindan chiqarilasiz (kartangiz o'yin oxirida ochiladi).

⚡ Hamma karta ochsa yoki hamma ovoz bersa, vaqt kutilmaydi.
♾ 9 ta xususiyat 5 raundga yetadi. Hamma kartasi ochilgach, raundlar faqat muhokama va ovozdan iborat bo'ladi.`,

`📖 QOIDALAR 5/7 - MUHOKAMA

Bu o'yinning eng qiziq qismi. Ovozli chatda gaplashing:

• O'zingiz nega kerakligingizni tushuntiring: "Men shifokorman, kasallarni davolayman"
• Boshqalarning kamchiligini aytib, ularni gumon ostiga oling
• Yolg'on gapirish mumkin! Lekin ochilgan kartangiz bilan qarama-qarshi bo'lmasin
• Falokatga qarab fikr yuriting: kasallik tarqalsa shifokor kerak, urushda askar
• Gapingiz tugasa "✅ Tayyorman" tugmasini bosing: tiriklarning yarmidan ko'pi bossa, muhokama tugaydi

Misol: "Dilya, sen blogger ekansan, bunkerda obunachilar bizga ovqat bermaydi. Sen ortiqchasan."`,

`📖 QOIDALAR 6/7 - OVOZ VA G'ALABA

🗳 Ovoz berishda ismlar tugmasi chiqadi. O'zingizga ovoz bera olmaysiz, ovozni o'zgartirish mumkin.
⚖️ Ovozlar teng bo'lsa, faqat teng chiqqanlar o'rtasida qayta ovoz beriladi. Yana teng bo'lsa, o'yin davomida ko'proq ovoz olgan haydaladi.
☠️ Haydalganning kartasi to'liq ochiladi.
🏁 Bunkerda HAR DOIM 2 ta joy bor. 2 kishi qolganda o'yin tugaydi va ikkalasi ham G'OLIB.
🤷 Ovoz bo'lmasa, o'yin davomida eng ko'p ovoz olgan haydaladi. Faqat u ham teng bo'lsa, tasodif hal qiladi.

Misol: 6 o'yinchi bo'lsa, 4 raund o'tadi, 4 kishi haydaladi, 2 kishi bunkerga kiradi.

Buyruqlar: /bunker - yangi xona, /stop - to'xtatish, /qoidalar - qoidalar.`,

`📖 QOIDALAR 7/7 - ⚡ IMKONIYAT

Har kimda bitta maxsus imkoniyat bor. U O'YIN DAVOMIDA FAQAT BIR MARTA ishlatiladi.

Ishlatish: guruhdagi xabarda "⚡ Imkoniyatim" tugmasini bosing. Bot sizga shaxsiy chatda tugmalar yuboradi.

🗳 Ovoz berish paytida ishlatiladiganlar:
• Ikki ovoz: ovozingiz 2 ta sanaladi
• Himoya: shu raundda haydalmaysiz (hamma nomzod himoyalangan bo'lsa, hech kim haydalmaydi va ovoz qaytadan o'tadi)
• Ovozni bekor qilish: tanlangan o'yinchi ovoz beradi, lekin uning ovozi sanalmaydi
• Qo'shimcha ovoz: tanlangan o'yinchiga +1 ovoz (anonim: kim qo'shgani va kimga ekani e'lon qilinmaydi)

🔍 Muhokama yoki ovoz paytida:
• Ko'rish: boshqa o'yinchining yopiq kartasini (yoki sirini) faqat o'zingiz ko'rasiz
• Majburan ochish: boshqaning yopiq kartasi hammaga ochiladi
• Almashtirish: o'zingizning yopiq kartangiz yangisiga almashadi

⚖️ Adolat uchun: o'zingizga ishlata olmaysiz, haydalgan ishlata olmaydi, bir marta ishlatilgach qaytmaydi. Ovoz natijasida ishlatilgan imkoniyatlar guruhga e'lon qilinadi (faqat "Qo'shimcha ovoz" anonim qoladi: "bitta qo'shimcha ovoz qo'shildi" deb yoziladi).

⚠️ Hamma ovoz bersa, ovoz berish darhol tugaydi. Ovozga ta'sir qiladigan imkoniyatni avval ishlating, keyin ovoz bering.`
  ];
}

function ruleKeyboard(i) {
  const last = rulePages().length - 1;
  const row = [];
  if (i > 0) row.push(Markup.button.callback('⬅️ Orqaga', `rule_${i - 1}`));
  if (i < last) row.push(Markup.button.callback('Keyingi ➡️', `rule_${i + 1}`));
  return Markup.inlineKeyboard([row]);
}

async function sendRules(ctx) {
  await ctx.reply(rulePages()[0], ruleKeyboard(0));
}

bot.command('qoidalar', sendRules);
bot.hears(RULES_BTN, sendRules);
bot.action('rules_open', async (ctx) => {
  await ctx.answerCbQuery();
  await sendRules(ctx);
});
bot.action(/^rule_(\d+)$/, async (ctx) => {
  const i = Number(ctx.match[1]);
  const pages = rulePages();
  if (i < 0 || i >= pages.length) return ctx.answerCbQuery();
  await ctx.answerCbQuery();
  try {
    await ctx.editMessageText(pages[i], ruleKeyboard(i));
  } catch (e) {}
});


bot.command('bunker', async (ctx) => {
  if (ctx.chat.type === 'private') {
    return ctx.reply('Bu buyruq guruhda ishlaydi. Meni guruhga qo\'shing va /bunker yozing.');
  }
  if (ensureSettings().maintenance && !isAdmin(ctx)) {
    return ctx.reply('🛠 Bot hozir texnik ishlar uchun vaqtincha yopiq. Birozdan keyin qayta urinib ko\'ring.');
  }
  const old = games[chatGame[ctx.chat.id]];
  if (old && !old.finished) {
    // davom etayotgan o'yinni tasodifan o'chirib yubormaslik uchun yangi xona ochilmaydi
    if (old.started) {
      return ctx.reply(`⚠️ Bu guruhda o'yin davom etmoqda (xona ${old.code}). To'xtatish uchun xona egasi yoki guruh admini /stop yozadi.`);
    }
    // xona ochiq turibdi: uni chatning pastiga qayta chiqaramiz
    const m = await ctx.reply(lobbyText(old), lobbyKeyboard(old));
    const prev = old.msgId;
    old.msgId = m.message_id;
    await retireButtons(ctx.telegram, ctx.chat.id, prev);
    return;
  }
  const g = createRoom(ctx.chat.id, ctx.from.id);
  g.chatUsername = ctx.chat.username || null;
  const msg = await ctx.reply(lobbyText(g), lobbyKeyboard(g));
  g.msgId = msg.message_id;
});

// xona egasi yoki guruh adminimi?
async function canManage(ctx, g) {
  if (ctx.from.id === g.hostId) return true;
  try {
    const m = await ctx.telegram.getChatMember(g.chatId, ctx.from.id);
    return ['creator', 'administrator'].includes(m.status);
  } catch (e) {
    return false;
  }
}

bot.command('stop', async (ctx) => {
  if (ctx.chat.type === 'private') return;
  const g = games[chatGame[ctx.chat.id]];
  if (!g || g.finished) return ctx.reply('Ochiq o\'yin yo\'q.');
  if (!(await canManage(ctx, g))) return ctx.reply('Faqat xona egasi yoki guruh adminlari to\'xtata oladi.');
  if (g.finished) return;
  closeGame(g);
  ctx.reply('🛑 O\'yin to\'xtatildi. Yangi o\'yin uchun /bunker yozing.');
});

// Kirish (qoidalar) videosi. Faylni Render'dan Telegram'ga yuklash tez-tez uzilib qoladi ("socket hang up"), shuning uchun tartib:
//   1) saqlangan file_id (hech narsa yuklanmaydi; bazada turadi, server qayta yonsa ham yo'qolmaydi);
//   2) havola: Telegram videoni o'zi shu serverdan olib ketadi;
//   3) faylning o'zini yuklash (oxirgi chora).
const INTRO_VIDEO_PATH = path.join(__dirname, 'assets', 'bunker-intro.mp4');
// video almashtirilsa hajmi o'zgaradi va eski file_id ishlatilmaydi
const INTRO_VIDEO_VERSION = fs.existsSync(INTRO_VIDEO_PATH) ? fs.statSync(INTRO_VIDEO_PATH).size : 0;
function introVideoUrl() {
  const base = process.env.SELF_URL || process.env.RENDER_EXTERNAL_URL || '';
  return base ? `${base.replace(/\/+$/, '')}/intro.mp4?v=${INTRO_VIDEO_VERSION}` : '';
}
const savedIntroId = () => (DB.introVideo && DB.introVideo.v === INTRO_VIDEO_VERSION ? DB.introVideo.id : null);
// true: video yuborildi. false: yuborilmadi (xato bo'lsa ham o'yin va salomlashuv to'xtab qolmaydi).
async function sendIntroVideo(ctx, caption, keyboard) {
  const attempts = [savedIntroId(), introVideoUrl(), { source: INTRO_VIDEO_PATH }].filter(Boolean);
  for (const video of attempts) {
    try {
      const message = await ctx.replyWithVideo(video, { caption, supports_streaming: true, ...keyboard });
      const id = message && message.video && message.video.file_id;
      if (id && id !== savedIntroId()) {
        DB.introVideo = { id, v: INTRO_VIDEO_VERSION };
        saveSoon();
      }
      return true;
    } catch (error) {
      // foydalanuvchi botni bloklagan bo'lsa qayta urinishdan foyda yo'q
      if (error && error.response && error.response.error_code === 403) return false;
      // Telegram file_id ni rad etsa, u o'chiriladi (oddiy aloqa uzilishida saqlanib qoladi)
      if (video === savedIntroId() && error && error.response && error.response.error_code === 400) {
        delete DB.introVideo;
        saveSoon();
      }
      console.warn('Welcome video delivery failed:', safeError(error));
      // Aloqa uzilganda video yetib borgan bo‘lishi mumkin. Takroriy nusxa yubormaymiz.
      if (error?.response?.error_code !== 400) return false;
    }
  }
  return false;
}
// "Qoidalar videosi shu foydalanuvchiga ko'rsatildi" belgisi (doimiy saqlanadi, server qayta ishga tushsa ham yo'qolmaydi)
const hasSeenIntro = (from) => !!(from && DB.users[from.id] && DB.users[from.id].introSeen);
function setIntroSeen(from, value) {
  const u = from && DB.users[from.id];
  if (!u) return;
  if (value) u.introSeen = true;
  else delete u.introSeen;
  saveSoon();
}
// Foydalanuvchiga video FAQAT BIR MARTA yuboriladi. Belgi yuborishdan OLDIN qo'yiladi (ikki marta tez bosilsa ikki marta ketmasin),
// yuborilmasa qaytariladi (keyingi safar yana uriniladi).
async function sendIntroOnce(ctx, caption, keyboard) {
  if (ctx.chat.type !== 'private' || hasSeenIntro(ctx.from)) return false;
  setIntroSeen(ctx.from, true);
  const sent = await sendIntroVideo(ctx, caption, keyboard);
  if (!sent) setIntroSeen(ctx.from, false);
  return sent;
}

bot.start(async (ctx) => {
  const payload = ctx.startPayload || '';
  if (payload === 'rules') return sendRules(ctx);
  if (!payload.startsWith('join_')) {
    const caption = 'Salom! Men BUNKER o\'yini botiman 🛡\n\nMeni guruhga qo\'shing va /bunker yozing. O\'yinchilar "Qo\'shilish" tugmasini bosib, shu yerda karta oladi.\n\nO\'yin qoidasini o\'rganish uchun pastdagi tugmani bosing 👇';
    const keyboard = Markup.inlineKeyboard([
      [Markup.button.url('➕ Guruhga qo\'shish', `https://t.me/${BOT_USERNAME}?startgroup=true`)],
      [Markup.button.callback(RULES_BTN, 'rules_open')]
    ]);
    if (ctx.chat.type === 'private') {
      // Menyu videoni kutmaydi, video esa alohida yuboriladi.
      try {
        await ctx.reply(caption, keyboard);
      } catch (e) {
        if (e?.response?.error_code === 403) return;
        throw e;
      }
      sendIntroVideo(ctx, '📖 BUNKER qoidalari', {})
        .then(sent => { if (sent) setIntroSeen(ctx.from, true); })
        .catch(e => console.warn('Video xatosi:', safeError(e)));
    } else {
      await ctx.reply(caption, keyboard);
    }
    if (isAdmin(ctx) && ctx.chat.type === 'private') await ctx.reply('🛠 Boshqaruv tugmalari pastda 👇', adminKeyboard());
    return;
  }
  const g = games[payload.slice(5)];
  const name = ctx.from.first_name || ctx.from.username || 'O\'yinchi';
  const r = joinPlayer(g, ctx.from.id, name); // qo'shilish darhol bo'ladi, video uni kutdirmaydi
  if (r.ok) refreshLobby(g);
  // "Qo'shilish" orqali birinchi marta kirgan o'yinchiga qoidalar videosi (faqat bir marta)
  sendIntroOnce(
    ctx,
    '📖 BUNKER qoidalari\n\nVideoni oxirigacha ko\'ring, o\'yin shunday o\'ynaladi. Batafsil yozma qoida uchun pastdagi tugmani bosing 👇',
    Markup.inlineKeyboard([[Markup.button.callback(RULES_BTN, 'rules_open')]])
  ).catch((e) => console.log('Video xatosi:', safeError(e)));
  await ctx.reply(r.text, htmlKb([backRow(g)]));
});

bot.action(/^start_([A-Z0-9]+)$/, async (ctx) => {
  const g = games[ctx.match[1]];
  if (!g || g.started || g.finished) return ctx.answerCbQuery('O\'yin boshlangan yoki yopilgan.');
  if (!(await canManage(ctx, g))) {
    return ctx.answerCbQuery('Faqat xona egasi yoki guruh adminlari boshlaydi.', { show_alert: true });
  }
  // yuqoridagi tekshiruvda kutish bo'lgani uchun holatni qayta tekshiramiz (ikki marta bosilsa, o'yin ikki marta boshlanmasin)
  if (g.started || g.finished) return ctx.answerCbQuery('O\'yin boshlangan yoki yopilgan.');
  if (g.players.length < MIN_PLAYERS) {
    return ctx.answerCbQuery(`Kamida ${MIN_PLAYERS} o'yinchi kerak.`, { show_alert: true });
  }
  g.started = true;
  await ctx.answerCbQuery();
  await beginGame(g);
});

bot.action(/^rev_([A-Z0-9]+)_(\w+)$/, async (ctx) => {
  const g = games[ctx.match[1]];
  const r = await revealAttr(g, ctx.from.id, ctx.match[2]);
  if (!r.ok) return ctx.answerCbQuery(r.text, { show_alert: true });
  await ctx.answerCbQuery(r.text);
  const p = findPlayer(g, ctx.from.id);
  try {
    await ctx.editMessageText(cardText(g, p, false), htmlKb([backRow(g)]));
  } catch (e) {}
});

bot.action(/^skip_([A-Z0-9]+)$/, async (ctx) => {
  const g = games[ctx.match[1]];
  if (!g || g.finished || g.phase !== 'discuss') return ctx.answerCbQuery('Muhokama tugagan.');
  if (!(await canManage(ctx, g))) {
    return ctx.answerCbQuery('Faqat xona egasi yoki guruh adminlari o\'tkaza oladi.', { show_alert: true });
  }
  await ctx.answerCbQuery();
  await afterDiscuss(g);
});

// "Tayyorman": tiriklarning yarmidan ko'pi bossa, muhokama tugaydi
bot.action(/^ready_([A-Z0-9]+)$/, async (ctx) => {
  const g = games[ctx.match[1]];
  if (!g || g.finished || g.phase !== 'discuss') return ctx.answerCbQuery('Muhokama tugagan.');
  const p = findPlayer(g, ctx.from.id);
  if (!p || !p.alive) return ctx.answerCbQuery('Faqat tirik o\'yinchilar bosa oladi.', { show_alert: true });
  const on = !g.ready.has(p.id);
  if (on) g.ready.add(p.id);
  else g.ready.delete(p.id);
  await ctx.answerCbQuery(on ? 'Siz tayyorsiz ✅' : 'Tayyorlik bekor qilindi');
  if (g.finished || g.phase !== 'discuss') return;
  if (g.ready.size >= readyNeed(g)) return afterDiscuss(g);
  liveRefresh(g);
});

// ⚡ Imkoniyat: tugma bosilganda o'yinchiga SHAXSIY chatda tavsif va tugmalar yuboriladi (hech kim ko'rmaydi)
bot.action(/^pw_([A-Z0-9]+)$/, async (ctx) => {
  const g = games[ctx.match[1]];
  const p = g && !g.finished ? findPlayer(g, ctx.from.id) : null;
  if (!p || !p.alive || !p.pw) return ctx.answerCbQuery("Siz o'yinda emassiz yoki haydalgansiz.", { show_alert: true });
  if (p.pw.used) return ctx.answerCbQuery('Imkoniyatingiz allaqachon ishlatilgan.', { show_alert: true });
  const info = POWER_INFO[p.pw.mech];
  if (!info.phases.includes(g.phase)) {
    return ctx.answerCbQuery(`Hozir emas. Bu imkoniyat faqat ${info.when} ishlatiladi.`, { show_alert: true });
  }
  await ctx.answerCbQuery('Shaxsiy chatga yubordim 📩');
  const { main, hint } = splitHint(p.card.power);
  let text = `⚡ <b>Sizning imkoniyatingiz</b>\n<b>${esc(main)}</b>\n<i>${esc(hint)}</i>\n\nBir marta ishlatiladi. Qaytarib bo'lmaydi.`;
  const rows = [];
  if (info.target === null) {
    rows.push([Markup.button.callback('✅ Ishlatish', `pwu_${g.code}`)]);
  } else if (info.target === 'player') {
    text += '\n\nKimga ishlatasiz?';
    const list = (p.pw.mech === 'mark' ? g.voteCandidates || [] : alive(g)).filter((q) => q.alive && q.id !== p.id);
    for (let i = 0; i < list.length; i += 2) {
      rows.push(list.slice(i, i + 2).map((q) => Markup.button.callback(short(q.name, 24), `pwt_${g.code}_${q.id}`)));
    }
  } else {
    text += '\n\nQaysi yopiq kartangizni almashtirasiz?';
    const own = ATTRS.filter((a) => POOLS[a.key] && !p.revealed.includes(a.key));
    for (let i = 0; i < own.length; i += 2) {
      rows.push(own.slice(i, i + 2).map((a) => Markup.button.callback(`${a.icon} ${a.label}`, `pws_${g.code}_${a.key}`)));
    }
  }
  rows.push(backRow(g));
  await say(p.id, text, htmlKb(rows));
});

async function finishPower(ctx, g, arg) {
  const r = usePower(g, ctx.from.id, arg);
  await ctx.answerCbQuery(r.ok ? 'Bajarildi ✅' : r.text, { show_alert: !r.ok });
  if (!r.ok) return;
  try {
    await ctx.editMessageText(`⚡ ${r.text}`);
  } catch (e) {}
  if (r.group) await say(g.chatId, r.group);
}
bot.action(/^pwu_([A-Z0-9]+)$/, (ctx) => finishPower(ctx, games[ctx.match[1]], null));
bot.action(/^pwt_([A-Z0-9]+)_(\d+)$/, (ctx) => finishPower(ctx, games[ctx.match[1]], ctx.match[2]));
bot.action(/^pws_([A-Z0-9]+)_(\w+)$/, (ctx) => finishPower(ctx, games[ctx.match[1]], ctx.match[2]));

bot.action(/^vote_([A-Z0-9]+)_(\d+)$/, async (ctx) => {
  const g = games[ctx.match[1]];
  const r = await castVote(g, ctx.from.id, Number(ctx.match[2]));
  return ctx.answerCbQuery(r.text, { show_alert: !r.ok });
});

// bot egasi "Xabar yozish" tugmasini bosgandan keyin yozgan oddiy matn -> ko'rib chiqish va tasdiqlash
bot.on('text', async (ctx, next) => {
  const text = ctx.message.text;
  if (ctx.chat.type !== 'private' || !isAdmin(ctx) || !adminInput || text.startsWith('/')) return next();
  if (text.length > 4000) return ctx.reply('Xabar juda uzun (4000 belgidan oshmasin). Qisqaroq yozing.');
  pendingDirect = { id: adminInput.id, label: adminInput.label, isG: adminInput.isG, text };
  adminInput = null;
  await ctx.reply(
    `📩 "${pendingDirect.label}" ga quyidagi xabar yuboriladi:\n\n${short(text, 3000)}`,
    Markup.inlineKeyboard([[Markup.button.callback('✅ Yuborish', 'adm_mgo'), Markup.button.callback('❌ Bekor qilish', 'adm_mcancel')]])
  );
});

bot.catch((err) => console.log('Xato:', safeError(err)));

// ---------- ISHGA TUSHIRISH ----------
// Telegraf bir to'plam xabarlar to'liq bajarilmaguncha yangilarini olmaydi. Uzun ish (o'yinni boshlash,
// ko'p xabar yuborish) hamma guruhlarda tugmalarni qotirib qo'ymasligi uchun ishlov berish orqada davom etadi.
function detachUpdates(b) {
  const pending = new Set();
  const handle = b.handleUpdate.bind(b);
  b.handleUpdate = (...args) => {
    const task = handle(...args).catch(e => console.log('update xatosi:', safeError(e)));
    pending.add(task);
    task.finally(() => pending.delete(task));
    return Promise.resolve();
  };
  return () => Promise.allSettled([...pending]);
}
// opts.handlers=false: jarayon darajasidagi (SIGTERM, uncaughtException) ishlovchilar o'rnatilmaydi (testlar uchun)
function startServer(opts) {
  opts = Object.assign({ handlers: true, exit: (code) => process.exit(code) }, opts);
  gamePersister.reset(); // tiklash tugamaguncha hech narsa yozilmaydi
  const drain = opts.handlers ? detachUpdates(bot) : async () => {};
  let lastPoll = null;
  let polling = false;
  function status() {
    const age = lastPoll === null ? null : Math.floor((Date.now() - lastPoll) / 1000);
    const ok = !stopping && polling && age !== null && age < 120 && !restoreGate;
    return { ok, telegram: { polling, lastSuccessSecAgo: age } };
  }
  const app = express();
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  app.get('/', (req, res) => res.send('BUNKER bot ishlayapti'));
  app.get('/intro.mp4', (req, res) => res.sendFile(INTRO_VIDEO_PATH));
  app.get('/healthz', (req, res) => {
    const state = status();
    return res.status(state.ok ? 200 : 503).json({
      ...state,
      uptimeSec: Math.round(process.uptime()),
      games: Object.values(games).filter((g) => !g.finished).length,
      queue: bot.telegram.limiter ? bot.telegram.limiter.stats() : null
    });
  });
  const httpServer = app.listen(process.env.PORT || 3000);

  // Telegram so'rovlari tezlik navbatidan o'tadi (429 dan himoya)
  try {
    if (process.env.SEND_QUEUE !== '0') {
      const q = installSendQueue(bot.telegram, {
        globalRps: Number(process.env.TG_GLOBAL_RPS || 25),
        privateGapMs: Number(process.env.TG_PRIVATE_GAP_MS || 1000),
        groupGapMs: Number(process.env.TG_GROUP_GAP_MS || 1100)
      });
      if (!q) console.log('Xabar navbati o\'rnatilmadi (telegram.callApi topilmadi): bot navbatsiz ishlaydi');
    }
  } catch (e) {
    console.log('Xabar navbatini o\'rnatib bo\'lmadi:', safeError(e));
  }

  // Telegram bilan aloqa uzilsa (masalan ECONNRESET), bot o'chib qolmasligi uchun qayta urinadi
  let stopping = false;
  if (typeof bot.telegram.callApi === 'function') {
    const api = bot.telegram.callApi.bind(bot.telegram);
    bot.telegram.callApi = async (method, payload, extra) => {
      if (method !== 'getUpdates' || !payload?.timeout) return api(method, payload, extra);
      try {
        // Birinchi tekshiruvda 50 soniya kutmasdan Telegram javobini olamiz.
        const updates = await api(method, polling ? payload : { ...payload, timeout: 1 }, extra);
        lastPoll = Date.now();
        polling = true;
        return updates;
      } catch (e) {
        polling = false;
        throw e;
      }
    };
  }
  async function launchWithRetry() {
    for (let attempt = 1; !stopping; attempt++) {
      try {
        await bot.launch({ dropPendingUpdates: false });
        return;
      } catch (e) {
        polling = false;
        if (stopping) return;
        const wait = Math.min(30000, 3000 * attempt);
        console.log(`launch xatosi (${attempt}-urinish):`, safeError(e), `— ${wait / 1000} soniyadan keyin qayta uriniladi`);
        await new Promise((r) => setTimeout(r, wait));
      }
    }
  }

  // Saqlangan o'yinlarni tiklash. Yangi nusxa ishga tushganda eski nusxa hali o'yinlarni yuritayotgan bo'lishi mumkin
  // (yangi kod yuklash paytida), shuning uchun Supabase bilan ishlaganda biroz kutamiz: eski nusxa oxirgi holatni
  // saqlab o'chib bo'lgach o'qiymiz. Shu vaqtgacha kelgan tugma bosishlar kutib turadi (restoreGate).
  let openGate;
  restoreGate = new Promise((r) => (openGate = r));
  async function restoreAll() {
    try {
      const delay = Number(process.env.RESTORE_DELAY_SEC || (remote.enabled ? 8 : 0)) * 1000;
      if (delay) await sleep(delay);
      const r = await gamePersister.read();
      if (r) restoreAndResume(r);
    } catch (e) {
      console.log("O'yinlarni tiklashda xato:", safeError(e));
    } finally {
      gamePersister.markReady();
      restoreGate = null;
      openGate();
    }
  }

  let restored = Promise.resolve();
  const ready = loadDB()
    .catch((e) => console.log('loadDB xatosi:', safeError(e)))
    .then(() => {
      restored = restoreAll();
      return opts.handlers ? restored.then(launchWithRetry) : launchWithRetry();
    });

  // o'yinlar holati o'zgarganda 2 soniya ichida saqlanadi; Supabase ulanmay qolgan bo'lsa qayta uriniladi
  const persistTimer = setInterval(() => gamePersister.tick(false), 2000);
  if (persistTimer.unref) persistTimer.unref();
  const retryTimer = setInterval(async () => {
    try {
      const r = await gamePersister.retryRemote();
      if (r) restoreAndResume(r);
      if (await statsStore.reconcile(DB)) {
        ensureSettings();
        applySettings();
        console.log("Statistika Supabase'dan keyinroq yuklandi");
      }
    } catch (e) {
      console.log('qayta ulanish xatosi:', safeError(e));
    }
  }, 20000);
  if (retryTimer.unref) retryTimer.unref();

  // Render bepul rejasi 15 daqiqa so'rovsiz qolsa uxlatadi. Bot tashqariga ulanib ishlagani uchun uni hech kim uyg'ota olmaydi,
  // shuning uchun o'z manziliga vaqti-vaqti bilan so'rov yuboriladi. O'chirish: KEEP_ALIVE=0
  const selfUrl = process.env.SELF_URL || process.env.RENDER_EXTERNAL_URL || '';
  if (selfUrl && process.env.KEEP_ALIVE !== '0' && typeof fetch === 'function') {
    const ping = setInterval(() => {
      fetch(selfUrl.replace(/\/+$/, '') + '/healthz').catch(() => {});
    }, 10 * 60 * 1000);
    if (ping.unref) ping.unref();
  }

  // kutilmagan xato butun botni (va barcha o'yinlarni) to'xtatib qo'ymasligi uchun
  if (opts.handlers) {
    process.on('unhandledRejection', (e) => console.log('Ushlanmagan xato:', safeError(e)));
    process.on('uncaughtException', (e) => console.log('Kutilmagan xato:', safeError(e)));
  }

  // To'g'ri o'chirish: oxirgi holat saqlanadi (o'yinlar ham), keyin chiqiladi
  async function shutdown(sig) {
    if (stopping) return;
    stopping = true;
    try { bot.stop(sig); } catch (_) {}
    clearInterval(persistTimer);
    clearInterval(retryTimer);
    clearInterval(cleanTimer);
    // Yangi xabar olishni to‘xtatib, boshlangan ishlarni saqlashdan oldin kutamiz.
    await Promise.race([Promise.allSettled([restored, drain()]), sleep(10000)]);
    await Promise.race([Promise.allSettled([saveNow(), gamePersister.tick(true)]), sleep(8000)]);
    try {
      httpServer.close();
    } catch (e) {}
    opts.exit(0);
  }
  if (opts.handlers) {
    process.once('SIGINT', () => shutdown('SIGINT'));
    process.once('SIGTERM', () => shutdown('SIGTERM'));
  }

  // Tugagan eski o'yinlarni tozalash
  const cleanTimer = setInterval(() => {
    const now = Date.now();
    for (const code of Object.keys(games)) {
      const g = games[code];
      // tashlab ketilgan xonalar (3 soat) va juda uzoq cho'zilgan o'yinlar (6 soat) yopiladi
      if (!g.finished && now - g.createdAt > (g.started ? 6 : 3) * 3600 * 1000) closeGame(g);
      if (g.finished && now - g.createdAt > 3600 * 1000) delete games[code];
    }
  }, 600 * 1000);
  if (cleanTimer.unref) cleanTimer.unref();

  // ready: boshlanish tugadi; restored: saqlangan o'yinlar tiklandi
  return { ready, status, restoredPromise: () => restored, shutdown, httpServer };
}
if (require.main === module) startServer();

module.exports = { _start: startServer, _detachUpdates: detachUpdates, _game: { shortName, DISASTERS, ASSET_DIR, OUT_IMAGES, sayPhoto, photoIds, liveRender, startRound, afterDiscuss, startVote, endVote, finishGame, usePower, weightedTally, newFx, POWER_INFO, ATTRS, nothingToReveal, readyNeed, barLine, shuffle, setTimer, fixClashes, makeCard, makeDraws, closeSoon, resumeGame, restoreGameList, restoreAndResume, gamePersister }, _admin: { trackMiddleware, trackUser, trackChat, loadDB, saveNow, getDB: () => DB, viewStats, viewNew, viewActive, viewChats, viewLive, viewBroadcast, viewUsers, viewUser, viewGroups, viewGroup, viewSettings, findUsers, ensureSettings, getSetting, applySettings, SETTING_DEFS, getLimits: () => ({ MIN_PLAYERS, REVEAL_SEC, DISCUSS1_SEC, DISCUSS2_SEC, VOTE_SEC, REVOTE_SEC, BETWEEN_SEC, KICK_GRACE_SEC }) }, bot, games, chatGame, createRoom, joinPlayer, beginGame, revealAttr, castVote, alive, findPlayer };
