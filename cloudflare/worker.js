// Bibliophile bot, always on (Cloudflare Worker). Telegram sends every message and button press here.
// - Someone new presses Start → the admin gets their name, @username and id with ✅ Approve / ❌ Refuse.
// - Approved people get the Monday list and can press 🔍 (search now). Others get "waiting for approval".
// - The admin has 👥 Users (remove / add back anyone) and 🆕 Requests (people waiting), and always has access.
// - grants.mjs on GitHub reads the approved list from /subscribers and sends the results to all of them.
//
// Settings (wrangler.toml [vars] + secrets, see set-secrets.ps1):
//   TELEGRAM_BOT_TOKEN  secret  the bot token from @BotFather
//   TELEGRAM_CHAT_ID    secret  the admin's own Telegram id (the only one who can approve)
//   GITHUB_TOKEN        secret  fine-grained token: bibliophile_bot only, "Actions: Read and write"
//   WEBHOOK_SECRET      secret  letters, digits, - and _ ; Telegram sends it back on every update
//   API_KEY             secret  random text; GitHub (SUBSCRIBERS_KEY) uses it to read the approved list
//   GITHUB_REPO         var     NourBenHadjAbdallah/bibliophile_bot
//   USERS               KV namespace binding
// After deploying, open once:  https://<worker>.workers.dev/setup?key=<WEBHOOK_SECRET>

const WORKFLOW = 'search-button.yml';
const MIN_GAP_MIN = 60; // at most one search an hour (shared by everyone), to stay polite with the sites we read

const BTN_SEARCH = '🔍 ابحث عن تمويلات الآن';
const BTN_USERS = '👥 Users';
const BTN_REQUESTS = '🆕 Requests';
const USER_KEYBOARD = { keyboard: [[{ text: BTN_SEARCH }]], resize_keyboard: true, is_persistent: true };
const ADMIN_KEYBOARD = { keyboard: [[{ text: BTN_SEARCH }], [{ text: BTN_USERS }, { text: BTN_REQUESTS }]], resize_keyboard: true, is_persistent: true };

const esc = s => String(s ?? '').replace(/&/g, '&amp;').replace(/</g, '&lt;').replace(/>/g, '&gt;');
const today = () => new Date().toISOString().slice(0, 10);

function timingSafeEqual(a, b) {
  a = String(a || ''); b = String(b || '');
  if (!a || a.length !== b.length) return false;
  let diff = 0;
  for (let i = 0; i < a.length; i++) diff |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return diff === 0;
}

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  });
  const j = await r.json().catch(() => ({ ok: false, description: `HTTP ${r.status}` }));
  if (!j.ok) console.log(`Telegram ${method} failed: ${j.description}`);
  return j;
}
const say = (env, chat_id, text, extra = {}) => tg(env, 'sendMessage', { chat_id, text, parse_mode: 'HTML', disable_web_page_preview: true, ...extra });
const admin = env => String(env.TELEGRAM_CHAT_ID).trim();

function github(env, path, init = {}) {
  return fetch('https://api.github.com' + path, {
    ...init,
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'bibliophile-bot-worker', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
  });
}

// ---------- storage: one KV key per user, status kept in metadata so a list needs no extra reads ----------
const key = id => `user:${id}`;
const getUser = (env, id) => env.USERS.get(key(id), 'json');
const putUser = (env, u) => env.USERS.put(key(u.id), JSON.stringify(u), { metadata: { status: u.status, name: u.name, username: u.username || '', joined: u.joined } });
async function listUsers(env) {
  const out = []; let cursor;
  do {
    const page = await env.USERS.list({ prefix: 'user:', cursor });
    for (const k of page.keys) out.push({ id: k.name.slice(5), ...(k.metadata || {}) });
    cursor = page.list_complete ? undefined : page.cursor;
  } while (cursor);
  return out;
}

const who = u => `<b>${esc(u.name || 'No name')}</b>${u.username ? ' (@' + esc(u.username) + ')' : ''} · id <code>${esc(u.id)}</code>`;
const decisionButtons = id => ({ inline_keyboard: [[{ text: '✅ Approve', callback_data: `approve:${id}` }, { text: '❌ Refuse', callback_data: `refuse:${id}` }]] });

