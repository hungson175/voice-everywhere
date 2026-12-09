const { test } = require('node:test');
const assert = require('node:assert/strict');
const SonioxSTT = require('../ui/stt');
const config = require('../config.json').soniox;

const pause = () => new Promise(r => setImmediate(r));
function environment(t, { supported = true, ctorThrows = false, startThrows = false, denied = false, preference = 'compressed' } = {}) {
  const originals = new Map(['navigator', 'AudioContext', 'WebSocket', 'MediaRecorder'].map(k => [k, Object.getOwnPropertyDescriptor(globalThis, k)]));
  const sockets = [], recorders = [], tracks = [];
  class Socket {
    constructor() { this.readyState = 0; this.bufferedAmount = 0; this.sent = []; sockets.push(this); setImmediate(() => { if (!this.closed) { this.readyState = 1; this.onopen?.(); } }); }
    send(d) { this.sent.push(d); }
    close() { this.closed = true; this.readyState = 3; }
  }
  class Recorder {
    static isTypeSupported() { return supported; }
    constructor(stream, opts) { if (ctorThrows) throw Error('encoder ctor'); this.stream = stream; this.opts = opts; recorders.push(this); }
    start(ms) { if (startThrows) throw Error('encoder start'); this.state = 'recording'; this.timeslice = ms; }
    stop() { this.state = 'inactive'; this.stopped = true; }
  }
  class Context {
    constructor() { this.sampleRate = 16000; this.destination = {}; }
    createMediaStreamSource() { return { connect() {}, disconnect() {} }; }
    createAnalyser() { return { disconnect() {} }; }
    createScriptProcessor() { return { connect() {}, disconnect() {} }; }
    async close() { this.closed = true; }
  }
  for (const [k, value] of Object.entries({ WebSocket: Socket, MediaRecorder: Recorder, AudioContext: Context, navigator: { mediaDevices: { async getUserMedia() {
    if (denied) { const e = Error('permission denied'); e.name = 'NotAllowedError'; throw e; }
    const track = { stop() { this.stopped = true; } }; tracks.push(track);
    return { getTracks: () => [track] };
  } } } })) Object.defineProperty(globalThis, k, { configurable: true, value });
  t.after(() => { for (const [k, d] of originals) { if (d) Object.defineProperty(globalThis, k, d); else delete globalThis[k]; } });
  const pageState = { fallback: false };
  const stt = new SonioxSTT({ preference: () => preference, pageState }); stt.setConfig(config);
  const errors = [], statuses = [];
  stt.onError = e => errors.push(e); stt.onStatus = s => statuses.push(s);
  t.after(() => stt.stop());
  return { stt, sockets, recorders, tracks, errors, statuses, pageState };
}

test('compressed capture config precedes WebM bytes; exact recorder options, fresh headers after restart', async t => {
  const r = environment(t);
  const context = { terms: ['backend', 'Soniox'] };
  await r.stt.start('test-only', context);
  assert.equal(r.stt.audioFormat, 'opus');
  assert.equal(r.stt.audioFallbackNotice, '');
  const cfg = JSON.parse(r.sockets[0].sent[0]);
  assert.equal(cfg.model, config.model); assert.deepEqual(cfg.language_hints, config.language_hints);
  assert.equal(cfg.enable_endpoint_detection, true); assert.deepEqual(cfg.context, context);
  assert.equal(cfg.audio_format, 'auto'); assert.equal('sample_rate' in cfg, false); assert.equal('num_channels' in cfg, false);
  assert.deepEqual(r.recorders[0].opts, { mimeType: 'audio/webm;codecs=opus', audioBitsPerSecond: 24000 });
  assert.equal(r.recorders[0].timeslice, 200); assert.equal(r.stt.processor, null);
  const header = new Blob([new Uint8Array([0x1a, 0x45, 0xdf, 0xa3])]);
  r.recorders[0].ondataavailable({ data: header });
  assert.equal(r.sockets[0].sent[1], header);
  const late = r.recorders[0].ondataavailable;
  await r.stt.stop(); late({ data: header });
  assert.equal(r.sockets[0].sent.length, 2);
  assert.ok(r.tracks.every(x => x.stopped));
  await r.stt.start('test-only');
  assert.equal(r.recorders.length, 2); assert.equal(r.stt.audioFormat, 'opus');
});

for (const mode of ['unsupported', 'ctor', 'start', 'raw']) test(`${mode} uses fresh PCM socket, never mixes WebM and PCM`, async t => {
  const r = environment(t, { supported: mode !== 'unsupported', ctorThrows: mode === 'ctor', startThrows: mode === 'start', preference: mode === 'raw' ? 'raw' : 'compressed' });
  await r.stt.start('test-only');
  assert.equal(r.stt.audioFormat, 'pcm');
  const cfg = JSON.parse(r.sockets.at(-1).sent[0]);
  assert.equal(cfg.audio_format, 'pcm_s16le'); assert.equal(cfg.sample_rate, 16000); assert.equal(cfg.num_channels, 1);
  r.stt.processor.onaudioprocess({ inputBuffer: { getChannelData: () => new Float32Array([0, 1, -1]) } });
  assert.ok(r.sockets.at(-1).sent.at(-1) instanceof ArrayBuffer);
  assert.ok(r.sockets.slice(0, -1).every(s => s.closed));
});

