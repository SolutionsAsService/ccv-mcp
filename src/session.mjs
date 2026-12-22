// One captured session, from the clinician's code to a transcript handed over. Held in memory only.
//
//   waiting    links are out; nobody is being written down
//   capturing  both people agreed and the clinician pressed start
//   ending     finishing the last words
//   sending    on its way to the Fidelity Engine
//   held       finished but not handed over: no engine for this session, or it could not be reached
//   done       sent, saved, discarded or declined; the words are gone from here
//
// Each person holds a random key. The clinician's opens the controls; the client's lets them agree, or stop.
import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { sessionVtt } from './policy.mjs';

export const TICKET = /^cap_[0-9a-f]{16}\.[A-Za-z0-9_-]{43}$/;
const SEND_MS = 30000;
const key = () => randomBytes(24).toString('base64url');
const digest = (s) => createHash('sha256').update(String(s)).digest();
const same = (a, b) => timingSafeEqual(digest(a), digest(b));

export class SessionError extends Error {
  constructor(status, message) { super(message); this.status = status; }
}

export class SessionDesk {
  constructor({ engineUrl = null, openRoom, drain, log = () => {}, fetch: get = globalThis.fetch, now = Date.now }) {
    Object.assign(this, { engineUrl, openRoom, drain, log, get, now, s: null, opening: false });
  }

  async engine(method, ticket, body) {
    let res;
    try {
      res = await this.get(`${this.engineUrl}/capture`, {
        method, body, redirect: 'error', signal: AbortSignal.timeout(SEND_MS),
        headers: { authorization: `Bearer ${ticket}`, ...(body ? { 'content-type': 'text/vtt; charset=utf-8' } : {}) },
      });
    } catch {
      throw new SessionError(502, 'The Fidelity Engine could not be reached.');
    }
    const reply = await res.json().catch(() => ({}));
    if (!res.ok) throw new SessionError(res.status, typeof reply.message === 'string' ? reply.message : 'The Fidelity Engine refused it.');
    return reply;
  }

  // Opens a session. With a ticket, the engine is asked first whether it is good. Opening the same ticket again returns
  // the same session, so a clinician who reloads the Workspace link does not lose it.
  async open({ ticket = null } = {}) {
    if (this.s && this.s.state !== 'done') {
      if (ticket && this.s.ticket && same(ticket, this.s.ticket)) return this.keys();
      throw new SessionError(409, 'Another session is open in this voice room. End it first.');
    }
    if (this.opening) throw new SessionError(409, 'A session is being opened. Try again in a moment.');
    this.opening = true;
    try {
      if (ticket) {
        if (!TICKET.test(ticket)) throw new SessionError(400, 'That is not a capture code.');
        if (!this.engineUrl) throw new SessionError(503, 'This voice room has no Fidelity Engine set (CCV_ENGINE_URL).');
        await this.engine('GET', ticket);
      }
      const id = randomBytes(6).toString('hex');
      const room = await this.openRoom(id);
      this.s = { id, ticket, room, state: 'waiting', outcome: null, message: null, agreed: false, startedAt: null, endedAt: null, turns: [], keys: { clinician: key(), client: key() } };
      this.log('session opened');
      return this.keys();
    } finally { this.opening = false; }
  }

  keys() { return { ...this.s.keys }; }

  role(given) {
    if (!this.s || !given) return null;
    return ['clinician', 'client'].find((r) => same(given, this.s.keys[r])) ?? null;
  }

  // What a page may know: states and counts, never words.
  view(role) {
    const { state, outcome, message, agreed, startedAt, endedAt, turns, ticket, room } = this.s;
    const base = { role, state, outcome, agreed, engine: Boolean(ticket), seconds: startedAt ? Math.round(((endedAt ?? this.now()) - startedAt) / 1000) : 0 };
    return role === 'clinician' ? { ...base, message, turns: turns.length, present: room.present() } : base;
  }

  agree() {
    this.must(['waiting'], 'This session is not waiting for an answer.');
    this.s.agreed = true;
    this.log('client agreed to be recorded');
  }

  start() {
    this.must(['waiting'], 'The session has already started.');
    if (!this.s.agreed) throw new SessionError(409, 'The client has not agreed on their own screen yet.');
    this.s.state = 'capturing';
    this.s.startedAt = this.now();
    this.log('session capture started');
  }

  // A finished utterance. Speech that began before the start, or after the end, is not part of the session.
  turn({ from, start, end, text }) {
    const s = this.s;
    if (!s || !['capturing', 'ending'].includes(s.state) || !['clinician', 'client'].includes(from)) return;
    if (start < s.startedAt || (s.endedAt && start > s.endedAt)) return;
    s.turns.push({ from, start, end, text });
  }

  async end() {
    this.must(['capturing'], 'Nothing is being captured.');
    const s = this.s;
    s.state = 'ending';
    s.endedAt = this.now();
    await this.drain();
    if (s.state !== 'ending') return; // the client stopped it meanwhile
    s.state = 'held';
    s.room.leave();
    this.log(`session captured: ${s.turns.length} turns`);
    if (s.ticket) await this.send();
  }

  async send() {
    this.must(['held'], 'There is nothing to send.');
    const s = this.s;
    if (!s.ticket) throw new SessionError(409, 'This session was not opened from the Workspace, so it has nowhere to go.');
    if (!s.turns.length) { s.message = 'Nothing was heard, so nothing was sent.'; return; }
    s.state = 'sending';
    s.message = null;
    try {
      await this.engine('POST', s.ticket, sessionVtt(s));
      this.finish('sent');
    } catch (err) {
      s.state = 'held';
      s.message = err.message;
      this.log(`session not sent (${err.status})`);
    }
  }

  // Hands the transcript to `write` and forgets it once that has worked.
  async save(write) {
    if (this.s?.ticket) throw new SessionError(409, 'This session goes to the Fidelity Engine. The clinician ends it on their page.');
    if (this.s?.state === 'capturing') await this.end();
    this.must(['held'], 'There is no finished session to save.');
    const turns = this.s.turns.length;
    write(sessionVtt(this.s));
    this.finish('saved');
    return turns;
  }

  // The clinician throws it away, or the client says no or stops. Either way the words go now, and the ticket is closed.
  async drop(outcome) {
    this.must(['waiting', 'capturing', 'ending', 'held'], outcome === 'declined' ? 'It has already been handed over. Ask your clinician to erase it.' : 'There is nothing to discard.');
    const { ticket } = this.s;
    this.finish(outcome);
    if (ticket) await this.engine('DELETE', ticket).catch(() => this.log('the engine was not told that the session was dropped; its code expires by itself'));
  }

  finish(outcome) {
    const s = this.s;
    Object.assign(s, { state: 'done', outcome, message: null, turns: [], ticket: null, engineUsed: Boolean(s.ticket), endedAt: s.endedAt ?? this.now() });
    s.room.leave();
    this.log(`session ${outcome}`);
  }

  must(states, message) {
    if (!this.s || !states.includes(this.s.state)) throw new SessionError(409, message);
  }
}