// ---------- search (admin and approved users) ----------
async function search(env, chatId, isAdmin) {
  const kb = { reply_markup: isAdmin ? ADMIN_KEYBOARD : USER_KEYBOARD };
  const runs = await github(env, `/repos/${env.GITHUB_REPO}/actions/workflows/${WORKFLOW}/runs?per_page=1&event=workflow_dispatch`);
  const last = runs.ok ? (await runs.json()).workflow_runs?.[0] : null;
  if (last && ['queued', 'in_progress', 'waiting', 'pending', 'requested'].includes(last.status)) return say(env, chatId, '🔍 البحث جارٍ الآن، تصلكم النتيجة بعد قليل.', kb);
  const ago = last ? Math.round((Date.now() - Date.parse(last.created_at)) / 60000) : Infinity;
  if (ago < MIN_GAP_MIN) return say(env, chatId, `⏳ آخر بحث كان منذ ${ago} دقيقة. أعيدوا المحاولة بعد ${MIN_GAP_MIN - ago} دقيقة.`, kb);

  const r = await github(env, `/repos/${env.GITHUB_REPO}/actions/workflows/${WORKFLOW}/dispatches`, { method: 'POST', body: JSON.stringify({ ref: 'main' }) });
  if (r.status === 204) return say(env, chatId, '🔍 بدأ البحث في كل المصادر… تصل الفرص الجديدة خلال 3 إلى 5 دقائق لكل الأعضاء.', kb);
  console.log('GitHub dispatch failed', r.status, await r.text().catch(() => ''));
  return say(env, chatId, `⚠️ لم يبدأ البحث (GitHub ${r.status}). القائمة الأسبوعية تصل يوم الاثنين كالعادة.`, kb);
}
const isSearch = text => /^\/search(@\w+)?\b/i.test(text) || text === BTN_SEARCH || /^ابحث/.test(text);

// ---------- messages ----------
async function onMessage(env, msg) {
  if (msg.chat?.type !== 'private') return; // groups are ignored
  const id = String(msg.from.id);
  const text = (msg.text || '').trim();

  if (id === admin(env)) {
    if (text === BTN_USERS || /^\/users\b/i.test(text)) return showUsers(env);
    if (text === BTN_REQUESTS || /^\/requests\b/i.test(text)) return showRequests(env);
    if (isSearch(text)) return search(env, id, true);
    return say(env, id, '👋 <b>Admin menu</b> (buttons below)\n🔍 <b>Search</b>: new funding calls now, sent to everyone approved.\n👥 <b>Users</b>: everyone who joined; remove or add back.\n🆕 <b>Requests</b>: people waiting for your approval.\n\nWhen someone presses Start, you get a message with ✅ Approve / ❌ Refuse.', { reply_markup: ADMIN_KEYBOARD });
  }

  const name = [msg.from.first_name, msg.from.last_name].filter(Boolean).join(' ');
  let u = await getUser(env, id);

  if (/^\/stop\b/i.test(text)) {
    if (u?.status === 'approved') {
      u.status = 'stopped'; u.decided = today(); await putUser(env, u);
      await say(env, admin(env), `👋 ${who(u)} stopped the bot (/stop).`);
    }
    return say(env, id, '🔕 لن تصلك رسائل البوت بعد الآن. أرسل /start لطلب الانضمام من جديد.', { reply_markup: { remove_keyboard: true } });
  }

  if (!u) {
    u = { id, name, username: msg.from.username || '', status: 'pending', joined: today() };
    await putUser(env, u);
    await say(env, admin(env), `🆕 <b>New request</b> for the Bibliophile bot:\n${who(u)}`, { reply_markup: decisionButtons(id) });
    return say(env, id, '📚 مرحبًا بك في بوت تمويلات جمعية Bibliophile.\n\n⏳ تم إرسال طلبك إلى المسؤول. ستصلك رسالة هنا عند الموافقة.');
  }
  if (u.status === 'approved') {
    if (isSearch(text)) return search(env, id, false);
    return say(env, id, '📚 بوت تمويلات Bibliophile\n\n• كل يوم اثنين على الساعة 07:00 تصلك القائمة الأسبوعية تلقائيًا.\n• للبحث الآن: اضغط الزر في الأسفل أو أرسل /search.\n• لإيقاف الرسائل: /stop', { reply_markup: USER_KEYBOARD });
  }
  if (u.status === 'pending') return say(env, id, '⏳ طلبك ما زال في انتظار موافقة المسؤول. شكرًا على صبرك.');
  if (u.status === 'stopped') {
    u.status = 'pending'; u.name = name || u.name; u.username = msg.from.username || u.username; await putUser(env, u);
    await say(env, admin(env), `🔁 ${who(u)} (had stopped) asks to join again.`, { reply_markup: decisionButtons(id) });
    return say(env, id, '⏳ تم إرسال طلبك من جديد. ستصلك رسالة هنا عند الموافقة.');
  }
  // Refused or removed: they may ask again; at most one request a day reaches the admin (no spam).
  if (await env.USERS.get(`asked:${id}`)) return say(env, id, '⏳ طلبك أُرسل للمسؤول. ستصلك رسالة هنا إذا تمت الموافقة.');
  await env.USERS.put(`asked:${id}`, '1', { expirationTtl: 86400 });
  await say(env, admin(env), `🔁 ${who(u)} (${u.status === 'removed' ? 'removed earlier' : 'refused earlier'}) asks to join again.`, { reply_markup: decisionButtons(id) });
  return say(env, id, '⏳ تم إرسال طلبك إلى المسؤول. ستصلك رسالة هنا إذا تمت الموافقة.');
}

