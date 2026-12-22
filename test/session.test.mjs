import { test } from 'node:test';
import assert from 'node:assert/strict';
import { SessionDesk } from '../src/session.mjs';

const TICKET = `cap_${'a'.repeat(16)}.${'B'.repeat(43)}`;

// An engine that answers from a list, a room that only remembers whether the host left, and a clock the test moves.
function setup({ answers = {}, drain = async () => {} } = {}) {
  const calls = [], logs = [];
  const clock = { t: 1000 };
  const room = { left: false, name: 'r', present: () => ['clinician', 'client'], leave() { this.left = true; } };
  const desk = new SessionDesk({
    engineUrl: 'http://engine', openRoom: async () => room, drain, log: (l) => logs.push(l), now: () => clock.t,
    fetch: async (url, { method, body, headers }) => {
      calls.push({ url, method, body, auth: headers.authorization });
      const a = answers[method] ?? 200;
      if (a === 'down') throw new Error('refused');
      return { ok: a === 200, status: a, json: async () => (a === 200 ? {} : { message: `engine says ${a}` }) };
    },
  });
  const say = (from, start, text) => desk.turn({ from, start, end: start + 500, text });
  return { desk, calls, logs, clock, room, say, answers };
}

async function capturing(options) {
  const t = setup(options);
  await t.desk.open({ ticket: TICKET });
  t.desk.agree();
  t.desk.start();
  t.say('clinician', 1200, 'How was the week?');
  t.clock.t = 5000;
  return t;
}

test('a finished session goes to the engine once, and is then forgotten', async () => {
  const { desk, calls, room } = await capturing();
  await desk.end();
  assert.deepEqual(calls.map((c) => c.method), ['GET', 'POST']);
  assert.equal(calls[1].auth, `Bearer ${TICKET}`);
  assert.match(calls[1].body, /<v Clinician>How was the week\?/);
  assert.equal(desk.s.outcome, 'sent');
  assert.deepEqual([desk.s.turns, desk.s.ticket, room.left], [[], null, true]);
});

test('nothing is written down before the client agrees and the clinician starts, or after the end', async () => {
  const { desk, say, clock } = setup();
  await desk.open({ ticket: TICKET });
  assert.throws(() => desk.start(), /not agreed/);
  say('client', 1100, 'before');
  desk.agree();
  say('client', 1200, 'agreed, not started');
  clock.t = 2000;
  desk.start();
  say('client', 1900, 'began before the start');
  say('client', 2100, 'kept');
  say('browser', 2200, 'a stranger');
  assert.deepEqual(desk.s.turns.map((t) => t.text), ['kept']);
});

test('if the engine is down the words are held, and can be sent again', async () => {
  const { desk, answers } = await capturing({ answers: { POST: 'down' } });
  await desk.end();
  assert.equal(desk.s.state, 'held');
  assert.equal(desk.s.turns.length, 1);
  assert.match(desk.view('clinician').message, /could not be reached/);
  answers.POST = 200;
  await desk.send();
  assert.equal(desk.s.outcome, 'sent');
});

test('the client can stop at any moment before it is sent, and the words go', async () => {
  let release;
  const { desk, calls } = await capturing({ drain: () => new Promise((r) => { release = r; }) });
  const ending = desk.end(); // stopped while the last words are still being worked out
  await desk.drop('declined');
  release();
  await ending;
  assert.deepEqual([desk.s.state, desk.s.outcome, desk.s.turns.length], ['done', 'declined', 0]);
  assert.deepEqual(calls.map((c) => c.method), ['GET', 'DELETE']);
  await assert.rejects(desk.drop('declined'), /already been handed over/);
});

test('each link opens only its own page, and neither page is told the words', async () => {
  const { desk } = await capturing();
  const keys = desk.keys();
  assert.equal(desk.role(keys.clinician), 'clinician');
  assert.equal(desk.role(keys.client), 'client');
  for (const bad of ['', null, 'clinician', `${keys.client}x`]) assert.equal(desk.role(bad), null);
  for (const role of ['clinician', 'client']) assert.ok(!JSON.stringify(desk.view(role)).includes('week'));
  assert.ok(!('turns' in desk.view('client')));
});

test('a refused or malformed code opens nothing; the same code reopens its own session', async () => {
  const no = setup({ answers: { GET: 410 } });
  await assert.rejects(no.desk.open({ ticket: TICKET }), /engine says 410/);
  await assert.rejects(no.desk.open({ ticket: '../x' }), /not a capture code/);
  assert.equal(no.calls.length, 1);
  const { desk } = setup();
  const first = await desk.open({ ticket: TICKET });
  assert.deepEqual(await desk.open({ ticket: TICKET }), first);
  await assert.rejects(desk.open({}), /Another session/);
});

test('a session with a code is never written to a file, and one without is written once', async () => {
  const { desk } = await capturing();
  await assert.rejects(desk.save(() => assert.fail('wrote a file')), /Fidelity Engine/);
  const plain = setup();
  await plain.desk.open();
  plain.desk.agree(); plain.desk.start(); plain.say('client', 1500, 'Better'); plain.clock.t = 3000;
  await assert.rejects(plain.desk.save(() => { throw Object.assign(new Error('x'), { code: 'EEXIST' }); }), { code: 'EEXIST' });
  let vtt;
  assert.equal(await plain.desk.save((v) => { vtt = v; }), 1);
  assert.match(vtt, /<v Client>Better/);
  assert.equal(plain.desk.s.turns.length, 0);
});

test('logs carry states and counts, never words or codes', async () => {
  const { desk, logs } = await capturing();
  await desk.end();
  const all = logs.join('\n');
  assert.ok(!all.includes('week') && !all.includes(TICKET) && !Object.values(desk.keys()).some((k) => all.includes(k)));
});
