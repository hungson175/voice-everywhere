/** Soniox-only audio transport. No provider calls; usable by Node tests. */
(function (root, factory) {
  const api = factory();
  if (typeof module !== 'undefined' && module.exports) module.exports = api;
  else root.SonioxAudio = api;
})(typeof globalThis !== 'undefined' ? globalThis : this, function () {
  'use strict';
  const OPUS_MIME = 'audio/webm;codecs=opus';
  const OPUS_BPS = 24000;
  const SLICE_MS = 200;
  const pageState = { fallback: false }; // sticky across engine switches until renderer reload

  function selectFormat(preference, fallback, Recorder) {
    if (preference === 'raw' || fallback) return 'pcm';
    try { return Recorder?.isTypeSupported(OPUS_MIME) ? 'opus' : 'pcm'; }
    catch { return 'pcm'; }
  }

  /**
   * Keep almost all unsent audio in our FIFO, NOT the WebSocket's native queue:
   * close() still transmits already-queued bytes. Fragmentation preserves every
   * byte in order (including the first WebM header); no middle-stream eviction.
   * Seconds are byte/rate estimates for Opus, exact for constant-rate PCM.
   */
  class AudioUplink {
    constructor(ws, bytesPerSecond, { report = () => {}, cap = () => {}, schedule = (fn, ms) => setTimeout(fn, ms), cancel = id => clearTimeout(id) } = {}) {
      this.ws = ws;
      this.rate = bytesPerSecond;
      this.report = report;
      this.cap = cap;
      this.schedule = schedule;
      this.cancel = cancel;
      this.pending = [];
      this.pendingBytes = 0;
      this.ended = false;
      this.timer = null;
      this.warning = 0;
    }
    get seconds() { return (this.pendingBytes + (this.ws.bufferedAmount || 0)) / this.rate; }
    offer(data) {
      if (this.ended || this.ws.readyState !== 1) return;
      const size = data.size ?? data.byteLength;
      if (!size) return;
      this.pending.push(data);
      this.pendingBytes += size;
      this.pump();
    }
    pump() {
      if (this.ended) return;
      const limit = this.rate / 4;
      try {
        if (this.pendingBytes <= 640000) {
          while (this.pending.length && this.ws.readyState === 1 && (this.ws.bufferedAmount || 0) < limit) {
            const head = this.pending[0];
            const n = head.size ?? head.byteLength;
            const part = Math.min(n, limit);
            this.ws.send(part === n ? head : head.slice(0, part));
            this.pendingBytes -= part;
            if (part === n) this.pending.shift();
            else this.pending[0] = head.slice(part);
          }
        }
      } catch {
        this.cap(this.finish());
        return;
      }
      if (this.seconds >= 20 || this.pendingBytes > 640000) {
        this.cap(this.finish());
        return;
      }
      const warning = this.seconds > 3 ? Math.ceil(this.seconds) : 0;
      if (warning !== this.warning) { this.warning = warning; this.report(warning); }
      if (this.pending.length && this.timer === null) {
        this.timer = this.schedule(() => { this.timer = null; this.pump(); }, 50);
      }
    }
    /** No flush on stop: bound the native tail and drop everything we still own. */
    finish() {
      if (this.ended) return 0;
      const seconds = this.seconds;
      this.ended = true;
      if (this.timer !== null) this.cancel(this.timer);
      this.timer = null;
      this.pending = [];
      this.pendingBytes = 0;
      return seconds;
    }
  }
  return { AudioUplink, selectFormat, OPUS_MIME, OPUS_BPS, SLICE_MS, pageState };
});
