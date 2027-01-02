"use strict";

const assert = require("node:assert/strict");
const { spawnSync } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { fileDigest, confirmFileDigest, sameFileGeneration } = require("../evidence/mediaEvidenceFiles");
const { framehash, framehashCacheKey, framehashToFileAsync, pairedDecodedShift, videoCopyMode } = require("../evidence/mediaFrameEvidence");
const { videoEvidence, compareAudioTimelines } = require("./mediaClockEvidence");
const { probeAudioTimeline, probeAudioTimelineAsync, probeAudioTimelinesBatchAsync, audioTimelineCacheKey } = require("../audio/mediaNativeAudioClock");
const { DECODER_TRIMMED_PACKET_SAMPLES } = require("../../audio/audioSampleCounts");
const { resolveVideoMap } = require("./mediaClockProtocol");
const { audioPresentation } = require("../audio/mediaAudioWindow");
const { promotedVideoPackets } = require("../container/mediaVideoPresentation");
const { usesNormalizedEof, resolveNormalizedEofCounts, verifyNormalizedAacWindow } = require("../audio/mediaAudioEofContext");
const { observeAsync } = require("../evidence/mediaEvidenceObservation");
const { inspectMedia } = require("../evidence/mediaSourceProbe");
const { isMkvToMp4Promotion } = require("../evidence/mediaMetadataEvidence");
const { repeatRead } = require("../../ownedProcessLifetime");

function createEvidenceCache(directory) {
  const cacheDir = fs.mkdtempSync(path.join(directory, ".evidence-cache-"));
  return {
    directory: cacheDir,
    timelines: new Map(),
    framehashes: new Map(),
    nextId: 0,
    dispose() {
      fs.rmSync(cacheDir, { recursive: true, force: true });
    },
  };
}

async function runTasksWithConcurrency(tasks, limit = 6) {
  let cursor = 0;
  const workers = Array.from({ length: Math.min(limit, tasks.length) }, async () => {
    while (cursor < tasks.length) {
      const task = tasks[cursor++];
      // Each producer retains its failure. Strict readers report it per stream;
      // independent observations still settle before verification continues.
      try { await task(); } catch {}
    }
  });
  await Promise.all(workers);
}

