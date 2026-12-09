// Offline real-Electron lifecycle integration: real mic encoder, replayed STT.
// No paid provider requests or real clipboard/target-app writes.
const { test, before, after } = require('node:test');
const assert = require('node:assert/strict');
const { _electron: electron } = require('playwright-core');
const fs = require('node:fs');
const path = require('node:path');
const os = require('node:os');
let app, bar, data;
before(async () => {
  data = fs.mkdtempSync(path.join(os.tmpdir(), 've-opus-e2e-'));
  app = await electron.launch({
    executablePath: require('electron'),
    args: [path.join(__dirname, 'offline-main.cjs'), '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${path.join(__dirname, 'fixtures/voice-command.wav')}`],
    env: { ...process.env, VE_TEST_USER_DATA: data },
  });
  for (let i = 0; i < 100; i++) {
    bar = app.windows().find(w => w.url().endsWith('/ui/bar.html'));
    if (bar) break;
    await new Promise(r => setTimeout(r, 100));
  }
  assert.ok(bar, 'bar window missing');
  await bar.waitForFunction(() => typeof appConfig !== 'undefined' && appConfig);
  // Fail closed: these tests must never contact providers (or font hosts).
  await app.context().route(/https?:\/\/|wss?:\/\//, route => route.abort());
  await bar.evaluate(() => {
    window.__sockets = [];
    window.WebSocket = class {
      constructor() { this.readyState = 0; this.bufferedAmount = 0; this.sent = []; __sockets.push(this); setTimeout(() => { this.readyState = 1; this.onopen?.(); }, 0); }
      send(d) { this.sent.push(d); }
      close() { this.closed = true; this.readyState = 3; }
    };
    localStorage.setItem('cleanMode', 'false'); localStorage.setItem('outputLang', 'auto');
  });
});
after(async () => { await app?.close(); if (data) fs.rmSync(data, { recursive: true, force: true }); });
const toggle = () => app.evaluate(({ BrowserWindow }) => BrowserWindow.getAllWindows().find(w => w.webContents.getURL().endsWith('/ui/bar.html')).webContents.send('toggle-mic'));
const state = (want, timeout = 10000) => bar.waitForFunction(w => state === w, want, { timeout });

for (const format of ['compressed', 'raw']) test(`real Electron ${format}: capture → replay transcript → insert → drop/reconnect → stop`, async () => {
  await bar.evaluate(f => { localStorage.setItem('sonioxAudioFormat', f); }, format);
  await toggle(); await state('LISTENING');
  await bar.waitForFunction(() => __sockets.at(-1).sent.length > 1);
  const observed = await bar.evaluate(async () => {
    const sent = __sockets.at(-1).sent;
    const binary = sent.slice(1);
    const bytes = new Uint8Array(await new Blob(binary).arrayBuffer());
    return { format: stt.audioFormat, cfg: JSON.parse(sent[0]), header: [...bytes.slice(0,4)], support: MediaRecorder.isTypeSupported('audio/webm;codecs=opus') };
  });
  assert.ok(observed.support);
  assert.equal(observed.format, format === 'raw' ? 'pcm' : 'opus');
  if (format === 'compressed') { assert.equal(observed.cfg.audio_format, 'auto'); assert.deepEqual(observed.header, [26,69,223,163]); }
  else assert.equal(observed.cfg.audio_format, 'pcm_s16le');
  await bar.evaluate(() => __sockets.at(-1).onmessage({ data: JSON.stringify({ tokens: [{ text: 'Check the backend, thank you.', is_final: true }] }) }));
  await state('SUCCESS');
  const inserted = await app.evaluate(() => globalThis.__inserted.at(-1));
  assert.match(inserted.text, /Check the backend/); assert.doesNotMatch(inserted.text, /thank you/i); assert.match(inserted.text, /voice input/);
  await state('LISTENING');
  const count = await bar.evaluate(() => __sockets.length);
  await bar.evaluate(() => __sockets.at(-1).onclose({ code: 1006, reason: 'offline network drop' }));
  await state('CONNECTING'); await state('LISTENING');
  assert.equal(await bar.evaluate(() => __sockets.length), count + 1);
  await toggle(); await state('HIDDEN');
  assert.deepEqual(await bar.evaluate(() => ({ ws: !!stt.ws, mic: !!stt.stream, recorder: !!stt.recorder, pump: !!stt.uplink, waveform: waveformLoop.active })), { ws:false, mic:false, recorder:false, pump:false, waveform:false });
});

test('Raw selector persists, warning is visible, hard cap stops without reconnect; Stop reports discarded seconds', async () => {
  const settings = app.windows().find(w => w.url().endsWith('/ui/index.html'));
  await bar.evaluate(() => localStorage.setItem('sonioxAudioFormat', 'compressed'));
  await settings.locator('#soniox-audio-select').selectOption('raw');
  assert.equal(await settings.evaluate(() => localStorage.getItem('sonioxAudioFormat')), 'raw');
  await toggle(); await state('LISTENING');
  assert.equal(await bar.evaluate(() => stt.audioFormat), 'pcm');
  await bar.evaluate(() => { stt.ws.bufferedAmount = 8000; stt.uplink.offer(new ArrayBuffer(128000)); });
  await bar.waitForFunction(() => document.getElementById('transport-status').textContent.includes('behind'));
  assert.equal(await bar.locator('#transport-status').isVisible(), true);
  assert.equal(await bar.locator('#transport-status').evaluate(el => getComputedStyle(el).direction), 'ltr');
  await toggle(); await state('ERROR');
  assert.match(await bar.locator('#transcript-text').innerText(), /dropped.*s/);
  await toggle(); await state('HIDDEN', 1000); // Must dismiss before the old 4-second autoHide can mask the bug.
  assert.equal(await bar.evaluate(() => timers.has('autoHide')), false);
  await toggle(); await state('LISTENING');
  await bar.evaluate(() => { stt.ws.bufferedAmount = 8000; stt.uplink.offer(new ArrayBuffer(128000)); });
  await toggle(); await state('ERROR');
  await bar.locator('#close-btn').click({ force: true });
  await state('HIDDEN', 1000);
  assert.equal(await bar.evaluate(() => timers.has('autoHide')), false);
  await toggle(); await state('LISTENING');
  const count = await bar.evaluate(() => __sockets.length);
  await bar.evaluate(() => { stt.ws.bufferedAmount = 8000; stt.uplink.offer(new ArrayBuffer(640000)); });
  await state('ERROR');
  assert.match(await bar.locator('#transcript-text').innerText(), /Network slow.*dropped/);
  await new Promise(r => setTimeout(r, 1500));
  assert.equal(await bar.evaluate(() => __sockets.length), count);
  assert.equal(await bar.evaluate(() => stt.stream), null);
});

test('runtime encoder error switches to fresh Raw session; LISTENING only after fallback is live', async () => {
  await state('HIDDEN');
  await bar.evaluate(() => { localStorage.setItem('sonioxAudioFormat','compressed'); });
  await toggle(); await state('LISTENING');
  assert.equal(await bar.evaluate(() => stt.audioFormat), 'opus');
  const oldCount = await bar.evaluate(() => __sockets.length);
  await bar.evaluate(() => stt.recorder.onerror(new Event('error')));
  await state('LISTENING');
  await bar.waitForFunction(() => stt.audioFormat === 'pcm' && sttLive && !!stt.processor);
  assert.equal(await bar.evaluate(() => __sockets.length), oldCount+1);
  assert.equal(await bar.evaluate(() => __sockets.at(-2).closed), true);
  assert.match(await bar.locator('#transport-status').innerText(), /Raw.*repeat/);
  assert.equal(await bar.locator('#transcript-text').innerText(), '', 'restart label must clear on live');
  await toggle(); await state('HIDDEN');
  await toggle(); await state('LISTENING');
  assert.equal(await bar.evaluate(() => stt.audioFormat), 'pcm', 'fallback must stick until reload');
  await toggle(); await state('HIDDEN');
});

test('fallback preserves in-flight command UI until its existing completion/feedback returns to listening', async () => {
  await bar.evaluate(() => {
    // Simulate a freshly loaded renderer's page preference without real network.
    stt._pageState.fallback = false;
    localStorage.setItem('sonioxAudioFormat', 'compressed');
  });
  await toggle(); await state('LISTENING');
  await bar.evaluate(() => {
    setState('PROCESSING', 'Command already being processed');
    stt.recorder.onerror(new Event('error'));
  });
  await bar.waitForFunction(() => stt.audioFormat === 'pcm' && sttLive && !!stt.processor);
  assert.equal(await bar.evaluate(() => state), 'PROCESSING');
  await bar.evaluate(() => setState('SUCCESS', 'Original command finished'));
  await state('LISTENING');
  await toggle(); await state('HIDDEN');
});


test('a backlog drop followed by reconnect clears the notice; a later normal Stop stays hidden', async () => {
  await bar.evaluate(() => { localStorage.setItem('sonioxAudioFormat', 'raw'); });
  await toggle(); await state('LISTENING');
  await bar.evaluate(() => {
    stt.ws.bufferedAmount = 8000; stt.uplink.offer(new ArrayBuffer(128000));
    stt.ws.onclose({ code: 1006, reason: 'network stall' });
  });
  await state('CONNECTING'); await state('LISTENING');
  assert.equal(await bar.locator('#transport-status').innerText(), '');
  assert.equal(await bar.evaluate(() => transportNotice), '');
  await toggle(); await state('HIDDEN');
});


test('start-time Opus encoder fallback stays visible after reconnect, queue recovery and next session', async () => {
  await bar.evaluate(() => {
    stt._pageState.fallback = false;
    localStorage.setItem('sonioxAudioFormat', 'compressed');
    window.__nativeRecorder = window.MediaRecorder;
    window.MediaRecorder = class extends window.__nativeRecorder {
      constructor() { throw new Error('offline encoder construction failed'); }
    };
  });
  try {
    await toggle(); await state('LISTENING');
    assert.equal(await bar.evaluate(() => stt.audioFormat), 'pcm');
    assert.match(await bar.locator('#transport-status').innerText(), /Compressed.*unavailable.*Raw PCM.*restart/);
    assert.equal(await bar.locator('#transport-status').isVisible(), true);
    await bar.evaluate(() => stt.ws.onclose({ code: 1006, reason: 'offline reconnect' }));
    await state('CONNECTING'); await state('LISTENING');
    assert.match(await bar.locator('#transport-status').innerText(), /Compressed.*unavailable.*Raw PCM.*restart/);
    await bar.evaluate(() => { stt.ws.bufferedAmount = 8000; stt.uplink.offer(new ArrayBuffer(128000)); });
    await bar.waitForFunction(() => document.getElementById('transport-status').textContent.includes('behind'));
    await bar.evaluate(() => { stt.ws.bufferedAmount = 0; stt.uplink.pump(); });
    assert.match(await bar.locator('#transport-status').innerText(), /Compressed.*unavailable.*Raw PCM.*restart/);
    await toggle(); await state('HIDDEN');
    await toggle(); await state('LISTENING');
    assert.match(await bar.locator('#transport-status').innerText(), /Compressed.*unavailable.*Raw PCM.*restart/);
    await toggle(); await state('HIDDEN');
    await bar.evaluate(() => localStorage.setItem('sonioxAudioFormat', 'raw'));
    await toggle(); await state('LISTENING');
    assert.equal(await bar.locator('#transport-status').innerText(), '', 'manual Raw must not claim encoder unavailable');
    await toggle(); await state('HIDDEN');
  } finally {
    await bar.evaluate(() => { window.MediaRecorder = window.__nativeRecorder; delete window.__nativeRecorder; });
  }
});
