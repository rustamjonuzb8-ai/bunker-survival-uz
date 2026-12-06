// Telegram so'rovlari uchun tezlik navbati.
//
// Telegram cheklovlari: butun bot bo'yicha ~30 xabar/soniya, bitta shaxsiy chatga ~1 xabar/soniya,
// bitta guruhga ~20 xabar/daqiqa. Cheklovdan oshsa Telegram "429 Too Many Requests" qaytaradi va
// xabar yetib bormaydi. Bu modul barcha chiqish so'rovlarini bitta joydan o'tkazadi:
//   - umumiy tezlikni (GLOBAL_RPS) va har bir chatga oraliqni saqlaydi;
//   - bitta chatga yuborilgan xabarlar tartibi buzilmaydi;
//   - o'yin xabarlari ("hi") ommaviy xabar tarqatishdan ("lo") oldin yuboriladi,
//     shuning uchun katta tarqatish o'yinni kutdirib qo'ymaydi;
//   - 429 kelsa, Telegram aytgan vaqt kutiladi va so'rov qayta yuboriladi.
const { AsyncLocalStorage } = require('async_hooks');

// faqat shu metodlar navbatdan o'tadi; qolganlari (getUpdates, answerCallbackQuery, getMe va h.k.) darhol ketadi
const THROTTLED = new Set([
  'sendMessage', 'sendPhoto', 'sendVideo', 'sendDocument', 'sendAnimation', 'sendAudio', 'sendVoice', 'sendSticker',
  'copyMessage', 'forwardMessage', 'editMessageText', 'editMessageCaption', 'editMessageReplyMarkup', 'deleteMessage'
]);

const lane = new AsyncLocalStorage();
// ommaviy xabar tarqatish kabi shoshilinch bo'lmagan ishlarni shu bilan o'rang: o'yin xabarlari ularga to'sqinlik qilmaydi
const lowPriority = (fn) => lane.run('lo', fn);

function retryAfterMs(e) {
  const r = e && e.response;
  const s = r && r.parameters && Number(r.parameters.retry_after);
  return Number.isFinite(s) && s > 0 ? s * 1000 : 3000;
}
const is429 = (e) => !!(e && e.response && e.response.error_code === 429);

function createLimiter(opts) {
  const o = Object.assign({ globalRps: 25, privateGapMs: 1000, groupGapMs: 1100, maxRetries: 4 }, opts || {});
  const now = () => Date.now();
  const hi = [];
  const lo = [];
  const chatNext = new Map(); // chatId -> shu chatga keyingi so'rov yuborish mumkin bo'lgan vaqt
  let globalNext = 0; // umumiy: keyingi so'rov yuborish mumkin bo'lgan vaqt
  let pausedUntil = 0; // 429 dan keyin hamma kutadi
  let timer = null;
  let timerAt = 0;
  let sentCount = 0;
  let retried = 0;

  const gapFor = (chatId) => (Number(chatId) < 0 ? o.groupGapMs : o.privateGapMs);

  function schedule(at) {
    const delay = Math.max(0, at - now());
    if (timer) clearTimeout(timer);
    timerAt = now() + delay;
    timer = setTimeout(pump, delay);
    if (timer.unref) timer.unref();
  }

  // navbatdan birinchi yuborishga tayyor so'rovni topadi (har chatning faqat eng birinchisi: tartib saqlanadi)
  function pickReady(queue, t) {
    const seen = new Set();
    let soonest = Infinity;
    for (let i = 0; i < queue.length; i++) {
      const it = queue[i];
      const key = it.chatId == null ? '__none' + i : String(it.chatId);
      if (seen.has(key)) continue;
      seen.add(key);
      const ready = it.chatId == null ? 0 : chatNext.get(String(it.chatId)) || 0;
      if (ready <= t) return { index: i, soonest: 0 };
      soonest = Math.min(soonest, ready);
    }
    return { index: -1, soonest };
  }

  function pump() {
    timer = null;
    const t = now();
    if (t < pausedUntil) return schedule(pausedUntil);
    if (t < globalNext) return schedule(globalNext);
    let queue = hi;
    let pick = pickReady(hi, t);
    let soonest = pick.soonest;
    if (pick.index < 0) {
      queue = lo;
      pick = pickReady(lo, t);
      soonest = Math.min(soonest, pick.soonest);
    }
    if (pick.index < 0) {
      if (soonest !== Infinity) schedule(soonest);
      return;
    }
    const it = queue.splice(pick.index, 1)[0];
    globalNext = t + 1000 / o.globalRps;
    if (it.chatId != null) chatNext.set(String(it.chatId), t + gapFor(it.chatId));
    dispatch(it);
    if (hi.length || lo.length) schedule(globalNext);
  }

  async function dispatch(it) {
    try {
      sentCount++;
      const r = await it.run();
      it.resolve(r);
    } catch (e) {
      if (is429(e) && !it.noRetry && it.tries < o.maxRetries) {
        it.tries++;
        retried++;
        const wait = retryAfterMs(e) + 200;
        pausedUntil = Math.max(pausedUntil, now() + wait);
        (it.lane === 'lo' ? lo : hi).unshift(it); // tartibni buzmaslik uchun oldinga qaytaramiz
        if (it.chatId != null) chatNext.set(String(it.chatId), pausedUntil);
        schedule(pausedUntil);
      } else {
        it.reject(e);
      }
    }
  }

  // noRetry: so'rov bir martalik oqimni (fayl) ishlatsa, qayta yuborib bo'lmaydi
  function enqueue(chatId, run, noRetry) {
    return new Promise((resolve, reject) => {
      const l = lane.getStore() === 'lo' ? 'lo' : 'hi';
      (l === 'lo' ? lo : hi).push({ chatId, run, resolve, reject, tries: 0, lane: l, noRetry: !!noRetry });
      // yangi so'rov boshqa chatga tegishli bo'lsa, u kutilayotgan taymerdan oldin ketishi mumkin
      const want = Math.max(globalNext, pausedUntil, now());
      if (!timer || timerAt > want) schedule(want);
    });
  }

  // eski chatlar yozuvlari xotirani to'ldirib yubormasligi uchun vaqti-vaqti bilan tozalanadi
  const gc = setInterval(() => {
    const t = now();
    for (const [k, v] of chatNext) if (v < t - 60000) chatNext.delete(k);
  }, 60000);
  if (gc.unref) gc.unref();

  return {
    enqueue,
    stats: () => ({ queued: hi.length + lo.length, queuedHi: hi.length, queuedLo: lo.length, sent: sentCount, retried, pausedMs: Math.max(0, pausedUntil - now()) }),
    stop: () => {
      clearInterval(gc);
      if (timer) clearTimeout(timer);
      timer = null;
    }
  };
}