async function prewarmClockEvidence(spec, evidenceCache, extraFramehashes = []) {
  if (!evidenceCache) return;
  const { sourceFile, candidateFile, sourceStreams, candidateStreams, audioMap, videoMap = null,
    ffmpegPath, ffprobePath, directory, sourceClockTick = null } = spec;
  const tasks = [];
  const queuedFramehash = new Set();
  const queuedTimeline = new Set();
  const enqueueFramehash = (file, selector, codec = "copy", aliases = []) => {
    if (!evidenceCache.directory || !file || !selector) return;
    const key = framehashCacheKey(file, selector, codec);
    if (queuedFramehash.has(key)) return;
    queuedFramehash.add(key);
    for (const alias of aliases) queuedFramehash.add(framehashCacheKey(file, alias, codec));
    tasks.push(async () => {
      try {
        await observeAsync(evidenceCache.framehashes, key, () => {
          const evidence = path.join(evidenceCache.directory, `packets-${++evidenceCache.nextId}.framehash`);
          return framehashToFileAsync(file, selector, codec, ffmpegPath, evidence);
        });
      } finally {
        const record = evidenceCache.framehashes.get(key);
        for (const alias of aliases) evidenceCache.framehashes.set(framehashCacheKey(file, alias, codec), record);
      }
    });
  };
  const timelinesByFile = new Map();
  const enqueueTimeline = (file, index, stream, tick = null) => {
    if (!file || !stream || !Number.isSafeInteger(index) || index < 0) return;
    const key = audioTimelineCacheKey(file, index, tick);
    if (evidenceCache.timelines.has(key) || queuedTimeline.has(key)) return;
    queuedTimeline.add(key);
    if (!timelinesByFile.has(file)) timelinesByFile.set(file, []);
    timelinesByFile.get(file).push({ index, stream, tick });
  };
  const sourceVideos = sourceStreams.filter(stream => stream.type === "video");
  const candidateVideos = candidateStreams.filter(stream => stream.type === "video");
  const mappedVideos = resolveVideoMap(videoMap, sourceVideos.length);
  for (const map of mappedVideos) {
    const srcStream = sourceVideos[map.sourceIndex];
    const candStream = candidateVideos[map.candidateIndex];
    if (srcStream) enqueueFramehash(sourceFile, `0:v:${map.sourceIndex}`,
      videoCopyMode(sourceFile, srcStream), [`0:${srcStream.index}`]);
    if (candStream) enqueueFramehash(candidateFile, `0:v:${map.candidateIndex}`,
      videoCopyMode(candidateFile, candStream), [`0:${candStream.index}`]);
  }
  for (const extra of extraFramehashes) {
    enqueueFramehash(extra.file, extra.selector, extra.codec || "copy", extra.aliases || []);
  }
  const expectedCoarseTick = (stream, overrideTick) => {
    const rate = Number(stream?.sample_rate);
    if (!Number.isSafeInteger(rate) || rate <= 0) return null;
    if (overrideTick) {
      return overrideTick.numerator * BigInt(rate) > overrideTick.denominator ? overrideTick : null;
    }
    const match = String(stream?.time_base || "").match(/^([1-9]\d{0,18})\/([1-9]\d{0,18})$/);
    if (!match) return null;
    const tick = { numerator: BigInt(match[1]), denominator: BigInt(match[2]) };
    return tick.numerator * BigInt(rate) > tick.denominator ? tick : null;
  };
  const sourceAudio = sourceStreams.filter(stream => stream.type === "audio");
  const candidateAudio = candidateStreams.filter(stream => stream.type === "audio");
  const sourceTick = sourceClockTick ? { numerator: BigInt(sourceClockTick.numerator), denominator: BigInt(sourceClockTick.denominator) } : null;
  for (const map of audioMap) {
    const src = sourceAudio[map.sourceIndex], cand = candidateAudio[map.candidateIndex];
    if (src) enqueueTimeline(sourceFile, map.sourceIndex, src, sourceTick);
    const candTick = map.compareSamples ? expectedCoarseTick(src, sourceTick) : null;
    if (cand) enqueueTimeline(candidateFile, map.candidateIndex, cand, candTick);
  }
  for (const [file, entries] of timelinesByFile.entries()) {
    if (entries.length > 1) {
      tasks.push(() => probeAudioTimelinesBatchAsync(file, entries, ffprobePath, directory, evidenceCache));
    } else {
      const [{ index, stream, tick }] = entries;
      tasks.push(() => probeAudioTimelineAsync(file, index, stream, ffprobePath, directory, tick, evidenceCache));
    }
  }
  await runTasksWithConcurrency(tasks, 6);
}

function readStreamExtradata(file, selector, ffprobePath) {
  const select = typeof selector === "number" ? `v:${selector}` : String(selector);
  const result = repeatRead(() => spawnSync(ffprobePath, ["-v", "error", "-select_streams", select,
    "-show_data", "-show_streams", file], { encoding: "utf8", timeout: 30000, maxBuffer: 1024 * 1024 }));
  if (result.error || result.status !== 0) return null;
  const bytes = [];
  let inExtradata = false;
  for (const line of String(result.stdout || "").split(/\r?\n/)) {
    if (line === "extradata=") { inExtradata = true; continue; }
    if (!inExtradata) continue;
    const match = line.slice(0, 49).match(/^[0-9a-fA-F]{8}:\s+([0-9a-fA-F ]{1,39})/);
    if (!match) break;
    const hex = match[1].replace(/\s+/g, "");
    for (let offset = 0; offset + 1 < hex.length; offset += 2) {
      bytes.push(Number.parseInt(hex.slice(offset, offset + 2), 16));
    }
  }
  return bytes.length ? Buffer.from(bytes) : null;
}

function normalizeHvccCompleteness(raw) {
  if (!raw || raw.length < 23 || raw[0] !== 1) return null;
  const copy = Buffer.from(raw);
  // ISO/IEC 14496-15 §8.3.3.1.2 / FFmpeg `hvcc_write`: when `min_spatial_segmentation_idc == 0`,
  // `parallelismType` (`copy[15] & 0x03`) must be 0 (mixed-type/unknown).
  if ((((copy[13] & 0x0f) << 8) | copy[14]) === 0 && (copy[15] & 0xfc) === 0xfc) {
    copy[15] = 0xfc;
  }
  const numArrays = copy[22];
  let cursor = 23;
  for (let arrayIndex = 0; arrayIndex < numArrays; arrayIndex++) {
    if (cursor + 3 > copy.length) return null;
    copy[cursor] &= 0x7f; // Clear only ISO 14496-15 array_completeness bit (0x80).
    const numNalus = copy.readUInt16BE(cursor + 1);
    cursor += 3;
    for (let nalu = 0; nalu < numNalus; nalu++) {
      if (cursor + 2 > copy.length) return null;
      const len = copy.readUInt16BE(cursor);
      cursor += 2 + len;
      if (cursor > copy.length) return null;
    }
  }
  return cursor === copy.length ? copy : null;
}

