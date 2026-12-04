// Bibliophile bot: instant 🔍 button.
// Telegram sends every message and button press here (webhook); when someone in the association's
// chat asks for a search, this starts the GitHub workflow at once. The search itself runs on GitHub.
//
// Cloudflare settings (Worker → Settings → Variables and Secrets):
//   TELEGRAM_BOT_TOKEN  secret  the bot token from @BotFather
//   TELEGRAM_CHAT_ID    text    the association's chat id (only this chat can start a search)
//   GITHUB_TOKEN        secret  fine-grained token: this repository only, "Actions: Read and write"
//   GITHUB_REPO         text    NourBenHadjAbdallah/bibliophile_bot
//   WEBHOOK_SECRET      secret  any long random text (protects /telegram and /setup)
// After saving them, open once:  https://<your-worker>.workers.dev/setup?key=<WEBHOOK_SECRET>

const WORKFLOW = 'search-button.yml';
const MIN_GAP_MIN = 60; // at most one search an hour, to stay polite with the sites we read
const SEARCH_BUTTON = '🔍 ابحث عن تمويلات الآن';
const KEYBOARD = { keyboard: [[{ text: SEARCH_BUTTON }]], resize_keyboard: true, is_persistent: true };

export default {
  async fetch(request, env, ctx) {
    const url = new URL(request.url);

    // One-time setup: points the bot at this Worker and adds the /search command to the bot menu.
    if (url.pathname === '/setup') {
      if (!env.WEBHOOK_SECRET || url.searchParams.get('key') !== env.WEBHOOK_SECRET) return new Response('Forbidden', { status: 403 });
      const missing = ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'GITHUB_TOKEN', 'GITHUB_REPO'].filter(k => !env[k]);
      if (missing.length) return new Response('Missing settings: ' + missing.join(', '), { status: 500 });
      // Settings pasted with a space or a line break at the end are a common mistake: say so plainly.
      const spaced = ['TELEGRAM_BOT_TOKEN', 'TELEGRAM_CHAT_ID', 'GITHUB_TOKEN', 'GITHUB_REPO', 'WEBHOOK_SECRET'].filter(k => env[k] !== env[k].trim());
      if (spaced.length) return new Response('These settings have a space or line break at the start or end: ' + spaced.join(', '), { status: 400 });
      if (!/^[A-Za-z0-9_-]{1,256}$/.test(env.WEBHOOK_SECRET)) return new Response('WEBHOOK_SECRET may only contain letters, digits, - and _ (no * or other symbols).', { status: 400 });
      try {
        await tg(env, 'setWebhook', { url: `${url.origin}/telegram`, secret_token: env.WEBHOOK_SECRET, allowed_updates: ['message', 'callback_query'], drop_pending_updates: true });
        await tg(env, 'setMyCommands', { commands: [{ command: 'search', description: 'ابحث عن تمويلات الآن' }] });
      } catch (e) {
        const hint = /unauthorized|not found/i.test(e.message) ? ' → TELEGRAM_BOT_TOKEN is wrong: copy it again from @BotFather (the grant bot, not the job bot).' : '';
        return new Response(`Telegram refused: ${e.message}${hint}`, { status: 500 });
      }
      const gh = await github(env, `/repos/${env.GITHUB_REPO}/actions/workflows/${WORKFLOW}`);
      return new Response(gh.ok ? 'OK: the bot now answers instantly. Send /start to the bot.' : `Webhook set, but GitHub said ${gh.status}: check GITHUB_TOKEN (Actions: Read and write on bibliophile_bot) and GITHUB_REPO.`);
    }

    if (url.pathname !== '/telegram' || request.method !== 'POST') return new Response('Bibliophile bot');
    // Only Telegram knows the secret: anything else is refused.
    if (request.headers.get('X-Telegram-Bot-Api-Secret-Token') !== env.WEBHOOK_SECRET) return new Response('Forbidden', { status: 403 });
    const update = await request.json().catch(() => null);
    if (update) ctx.waitUntil(handle(update, env).catch(e => console.error(e)));
    return new Response('ok'); // answer Telegram at once; the work continues in the background
  },
};

async function handle(u, env) {
  const msg = u.message || u.callback_query?.message;
  if (!msg || String(msg.chat.id) !== String(env.TELEGRAM_CHAT_ID)) return; // other chats are ignored
  let wantSearch = false;
  if (u.callback_query) {
    await tg(env, 'answerCallbackQuery', { callback_query_id: u.callback_query.id }).catch(() => {});
    wantSearch = u.callback_query.data === 'search';
  } else {
    const text = (msg.text || '').trim();
    if (/^\/search(@\w+)?\b/i.test(text) || text === SEARCH_BUTTON || /^ابحث/.test(text)) wantSearch = true;
    else if (/^\/(start|menu|help)(@\w+)?\b/i.test(text)) {
      return say(env, '📚 بوت تمويلات Bibliophile\n\n• كل يوم اثنين على الساعة 07:00 تصلكم القائمة الأسبوعية تلقائيًا.\n• للبحث الآن: اضغطوا الزر في الأسفل أو أرسلوا /search. يبدأ البحث فورًا وتصل النتيجة خلال 3 إلى 5 دقائق.');
    }
  }
  if (!wantSearch) return;

  // Already running, or searched less than an hour ago?
  const runs = await github(env, `/repos/${env.GITHUB_REPO}/actions/workflows/${WORKFLOW}/runs?per_page=1&event=workflow_dispatch`);
  const last = runs.ok ? (await runs.json()).workflow_runs?.[0] : null;
  if (last && ['queued', 'in_progress', 'waiting', 'pending', 'requested'].includes(last.status)) return say(env, '🔍 البحث جارٍ الآن، تصلكم النتيجة بعد قليل.');
  const ago = last ? Math.round((Date.now() - Date.parse(last.created_at)) / 60000) : Infinity;
  if (ago < MIN_GAP_MIN) return say(env, `⏳ آخر بحث كان منذ ${ago} دقيقة. أعيدوا المحاولة بعد ${MIN_GAP_MIN - ago} دقيقة.`);

  const r = await github(env, `/repos/${env.GITHUB_REPO}/actions/workflows/${WORKFLOW}/dispatches`, { method: 'POST', body: JSON.stringify({ ref: 'main' }) });
  if (r.status === 204) return say(env, '🔍 بدأ البحث في كل المصادر… تصلكم النتيجة خلال 3 إلى 5 دقائق.');
  console.error('GitHub dispatch failed', r.status, await r.text());
  return say(env, `⚠️ لم يبدأ البحث (GitHub ${r.status}). القائمة الأسبوعية تصل يوم الاثنين كالعادة.`);
}

function say(env, text) {
  return tg(env, 'sendMessage', { chat_id: env.TELEGRAM_CHAT_ID, text, reply_markup: KEYBOARD });
}

async function tg(env, method, body) {
  const r = await fetch(`https://api.telegram.org/bot${env.TELEGRAM_BOT_TOKEN}/${method}`, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
  const j = await r.json();
  if (!j.ok) throw new Error(`Telegram ${method}: ${j.description}`);
  return j.result;
}

function github(env, path, init = {}) {
  return fetch('https://api.github.com' + path, {
    ...init,
    headers: { Authorization: `Bearer ${env.GITHUB_TOKEN}`, Accept: 'application/vnd.github+json', 'X-GitHub-Api-Version': '2022-11-28', 'User-Agent': 'bibliophile-bot-worker', ...(init.body ? { 'Content-Type': 'application/json' } : {}) },
  });
}
