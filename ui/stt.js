/**
 * Speech-to-text clients — run in the bar renderer.
 *
 * MicStreamSTT owns what every engine shares: the mic (Web Audio API), the
 * connect guard, default PCM capture, teardown, and reporting a drop. Soniox
 * overrides capture with WebM/Opus plus a bounded uplink. An
 * engine subclass supplies only its socket and protocol:
 *   _openSocket(apiKey, context, sessionOptions) → WebSocket-like object
 *   _handshake(ws, apiKey, context, sessionOptions) — before any audio
 *   _handleMessage(event), resetTranscript()
 *
 * SonioxSTT (here) and GrokSTT (grok-stt.js) are the engines.
 *
 * Soniox CRITICAL PROTOCOL:
 * 1. Send JSON config FIRST (text frame)
 * 2. Then binary audio ONLY (no more JSON!)
 */

const SonioxTransport = typeof module !== "undefined" && module.exports
  ? require("./soniox-audio") : globalThis.SonioxAudio;

const SOCKET_OPEN = 1; // WebSocket.OPEN — also used by socket-like transports

/**
 * Soniox marks protocol events with whole tokens: "<end>" (an endpoint) and
 * "<fin>" (a manual finalize). They are not speech and never reach the
 * transcript — else "thank you.<end>" never matches the stop word.
 */
const CONTROL_TOKEN = /^<[a-z]+>$/;

/**
 * Soniox error codes worth retrying: the server was busy or failed, not our
 * request. Anything else (400 bad config, 401 bad key, 402 no credit …) is a
 * refusal that the same request will get again.
 */
const TRANSIENT_ERROR_CODES = new Set([408, 429, 500, 502, 503, 504]);

/** An Error tagged for the bar: transient → reconnect, definite → tell the user. */
function sttError(message, transient) {
  const err = new Error(message);
  err.transient = transient;
  return err;
}

class MicStreamSTT {
  constructor(engineName) {
    this.engineName = engineName;
    this.ws = null;
    this.audioContext = null;
    this.source = null;
    this.processor = null;
    this.analyser = null;
    this.stream = null;
    this.onTranscript = null; // (fullTranscript, finalTranscript, hasFinal) => void
    this.onError = null; // (error) => void — error.transient says retry or not
    this.onClose = null; // (error) => void — the live socket closed on its own
    this._captureGeneration = 0;
    this._connectReject = null; // settle fn for the in-flight connect await
  }

  /** { sample_rate, num_channels, chunk_size } for the mic. */
  _audioConfig() {
    return { sample_rate: 16000, num_channels: 1, chunk_size: 4096 };
  }

  /** Reset per-session state; throw if the engine cannot start. */
  _beginSession(_sessionOptions) {}

  /** Anything the engine must send or await before the first audio frame. */
  async _handshake(_ws, _apiKey, _context, _sessionOptions) {}

  /** Why the socket closed before it was ready. Engines refine this. */
  _closedBeforeReady(e) {
    return sttError(`${this.engineName} connection closed (${e && e.code})`, true);
  }