async function showRequests(env) {
  const pending = (await listUsers(env)).filter(u => u.status === 'pending');
  if (!pending.length) return say(env, admin(env), '🆕 No one is waiting for approval.', { reply_markup: ADMIN_KEYBOARD });
  for (const u of pending.slice(0, 20)) await say(env, admin(env), `🆕 ${who(u)}\nasked on ${esc(u.joined)}`, { reply_markup: decisionButtons(u.id) });
  if (pending.length > 20) await say(env, admin(env), `…and ${pending.length - 20} more. Answer these first, then press 🆕 Requests again.`);
}

async function showUsers(env) {
  const users = await listUsers(env);
  if (!users.length) return say(env, admin(env), '👥 No one has joined yet. Share the bot link: t.me/bibliophil_bot', { reply_markup: ADMIN_KEYBOARD });
  const by = s => users.filter(u => u.status === s);
  const approved = by('approved');
  const lines = [`👥 <b>Users</b>: ${approved.length} approved · ${by('pending').length} waiting · ${by('stopped').length} stopped · ${by('refused').length + by('removed').length} refused/removed`];
  const icon = { approved: '✅', pending: '⏳', stopped: '🔕', refused: '❌', removed: '🚫' };
  for (const u of users.sort((a, b) => String(b.joined).localeCompare(String(a.joined))).slice(0, 50)) lines.push(`${icon[u.status] || '•'} ${who(u)} · ${esc(u.joined)}`);
  if (users.length > 50) lines.push(`…and ${users.length - 50} more.`);
  // One button per person: remove the approved ones, add back anyone else (removed, refused, stopped or waiting).
  const nameOf = u => u.name || u.username || u.id;
  const buttons = [
    ...approved.map(u => [{ text: `🚫 Remove ${nameOf(u)}`.slice(0, 60), callback_data: `remove:${u.id}` }]),
    ...users.filter(u => u.status !== 'approved').map(u => [{ text: `✅ Add ${nameOf(u)}`.slice(0, 60), callback_data: `readd:${u.id}` }]),
  ].slice(0, 60);
  return say(env, admin(env), lines.join('\n'), buttons.length ? { reply_markup: { inline_keyboard: buttons } } : { reply_markup: ADMIN_KEYBOARD });
}

// ---------- button presses ----------
async function onCallback(env, cq) {
  const done = text => tg(env, 'answerCallbackQuery', { callback_query_id: cq.id, ...(text ? { text } : {}) });
  const me = String(cq.from.id);
  const isAdmin = me === admin(env);

  // "🔍 ابحث الآن" under the weekly list.
  if (cq.data === 'search') {
    if (!isAdmin && (await getUser(env, me))?.status !== 'approved') return done('⏳ في انتظار موافقة المسؤول');
    await done();
    return search(env, me, isAdmin);
  }

  if (!isAdmin) return done('Only the admin can do this.');
  const [action, id] = String(cq.data || '').split(':');
  const u = await getUser(env, id);
  if (!u) return done('User not found.');
  const edit = text => tg(env, 'editMessageText', { chat_id: cq.message.chat.id, message_id: cq.message.message_id, text, parse_mode: 'HTML' });

  if (action === 'approve' || action === 'readd') {
    if (u.status === 'approved') return done('Already approved');
    u.status = 'approved'; u.decided = today(); await putUser(env, u);
    await env.USERS.delete(`asked:${id}`);
    await say(env, id, '✅ <b>تمت الموافقة!</b> مرحبًا بك في بوت تمويلات Bibliophile.\n\n• كل يوم اثنين على الساعة 07:00 تصلك قائمة فرص التمويل مع ملف Excel.\n• للبحث الآن: اضغط الزر في الأسفل.\n• لإيقاف الرسائل: /stop', { reply_markup: USER_KEYBOARD });
    if (action === 'approve') await edit(`✅ Approved: ${who(u)}`);
    else await say(env, admin(env), `✅ Added back: ${who(u)}`);
    return done(action === 'approve' ? 'Approved' : 'Added back');
  }
  if (action === 'refuse') {
    u.status = 'refused'; u.decided = today(); await putUser(env, u);
    await say(env, id, 'عذرًا، لم تتم الموافقة على طلبك.', { reply_markup: { remove_keyboard: true } });
    await edit(`❌ Refused: ${who(u)}`);
    return done('Refused');
  }
  if (action === 'remove') {
    if (u.status !== 'approved') return done('Already removed');
    u.status = 'removed'; u.decided = today(); await putUser(env, u);
    await say(env, id, 'تم إيقاف وصولك إلى بوت Bibliophile.', { reply_markup: { remove_keyboard: true } });
    await say(env, admin(env), `🚫 Removed: ${who(u)}`);
    return done('Removed');
  }
  return done('Unknown action');
}