test('runtime encoder failure falls back once; Raw choice sticks across engine recreation', async t => {
  const r = environment(t); await r.stt.start('test-only');
  r.recorders[0].onerror(); await pause(); await pause();
  assert.equal(r.stt.audioFormat, 'pcm'); assert.ok(r.sockets[0].closed);
  assert.equal(r.pageState.fallback, true); assert.equal(r.errors.length, 0);
  assert.ok(r.statuses.some(s => /Raw.*repeat/i.test(s)));
  await r.stt.stop(); await r.stt.start('test-only'); assert.equal(r.recorders.length, 1);
});

for (const code of [1003, 1007]) test(`format close ${code} falls back once; a second refusal does not loop`, async t => {
  const r = environment(t); const drops = []; r.stt.onClose = e => drops.push(e);
  await r.stt.start('test-only'); r.stt.ws.onclose({ code, reason: 'unsupported audio' }); await pause(); await pause();
  assert.equal(r.stt.audioFormat, 'pcm'); assert.equal(r.errors.length, 0);
  r.stt.ws.onclose({ code, reason: 'still refused' }); assert.equal(drops.length, 1);
});

for (const [code, message, fallback] of [[400,'Unsupported WebM audio format',false], [415,'Cannot decode audio',false], [401,'Invalid audio format API key',false], [429,'Audio format rate limit',false], [400,'Invalid model',false], [400,'Audio duration limit exceeded',false], [400,'Audio decode error',true], [400,'Invalid audio data format',true], [400,'Unsupported audio format',true], [null,'Failed to decode audio sample rate',true], [429,'Failed to decode audio',false], [415,'Failed to decode audio',false]]) {
  test(`provider ${code} ${message}: fallback=${fallback}`, async t => {
    const r = environment(t); await r.stt.start('test-only');
    r.stt.ws.onmessage({ data: JSON.stringify({ error_code: code, error_message: message }) }); await pause(); await pause();
    assert.equal(r.stt.audioFormat, fallback ? 'pcm' : 'opus'); assert.equal(r.errors.length, fallback ? 0 : 1);
  });
}

test('plain 1006 never triggers PCM fallback', async t => {
  const r = environment(t); let drop; r.stt.onClose = e => { drop = e; };
  await r.stt.start('test-only'); r.stt.ws.onclose({ code: 1006 }); await pause();
  assert.equal(r.sockets.length, 1); assert.equal(r.pageState.fallback, false); assert.equal(drop.transient, true);
});

test('permission denial is definite with no encoder retry', async t => {
  const r = environment(t, { denied: true });
  await assert.rejects(r.stt.start('test-only'), e => e.name === 'NotAllowedError' && e.transient === false);
  assert.equal(r.pageState.fallback, false); assert.equal(r.sockets.length, 0);
});

test('stop during fallback cancels restart and never resurrects a session', async t => {
  const r = environment(t); await r.stt.start('test-only');
  r.recorders[0].onerror(); await r.stt.stop(); await pause();
  assert.equal(r.stt.ws, null); assert.ok(r.tracks.every(x => x.stopped));
});

test('hard cap stops mic, clears FIFO and is not reconnectable', async t => {
  const r = environment(t); await r.stt.start('test-only');
  r.stt.ws.bufferedAmount = 750;
  r.recorders[0].ondataavailable({ data: new Blob([new Uint8Array(60000)]) });
  assert.equal(r.errors.length, 1); assert.equal(r.errors[0].transient, false);
  assert.match(r.errors[0].message, /Network slow.*dropped.*s/i);
  assert.equal(r.stt.ws, null); assert.ok(r.tracks.every(x => x.stopped));
});

test('stop reports and discards queued audio without new sends', async t => {
  const r = environment(t); await r.stt.start('test-only');
  const socket = r.stt.ws; socket.bufferedAmount = 750;
  r.recorders[0].ondataavailable({ data: new Blob([new Uint8Array(12000)]) });
  const n = socket.sent.length; await r.stt.stop();
  assert.equal(socket.sent.length, n);
  assert.ok(r.statuses.some(s => /dropped.*s/i.test(s)));
});

test('stop while getUserMedia is pending releases late tracks before opening a socket', async t => {
  const r = environment(t); let resolve;
  navigator.mediaDevices.getUserMedia = () => new Promise(r => { resolve = r; });
  const started = r.stt.start('test-only'); await r.stt.stop();
  const track = { stop() { this.stopped = true; } }; resolve({ getTracks: () => [track] });
  await assert.rejects(started, /stopped while connecting/);
  assert.equal(track.stopped, true); assert.equal(r.stt.ws, null); assert.equal(r.sockets.length, 0);
});