// Javob juda kechiksa kutish to'xtatiladi: bitta osilib qolgan so'rov o'yinni ushlab turmasin.
// So'rovning o'zi bekor qilinmaydi (keyinroq yetib borishi mumkin), shuning uchun qayta yuborilmaydi.
// Sekin va xatoli so'rovlar logga yoziladi: qaysi metod necha soniya olgani ko'rinadi.
function timed(method, ms, slowMs, run) {
  const started = Date.now();
  const secs = () => ((Date.now() - started) / 1000).toFixed(1);
  let t = null;
  const limit = new Promise((_, reject) => {
    t = setTimeout(() => reject(new Error(`${method}: ${ms / 1000} soniyada javob kelmadi`)), ms);
  });
  return Promise.race([Promise.resolve().then(run), limit]).then(
    (r) => {
      clearTimeout(t);
      if (Date.now() - started >= slowMs) console.log(`sekin so'rov: ${method} ${secs()} s`);
      return r;
    },
    (e) => {
      clearTimeout(t);
      console.log(`so'rov xatosi: ${method} ${secs()} s`);
      throw e;
    }
  );
}

// payload ichida fayl oqimi (ReadStream) bormi? Bunday so'rovni 429 dan keyin qayta yuborib bo'lmaydi
function hasStream(payload) {
  if (!payload || typeof payload !== 'object') return false;
  return Object.values(payload).some((v) => v && typeof v === 'object' && v.source && typeof v.source.pipe === 'function');
}

// Telegraf'ning telegram.callApi metodini o'raydi: undan o'tadigan har bir so'rov navbatga tushadi.
function install(telegram, opts) {
  if (!telegram || typeof telegram.callApi !== 'function') return null; // kutilmagan tuzilma: navbatsiz ishlayveradi
  const limiter = createLimiter(opts);
  const orig = telegram.callApi.bind(telegram);
  const o = Object.assign({ timeoutMs: 8000, uploadTimeoutMs: 60000, slowMs: 3000 }, opts || {});
  telegram.callApi = function (method, payload, extra) {
    if (!THROTTLED.has(method)) return orig(method, payload, extra);
    const chatId = payload && payload.chat_id != null ? payload.chat_id : null;
    const stream = hasStream(payload);
    // video va fayl yuklash uzoqroq davom etadi
    const ms = stream || method === 'sendVideo' || method === 'sendDocument' ? o.uploadTimeoutMs : o.timeoutMs;
    // vaqt navbatda turgan paytdan emas, so'rov haqiqatan yuborilgandan boshlab hisoblanadi
    return limiter.enqueue(chatId, () => timed(method, ms, o.slowMs, () => orig(method, payload, extra)), stream);
  };
  telegram.limiter = limiter;
  return limiter;
}

module.exports = { createLimiter, install, lowPriority, THROTTLED, retryAfterMs };
