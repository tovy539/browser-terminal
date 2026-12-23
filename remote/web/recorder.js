// Copyright (c) 2026 Shenzhen Kaihong Digital Industry Development Co., Ltd.
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

"use strict";

// ---------------------------------------------------------------------------
// Screen recording state machine
// ---------------------------------------------------------------------------
//
// The recorder sits on the *wire* stream rather than on the canvas: the session already receives
// encoded H.264 with an avcC description and ADTS AAC with capture times, so recording needs no
// re-encode, no captureStream(), and produces the same picture quality the viewer sees. mp4.js turns
// the collected samples into a real .mp4.
//
// No DOM APIs here on purpose -- packets in, Blob parts out -- so the whole policy (pre-roll,
// keyframe start, timestamp unwrapping, stop) can be driven from Node against a captured stream.
//
// Two things shape the design:
//
//   * A playable H.264 track has to start on a keyframe. The device emits an IDR only every GOP
//     (~3s at the default settings) and not at all while the screen is still, so a recorder that
//     only starts collecting on click would either miss the first seconds or begin on a delta frame
//     that no decoder can use. Instead the last GOP is kept in a small pre-roll buffer, and a click
//     starts the file at the newest keyframe already in hand; when the pre-roll has gone stale
//     (a still screen -- nothing to record anyway) the recorder arms itself and starts on the next
//     keyframe.
//   * `captureMs` is the device's own clock and the right time base for the file (it is the moment
//     the frame was grabbed, not the moment the browser received it), but it is a uint32 that wraps
//     and it is shared by video and audio, so one unwrapper feeds both.

