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
// Protocol constants (mirrors include/lrd_proto.h)
// ---------------------------------------------------------------------------

const LRD_MAGIC = 0x5044524c;   // "LRDP"
const LRPX_MAGIC = 0x5850524c;  // "LRPX", the proxy's own framing
const LRD_HEADER = 12;

const MSG_HELLO = 1, MSG_KEY = 2, MSG_MOUSE = 3, MSG_CLIPBOARD_SET = 4;
const MSG_CLIPBOARD_DATA = 6, MSG_PING = 7, MSG_PONG = 8;
const MSG_SCREEN_INFO = 9, MSG_H264_CONFIG = 10, MSG_VIDEO_DATA = 11;
const MSG_AUTH_REQUIRED = 12, MSG_AUTH_RESPONSE = 13, MSG_AUTH_RESULT = 14;
// Client -> device: resolution/fps/bitrate/color and brightness/contrast/saturation. Payload is
// exactly 24 bytes (see common/proto.hpp): 4×u32, 4×u8, then 4 reserved zero bytes.
const MSG_VIDEO_CONTROL = 17;
// System audio from the device. A server without --audio never sends one, so an old client that
// does not know this type simply never sees it.
const MSG_AUDIO_DATA = 16;

const P_SERVER_LIST = 3, P_PAIRED = 5, P_ERROR = 6;

const VIDEO_HDR_SIZE = 8;
const VIDEO_FLAG_DUP = 0x01;

// Bit 0 of LrdScreenInfoPayload.reserved: the server is streaming its sound.
const SCREEN_INFO_HAS_AUDIO = 0x0001;
// LrdAudioPayloadHeader: captureMs(u32) sampleRate(u16) channels(u8) reserved(u8), then ADTS AAC.
const AUDIO_HDR_SIZE = 8;

const TOOLBAR_LINGER_MS = 3000;
// How close to the top edge the pointer must get before the bar slides in. A few pixels is enough
// for a mouse, but not for a touch pointer (which reports whole-pixel jumps), so it is a little
// generous on purpose.
const TOOLBAR_REVEAL_PX = 8;
// A single LRDP message is one video packet plus a header; anything far larger means the stream is
// out of sync and the length field is garbage.
const MAX_MESSAGE = 8 * 1024 * 1024;

// ---------------------------------------------------------------------------
// Small helpers
// ---------------------------------------------------------------------------

const $ = (id) => document.getElementById(id);

// The browser may be served behind a reverse proxy under a path prefix (/svc/remote/). Resolve the socket
// against the page itself instead of hard-coding /ws; at the root this is still ws://host/ws.
function webSocketUrl() {
  const url = new URL("ws", location.href);
  url.protocol = location.protocol === "https:" ? "wss:" : "ws:";
  return url.href;
}

function toast(message, ms = 2600) {
  const el = $("toast");
  el.textContent = message;
  el.classList.remove("hidden");
  clearTimeout(toast._timer);
  toast._timer = setTimeout(() => el.classList.add("hidden"), ms);
}

function show(el) { el.classList.remove("hidden"); }
function hide(el) { el.classList.add("hidden"); }

// One reusable scratch buffer: the receive path runs for every frame, and allocating a fresh
// DataView per packet would hand the GC far more work than the decode itself at 30fps.
const scratch = new DataView(new ArrayBuffer(8));

function utf8Encode(text) { return new TextEncoder().encode(text); }

// ---------------------------------------------------------------------------
// Annex-B -> AVCC
// ---------------------------------------------------------------------------

// The device sends Annex-B (00 00 01 / 00 00 00 01 start codes) but ships an avcC `description`.
// WebCodecs takes the description as avcC and then requires length-prefixed NALs, so every packet
// needs converting before it can be decoded.
function annexBToAvcc(data, lengthSize = 4) {
  const nals = [];
  let i = 0;
  let nalStart = -1;
  while (i + 3 <= data.length) {
    let startCode = 0;
    if (data[i] === 0 && data[i + 1] === 0) {
      if (data[i + 2] === 1) {
        startCode = 3;
      } else if (i + 4 <= data.length && data[i + 2] === 0 && data[i + 3] === 1) {
        startCode = 4;
      }
    }
    if (startCode) {
      if (nalStart >= 0) nals.push(data.subarray(nalStart, i));
      i += startCode;
      nalStart = i;
    } else {
      i++;
    }
  }
  if (nalStart >= 0 && nalStart < data.length) nals.push(data.subarray(nalStart));
  if (!nals.length) return data; // No start code: assume it is already length-prefixed.

  let total = 0;
  for (const nal of nals) total += lengthSize + nal.length;
  const out = new Uint8Array(total);
  let offset = 0;
  for (const nal of nals) {
    for (let b = 0; b < lengthSize; b++) {
      out[offset + b] = (nal.length >>> (8 * (lengthSize - 1 - b))) & 0xff;
    }
    out.set(nal, offset + lengthSize);
    offset += lengthSize + nal.length;
  }
  return out;
}

// x264 also emits parameter sets (SPS/PPS) and SEI. The agent forwards every NAL as its own
// packet, with the key flag set only on the IDR slice itself, so a parameter-set packet arrives
// marked "delta" after a keyframe. Feeding that to VideoDecoder as a delta corrupts the decoder.
// The avcC description already carries SPS/PPS, so these non-VCL packets are for the recorder, not
// the decoder.
function annexBHasVcl(data) {
  let i = 0;
  let foundStart = false;
  while (i + 3 <= data.length) {
    let sc = 0;
    if (data[i] === 0 && data[i + 1] === 0) {
      if (data[i + 2] === 1) sc = 3;
      else if (i + 4 <= data.length && data[i + 2] === 0 && data[i + 3] === 1) sc = 4;
    }
    if (!sc) { i++; continue; }
    foundStart = true;
    i += sc;
    if (i < data.length) {
      const nal = data[i] & 0x1f;
      if (nal >= 1 && nal <= 5) return true;
    }
  }
  // No Annex-B start code: assume the packet is already length-prefixed (annexBToAvcc would pass
  // it through), so let the decoder try instead of silently dropping every frame.
  return !foundStart && data.length > 0;
}

// ---------------------------------------------------------------------------
// X11 keysyms (mirrors the table in client/lrd_client.py)
// ---------------------------------------------------------------------------

const KEYSYM = {
  Backspace: 0xff08, Tab: 0xff09, Enter: 0xff0d, Escape: 0xff1b, Delete: 0xffff,
  Home: 0xff50, ArrowLeft: 0xff51, ArrowUp: 0xff52, ArrowRight: 0xff53, ArrowDown: 0xff54,
  PageUp: 0xff55, PageDown: 0xff56, End: 0xff57, Insert: 0xff63,
  F1: 0xffbe, F2: 0xffbf, F3: 0xffc0, F4: 0xffc1, F5: 0xffc2, F6: 0xffc3,
  F7: 0xffc4, F8: 0xffc5, F9: 0xffc6, F10: 0xffc7, F11: 0xffc8, F12: 0xffc9,
  " ": 0x0020, PrintScreen: 0xff61, ScrollLock: 0xff14, Pause: 0xff13, NumLock: 0xff7f,
  CapsLock: 0xffe5,
};

// Left/right variants need event.location, which event.key alone does not carry. Getting this
// wrong is not cosmetic: the device's IME uses the shift keys to toggle Chinese/English, and only
// one of them being delivered was a real bug in the desktop client earlier.
const KEYSYM_SIDED = {
  Shift: { 1: 0xffe1, 2: 0xffe2 },   // DOM location 1=left, 2=right
  Control: { 1: 0xffe3, 2: 0xffe4 },
  Alt: { 1: 0xffe9, 2: 0xffea },
  Meta: { 1: 0xffe7, 2: 0xffe8 },
};

const KEYSYM_NUMPAD = {
  "0": 0xffb0, "1": 0xffb1, "2": 0xffb2, "3": 0xffb3, "4": 0xffb4,
  "5": 0xffb5, "6": 0xffb6, "7": 0xffb7, "8": 0xffb8, "9": 0xffb9,
  ".": 0xffae, "/": 0xffaf, "*": 0xffaa, "-": 0xffad, "+": 0xffab, Enter: 0xff8d,
};

function keysymFor(event) {
  const key = event.key;
  if (KEYSYM_NUMPAD[key] !== undefined && event.location === 3) return KEYSYM_NUMPAD[key];
  const sided = KEYSYM_SIDED[key];
  if (sided) return sided[event.location] || sided[1];
  if (KEYSYM[key] !== undefined) return KEYSYM[key];
  // Printable characters: for these the keysym *is* the ASCII code, and taking it from the
  // resolved character rather than the physical key is what makes punctuation and the shift state
  // travel correctly.
  if (key.length === 1) {
    const code = key.codePointAt(0);
    if (code >= 0x20 && code <= 0x7e) return code;
  }
  return null;
}

function modifierBits(event) {
  return (event.shiftKey ? 1 : 0) | (event.ctrlKey ? 2 : 0) |
         (event.altKey ? 4 : 0) | (event.metaKey ? 8 : 0);
}

// ---------------------------------------------------------------------------
// AAC / ADTS
// ---------------------------------------------------------------------------

