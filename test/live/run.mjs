// Live check of the whole stack: the MCP server, a real LiveKit room, and two browsers whose microphones are WAV files.
//   CCV_HOME=<staged home> node test/live/run.mjs <clinician.wav> <client.wav> <seconds> <out.vtt>
// Needs Playwright with Chromium, and models and LiveKit staged in CCV_HOME. Runs with CCV_OFFLINE=1.
import { createRequire } from 'node:module';
import path from 'node:path';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';

const { chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? 'playwright');
const [clinician, client, seconds, out] = process.argv.slice(2);
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const mcp = new Client({ name: 'live-check', version: '1' });
await mcp.connect(new StdioClientTransport({
  command: process.execPath, args: [new URL('../../bin/ccv.mjs', import.meta.url).pathname],
  env: { ...process.env, CCV_OFFLINE: '1', CCV_NO_BROWSER: '1' }, stderr: 'ignore',
}));
const call = async (name, args = {}, timeout = 600000) => (await mcp.callTool({ name, arguments: args }, undefined, { timeout })).content[0].text;
const result = {};
const browsers = [];
try {
  console.log(await call('voice_start'));
  result.refusedWithoutConsent = (await call('voice_session_start', { client_agreed_to_recording: false })).startsWith('not started');
  const outside = [];
  const pages = {};
  // Load both pages first, start capturing, then join, so both microphones start together.
  for (const [as, wav] of [['clinician', clinician], ['client', client]]) {
    const b = await chromium.launch({ args: ['--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${path.resolve(wav)}%noloop`, '--autoplay-policy=no-user-gesture-required'] });
    browsers.push(b);
    const page = await (await b.newContext()).newPage();
    page.on('request', (r) => { if (!['127.0.0.1', 'localhost'].includes(new URL(r.url()).hostname)) outside.push(r.url()); });
    page.on('websocket', (w) => { if (!['127.0.0.1', 'localhost'].includes(new URL(w.url()).hostname)) outside.push(w.url()); });
    page.on('pageerror', (e) => console.log(`${as} page error: ${e.message}`));
    await page.goto(`http://127.0.0.1:${process.env.CCV_PORT ?? 8800}/?as=${as}`);
    pages[as] = page;
  }
  console.log(await call('voice_session_start', { client_agreed_to_recording: true }));
  await Promise.all(Object.values(pages).map((p) => p.click('#join')));
  await sleep(3000);
  for (const [as, p] of Object.entries(pages)) console.log(as, await p.textContent('#status'));
  await sleep(Number(seconds) * 1000);
  console.log(await call('voice_session_end', { file: out }));
  const logs = JSON.parse(await call('voice_status')).logs.join('\n');
  result.outsideRequests = outside;
  if (process.env.BARGE) {
    // Someone is still talking: start a long reply and see that their voice cuts it off.
    const t = Date.now();
    await call('voice_speak', { text: 'This is a long reply that should be cut short. '.repeat(12) });
    result.replySeconds = (Date.now() - t) / 1000;
    result.bargeIn = JSON.parse(await call('voice_status')).logs.some((l) => l.includes('barge-in'));
  }
  console.log(logs.split('\n').slice(-4).join('\n'));
} finally {
  for (const b of browsers) await b.close();
  await call('voice_stop').catch(() => {});
  await mcp.close();
}
console.log(JSON.stringify(result, null, 2));
