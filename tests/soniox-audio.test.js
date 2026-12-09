const { test } = require('node:test');
const assert = require('node:assert/strict');
const { AudioUplink, selectFormat, OPUS_MIME } = require('../ui/soniox-audio');

function rig(rate = 3000) {
  const sent = [], warnings = [], caps = [];
  let task;
  const ws = { readyState: 1, bufferedAmount: 0, send(b) { sent.push(b); this.bufferedAmount += b.size ?? b.byteLength; } };
  const q = new AudioUplink(ws, rate, {
    report: s => warnings.push(s), cap: s => caps.push(s),
    schedule: fn => { task = fn; return 1; }, cancel: () => { task = null; },
  });
  return { ws, q, sent, warnings, caps, tick() { const f = task; task = null; f?.(); }, get scheduled() { return !!task; } };
}

test('format chooses Opus only when encoder supports WebM; explicit Raw and sticky fallback win', () => {
  const recorder = { isTypeSupported: m => m === OPUS_MIME };
  assert.equal(selectFormat('compressed', false, recorder), 'opus');
  assert.equal(selectFormat('raw', false, recorder), 'pcm');
  assert.equal(selectFormat('compressed', true, recorder), 'pcm');
  assert.equal(selectFormat('compressed', false, undefined), 'pcm');
  assert.equal(selectFormat('compressed', false, { isTypeSupported() { throw Error(); } }), 'pcm');
});

for (const rate of [3000, 32000]) {
  test(`FIFO bounds native sends, warns at >3s, drops at >=20s (${rate} B/s)`, () => {
    const r = rig(rate);
    r.ws.bufferedAmount = rate / 4;
    r.q.offer(new Uint8Array(rate * 4).buffer);
    assert.equal(r.sent.length, 0);
    assert.ok(r.warnings.at(-1) >= 4);
    r.q.offer(new Uint8Array(rate * 16).buffer);
    assert.equal(r.caps.length, 1);
    assert.ok(r.caps[0] >= 20);
    assert.equal(r.q.pendingBytes, 0);
    assert.equal(r.scheduled, false);
    r.q.offer(new ArrayBuffer(8)); r.tick();
    assert.equal(r.sent.length, 0);
  });
  test(`drain resumes and stop never flushes a large backlog (${rate} B/s)`, () => {
    const r = rig(rate);
    r.q.offer(new ArrayBuffer(rate));
    assert.ok(r.ws.bufferedAmount <= rate / 2);
    assert.ok(r.q.pendingBytes > 0);
    for (let i = 0; i < 5; i++) { r.ws.bufferedAmount = 0; r.tick(); }
    assert.equal(r.q.pendingBytes, 0);
    r.ws.bufferedAmount = rate;
    r.q.offer(new ArrayBuffer(rate * 4));
    const n = r.sent.length;
    assert.ok(r.q.finish() >= 4);
    assert.equal(r.q.finish(), 0);
    assert.equal(r.sent.length, n);
    assert.equal(r.scheduled, false);
  });
}

test('WebM header and all bytes remain ordered across fragmentation, including >750B chunks', async () => {
  const r = rig();
  const bytes = Uint8Array.from({ length: 3201 }, (_, i) => i % 251);
  r.q.offer(new Blob([bytes.slice(0, 751)]));
  r.q.offer(new Blob([bytes.slice(751)]));
  while (r.q.pendingBytes) { r.ws.bufferedAmount = 0; r.tick(); }
  const combined = new Uint8Array(await new Blob(r.sent).arrayBuffer());
  assert.deepEqual(combined, bytes);
  assert.deepEqual(r.caps, []);
  assert.ok(r.ws.bufferedAmount <= 1500);
  r.q.finish();
});

test('delayed capture of small bytes is not 20s of backlog; closed sockets and empty frames ignored', () => {
  const r = rig();
  r.q.offer(new Blob([new Uint8Array(1000)]));
  assert.deepEqual(r.caps, []);
  r.q.offer(new ArrayBuffer(0));
  r.ws.readyState = 3; r.q.offer(new ArrayBuffer(80000));
  assert.deepEqual(r.caps, []);
  r.q.finish();
});

test('hard byte bound rejects huge delayed blobs before any send', () => {
  const r = rig(); r.q.offer(new ArrayBuffer(640001));
  assert.equal(r.sent.length, 0);
  assert.equal(r.caps.length, 1);
});

test('send failure reports terminal cap rather than leaking a pump or throwing from audio callback', () => {
  const r = rig(); r.ws.send = () => { throw new Error('closed'); };
  assert.doesNotThrow(() => r.q.offer(new ArrayBuffer(1000)));
  assert.equal(r.caps.length, 1); assert.equal(r.scheduled, false);
});