// Split an ADTS byte run into its ACC raw frames, plus the AudioSpecificConfig WebCodecs needs to
// configure the decoder. The server writes the ADTS headers itself (there is no container), so the
// two bytes of decoder configuration have to be rebuilt from them -- which is exactly what an MP4
// esds would have carried out of band. Pure, so it can be unit-tested under Node.
//
// Each frame is: syncword(12) ID(1) layer(2) protectionAbsent(1) profile(2) freqIndex(4) private(1)
// channelConfig(3) ... frameLength(13) ....
function parseAdts(bytes) {
  const frames = [];
  let config = null;
  let offset = 0;
  while (offset + 7 <= bytes.length) {
    if (bytes[offset] !== 0xff || (bytes[offset + 1] & 0xf0) !== 0xf0) {
      // Not a frame boundary (a truncated packet, or the stream is not ADTS at all): give up on the
      // rest rather than feeding the decoder garbage.
      break;
    }
    const protectionAbsent = bytes[offset + 1] & 0x01;
    const headerLen = protectionAbsent ? 7 : 9;
    const profile = (bytes[offset + 2] >> 6) & 0x03;
    const freqIndex = (bytes[offset + 2] >> 2) & 0x0f;
    const channelConfig = ((bytes[offset + 2] & 0x01) << 2) | ((bytes[offset + 3] >> 6) & 0x03);
    const frameLength = ((bytes[offset + 3] & 0x03) << 11) | (bytes[offset + 4] << 3) |
                        (bytes[offset + 5] >> 5);
    if (frameLength < headerLen || offset + frameLength > bytes.length) break;

    const objectType = profile + 1;   // ADTS profile is objectType - 1 (AAC-LC => 2)
    if (config === null) {
      config = new Uint8Array([
        (objectType << 3) | (freqIndex >> 1),
        ((freqIndex & 0x01) << 7) | (channelConfig << 3),
      ]);
    }
    frames.push({ config, objectType, freqIndex, channelConfig,
                  payload: bytes.subarray(offset + headerLen, offset + frameLength) });
    offset += frameLength;
  }
  return frames;
}

// AAC frames are 1024 samples each; the sampling frequency index is the MPEG-4 table, used only to
// sanity-check the rate the server announces.
const ADTS_SAMPLE_RATES = [96000, 88200, 64000, 48000, 44100, 32000, 24000, 22050,
                           16000, 12000, 11025, 8000, 7350, 0, 0, 0];

// ---------------------------------------------------------------------------
// LRDP framing
// ---------------------------------------------------------------------------

function lrdMessage(type, payload) {
  const body = payload || new Uint8Array(0);
  const out = new Uint8Array(LRD_HEADER + body.length);
  const view = new DataView(out.buffer);
  view.setUint32(0, LRD_MAGIC, true);
  view.setUint16(4, type, true);
  view.setUint16(6, 0, true);
  view.setUint32(8, body.length, true);
  out.set(body, LRD_HEADER);
  return out;
}

// Extract every complete LRDP/LRPX message from `buffer`, handing each to `handle`, and return the
// unconsumed tail. Pure so it can be unit-tested without a DOM.
function drainMessages(buffer, handle) {
  let offset = 0;
  while (buffer.length - offset >= LRD_HEADER) {
    const view = new DataView(buffer.buffer, buffer.byteOffset + offset, buffer.length - offset);
    const magic = view.getUint32(0, true);
    if (magic !== LRD_MAGIC && magic !== LRPX_MAGIC) {
      // Resynchronise one byte at a time: a corrupted stream must not wedge the view forever, and
      // skipping a whole header could step over the real start of the next message.
      offset += 1;
      continue;
    }
    const length = view.getUint32(8, true);
    if (length > MAX_MESSAGE) {
      offset += LRD_HEADER;
      continue;
    }
    if (buffer.length - offset < LRD_HEADER + length) break;
    handle(buffer.subarray(offset, offset + LRD_HEADER + length));
    offset += LRD_HEADER + length;
  }
  return offset === 0 ? buffer : buffer.subarray(offset);
}

// ---------------------------------------------------------------------------
// Password storage
// ---------------------------------------------------------------------------

const CRED_PREFIX = "lrd.password.";

function credKey(device) { return CRED_PREFIX + device.name + "@" + device.addr; }

function loadSavedPassword(device) {
  try { return localStorage.getItem(credKey(device)); } catch (err) { return null; }
}

function savePasswordFor(device, password) {
  try { localStorage.setItem(credKey(device), password); } catch (err) { /* private mode */ }
}

function forgetPasswordFor(device) {
  try { localStorage.removeItem(credKey(device)); } catch (err) { /* ignore */ }
}

// ---------------------------------------------------------------------------
// Password dialog
// ---------------------------------------------------------------------------

function askPassword(device) {
  return new Promise((resolve) => {
    $("password-who").textContent = `${device.name} 已开启密码验证`;
    $("password-input").value = "";
    $("password-remember").checked = true;
    show($("password-modal"));
    $("password-input").focus();

    const finish = (value) => {
      hide($("password-modal"));
      $("password-ok").onclick = null;
      $("password-cancel").onclick = null;
      $("password-input").onkeydown = null;
      resolve(value);
    };
    $("password-ok").onclick = () => {
      const value = $("password-input").value;
      if (value) finish({ password: value, remember: $("password-remember").checked });
    };
    $("password-cancel").onclick = () => finish(null);
    $("password-input").onkeydown = (event) => {
      if (event.key === "Enter") { event.preventDefault(); $("password-ok").click(); }
      if (event.key === "Escape") { event.preventDefault(); finish(null); }
      event.stopPropagation();
    };
  });
}

// ---------------------------------------------------------------------------
// Recording: the save prompt
// ---------------------------------------------------------------------------

// Finishing a recording is a question, not a download: the take may have been started by accident,
// may be too short, or may be a test -- and a browser download is not something the page can undo
// afterwards. Only the automatic stop (the in-memory size cap) saves without asking, because there
// the alternative is losing everything that was just recorded.
function askSaveRecording(device, result) {
  return new Promise((resolve) => {
    const size = (result.byteLength / (1024 * 1024)).toFixed(1);
    $("save-summary").textContent =
      `设备 ${device.name}：已录制 ${formatDuration(result.durationMs)}，约 ${size}MB` +
      `（${result.videoSamples} 帧` +
      `${result.audioSamples ? " + " + result.audioSamples + " 音频包" : "，无声音"}）。` +
      `是否下载保存为 mp4？`;
    show($("save-modal"));

    const finish = (save) => {
      hide($("save-modal"));
      $("save-ok").onclick = null;
      $("save-cancel").onclick = null;
      document.removeEventListener("keydown", onKey, true);
      resolve(save);
    };
    // Escape cancels. Captured (and stopped) so the key does not also travel to the device: the
    // session forwards window keydown to the remote desktop, and a modal is not part of it.
    const onKey = (event) => {
      if (event.key === "Escape") {
        event.preventDefault();
        event.stopPropagation();
        finish(false);
      }
    };
    $("save-ok").onclick = () => finish(true);
    $("save-cancel").onclick = () => finish(false);
    document.addEventListener("keydown", onKey, true);
  });
}

// ---------------------------------------------------------------------------
// Audio
// ---------------------------------------------------------------------------

// Plays the device's sound, which arrives as ADTS AAC frames on MSG_AUDIO_DATA.
//
// WebCodecs decodes to AudioData, which has to be turned into an AudioBuffer and *scheduled*, not
// played on arrival: each decoded frame is placed at the end of a running play-head so the browser
// mixes them back to back with no gap. The play-head is capped at a little ahead of real time --
// past that the client is drifting behind rather than absorbing jitter, and jumping back to the
// live edge is better than falling further behind.
//
// Sound is strictly optional: no AudioDecoder (Firefox without WebCodecs), an AudioContext that a
// browser refuses to start, or a decode error must leave the picture working, so every failure here
// only mutes audio.
class AudioSink {
  constructor() {
    this.enabled = true;      // the toolbar mute button
    this.failed = false;
    this.decoder = null;
    this.ctx = null;
    this.gain = null;
    this.playHead = 0;
    this.scheduled = 0;
    this.packets = 0;
    this.decodeErrors = 0;
    this.resyncs = 0;
    this.tsUs = 0;
    this.format = "";
  }

  setEnabled(enabled) {
    this.enabled = enabled;
    if (this.gain) this.gain.gain.value = enabled ? 1 : 0;
    if (!enabled) {
      // Drop what is queued as well: unmuting should not replay the last seconds of sound.
      this.playHead = 0;
    }
  }

  summary() {
    if (this.failed) return "不可用";
    if (!this.enabled) return "已静音";
    if (!this.format) return "未收到声音";
    return `${this.format} 帧=${this.scheduled}`;
  }

  // Called for every AUDIO_DATA message; the payload may hold several ADTS frames.
  feed(payload) {
    if (this.failed || !payload || payload.length <= AUDIO_HDR_SIZE) return;
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const sampleRate = view.getUint16(4, true);
    let channels = payload[6] || 2;
    this.packets++;

    const frames = parseAdts(payload.subarray(AUDIO_HDR_SIZE));
    if (!frames.length) return;
    if (!this.ensure(frames[0])) return;

    for (const frame of frames) {
      try {
        this.decoder.decode(new EncodedAudioChunk({
          // Monotonic and in microseconds, as WebCodecs wants. Derived from the frame count rather
          // than the server's captureMs, which is a millisecond counter that wraps.
          type: "key",
          timestamp: this.tsUs,
          data: frame.payload,
        }));
      } catch (err) {
        this.decodeErrors++;
      }
      this.tsUs += Math.round(1e6 * 1024 / (sampleRate || 48000));
    }
  }

  ensure(frame) {
    if (this.decoder) return true;
    if (typeof AudioDecoder === "undefined") {
      this.failed = true;
      return false;
    }
    try {
      this.ctx = new AudioContext();
      this.gain = this.ctx.createGain();
      this.gain.connect(this.ctx.destination);
      this.gain.gain.value = this.enabled ? 1 : 0;
    } catch (err) {
      this.failed = true;
      return false;
    }
    // Autoplay policy: the context starts suspended until the page has seen a gesture. The user is
    // already clicking around the remote desktop, so resume on the next one.
    const resume = () => { if (this.ctx && this.ctx.state === "suspended") this.ctx.resume(); };
    resume();
    window.addEventListener("pointerdown", resume);
    window.addEventListener("keydown", resume);

    const config = frame.config;
    const objectType = frame.objectType;
    const sampleRate = ADTS_SAMPLE_RATES[frame.freqIndex] || this.ctx.sampleRate;
    this.format = `${sampleRate}Hz/${frame.channelConfig}ch`;
    this.decoder = new AudioDecoder({
      output: (data) => this.play(data),
      error: () => { this.failed = true; },
    });
    try {
      this.decoder.configure({
        codec: "mp4a.40." + objectType,
        sampleRate,
        numberOfChannels: frame.channelConfig || 2,
        description: config,
      });
    } catch (err) {
      this.failed = true;
      return false;
    }
    return true;
  }