  /**
   * Start mic capture and connect.
   * @param {string} apiKey
   * @param {object} [context] - vocabulary: { terms, translation_terms, general }
   * @param {object} [sessionOptions] - engine session fields (Soniox translation)
   */
  async start(apiKey, context, sessionOptions = {}) {
    // Clean up any stale session first (rapid toggle safety). stop() nulls
    // handles synchronously so the fresh pipeline below owns new objects.
    if (this.ws || this.stream || this.audioContext) {
      await this.stop();
    }

    this._beginSession(sessionOptions);
    const cfg = this._audioConfig();
    const captureGeneration = ++this._captureGeneration;

    // Get microphone
    console.log("[stt] Requesting mic...");
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        audio: {
          channelCount: cfg.num_channels,
          sampleRate: { ideal: cfg.sample_rate },
          echoCancellation: true,
          noiseSuppression: true,
        },
      });
      if (captureGeneration !== this._captureGeneration) {
        stream.getTracks().forEach(track => track.stop());
        throw new Error("stopped while connecting");
      }
      this.stream = stream;
    } catch (err) {
      // No permission / no device: retrying will not grant it.
      err.transient = false;
      throw err;
    }

    // Set up Web Audio pipeline
    this.audioContext = new AudioContext({ sampleRate: cfg.sample_rate });
    const source = this.audioContext.createMediaStreamSource(this.stream);
    this.source = source;

    // AnalyserNode for waveform visualization
    this.analyser = this.audioContext.createAnalyser();
    this.analyser.fftSize = 256;
    source.connect(this.analyser);

    console.log("[stt] Mic OK, sample rate:", this.audioContext.sampleRate);

    console.log(`[stt] Connecting to ${this.engineName}...`);
    this.ws = this._openSocket(apiKey, context, sessionOptions);
    const pendingWs = this.ws;

    await this._untilConnected((resolve, reject) => {
      pendingWs.onopen = () => resolve();
      pendingWs.onerror = () => reject(sttError(`${this.engineName} connection failed`, true));
      pendingWs.onclose = (e) => reject(this._closedBeforeReady(e));
    });
    this._abortIfStale(pendingWs);

    console.log(`[stt] Connected to ${this.engineName}`);
    await this._handshake(pendingWs, apiKey, context, sessionOptions);
    this._abortIfStale(pendingWs);

    this._attachSocket(this.ws);

    this._startCapture();
    console.log("[stt] Audio pipeline connected, streaming...");
  }

  _startCapture() {
    const cfg = this._audioConfig();
    this.processor = this.audioContext.createScriptProcessor(
      cfg.chunk_size || 4096, cfg.num_channels, cfg.num_channels
    );
    this.processor.onaudioprocess = (e) => {
      if (this.ws?.readyState === SOCKET_OPEN) {
        const int16 = this._float32ToInt16(e.inputBuffer.getChannelData(0));
        this._sendAudio(int16.buffer);
      }
    };
    this.source.connect(this.processor);
    this.processor.connect(this.audioContext.destination);
  }

  _sendAudio(data) { this.ws.send(data); }

  /**
   * Await one connect step (socket open, engine ready) with a 10 s bound.
   * stop() rejects it at once instead of leaving start() hanging.
   */
  _untilConnected(executor, timeoutMs = 10000) {
    return new Promise((resolve, reject) => {
      const timeout = setTimeout(
        () => fail(sttError(`${this.engineName} connection timeout`, true)),
        timeoutMs
      );
      const settle = () => {
        clearTimeout(timeout);
        this._connectReject = null;
      };
      const fail = (err) => {
        settle();
        reject(err);
      };
      // stop() calls this to fail fast instead of hanging until timeout/open.
      this._connectReject = fail;
      executor(() => {
        settle();
        resolve();
      }, fail);
    });
  }

  /**
   * Stopped (or restarted) while connecting — close the orphaned socket
   * and abort instead of resurrecting a session after toggle-off.
   */
  _abortIfStale(pendingWs) {
    if (this.ws === pendingWs) return;
    try {
      pendingWs.close();
    } catch {
      // ignore — socket may already be gone
    }
    throw new Error("stopped while connecting");
  }

  /**
   * Handlers for the live socket. stop() detaches them before closing, so any
   * close that reaches onclose is a drop: the network, a server restart, or
   * the engine's stream limit. An error event is only logged — a close always
   * follows it, and reporting both tore the session down twice.
   */
  _attachSocket(ws) {
    ws.onmessage = (event) => { if (this.ws === ws) this._handleMessage(event); };
    ws.onerror = (e) => {
      console.error("[stt] WS error:", e);
    };
    ws.onclose = (e) => {
      console.log("[stt] WS closed: code=" + e.code + " reason=" + e.reason);
      if (ws !== this.ws) return; // a socket we already replaced
      this.onClose?.(sttError(`${this.engineName} connection closed (${e.code})`, true));
    };
  }

  /**
   * Get the AnalyserNode for waveform visualization.
   */
  getAnalyser() {
    return this.analyser;
  }

  /**
   * Stop mic and disconnect. Fully tears down the pipeline so idle CPU/GPU
   * is ~0: disconnects the MediaStreamSource + analyser + processor nodes,
   * clears onaudioprocess and WebSocket handlers (a late close/error can
   * never call back into the app), stops ALL getUserMedia tracks, closes
   * the socket cleanly, and awaits audioContext.close().
   *
   * Idempotent: handles are nulled synchronously, so concurrent/double
   * stops and rapid start→stop→start races close nothing twice. Async but
   * safe to call without await (teardown of captured refs continues in the
   * background while new sessions own fresh objects).
   */
  async stop() {
    ++this._captureGeneration;
    // Fail a pending connect await immediately (toggle-off mid-CONNECTING)
    // instead of leaving start() hanging until timeout/open.
    if (this._connectReject) {
      const rejectConnect = this._connectReject;
      this._connectReject = null;
      try {
        rejectConnect(new Error("stopped while connecting"));
      } catch {
        // ignore — teardown must never throw
      }
    }

    // Detach callbacks FIRST so in-flight audio/socket events cannot
    // resurrect the pipeline after teardown begins.
    if (this.processor) {
      try {
        this.processor.onaudioprocess = null;
      } catch {
        // ignore — teardown must never throw
      }
    }
    if (this.ws) {
      try {
        this.ws.onmessage = null;
        this.ws.onerror = null;
        this.ws.onclose = null;
      } catch {
        // ignore — teardown must never throw
      }
    }

    // Capture then null synchronously: makes stop idempotent and makes a
    // concurrent start's fresh handles immune to this teardown.
    const source = this.source;
    const analyser = this.analyser;
    const processor = this.processor;
    const audioContext = this.audioContext;
    const stream = this.stream;
    const ws = this.ws;
    this.source = null;
    this.analyser = null;
    this.processor = null;
    this.audioContext = null;
    this.stream = null;
    this.ws = null;

    for (const node of [source, analyser, processor]) {
      try {
        if (node && typeof node.disconnect === "function") node.disconnect();
      } catch {
        // ignore — best-effort node teardown
      }
    }
    if (stream) {
      try {
        stream.getTracks().forEach((t) => {
          try {
            t.stop();
          } catch {
            // ignore — one bad track must not spare the rest
          }
        });
      } catch {
        // ignore — a broken stream object must not abort teardown
      }
    }
    if (ws) {
      try {
        ws.close();
      } catch {
        // ignore — socket may already be gone
      }
    }
    if (audioContext) {
      try {
        await audioContext.close();
      } catch {
        // ignore — context may already be closed
      }
    }
  }

  /**
   * Convert Float32 audio samples to Int16 PCM.
   */
  _float32ToInt16(float32) {
    const int16 = new Int16Array(float32.length);
    for (let i = 0; i < float32.length; i++) {
      const s = Math.max(-1, Math.min(1, float32[i]));
      int16[i] = s < 0 ? s * 0x8000 : s * 0x7fff;
    }
    return int16;
  }
}

