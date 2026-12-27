"use strict";

const assert = require("node:assert/strict");
const crypto = require("node:crypto");
const fs = require("node:fs");
const { spawn } = require("node:child_process");
const { DECODER_TRIMMED_PACKET_SAMPLES } = require("../../audio/audioSampleCounts");
const { openEvidenceFile } = require("../evidence/mediaDigestCore");
const { nativePcmFormat, pcmBytes, PcmFingerprint } = require("../evidence/mediaPcmEvidence");
const { framehash } = require("../evidence/mediaFrameEvidence");
const { comparePacketPayloads } = require("../clock/mediaClockEvidence");
const { isMkvToMp4Promotion } = require("../evidence/mediaMetadataEvidence");
const { inspectMedia, unexpectedMediaDiagnostics } = require("../evidence/mediaSourceProbe");
const { ownProcessLifetime, limitRunningTime, repeatMissed, withDiagnostic } = require("../../ownedProcessLifetime");

function containerSignature(file) {
  const { fd } = openEvidenceFile(file);
  try {
    const head = Buffer.alloc(12);
    const bytes = fs.readSync(fd, head, 0, head.length, 0);
    if (bytes >= 4 && head[0] === 0x1a && head[1] === 0x45 && head[2] === 0xdf && head[3] === 0xa3) return "matroska";
    if (bytes >= 8 && ["ftyp", "moov", "free", "wide", "mdat", "skip", "pnot"].includes(head.toString("ascii", 4, 8))) return "mov";
    return null;
  } finally { fs.closeSync(fd); }
}

function isMatroskaToMoviePromotion(sourceFile, candidateFile, ffprobePath) {
  if (ffprobePath) {
    return isMkvToMp4Promotion(inspectMedia(sourceFile, ffprobePath), inspectMedia(candidateFile, ffprobePath));
  }
  return containerSignature(sourceFile) === "matroska" && containerSignature(candidateFile) === "mov";
}

// limit: fingerprint only the first `limit` bytes; the complete stream still has to decode.
function decodedFingerprint(...request) { return repeatMissed(() => decodedFingerprintOnce(...request)); }

function decodedFingerprintOnce(executable, file, index, format, channels, limit = Infinity) {
  return new Promise((resolve, reject) => {
    const fingerprint = new PcmFingerprint(format);
    let remaining = limit;
    const child = spawn(executable, ["-hide_banner", "-loglevel", "error", "-nostdin", "-threads", "1",
      "-xerror", "-i", file, "-map", `0:a:${index}`, "-vn", "-sn", "-dn",
      ...(Number.isSafeInteger(channels) && channels > 0 ? ["-ac", String(channels)] : []),
      // Raw PCM sink proves decoded sample values without muxer timestamp state
      // so mid-stream broadcast channel switches cannot reset filtergraph PTS.
      "-c:a", `pcm_${format}`, "-f", format, "pipe:1"], { stdio: ["ignore", "pipe", "pipe"] });
    // Keep decoder children inside the enclosing verification worker's group.
    const lifetime = ownProcessLifetime(child);
    let failure = null, stderr = "", diagnosticBytes = 0;
    const stop = error => { failure ??= error; lifetime.stop(); };
    const cancelLimit = limitRunningTime(900000, () => stop(Error("Copied audio decode deadline exceeded")));
    child.stdout.on("data", chunk => {
      if (failure) return;
      const kept = chunk.length > remaining ? chunk.subarray(0, remaining) : chunk;
      remaining -= kept.length;
      try { if (kept.length) fingerprint.update(kept); } catch (error) { stop(error); }
    });
    child.stderr.on("data", chunk => {
      diagnosticBytes += chunk.length;
      if (diagnosticBytes > 16384) return stop(Error("Copied audio decoder diagnostics exceed16KiB"));
      stderr += chunk.toString("utf8");
      if (stderr.includes("\n") && unexpectedMediaDiagnostics(stderr)) stop(Error("Copied audio decoder emitted diagnostics"));
    });
    child.stdout.on("error", stop);
    child.stderr.on("error", stop);
    child.on("error", () => { failure ??= Error("Copied audio decoder could not start"); lifetime.kill(); });
    child.once("close", async (code, signal) => {
      try {
        await lifetime.closed;
        if (!failure && unexpectedMediaDiagnostics(stderr)) failure = Error("Copied audio decoder emitted diagnostics");
        if (failure || signal || code !== 0) throw failure || Error("Copied audio decode incomplete");
        const result = fingerprint.finish();
        if (!result.aligned || !result.finite || result.samples === 0) throw Error("Copied audio samples are empty, non-finite or unaligned");
        resolve(result);
      } catch (error) { reject(withDiagnostic(error, stderr)); }
      finally { cancelLimit(); }
    });
  });
}