  play(data) {
    try {
      if (this.ctx.state === "suspended") this.ctx.resume();
      const channels = Math.max(1, data.numberOfChannels);
      const buffer = this.ctx.createBuffer(channels, data.numberOfFrames, data.sampleRate);
      for (let c = 0; c < channels; c++) {
        data.copyTo(buffer.getChannelData(c), { planeIndex: c, format: "f32-planar" });
      }
      const source = this.ctx.createBufferSource();
      source.buffer = buffer;
      source.connect(this.gain);
      const now = this.ctx.currentTime;
      let startAt = this.playHead;
      // First packet, or the queue fell behind real time (a stall, a tab in the background): resync
      // to just ahead of now instead of trying to catch up by playing faster.
      if (startAt < now + 0.02 || startAt > now + 0.5) {
        if (this.scheduled) this.resyncs++;
        startAt = now + 0.06;
      }
      source.start(startAt);
      this.playHead = startAt + buffer.duration;
      this.scheduled++;
    } catch (err) {
      this.decodeErrors++;
    } finally {
      data.close();
    }
  }

  stop() {
    if (this.decoder && this.decoder.state !== "closed") {
      try { this.decoder.close(); } catch (err) { /* already gone */ }
    }
    this.decoder = null;
    if (this.ctx) {
      try { this.ctx.close(); } catch (err) { /* already gone */ }
    }
    this.ctx = null;
    this.gain = null;
  }
}

// ---------------------------------------------------------------------------
// Session
// ---------------------------------------------------------------------------

class Session {
  constructor(device, onExit, direct = false) {
    this.device = device;
    this.onExit = onExit;
    this.direct = direct;
    this.ws = null;
    this.paired = false;
    this.lastPingAt = 0;
    this.latencyMs = null;
    this.agentQueued = 0;
    this.running = true;
    this.decoder = null;
    this.videoSize = [0, 0];
    this.screenInfo = null;
    this.quality = null;
    // After a new decoder is configured, deltas before the next IDR have no reference frame.
    this.needKeyframe = true;
    this.audio = new AudioSink();
    this.hasAudio = false;
    this.password = loadSavedPassword(device);
    this.forcePrompt = false;
    this.authAnswered = false;
    this.decoded = 0;
    this.lastStats = performance.now();
    this.lastCount = 0;
    this.canvas = $("screen-canvas");
    this.ctx = this.canvas.getContext("2d", { alpha: false, desynchronized: true });
    // Off until this session has decoded a frame: until then the canvas still holds the previous
    // session's picture (or the black clear), and a png of that is not what the user asked for.
    this.shotButton = $("btn-shot");
    if (this.shotButton) this.shotButton.disabled = true;
    this.pendingFrames = 0;
    this.packets = 0;
    this.sent = 0;
    this.recvBuffer = new Uint8Array(0);
    this.savePromptOpen = false;
    // Keyframe nudges sent while the recorder is waiting (see pumpRecording).
    this.lastKeyNudge = 0;
    this.keyNudges = 0;
    this.h264Config = null;
    // Recordings are made from the wire stream (see web/recorder.js): the page already receives
    // encoded H.264 + AAC, so nothing has to be re-encoded and the file is what the viewer saw.
    this.recorder = new LrdRecorder.ScreenRecorder({
      parseAdts,
      onChange: () => syncRecordLabel(),
      // Only fires when the recorder stops itself (the in-memory size cap); a click goes through
      // toggleRecording() instead. Either way the file is handed to the user.
      onComplete: (result) => this.saveRecording(result, true),
    });
  }

  clearScreen() {
    // The canvas is one element for the whole page and is only resized when a frame's own size
    // differs, so after going back to the list it still holds the last frame of the session (or of
    // the *previous device*). Without this it is visible again the moment the picker hides -- a
    // stale picture for as long as the new session takes to decode its first frame, which is a
    // whole round trip plus a forced keyframe. Paint it black instead: the "waiting" label is the
    // only thing that should be on screen until real pixels arrive.
    this.ctx.fillStyle = "#000";
    this.ctx.fillRect(0, 0, this.canvas.width, this.canvas.height);
  }

  start() {
    this.clearScreen();
    this.bindInput();
    this.connect();
    window.addEventListener("resize", () => this.layout());
  }

  connect() {
    this.ws = new WebSocket(webSocketUrl());
    this.ws.binaryType = "arraybuffer";
    this.ws.onopen = () => {
      if (this.direct) {
        // The session relay already paired this socket with the target before sending P_PAIRED;
        // there is no device list to select from.
        return;
      }
      // A fresh socket per session, exactly like the native client: the picker's own socket (if it
      // were reused) already served the list protocol, and the proxy turns whichever socket it
      // pairs into the raw LRDP stream. Without this select the proxy keeps waiting for a choice
      // and the viewer sits at "画面=0x0" forever.
      this.ws.send(JSON.stringify({ type: "select", id: this.device.id }));
    };
    this.ws.onmessage = (event) => this.onMessage(event);
    this.ws.onclose = (event) => {
      if (this.running) {
        // The proxy or the device went away; fall back to the list rather than showing a frozen
        // picture that looks connected. The code is shown because it is the one fact that says who
        // ended it: 1006 means the TCP connection died with no close frame (proxy restart, network
        // drop, killed device), while 1000/1001 means someone closed it politely.
        this.running = false;
        const detail = event && event.code ? `（code ${event.code}${event.reason ? " " + event.reason : ""}）` : "";
        toast(`连接已断开${detail}`);
        this.onExit();
      }
    };
    this.ws.onerror = () => { /* onclose always follows and handles it */ };
  }

  stop() {
    this.running = false;
    // The session being torn down must not leave its last frame on the canvas for whoever comes
    // next (see clearScreen); an empty black rectangle says "nothing here yet" honestly.
    this.clearScreen();
    // A recording in progress is finished and saved rather than thrown away: the user asked for it,
    // and whatever the connection did, the part that was captured is still worth keeping.
    if (this.recorder.active) this.finishRecording(this.recorder.stop(), false);
    this.recorder.abort();
    if (this.decoder && this.decoder.state !== "closed") {
      try { this.decoder.close(); } catch (err) { /* already gone */ }
    }
    this.decoder = null;
    this.audio.stop();
    // Always close with a code. A bare close() makes Chrome report 1005, which is the same thing it
    // reports for a peer that sent a bare frame -- so a deliberate exit here was indistinguishable
    // from the proxy dropping us, and that ambiguity cost real debugging time.
    if (this.ws && this.ws.readyState <= 1) this.ws.close(1000, "page closed");
  }

  goBack() {
    this.stop();
    this.onExit();
  }

  send(bytes) {
    if (this.ws && this.ws.readyState === WebSocket.OPEN && this.paired) {
      this.ws.send(bytes);
      // Counted, not just dropped: it is the only way to tell "the page swallowed this key" from
      // "the page forwarded it", which is exactly what F11 vs. every other key now hinges on.
      this.sent++;
      return true;
    }
    // A caller that tells the user "sent" has to be able to tell that apart from "quietly dropped
    // because the socket is not paired (yet)".
    return false;
  }

  // ------------------------------------------------------------------ inbound

  onMessage(event) {
    if (typeof event.data === "string") {
      this.onControl(JSON.parse(event.data));
      return;
    }
    this.onBinary(new Uint8Array(event.data));
  }

  // The proxy relays raw TCP, so a WebSocket frame is an arbitrary slice of the byte stream: one
  // LRDP message can span several frames and one frame can carry several messages (it does on the
  // very first packets, where PAIRED and HELLO share a frame). Parsing per frame produces garbage
  // after the first large video packet, so everything goes through a rolling buffer.
  onBinary(chunk) {
    if (this.recvBuffer.length) {
      const merged = new Uint8Array(this.recvBuffer.length + chunk.length);
      merged.set(this.recvBuffer);
      merged.set(chunk, this.recvBuffer.length);
      this.recvBuffer = merged;
    } else {
      this.recvBuffer = chunk;
    }

    this.recvBuffer = drainMessages(this.recvBuffer, (message) => {
      const view = new DataView(message.buffer, message.byteOffset, message.byteLength);
      if (view.getUint32(0, true) === LRPX_MAGIC) this.onProxyFrame(message);
      else this.onLrdMessage(message);
    });
  }

  onControl(message) {
    if (message.type === "servers") {
      // The proxy re-sends the list whenever a pairing attempt failed; nothing to do here beyond
      // staying on the socket.
      return;
    }
    if (message.type === "error") {
      toast(message.message);
      this.running = false;
      this.onExit();
    }
  }

  onProxyFrame(buffer) {
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const type = view.getUint16(4, true);
    if (type === P_PAIRED) {
      this.paired = true;
      this.needKeyframe = true;
      // The session is up: identify ourselves exactly as the native client does.
      this.send(lrdMessage(MSG_HELLO));
      if (initialQuality && !this.initialQualitySent) {
        this.initialQualitySent = true;
        // The initial profile is applied through the same device-global VIDEO_CONTROL path as
        // later changes, so all viewers and the first encoded frame agree.
        setTimeout(() => this.applyQuality(initialQuality), 60);
      }
      $("waiting").textContent = "等待画面…";
      return;
    }
    if (type === P_ERROR) {
      toast("proxy: " + new TextDecoder().decode(buffer.subarray(LRD_HEADER)));
    }
  }