class SonioxSTT extends MicStreamSTT {
  constructor({ preference, pageState } = {}) {
    super("Soniox");
    this._preference = preference || (() => {
      try { return localStorage.getItem("sonioxAudioFormat") || "compressed"; }
      catch { return "compressed"; }
    });
    this._pageState = pageState || SonioxTransport.pageState;
    this.audioFormat = "pcm";
    this.recorder = null;
    this.uplink = null;
    this.onStatus = null;
    this._epoch = 0;
    this._retryingFormat = false;
    this.originalTranscript = "";
    this.translationTranscript = "";
    this.translationEnabled = false;
    this.sonioxConfig = null; // loaded from config.json
  }

  // Persistent mode status: connection success or backlog recovery must not
  // hide a sticky downgrade while Settings still requests Compressed.
  get audioFallbackNotice() {
    return this.audioFormat === "pcm" && this._pageState.fallback && this._preference() !== "raw"
      ? "Compressed audio unavailable — using Raw PCM until restart"
      : "";
  }

  async start(apiKey, context, sessionOptions = {}) {
    if (this.ws || this.stream || this.audioContext) await this.stop();
    const epoch = ++this._epoch;
    this._args = [apiKey, context, sessionOptions];
    const preference = this._preference();
    this.audioFormat = SonioxTransport.selectFormat(
      preference, this._pageState.fallback, globalThis.MediaRecorder
    );
    if (this.audioFormat === "pcm" && preference !== "raw") this._pageState.fallback = true;
    try {
      await super.start(apiKey, context, sessionOptions);
    } catch (err) {
      if (epoch !== this._epoch) throw err;
      if (err.encoderFailure && this.audioFormat === "opus") {
        this._pageState.fallback = true;
        await this.stop();
        if (this._epoch !== epoch + 1) throw new Error("stopped during audio fallback");
        this.onStatus?.("Compressed audio unavailable — using Raw PCM");
        return this.start(apiKey, context, sessionOptions);
      }
      await this.stop();
      throw err;
    }
  }