// ---------- HTTP ----------
export default {
  async fetch(request, rawEnv) {
    // Settings pasted or piped with a trailing space / line break still work.
    const env = { USERS: rawEnv.USERS };
    for (const k of ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'GITHUB_TOKEN', 'GITHUB_REPO', 'WEBHOOK_SECRET', 'API_KEY']) env[k] = String(rawEnv[k] ?? '').trim();
    const url = new URL(request.url);

    // One-time setup: points the bot at this Worker and sets the command menu.
    if (url.pathname === '/setup') {
      if (!timingSafeEqual(url.searchParams.get('key'), env.WEBHOOK_SECRET)) return new Response('Forbidden', { status: 403 });
      const missing = ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'GITHUB_TOKEN', 'GITHUB_REPO', 'API_KEY'].filter(k => !env[k]);
      if (missing.length) return new Response('Missing settings: ' + missing.join(', '), { status: 500 });
      const set = await tg(env, 'setWebhook', { url: `${url.origin}/telegram`, secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
      if (!set.ok) return new Response('Telegram refused: ' + set.description, { status: 500 });
      await tg(env, 'setMyCommands', { commands: [{ command: 'start', description: 'طلب الانضمام / القائمة' }, { command: 'search', description: 'ابحث عن تمويلات الآن' }, { command: 'stop', description: 'إيقاف الرسائل' }] });
      await tg(env, 'setMyCommands', { scope: { type: 'chat', chat_id: Number(admin(env)) }, commands: [{ command: 'users', description: 'Users: remove / add back' }, { command: 'requests', description: 'People waiting for approval' }, { command: 'search', description: 'Search now' }] });
      const gh = await github(env, `/repos/${env.GITHUB_REPO}/actions/workflows/${WORKFLOW}`);
      return new Response(gh.ok ? 'OK: the bot now answers here. Send /start to the bot.' : `Webhook set, but GitHub said ${gh.status}: check GITHUB_TOKEN (Actions: Read and write on bibliophile_bot).`);
    }

    if (url.pathname === '/telegram' && request.method === 'POST') {
      if (!timingSafeEqual(request.headers.get('X-Telegram-Bot-Api-Secret-Token'), env.WEBHOOK_SECRET)) return new Response('Forbidden', { status: 403 });
      const update = await request.json().catch(() => null);
      try {
        if (update?.message) await onMessage(env, update.message);
        else if (update?.callback_query) await onCallback(env, update.callback_query);
      } catch (err) { console.log('update failed:', err.stack || err.message); }
      return new Response('ok'); // always 200, or Telegram retries the same update
    }

    // Read by grants.mjs on GitHub: the chat ids that get the lists (approved users; the admin is added there).
    if (url.pathname === '/subscribers' && request.method === 'GET') {
      const auth = (request.headers.get('Authorization') || '').replace(/^Bearer\s+/i, '');
      if (!timingSafeEqual(auth, env.API_KEY)) return new Response('Forbidden', { status: 403 });
      const ids = (await listUsers(env)).filter(u => u.status === 'approved').map(u => u.id);
      return Response.json({ chat_ids: ids });
    }

    // Opening the bot's address connects Telegram to it, if it isn't already (no secret needed: it can only point the bot here).
    if (url.pathname === '/' && env.TELEGRAM_BOT_TOKEN && env.WEBHOOK_SECRET) {
      const info = await tg(env, 'getWebhookInfo', {});
      if (info.ok && info.result?.url !== `${url.origin}/telegram`) {
        const set = await tg(env, 'setWebhook', { url: `${url.origin}/telegram`, secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
        if (!set.ok) return new Response('Telegram refused: ' + set.description, { status: 500 });
        await tg(env, 'setMyCommands', { commands: [{ command: 'start', description: 'طلب الانضمام / القائمة' }, { command: 'search', description: 'ابحث عن تمويلات الآن' }, { command: 'stop', description: 'إيقاف الرسائل' }] });
        await tg(env, 'setMyCommands', { scope: { type: 'chat', chat_id: Number(admin(env)) }, commands: [{ command: 'users', description: 'Users: remove / add back' }, { command: 'requests', description: 'People waiting for approval' }, { command: 'search', description: 'Search now' }] });
        return new Response('Bibliophile bot: connected to Telegram now. Send /start to the bot.');
      }
    }
    return new Response('Bibliophile bot');
  },
};