test('fallback state reports connecting then live; stop while fallback mic is pending does not report live', async t => {
  const r = environment(t); const states = []; r.stt.onFallbackState = v => states.push(v);
  await r.stt.start('test-only'); r.recorders[0].onerror(); await pause(); await pause();
  assert.deepEqual(states, [false, true]);
});

test('fallback failure is reported and cannot leave the bar connecting forever', async t => {
  const r = environment(t); await r.stt.start('test-only');
  navigator.mediaDevices.getUserMedia = async () => { const e = Error('permission revoked'); e.name = 'NotAllowedError'; throw e; };
  r.recorders[0].onerror(); await pause(); await pause();
  assert.equal(r.errors.length, 1); assert.equal(r.errors[0].transient, false);
  assert.equal(r.stt.ws, null);
});

test('cancel during fallback mic request releases late tracks and never reports live', async t => {
  const r = environment(t); const states = []; r.stt.onFallbackState = v => states.push(v);
  await r.stt.start('test-only'); let resolve;
  navigator.mediaDevices.getUserMedia = () => new Promise(r => { resolve = r; });
  r.recorders[0].onerror(); await pause();
  await r.stt.stop(); const track = { stop() { this.stopped = true; } };
  resolve({ getTracks: () => [track] }); await pause();
  assert.deepEqual(states, [false]); assert.equal(track.stopped, true); assert.equal(r.stt.ws, null); assert.equal(r.errors.length, 0);
});

test('unsupported encoding remains Raw until reload even if later capability checks change', async t => {
  const r = environment(t, { supported: false }); await r.stt.start('test-only');
  assert.equal(r.pageState.fallback, true);
  await r.stt.stop(); MediaRecorder.isTypeSupported = () => true;
  const fresh = new SonioxSTT({ preference: () => 'compressed', pageState: r.pageState }); fresh.setConfig(config);
  t.after(() => fresh.stop()); await fresh.start('test-only');
  assert.equal(fresh.audioFormat, 'pcm');
});

for (const code of [1003, 1007]) {
  for (const reply of [{ tokens: [] }, { total_audio_proc_ms: 10 }, { tokens: [{ text: 'hello', is_final: true }] }]) {
    test(`close ${code} after provider reply ${JSON.stringify(reply)} must not downgrade`, async t => {
      const r = environment(t); const drops = []; r.stt.onClose = err => drops.push(err);
      await r.stt.start('test-only');
      r.stt.ws.onmessage({ data: JSON.stringify(reply) });
      r.stt.ws.onclose({ code, reason: 'close after reply' }); await pause();
      assert.equal(r.sockets.length, 1); assert.equal(r.pageState.fallback, false);
      assert.equal(drops.length, 1); assert.equal(drops[0].transient, true);
      // Guard must reset for each new session, not stick for the app lifetime.
      await r.stt.stop(); await r.stt.start('test-only');
      r.stt.ws.onclose({ code, reason: 'format rejected before first reply' }); await pause(); await pause();
      assert.equal(r.stt.audioFormat, 'pcm'); assert.equal(r.sockets.length, 3);
    });
  }
}

for (const errorType of ['invalid_request', 'server_error']) {
  test(`explicit format phrase with error_type=${errorType}`, async t => {
    const r = environment(t); await r.stt.start('test-only');
    r.stt.ws.onmessage({ data: JSON.stringify({ error_code: 400, error_type: errorType, error_message: 'Unsupported audio data format; sample rate mismatch' }) });
    await pause(); await pause();
    assert.equal(r.stt.audioFormat, errorType === 'invalid_request' ? 'pcm' : 'opus');
  });
}

test('realistic pre-open 1006 fails transiently without a format fallback or second socket', async t => {
  const r = environment(t);
  const Socket = globalThis.WebSocket;
  globalThis.WebSocket = class extends Socket {
    constructor() {
      super(); this.closed = true; // suppress the fake successful open
      setImmediate(() => this.onclose?.({ code: 1006, reason: '' }));
    }
  };
  await assert.rejects(r.stt.start('test-only'), e => e.transient === true && /1006/.test(e.message));
  assert.equal(r.sockets.length, 1); assert.equal(r.pageState.fallback, false);
  assert.equal(r.stt.ws, null); assert.ok(r.tracks.every(track => track.stopped));
});


test('startup fallback status remains queryable for the UI after connection success clears old notices', async t => {
  const r = environment(t, { ctorThrows: true }); await r.stt.start('test-only');
  assert.match(r.stt.audioFallbackNotice, /Compressed.*unavailable.*Raw PCM.*restart/);
  await r.stt.stop(); await r.stt.start('test-only');
  assert.match(r.stt.audioFallbackNotice, /Raw PCM.*restart/);
});

test('manual Raw does not claim automatic downgrade', async t => {
  const r = environment(t, { preference: 'raw' }); await r.stt.start('test-only');
  assert.equal(r.stt.audioFallbackNotice, '');
});
