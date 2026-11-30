# bunker-survival-uz
BUNKER Telegram Multiplayer Survival Game

## Ishonchlilik (server qayta ishga tushsa, katta oqim kelsa)

**O'yinlar yo'qolmaydi.** Tugamagan o'yinlar (xona, karta, ovoz, taymer) har o'zgarishdan keyin 2 soniya ichida
saqlanadi (Supabase `games_0 ... games_15` qatorlari + `games.json` fayl). Server qayta ishga tushganda
o'yinlar tiklanadi va guruhga "Bot qayta ishga tushdi" deb yoziladi. Server o'chiq turgan vaqt o'yinchilarning
hisobiga o'tmaydi: bosqichda qolgan vaqt (kamida 10 soniya) bilan davom etadi, hech kim "karta ochmadi" deb
chiqarilmaydi. Tiklash tugamaguncha kelgan tugma bosishlar kutib turadi.

**Telegram limiti (429).** Barcha chiqish xabarlari tezlik navbatidan o'tadi (`sendqueue.js`): umumiy soniyasiga 25,
bitta chatga 1 soniya oraliq, o'yin xabarlari ommaviy tarqatishdan oldin. 429 kelsa Telegram aytgan vaqt kutiladi
va xabar qayta yuboriladi.

**Statistika.** Foydalanuvchilar 64 ta bo'lakka (`users_0 ... users_63`) bo'linadi, faqat o'zgargan bo'laklar yoziladi.
Supabase'dan o'qib bo'lmay qolsa, mavjud ma'lumot bo'sh holat bilan ustiga yozilmaydi.
Eski (bitta `main` qatori) formatdan birinchi ishga tushishda o'tiladi, eski nusxa `main_v1_backup` qatorida qoladi.
Eski kodga qaytish kerak bo'lsa: `main_v1_backup` qatorining `data` maydonini `main` qatoriga nusxalang.

**Render bepul reja.** 15 daqiqa so'rovsiz qolsa Render xizmatni uxlatadi. Bot o'z manziliga har 10 daqiqada
so'rov yuborib, uyg'oq turadi (`RENDER_EXTERNAL_URL` bo'lsa). O'chirish: `KEEP_ALIVE=0`.
Bepul reja oyiga 750 soat beradi: shuncha soat bitta xizmatni to'liq oyga yetkazadi, ikkita xizmat yetmaydi.

`GET /healthz` — bot ishlayaptimi, nechta o'yin ketyapti, navbatda nechta xabar bor.

## Sozlamalar (Render > Environment)

| O'zgaruvchi | Vazifasi |
|---|---|
| `BOT_TOKEN`, `BOT_USERNAME`, `ADMIN_ID` | bot va egasi |
| `SUPABASE_URL`, `SUPABASE_KEY` | doimiy saqlash (bo'lmasa fayl: Render'da qayta ishga tushsa o'chadi) |
| `RESTORE_DELAY_SEC` | tiklashdan oldin kutish, standart 8 (Supabase bilan). Yangi kod yuklanganda eski nusxa o'chib bo'lishi uchun |
| `KEEP_ALIVE` | `0` bo'lsa o'z-o'ziga so'rov yuborilmaydi |
| `SEND_QUEUE` | `0` bo'lsa xabar navbati o'chadi |
| `TG_GLOBAL_RPS`, `TG_PRIVATE_GAP_MS`, `TG_GROUP_GAP_MS` | navbat tezligi (25, 1000, 1100) |
| `GAMES_FILE`, `DATA_FILE` | fayl nusxalari yo'li |

## Testlar

```
npm install
npm test
```