  _startCapture() {
    const socket = this.ws;
    this.uplink = new SonioxTransport.AudioUplink(socket,
      this.audioFormat === "opus" ? SonioxTransport.OPUS_BPS / 8 : this._audioConfig().sample_rate * 2, {
        report: seconds => this.onStatus?.(seconds ? `Network slow — ~${seconds} s behind` : ""),
        cap: seconds => {
          const err = sttError(`Network slow — dropped ~${Math.ceil(seconds)} s; stopped mic. Try again on a better connection.`, false);
          this.stop();
          this.onError?.(err);
        },
      });
    if (this.audioFormat !== "opus") return super._startCapture();
    try {
      const recorder = new MediaRecorder(this.stream, {
        mimeType: SonioxTransport.OPUS_MIME, audioBitsPerSecond: SonioxTransport.OPUS_BPS,
      });
      this.recorder = recorder;
      recorder.ondataavailable = event => {
        if (this.ws === socket && event.data.size) this.uplink?.offer(event.data);
      };
      recorder.onerror = () => { if (this.ws === socket) this._fallbackToPcm(); };
      recorder.start(SonioxTransport.SLICE_MS);
    } catch (cause) {
      const err = sttError("Opus encoder could not start", false);
      err.encoderFailure = true;
      throw err;
    }
  }

  _sendAudio(data) { this.uplink?.offer(data); }

  /** Runtime/provider fallback uses a NEW socket and capture, never mixed bytes. */
  async _fallbackToPcm() {
    if (this.audioFormat !== "opus" || this._pageState.fallback || this._retryingFormat || !this.ws) return;
    this._pageState.fallback = true;
    this._retryingFormat = true;
    this.onFallbackState?.(false);
    const args = this._args;
    const stoppedEpoch = this._epoch + 1;
    try {
      await this.stop();
      if (this._epoch !== stoppedEpoch) return;
      await this.start(...args);
      if (this.ws && this._epoch === stoppedEpoch + 1) {
        this.onFallbackState?.(true);
        this.onStatus?.("Using Raw PCM — repeat unfinished speech");
      }
    } catch (err) {
      if (this._epoch === stoppedEpoch + 2 && !/stopped/.test(err.message)) this.onError?.(err);
    } finally {
      this._retryingFormat = false;
    }
  }

  _attachSocket(ws) {
    super._attachSocket(ws);
    let providerReplied = false;
    const message = ws.onmessage;
    ws.onmessage = event => {
      if (this.ws !== ws) return;
      providerReplied = true; // any reply rules out the initial-format close heuristic
      message(event);
    };
    const dropped = ws.onclose;
    ws.onclose = event => {
      if (this.ws !== ws) return;
      if (this.audioFormat === "opus" && !providerReplied && [1003, 1007].includes(event.code)) {
        this._fallbackToPcm();
      } else dropped(event);
    };
  }

  async stop() {
    ++this._epoch;
    const recorder = this.recorder;
    this.recorder = null;
    if (recorder) {
      recorder.ondataavailable = null;
      recorder.onerror = null;
      try { if (recorder.state !== "inactive") recorder.stop(); } catch { /* teardown */ }
    }
    const seconds = this.uplink?.finish() || 0;
    this.uplink = null;
    if (seconds > 0.5) this.onStatus?.(`Stopped — dropped ~${Math.ceil(seconds)} s of unsent audio`);
    await super.stop();
  }

  /**
   * Set Soniox config from config.json (called once at init).
   */
  setConfig(sonioxConfig) {
    this.sonioxConfig = sonioxConfig;
  }

  _audioConfig() {
    return this.sonioxConfig;
  }

  _beginSession(sessionOptions) {
    if (!this.sonioxConfig) {
      throw new Error("Soniox config not set — call setConfig() first");
    }
    this.originalTranscript = "";
    this.translationTranscript = "";
    this.translationEnabled = !!sessionOptions.translation;
  }

  _openSocket() {
    return new WebSocket(this.sonioxConfig.ws_url);
  }

