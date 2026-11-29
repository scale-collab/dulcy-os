// Browser check for streamed voice answers (2026-11-28): the answer's sound arrives piece by piece and
// plays in order, back to back; talking over the agent (barge-in) stops the sound at once and cancels
// the rest of the answer. A fake microphone (an oscillator we switch on and off) and a fake streamed
// /hq/api/voice/turn answer; nothing reaches a server. Run with HQ web's dev server up:
//   (cd hq/web && npx vite --port 5179) &   node hq/web/scripts/voice-stream-check.mjs
// Needs Playwright (globally installed here) and Chrome. Exits 1 on a failed check.
import { createRequire } from 'node:module';

// Playwright from this folder's packages, else the machine's global install.
let chromium;
try { ({ chromium } = await import('playwright')); } catch {
  ({ chromium } = createRequire(import.meta.url)(process.env.PLAYWRIGHT ?? '/opt/node-tools/node_modules/playwright'));
}

const BASE = process.env.HQ_DEV_URL ?? 'http://127.0.0.1:5179';
const browser = await chromium.launch({ executablePath: process.env.CHROME ?? '/usr/bin/google-chrome', args: ['--autoplay-policy=no-user-gesture-required'] });
const page = await browser.newPage();
page.on('pageerror', (e) => { console.error('page error:', e.message); process.exitCode = 1; });

await page.addInitScript(() => {
  const w = window;
  // A fake microphone: an oscillator whose loudness the check switches (0 = quiet, 0.5 = talking).
  navigator.mediaDevices.getUserMedia = async () => {
    const ac = new AudioContext(); const osc = ac.createOscillator(); osc.frequency.value = 220;
    const g = ac.createGain(); g.gain.value = 0; const d = ac.createMediaStreamDestination();
    osc.connect(g); g.connect(d); osc.start(); w.__mic = g; return d.stream;
  };
  // Every 24 kHz piece the player starts / stops (the agent's voice).
  w.__starts = []; w.__stops = 0;
  const start = AudioBufferSourceNode.prototype.start; const stop = AudioBufferSourceNode.prototype.stop;
  AudioBufferSourceNode.prototype.start = function (when, ...r) {
    if (this.buffer?.sampleRate === 24000) w.__starts.push({ when, dur: this.buffer.duration, v: Math.round(this.buffer.getChannelData(0)[5] * 32768), at: this.context.currentTime });
    return start.call(this, when, ...r);
  };
  AudioBufferSourceNode.prototype.stop = function (...a) { if (this.buffer?.sampleRate === 24000) w.__stops++; return stop.apply(this, a); };
  // A fake streamed answer: 4 pieces of 1 s each (piece n's samples are all n × 1000), sent 0.35 s apart.
  w.__turns = []; w.__aborted = 0; w.__sentAfterAbort = 0;
  const realFetch = w.fetch.bind(w);
  w.fetch = async (u, init = {}) => {
    if (!String(u).endsWith('/hq/api/voice/turn')) return realFetch(u, init);
    const body = JSON.parse(init.body); w.__turns.push(body);
    const enc = new TextEncoder(); let dead = false;
    const pcm = (n) => { const b = new Uint8Array(48000); const v = new DataView(b.buffer); for (let i = 0; i < 24000; i++) v.setInt16(i * 2, n * 1000, true); return b; };
    const b64 = (b) => { let s = ''; for (let i = 0; i < b.length; i += 0x8000) s += String.fromCharCode(...b.subarray(i, i + 0x8000)); return btoa(s); };
    const second = w.__turns.length > 1;
    const stream = new ReadableStream({
      async start(c) {
        init.signal?.addEventListener('abort', () => { dead = true; w.__aborted++; try { c.error(new DOMException('aborted', 'AbortError')); } catch { /* closed */ } });
        const send = (o) => { if (dead) { w.__sentAfterAbort++; return; } c.enqueue(enc.encode(`${JSON.stringify(o)}\n`)); };
        const wait = (ms) => new Promise((r) => setTimeout(r, ms));
        send({ heard: second ? 'And Bolt?' : 'How are the campaigns?' });
        const parts = second ? 1 : 4;
        for (let n = 0; n < parts; n++) {
          for (const piece of [`Piece ${n + 1} `, 'of the answer. ']) { send({ text: piece }); await wait(20); }
          const b = pcm(n + 1);
          for (let o = 0; o < b.length; o += 4800) send({ part: n, audio: b64(b.subarray(o, o + 4800)) });
          send({ part: n, end: true });
          if (dead) return;
          await wait(350);
        }
        send({ done: true, threadId: 7, agent: 'Ada', question: { id: 1, text: 'x' }, reply: { id: 2, text: 'answer', sources: [] }, speak: 'The whole answer.' });
        send({ audioEnd: true, parts, rate: 24000 });
        if (!dead) c.close();
      },
    });
    return new Response(stream, { status: 200, headers: { 'content-type': 'application/x-ndjson' } });
  };
});

