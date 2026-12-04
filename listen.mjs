// Checks the bot's chat for a "search now" request (the 🔍 button or /search) and tells the workflow
// whether to run a search. Runs every 10 minutes on GitHub; it reads Telegram and answers, nothing else.
// Only the association's chat (TELEGRAM_CHAT_ID) can start a search.
import { existsSync, readFileSync, appendFileSync } from 'node:fs';
import { join, dirname } from 'node:path';
import { fileURLToPath } from 'node:url';

const HERE = dirname(fileURLToPath(import.meta.url));
const TOKEN = process.env.TELEGRAM_BOT_TOKEN;
const CHAT = String(process.env.TELEGRAM_CHAT_ID || '');
const MIN_GAP_MIN = 60; // at most one search an hour, to stay polite with the sites we read

if (!TOKEN || !CHAT) { console.error('TELEGRAM_BOT_TOKEN and TELEGRAM_CHAT_ID must be set.'); process.exit(1); }

async function tg(method, body = {}) {
  const r = await fetch(`https://api.telegram.org/bot${TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`);
  return j.result;
}

const SEARCH_BUTTON = '🔍 ابحث عن تمويلات الآن';
const keyboard = { keyboard: [[{ text: SEARCH_BUTTON }]], resize_keyboard: true, is_persistent: true };
const say = (text, extra = {}) => tg('sendMessage', { chat_id: CHAT, text, parse_mode: 'HTML', ...extra });

let updates;
try { updates = await tg('getUpdates', { timeout: 0, allowed_updates: ['message', 'callback_query'] }); }
catch (e) {
  // The Cloudflare Worker now receives the messages (webhook): nothing to do here.
  if (/webhook is active|Conflict/i.test(e.message)) { console.log('Webhook active: the Cloudflare Worker handles the button.'); process.exit(0); }
  throw e;
}
let wantSearch = false, wantMenu = false;
for (const u of updates) {
  const msg = u.message || u.callback_query?.message;
  if (!msg || String(msg.chat.id) !== CHAT) continue; // other chats are ignored
  if (u.callback_query) {
    await tg('answerCallbackQuery', { callback_query_id: u.callback_query.id, text: 'تم، جاري التحضير للبحث…' }).catch(() => {});
    if (u.callback_query.data === 'search') wantSearch = true;
    continue;
  }
  const text = (msg.text || '').trim();
  if (/^\/search(@\w+)?\b/i.test(text) || text === SEARCH_BUTTON || /^ابحث/.test(text)) wantSearch = true;
  else if (/^\/(start|menu|help)(@\w+)?\b/i.test(text)) wantMenu = true;
}
// Mark these updates as read, so the next check does not see them again.
if (updates.length) await tg('getUpdates', { offset: updates.at(-1).update_id + 1, timeout: 0 });

if (wantMenu && !wantSearch) {
  await tg('setMyCommands', { commands: [{ command: 'search', description: 'ابحث عن تمويلات الآن' }] }).catch(() => {});
  await say('📚 بوت تمويلات Bibliophile\n\n• كل يوم اثنين على الساعة 07:00 تصلكم القائمة الأسبوعية تلقائيًا.\n• للبحث الآن دون انتظار: اضغطوا الزر في الأسفل أو أرسلوا /search (تصل النتيجة خلال 10 إلى 20 دقيقة).', { reply_markup: keyboard });
}

let run = false;
if (wantSearch) {
  const statePath = join(HERE, 'state', 'seen.json');
  const last = existsSync(statePath) ? JSON.parse(readFileSync(statePath, 'utf8')).lastRun : null;
  const ago = last ? Math.round((Date.now() - Date.parse(last)) / 60000) : Infinity;
  if (ago < MIN_GAP_MIN) {
    await say(`⏳ آخر بحث كان منذ ${ago} دقيقة، ولم تمر ساعة بعد. أعيدوا المحاولة بعد ${MIN_GAP_MIN - ago} دقيقة.`, { reply_markup: keyboard });
  } else {
    await say('🔍 بدأ البحث في كل المصادر… تصلكم النتيجة خلال دقائق.', { reply_markup: keyboard });
    run = true;
  }
}

console.log(`updates: ${updates.length}, search: ${run}`);
if (process.env.GITHUB_OUTPUT) appendFileSync(process.env.GITHUB_OUTPUT, `run=${run}\n`);
