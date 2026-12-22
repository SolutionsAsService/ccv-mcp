// The room page. Without a key it is an open voice room on this computer. With one, it is a captured session, and the key
// decides whether this is the clinician's page or the client's.
import { Room, RoomEvent, Track } from '/livekit-client.js';

const $ = (id) => document.getElementById(id);
const show = (id, on) => { $(id).hidden = !on; };
const setStatus = (s) => { $('status').textContent = s; };
const POLL_MS = 1500;
let key = null;
let room = null;
let last = null;

async function api(method, path, body) {
  const res = await fetch(path, {
    method, cache: 'no-store', body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    headers: { ...(key ? { 'x-room-key': key } : {}), ...(method === 'POST' ? { 'content-type': 'application/json' } : {}) },
  });
  const reply = await res.json().catch(() => ({}));
  if (!res.ok) throw Object.assign(new Error(reply.error ?? `The room answered ${res.status}.`), { status: res.status });
  return reply;
}

// Runs a button's work, and says so in words if it fails.
const press = (id, work) => {
  $(id).onclick = async () => {
    $('note').textContent = '';
    try { await work(); } catch (err) { $('note').textContent = err.message; }
  };
};

async function join() {
  if (room) return;
  setStatus('Connecting');
  const { url, token } = await api('GET', '/token');
  // Echo cancellation removes the other voices from the mic. Suppression and gain stay off so speech arrives as spoken.
  const r = new Room({ audioCaptureDefaults: { echoCancellation: true, noiseSuppression: false, autoGainControl: false } });
  r.on(RoomEvent.TrackSubscribed, (track) => {
    if (track.kind === Track.Kind.Audio) $('audio').appendChild(track.attach());
  });
  r.on(RoomEvent.TrackUnsubscribed, (track) => track.detach().forEach((el) => el.remove()));
  r.on(RoomEvent.Reconnecting, () => setStatus('Connection lost. Trying again'));
  r.on(RoomEvent.Reconnected, () => setStatus('Connected. Your microphone is on'));
  r.on(RoomEvent.Disconnected, () => {
    room = null;
    $('audio').replaceChildren();
    show('leave', false); show('mute', false);
    $('share').disabled = true;
    for (const id of ['join', 'clinJoin']) $(id).disabled = false;
    setStatus('You left the call');
  });
  await r.connect(url ?? location.origin.replace(/^http/, 'ws'), token);
  room = r;
  show('leave', true);
  $('share').disabled = false;
  for (const id of ['join', 'clinJoin']) $(id).disabled = true;
  try {
    await r.localParticipant.setMicrophoneEnabled(true);
    $('mute').textContent = 'Mute my microphone';
    show('mute', true);
    setStatus('Connected. Your microphone is on');
  } catch {
    setStatus('Connected, but this page may not use your microphone. Allow it in your browser, then leave and join again.');
  }
}

// Publishes the audio of a chosen screen or tab as its own track, so the host hears it like speech.
async function shareAudio() {
  const display = await navigator.mediaDevices.getDisplayMedia({ video: true, audio: true });
  const audio = display.getAudioTracks()[0];
  if (!audio) {
    display.getTracks().forEach((t) => t.stop());
    throw new Error('The shared screen has no audio. Tick "share audio" in the picker.');
  }
  display.getVideoTracks().forEach((t) => t.stop());
  await room.localParticipant.publishTrack(audio, { source: Track.Source.ScreenShareAudio, name: 'screen-audio' });
  $('share').disabled = true;
}

const ENDED = { sent: 'Finished. Nothing more is being written down', saved: 'Finished. Nothing more is being written down', discarded: 'Deleted. Not being written down', declined: 'Not being written down' };
const time = (s) => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

