// Voice host: joins the LiveKit room, transcribes every remote mic and screen-audio track with
// Underdog Bark (STT), speaks replies with Paradee (TTS), and serves the browser page.
// Endpointing is energy-based with debounce only: an utterance ends after END_SILENCE_MS of quiet,
// and never before it, so nothing is force-sent. Barge-in cuts playback when the raw level stays loud.
import http from 'node:http';
import https from 'node:https';
import net from 'node:net';
import { readFileSync, writeFileSync } from 'node:fs';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { AccessToken } from 'livekit-server-sdk';
import { AudioSource, AudioFrame, AudioStream, LocalAudioTrack, Room, RoomEvent, TrackKind, TrackPublishOptions, TrackSource } from '@livekit/rtc-node';
import { loadStt, transcribePcm16k } from './stt.mjs';
import { loadParadee, synthesizeStream, SAMPLE_RATE as TTS_RATE } from './tts.mjs';
import { modelDir } from './install.mjs';
import { safeIdentity, utteranceLogLine } from './policy.mjs';
import { SessionDesk, SessionError } from './session.mjs';

const WEB = path.join(path.dirname(fileURLToPath(import.meta.url)), '..', 'stack', 'web');
const CLIENT_LIB = fileURLToPath(import.meta.resolve('livekit-client')).replace(/[^/\\]+$/, 'livekit-client.esm.mjs');
const TYPES = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css' };

// The page may load only what this host serves, and connect only to it and to the room.
const PAGE_POLICY = "default-src 'self'; connect-src 'self' ws: wss:; media-src 'self' blob: mediastream:; style-src 'self' 'unsafe-inline'";

const STT_RATE = 16000;
const FRAME_MS = 20;
const CAPTURE_RATE = 48000;
const CAPTURE_FRAME_MS = 10;
const DECIMATE = CAPTURE_RATE / STT_RATE;
const PER_TTS_FRAME = (TTS_RATE * FRAME_MS) / 1000;
const ENERGY_DBFS = Number(process.env.ENERGY_DBFS ?? -40);
const ENERGY_CONTINUE_DBFS = Number(process.env.ENERGY_CONTINUE_DBFS ?? -46);
const BARGE_DBFS = Number(process.env.BARGE_DBFS ?? -30);
const BARGE_FRAMES = Number(process.env.BARGE_MS ?? 250) / CAPTURE_FRAME_MS;
const MIN_SPEECH_FRAMES = Number(process.env.MIN_SPEECH_MS ?? 250) / CAPTURE_FRAME_MS;
const END_SILENCE_FRAMES = Number(process.env.END_SILENCE_MS ?? 800) / CAPTURE_FRAME_MS;
const PRE_ROLL_FRAMES = 20;
const ECHO_TAIL_MS = 800;
const BODY_MAX = 64 * 1024;

// Windowed-sinc low-pass (7.2 kHz cutoff at 48 kHz, Hann window, 96 taps) so energy above 8 kHz
// cannot fold into the speech band when decimating by 3.
const LP_TAPS = 96;
const LP_COEFFS = (() => {
  const fc = 7200 / CAPTURE_RATE;
  const taps = new Float64Array(LP_TAPS);
  let sum = 0;
  for (let n = 0; n < LP_TAPS; n++) {
    const m = n - (LP_TAPS - 1) / 2;
    const sinc = m === 0 ? 2 * fc : Math.sin(2 * Math.PI * fc * m) / (Math.PI * m);
    taps[n] = sinc * (0.5 - 0.5 * Math.cos((2 * Math.PI * n) / (LP_TAPS - 1)));
    sum += taps[n];
  }
  for (let n = 0; n < LP_TAPS; n++) taps[n] /= sum;
  return taps;
})();

// Per-track decimator: each track keeps its own filter history.
function makeDecimator() {
  const history = new Float64Array(LP_TAPS);
  let pos = 0;
  return (pcm48) => {
    const out = new Int16Array(pcm48.length / DECIMATE);
    let o = 0;
    for (let i = 0; i < pcm48.length; i++) {
      history[pos] = pcm48[i];
      if (i % DECIMATE === DECIMATE - 1) {
        let acc = 0;
        for (let k = 0; k < LP_TAPS; k++) acc += LP_COEFFS[k] * history[(pos - k + LP_TAPS) % LP_TAPS];
        out[o++] = Math.max(-32768, Math.min(32767, Math.round(acc)));
      }
      pos = (pos + 1) % LP_TAPS;
    }
    return out;
  };
}