function equivalentHevcExtradata(sourceFile, sourceIndex, candidateFile, candidateIndex, ffprobePath) {
  if (!ffprobePath) return false;
  const before = normalizeHvccCompleteness(readStreamExtradata(sourceFile, sourceIndex, ffprobePath));
  const after = normalizeHvccCompleteness(readStreamExtradata(candidateFile, candidateIndex, ffprobePath));
  return Boolean(before && after && Buffer.compare(before, after) === 0);
}

// Reconstruct only the hvcC arrays carried in the original first access unit.
// All packets (including this one) still require identical payloads and clocks.
function verifyInBandConfiguration(source, index, output, ordinal, ffprobe, ffmpeg) {
  const before = normalizeHvccCompleteness(readStreamExtradata(source, index, ffprobe));
  const after = normalizeHvccCompleteness(readStreamExtradata(output, ordinal, ffprobe));
  assert.ok(before?.length === 23 && before[22] === 0 && (before[21] & 3) === 3 && after?.length > 23,
    "Invalid in-band HEVC configuration");
  const first = repeatRead(() => spawnSync(ffmpeg, ["-v", "error", "-nostdin", "-xerror", "-fflags", "+nofillin", "-i", source,
    "-map", `0:v:${index}`, "-c", "copy", "-frames:v", "1", "-f", "data", "pipe:1"],
  { timeout: 30000, maxBuffer: 32 * 1024 * 1024 }));
  assert.ok(!first.error && first.status === 0 && !first.stderr.length, "Missing first HEVC access unit");
  const packet = first.stdout, arrays = new Map();
  for (let cursor = 0; cursor < packet.length;) {
    const size = packet.readUInt32BE(cursor);
    cursor += 4;
    assert.ok(size >= 2 && cursor + size <= packet.length, "Invalid HEVC access unit length");
    const type = (packet[cursor] >> 1) & 63;
    if ([32, 33, 34, 39, 40].includes(type)) {
      assert.ok(size <= 65535, "Oversized HEVC configuration unit");
      if (!arrays.has(type)) arrays.set(type, []);
      arrays.get(type).push(packet.subarray(cursor - 2, cursor + size));
    }
    cursor += size;
  }
  assert.ok([32, 33, 34].every(type => arrays.has(type)), "Incomplete in-band HEVC parameter sets");
  before[22] = arrays.size;
  const expected = [before];
  for (const [type, units] of [...arrays].sort(([a], [b]) => a - b)) {
    assert.ok(units.length <= 256, "Excessive HEVC configuration inventory");
    expected.push(Buffer.from([type, units.length >> 8, units.length & 255]), ...units);
  }
  const rebuilt = Buffer.concat(expected);
  // ISO 14496-15 avgFrameRate and constantFrameRate are display hints; 0 means
  // unspecified, which is what movenc writes when it builds hvcC from packets.
  if (after.readUInt16BE(19) === 0 && (after[21] & 0xc0) === 0) {
    rebuilt.writeUInt16BE(0, 19);
    rebuilt[21] &= 0x3f;
  }
  assert.ok(rebuilt.equals(after), "HEVC configuration differs from original parameter sets");
}

// The stream's own time base, not a tick inherited from an earlier original: a later
// MP4 -> MP4 hop has exact clocks on both sides and gets no tolerance.
function hasCoarseClock(stream) {
  const base = String(stream.time_base || "").match(/^([1-9]\d{0,9})\/([1-9]\d{0,9})$/);
  return base !== null && BigInt(base[1]) * BigInt(stream.sample_rate) > BigInt(base[2]);
}

