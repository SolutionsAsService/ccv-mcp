// Hardening rules kept free of I/O so they can be tested without models or a LiveKit server.
// Spoken words are content: they reach the caller through voice_heard only, never a log line.

import { randomBytes } from 'node:crypto';
import net from 'node:net';
import { networkInterfaces } from 'node:os';

const DEV_KEY = 'devkey';
const DEV_SECRET = 'secret';
const IDENTITY = /^[A-Za-z0-9_.-]{1,64}$/;

// LiveKit settings from the environment. The server ccv starts itself gets a new random key pair each time. An external
// server must come with its own, and never the published dev pair.
export function livekitConfig(env, localPort) {
  const external = env.LIVEKIT_URL;
  const key = env.LIVEKIT_API_KEY;
  const secret = env.LIVEKIT_API_SECRET;
  if (external) {
    if (!key || !secret) throw new Error('LIVEKIT_URL is set: set LIVEKIT_API_KEY and LIVEKIT_API_SECRET too');
    if (key === DEV_KEY || secret === DEV_SECRET) throw new Error('the dev key pair (devkey/secret) is public; use real keys');
  }
  const own = external ? null : { key: `ccv${randomBytes(6).toString('hex')}`, secret: randomBytes(32).toString('hex') };
  return {
    url: external ?? `ws://127.0.0.1:${localPort}`,
    key: own ? own.key : key,
    secret: own ? own.secret : secret,
    room: env.LK_ROOM ?? 'lk-voice',
    identity: safeIdentity(env.LK_IDENTITY, 'voice-host'),
    external: Boolean(external),
  };
}

// Participant identity for a token: a short id, never free text. Anything else falls back.
export function safeIdentity(raw, fallback = 'browser') {
  return typeof raw === 'string' && IDENTITY.test(raw) ? raw : fallback;
}

// Who a participant is comes from how they joined, so a transcript's labels are not guessed from the sound.
export const SESSION_ROLES = { clinician: 'Clinician', client: 'Client' };

const vttTime = (ms) => new Date(Math.max(0, Math.round(ms))).toISOString().slice(11, 23);

// A captured session as WebVTT, in the order people spoke. Times are relative to the session's start. Speech from anyone who
// did not join as the clinician or the client keeps its identity as the label, so an importer has to ask who it was.
export function sessionVtt({ startedAt, turns }) {
  const cues = [...turns].sort((a, b) => a.start - b.start).map((t, i) => {
    const text = t.text.replace(/\s+/g, ' ').replaceAll('-->', '->').trim();
    return `${i + 1}\n${vttTime(t.start - startedAt)} --> ${vttTime(Math.max(t.end, t.start) - startedAt)}\n<v ${SESSION_ROLES[t.from] ?? t.from}>${text}\n`;
  });
  return `WEBVTT\n\n${cues.join('\n')}`;
}

// The log line for a transcribed utterance: its size and length, not its words.
export function utteranceLogLine(text, samples, rate) {
  const words = text.split(/\s+/).filter(Boolean).length;
  return `utterance transcribed: ${words} words, ${(samples / rate).toFixed(1)} s`;
}

// CCV_OFFLINE=1: never download. Setup uses only what is already staged in CCV_HOME.
export function offline(env) {
  return env.CCV_OFFLINE === '1' || env.CCV_OFFLINE === 'true';
}

export const loopback = (host) => host === 'localhost' || host === '::1' || (net.isIPv4(host) && host.startsWith('127.'));

// Where the page is served. By default only this computer can open it. For a client on another computer the page must be
// HTTPS, because browsers give a microphone to nothing less: either ccv holds the certificate, or a proxy on this computer does.
export function pageConfig(env) {
  const port = Number(env.CCV_PORT ?? 8800);
  const bind = env.CCV_BIND ?? '127.0.0.1';
  const tls = env.CCV_TLS_CERT && env.CCV_TLS_KEY ? { cert: env.CCV_TLS_CERT, key: env.CCV_TLS_KEY } : null;
  const publicUrl = env.CCV_PUBLIC_URL ? new URL(env.CCV_PUBLIC_URL) : null;
  if (publicUrl && publicUrl.protocol !== 'https:') throw new Error('CCV_PUBLIC_URL must start with https://');
  if (!loopback(bind) && !(tls && publicUrl)) throw new Error('to listen beyond this computer, set CCV_PUBLIC_URL (https) and CCV_TLS_CERT and CCV_TLS_KEY');
  if (publicUrl && !env.LIVEKIT_URL && !net.isIP(env.CCV_NODE_IP ?? '')) throw new Error('set CCV_NODE_IP to the address other computers use to reach this one, so sound can travel');
  if (tls && !publicUrl) throw new Error('set CCV_PUBLIC_URL to the https address the certificate is for');
  // With a certificate the clinician uses the public name too: the certificate is not for 127.0.0.1.
  const local = tls ? publicUrl.origin : `http://127.0.0.1:${port}`;
  return {
    port, bind, tls, local,
    base: publicUrl ? publicUrl.origin : local,
    remote: Boolean(publicUrl),
    hosts: [`127.0.0.1:${port}`, `localhost:${port}`, ...(publicUrl ? [publicUrl.host] : [])],
  };
}

// The engine that finished sessions are sent to. Session words never cross a network unencrypted.
export function engineUrl(env) {
  if (!env.CCV_ENGINE_URL) return null;
  const u = new URL(env.CCV_ENGINE_URL);
  if (u.protocol !== 'https:' && !(u.protocol === 'http:' && loopback(u.hostname))) throw new Error('CCV_ENGINE_URL must be https:// unless the engine is on this computer');
  return u.origin;
}

// Settings for the LiveKit server ccv starts: signalling stays on this computer (the page's own server passes it on), and
// sound uses two fixed ports, which a firewall can open. On a computer with several networks, sound must use only the one that
// has `nodeIp`, or replies leave from another address and are dropped. Keys travel in the environment, not on the command line.
export function livekitServerEnv({ key, secret }, port, nodeIp, bind = '127.0.0.1', nets = networkInterfaces()) {
  const own = nodeIp && Object.values(nets).flat().some((n) => n.address === nodeIp);
  return {
    LIVEKIT_KEYS: `${key}: ${secret}`,
    LIVEKIT_CONFIG: JSON.stringify({
      port, bind_addresses: [bind], logging: { level: 'info' },
      rtc: { tcp_port: 7881, udp_port: 7882, use_external_ip: false, enable_loopback_candidate: !nodeIp, ...(nodeIp ? { node_ip: nodeIp } : {}), ...(own ? { ips: { includes: [`${nodeIp}/${net.isIPv6(nodeIp) ? 128 : 32}`] } } : {}) },
    }),
  };
}
