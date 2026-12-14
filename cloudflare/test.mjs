// Offline test of the bot: fake Telegram, fake GitHub, fake KV. Run: node test.mjs
import assert from 'node:assert/strict';
import worker from './worker.js';

const store = new Map();
const KV = {
  async delete(k) { store.delete(k); },
  async get(k, type) { const v = store.get(k); return v ? (type === 'json' ? JSON.parse(v.value) : v.value) : null; },
  async put(k, value, opts = {}) { store.set(k, { value, metadata: opts.metadata }); },
  async list({ prefix }) { return { keys: [...store].filter(([k]) => k.startsWith(prefix)).map(([name, v]) => ({ name, metadata: v.metadata })), list_complete: true }; },
};
const env = { TELEGRAM_BOT_TOKEN: 'T', TELEGRAM_CHAT_ID: '100', WEBHOOK_SECRET: 'whsec', API_KEY: 'apikey', USERS: KV, GITHUB_TOKEN: 'gh', GITHUB_REPO: 'me/bibliophile_bot' };
const sent = [], dispatches = [];
globalThis.fetch = async (url, init = {}) => {
  if (url.startsWith('https://api.github.com/')) {
    if (url.endsWith('/dispatches')) { dispatches.push(url); return new Response(null, { status: 204 }); }
    return Response.json({ workflow_runs: [] });
  }
  sent.push({ method: url.split('/').pop(), ...JSON.parse(init.body) }); return Response.json({ ok: true, result: {} });
};
const post = (update, secret = 'whsec') => worker.fetch(new Request('https://x/telegram', { method: 'POST', headers: { 'X-Telegram-Bot-Api-Secret-Token': secret }, body: JSON.stringify(update) }), env);
const msg = (id, text, first = 'Amine') => ({ message: { chat: { id, type: 'private' }, from: { id, first_name: first, username: 'amine_' + id }, text } });
const press = (from, data) => ({ callback_query: { id: 'cq', from: { id: from }, data, message: { chat: { id: from }, message_id: 7 } } });
const subs = async key => worker.fetch(new Request('https://x/subscribers', { headers: { Authorization: 'Bearer ' + key } }), env);
const status = id => JSON.parse(store.get('user:' + id).value).status;
const to = id => sent.filter(s => String(s.chat_id) === String(id));

// wrong secret → refused, nothing sent
assert.equal((await post(msg(200, '/start'), 'bad')).status, 403);
assert.equal(sent.length, 0);

// new user → "waiting" reply + admin gets name, username, id and Approve/Refuse
await post(msg(200, '/start'));
assert.match(to(200)[0].text, /انتظار|المسؤول/);
assert.match(to(100)[0].text, /New request[\s\S]*Amine[\s\S]*@amine_200[\s\S]*200/);
assert.equal(to(100)[0].reply_markup.inline_keyboard[0][0].callback_data, 'approve:200');

// waiting user cannot search (message or inline button), and Start again doesn't spam the admin
sent.length = 0;
await post(msg(200, '🔍 ابحث عن تمويلات الآن'));
await post(msg(200, '/start'));
await post(press(200, 'search'));
assert.equal(dispatches.length, 0);
assert.equal(to(100).length, 0);

// a non-admin cannot approve
await post(press(200, 'approve:200'));
assert.equal(status(200), 'pending');

// admin approves → user told, can search
sent.length = 0;
await post(press(100, 'approve:200'));
assert.equal(status(200), 'approved');
assert.match(to(200)[0].text, /تمت الموافقة/);
await post(msg(200, '/search'));
assert.equal(dispatches.length, 1);
assert.deepEqual(await (await subs('apikey')).json(), { chat_ids: ['200'] });
assert.equal((await subs('wrong')).status, 403);

// admin lists users, removes, user is locked out, asks again once, admin re-adds
sent.length = 0;
await post(msg(100, '👥 Users'));
assert.equal(to(100)[0].reply_markup.inline_keyboard[0][0].callback_data, 'remove:200');
await post(press(100, 'remove:200'));
assert.equal(status(200), 'removed');
assert.deepEqual(await (await subs('apikey')).json(), { chat_ids: [] });
sent.length = 0;
await post(msg(200, '/search'));
assert.equal(dispatches.length, 1);
assert.match(to(100)[0].text, /removed earlier/);
sent.length = 0; await post(msg(200, '/start'));
assert.equal(to(100).length, 0); // only one request a day reaches the admin
await post(msg(100, '/users'));
assert.equal(to(100).at(-1).reply_markup.inline_keyboard[0][0].callback_data, 'readd:200');
await post(press(100, 'readd:200'));
assert.equal(status(200), 'approved');

// refuse path
await post(msg(300, '/start', 'Sara'));
await post(press(100, 'refuse:300'));
assert.equal(status(300), 'refused');

// /stop
await post(msg(200, '/stop'));
assert.equal(status(200), 'stopped');

// admin always has access and gets the admin menu; groups ignored
sent.length = 0;
await post(msg(100, 'hello'));
assert.match(to(100)[0].text, /Admin menu/);
await post(msg(100, '/search'));
assert.equal(dispatches.length, 2);
sent.length = 0;
await post({ message: { chat: { id: -5, type: 'group' }, from: { id: 400 }, text: '/start' } });
assert.equal(sent.length, 0);

console.log('✅ all bot tests passed');