function verifyMappedAudioClocks({ sourceFile, candidateFile, sourceStreams, candidateStreams, audioMap, ffprobePath, directory, eofContext = null, sourceClockTick = null, evidenceCache = null }, offset) {
  const sourceAudio = sourceStreams.filter(stream => stream.type === "audio");
  const candidateAudio = candidateStreams.filter(stream => stream.type === "audio");
  const errors = [], audio = [];
  const sourceTick = sourceClockTick ? { numerator: BigInt(sourceClockTick.numerator), denominator: BigInt(sourceClockTick.denominator) } : null;
  let candidateWindows = null, promotion = null;
  const isPromotion = () => {
    if (promotion === null) {
      promotion = Boolean(ffprobePath)
        && isMkvToMp4Promotion(inspectMedia(sourceFile, ffprobePath), inspectMedia(candidateFile, ffprobePath));
    }
    return promotion;
  };
  if (audioMap.length === 0 && sourceAudio.length > 0) errors.push("Empty audio mapping requires an audio-free original");
  if (audioMap.length !== candidateAudio.length
      || audioMap.some((map, index) => map.candidateIndex !== index)) errors.push("Audio clock mapping is incomplete or unordered");
  for (const map of audioMap) {
    try {
      const source = sourceAudio[map.sourceIndex], candidate = candidateAudio[map.candidateIndex];
      if (!Number.isSafeInteger(map.sourceIndex) || map.sourceIndex < 0 || !source || !candidate) {
        throw new Error("Original or candidate timing stream is missing");
      }
      if (!Number.isSafeInteger(map.rate) || map.rate <= 0 || map.rate !== Number(candidate.sample_rate)
          || map.channels !== Number(candidate.channels)) throw new Error("Native audio specification differs or is unknown");
      if (![4, 8].includes(map.sampleBytes)) throw new Error("Unsupported clock evidence sample width");
      // Encoded payload identity cannot authorize unavailable native clocks.
      const sourceTimeline = probeAudioTimeline(sourceFile, map.sourceIndex, source, ffprobePath, directory, sourceTick, evidenceCache);
      const candidateTick = map.compareSamples && sourceTimeline.coarseTick ? sourceTimeline.coarseTick : null;
      const candidateTimeline = probeAudioTimeline(candidateFile, map.candidateIndex, candidate, ffprobePath, directory, candidateTick, evidenceCache);
      if (map.compareSamples) {
        assert.deepEqual(candidateTimeline.channelTransitions || null, sourceTimeline.channelTransitions || null,
          "Decoded audio channel count changed");
      } else {
        assert.equal(candidateTimeline.channelTransitions || null, null, "Decoded audio channel count changed");
      }
      const eofEntry = eofContext?.streams?.[map.candidateIndex];
      let timeline;
      if (usesNormalizedEof(eofEntry, sourceTimeline)) {
        assert.equal(eofEntry.id, map.id, "Normalized EOF entry ID differs");
        assert.equal(eofEntry.sourceIndex, map.sourceIndex, "Normalized EOF source ordinal differs");
        assert.equal(candidateTimeline.rate, eofEntry.encodedRate, "Normalized AAC rate differs from EOF context");
        const domain = resolveNormalizedEofCounts(eofEntry, sourceTimeline.samples);
        timeline = compareAudioTimelines(sourceTimeline, candidateTimeline, offset, domain.decodedSamples);
        candidateWindows ??= audioPresentation(candidateFile).tracks;
        verifyNormalizedAacWindow(eofEntry, candidateWindows[map.candidateIndex], domain, offset, eofContext);
      } else {
        const copyTail = map.compareSamples && hasCoarseClock(source) && source.codec_name === candidate.codec_name
          && DECODER_TRIMMED_PACKET_SAMPLES.has(source.codec_name) && isPromotion()
          ? DECODER_TRIMMED_PACKET_SAMPLES.get(source.codec_name) : null;
        timeline = compareAudioTimelines(sourceTimeline, candidateTimeline, offset, null, copyTail);
      }
      audio.push({ map_id: map.id, status: "pass", ...timeline });
    } catch (error) {
      audio.push({ map_id: map.id, status: "fail" });
      errors.push(`${map.id}: ${error.message}`);
    }
  }
  return { audio, errors };
}