function draw(v) {
  last = v;
  const live = v.state === 'capturing';
  $('state').dataset.on = live ? 'yes' : 'no';
  $('state').textContent = live ? `Being written down · ${time(v.seconds)}` : v.state === 'done' ? ENDED[v.outcome] : ['ending', 'sending', 'held'].includes(v.state) ? 'Stopped. No longer being written down' : 'Not being written down yet';
  if (v.role === 'client') {
    const answered = v.agreed || v.state === 'done';
    show('ask', !answered); show('talk', answered);
    show('stop', v.agreed && ['waiting', 'capturing', 'ending', 'held'].includes(v.state));
    if ($('stop').hidden) show('sure', false);
    $('clientNote').textContent = v.state === 'waiting' ? 'Your clinician will start when you are both ready.'
      : live ? 'What you both say is being turned into text.'
        : v.outcome === 'sent' ? 'The text has gone to your clinician. If you change your mind, ask them to erase it.'
          : v.outcome === 'declined' || v.outcome === 'discarded' ? 'Nothing is kept. You can go on talking.' : 'Nothing more is being written down.';
    return;
  }
  $('link').value = v.clientLink;
  const here = v.present.includes('client'), me = v.present.includes('clinician');
  $('clientState').textContent = v.state === 'done' && v.outcome === 'declined' ? 'Your client said no. What was written down is deleted.' : v.agreed ? (here ? 'They agreed, and they are here.' : 'They agreed, but they are not in the call.') : 'They have not agreed yet.';
  $('start').disabled = !(v.state === 'waiting' && v.agreed && here && me);
  $('end').textContent = v.engine ? 'End and send' : 'End';
  $('end').disabled = !live;
  $('discard').disabled = !['waiting', 'capturing', 'ending', 'held'].includes(v.state);
  if ($('discard').disabled) show('sureDelete', false);
  show('again', v.state === 'held' && v.engine && v.turns > 0);
  $('count').textContent = v.outcome === 'sent' ? 'Sent to the Fidelity Engine. Nothing is left on this page. Go back to the Workspace to score it.'
    : v.outcome === 'saved' ? 'Saved.' : v.outcome ? 'Nothing was kept.'
      : v.state === 'sending' || v.state === 'ending' ? 'Finishing the last words.'
        : v.state === 'held' ? (v.message ? `${v.message} It is still held here, ${v.turns} turns.` : `Held on this computer, ${v.turns} turns, until it is saved or deleted.`)
          : v.turns ? `${v.turns} turns so far.` : 'No turns yet.';
}

async function poll() {
  try { draw(await api('GET', '/session')); } catch (err) {
    if (err.status === 403) {
      sessionStorage.removeItem('room-key');
      $('state').dataset.on = 'no';
      $('state').textContent = 'This link is no longer in use';
      return;
    }
    // Do not go on claiming to know. The capture may still be running.
    $('state').textContent = 'Lost touch with the room. Trying again';
  }
  setTimeout(poll, POLL_MS);
}

const act = async (name) => draw({ ...last, ...await api('POST', `/session/${name}`) });
press('join', join);
press('clinJoin', join);
press('share', shareAudio);
press('leave', () => room?.disconnect());
press('mute', async () => {
  const on = $('mute').getAttribute('aria-pressed') === 'true';
  await room.localParticipant.setMicrophoneEnabled(on);
  $('mute').setAttribute('aria-pressed', String(!on));
  $('mute').textContent = on ? 'Mute my microphone' : 'Turn my microphone on';
  setStatus(on ? 'Connected. Your microphone is on' : 'Connected. Your microphone is off');
});
press('agree', async () => { await act('agree'); await join(); });
press('refuse', async () => { await act('decline'); await join(); });
press('stop', () => show('sure', true));
press('stopNo', () => show('sure', false));
press('stopYes', () => act('decline'));
press('copy', async () => { $('link').select(); await navigator.clipboard.writeText($('link').value); $('copy').textContent = 'Copied'; });
press('start', () => act('start'));
press('end', () => act('end'));
press('again', () => act('send'));
press('discard', () => show('sureDelete', true));
press('discardNo', () => show('sureDelete', false));
press('discardYes', () => act('discard'));

// Secrets arrive after the #, which browsers do not send to servers, and leave the address bar at once.
const given = new URLSearchParams(location.hash.slice(1));
history.replaceState(null, '', location.pathname);
try {
  if (given.has('capture')) key = (await api('POST', '/session/open', { ticket: given.get('capture') })).key;
  else key = given.get('key') ?? sessionStorage.getItem('room-key');
  if (key) {
    const v = await api('GET', '/session');
    sessionStorage.setItem('room-key', key);
    show('room', false);
    show(v.role, true);
    document.title = v.role === 'client' ? 'Your session' : 'Session capture';
    draw(v);
    setTimeout(poll, POLL_MS);
  } else show('state', false);
} catch (err) {
  sessionStorage.removeItem('room-key');
  show('room', false);
  $('state').textContent = 'Not being written down';
  $('note').textContent = err.message;
}
