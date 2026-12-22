// Runs the voice host in a child process so native library output on stdout cannot corrupt the
// MCP stdio stream. Parent sends {type:'speak', id, text} or {type:'session', id, op, args} and receives {type:'ready'|'heard'|'spoke'|'error'|'log'}.
import { startVoiceHost } from './host.mjs';

const config = JSON.parse(process.env.CCV_HOST_CONFIG);
const send = (msg) => process.send?.(msg);
const log = (line) => send({ type: 'log', line });

try {
  const host = await startVoiceHost({
    home: config.home,
    livekit: config.livekit,
    page: config.page,
    engine: config.engine,
    log,
    onHeard: (text, identity, start, end) => send({ type: 'heard', text, from: identity, start, end, at: Date.now() }),
  });
  send({ type: 'ready', url: host.url });

  process.on('message', async (msg) => {
    if (msg.type === 'speak') {
      try {
        await host.speak(msg.text);
        send({ type: 'spoke', id: msg.id });
      } catch (err) {
        send({ type: 'spoke', id: msg.id, error: err.message });
      }
    }
    if (msg.type === 'session') {
      try {
        send({ type: 'spoke', id: msg.id, value: await host.session[msg.op](msg.args ?? {}) });
      } catch (err) {
        send({ type: 'spoke', id: msg.id, error: err.code ? `not written (${err.code}); the session is still held, so try another path` : err.message });
      }
    }
    if (msg.type === 'stop') {
      await host.close();
      process.exit(0);
    }
  });
} catch (err) {
  send({ type: 'error', message: err.message });
  process.exit(1);
}