  onLrdMessage(buffer) {
    const view = new DataView(buffer.buffer, buffer.byteOffset, buffer.byteLength);
    const type = view.getUint16(4, true);
    const length = view.getUint32(8, true);
    const payload = buffer.subarray(LRD_HEADER, LRD_HEADER + length);

    switch (type) {
      case MSG_SCREEN_INFO: {
        const info = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
        this.videoSize = [info.getUint32(0, true), info.getUint32(4, true)];
        this.screenInfo = {
          width: this.videoSize[0],
          height: this.videoSize[1],
          fps: info.getUint32(8, true),
          bitrateKbps: info.getUint32(12, true),
        };
        // [w:4][h:4][fps:4][bitrate:4][port:2][flags:2]
        if (info.byteLength >= 20) this.setHasAudio((info.getUint16(18, true) & SCREEN_INFO_HAS_AUDIO) !== 0);
        this.recorder.configure({
          width: this.videoSize[0], height: this.videoSize[1], fps: info.getUint32(8, true),
        });
        this.layout();
        break;
      }
      case MSG_H264_CONFIG:
        this.recorder.configure({ avcC: payload.slice() });
        this.configureDecoder(payload);
        break;
      case MSG_VIDEO_DATA:
        this.onVideo(payload);
        break;
      case MSG_AUDIO_DATA:
        // The flag in SCREEN_INFO is only a hint: a server that streams audio without setting it
        // still gets heard, and the button appears the moment the first packet does.
        if (!this.hasAudio) this.setHasAudio(true);
        this.recorder.onAudio(payload);
        this.audio.feed(payload);
        break;
      case MSG_AUTH_REQUIRED:
        this.onAuthRequired(payload);
        break;
      case MSG_AUTH_RESULT:
        this.onAuthResult(payload);
        break;
      case MSG_PONG:
        this.onPong(payload);
        break;
      case MSG_CLIPBOARD_DATA:
        this.onClipboard(new TextDecoder().decode(payload));
        break;
      default:
        break;
    }
  }

  // ------------------------------------------------------------------ video

  configureDecoder(extradata) {
    if (extradata.length < 7) return;
    // avcC: [0]=version [1]=profile [2]=compat [3]=level [4]=lengthSize-1 [5]=numSPS ...
    const codec = "avc1." + [extradata[1], extradata[2], extradata[3]]
      .map((b) => b.toString(16).padStart(2, "0")).join("");
    const lengthSize = (extradata[4] & 0x03) + 1;
    this.lengthSize = lengthSize;

    // The device re-sends H264_CONFIG with every HELLO and whenever the encoder's parameter sets
    // change. When the description is byte-identical there is nothing to reconfigure, and rebuilding
    // the decoder would throw away the reference frames it holds -- the picture would freeze until
    // the next IDR. That matters because the recorder nudges a keyframe with a HELLO (see
    // pumpRecording), and that must not disturb what the viewer is looking at.
    if (this.decoder && this.decoder.state === "configured" && this.h264Config &&
        this.h264Config.length === extradata.length &&
        this.h264Config.every((byte, index) => byte === extradata[index])) {
      return;
    }
    this.h264Config = extradata.slice();
    // A fresh decoder starts without reference frames; the next IDR is the only safe place to
    // start displaying again.
    this.needKeyframe = true;

    if (this.decoder && this.decoder.state !== "closed") {
      try { this.decoder.close(); } catch (err) { /* replacing it anyway */ }
    }
    this.decoder = new VideoDecoder({
      output: (frame) => this.render(frame),
      error: (err) => {
        toast("解码失败：" + err.message);
        // A decoder error closes it for good. Keep the config and rebuild on the next IDR instead
        // of freezing the page until the device happens to send a new H264_CONFIG.
        this.needKeyframe = true;
      },
    });
    try {
      this.decoder.configure({
        codec,
        // A copy, because WebCodecs keeps the description alive past this call and `extradata` is a
        // view onto the receive buffer that the next packet will reuse.
        description: extradata.slice(),
        optimizeForLatency: true,
        hardwareAcceleration: "no-preference",
      });
    } catch (err) {
      toast("无法初始化解码器：" + err.message);
    }
  }

  onVideo(payload) {
    // Counted before the duplicate check: a static screen legitimately produces zero decoded
    // frames per second, so the decoded rate alone cannot tell "nothing is moving" apart from
    // "the stream died". The packet count keeps climbing either way.
    this.packets++;
    const isKey = payload[0] !== 0;
    const flags = payload[1];
    // The recorder sees every packet, including the duplicates and the ones that arrive before the
    // user clicks: it keeps the last GOP as a pre-roll so recording can start at a keyframe without
    // waiting for the next one, and a duplicate is what tells it the stream is alive while the
    // screen is not changing. It is fed before the decoder check below, because recording does not
    // depend on the page being able to decode.
    const recordView = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    this.recorder.onVideo(payload, isKey, flags, recordView.getUint32(4, true));
    const annexb = payload.subarray(VIDEO_HDR_SIZE);
    // Parameter sets/SEI alone are not video frames. The recorder wants them; VideoDecoder does
    // not (its description already holds SPS/PPS) and treats them as a delta decode error.
    if (!annexBHasVcl(annexb)) return;
    if (isKey && this.h264Config &&
        (!this.decoder || this.decoder.state === "closed")) {
      this.configureDecoder(this.h264Config);
    }
    if (!this.decoder || this.decoder.state !== "configured") return;
    if (flags & VIDEO_FLAG_DUP) return;   // unchanged picture: re-decoding yields the same image
    if (this.needKeyframe) {
      if (!isKey) return;
      this.needKeyframe = false;
    }
    const data = annexBToAvcc(annexb, this.lengthSize || 4);
    try {
      this.decoder.decode(new EncodedVideoChunk({
        // The timestamp only has to be monotonic for WebCodecs; captureMs is a uint32 that wraps.
        type: isKey ? "key" : "delta",
        timestamp: Math.round(performance.now() * 1000),
        data,
      }));
    } catch (err) {
      // A delta frame whose reference was dropped by the proxy is expected occasionally; the next
      // keyframe repairs the picture.
    }
  }

  render(frame) {
    if (this.videoSize[0] !== frame.displayWidth || this.videoSize[1] !== frame.displayHeight) {
      // Keep the input coordinate space in sync with what the decoder actually produced, even
      // if an intermediate SCREEN_INFO was missed; otherwise clicks land at the wrong position
      // after a runtime resolution change.
      this.videoSize = [frame.displayWidth, frame.displayHeight];
      if (this.screenInfo) {
        this.screenInfo.width = frame.displayWidth;
        this.screenInfo.height = frame.displayHeight;
      }
    }
    if (this.canvas.width !== frame.displayWidth || this.canvas.height !== frame.displayHeight) {
      this.canvas.width = frame.displayWidth;
      this.canvas.height = frame.displayHeight;
      this.layout();
    }
    try {
      this.ctx.drawImage(frame, 0, 0, this.canvas.width, this.canvas.height);
    } finally {
      frame.close();
    }
    this.decoded++;
    // The screenshot button waits for real pixels: the first decoded frame is the moment there is
    // something worth saving. Written only when it changes, since render() runs for every frame.
    if (this.shotButton && this.shotButton.disabled) this.shotButton.disabled = false;
    if (!$("waiting").classList.contains("hidden")) hide($("waiting"));
  }

  // The mute button only exists for a session that has sound, so a silent server keeps the toolbar
  // exactly as it was.
  setHasAudio(hasAudio) {
    this.hasAudio = hasAudio;
    const button = $("btn-audio");
    if (hasAudio) show(button); else hide(button);
    syncAudioLabel();
  }

  toggleAudio() {
    this.audio.setEnabled(!this.audio.enabled);
    syncAudioLabel();
    return this.audio.enabled;
  }

  // Device-level encoder settings. The relay is byte-transparent, so this LRDP message reaches the
  // agent exactly as the native client would send it. 24-byte payload:
  //   u32 width, height, fps, bitrateKbps; u8 colorMode, brightness, contrast, saturation;
  //   u8 reserved[4]. width/height 0 means native.
  applyQuality(settings) {
    if (!this.paired) return false;
    const payload = new Uint8Array(24);
    const view = new DataView(payload.buffer);
    view.setUint32(0, settings.width >>> 0, true);
    view.setUint32(4, settings.height >>> 0, true);
    view.setUint32(8, settings.fps >>> 0, true);
    view.setUint32(12, settings.bitrateKbps >>> 0, true);
    payload[16] = settings.colorMode & 0xff;
    payload[17] = settings.brightness & 0xff;
    payload[18] = settings.contrast & 0xff;
    payload[19] = settings.saturation & 0xff;
    if (!this.send(lrdMessage(MSG_VIDEO_CONTROL, payload))) return false;
    this.quality = { ...settings };
    // The agent responds with fresh SCREEN_INFO/H264_CONFIG; wait for that keyframe before
    // presenting deltas from the old resolution.
    this.needKeyframe = true;
    return true;
  }

  // Fit the canvas inside the stage while preserving the device aspect ratio; the canvas element
  // itself is exactly the video rect, so input mapping needs no letterbox arithmetic.
  layout() {
    const [fw, fh] = this.videoSize;
    if (!fw || !fh) return;
    const stage = $("stage");
    this.canvas.style.marginLeft = "0px";
    this.canvas.style.marginTop = "0px";
    if (displayMode === "fit") {
      // 1:1 CSS pixels: a 640x480 target occupies exactly 640x480 on the page.
      this.canvas.style.width = `${fw}px`;
      this.canvas.style.height = `${fh}px`;
      // Center only when it fits. A large target must start at the top-left so the top and
      // left edges remain visible instead of being clipped by flex centering.
      const left = Math.max(0, Math.floor((stage.clientWidth - fw) / 2));
      const top = Math.max(0, Math.floor((stage.clientHeight - fh) / 2));
      this.canvas.style.marginLeft = `${left}px`;
      this.canvas.style.marginTop = `${top}px`;
    } else if (displayMode === "cover") {
      // 等比平铺：保持宽高比，整幅画面完整落在舞台内，上下或左右留背景边。
      const scale = Math.min(stage.clientWidth / fw, stage.clientHeight / fh);
      this.canvas.style.width = `${Math.max(1, Math.round(fw * scale))}px`;
      this.canvas.style.height = `${Math.max(1, Math.round(fh * scale))}px`;
    } else {
      this.canvas.style.width = "100%";
      this.canvas.style.height = "100%";
    }
    for (const cls of ["display-fit", "display-fill", "display-cover"]) stage.classList.remove(cls);
    stage.classList.add(`display-${displayMode}`);
  }

  // ------------------------------------------------------------------ auth

  async onAuthRequired(payload) {
    const nonce = payload.subarray(0, 32);
    if (this.password && !this.forcePrompt) {
      this.answerAuth(nonce, this.password);
      return;
    }
    const answer = await askPassword(this.device);
    if (answer === null) {
      this.goBack();
      return;
    }
    if (answer.remember) savePasswordFor(this.device, answer.password);
    this.password = answer.password;
    this.forcePrompt = false;
    this.answerAuth(nonce, answer.password);
  }

