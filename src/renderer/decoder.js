'use strict';

/**
 * WebCodecs H.264 Annex B video decoder for AXIOM.
 * - Parses SPS NAL unit from Annex B packets to build exact `avc1.PPCCLL` codec string.
 * - Tries `hardwareAcceleration: "prefer-hardware"`, automatically falls back to `"prefer-software"`.
 * - Rebuilds decoder cleanly on rotation/resolution changes or new SPS config packets.
 * - Tracks rolling FPS and decode latency for optional HUD stats.
 */
(function initAxiomDecoder(global) {
  function findAnnexBNalUnits(bytes) {
    const units = [];
    const len = bytes.length;
    let i = 0;

    const findStartCode = (start) => {
      for (let p = start; p < len - 2; p++) {
        if (bytes[p] === 0 && bytes[p + 1] === 0) {
          if (bytes[p + 2] === 1) return { pos: p, size: 3 };
          if (p + 3 < len && bytes[p + 2] === 0 && bytes[p + 3] === 1) {
            return { pos: p, size: 4 };
          }
        }
      }
      return null;
    };

    let sc = findStartCode(i);
    while (sc) {
      const nalStart = sc.pos + sc.size;
      const next = findStartCode(nalStart);
      const nalEnd = next ? next.pos : len;
      if (nalStart < nalEnd) {
        units.push({
          type: bytes[nalStart] & 0x1f,
          data: bytes.subarray(nalStart, nalEnd),
        });
      }
      sc = next;
    }
    return units;
  }

  function buildAvcCodecStringFromAnnexB(bytes) {
    const nals = findAnnexBNalUnits(bytes);
    for (const nal of nals) {
      if (nal.type === 7 && nal.data.length >= 4) {
        const profile = nal.data[1].toString(16).padStart(2, '0');
        const compat = nal.data[2].toString(16).padStart(2, '0');
        const level = nal.data[3].toString(16).padStart(2, '0');
        return `avc1.${profile}${compat}${level}`;
      }
    }
    return null;
  }

  function hasSpsNal(bytes) {
    const nals = findAnnexBNalUnits(bytes);
    return nals.some((n) => n.type === 7);
  }

  function bytesEqual(a, b) {
    if (!a || !b || a.length !== b.length) return false;
    for (let i = 0; i < a.length; i++) {
      if (a[i] !== b[i]) return false;
    }
    return true;
  }

  function concatUint8(a, b) {
    const out = new Uint8Array(a.length + b.length);
    out.set(a, 0);
    out.set(b, a.length);
    return out;
  }

  /**
   * Smooths Wi-Fi connection quality ('good' | 'fair' | 'poor') using:
   *  - 5-second rolling average of packet arrival jitter + 5-second drop count
   *  - Threshold deadband + ~2-second hold hysteresis before switching levels
   */
  class QualitySmoother {
    constructor(options = {}) {
      this.windowMs = options.windowMs || 5000;
      this.holdMs = options.holdMs || 2000;
      this.reset();
    }

    reset() {
      this._jitterSamples = [];
      this._dropTimestamps = [];
      this.level = 'good';
      this._pendingLevel = null;
      this._pendingSince = 0;
    }

    recordJitter(jitterMs, now) {
      if (typeof jitterMs !== 'number' || !Number.isFinite(jitterMs)) return;
      this._jitterSamples.push({ ts: now, val: Math.max(0, jitterMs) });
      this._prune(now);
    }

    recordDrop(now) {
      this._dropTimestamps.push(now);
      this._prune(now);
    }

    _prune(now) {
      const cutoff = now - this.windowMs;
      while (this._jitterSamples.length && this._jitterSamples[0].ts < cutoff) {
        this._jitterSamples.shift();
      }
      while (this._dropTimestamps.length && this._dropTimestamps[0] < cutoff) {
        this._dropTimestamps.shift();
      }
    }

    _classifyWithDeadband(avgJitter, recentDrops) {
      // Immediate escalation thresholds
      if (recentDrops >= 3 || avgJitter >= 55) return 'poor';

      if (this.level === 'poor') {
        // Require clear recovery before leaving 'poor'
        if (recentDrops >= 2 || avgJitter >= 45) return 'poor';
        if (recentDrops >= 1 || avgJitter >= 25) return 'fair';
        return 'good';
      }

      if (this.level === 'fair') {
        // Require clear recovery before stepping back to 'good'
        if (recentDrops >= 1 || avgJitter >= 18) return 'fair';
        return 'good';
      }

      // Currently 'good'
      if (recentDrops >= 1 || avgJitter >= 25) return 'fair';
      return 'good';
    }

    evaluate(now) {
      this._prune(now);
      let avgJitter = 0;
      if (this._jitterSamples.length > 0) {
        let sum = 0;
        for (let i = 0; i < this._jitterSamples.length; i++) {
          sum += this._jitterSamples[i].val;
        }
        avgJitter = sum / this._jitterSamples.length;
      }
      const recentDrops = this._dropTimestamps.length;
      const candidate = this._classifyWithDeadband(avgJitter, recentDrops);

      if (candidate === this.level) {
        this._pendingLevel = null;
        this._pendingSince = 0;
      } else if (this._pendingLevel !== candidate) {
        this._pendingLevel = candidate;
        this._pendingSince = now;
      } else if (now - this._pendingSince >= this.holdMs) {
        this.level = candidate;
        this._pendingLevel = null;
        this._pendingSince = 0;
      }

      return {
        quality: this.level,
        avgJitterMs: Math.round(avgJitter),
        recentDrops,
      };
    }
  }

  class AxiomVideoDecoder {
    constructor(canvas, callbacks = {}) {
      this.canvas = canvas;
      // Avoid `desynchronized: true` because Chromium promotes desynchronized canvases to an
      // unclipped OS swapchain overlay that punches square corners through CSS border-radius.
      this.ctx = canvas.getContext('2d', { alpha: false });
      this.onResize = callbacks.onResize || (() => {});
      this.onStats = callbacks.onStats || (() => {});
      this.onError = callbacks.onError || (() => {});
      this.onMode = callbacks.onMode || (() => {});

      this.decoder = null;
      this.codecString = null;
      this.accelerationMode = null;
      this.configPacket = null;
      this.videoWidth = 0;
      this.videoHeight = 0;
      this.waitingForKeyFrame = true;
      this.configuring = false;
      this._pendingPackets = [];
      this._destroyed = false;

      // Metrics & connection quality (5s rolling average + 2s hysteresis)
      this._frameTimestamps = [];
      this._pendingRecvTimes = new Map();
      this._latencyMs = 0;
      this._lastPacketArrivalMs = 0;
      this._lastInterArrivalMs = 0;
      this._jitterMs = 0;
      this._qualitySmoother = new QualitySmoother({ windowMs: 5000, holdMs: 2000 });
      this._statsTimer = setInterval(() => this._emitStats(), 500);
    }

    async handleSession(session) {
      if (this._destroyed) return;
      const { width, height } = session;
      if (width > 0 && height > 0) {
        const changed = width !== this.videoWidth || height !== this.videoHeight;
        this.videoWidth = width;
        this.videoHeight = height;
        if (changed) {
          this._updateCanvasSize(width, height);
          this.onResize({ width, height });
          // Rebuild decoder cleanly when rotation/resolution changes
          if (this.decoder) {
            this._closeDecoder();
            this.waitingForKeyFrame = true;
          }
        }
      }
    }

    async handlePacket(packet) {
      if (this._destroyed || !packet || !packet.data) return;
      const data = packet.data instanceof Uint8Array ? packet.data : new Uint8Array(packet.data);
      if (data.length === 0) return;

      if (packet.isConfig) {
        const isNewConfig = !bytesEqual(this.configPacket, data);
        this.configPacket = data;
        const parsedCodec = buildAvcCodecStringFromAnnexB(data);
        if (parsedCodec) {
          const codecChanged = parsedCodec !== this.codecString;
          this.codecString = parsedCodec;
          if (!this.decoder || codecChanged || isNewConfig) {
            await this._configureDecoder(parsedCodec);
          }
        }
        return;
      }

      // Some encoders inline SPS/PPS inside keyframes without a separate config packet
      if (!this.decoder && packet.isKeyFrame) {
        const inlineCodec = buildAvcCodecStringFromAnnexB(data);
        if (inlineCodec) {
          this.codecString = inlineCodec;
          await this._configureDecoder(inlineCodec);
        }
      }

      if (this.configuring) {
        if (this._pendingPackets.length < 30) {
          this._pendingPackets.push({ ...packet, data });
        }
        return;
      }

      if (!this.decoder || this.decoder.state !== 'configured') {
        return;
      }

      this._decodeMediaPacket(packet, data);
    }

    _decodeMediaPacket(packet, data) {
      const isKey = Boolean(packet.isKeyFrame);

      // Measure packet arrival jitter (RFC 3550-style smoothed inter-arrival variance)
      const arrivalNow = performance.now();
      if (this._lastPacketArrivalMs > 0) {
        const gap = arrivalNow - this._lastPacketArrivalMs;
        // Ignore idle gaps > 250ms when screen is static
        if (gap < 250 && this._lastInterArrivalMs > 0) {
          const diff = Math.abs(gap - this._lastInterArrivalMs);
          this._jitterMs = this._jitterMs + (diff - this._jitterMs) / 8;
          this._qualitySmoother.recordJitter(diff, arrivalNow);
        }
        this._lastInterArrivalMs = gap < 250 ? gap : 0;
      }
      this._lastPacketArrivalMs = arrivalNow;

      if (this.waitingForKeyFrame) {
        if (!isKey) return;
        this.waitingForKeyFrame = false;
      }

      // Backpressure guard: drop non-keyframes & jump cleanly to next keyframe to avoid corruption
      if (!isKey && this.decoder.decodeQueueSize > 6) {
        this.waitingForKeyFrame = true;
        this._qualitySmoother.recordDrop(arrivalNow);
        return;
      }

      let chunkData = data;
      if (isKey && this.configPacket && !hasSpsNal(data)) {
        chunkData = concatUint8(this.configPacket, data);
      }

      const timestamp = Number(packet.pts) || Math.round(performance.now() * 1000);
      if (packet.receivedAt) {
        this._pendingRecvTimes.set(timestamp, packet.receivedAt);
        if (this._pendingRecvTimes.size > 60) {
          const oldest = this._pendingRecvTimes.keys().next().value;
          this._pendingRecvTimes.delete(oldest);
        }
      }

      try {
        const chunk = new EncodedVideoChunk({
          type: isKey ? 'key' : 'delta',
          timestamp,
          data: chunkData,
        });
        this.decoder.decode(chunk);
      } catch (err) {
        // Recover cleanly by waiting for next keyframe or rebuilding decoder
        this.waitingForKeyFrame = true;
        if (this.decoder && this.decoder.state === 'closed' && this.codecString) {
          this._configureDecoder(this.codecString).catch(() => {});
        }
      }
    }

    async _configureDecoder(codec) {
      if (typeof VideoDecoder === 'undefined') {
        this.onError('WebCodecs VideoDecoder is unavailable in this environment.');
        return;
      }

      this.configuring = true;
      this._closeDecoder();

      const baseConfig = {
        codec,
        optimizeForLatency: true,
      };
      if (this.videoWidth > 0 && this.videoHeight > 0) {
        baseConfig.codedWidth = this.videoWidth;
        baseConfig.codedHeight = this.videoHeight;
      }

      const modes = ['prefer-hardware', 'prefer-software'];
      let configured = false;
      let lastError = null;

      for (const accel of modes) {
        const candidate = { ...baseConfig, hardwareAcceleration: accel };
        try {
          const support = await VideoDecoder.isConfigSupported(candidate);
          if (!support || !support.supported) {
            continue;
          }

          const decoder = new VideoDecoder({
            output: (frame) => this._onFrame(frame),
            error: (err) => this._onDecoderError(err, accel),
          });
          decoder.configure(candidate);
          this.decoder = decoder;
          this.accelerationMode = accel;
          this.waitingForKeyFrame = true;
          configured = true;
          this.onMode({ codec, hardwareAcceleration: accel });
          break;
        } catch (err) {
          lastError = err;
        }
      }

      this.configuring = false;

      if (!configured) {
        const msg = lastError
          ? `H.264 decoding is not supported (${codec}): ${lastError.message}`
          : `H.264 decoding is not supported on this system (codec ${codec}).`;
        this.onError(msg);
        return;
      }

      // Flush any packets queued while configuring
      const queued = this._pendingPackets;
      this._pendingPackets = [];
      for (const pkt of queued) {
        this._decodeMediaPacket(pkt, pkt.data);
      }
    }

    _onDecoderError(err, accel) {
      // If hardware decoding fails at runtime, seamlessly fall back to software decoding
      if (accel === 'prefer-hardware' && this.codecString && !this._destroyed) {
        this._closeDecoder();
        try {
          const fallbackCfg = {
            codec: this.codecString,
            optimizeForLatency: true,
            hardwareAcceleration: 'prefer-software',
          };
          if (this.videoWidth > 0 && this.videoHeight > 0) {
            fallbackCfg.codedWidth = this.videoWidth;
            fallbackCfg.codedHeight = this.videoHeight;
          }
          const decoder = new VideoDecoder({
            output: (frame) => this._onFrame(frame),
            error: (swErr) => {
              this.onError(`Video decoder error: ${swErr.message}`);
            },
          });
          decoder.configure(fallbackCfg);
          this.decoder = decoder;
          this.accelerationMode = 'prefer-software';
          this.waitingForKeyFrame = true;
          this.onMode({ codec: this.codecString, hardwareAcceleration: 'prefer-software' });
          return;
        } catch (_) {}
      }
      this.onError(`Video decoder error: ${err ? err.message : 'Unknown error'}`);
    }

    _onFrame(frame) {
      if (this._destroyed) {
        frame.close();
        return;
      }
      // Only infer dimensions from VideoFrame if no authoritative session packet has arrived yet.
      // Never overwrite session videoSize with macroblock-padded codedWidth (e.g. 464 vs 460),
      // which would break PositionMapper coordinate validation on the Android server.
      const fw = frame.displayWidth || frame.codedWidth;
      const fh = frame.displayHeight || frame.codedHeight;
      if (fw > 0 && fh > 0 && (!this.videoWidth || !this.videoHeight)) {
        this.videoWidth = fw;
        this.videoHeight = fh;
        this._updateCanvasSize(fw, fh);
        this.onResize({ width: fw, height: fh });
      }

      if (this.canvas.width > 0 && this.canvas.height > 0) {
        this.ctx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
      }

      const now = performance.now();
      this._frameTimestamps.push(now);
      const recvAt = this._pendingRecvTimes.get(frame.timestamp);
      if (recvAt !== undefined) {
        this._pendingRecvTimes.delete(frame.timestamp);
        const sample = Math.max(0, Date.now() - recvAt);
        this._latencyMs = this._latencyMs === 0 ? sample : this._latencyMs * 0.8 + sample * 0.2;
      }

      frame.close();
    }

    _updateCanvasSize(width, height) {
      if (this.canvas.width !== width || this.canvas.height !== height) {
        this.canvas.width = width;
        this.canvas.height = height;
      }
    }

    _emitStats() {
      const now = performance.now();
      const cutoff = now - 1000;
      while (this._frameTimestamps.length && this._frameTimestamps[0] < cutoff) {
        this._frameTimestamps.shift();
      }
      const smoothed = this._qualitySmoother.evaluate(now);
      this.onStats({
        fps: this._frameTimestamps.length,
        latencyMs: Math.round(this._latencyMs),
        jitterMs: smoothed.avgJitterMs,
        droppedFrames: smoothed.recentDrops,
        quality: smoothed.quality,
        width: this.videoWidth,
        height: this.videoHeight,
        codec: this.codecString || '',
        acceleration: this.accelerationMode || '',
      });
    }

    _closeDecoder() {
      if (this.decoder) {
        try {
          if (this.decoder.state !== 'closed') {
            this.decoder.close();
          }
        } catch (_) {}
        this.decoder = null;
      }
    }

    reset() {
      this._closeDecoder();
      this.configPacket = null;
      this.codecString = null;
      this.waitingForKeyFrame = true;
      this._pendingPackets = [];
      this._frameTimestamps = [];
      this._pendingRecvTimes.clear();
      this._latencyMs = 0;
      this._lastPacketArrivalMs = 0;
      this._lastInterArrivalMs = 0;
      this._jitterMs = 0;
      this._qualitySmoother.reset();
      if (this.ctx && this.canvas.width && this.canvas.height) {
        this.ctx.clearRect(0, 0, this.canvas.width, this.canvas.height);
      }
    }

    destroy() {
      this._destroyed = true;
      clearInterval(this._statsTimer);
      this._closeDecoder();
    }
  }

  global.AxiomDecoder = {
    AxiomVideoDecoder,
    QualitySmoother,
    findAnnexBNalUnits,
    buildAvcCodecStringFromAnnexB,
  };
})(window);