function verifyVideoClocks({ sourceFile, candidateFile, sourceStreams, candidateStreams, videoMap = null, ffmpegPath, ffprobePath = null, directory, evidenceCache = null }) {
  const sourceVideos = sourceStreams.filter(stream => stream.type === "video");
  const candidateVideos = candidateStreams.filter(stream => stream.type === "video");
  const mappedVideos = resolveVideoMap(videoMap, sourceVideos.length);
  const errors = [], videos = [];
  let offset = { numerator: 0n, denominator: 1n };
  if (mappedVideos.length !== candidateVideos.length) errors.push("Video stream count changed");
  for (const map of mappedVideos) {
    const index = map.candidateIndex;
    try {
      const srcStream = sourceVideos[map.sourceIndex], candStream = candidateVideos[index];
      const hevc = srcStream?.codec_name === "hevc" && candStream?.codec_name === "hevc";
      const srcMode = videoCopyMode(sourceFile, srcStream);
      const candMode = videoCopyMode(candidateFile, candStream);
      const inBand = srcMode === "copy-inband-hevc" && candStream?.codec_name === "hevc" && candStream.codec_tag_string === "hvc1";
      if (inBand) verifyInBandConfiguration(sourceFile, map.sourceIndex, candidateFile, index, ffprobePath, ffmpegPath);
      const packets = promotedVideoPackets(sourceFile, candidateFile, map.sourceIndex, index,
        framehash(sourceFile, `0:v:${map.sourceIndex}`, srcMode, ffmpegPath, directory, null, evidenceCache),
        framehash(candidateFile, `0:v:${index}`, candMode, ffmpegPath, directory, null, evidenceCache));
      const { offset: shift, count: accessUnits } = videoEvidence(packets.source, packets.output, true,
        hevc ? { allowEquivalentExtradata: () => inBand || equivalentHevcExtradata(sourceFile, map.sourceIndex, candidateFile, index, ffprobePath) } : {});
      if (inBand) {
        assert.ok(srcStream.pix_fmt && srcStream.pix_fmt === candStream.pix_fmt, "Changed in-band HEVC pixel format");
        const decoded = pairedDecodedShift([sourceFile, candidateFile], [map.sourceIndex, index],
          [srcStream, candStream], ffmpegPath, directory, accessUnits);
        assert.equal(decoded.numerator * shift.denominator, shift.numerator * decoded.denominator,
          "Decoded frame clock differs from HEVC packet clock");
      }
      if (index > 0 && shift.numerator * offset.denominator !== offset.numerator * shift.denominator) {
        throw new Error("Video streams do not share one timeline translation");
      }
      offset = shift;
      videos.push({ index, source_index: map.sourceIndex, status: "pass" });
    } catch (error) {
      videos.push({ index, source_index: map.sourceIndex, status: "fail" });
      errors.push(`video ${index}: ${error.message}`);
    }
  }
  return { source_video_streams: sourceVideos.length, videoMap: mappedVideos,
    required_video_streams: mappedVideos.length, videos, offset, errors };
}

function verifyClockFiles(spec) {
  const { sourceFile, candidateFile, sourceStreams, candidateStreams, audioMap, ffmpegPath, ffprobePath, directory, eofContext = null, sourceClockTick = null } = spec;
  const evidenceCache = spec.evidenceCache || { timelines: new Map() };
  const inputs = [...new Set([sourceFile, candidateFile])].map(file => ({
    file,
    identity: spec.initialDigests?.get(file) || fileDigest(file),
  }));
  const { offset, errors, ...video } = verifyVideoClocks({ ...spec, evidenceCache });
  if (audioMap.length === 0 && video.required_video_streams === 0) errors.push("Media clock proof covers no streams");
  const clocks = verifyMappedAudioClocks({ sourceFile, candidateFile, sourceStreams, candidateStreams, audioMap, ffmpegPath, ffprobePath, directory, eofContext, sourceClockTick, evidenceCache }, offset);
  errors.push(...clocks.errors);
  if (!spec.deferPostDigest) {
    for (const input of inputs) {
      if (!sameFileGeneration(input.identity, confirmFileDigest(input.file, input.identity))) errors.push("Media input changed during A/V comparison");
    }
  }
  return { inputs, ...video, audio: clocks.audio,
    common_offset: { numerator: String(offset.numerator), denominator: String(offset.denominator) }, errors };
}

module.exports = { verifyClockFiles, verifyVideoClocks, verifyMappedAudioClocks, createEvidenceCache, prewarmClockEvidence,
  equivalentHevcExtradata, normalizeHvccCompleteness };