  async answerAuth(nonce, password) {
    this.authAnswered = true;
    // Password bytes, not the JS string: a non-ASCII password must hash the same way the C++ server
    // hashes it, and that means UTF-8. Note the byte length is taken from the encoded form --
    // sizing the buffer with password.length (UTF-16 code units) is short by two bytes per CJK
    // character and throws RangeError on set().
    const passwordBytes = utf8Encode(password);
    const material = new Uint8Array(nonce.length + passwordBytes.length);
    material.set(nonce);
    material.set(passwordBytes, nonce.length);
    const digest = await sha256(material);
    this.send(lrdMessage(MSG_AUTH_RESPONSE, digest));
  }

  onAuthResult(payload) {
    const ok = payload.length >= 1 && payload[0] === 1;
    if (ok) {
      toast("密码验证通过");
      return;
    }
    // The server drops the connection on rejection. Reconnect with a prompt, after discarding the
    // stored password if that is what we tried.
    if (this.password && !this.forcePrompt) forgetPasswordFor(this.device);
    this.password = null;
    this.forcePrompt = true;
    this.authAnswered = false;
    toast("密码错误，请重新输入");
    this.running = false;
    if (this.decoder && this.decoder.state !== "closed") {
      try { this.decoder.close(); } catch (err) { /* ignore */ }
    }
    this.decoder = null;
    if (this.ws) this.ws.close(1000, "auth retry");
    // onclose fires with running=false, so it will not call onExit; reconnect here instead.
    setTimeout(() => { this.running = true; this.paired = false; this.connect(); }, 250);
  }

  // ------------------------------------------------------------------ clipboard

  onClipboard(text) {
    const buffer = $("clip-buffer");
    buffer.value = text;
    // The box is holding the device's clipboard now, not something the user put there.
    clipBufferEdited = false;
    if (navigator.clipboard && navigator.clipboard.writeText) {
      navigator.clipboard.writeText(text).then(
        () => toast("已从设备收到剪贴板内容"),
        () => toast("已收到剪贴板内容，请用「发送剪贴板」框手动复制"));
    } else {
      toast("已收到剪贴板内容，见下方文本框");
    }
  }

  // Sends *this* machine's clipboard, which is what the button name promises. It used to send the
  // textarea below instead -- but that box is where the device's clipboard lands, so clicking the
  // button pushed the device's own text straight back to it and still reported success: copy
  // something on the PC, click, see "sent", and nothing ever actually travels.
  async sendClipboard() {
    const manual = $("clip-buffer").value;
    if (clipBufferEdited && manual) {
      // Typed or pasted in here on purpose, so it wins over the system clipboard.
      this.afterClipboardSend(this.send(lrdMessage(MSG_CLIPBOARD_SET, utf8Encode(manual))), "文本框内容");
      return;
    }
    if (!navigator.clipboard || !navigator.clipboard.readText) {
      toast("此浏览器不支持读剪贴板：请在页面里按 Ctrl+V");
      return;
    }
    let text = "";
    try {
      text = await navigator.clipboard.readText();
    } catch (exc) {
      // Chrome refuses readText() when the permission is denied or the document is not focused.
      // Saying so beats the old unconditional "sent" that hid the failure.
      toast("读不到本机剪贴板（" + ((exc && exc.name) || "被拒绝") + "）：请在页面里按 Ctrl+V");
      return;
    }
    if (!text) { toast("本机剪贴板是空的"); return; }
    this.afterClipboardSend(this.send(lrdMessage(MSG_CLIPBOARD_SET, utf8Encode(text))), "本机剪贴板");
  }

  // `send` drops the message when the socket is not paired, so the result has to come from it
  // rather than from the mere fact that we called it.
  afterClipboardSend(ok, what) {
    toast(ok ? ("已发送" + what + "到设备") : ("没有连上设备，" + what + "未发送"));
  }

  // ------------------------------------------------------------------ input

  remoteCoords(event) {
    const rect = this.canvas.getBoundingClientRect();
    const [fw, fh] = this.videoSize;
    if (!fw || !fh || !rect.width || !rect.height) return null;
    const x = Math.floor((event.clientX - rect.left) * fw / rect.width);
    const y = Math.floor((event.clientY - rect.top) * fh / rect.height);
    if (x < 0 || y < 0 || x >= fw || y >= fh) return null;
    return [Math.max(0, Math.min(fw - 1, x)), Math.max(0, Math.min(fh - 1, y))];
  }

  sendMouse(x, y, button, action) {
    const payload = new Uint8Array(10);
    const view = new DataView(payload.buffer);
    view.setInt32(0, x, true);
    view.setInt32(4, y, true);
    view.setUint8(8, button);
    view.setUint8(9, action);
    this.send(lrdMessage(MSG_MOUSE, payload));
  }

  bindInput() {
    this.buttons = 0;
    this.lastCoords = null;
    this.pendingMove = null;
    this.moveTimer = null;
    const canvas = this.canvas;

    canvas.addEventListener("mousemove", (event) => {
      const coords = this.remoteCoords(event);
      if (!coords) return;
      // Motion is ALWAYS action 0. Coalesce pointer moves: a 60Hz flood of small input messages
      // queues on a slow tunnel (notably cloudflared) and makes clicks feel seconds late.
      this.lastCoords = coords;
      this.pendingMove = coords;
      if (!this.moveTimer) {
        this.moveTimer = setTimeout(() => {
          this.moveTimer = null;
          if (this.pendingMove) {
            const [x, y] = this.pendingMove;
            this.pendingMove = null;
            this.sendMouse(x, y, 0, 0);
          }
        }, 16);
      }
    });

    canvas.addEventListener("mousedown", (event) => {
      const coords = this.remoteCoords(event);
      if (!coords) return;
      event.preventDefault();
      this.buttons |= (1 << event.button);
      this.lastCoords = coords;
      this.pendingMove = null;
      if (this.moveTimer) { clearTimeout(this.moveTimer); this.moveTimer = null; }
      this.sendMouse(coords[0], coords[1], event.button, 1);
      canvas.focus();
    });

    window.addEventListener("mouseup", (event) => {
      const coords = this.remoteCoords(event);
      this.buttons &= ~(1 << event.button);
      this.pendingMove = null;
      if (this.moveTimer) { clearTimeout(this.moveTimer); this.moveTimer = null; }
      if (!coords) return;
      this.lastCoords = coords;
      this.sendMouse(coords[0], coords[1], event.button, 2);
    });

    // A release outside the window never reaches `window`, which would leave the device stuck
    // mid-drag with the button held -- and dragging to select text very often ends outside the
    // window or on the toolbar. Release whatever we still believe is held.
    const releaseHeld = () => {
      if (!this.buttons || !this.lastCoords) return;
      const held = this.buttons;
      this.buttons = 0;
      for (let button = 0; button < 3; button++) {
        if (held & (1 << button)) {
          this.sendMouse(this.lastCoords[0], this.lastCoords[1], button, 2);
        }
      }
    };
    window.addEventListener("blur", releaseHeld);
    window.addEventListener("pointercancel", releaseHeld);

    canvas.addEventListener("contextmenu", (event) => event.preventDefault());

    canvas.addEventListener("wheel", (event) => {
      const coords = this.remoteCoords(event);
      if (!coords) return;
      event.preventDefault();
      const action = event.deltaY < 0 ? 3 : 4;
      // A trackpad flick produces many small deltas; sending every one floods the device.
      const steps = Math.max(1, Math.min(5, Math.round(Math.abs(event.deltaY) / 100) || 1));
      for (let i = 0; i < steps; i++) this.sendMouse(coords[0], coords[1], 0, action);
    }, { passive: false });

    // Keyboard is bound on `window` but only acted on when the session is the active view, so the
    // password box and the clipboard textarea keep their own typing.
    window.addEventListener("keydown", (event) => this.onKey(event, 0));
    window.addEventListener("keyup", (event) => this.onKey(event, 1));
  }

  onKey(event, action) {
    if (!this.running || !this.paired) return;
    const focused = document.activeElement;
    const settingsOpen = !$("settings-overlay").classList.contains("hidden");
    // A closed settings panel may leave a hidden number input focused. Do not let that swallow
    // every key intended for the remote desktop.
    if (settingsOpen && focused && (focused.tagName === "INPUT" || focused.tagName === "TEXTAREA")) return;
    if ($("session").classList.contains("hidden")) return;
    // With a modal open the keys belong to the page: Escape/arrow keys must not reach the device.
    if (!$("settings-overlay").classList.contains("hidden") ||
        !$("password-modal").classList.contains("hidden") ||
        !$("save-modal").classList.contains("hidden")) return;

    // F11 is intentionally NOT handled here. It is a browser-level shortcut that a page cannot
    // cancel -- preventDefault() does not stop it -- so hijacking it made the page request the
    // Fullscreen API at the same moment the browser toggled its own fullscreen, and the two
    // cancelled out into a flicker. Chrome now owns F11 outright; the toolbar's 全屏 button is what
    // drives the Fullscreen API. Returning without preventDefault also keeps a stray F11 from being
    // forwarded to the device, where it could do something unexpected instead of what the user
    // pressed it for.
    if (event.key === "F11") return;

    const keysym = keysymFor(event);
    if (keysym === null) return;
    // Everything the device could interpret as a browser shortcut is swallowed, otherwise Ctrl+W
    // closes the tab instead of reaching the remote desktop.
    event.preventDefault();

    const payload = new Uint8Array(6);
    const view = new DataView(payload.buffer);
    view.setUint32(0, keysym, true);
    view.setUint8(4, action);
    view.setUint8(5, modifierBits(event));
    this.send(lrdMessage(MSG_KEY, payload));
  }

  // ------------------------------------------------------------------ recording

