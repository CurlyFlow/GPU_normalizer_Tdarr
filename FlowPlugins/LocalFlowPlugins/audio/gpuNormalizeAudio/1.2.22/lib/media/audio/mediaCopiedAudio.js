"use strict";

const assert = require("node:assert/strict");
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
        const copied = comparePacketPayloads(
          framehash(sourceFile, `0:a:${map.sourceIndex}`, "copy", ffmpegPath, directory, null, evidenceCache),
          framehash(candidateFile, `0:a:${map.candidateIndex}`, "copy", ffmpegPath, directory, null, evidenceCache));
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
        comparePacketPayloads(
          framehash(sourceFile, `0:a:${map.sourceIndex}`, "copy", ffmpegPath, directory, null, evidenceCache),
          framehash(candidateFile, `0:a:${map.candidateIndex}`, "copy", ffmpegPath, directory, null, evidenceCache),
          { sideData: false });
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
