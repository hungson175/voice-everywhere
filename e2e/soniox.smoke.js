// Explicit opt-in only. Exactly two short sessions: Opus and PCM control.
// Uses dummy app credentials, injects only Soniox into an isolated test renderer.
const { test } = require('node:test');
const assert = require('node:assert/strict');
const path = require('node:path');
const os = require('node:os');
const fs = require('node:fs');
const { _electron: electron } = require('playwright-core');
const { loadEnvFile } = require('../electron/env-loader');

test('approved short Soniox acceptance: compressed + Raw, text EOS, no retries', { skip: process.env.VE_LIVE_SONIOX_SMOKE !== '1', timeout: 60000 }, async t => {
  const key = loadEnvFile(path.join(os.homedir(), 'dev/.env')).SONIOX_API_KEY;
  assert.ok(key, 'Soniox key unavailable');
  const userData = fs.mkdtempSync(path.join(os.tmpdir(), 've-soniox-smoke-'));
  let app;
  try {
    app = await electron.launch({ executablePath: require('electron'),
      args: [path.join(__dirname, 'offline-main.cjs'), '--no-sandbox', '--use-fake-ui-for-media-stream', '--use-fake-device-for-media-stream', `--use-file-for-fake-audio-capture=${path.join(__dirname, 'fixtures/voice-command.wav')}`],
      env: { ...process.env, VE_TEST_USER_DATA: userData },
    });
    let bar;
    for (let i=0;i<100;i++) {
      bar = app.windows().find(w => w.url().endsWith('/ui/bar.html'));
      if (bar) break;
      await new Promise(r=>setTimeout(r,100));
    }
    assert.ok(bar);
    await bar.waitForFunction(() => typeof appConfig !== 'undefined' && appConfig);
    for (const mode of ['compressed','raw']) {
      const result = await bar.evaluate(async ({ key, mode }) => {
        const engine = new SonioxSTT({ preference: () => mode, pageState: { fallback: false } });
        engine.setConfig(appConfig.soniox);
        let text = '', failure = '', finished = false, processedMs = 0;
        engine.onTranscript = full => { text = full; };
        engine.onError = e => { failure = e.message; };
        engine.onClose = e => { if (!finished) failure = e.message; };
        const parse = engine._handleMessage.bind(engine);
        engine._handleMessage = event => {
          const m = JSON.parse(event.data);
          if (m.finished) finished = true;
          processedMs = Math.max(processedMs, m.total_audio_proc_ms || 0);
          parse(event);
        };
        try {
          await engine.start(key);
          let bytes = 0;
          const send = engine.ws.send.bind(engine.ws);
          engine.ws.send = data => { if (typeof data !== 'string') bytes += data.size ?? data.byteLength; send(data); };
          await new Promise(r => setTimeout(r, 8000));
          if (engine.recorder && engine.recorder.state !== 'inactive') {
            await new Promise(resolve => { engine.recorder.onstop = resolve; engine.recorder.stop(); });
          }
          if (engine.processor) engine.processor.onaudioprocess = null;
          engine.stream?.getTracks().forEach(t => t.stop());
          const drainDeadline = Date.now()+2000;
          while (engine.uplink?.pendingBytes && Date.now()<drainDeadline) await new Promise(r=>setTimeout(r,25));
          if (engine.uplink?.pendingBytes) throw Error('acceptance uplink did not drain');
          const eosAt = performance.now();
          engine.ws.send(''); // Soniox EOS is an EMPTY TEXT frame, not binary b''.
          const endDeadline = Date.now()+8000;
          while (!finished && !failure && Date.now()<endDeadline) await new Promise(r=>setTimeout(r,25));
          return { mode, actualFormat: engine.audioFormat, finished, processedMs, textNonempty: !!text.trim(), bytes, afterEosMs: Math.round(performance.now()-eosAt), error: failure };
        } finally { await engine.stop(); }
      }, { key, mode });
      // No key or transcript content in the retained log.
      console.log(JSON.stringify(result));
      assert.equal(result.actualFormat, mode === 'raw' ? 'pcm' : 'opus');
      assert.equal(result.error, ''); assert.equal(result.finished, true);
      assert.equal(result.textNonempty, true); assert.ok(result.processedMs > 6000);
    }
  } finally {
    await app?.close(); fs.rmSync(userData, { recursive: true, force: true });
  }
});
