// Run with `node --test`. Uses an in-memory database, so focus.db is never touched.
process.env.FOCUS_DB = ':memory:';
const test = require('node:test');
const assert = require('node:assert/strict');
const { server } = require('./server.js');

let base;
test.before(() => new Promise(done => server.listen(0, '127.0.0.1', () => {
  base = `http://127.0.0.1:${server.address().port}`;
  done();
})));
test.after(() => server.close());

async function call(path, { cookie, body, method } = {}) {
  const r = await fetch(`${base}/api/${path}`, {
    method: method || (body ? 'POST' : 'GET'),
    headers: { 'content-type': 'application/json', ...(cookie && { cookie }) },
    body: body && JSON.stringify(body),
  });
  return { status: r.status, data: await r.json(), cookie: r.headers.get('set-cookie')?.split(';')[0] };
}
const join = (name, passcode) => call('join', { body: { name, passcode } });
const status = async (cookie, name) => (await call('board', { cookie })).data.users.find(u => u.name === name);

test('join: create, log in again, reject bad input', async () => {
  const a = await join('alice', 'pass1');
  assert.equal(a.status, 200);
  assert.match(a.cookie, /^sid=/);
  assert.equal((await join('ALICE', 'pass1')).data.name, 'alice'); // names are case-insensitive
  assert.equal((await join('alice', 'wrong')).status, 401);
  assert.equal((await join('x', 'pass1')).status, 400);
  assert.equal((await join('<script>', 'pass1')).status, 400);
  assert.equal((await join('carol', '12')).status, 400);
});

test('dashboard works without logging in', async () => {
  const { cookie } = await join('hana', 'pass1');
  await call('focus/start', { cookie, body: {} });
  const start = Date.now() + 3600e3;
  await call('plans', { cookie, body: { start, end: start + 1800e3 } });
  const { status, data } = await call('dashboard');
  assert.equal(status, 200);
  assert.ok(data.users.find(u => u.name === 'hana').focusing);
  assert.deepEqual(data.planned, [{ name: 'hana', start_ms: start, end_ms: start + 1800e3 }]); // running session not listed
  assert.equal(data.me, undefined);
});

test('everything except join, dashboard and share needs a session', async () => {
  assert.equal((await call('board')).status, 401);
  assert.equal((await call('me')).status, 401);
  assert.equal((await call('focus/start', { body: {} })).status, 401);
  assert.equal((await call('board', { cookie: 'sid=forged' })).status, 401);
});

test('start and stop focus show up on the board', async () => {
  const { cookie } = await join('dave', 'pass1');
  assert.ok(!(await status(cookie, 'dave')).focusing);
  await call('focus/start', { cookie, body: {} });
  await call('focus/start', { cookie, body: {} }); // second start is a no-op
  const on = await status(cookie, 'dave');
  assert.ok(on.focusing);
  assert.equal(on.until, null);
  assert.equal((await call('me', { cookie })).data.rows.length, 1);
  await call('focus/stop', { cookie, body: {} });
  assert.ok(!(await status(cookie, 'dave')).focusing);
});

test('plans switch focus on, and only the owner can delete them', async () => {
  const bob = (await join('bob', 'pass2')).cookie;
  const eve = (await join('eve', 'pass3')).cookie;
  const now = Date.now();

  assert.equal((await call('plans', { cookie: bob, body: { start: now + 60e3, end: now } })).status, 400);
  assert.equal((await call('plans', { cookie: bob, body: { start: now, end: now + 13 * 3600e3 } })).status, 400);
  assert.equal((await call('plans', { cookie: bob, body: { start: now - 3600e3, end: now } })).status, 400);

  assert.equal((await call('plans', { cookie: bob, body: { start: now - 1000, end: now + 60e3 } })).status, 200);
  const on = await status(eve, 'bob');
  assert.ok(on.focusing);
  assert.equal(on.until, now + 60e3);

  const later = await call('plans', { cookie: bob, body: { start: now + 3600e3, end: now + 7200e3 } });
  assert.equal((await call(`plans/${later.data.id}`, { cookie: eve, method: 'DELETE' })).status, 404);

  await call('focus/stop', { cookie: bob, body: {} }); // ends the current plan early, keeps the later one
  assert.ok(!(await status(eve, 'bob')).focusing);
  assert.equal((await call(`plans/${later.data.id}`, { cookie: bob, method: 'DELETE' })).status, 200);
});

test('share returns the network link and its QR code, no login needed', async () => {
  const { status, data } = await call('share');
  assert.equal(status, 200);
  assert.match(data.url, /^http:\/\/[\d.]+:\d+\/$/);
  assert.equal(new URL(data.url).port, String(server.address().port));
  assert.match(data.svg, /^<svg[^>]*viewBox/);
});

test('five wrong passcodes lock the username for a minute', async () => {
  await join('frank', 'right');
  for (let i = 0; i < 5; i++) assert.equal((await join('frank', 'wrong')).status, 401);
  assert.equal((await join('frank', 'right')).status, 429);
});