  // One button, two meanings: start a recording, or stop the one running and save it. The state
  // lives in the recorder, so a button click during the "waiting for a keyframe" phase cancels it
  // instead of starting a second recording.
  toggleRecording() {
    // The save prompt covers the toolbar, so a click here can only be a stray one; starting a new
    // recording behind the dialog would leave two takes competing for the same button.
    if (this.savePromptOpen) return;
    if (!this.recorder.active) {
      this.recorder.start();
      if (this.recorder.state === "recording") {
        toast("开始录屏，再次点击停止后可选择是否保存");
      } else {
        toast("画面静止，正在向设备请求关键帧…");
      }
      return;
    }
    this.finishRecording(this.recorder.stop(), false);
  }

  // A label for "the recording the user just stopped", used by the save prompt and the toasts.
  async finishRecording(result, automatic) {
    // Failures and the size-cap stop are handled by saveRecording() directly: there is nothing to
    // ask about when there is no file, and no time to ask when the recorder stopped itself.
    if (automatic || !result || !result.ok) {
      this.saveRecording(result, automatic);
      return;
    }
    this.savePromptOpen = true;
    const save = await askSaveRecording(this.device, result);
    this.savePromptOpen = false;
    // A cancelled take is dropped here and never becomes a Blob, so nothing is left behind: no
    // download, no object URL, no second copy of the samples.
    if (save) this.saveRecording(result, false);
    else toast("已取消，录像未保存");
  }

  saveRecording(result, automatic) {
    if (!result || !result.ok) {
      const why = !result ? "没有录制" :
        result.reason === "no-keyframe" ? "一直没等到关键帧，未生成文件" :
        result.reason === "no-video" ? "没有录到画面，未生成文件" :
        result.reason === "no-config" ? "缺少 H.264 参数集，无法生成文件" :
        result.reason === "too-large" ? "录制内容超过 mp4 的 4GB 上限" : "录制失败";
      toast(why);
      return null;
    }
    const name = recordingFileName(this.device.name, result.durationMs);
    const blob = new Blob(result.parts, { type: result.mimeType });
    const url = URL.createObjectURL(blob);
    // A real <a download> click: the only way to save a multi-hundred-MB file without holding a
    // second copy of it in a data: URL.
    const link = document.createElement("a");
    link.href = url;
    link.download = name;
    link.style.display = "none";
    document.body.appendChild(link);
    link.click();
    link.remove();
    // The object URL keeps the Blob alive; revoking it immediately can cancel a download that has
    // not started yet, and never revoking leaks the recording for the life of the tab.
    setTimeout(() => URL.revokeObjectURL(url), 120000);
    const size = (result.byteLength / (1024 * 1024)).toFixed(1);
    toast(`${automatic ? "已达大小上限，自动保存" : "已保存"} ${name}` +
      `（${formatDuration(result.durationMs)}，${size}MB，` +
      `${result.videoSamples} 帧${result.audioSamples ? " + " + result.audioSamples + " 音频包" : ""}）`, 5200);
    return name;
  }

  // ------------------------------------------------------------------ screenshot

  // Save the frame on screen as a png. The canvas backing store is the decoded frame's display size,
  // not its CSS size, so the file is the device's real resolution (3000x2000 on the 3K machines)
  // and needs no re-encode: it is exactly the pixels the viewer is looking at. toBlob() snapshots
  // the bitmap when it is called, so a frame arriving meanwhile cannot tear the file.
  captureScreenshot() {
    if (this.decoded === 0) {
      toast("还没有画面，等第一帧到了再截");
      return null;
    }
    const width = this.canvas.width;
    const height = this.canvas.height;
    const name = screenshotFileName(this.device && this.device.name, width, height);
    this.canvas.toBlob((blob) => {
      if (!blob) {
        toast("截图失败：画布无法导出");
        return;
      }
      const url = URL.createObjectURL(blob);
      // The same <a download> path the recording uses: a real click on a link is what every browser
      // saves without being asked about popups.
      const link = document.createElement("a");
      link.href = url;
      link.download = name;
      link.style.display = "none";
      document.body.appendChild(link);
      link.click();
      link.remove();
      // Revoking too early can cancel a download that has not started yet; never revoking leaks the
      // blob for the life of the tab.
      setTimeout(() => URL.revokeObjectURL(url), 60000);
      toast(`已保存 ${name}（${(blob.size / 1024 / 1024).toFixed(1)}MB）`, 3600);
    }, "image/png");
    return name;
  }

  // ------------------------------------------------------------------ stats

  // A still screen produces no encoded frames at all, so a recorder that is waiting for a keyframe
  // can wait forever -- the very first frame after a click is up to a GOP away, and the pre-roll may
  // have been discarded. A HELLO is the documented way to make the server force an IDR (that is what
  // a new client does), and repeating it is harmless: it only re-sends SCREEN_INFO and the same
  // H264_CONFIG. Measured on a still 1920x1080 device: the IDR arrives ~50ms after the nudge.
  pumpRecording(now) {
    if (this.recorder.state !== "armed") {
      this.keyNudges = 0;
      return;
    }
    if (now - this.lastKeyNudge < 2000 || this.keyNudges >= 5) return;
    this.lastKeyNudge = now;
    // Counting only a nudge that really went out: an unpaired socket would silently drop it and the
    // retry budget would be spent for nothing.
    if (this.send(lrdMessage(MSG_HELLO))) this.keyNudges++;
  }

  pumpLatency(now) {
    if (!this.running || !this.paired || !this.ws || this.ws.readyState !== WebSocket.OPEN) return;
    if (now - this.lastPingAt < 1000) return;
    this.lastPingAt = now;
    const payload = new Uint8Array(8);
    new DataView(payload.buffer).setUint32(0, Date.now() & 0xffffffff, true);
    this.send(lrdMessage(MSG_PING, payload));
  }

  onPong(payload) {
    if (payload.length < 16) return;
    const view = new DataView(payload.buffer, payload.byteOffset, payload.byteLength);
    const sent = view.getUint32(0, true);
    const now = Date.now() & 0xffffffff;
    let rtt = now - sent;
    if (rtt < 0) rtt += 0x100000000;
    this.latencyMs = rtt;
    this.agentQueued = view.getUint32(8, true);
    // Display only: quality is never changed automatically.
  }

  tickStats() {
    const now = performance.now();
    if (now - this.lastStats < 1000) return;
    const fps = Math.round((this.decoded - this.lastCount) * 1000 / (now - this.lastStats));
    this.lastCount = this.decoded;
    this.lastStats = now;
    const latency = this.latencyMs !== null ? `${this.latencyMs}ms` : "--";
    if ($("fab-fps")) $("fab-fps").textContent = `${fps}fps`;
    if ($("fab-latency")) $("fab-latency").textContent = latency;
    $("stats").textContent =
      `fps=${fps} 画面=${this.videoSize[0]}x${this.videoSize[1]} 收帧=${this.packets}` +
      (this.latencyMs !== null ? ` 延迟=${this.latencyMs}ms` : "") +
      (this.hasAudio ? ` 声音=${this.audio.summary()}` : "") +
      (this.recorder.state === "recording" ? ` 录制=${formatDuration(this.recorder.elapsedMs)}` :
       this.recorder.state === "armed" ? " 录制=等待关键帧" : "");
  }
}

// ---------------------------------------------------------------------------
// Toolbar and fullscreen
// ---------------------------------------------------------------------------

let toolbarTimer = null;
let pointerOnToolbar = false;
// The clipboard box is two things at once: where the device's clipboard is shown, and a place to
// type text by hand. This records which of the two it currently holds, so "send clipboard" can
// prefer an explicit edit without ever mistaking the device's own text for the user's.
let clipBufferEdited = false;

function hideToolbar() { /* floating button replaces the top toolbar */ }

// The mute button doubles as its own state display: there is no separate indicator in the toolbar.
function syncAudioLabel() {
  const button = $("btn-audio");
  if (!button || !session) return;
  button.textContent = session.audio.enabled ? "静音" : "取消静音";
}

function formatDuration(ms) {
  const total = Math.max(0, Math.round(ms / 1000));
  const minutes = Math.floor(total / 60);
  const seconds = total % 60;
  return `${String(minutes).padStart(2, "0")}:${String(seconds).padStart(2, "0")}`;
}

// Shared by the recording and the screenshot: "remote-<device>-20261013-175800" -- when and where it
// came from. Everything that is not safe in a file name is replaced rather than stripped, so two
// devices whose names differ only in punctuation still get different files.
function deviceFileStem(deviceName) {
  const now = new Date();
  const stamp = [now.getFullYear(), now.getMonth() + 1, now.getDate(),
                 now.getHours(), now.getMinutes(), now.getSeconds()]
    .map((value, index) => (index === 0 ? String(value) : String(value).padStart(2, "0"))).join("");
  const safe = (deviceName || "device").replace(/[^\w.\-\u4e00-\u9fa5]+/g, "_").slice(0, 40);
  return `remote-${safe}-${stamp.slice(0, 8)}-${stamp.slice(8)}`;
}

// "remote-<device>-20261013-175800-42s.mp4": the duration tells two takes apart at a glance.
function recordingFileName(deviceName, durationMs) {
  const secs = Math.max(0, Math.round(durationMs / 1000));
  return `${deviceFileStem(deviceName)}-${secs}s.mp4`;
}

// "remote-<device>-20261013-175800-3000x2000.png": a screenshot has no duration, and on a mix of 3K and
// 1080p machines its pixel size is the first thing worth knowing about the file.
function screenshotFileName(deviceName, width, height) {
  return `${deviceFileStem(deviceName)}-${width}x${height}.png`;
}

// The record button is its own state display, like the mute button: 录屏 -> (等待关键帧) ->
// 停止录屏 00:12 with the elapsed time ticking in the toolbar and in the stats line.
function syncRecordLabel() {
  const button = $("btn-record");
  if (!button) return;
  // With no session (the picker) the button has to fall back to its idle label: it is repainted
  // when a session ends, and the recorder it described is already gone by then.
  const state = session ? session.recorder.state : "idle";
  button.classList.toggle("recording", state === "recording");
  button.classList.toggle("arming", state === "armed");
  if (state === "recording") {
    button.textContent = `停止录屏 ${formatDuration(session ? session.recorder.elapsedMs : 0)}`;
    button.title = "再次点击停止，然后选择是否保存成 mp4";
  } else if (state === "armed") {
    button.textContent = "取消录屏（等关键帧）";
    button.title = "设备当前画面静止，还没有可用的关键帧；画面一动就开始录制";
  } else {
    button.textContent = "录屏";
    button.title = "把远程画面和声音录成 mp4";
  }
}