function readDemuxedPacketHashes(executable, file, index) {
  return repeatMissed(() => new Promise((resolve, reject) => {
    const child = spawn(executable, ["-v", "error", "-select_streams", `a:${index}`,
      "-show_packets", "-show_entries", "packet=size,data_hash:packet_side_data=",
      "-of", "flat", "-show_data_hash", "sha256", file], { stdio: ["ignore", "pipe", "pipe"] });
    const lifetime = ownProcessLifetime(child);
    const digest = crypto.createHash("sha256");
    let failure = null, stderr = "", diagnosticBytes = 0, pending = "", packets = 0, pendingSize = null;
    const stop = error => { failure ??= error; lifetime.stop(); };
    const cancelLimit = limitRunningTime(900000, () => stop(Error("Demuxed packet inspection deadline exceeded")));
    const consume = line => {
      const trimmed = line.trim();
      if (!trimmed) return;
      if (pendingSize === null) {
        const match = trimmed.match(/^packets\.packet\.(\d+)\.size="([1-9]\d*)"$/);
        if (!match || Number(match[1]) !== packets) return stop(Error("Invalid demuxed packet evidence"));
        pendingSize = match[2];
        return;
      }
      const match = trimmed.match(/^packets\.packet\.(\d+)\.data_hash="SHA256:([a-fA-F0-9]{64})"$/);
      if (!match || Number(match[1]) !== packets) return stop(Error("Invalid demuxed packet evidence"));
      digest.update(`${pendingSize}:${match[2].toLowerCase()}\n`);
      pendingSize = null;
      packets += 1;
    };
    child.stdout.setEncoding("utf8");
    child.stdout.on("data", chunk => {
      if (failure) return;
      pending += chunk;
      let start = 0, newline;
      while ((newline = pending.indexOf("\n", start)) >= 0) {
        consume(pending.slice(start, newline));
        start = newline + 1;
      }
      if (start > 0) pending = pending.slice(start);
      if (pending.length > 65536) stop(Error("Demuxed packet evidence line exceeds 64KiB"));
    });
    child.stderr.on("data", chunk => {
      diagnosticBytes += chunk.length;
      if (diagnosticBytes > 16384) return stop(Error("Demuxed packet diagnostics exceed 16KiB"));
      stderr += chunk.toString("utf8");
      if (stderr.includes("\n") && unexpectedMediaDiagnostics(stderr)) stop(Error("Demuxed packet inspection emitted diagnostics"));
    });
    child.stdout.on("error", stop);
    child.stderr.on("error", stop);
    child.on("error", () => { failure ??= Error("Demuxed packet inspector could not start"); lifetime.kill(); });
    child.once("close", async (code, signal) => {
      try {
        await lifetime.closed;
        if (!failure && pending) consume(pending);
        if (!failure && unexpectedMediaDiagnostics(stderr)) failure = Error("Demuxed packet inspection emitted diagnostics");
        if (failure || signal || code !== 0 || pendingSize !== null || packets === 0) {
          throw failure || Error("Demuxed packet inspection incomplete");
        }
        resolve({ packets, sha256: digest.digest("hex") });
      } catch (error) { reject(withDiagnostic(error, stderr)); }
      finally { cancelLimit(); }
    });
  }));
}

async function compareDemuxedPacketPayloads(sourceFile, sourceIndex, candidateFile, candidateIndex, ffprobePath) {
  const [before, after] = await Promise.all([
    readDemuxedPacketHashes(ffprobePath, sourceFile, sourceIndex),
    readDemuxedPacketHashes(ffprobePath, candidateFile, candidateIndex),
  ]);
  if (before.packets !== after.packets) throw Error("Encoded packet count changed");
  if (before.sha256 !== after.sha256) throw Error("Encoded packet payload changed");
  return { packets: before.packets };
}

const COMPARE_STREAM_CONCURRENCY = 2;