await page.goto(`${BASE}/hq/`);
const r = await page.evaluate(async () => {
  const w = window;
  const m = await import('/hq/src/pages/voiceSession.ts');
  const wait = (ms) => new Promise((res) => setTimeout(res, ms));
  const log = { status: [], streaming: [], answers: [], problems: [] };
  const ctx = m.unlockAudio('speaker');
  const s = new m.VoiceSession(ctx, { agent: 'Ada', threadId: null, maxSeconds: 60, route: 'speaker', greet: false }, {
    status: (x) => log.status.push([x, ctx.currentTime]), level: () => {}, heard: () => {}, streaming: (t) => log.streaming.push(t),
    answer: (t) => log.answers.push(t), problem: (t) => { if (t) log.problems.push(t); },
  });
  await s.start();
  const until = async (f, ms = 8000) => { const t = Date.now(); while (!f()) { if (Date.now() - t > ms) return false; await wait(20); } return true; };
  await wait(400);
  // Alex talks for 1 s, then stops: the turn is sent after ~0.8 s of quiet.
  w.__mic.gain.value = 0.5; await wait(1000); w.__mic.gain.value = 0;
  const quietAt = performance.now();
  const sent = await until(() => w.__turns.length === 1);
  const sentAfterMs = Math.round(performance.now() - quietAt);
  const spoke = await until(() => s.status === 'speaking');
  // Let 2 pieces arrive and play a little, then talk over the agent.
  await until(() => w.__starts.some((x) => x.v === 2000), 4000);
  await wait(300);
  const route = (s.setRoute('phone'), s.vol.gain.value); s.setRoute('speaker');
  const startsBefore = w.__starts.map((x) => ({ ...x }));
  const ctxAtBarge = ctx.currentTime;
  w.__mic.gain.value = 0.5; await wait(700);
  const afterBarge = { status: s.status, stops: w.__stops, aborted: w.__aborted, player: s.player === null };
  w.__mic.gain.value = 0;
  const second = await until(() => w.__turns.length === 2);
  await until(() => s.status === 'listening' && w.__turns.length === 2 && w.__starts.some((x) => x.v === 1000 && x.at > ctxAtBarge), 6000);
  await wait(1600);
  const out = { sent, sentAfterMs, spoke, route, startsBefore, ctxAtBarge, afterBarge, second, turns: w.__turns.map((t) => ({ speak: t.speak, ttfa: t.ttfa ?? null })), starts: w.__starts, sentAfterAbort: w.__sentAfterAbort, log, endStatus: s.status };
  s.end();
  return out;
});
await browser.close();

const checks = [];
const ok = (cond, what) => { checks.push(`${cond ? 'PASS' : 'FAIL'}  ${what}`); if (!cond) process.exitCode = 1; };
ok(r.sent, 'the turn is sent after Alex stops talking');
ok(r.sentAfterMs >= 700 && r.sentAfterMs < 1300, `end of speech noticed after ~0.8 s of quiet (${r.sentAfterMs} ms)`);
ok(r.turns[0].speak === 'stream', 'the browser asks for a streamed answer');
ok(r.spoke, 'it starts speaking while the answer is still arriving');
const first = r.startsBefore.filter((x) => x.at < r.ctxAtBarge);
const values = first.map((x) => x.v);
ok(values.length >= 2 && values.every((v, i) => i === 0 || v >= values[i - 1]), `pieces play in order (${[...new Set(values)].join(', ')})`);
let gapless = true;
for (let i = 1; i < first.length; i++) {
  const prevEnd = first[i - 1].when + first[i - 1].dur;
  if (first[i].at < prevEnd && Math.abs(first[i].when - prevEnd) > 0.002) gapless = false; // arrived in time: must join exactly
}
ok(gapless, 'sound that arrives in time starts exactly where the sound before ends, within and across pieces (no gaps)');
ok(Math.abs(r.route - 0.35) < 1e-6, `Phone volume 0.35 still applies (${r.route.toFixed(2)})`);
ok(r.afterBarge.status === 'hearing', `barge-in: listening to Alex at once (${r.afterBarge.status})`);
ok(r.afterBarge.stops >= first.filter((x) => x.when + x.dur > r.ctxAtBarge).length && r.afterBarge.stops > 0, `barge-in: playing sound stopped (${r.afterBarge.stops} stopped)`);
ok(r.afterBarge.aborted === 1, 'barge-in: the rest of the answer is cancelled');
ok(!r.starts.some((x) => x.v === 4000), 'piece 4 (not sent before the barge-in) is never played');
const heardAt = r.log.status.find(([x, t]) => x === 'hearing' && t > r.ctxAtBarge)?.[1] ?? 0;
ok(heardAt > 0 && !r.starts.some((x) => x.v >= 2000 && x.at > heardAt), 'nothing of the first answer starts after the barge-in is noticed');
ok(r.second && r.turns.length === 2, 'the interrupting words are sent as the next turn');
ok(typeof r.turns[1].ttfa === 'number' && r.turns[1].ttfa > 0, `time to first audio measured and sent with the next turn (${r.turns[1].ttfa} ms in this fake)`);
ok(r.log.streaming.length >= 3 && r.log.streaming.at(-1).includes('Piece'), `text shows as it is written (${r.log.streaming.length} updates)`);
ok(r.endStatus === 'listening', `after the second answer has played: listening again (${r.endStatus})`);
ok(!r.log.problems.length, `no problem shown (${r.log.problems.join(' | ')})`);
console.log(checks.join('\n'));