  async _handshake(ws, apiKey, context, sessionOptions) {
    // CRITICAL: Send JSON config as FIRST message
    const initMsg = this._buildInitMessage(apiKey, context, sessionOptions);
    console.log("[stt] Init msg:", JSON.stringify({ ...initMsg, api_key: "<hidden>" }, null, 2));
    ws.send(JSON.stringify(initMsg));
  }

  _buildInitMessage(apiKey, context, sessionOptions = {}) {
    const cfg = this.sonioxConfig;
    const initMsg = {
      api_key: apiKey,
      model: cfg.model,
      ...(this.audioFormat === "opus"
        ? { audio_format: "auto" }
        : { audio_format: cfg.audio_format, sample_rate: cfg.sample_rate, num_channels: cfg.num_channels }),
    };
    if (cfg.language_hints) initMsg.language_hints = cfg.language_hints;
    if (cfg.language_hints_strict != null) {
      initMsg.language_hints_strict = cfg.language_hints_strict;
    }
    // Finalize as soon as speech ends (~0.5 s). Without it Soniox holds the
    // last words — the stop word with them — non-final for ~6 s.
    initMsg.enable_endpoint_detection = cfg.enable_endpoint_detection !== false;
    if (context) initMsg.context = context;
    if (sessionOptions.translation) {
      initMsg.translation = sessionOptions.translation;
      initMsg.enable_language_identification = true;
    }
    return initMsg;
  }

  /**
   * Reset accumulated transcript.
   */
  resetTranscript() {
    this.originalTranscript = "";
    this.translationTranscript = "";
  }

  /**
   * Handle Soniox WebSocket message — parse tokens, accumulate transcript.
   */
  _handleMessage(event) {
    try {
      const data = JSON.parse(event.data);

      if (data.error_message) {
        // Match the sister project's explicit decode/format refusal phrases.
        // A generic 400 mentioning audio (duration, context, etc.) is not a codec failure.
        if (this.audioFormat === "opus" &&
            (data.error_type == null || data.error_type === "invalid_request") &&
            (data.error_code == null || data.error_code === 400) &&
            /audio decode error|invalid audio (?:data )?format|unsupported audio (?:data )?format|failed to decode/i.test(data.error_message)) {
          this._fallbackToPcm();
          return;
        }
        this.onError?.(sttError(data.error_message, TRANSIENT_ERROR_CODES.has(data.error_code)));
        return;
      }

      const tokens = data.tokens || [];
      let originalFinalText = "";
      let originalInterimText = "";
      let translationFinalText = "";
      let translationInterimText = "";

      for (const token of tokens) {
        if (CONTROL_TOKEN.test(token.text)) continue;
        const isTranslation = token.translation_status === "translation";
        if (isTranslation && token.is_final) {
          translationFinalText += token.text;
        } else if (isTranslation) {
          translationInterimText += token.text;
        } else if (token.is_final) {
          originalFinalText += token.text;
        } else {
          originalInterimText += token.text;
        }
      }

      if (originalFinalText) {
        this.originalTranscript += originalFinalText;
        console.log("[stt] transcript", {
          stt_model: this.sonioxConfig.model,
          text: originalFinalText,
        });
      }
      if (translationFinalText) {
        this.translationTranscript += translationFinalText;
        console.log("[stt] translation", {
          stt_model: this.sonioxConfig.model,
          text: translationFinalText,
        });
      }

      const originalFull = this.originalTranscript + originalInterimText;
      const translationFull = this.translationTranscript + translationInterimText;
      const displayFull = this.translationEnabled && translationFull
        ? translationFull
        : originalFull;
      const displayFinal = this.translationEnabled && this.translationTranscript
        ? this.translationTranscript
        : this.originalTranscript;

      this.onTranscript?.(
        displayFull,
        displayFinal,
        !!(translationFinalText || originalFinalText),
        {
          originalFull,
          originalFinal: this.originalTranscript,
          translationFull,
          translationFinal: this.translationTranscript,
          hasOriginalFinal: !!originalFinalText,
          hasTranslationFinal: !!translationFinalText,
        }
      );
    } catch (err) {
      console.error("STT message parse error:", err);
    }
  }
}

if (typeof module !== "undefined" && module.exports) {
  module.exports = SonioxSTT;
  module.exports.MicStreamSTT = MicStreamSTT;
  module.exports.sttError = sttError;
}