async function verifyCopiedAudio({
  sourceFile,
  candidateFile,
  sourceStreams,
  candidateStreams,
  audioMap,
  ffmpegPath,
  ffprobePath = null,
  directory = null,
  evidenceCache = null,
  allowPacketCopyFastPath = false,
}) {
  const original = sourceStreams.filter(stream => stream.type === "audio");
  const candidate = candidateStreams.filter(stream => stream.type === "audio");
  const selected = audioMap.filter(value => value.compareSamples);
  const results = new Array(selected.length);
  let cursor = 0;
  const verifyOne = async map => {
    const evidence = { map_id: map.id, status: "held", errors: [] };
    try {
      const before = original[map.sourceIndex], after = candidate[map.candidateIndex];
      if (!before || !after || Number(before.channels) !== Number(after.channels)
          || Number(before.sample_rate) !== Number(after.sample_rate)) throw Error("Copied audio native channels/rate changed");
      // For untouched stream copies with matching codec/channels/rate, bit-identical
      // encoded packets mathematically imply identical decoded PCM while avoiding
      // multi-minute full-movie f64le software decodes. Fall back to full PCM decode
      // whenever container framing differs.
      if (allowPacketCopyFastPath && before.codec_name && before.codec_name === after.codec_name && directory) {
        try {
          const copied = comparePacketPayloads(
            framehash(sourceFile, `0:a:${map.sourceIndex}`, "copy", ffmpegPath, directory, null, evidenceCache),
            framehash(candidateFile, `0:a:${map.candidateIndex}`, "copy", ffmpegPath, directory, null, evidenceCache),
          );
          if (Number.isSafeInteger(copied.packets) && copied.packets >= 1) {
            evidence.packetCopyFallback = true;
            evidence.packets = copied.packets;
            evidence.status = "pass";
            return evidence;
          }
        } catch {
          // Container framing or packetization differed; verify via decoded PCM below.
        }
      }
      const format = [nativePcmFormat(before), nativePcmFormat(after)].includes("f64le") ? "f64le" : "f32le";
      const channels = Number(before.channels);
      const [sourceOutcome, candOutcome] = await Promise.allSettled([
        decodedFingerprint(ffmpegPath, sourceFile, map.sourceIndex, format, channels),
        decodedFingerprint(ffmpegPath, candidateFile, map.candidateIndex, format, channels),
      ]);
      if (sourceOutcome.status === "rejected" && before.codec_name === after.codec_name && directory
          && /Copied audio decoder emitted diagnostics|Copied audio decode incomplete/.test(sourceOutcome.reason?.message || "")) {
        let copied;
        try {
          copied = comparePacketPayloads(
            framehash(sourceFile, `0:a:${map.sourceIndex}`, "copy", ffmpegPath, directory, null, evidenceCache),
            framehash(candidateFile, `0:a:${map.candidateIndex}`, "copy", ffmpegPath, directory, null, evidenceCache));
        } catch (error) {
          if (!ffprobePath || !/Non-monotonic DTS/i.test(error?.message || "")) throw error;
          copied = await compareDemuxedPacketPayloads(sourceFile, map.sourceIndex, candidateFile, map.candidateIndex, ffprobePath);
        }
        evidence.packetCopyFallback = true;
        evidence.packets = copied.packets;
        evidence.status = "pass";
        return evidence;
      }
      if (sourceOutcome.status === "rejected") throw sourceOutcome.reason;
      if (candOutcome.status === "rejected") throw candOutcome.reason;
      evidence.source = sourceOutcome.value;
      evidence.candidate = candOutcome.value;
      const tail = evidence.candidate.bytes - evidence.source.bytes;
      const maximumTail = before.codec_name === after.codec_name
        ? Number(DECODER_TRIMMED_PACKET_SAMPLES.get(before.codec_name) ?? 0n) * channels * pcmBytes(format) : 0;
      if (tail > 0 && tail < maximumTail && isMatroskaToMoviePromotion(sourceFile, candidateFile, ffprobePath)) {
        // Every original sample must be there, in place, out of the very same packets: then what
        // follows is the last packet's own padding. Side data is where Matroska states its trim.
        assert.ok(directory, "Copied audio decoded samples changed");
        try {
          comparePacketPayloads(
            framehash(sourceFile, `0:a:${map.sourceIndex}`, "copy", ffmpegPath, directory, null, evidenceCache),
            framehash(candidateFile, `0:a:${map.candidateIndex}`, "copy", ffmpegPath, directory, null, evidenceCache),
            { sideData: false });
        } catch (error) {
          // Source MKVs with backward/non-monotonic DTS fail FFmpeg's framehash copy muxer
          // even when every packet and decoded sample matches. Verify packet hashes directly
          // from the demuxer when ffprobe is available, and always require exact decoded PCM prefix.
          if (!ffprobePath || !/Non-monotonic DTS/i.test(error?.message || "")) throw error;
          await compareDemuxedPacketPayloads(sourceFile, map.sourceIndex, candidateFile, map.candidateIndex, ffprobePath);
          evidence.nonMonotonicSourceDts = true;
        }
        evidence.tailBytes = tail;
        evidence.candidate = await decodedFingerprint(ffmpegPath, candidateFile, map.candidateIndex, format, channels, evidence.source.bytes);
      }
      if (evidence.source.bytes !== evidence.candidate.bytes || evidence.source.sha256 !== evidence.candidate.sha256) {
        throw Error("Copied audio decoded samples changed");
      }
      evidence.status = "pass";
    } catch (error) { evidence.errors.push(error.message); }
    return evidence;
  };
  await Promise.all(Array.from({ length: Math.min(COMPARE_STREAM_CONCURRENCY, selected.length) }, async () => {
    while (cursor < selected.length) {
      const index = cursor++;
      results[index] = await verifyOne(selected[index]);
    }
  }));
  return results;
}

module.exports = { verifyCopiedAudio };