function showToolbar() { /* no auto-hiding toolbar */ }

function setupRemoteFab() {
  const fab = $("remote-fab");
  if (!fab) return;
  let drag = null;
  let moved = false;
  try {
    const saved = JSON.parse(localStorage.getItem("remote-fab-position") || "null");
    if (saved && Number.isFinite(saved.left) && Number.isFinite(saved.top)) {
      fab.style.left = `${Math.max(0, saved.left)}px`;
      fab.style.top = `${Math.max(0, saved.top)}px`;
      fab.style.right = "auto";
      fab.style.bottom = "auto";
    }
  } catch (err) { /* ignore */ }
  const clampPosition = () => {
    const rect = fab.getBoundingClientRect();
    const left = Math.max(0, Math.min(rect.left, window.innerWidth - fab.offsetWidth));
    const top = Math.max(0, Math.min(rect.top, window.innerHeight - fab.offsetHeight));
    fab.style.left = `${left}px`;
    fab.style.top = `${top}px`;
    fab.style.right = "auto";
    fab.style.bottom = "auto";
  };
  fab.addEventListener("pointerdown", (event) => {
    if (event.button !== 0) return;
    const rect = fab.getBoundingClientRect();
    drag = { id: event.pointerId, x: event.clientX, y: event.clientY, left: rect.left, top: rect.top };
    moved = false;
    fab.setPointerCapture(event.pointerId);
    event.preventDefault();
  });
  fab.addEventListener("pointermove", (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    const dx = event.clientX - drag.x;
    const dy = event.clientY - drag.y;
    if (!moved && Math.hypot(dx, dy) < 4) return;
    moved = true;
    const left = Math.max(0, Math.min(drag.left + dx, window.innerWidth - fab.offsetWidth));
    const top = Math.max(0, Math.min(drag.top + dy, window.innerHeight - fab.offsetHeight));
    fab.style.left = `${left}px`;
    fab.style.top = `${top}px`;
    fab.style.right = "auto";
    fab.style.bottom = "auto";
  });
  const finish = (event) => {
    if (!drag || event.pointerId !== drag.id) return;
    try { fab.releasePointerCapture(drag.id); } catch (err) { /* ignore */ }
    drag = null;
    if (moved) {
      try {
        const rect = fab.getBoundingClientRect();
        localStorage.setItem("remote-fab-position", JSON.stringify({ left: rect.left, top: rect.top }));
      } catch (err) { /* ignore */ }
    } else if (event.type === "pointerup") {
      toggleSettings();
    }
  };
  fab.addEventListener("pointerup", finish);
  fab.addEventListener("pointercancel", finish);
  window.addEventListener("resize", clampPosition);
}

function toggleFullscreen() {
  if (!document.fullscreenElement && !document.webkitFullscreenElement) {
    // Fullscreen the whole document, not just #session. The device picker is a *sibling* of
    // #session, and while an element is fullscreen the browser renders it in the top layer with
    // everything else behind the fullscreen backdrop -- so backing out of a session left the picker
    // visible but unclickable, and the only way to pick another device was to press Esc first
    // (reported as: "after going fullscreen I cannot click a device until I leave fullscreen").
    // Covering the page keeps the immersive view and makes the picker part of it.
    const target = document.documentElement || document.body;
    (target.requestFullscreen || target.webkitRequestFullscreen || (() => {})).call(target);
  } else {
    (document.exitFullscreen || document.webkitExitFullscreen || (() => {})).call(document);
  }
}

function syncFullscreenLabel() {
  const on = !!(document.fullscreenElement || document.webkitFullscreenElement);
  $("btn-fullscreen").textContent = on ? "退出全屏" : "全屏";
  $("btn-fullscreen").classList.toggle("active", on);
}

// ---------------------------------------------------------------------------
// Device picker
// ---------------------------------------------------------------------------

let pickerWs = null;
let currentDevices = [];
// Only one reconnect may ever be pending. Without this, re-entering the picker -- which happens every
// time a session ends -- left the previous socket, its timer and its keydown handler alive, and each
// survivor scheduled a reconnect of its own, so the sockets multiplied on every trip through the
// picker. On the wire that looked like the proxy repeatedly dropping the browser.
let pickerReconnectTimer = null;
// Set by openPicker. It has to live at module scope: renderDevices() builds the click handlers and
// is itself a module-level function, so a local `const pick` inside openPicker was simply not in
// its scope -- clicking a device threw ReferenceError and did nothing.
let pickDevice = null;

function renderDevices(devices) {
  currentDevices = devices;
  const list = $("device-list");
  list.textContent = "";
  if (!devices.length) {
    const empty = document.createElement("div");
    empty.className = "empty";
    empty.textContent = "暂无可用设备 —— 等待 remote-agent 接入";
    list.appendChild(empty);
    return;
  }
  devices.forEach((device, index) => {
    const row = document.createElement("div");
    row.className = "device";

    const grow = document.createElement("div");
    grow.className = "grow";
    const name = document.createElement("div");
    name.className = "name";
    name.textContent = `${index + 1}. ${device.name}`;
    const meta = document.createElement("div");
    meta.className = "meta";
    meta.textContent = [device.desc, device.addr, device.needs_password ? "需要密码" : ""]
      .filter(Boolean).join(" · ");
    grow.append(name, meta);
    row.appendChild(grow);

    if (device.needs_password) {
      const lock = document.createElement("span");
      lock.className = "lock";
      lock.textContent = "🔒";   // padlock, matching the desktop client's icon
      lock.title = "需要密码";
      row.appendChild(lock);
    }
    if (device.clients) {
      const watching = document.createElement("span");
      watching.className = "watching";
      watching.textContent = `已有 ${device.clients} 人在看`;
      row.appendChild(watching);
    }

    // Mouse only: the picker is a list of big clickable rows, and a keyboard cursor on top of that
    // was one more state to keep in sync (and a highlighted row that meant "Enter would pick this").
    row.onclick = () => { if (pickDevice) pickDevice(device); };
    list.appendChild(row);
  });
}

function openPicker(onChosen) {
  show($("picker"));
  hide($("session"));

  // Entering the picker must first retire whatever the last trip left behind. Otherwise a pending
  // reconnect fires after we have already opened a new socket, and the old socket's handlers keep
  // running against the new DOM state.
  if (pickerReconnectTimer !== null) {
    clearTimeout(pickerReconnectTimer);
    pickerReconnectTimer = null;
  }
  if (pickerWs) {
    pickerWs.onclose = null;
    pickerWs.onmessage = null;
    try { pickerWs.close(); } catch (err) { /* already gone */ }
    pickerWs = null;
  }

  const connect = () => {
    const socket = new WebSocket(webSocketUrl());
    pickerWs = socket;
    socket.onmessage = (event) => {
      // A socket that was superseded must not paint over the current one's list.
      if (socket !== pickerWs) return;
      if (typeof event.data !== "string") return;
      const message = JSON.parse(event.data);
      if (message.type === "servers") {
        renderDevices(message.list);
        $("picker-hint").textContent = message.list.length
          ? `有 ${message.list.length} 台设备在线 —— 点击选择，或按数字键`
          : "等待远程设备接入…";
      }
    };
    socket.onclose = () => {
      // The picker socket also serves as the liveness check for the proxy itself.
      if (socket !== pickerWs) return;
      if (document.getElementById("picker").classList.contains("hidden")) return;
      $("picker-hint").textContent = "与设备服务的连接已断开，正在重试…";
      if (pickerReconnectTimer === null) {
        pickerReconnectTimer = setTimeout(() => {
          pickerReconnectTimer = null;
          if (!document.getElementById("picker").classList.contains("hidden")) connect();
        }, 1500);
      }
    };
  };
  connect();

  pickDevice = (device) => {
    // Detach onclose first: closing this socket on purpose must not be mistaken for the proxy
    // going away, which would otherwise trigger the reconnect timer.
    if (pickerReconnectTimer !== null) {
      clearTimeout(pickerReconnectTimer);
      pickerReconnectTimer = null;
    }
    if (pickerWs) { pickerWs.onclose = null; pickerWs.close(1000, "picked"); pickerWs = null; }
    pickDevice = null;
    hide($("picker"));
    show($("session"));
    $("stats").textContent = "";
    show($("waiting"));
    onChosen(device);
  };

  // The picker keeps only the number keys: no arrow-key cursor, no Enter, and therefore no
  // highlighted row (see renderDevices). Digits stay because they are a shortcut for a known list
  // ("the third one"), not a cursor the UI has to draw.
  window.onkeydown = (event) => {
    if ($("picker").classList.contains("hidden")) return;
    if (event.key >= "1" && event.key <= "9") {
      const index = parseInt(event.key, 10) - 1;
      if (index < currentDevices.length && pickDevice) {
        pickDevice(currentDevices[index]);
      }
    }
  };
}

// ---------------------------------------------------------------------------
// Quality / video control panel
// ---------------------------------------------------------------------------

const QUALITY_FPS = [5, 10, 15, 20, 30];

// The device is the source of truth for resolution/fps/bitrate because SCREEN_INFO reports what
// the encoder is actually doing. Color and the three sliders are not in SCREEN_INFO, so the last
// applied values are kept; they are display-only defaults, not a claim about the agent's state.
function qualityDefaults(s) {
  const info = s.screenInfo || {};
  const previous = s.quality || {};
  return {
    width: 0,
    height: 0,
    fps: QUALITY_FPS.includes(info.fps) ? info.fps : 5,
    bitrateKbps: info.bitrateKbps || 96,
    colorMode: previous.colorMode ?? 2,
    brightness: previous.brightness ?? 50,
    contrast: previous.contrast ?? 50,
    saturation: previous.saturation ?? 50,
  };
}

function fillQualityForm(settings) {
  $("quality-color").value = String(settings.colorMode);
  $("quality-fps").value = String(settings.fps);
  $("quality-bitrate").value = String(settings.bitrateKbps);
}

