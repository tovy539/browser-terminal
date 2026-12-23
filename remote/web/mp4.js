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
// Minimal progressive MP4 muxer for the two elementary streams the device already sends
// ---------------------------------------------------------------------------
//
// The page receives H.264 in Annex-B with an avcC description (H264_CONFIG) and AAC in ADTS with a
// capture time on every packet, which is exactly what an MP4 needs once the byte formats are
// converted -- so recording the *bitstream* produces a lossless file whose timing is the device's
// own capture clock, and it does not depend on the browser shipping an MP4 profile for
// MediaRecorder (Chrome's is `webm` on most platforms, and a canvas capture would re-encode what is
// already encoded). Everything here is deliberately free of DOM/browser APIs so the muxer can be
// exercised from Node against a captured stream.
//
// Layout of the produced file: `ftyp`, `mdat` (all video samples, then all audio samples), `moov`.
// `moov` last means chunk offsets are known before it is built, and it lets the caller assemble the
// file as a list of Blob parts without ever concatenating the sample data in JS memory.

(function (root, factory) {
  const api = factory();
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  if (typeof window !== "undefined") window.LrdMp4 = api;
})(typeof self !== "undefined" ? self : this, function () {

  // ---------------------------------------------------------------- byte helpers

  function u8(...values) {
    return new Uint8Array(values);
  }

  function u16(value) {
    return new Uint8Array([(value >> 8) & 0xff, value & 0xff]);
  }

  function u32(value) {
    return new Uint8Array([(value >>> 24) & 0xff, (value >>> 16) & 0xff,
                           (value >>> 8) & 0xff, value & 0xff]);
  }

  // 64-bit fields (creation times, sizes) are written from a JS number; every value this muxer
  // produces is far below 2^53, so splitting it into two 32-bit halves is exact.
  function u64(value) {
    return concat(u32(Math.floor(value / 0x100000000)), u32(value >>> 0));
  }

  function fourcc(text) {
    const out = new Uint8Array(4);
    for (let i = 0; i < 4; i++) out[i] = text.charCodeAt(i) & 0xff;
    return out;
  }

  function concat(parts) {
    let size = 0;
    for (const part of parts) size += part.length;
    const out = new Uint8Array(size);
    let offset = 0;
    for (const part of parts) {
      out.set(part, offset);
      offset += part.length;
    }
    return out;
  }

  function box(type, ...parts) {
    const payload = concat(parts);
    const header = new Uint8Array(8);
    new DataView(header.buffer).setUint32(0, payload.length + 8);
    header.set(fourcc(type), 4);
    return concat([header, payload]);
  }

  function fullBox(type, version, flags, ...parts) {
    return box(type, u8(version, (flags >> 16) & 0xff, (flags >> 8) & 0xff, flags & 0xff), ...parts);
  }

  // MPEG-4 descriptor lengths are variable-width: 7 usable bits per byte, high bit = "more bytes
  // follow". Two-byte AudioSpecificConfig never needs more than one byte, but the length must still
  // be encoded the way a demuxer expects.
  function descriptorLength(value) {
    const bytes = [value & 0x7f];
    let rest = value >>> 7;
    while (rest > 0) {
      bytes.unshift((rest & 0x7f) | 0x80);
      rest >>>= 7;
    }
    return new Uint8Array(bytes);
  }

  function descriptor(tag, payload) {
    return concat([u8(tag), descriptorLength(payload.length), payload]);
  }

  // ---------------------------------------------------------------- H.264 bitstream

  // Split Annex-B into the individual NAL units (without start codes). Views, not copies: the NALs
  // are immediately re-serialised with length prefixes, so there is no reason to touch the payload
  // twice.
  function splitAnnexB(data) {
    const nals = [];
    let i = 0;
    let start = -1;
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
        if (start >= 0) nals.push(data.subarray(start, i));
        i += startCode;
        start = i;
      } else {
        i++;
      }
    }
    if (start >= 0 && start < data.length) nals.push(data.subarray(start));
    return nals;
  }

  // NAL unit types that MP4 wants out of the sample data: SPS/PPS live in avcC (that is what makes
  // the sample entry `avc1` rather than `avc3`), and access-unit delimiters carry nothing a file
  // player needs. In-band parameter sets are tolerated by most players but not required, and
  // leaving them in means the same bytes are stored twice per keyframe.
  function isParameterSetOrDelimiter(nal) {
    if (!nal.length) return true;
    const type = nal[0] & 0x1f;
    return type === 7 || type === 8 || type === 9;
  }

  // Annex-B -> one length-prefixed (AVCC) sample, or null when nothing is left. Views into `data`
  // are copied here because the caller keeps the sample until the recording is stopped, long after
  // the receive buffer it came from has been recycled.
  function sampleFromAnnexB(data, lengthSize = 4) {
    const nals = splitAnnexB(data).filter((nal) => !isParameterSetOrDelimiter(nal));
    if (!nals.length) return null;
    let size = 0;
    for (const nal of nals) size += lengthSize + nal.length;
    const out = new Uint8Array(size);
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

  // Fallback for a stream whose H264_CONFIG never arrived: build the avcC from the parameter sets
  // the encoder put in-band. The profile/compatibility/level bytes are copied from the SPS, exactly
  // as lrd_h264_util.cpp does on the device.
  function avcCFromAnnexB(data, lengthSize = 4) {
    let sps = null;
    let pps = null;
    for (const nal of splitAnnexB(data)) {
      const type = nal.length ? (nal[0] & 0x1f) : 0;
      if (type === 7 && !sps) sps = nal;
      else if (type === 8 && !pps) pps = nal;
    }
    if (!sps || !pps) return null;
    return concat([
      u8(1),
      u8(sps.length >= 4 ? sps[1] : 0x42),
      u8(sps.length >= 4 ? sps[2] : 0x00),
      u8(sps.length >= 4 ? sps[3] : 0x1e),
      u8((lengthSize - 1) | 0xfc),
      u8(0xe1), u16(sps.length), sps,
      u8(1), u16(pps.length), pps,
    ]);
  }

  // The captureMs field is a uint32 millisecond counter that wraps after ~49.7 days. Recording
  // turns it into a monotonic timeline for the file.
  //
  // The reference is the timestamp of the newest point on that timeline, not simply the previous
  // packet: video and audio arrive interleaved with slightly out-of-order stamps (and a re-sent
  // "keepalive" packet repeats an older one), and measuring each delta from the previous packet
  // would count the forward half of every such oscillation again -- a stream that really spans 16s
  // came out more than twice that long before this was pinned down. A late packet therefore keeps
  // the current time instead of rewinding the reference.
  function unwrapTimestamp(referenceRaw, unwrapped, raw) {
    if (unwrapped === null) return { unwrapped: 0, raw };
    const delta = (raw - referenceRaw) >>> 0;   // one wrap-aware forward difference
    if (delta >= 0x80000000) return { unwrapped, raw: referenceRaw };
    return { unwrapped: unwrapped + delta, raw };
  }

  // ---------------------------------------------------------------- sample tables

  // One chunk per this many samples keeps the chunk offset table small on long recordings; all
  // chunks of a track hold the same number of samples except the last one.
  const SAMPLES_PER_CHUNK = 30;

  function chunkCounts(sampleCount) {
    const chunks = [];
    for (let i = 0; i < sampleCount; i += SAMPLES_PER_CHUNK) {
      chunks.push(Math.min(SAMPLES_PER_CHUNK, sampleCount - i));
    }
    return chunks;
  }

  // Cumulative offsets (relative to the start of the track's samples inside mdat) of each chunk.
  function chunkOffsets(sizes, chunks) {
    const offsets = [];
    let offset = 0;
    let index = 0;
    for (const count of chunks) {
      offsets.push(offset);
      for (let i = 0; i < count; i++) offset += sizes[index++];
    }
    return offsets;
  }

  // stts: run-length encoded (count, delta) pairs -- a constant frame rate compresses to one entry.
  function sttsBox(durations) {
    const stts = [];
    for (const duration of durations) {
      const last = stts[stts.length - 1];
      if (last && last.delta === duration) last.count++;
      else stts.push({ count: 1, delta: duration });
    }
    return fullBox("stts", 0, 0, u32(stts.length),
      concat(stts.map((entry) => concat([u32(entry.count), u32(entry.delta)]))));
  }

  function stscBox(chunks) {
    const stsc = [{ firstChunk: 1, samplesPerChunk: chunks.length ? chunks[0] : 0, index: 1 }];
    if (chunks.length > 1 && chunks[chunks.length - 1] !== chunks[0]) {
      stsc.push({ firstChunk: chunks.length, samplesPerChunk: chunks[chunks.length - 1], index: 1 });
    }
    return fullBox("stsc", 0, 0, u32(stsc.length),
      concat(stsc.map((entry) =>
        concat([u32(entry.firstChunk), u32(entry.samplesPerChunk), u32(entry.index)]))));
  }

  function stszBox(sizes) {
    return fullBox("stsz", 0, 0, u32(0), u32(sizes.length), concat(sizes.map((size) => u32(size))));
  }

  function stcoBox(offsets) {
    return fullBox("stco", 0, 0, u32(offsets.length), concat(offsets.map((value) => u32(value))));
  }

  // Sync sample table: without it every sample claims to be a random access point, and seeking
  // lands on a delta frame that has no reference picture (the file shows garbage until the next
  // IDR, if it recovers at all).
  function stssBox(keyFlags) {
    const sync = [];
    for (let i = 0; i < keyFlags.length; i++) if (keyFlags[i]) sync.push(i + 1);
    if (!sync.length || sync.length === keyFlags.length) return null; // all-key: omit, it is the default
    return fullBox("stss", 0, 0, u32(sync.length), concat(sync.map((n) => u32(n))));
  }

  // ---------------------------------------------------------------- sample entries

  function avc1Entry(width, height, avcC) {
    return box("avc1",
      new Uint8Array(6), u16(1),          // reserved, data_reference_index
      u16(0), u16(0), new Uint8Array(12), // pre_defined, reserved, pre_defined[3]
      u16(width), u16(height),
      u32(0x00480000), u32(0x00480000),   // 72 dpi
      u32(0), u16(1),                     // reserved, frame_count
      new Uint8Array(32),                 // compressorname (length-prefixed, empty)
      u16(0x0018), u16(0xffff),           // depth, pre_defined = -1
      box("avcC", avcC));
  }

  // The 2-byte AudioSpecificConfig that ADTS only carries field-by-field: objectType(5) freqIndex(4)
  // channelConfig(4). This is the same value parseAdts() rebuilds for the decoder, and it is what an
  // MP4 esds would have carried out of band.
  function audioSpecificConfig(objectType, freqIndex, channelConfig) {
    return u8((objectType << 3) | (freqIndex >> 1),
              ((freqIndex & 0x01) << 7) | (channelConfig << 3));
  }

  function esdsBox(asc, bitrateKbps) {
    const objectTypeIndication = 0x40;   // Audio ISO/IEC 14496-3
    const streamType = 0x05;             // AudioStream
    const bufferSize = 0;
    const maxBitrate = bitrateKbps ? bitrateKbps * 1000 : 128000;
    const avgBitrate = maxBitrate;
    const decoderConfig = descriptor(0x04, concat([
      u8(objectTypeIndication, (streamType << 2) | 0x01),
      u8((bufferSize >> 16) & 0xff, (bufferSize >> 8) & 0xff, bufferSize & 0xff),
      u32(maxBitrate), u32(avgBitrate),
      descriptor(0x05, asc),
    ]));
    const slConfig = descriptor(0x06, u8(0x02));
    return fullBox("esds", 0, 0, descriptor(0x03, concat([
      u16(1),       // ES_ID
      u8(0),        // no dependency, no URL, no OCR
      decoderConfig,
      slConfig,
    ])));
  }

  function mp4aEntry(channels, sampleRate, asc, bitrateKbps) {
    return box("mp4a",
      new Uint8Array(6), u16(1),          // reserved, data_reference_index
      u32(0), u32(0),                     // reserved (version/revision/vendor)
      u16(channels), u16(16),             // channelcount, samplesize
      u16(0), u16(0),                     // pre_defined, reserved
      u32(sampleRate * 65536),            // 16.16 sample rate
      esdsBox(asc, bitrateKbps));
  }

  // ---------------------------------------------------------------- track assembly

  const UNITY_MATRIX = concat([
    u32(0x00010000), u32(0), u32(0),
    u32(0), u32(0x00010000), u32(0),
    u32(0), u32(0), u32(0x40000000),
  ]);

  function mvhd(movieTimescale, duration) {
    return fullBox("mvhd", 0, 0,
      u32(0), u32(0), u32(movieTimescale), u32(duration),
      u32(0x00010000), u16(0x0100), u16(0),   // rate, volume, reserved
      u32(0), u32(0), UNITY_MATRIX,
      u32(0), u32(0), u32(0), u32(0), u32(0), u32(0), // pre_defined
      u32(3));                                 // next_track_ID
  }

  function tkhd(trackId, duration, width, height, volume) {
    return fullBox("tkhd", 0, 0x000007, // enabled | in movie | in preview
      u32(0), u32(0), u32(trackId), u32(0), u32(duration),
      u32(0), u32(0),
      u16(0), u16(0), u16(volume), u16(0),
      UNITY_MATRIX,
      u32(width * 65536), u32(height * 65536));
  }

  function mdhd(timescale, duration) {
    // 'und' packed into the 15-bit language field, which is how every muxer writes an unset one.
    return fullBox("mdhd", 0, 0, u32(0), u32(0), u32(timescale), u32(duration),
      u16(0x55c4), u16(0));
  }

  function hdlr(handlerType, name) {
    const text = new Uint8Array(name.length + 1);
    for (let i = 0; i < name.length; i++) text[i] = name.charCodeAt(i) & 0xff;
    return fullBox("hdlr", 0, 0, u32(0), fourcc(handlerType), u32(0), u32(0), u32(0), text);
  }

  function dinf() {
    // A single self-contained data reference: the media is in this same file.
    return box("dinf", fullBox("dref", 0, 0, u32(1), fullBox("url ", 0, 1)));
  }

  function videoTrack(config) {
    const { trackId, timescale, duration, movieTimescale, width, height, avcC, samples,
            durations, sizes, chunks, offsets } = config;
    const syncBox = stssBox(samples.map((sample) => !!sample.isKey));
    const stbl = box("stbl",
      fullBox("stsd", 0, 0, u32(1), avc1Entry(width, height, avcC)),
      sttsBox(durations),
      stscBox(chunks),
      stszBox(sizes),
      stcoBox(offsets),
      ...(syncBox ? [syncBox] : []));
    return box("trak",
      tkhd(trackId, Math.round(duration * movieTimescale / timescale), width, height, 0),
      box("mdia",
        mdhd(timescale, duration),
        hdlr("vide", "VideoHandler"),
        box("minf",
          fullBox("vmhd", 0, 1, u16(0), u16(0), u16(0), u16(0)),
          dinf(),
          stbl)));
  }

  function audioTrack(config) {
    const { trackId, timescale, duration, movieTimescale, channels, asc, samples,
            durations, sizes, chunks, offsets, bitrateKbps } = config;
    const stbl = box("stbl",
      fullBox("stsd", 0, 0, u32(1), mp4aEntry(channels, timescale, asc, bitrateKbps)),
      sttsBox(durations),
      stscBox(chunks),
      stszBox(sizes),
      stcoBox(offsets));
    return box("trak",
      tkhd(trackId, Math.round(duration * movieTimescale / timescale), 0, 0, 0x0100),
      box("mdia",
        mdhd(timescale, duration),
        hdlr("soun", "SoundHandler"),
        box("minf",
          fullBox("smhd", 0, 0, u16(0), u16(0)),
          dinf(),
          stbl)));
  }

  // ---------------------------------------------------------------- public entry point

  const MOVIE_TIMESCALE = 1000;
  const VIDEO_TIMESCALE = 1000;   // capture times are milliseconds: the video time base is ms itself

  // `video`: [{ data, timeMs, isKey }] in decode order, first entry a keyframe. `videoEndMs` closes
  // the last sample, because a still screen sends no further packets and the frame on screen at the
  // moment the user stopped has to keep its time on the timeline.
  // `audio`: { frames: [{ data, timeMs }], sampleRate, channels, objectType, freqIndex, channelConfig }
  // or null/empty for a video-only recording.
  function buildMp4(options) {
    const width = Math.max(2, Math.round(options.width || 0));
    const height = Math.max(2, Math.round(options.height || 0));
    const video = options.video || [];
    const audio = options.audio || null;
    const audioFrames = audio && audio.frames ? audio.frames : [];
    const avcC = options.avcC || null;

    if (!video.length) return { ok: false, reason: "no-video" };
    if (!video[0].isKey) return { ok: false, reason: "no-keyframe" };
    // No avcC means there is no way to describe the stream to a player. The recorder recovers it
    // from the in-band parameter sets when it can (see recorder.js), so this is a hard failure.
    if (!avcC) return { ok: false, reason: "no-config" };

    // ---- video timeline (milliseconds) ----
    const videoDurations = [];
    for (let i = 0; i < video.length; i++) {
      const next = i + 1 < video.length ? video[i + 1].timeMs : (options.videoEndMs || 0);
      videoDurations.push(Math.max(1, Math.round(next - video[i].timeMs)));
    }
    const videoSizes = video.map((sample) => sample.data.length);
    const videoChunks = chunkCounts(video.length);
    const videoDuration = videoDurations.reduce((sum, value) => sum + value, 0);

    // ---- audio timeline (AAC frames are 1024 samples each) ----
    const sampleRate = audio ? Math.max(8000, Math.round(audio.sampleRate || 48000)) : 0;
    // An AAC frame is exactly 1024 samples, and that -- not the capture-time difference between
    // packets -- is the normal duration. The device stamps every packet of a read batch with the
    // same captureMs, so two frames legitimately share a timestamp and a delta-based duration would
    // charge the second one for a gap that never happened (that inflated a 16s recording to 30s of
    // audio). The capture times are still used, but only to notice real gaps: if a packet arrives
    // later than the running audio position, the first frame of it stretches to cover the silence.
    const audioDurations = [];
    if (audioFrames.length) {
      const firstMs = audioFrames[0].timeMs;
      let cursor = 0;   // samples already accounted for
      for (const frame of audioFrames) {
        const target = Math.max(0, Math.round((frame.timeMs - firstMs) * sampleRate / 1000));
        const duration = target > cursor + 1024 ? target - cursor : 1024;
        audioDurations.push(duration);
        cursor += duration;
      }
    }
    const audioSizes = audioFrames.map((frame) => frame.data.length);
    const audioChunks = chunkCounts(audioFrames.length);
    const audioDuration = audioDurations.reduce((sum, value) => sum + value, 0);

    // ---- file layout: every sample size is known, so offsets can be computed before `moov` ----
    const ftyp = box("ftyp", fourcc("isom"), u32(0x200),
      fourcc("isom"), fourcc("iso2"), fourcc("avc1"), fourcc("mp41"));
    const mdatHeaderSize = 8;
    const videoBytes = videoSizes.reduce((sum, value) => sum + value, 0);
    const audioBytes = audioSizes.reduce((sum, value) => sum + value, 0);
    const mdatSize = mdatHeaderSize + videoBytes + audioBytes;
    if (ftyp.length + mdatSize > 0xffffffff) return { ok: false, reason: "too-large" };

    const videoBase = ftyp.length + mdatHeaderSize;
    const audioBase = videoBase + videoBytes;

    const videoTrackBox = videoTrack({
      trackId: 1, timescale: VIDEO_TIMESCALE, duration: videoDuration,
      movieTimescale: MOVIE_TIMESCALE, width, height, avcC, samples: video, durations: videoDurations,
      sizes: videoSizes, chunks: videoChunks, offsets: chunkOffsets(videoSizes, videoChunks)
        .map((offset) => offset + videoBase),
    });

    const trackBoxes = [videoTrackBox];
    if (audioFrames.length) {
      const asc = audio.asc ||
        audioSpecificConfig(audio.objectType || 2, audio.freqIndex || 3, audio.channelConfig || 2);
      trackBoxes.push(audioTrack({
        trackId: 2, timescale: sampleRate, duration: audioDuration,
        movieTimescale: MOVIE_TIMESCALE, channels: audio.channels || 2, asc,
        bitrateKbps: audio.bitrateKbps || 0, samples: audioFrames, durations: audioDurations,
        sizes: audioSizes, chunks: audioChunks, offsets: chunkOffsets(audioSizes, audioChunks)
          .map((offset) => offset + audioBase),
      }));
    }

    const audioDurationMs = sampleRate ? Math.round(audioDuration * 1000 / sampleRate) : 0;
    const movieDuration = Math.max(
      Math.round(videoDuration * MOVIE_TIMESCALE / VIDEO_TIMESCALE), audioDurationMs);
    const moov = box("moov", mvhd(MOVIE_TIMESCALE, movieDuration), ...trackBoxes);

    // The mdat header is written separately from its payload so the caller can assemble the file as
    // Blob parts: nothing ever copies the sample bytes a second time in JS memory.
    const mdatHeader = concat([u32(mdatSize), fourcc("mdat")]);

    const parts = [ftyp, mdatHeader];
    for (const sample of video) parts.push(sample.data);
    for (const frame of audioFrames) parts.push(frame.data);
    parts.push(moov);

    return {
      ok: true,
      parts,
      byteLength: ftyp.length + mdatSize + moov.length,
      videoSamples: video.length,
      audioSamples: audioFrames.length,
      mimeType: "video/mp4",
    };
  }

  return {
    buildMp4,
    splitAnnexB,
    sampleFromAnnexB,
    avcCFromAnnexB,
    audioSpecificConfig,
    unwrapTimestamp,
    MOVIE_TIMESCALE,
    VIDEO_TIMESCALE,
    SAMPLES_PER_CHUNK,
  };
});