(function (root, factory) {
  if (typeof module !== "undefined" && module.exports) {
    // Node: used by the recording tests with a captured stream.
    module.exports = factory(require("./mp4.js"));
  } else if (typeof window !== "undefined") {
    window.LrdRecorder = factory(window.LrdMp4);
  }
})(typeof self !== "undefined" ? self : this, function (MP4) {

  const VIDEO_HDR_SIZE = 8;
  const AUDIO_HDR_SIZE = 8;
  const VIDEO_FLAG_DUP = 0x01;

  const IDLE = "idle";
  const ARMED = "armed";
  const RECORDING = "recording";

  // How much of the stream before the click is kept, so the file can start at a keyframe that is
  // still decodable. It has to be wider than the encoder's GOP (45 encoded frames, ~3s at 15fps)
  // and wider than the longest gap between audio packets, because a still screen emits no frames at
  // all: the GOP counter only advances when something moves.
  const PRE_ROLL_MS = 5000;

  // Recording keeps the encoded samples in memory until the user stops, so an unbounded recording
  // would eventually take the tab down. At the default 6 Mbps this is roughly 11 minutes; the
  // recorder stops itself and saves what it has rather than losing everything.
  const DEFAULT_MAX_BYTES = 512 * 1024 * 1024;

  class ScreenRecorder {
    constructor(options = {}) {
      // The page has exactly one ADTS parser (app.js's parseAdts); injecting it keeps this module
      // free of a duplicate rather than re-implementing the bit unpacking here.
      this.parseAdts = options.parseAdts || (() => []);
      this.onChange = options.onChange || (() => {});
      this.onComplete = options.onComplete || (() => {});
      this.maxBytes = options.maxBytes || DEFAULT_MAX_BYTES;

      this.width = 0;
      this.height = 0;
      this.fps = 0;
      this.avcC = null;
      this.lengthSize = 4;
      this.state = IDLE;
      this.message = "";
      this.startedAt = 0;       // performance.now(), for the on-screen timer only
      this.resetBuffers();
    }

    resetBuffers() {
      this.preVideo = [];
      this.preAudio = [];
      this.video = [];
      this.audio = [];
      this.audioInfo = null;
      this.startMs = 0;
      this.lastSeenMs = null;
      this.lastRaw = null;
      this.lastUnwrapped = null;
      this.bytes = 0;
      this.dropped = 0;
    }

    get active() { return this.state !== IDLE; }
    get recording() { return this.state === RECORDING; }

    // Elapsed time of the recording as the file will contain it (device clock, so it matches the
    // mp4's duration rather than the wall clock of a stalled tab).
    get elapsedMs() {
      if (this.state !== RECORDING || this.lastSeenMs === null) return 0;
      return Math.max(0, this.lastSeenMs - this.startMs);
    }

    // Called from SCREEN_INFO / H264_CONFIG. Both can arrive again mid-session (the device re-sends
    // H264_CONFIG whenever the encoder's parameter sets change), so this only ever updates fields.
    configure(fields) {
      if (fields.width) this.width = fields.width;
      if (fields.height) this.height = fields.height;
      if (fields.fps) this.fps = fields.fps;
      if (fields.avcC && fields.avcC.length >= 7) {
        this.avcC = fields.avcC;
        this.lengthSize = (fields.avcC[4] & 0x03) + 1;
      }
    }

    setState(state, message) {
      this.state = state;
      this.message = message || "";
      this.onChange(this);
    }

    // uint32 captureMs -> monotonic milliseconds. Video and audio go through the same unwrapper, so
    // the two tracks stay on one timeline.
    advance(raw) {
      const next = MP4.unwrapTimestamp(this.lastRaw, this.lastUnwrapped, raw);
      this.lastRaw = next.raw;
      this.lastUnwrapped = next.unwrapped;
      return next.unwrapped;
    }

    // ---------------------------------------------------------------- input

    onVideo(payload, isKey, flags, captureMs) {
      const time = this.advance(captureMs);
      this.lastSeenMs = time;
      // A duplicate packet repeats the previous picture (the server sends one every 500ms so a still
      // screen still proves the link is alive). It carries no new image, so it is only useful for
      // knowing the recording is still running -- which is exactly what lastSeenMs now records.
      if (flags & VIDEO_FLAG_DUP) return;
      if (payload.length <= VIDEO_HDR_SIZE) return;

      // The parameter sets travel in-band on keyframes as well as in H264_CONFIG. If the config
      // message never arrived (or arrived before this recorder existed), recover avcC from the
      // packets themselves -- without it the file has no way to describe its own video track.
      if (!this.avcC) {
        const recovered = MP4.avcCFromAnnexB(payload.subarray(VIDEO_HDR_SIZE), this.lengthSize);
        if (recovered) this.avcC = recovered;
      }

      const data = MP4.sampleFromAnnexB(payload.subarray(VIDEO_HDR_SIZE), this.lengthSize);
      // Everything parameter-set-ish or empty: nothing decodable in this packet.
      if (!data) return;
      const sample = { data, timeMs: time, isKey: !!isKey };

      if (this.state === RECORDING) {
        this.appendVideo(sample);
        return;
      }
      if (this.state === ARMED) {
        if (!isKey) {
          this.dropped++;
          return;
        }
        this.begin(sample);
        return;
      }

      // Idle: maintain the pre-roll.
      if (isKey) {
        this.preVideo = [sample];
        // Audio before this keyframe cannot belong to the file, which now starts here.
        this.preAudio = this.preAudio.filter((frame) => frame.timeMs >= time);
        return;
      }
      if (!this.preVideo.length) return;             // no keyframe yet: deltas are useless
      if (time - this.preVideo[0].timeMs > PRE_ROLL_MS) {
        // The keyframe this GOP started from is too old to keep; start over at the next one.
        this.preVideo = [];
        this.preAudio = [];
        return;
      }
      this.preVideo.push(sample);
    }

    onAudio(payload) {
      if (payload.length <= AUDIO_HDR_SIZE) return;
      const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
      const time = this.advance(view.getUint32(0, true));
      const sampleRate = view.getUint16(4, true);
      const channels = payload[6] || 2;

      const frames = this.parseAdts(payload.subarray(AUDIO_HDR_SIZE));
      if (!frames.length) return;
      const first = frames[0];
      const info = {
        sampleRate, channels,
        objectType: first.objectType, freqIndex: first.freqIndex,
        channelConfig: first.channelConfig || channels,
        asc: first.config,
      };
      if (this.state === RECORDING && !this.audioInfo) this.audioInfo = info;

      for (const frame of frames) {
        // A copy: the parser hands back views into the receive buffer, which the session recycles as
        // soon as this message is handled.
        const entry = { data: frame.payload.slice(), timeMs: time };
        if (this.state === RECORDING) this.appendAudio(entry);
        else this.preAudio.push(entry);
      }

      // Trim the pre-roll on every packet: the audio side can run for minutes while the screen is
      // still, and only the last few seconds around a usable keyframe are ever needed.
      if (this.state !== RECORDING && this.lastSeenMs !== null) {
        const cutoff = this.lastSeenMs - PRE_ROLL_MS;
        while (this.preAudio.length && this.preAudio[0].timeMs < cutoff) this.preAudio.shift();
      }
      this.lastSeenMs = this.lastSeenMs === null ? time : Math.max(this.lastSeenMs, time);
    }

    appendVideo(sample) {
      this.video.push(sample);
      this.bytes += sample.data.length;
      if (this.bytes >= this.maxBytes) this.autoStop();
    }

    appendAudio(frame) {
      this.audio.push(frame);
      this.bytes += frame.data.length;
      if (this.bytes >= this.maxBytes) this.autoStop();
    }

    // ---------------------------------------------------------------- control

    start() {
      if (this.state !== IDLE) return;
      // Usability is the pre-roll's own time span, not its age: a still screen keeps producing
      // audio (so the wall clock runs on) while the newest video sample -- which is what the user
      // is looking at -- stays exactly where it was. Judging against the wall clock would throw
      // away a perfectly good keyframe on a screen that has not changed, which is the one case
      // where there is nothing else to record.
      const newest = this.preVideo.length ? this.preVideo[this.preVideo.length - 1].timeMs : null;
      const usablePreRoll = newest !== null && (newest - this.preVideo[0].timeMs) <= PRE_ROLL_MS;
      if (usablePreRoll) {
        this.begin(this.preVideo[0], this.preVideo);
        return;
      }
      this.preVideo = [];
      this.setState(ARMED, "等待关键帧…");
    }

    begin(keySample, preVideo) {
      // Anchor the file at the keyframe, but never further back than the pre-roll window: on a
      // screen that has been still for minutes the keyframe in hand is that old, and taking its
      // timestamp literally would prepend minutes of frozen picture before the audio starts. With
      // the clamp the still frame becomes the first sample at t=0 and everything after it keeps its
      // real spacing (finish() clamps the few pre-roll samples this pushes below zero).
      const live = this.lastSeenMs === null ? keySample.timeMs : this.lastSeenMs;
      this.startMs = Math.max(keySample.timeMs, live - PRE_ROLL_MS);
      this.video = preVideo ? preVideo.slice() : [keySample];
      this.audio = this.preAudio.filter((frame) => frame.timeMs >= this.startMs);
      this.audioInfo = null;
      this.bytes = this.video.reduce((sum, sample) => sum + sample.data.length, 0) +
        this.audio.reduce((sum, frame) => sum + frame.data.length, 0);
      this.preVideo = [];
      this.preAudio = [];
      this.startedAt = (typeof performance !== "undefined" ? performance.now() : Date.now());
      this.setState(RECORDING, "录制中");
    }

    // Manual stop. Returns { ok, ... }: the caller decides how to hand the file to the user, so that
    // nothing here needs a document or URL API.
    stop() {
      if (this.state === IDLE) return { ok: false, reason: "idle" };
      const armed = this.state === ARMED;
      const result = armed ? { ok: false, reason: "no-keyframe" } : this.finish();
      this.abort();
      return result;
    }

    abort() {
      this.resetBuffers();
      this.setState(IDLE, "");
    }

    // Triggered from inside packet handling when the memory cap is hit; the same result a manual
    // stop would produce is handed to onComplete.
    autoStop() {
      if (this.state !== RECORDING) return;
      const result = this.finish();
      this.abort();
      result.reason = "limit";
      this.onComplete(result);
    }

    finish() {
      if (!this.video.length) return { ok: false, reason: "no-video" };
      const startMs = this.startMs;
      // The last video sample has to keep its time on the timeline: a still screen sends nothing, so
      // without this the frame on screen when the user stopped would be missing from the duration.
      let endMs = this.lastSeenMs === null ? startMs : this.lastSeenMs;
      for (const sample of this.video) endMs = Math.max(endMs, sample.timeMs);
      for (const frame of this.audio) endMs = Math.max(endMs, frame.timeMs);

      const clip = (timeMs) => Math.max(0, timeMs - startMs);
      const audioFrames = this.audio
        .filter((frame) => frame.timeMs >= startMs)
        .map((frame) => ({ data: frame.data, timeMs: clip(frame.timeMs) }));

      const built = MP4.buildMp4({
        width: this.width,
        height: this.height,
        avcC: this.avcC,
        video: this.video.map((sample) => ({
          data: sample.data,
          timeMs: clip(sample.timeMs),
          isKey: sample.isKey,
        })),
        videoEndMs: clip(endMs),
        audio: this.audioInfo && audioFrames.length ? {
          frames: audioFrames,
          sampleRate: this.audioInfo.sampleRate,
          channels: this.audioInfo.channels,
          objectType: this.audioInfo.objectType,
          freqIndex: this.audioInfo.freqIndex,
          channelConfig: this.audioInfo.channelConfig,
          asc: this.audioInfo.asc,
        } : null,
      });
      if (!built.ok) return built;
      built.durationMs = endMs - startMs;
      return built;
    }
  }

  return {
    ScreenRecorder,
    IDLE, ARMED, RECORDING,
    PRE_ROLL_MS,
    DEFAULT_MAX_BYTES,
  };
});