function rawDbfs(pcm48) {
  let sum = 0;
  for (let i = 0; i < pcm48.length; i++) sum += pcm48[i] * pcm48[i];
  const rms = Math.sqrt(sum / pcm48.length) / 32768;
  return rms > 0 ? 20 * Math.log10(rms) : -Infinity;
}

export async function startVoiceHost({ home, livekit, page, engine, onHeard, log = console.log }) {
  const [stt, tts] = await Promise.all([
    loadStt(modelDir(home, 'stt')),
    loadParadee(modelDir(home, 'tts')),
  ]);
  log('speech models loaded');

  let speakingUntil = 0;
  let playbackId = 0;
  let source;
  let sttChain = Promise.resolve();

  // Cancels the current reply: drops queued audio and stops the speak loop.
  function interruptPlayback() {
    playbackId++;
    speakingUntil = 0;
    source?.clearQueue();
  }

  // Streams the reply sentence by sentence; the next sentence is synthesized while this one plays.
  async function speak(text) {
    if (!source) throw new Error('not connected to a room yet');
    const id = ++playbackId;
    const it = synthesizeStream(tts, text)[Symbol.asyncIterator]();
    let next = it.next();
    for (;;) {
      const { value, done } = await next;
      if (done || id !== playbackId) break;
      next = it.next();
      next.catch(() => {});
      speakingUntil = Math.max(speakingUntil, Date.now()) + (value.length / TTS_RATE) * 1000;
      for (let i = 0; i < value.length; i += PER_TTS_FRAME) {
        if (id !== playbackId) break;
        const chunk = value.subarray(i, i + PER_TTS_FRAME);
        const padded = chunk.length === PER_TTS_FRAME ? chunk : Object.assign(new Int16Array(PER_TTS_FRAME), chunk);
        await source.captureFrame(new AudioFrame(padded, TTS_RATE, 1, PER_TTS_FRAME));
      }
    }
    if (id !== playbackId) it.return?.();
    if (id === playbackId) speakingUntil = Date.now() + ECHO_TAIL_MS;
  }

  function transcribeQueued(pcm) {
    const job = sttChain.then(() => transcribePcm16k(stt, pcm));
    sttChain = job.catch(() => {});
    return job;
  }

  async function handleUtterance(frames, identity, start, deliver) {
    const total = frames.reduce((n, f) => n + f.length, 0);
    const pcm = new Int16Array(total);
    let off = 0;
    for (const f of frames) { pcm.set(f, off); off += f.length; }
    try {
      const heard = (await transcribeQueued(pcm)).trim();
      if (!heard) return;
      log(utteranceLogLine(heard, total, STT_RATE));
      deliver?.(heard, identity, start, start + (total / STT_RATE) * 1000);
    } catch (err) {
      log(`utterance failed: ${err.message}`);
    }
  }

  // `duplex`: the host speaks in this room too, so its own voice must be kept out of what it hears.
  async function listen(track, identity, { deliver, duplex }) {
    const stream = new AudioStream(track, { sampleRate: CAPTURE_RATE, numChannels: 1, frameSizeMs: CAPTURE_FRAME_MS });
    const decimate = makeDecimator();
    const preRoll = [];
    let utter = null;
    let began = 0;
    let silent = 0;
    let voiced = 0;
    let bargeCount = 0;
    const flush = () => {
      if (utter && voiced >= MIN_SPEECH_FRAMES) handleUtterance(utter, identity, began, deliver);
      utter = null;
      voiced = 0;
    };
    openUtterances.add(flush);
    for await (const frame of stream) {
      const pcm16k = decimate(frame.data);
      const db = rawDbfs(frame.data);
      if (duplex && Date.now() < speakingUntil) {
        bargeCount = db >= BARGE_DBFS ? bargeCount + 1 : 0;
        if (bargeCount < BARGE_FRAMES) {
          preRoll.push(pcm16k);
          if (preRoll.length > PRE_ROLL_FRAMES) preRoll.shift();
          continue;
        }
        bargeCount = 0;
        interruptPlayback();
        log('barge-in: playback interrupted');
      }
      if (utter) {
        utter.push(pcm16k);
        silent = db >= ENERGY_CONTINUE_DBFS ? 0 : silent + 1;
        if (db >= ENERGY_DBFS) voiced++;
        if (silent >= END_SILENCE_FRAMES) {
          const done = utter;
          utter = null;
          if (voiced >= MIN_SPEECH_FRAMES) handleUtterance(done, identity, began, deliver);
          voiced = 0;
        }
      } else if (db >= ENERGY_DBFS) {
        utter = [...preRoll, pcm16k];
        began = Date.now() - utter.length * CAPTURE_FRAME_MS;
        silent = 0;
        voiced = 1;
      }
      preRoll.push(pcm16k);
      if (preRoll.length > PRE_ROLL_FRAMES) preRoll.shift();
    }
    flush(); // the person left mid-sentence
    openUtterances.delete(flush);
  }

  // Ends every open utterance now and waits until all speech so far is transcribed.
  const openUtterances = new Set();
  async function drain() {
    for (const flush of openUtterances) flush();
    let seen;
    do { seen = sttChain; await seen; } while (seen !== sttChain);
  }

  async function token(identity, room) {
    const at = new AccessToken(livekit.key, livekit.secret, { identity, ttl: '4h' });
    at.addGrant({ roomJoin: true, room, canPublish: true, canSubscribe: true });
    return at.toJwt();
  }

  async function join(name, how) {
    const room = new Room();
    room.on(RoomEvent.TrackSubscribed, (track, _pub, participant) => {
      if (track.kind === TrackKind.KIND_AUDIO && participant.identity !== livekit.identity) listen(track, participant.identity, how);
    });
    await room.connect(livekit.url, await token(livekit.identity, name), { autoSubscribe: true });
    log(`joined ${name} as ${livekit.identity}`);
    return room;
  }

  // Each captured session gets a room of its own. The host only listens there, and leaves when the capture ends, so the two
  // people can go on talking without it.
  const desk = new SessionDesk({
    engineUrl: engine, drain, log,
    async openRoom(id) {
      const name = `${livekit.room}-${id}`;
      const room = await join(name, { duplex: false, deliver: (text, from, start, end) => desk.turn({ text, from, start, end }) });
      let left = false;
      return {
        name,
        present: () => (left ? [] : [...room.remoteParticipants.values()].map((p) => p.identity)),
        leave() { if (!left) { left = true; room.disconnect().catch(() => {}); } },
      };
    },
  });

  const room = await join(livekit.room, { duplex: true, deliver: onHeard });

  source = new AudioSource(TTS_RATE, 1);
  const track = LocalAudioTrack.createAudioTrack('voice-host', source);
  await room.localParticipant.publishTrack(track, new TrackPublishOptions({ source: TrackSource.SOURCE_MICROPHONE }));

  const linkFor = (keys) => ({ clinician: `${page.local}/#key=${keys.clinician}`, client: `${page.base}/#key=${keys.client}` });

  async function body(req) {
    // A JSON content type cannot be sent by another site's page without this server's permission, which it never gives.
    if (!/^application\/json\b/.test(req.headers['content-type'] ?? '')) throw new SessionError(415, 'send JSON');
    let raw = '';
    for await (const chunk of req) {
      raw += chunk;
      if (raw.length > BODY_MAX) throw new SessionError(413, 'body too large');
    }
    try { return JSON.parse(raw || '{}'); } catch { throw new SessionError(400, 'not JSON'); }
  }

  const only = (role, wanted) => { if (role !== wanted) throw new SessionError(403, 'This link cannot do that.'); };
  const ACTIONS = {
    agree: ['client', () => desk.agree()],
    decline: ['client', () => desk.drop('declined')],
    start: ['clinician', () => desk.start()],
    end: ['clinician', () => desk.end()],
    send: ['clinician', () => desk.send()],
    discard: ['clinician', () => desk.drop('discarded')],
  };

  // Answers one API request, or returns undefined if the path is not one.
  async function api(req, url) {
    const at = `${req.method} ${url.pathname}`;
    const role = desk.role(req.headers['x-room-key']);
    if (at === 'POST /session/open') {
      const { ticket } = await body(req);
      if (typeof ticket !== 'string') throw new SessionError(400, 'That is not a capture code.');
      const keys = await desk.open({ ticket });
      return { key: keys.clinician };
    }
    if (at === 'GET /session') {
      if (!role) throw new SessionError(403, 'This link is no longer in use.');
      return { ...desk.view(role), ...(role === 'clinician' ? { clientLink: linkFor(desk.keys()).client } : {}) };
    }
    const action = req.method === 'POST' && url.pathname.startsWith('/session/') && ACTIONS[url.pathname.slice(9)];
    if (action) {
      await body(req);
      only(role, action[0]);
      await action[1]();
      return desk.view(role);
    }
    if (at === 'GET /token') {
      // The page reaches LiveKit through this server unless the operator runs their own.
      const via = livekit.external ? { url: livekit.url } : {};
      if (req.headers['x-room-key']) {
        if (!role) throw new SessionError(403, 'This link is no longer in use.');
        return { ...via, identity: role, token: await token(role, desk.s.room.name) };
      }
      if (page.remote) throw new SessionError(403, 'Open the link you were given.');
      const identity = safeIdentity(url.searchParams.get('identity'));
      return { ...via, identity, token: await token(identity, livekit.room) };
    }
    if (at === 'POST /speak') {
      if (page.remote) throw new SessionError(403, 'not available');
      const { text } = await body(req);
      if (typeof text !== 'string' || !text) throw new SessionError(400, 'text required');
      await speak(text);
      return { ok: true };
    }
    return undefined;
  }

  const handler = async (req, res) => {
    const json = (status, value) => { res.statusCode = status; res.setHeader('content-type', 'application/json'); res.end(JSON.stringify(value)); };
    res.setHeader('x-content-type-options', 'nosniff');
    res.setHeader('referrer-policy', 'no-referrer');
    res.setHeader('cache-control', 'no-store');
    try {
      if (!page.hosts.includes(req.headers.host)) return json(421, { error: 'unknown host' }); // a rebound DNS name is not this server
      const url = new URL(req.url, 'http://localhost');
      if (req.method === 'GET' && url.pathname === '/health') return res.end('ok');
      const answer = await api(req, url);
      if (answer !== undefined) return json(200, answer);
      if (req.method === 'GET' && url.pathname === '/livekit-client.js') {
        res.setHeader('content-type', TYPES['.js']);
        return res.end(await readFile(CLIENT_LIB));
      }
      if (req.method === 'GET' && (url.pathname === '/' || /^\/[a-z]+\.(js|css)$/.test(url.pathname))) {
        const file = url.pathname === '/' ? 'index.html' : url.pathname.slice(1);
        const data = await readFile(path.join(WEB, file)).catch(() => null);
        if (data) {
          res.setHeader('content-security-policy', PAGE_POLICY);
          res.setHeader('content-type', TYPES[path.extname(file)] ?? 'application/octet-stream');
          return res.end(data);
        }
      }
      return json(404, { error: 'not found' });
    } catch (err) {
      if (!(err instanceof SessionError)) log(`request failed: ${err.message}`);
      return json(err instanceof SessionError ? err.status : 500, { error: err instanceof SessionError ? err.message : 'internal error' });
    }
  };

  const server = page.tls
    ? https.createServer({ cert: readFileSync(page.tls.cert), key: readFileSync(page.tls.key) }, handler)
    : http.createServer(handler);
  // LiveKit's signalling passes through here, so another computer needs one HTTPS address. LiveKit checks the token.
  server.on('upgrade', (req, socket, head) => {
    socket.on('error', () => socket.destroy());
    if (livekit.external || !page.hosts.includes(req.headers.host) || !/^\/rtc(\/|\?|$)/.test(req.url)) return socket.destroy();
    const up = net.connect(Number(new URL(livekit.url).port), '127.0.0.1', () => {
      const lines = req.rawHeaders.reduce((l, v, i) => (i % 2 ? [...l.slice(0, -1), `${l.at(-1)}: ${v}`] : [...l, v]), []);
      up.write(`${req.method} ${req.url} HTTP/1.1\r\n${lines.join('\r\n')}\r\n\r\n`);
      if (head.length) up.write(head);
      up.pipe(socket).pipe(up);
    });
    up.on('error', () => socket.destroy());
    socket.on('close', () => up.destroy());
    up.on('close', () => socket.destroy());
  });
  await new Promise((resolve) => server.listen(page.port, page.bind, resolve));
  log(`voice page on ${page.base}`);

  return {
    url: `${page.local}/`,
    speak,
    session: {
      open: async (args) => linkFor(await desk.open(args)),
      save: ({ file }) => desk.save((vtt) => writeFileSync(file, vtt, { mode: 0o600, flag: 'wx' })),
      discard: () => desk.drop('discarded'),
      status: () => (desk.s ? `${desk.s.state}${desk.s.outcome ? ` (${desk.s.outcome})` : ''}, ${desk.s.turns.length} turns held` : 'none'),
    },
    async close() {
      interruptPlayback();
      server.close();
      desk.s?.room.leave();
      await room.disconnect();
    },
  };
}
