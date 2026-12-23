"use strict";

const { spawn } = require("node:child_process");
const { nativePcmFormat, PcmFingerprint } = require("../evidence/mediaPcmEvidence");
const { framehash } = require("../evidence/mediaFrameEvidence");
const { comparePacketPayloads } = require("../clock/mediaClockEvidence");
const { unexpectedMediaDiagnostics } = require("../evidence/mediaSourceProbe");
const { ownProcessLifetime } = require("../../ownedProcessLifetime");

function decodedFingerprint(executable, file, index, format, channels) {
  return new Promise((resolve, reject) => {
    const fingerprint = new PcmFingerprint(format);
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
    const deadline = setTimeout(() => stop(Error("Copied audio decode deadline exceeded")), 900000);
    child.stdout.on("data", chunk => {
      if (failure) return;
      try { fingerprint.update(chunk); } catch (error) { stop(error); }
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
      } catch (error) { reject(error); }
      finally { clearTimeout(deadline); }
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
