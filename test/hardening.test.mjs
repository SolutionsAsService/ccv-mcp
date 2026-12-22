import { test } from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { engineUrl, livekitConfig, livekitServerEnv, pageConfig, safeIdentity, sessionVtt, utteranceLogLine, offline } from '../src/policy.mjs';
import { MODEL_FILES, ensureModels, ensureLiveKit } from '../src/install.mjs';

const SRC = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'src');

test('an utterance log line carries size and length, never the words', () => {
  const line = utteranceLogLine('patient reports chest pain since Tuesday', 48000, 16000);
  assert.equal(line, 'utterance transcribed: 6 words, 3.0 s');
  for (const word of ['patient', 'chest', 'pain', 'Tuesday']) assert.ok(!line.includes(word));
});

test('no log call in the source interpolates transcribed text', () => {
  for (const file of readdirSync(SRC).filter((f) => f.endsWith('.mjs'))) {
    const src = readFileSync(path.join(SRC, file), 'utf8');
    const calls = src.match(/\blog\(`[^`]*`\)/g) ?? [];
    for (const call of calls) assert.ok(!/\$\{(heard|text|spoken|msg\.text)\b/.test(call), `${file}: ${call}`);
  }
});

test('the room server ccv starts gets new random keys each time', () => {
  const a = livekitConfig({}, 7880), b = livekitConfig({}, 7880);
  assert.equal(a.url, 'ws://127.0.0.1:7880');
  assert.equal(a.external, false);
  assert.ok(a.secret.length >= 32 && a.secret !== b.secret && a.key !== 'devkey');
  const env = livekitServerEnv(a, 7880);
  assert.equal(env.LIVEKIT_KEYS, `${a.key}: ${a.secret}`);
  assert.deepEqual(JSON.parse(env.LIVEKIT_CONFIG).bind_addresses, ['127.0.0.1']);
  // A computer with two networks answers only on the one it told the client about. Behind a router the address is not its own.
  const rtc = (ip) => JSON.parse(livekitServerEnv(a, 7880, ip, '127.0.0.1', { wifi: [{ address: '10.0.0.2' }], cable: [{ address: '192.168.1.5' }] }).LIVEKIT_CONFIG).rtc;
  assert.deepEqual(rtc('10.0.0.2').ips, { includes: ['10.0.0.2/32'] });
  assert.equal(rtc('203.0.113.9').ips, undefined);
});

test('the page leaves this computer only over HTTPS', () => {
  assert.equal(pageConfig({}).bind, '127.0.0.1');
  assert.equal(pageConfig({}).remote, false);
  assert.throws(() => pageConfig({ CCV_BIND: '0.0.0.0' }), /CCV_PUBLIC_URL/);
  assert.throws(() => pageConfig({ CCV_BIND: '0.0.0.0', CCV_PUBLIC_URL: 'https://v.example', CCV_NODE_IP: '10.0.0.2' }), /CCV_TLS_CERT/);
  assert.throws(() => pageConfig({ CCV_PUBLIC_URL: 'http://v.example' }), /https/);
  assert.throws(() => pageConfig({ CCV_PUBLIC_URL: 'https://v.example' }), /CCV_NODE_IP/);
  const p = pageConfig({ CCV_PUBLIC_URL: 'https://v.example/', CCV_NODE_IP: '10.0.0.2' });
  assert.equal(p.base, 'https://v.example');
  assert.ok(p.hosts.includes('v.example'));
});

test('session words are never sent to an engine over plain HTTP on a network', () => {
  assert.equal(engineUrl({}), null);
  assert.equal(engineUrl({ CCV_ENGINE_URL: 'http://127.0.0.1:8766/mcp' }), 'http://127.0.0.1:8766');
  assert.equal(engineUrl({ CCV_ENGINE_URL: 'https://engine.example' }), 'https://engine.example');
  for (const bad of ['http://engine.example', 'http://127.evil.example', 'ftp://127.0.0.1']) assert.throws(() => engineUrl({ CCV_ENGINE_URL: bad }), /https/);
});

test('an external LiveKit server needs real keys', () => {
  assert.throws(() => livekitConfig({ LIVEKIT_URL: 'wss://lk.example' }, 7880), /LIVEKIT_API_KEY/);
  assert.throws(() => livekitConfig({ LIVEKIT_URL: 'wss://lk.example', LIVEKIT_API_KEY: 'devkey', LIVEKIT_API_SECRET: 'x' }, 7880), /dev key pair/);
  assert.throws(() => livekitConfig({ LIVEKIT_URL: 'wss://lk.example', LIVEKIT_API_KEY: 'k', LIVEKIT_API_SECRET: 'secret' }, 7880), /dev key pair/);
  const c = livekitConfig({ LIVEKIT_URL: 'wss://lk.example', LIVEKIT_API_KEY: 'k1', LIVEKIT_API_SECRET: 's1' }, 7880);
  assert.equal(c.url, 'wss://lk.example');
  assert.equal(c.external, true);
});

test('participant identities are short ids, not free text', () => {
  assert.equal(safeIdentity('clinician-7'), 'clinician-7');
  assert.equal(safeIdentity('Jane Doe, DOB 1980'), 'browser');
  assert.equal(safeIdentity('x'.repeat(65)), 'browser');
  assert.equal(safeIdentity(null), 'browser');
  assert.equal(livekitConfig({ LK_IDENTITY: 'bad identity' }, 7880).identity, 'voice-host');
});

test('every model file is pinned to a commit and a SHA-256', () => {
  for (const m of MODEL_FILES) {
    assert.match(m.rev, /^[0-9a-f]{40}$/, m.file);
    assert.match(m.sha256, /^[0-9a-f]{64}$/, m.file);
  }
  assert.ok(!readFileSync(path.join(SRC, 'install.mjs'), 'utf8').includes('resolve/main'));
});

test('offline mode refuses to download anything', async () => {
  assert.equal(offline({ CCV_OFFLINE: '1' }), true);
  assert.equal(offline({}), false);
  const home = mkdtempSync(path.join(tmpdir(), 'ccv-offline-'));
  const before = process.env.CCV_OFFLINE;
  const realFetch = globalThis.fetch;
  globalThis.fetch = () => { throw new Error('network used in offline mode'); };
  process.env.CCV_OFFLINE = '1';
  try {
    await assert.rejects(ensureModels(home, () => {}), /CCV_OFFLINE is set and stt\/encoder\.int8\.onnx is not staged/);
    if (process.platform !== 'darwin') await assert.rejects(ensureLiveKit(home, () => {}), /CCV_OFFLINE is set and LiveKit is not staged/);
  } finally {
    globalThis.fetch = realFetch;
    if (before === undefined) delete process.env.CCV_OFFLINE; else process.env.CCV_OFFLINE = before;
    rmSync(home, { recursive: true, force: true });
  }
});

test('a captured session is labelled by who joined, in the order they spoke', () => {
  const vtt = sessionVtt({ startedAt: 1000, turns: [
    { from: 'client', start: 5000, end: 6500, text: 'Better,\n thanks --> really.' },
    { from: 'clinician', start: 900, end: 3000, text: 'How was the week?' },
    { from: 'browser-x1', start: 9000, end: 9500, text: 'Hello' },
  ] });
  assert.equal(vtt, 'WEBVTT\n\n1\n00:00:00.000 --> 00:00:02.000\n<v Clinician>How was the week?\n\n'
    + '2\n00:00:04.000 --> 00:00:05.500\n<v Client>Better, thanks -> really.\n\n3\n00:00:08.000 --> 00:00:08.500\n<v browser-x1>Hello\n');
});

test('the room page loads nothing from outside the host', () => {
  const web = path.join(SRC, '..', 'stack', 'web');
  for (const f of readdirSync(web)) assert.ok(!/https?:\/\//.test(readFileSync(path.join(web, f), 'utf8')), f);
});