function openSettings() {
  if (!session) return;
  if (!session.paired) {
    toast("设备还没连上，暂时不能调整设置");
    return;
  }
  fillQualityForm(qualityDefaults(session));
  show($("settings-overlay"));
}

function closeSettings() {
  const active = document.activeElement;
  if (active instanceof HTMLElement && $("settings-overlay").contains(active)) active.blur();
  hide($("settings-overlay"));
}

function toggleSettings() {
  if ($("settings-overlay").classList.contains("hidden")) openSettings();
  else closeSettings();
}

function clampInteger(value, min, max, fallback) {
  const n = Number.parseInt(value, 10);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, n));
}

function readQualityForm() {
  const width = 0, height = 0;
  const fps = clampInteger($("quality-fps").value, 1, 60, 5);
  const bitrateKbps = clampInteger($("quality-bitrate").value, 96, 100000, 96);
  return {
    width,
    height,
    fps,
    bitrateKbps,
    colorMode: clampInteger($("quality-color").value, 0, 2, 2),
    brightness: 50,
    contrast: 50,
    saturation: 50,
  };
}

function applyQualityForm() {
  if (!session) return;
  const settings = readQualityForm();
  if (!settings) return;
  if (!session.applyQuality(settings)) {
    toast("没有连上设备，画质设置未发送");
    return;
  }
  hide($("settings-overlay"));
  toast("画质设置已发送", 3000);
}

// ---------------------------------------------------------------------------
// Boot
// ---------------------------------------------------------------------------

let session = null;
let directInfo = null;
const initialQuery = new URLSearchParams(location.search);
let displayMode = ["fit", "fill", "cover"].includes(localStorage.getItem("remote-display-mode")) ? localStorage.getItem("remote-display-mode") : "fill";
const bgParam = initialQuery.get("bg");
if (/^[0-9a-f]{6}$/i.test(bgParam || "")) document.documentElement.style.setProperty("--stage-bg", `#${bgParam}`);
const initialQuality = initialQuery.has("rc_fps") ? {
  width: 0,
  height: 0,
  fps: clampInteger(initialQuery.get("rc_fps"), 1, 60, 5),
  bitrateKbps: clampInteger(initialQuery.get("rc_bitrate"), 96, 100000, 96),
  colorMode: clampInteger(initialQuery.get("rc_color"), 0, 2, 2),
  brightness: 50,
  contrast: 50,
  saturation: 50,
} : null;

// The relay answers this under the same base path as the page, so /svc/remote/ works without any
// hard-coded absolute URL.
async function fetchSessionInfo() {
  try {
    const response = await fetch(new URL("session-info", location.href), { cache: "no-store" });
    if (!response.ok) return null;
    return await response.json();
  } catch (err) {
    return null;
  }
}

function startSession(device, direct) {
  if (session) { session.stop(); session = null; }
  hide($("connect-screen"));
  hide($("picker"));
  show($("session"));
  hideToolbar();
  hide($("settings-overlay"));
  show($("remote-fab"));
  // A fresh session may be a device without sound, so the mute button starts hidden again. The
  // record button stays: every device has a screen. Its label does have to go back to "录屏"
  // because the recorder it described is gone.
  hide($("btn-audio"));
  syncRecordLabel();
  $("stats").textContent = "";
  $("btn-back").textContent = direct ? "← 断开连接" : "← 返回列表";
  $("waiting").textContent = direct ? "正在连接设备…" : "等待画面…";
  show($("waiting"));
  session = new Session(device, () => sessionExited(direct), direct);
  session.start();
}

function startDirectSession() {
  if (!directInfo) return;
  hide($("btn-reconnect"));
  $("connect-hint").textContent = "正在连接设备…";
  $("connect-target").textContent = directInfo.target || "";
  startSession({
    id: 0,
    name: directInfo.name || "远程控制",
    desc: directInfo.target || "",
    addr: directInfo.target || "direct",
    needs_password: false,
    clients: 0,
  }, true);
}

function showConnectScreen(message, target) {
  $("connect-hint").textContent = message;
  $("connect-target").textContent = target || "";
  show($("btn-reconnect"));
  show($("connect-screen"));
  hide($("picker"));
  hide($("session"));
}

function sessionExited(direct) {
  if (session) { session.stop(); session = null; }
  hideToolbar();
  hide($("btn-audio"));
  hide($("remote-fab"));
  hide($("settings-overlay"));
  syncRecordLabel();
  if (direct) {
    showConnectScreen("连接已断开", directInfo ? directInfo.target : "");
  } else {
    openDevicePicker();
  }
}

function openDevicePicker() {
  hide($("connect-screen"));
  hide($("session"));
  openPicker((device) => startSession(device, false));
}

function checkSupport() {
  const missing = [];
  if (typeof WebSocket === "undefined") missing.push("WebSocket");
  if (typeof VideoDecoder === "undefined") missing.push("WebCodecs (VideoDecoder)");
  if (!missing.length) {
    return true;
  }

  // Chrome exposes WebCodecs only in a secure context, and it does so silently: over plain http://
  // to a LAN address `VideoDecoder` is simply undefined, which looks exactly like a browser that is
  // too old. That misdiagnosis sends people off to update a browser that was never the problem, so
  // the insecure-origin case is called out specifically -- it is by far the common one, because
  // 127.0.0.1 counts as trustworthy and hides the whole issue during local testing.
  if (!window.isSecureContext && typeof VideoDecoder === "undefined") {
    $("unsupported-title").textContent = "这个地址需要改用 https";
    $("unsupported-why").textContent =
      `当前地址 ${location.origin} 不是安全上下文，浏览器因此没有提供 WebCodecs` +
      `（VideoDecoder 是 undefined）。这是 http 访问局域网 IP 的必然结果，与浏览器版本无关。` +
      `代理同时也开着 https 端口，换过去即可；证书是自签的，浏览器首次会提示"不安全"，` +
      `选择"高级 → 继续前往"就行。`;
    const target = location.href.replace(/^http:/, "https:");
    $("unsupported-https").href = target;
    $("unsupported-https").textContent = "前往 " + target.replace(/\/$/, "");
    show($("unsupported-action"));
  } else {
    $("unsupported-why").textContent =
      `此浏览器缺少：${missing.join("、")}。请使用较新的 Chrome / Edge（WebCodecs 用于解码 H.264）。`;
  }
  show($("unsupported"));
  return false;
}

function main() {
  if (!checkSupport()) return;

  $("btn-back").onclick = () => { if (session) session.goBack(); };
  $("btn-fullscreen").onclick = toggleFullscreen;
  $("btn-clip-send").onclick = () => { if (session) session.sendClipboard(); };
  $("btn-audio").onclick = () => { if (session) session.toggleAudio(); };
  $("btn-record").onclick = () => { if (session) session.toggleRecording(); };
  $("btn-shot").onclick = () => { if (session) session.captureScreenshot(); };
  $("btn-reconnect").onclick = startDirectSession;
  $("quality-apply").onclick = applyQualityForm;
  $("settings-close").onclick = closeSettings;
  $("settings-overlay").addEventListener("click", (ev) => {
    if (ev.target === $("settings-overlay")) closeSettings();
  });
  // Mark the box as the user's own text the moment they type in it.
  $("clip-buffer").addEventListener("input", () => { clipBufferEdited = true; });

  const displaySelect = $("display-mode");
  if (displaySelect) {
    displaySelect.value = displayMode;
    displaySelect.onchange = () => {
      displayMode = ["fit", "fill", "cover"].includes(displaySelect.value) ? displaySelect.value : "fill";
      localStorage.setItem("remote-display-mode", displayMode);
      if (session) session.layout();
    };
  }
  setupRemoteFab();
  document.addEventListener("fullscreenchange", syncFullscreenLabel);
  document.addEventListener("webkitfullscreenchange", syncFullscreenLabel);
  syncFullscreenLabel();
  window.addEventListener("keydown", (event) => {
    if (event.key === "Escape" && !$("settings-overlay").classList.contains("hidden")) {
      closeSettings();
      event.preventDefault();
    }
  });

  // Capture a local copy the user pastes into the page so it can be forwarded to the device.
  document.addEventListener("paste", (event) => {
    if (!session || $("session").classList.contains("hidden")) return;
    const focused = document.activeElement;
    if (focused && focused.tagName === "TEXTAREA") return;
    const text = (event.clipboardData || window.clipboardData).getData("text");
    if (!text) return;
    $("clip-buffer").value = text;
    // The box now holds something the user put there.
    clipBufferEdited = true;
    // Same honesty rule as the button: only claim it was sent if it really went out.
    const sent = session.send(lrdMessage(MSG_CLIPBOARD_SET, utf8Encode(text)));
    toast(sent ? "已发送本地剪贴板内容到设备" : "没有连上设备，剪贴板未发送");
  });

  setInterval(() => {
    if (!session) return;
    session.tickStats();
    session.pumpLatency(performance.now());
    session.pumpRecording(performance.now());
    // The elapsed time is part of the button label, so it has to be repainted more often than the
    // once-a-second stats line.
    if (session.recorder.active) syncRecordLabel();
  }, 250);

  // Direct session relay: there is exactly one target, so skip the picker entirely. The endpoint
  // is still consulted for legacy registration relays, which answer mode="list".
  fetchSessionInfo().then((info) => {
    if (info && info.mode === "list") {
      openDevicePicker();
      return;
    }
    directInfo = info && info.mode === "direct"
      ? info
      : { mode: "direct", name: "远程控制", target: "" };
    startDirectSession();
  });
}

// Debug hook: lets a browser console (or the CDP test harness) inspect the live session.
if (typeof window !== "undefined") {
  window.lrd = { session: () => session, recorder: () => (session ? session.recorder : null) };
}

// Guarded so the pure helpers can be unit-tested under Node, where there is no DOM.
if (typeof document !== "undefined") main();

if (typeof module !== "undefined" && module.exports) {
  module.exports = { annexBToAvcc, annexBHasVcl, keysymFor, lrdMessage, modifierBits, drainMessages, parseAdts,
                     webSocketUrl, MSG_HELLO, MSG_AUDIO_DATA, MSG_VIDEO_CONTROL, LRD_MAGIC, LRPX_MAGIC, LRD_HEADER };
}
