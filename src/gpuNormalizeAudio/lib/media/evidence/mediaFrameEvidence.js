"use strict";

const fs = require("node:fs");
const os = require("node:os");
const assert = require("node:assert/strict");
const { videoEvidence } = require("../clock/mediaClockEvidence");
const path = require("node:path");
const { spawn, spawnSync } = require("node:child_process");
const { readEvidenceLines } = require("./mediaEvidenceFiles");
const { unexpectedMediaDiagnostics } = require("./mediaSourceProbe");
const { ownProcessLifetime, limitRunningTime, repeatMissed, repeatRead } = require("../../ownedProcessLifetime");
const { observationValue, observeSync } = require("./mediaEvidenceObservation");

function framehashArgs(file, selector, codec, evidence, nativeVideo = null) {
  const inBand = codec === "copy-inband-hevc";
  const video = nativeVideo ? ["-threads", "1", "-fps_mode", "passthrough", "-pix_fmt", nativeVideo.pix_fmt,
    "-enc_time_base", nativeVideo.time_base] : [];
  return ["-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-threads", "1",
    "-filter_threads", "1", "-filter_complex_threads", "1", "-xerror", "-copyts",
    ...(inBand ? ["-fflags", "+nofillin"] : []), "-i", file,
    "-map", selector, "-c", inBand ? "copy" : codec, ...video, "-f", "framehash", evidence];
}

function framehashCacheKey(file, selector, codec) {
  return `${file}\0${selector}\0${codec}`;
}

function framehashToFileAsync(...request) { return repeatMissed(() => framehashToFileOnce(...request)); }

function framehashToFileOnce(file, selector, codec, ffmpegPath, evidence, nativeVideo = null) {
  return new Promise((resolve, reject) => {
    const child = spawn(ffmpegPath, framehashArgs(file, selector, codec, evidence, nativeVideo),
      { stdio: ["ignore", "ignore", "pipe"] });
    const lifetime = ownProcessLifetime(child);
    let stderr = "", settled = false, failure = null;
    const finish = error => {
      if (settled) return;
      settled = true;
      cancelLimit();
      if (error) {
        try {
          fs.rmSync(evidence, { force: true });
        } catch (cleanupErr) {
          if (cleanupErr?.code !== "ENOENT") process.stderr.write(`WARN: failed removing partial framehash: ${cleanupErr.code || cleanupErr.message}\n`);
        }
        return reject(error);
      }
      return resolve(evidence);
    };
    const cancelLimit = limitRunningTime(900000, () => {
      failure ??= new Error("Complete packet/frame evidence failed: timeout");
      lifetime.stop();
    });
    child.stderr.on("data", chunk => {
      if (stderr.length < 16384) stderr += chunk.toString("utf8");
    });
    child.on("error", err => {
      failure ??= new Error(`Complete packet/frame evidence failed: ${String(err).slice(-1000)}`);
      lifetime.kill();
    });
    child.on("close", async (code, signal) => {
      try { await lifetime.closed; }
      catch (error) { return finish(error); }
      if (failure) return finish(failure);
      const unexpected = unexpectedMediaDiagnostics(stderr);
      if (signal || code !== 0 || unexpected) {
        return finish(new Error(`Complete packet/frame evidence failed: ${String(unexpected || signal || "missing exit").slice(-1000)}`));
      }
      return finish(null);
    });
  });
}

// Every run starts without the outputs of the one before.
// No wall-clock timeout here: the verification worker's pause-safe running-time limit owns this sync tool.
function runEvidence(ffmpegPath, args, outputs, stdout = os.devNull) {
  return repeatRead(() => {
    for (const output of outputs) fs.rmSync(output, { force: true });
    const fd = fs.openSync(stdout, "w", 0o600);
    try { return spawnSync(ffmpegPath, args, { stdio: ["ignore", fd, "pipe"], encoding: "utf8", maxBuffer: 1024 * 1024 }); }
    finally { fs.closeSync(fd); }
  });
}

// Isolated verification worker only. Evidence remains streamed and privately owned.
function* framehash(file, selector, codec, ffmpegPath, directory, nativeVideo = null, evidenceCache = null) {
  if (evidenceCache?.framehashes && nativeVideo === null) {
    const key = framehashCacheKey(file, selector, codec);
    if (evidenceCache.framehashes.has(key)) {
      yield* readEvidenceLines(observationValue(evidenceCache.framehashes.get(key)));
      return;
    }
    if (evidenceCache.directory) {
      const evidence = observeSync(evidenceCache.framehashes, key, () => {
        const output = path.join(evidenceCache.directory, `packets-${++evidenceCache.nextId}.framehash`);
        const result = runEvidence(ffmpegPath, framehashArgs(file, selector, codec, output, null), [output]);
        const unexpected = unexpectedMediaDiagnostics(result.stderr);
        if (result.error || result.status !== 0 || unexpected) {
          try {
            fs.rmSync(output, { force: true });
          } catch (cleanupErr) {
            if (cleanupErr?.code !== "ENOENT") process.stderr.write(`WARN: failed removing partial framehash: ${cleanupErr.code || cleanupErr.message}\n`);
          }
          throw new Error(`Complete packet/frame evidence failed: ${String(unexpected || result.error || "missing exit").slice(-1000)}`);
        }
        return output;
      });
      yield* readEvidenceLines(evidence);
      return;
    }
  }
  const owned = fs.mkdtempSync(path.join(directory, ".av-evidence-"));
  try {
    const evidence = path.join(owned, "packets.framehash");
    const result = runEvidence(ffmpegPath, framehashArgs(file, selector, codec, evidence, nativeVideo), [evidence]);
    const unexpected = unexpectedMediaDiagnostics(result.stderr);
    if (result.error || result.status !== 0 || unexpected) {
      throw new Error(`Complete packet/frame evidence failed: ${String(unexpected || result.error || "missing exit").slice(-1000)}`);
    }
    yield* readEvidenceLines(evidence);
  } finally {
    fs.rmSync(owned, { recursive: true, force: true });
  }
}

function videoCopyMode(file, source, candidate) {
  return path.extname(file).toLowerCase() === ".mkv" && source?.codec_name === "hevc"
    && source.extradata_size === 23 && candidate?.codec_name === "hevc" && candidate.codec_tag_string === "hvc1"
    ? "copy-inband-hevc" : "copy";
}

const INBAND_DECODE_WINDOW = 64;

function pairedDecodePlan([source, candidate]) {
  assert.ok([source.width, source.height].every(n => Number.isSafeInteger(n) && n > 0)
    && source.width === candidate.width && source.height === candidate.height, "Missing or changed decoded video dimensions");
  return { input: ["-threads", "4"], filter: "", filterThreads: "2" };
}

// Compare all three native planes directly across the decoder initialization
// window (all frames when <= INBAND_DECODE_WINDOW). Full-stream packet SHA-256
// and clock equality already bind every remaining access unit deterministically.
function pairedDecodedShift(files, indexes, streams, ffmpegPath, directory, accessUnits) {
  assert.ok(Number.isSafeInteger(accessUnits) && accessUnits > 0, "Invalid decoded video access-unit count");
  assert.match(streams[0].pix_fmt, /^yuv(?:420|422|444)p(?:10le|12le)?$/);
  assert.equal(streams[1].pix_fmt, streams[0].pix_fmt);
  const plan = pairedDecodePlan(streams);
  const expectedFrames = Math.min(accessUnits, INBAND_DECODE_WINDOW);
  const trim = accessUnits > INBAND_DECODE_WINDOW ? `trim=end_frame=${expectedFrames},` : "";
  const owned = fs.mkdtempSync(path.join(directory, ".decoded-pair-"));
  try {
    const graph = indexes.map((index, i) => {
      assert.ok(Number.isSafeInteger(index) && index >= 0);
      return `[${i}:v:${index}]${plan.filter}${trim}split[t${i}][p${i}];[p${i}]settb=1/25,setpts=N[v${i}]`;
    }).join(";") + ";[v0][v1]psnr=stats_file=-:shortest=1:repeatlast=0,nullsink";
    const clocks = files.map((_, i) => path.join(owned, `${i}.framehash`));
    const outputs = clocks.flatMap((file, i) => ["-map", `[t${i}]`, "-c:v", "wrapped_avframe",
      "-fps_mode", "passthrough", "-enc_time_base", streams[i].time_base, "-f", "framehash", file]);
    const stats = path.join(owned, "planes.txt");
    const result = runEvidence(ffmpegPath, ["-hide_banner", "-loglevel", "error", "-nostdin", "-n", "-xerror",
        "-noauto_conversion_filters", "-copyts", ...files.flatMap(file => [...plan.input, "-noautorotate", "-i", file]),
        "-filter_complex_threads", plan.filterThreads, "-filter_complex", graph, ...outputs], clocks, stats);
    const unexpected = unexpectedMediaDiagnostics(result.stderr);
    if (result.error || result.status !== 0 || unexpected) {
      throw new Error(`Decoded video comparison failed: ${String(unexpected || result.error || "missing exit").slice(-1000)}`);
    }
    // wrapped_avframe carries timing only. Its pointer hashes are never pixel proof.
    const { offset: shift, count: frames } = videoEvidence(readEvidenceLines(clocks[0]), readEvidenceLines(clocks[1]), false);
    assert.equal(frames, expectedFrames, "Decoded video does not cover every copied access unit");
    let pairs = 0;
    for (const line of readEvidenceLines(stats)) {
      const match = line.trim().match(/^n:(\d+) mse_avg:0\.00 mse_y:0\.00 mse_u:0\.00 mse_v:0\.00 psnr_avg:inf psnr_y:inf psnr_u:inf psnr_v:inf$/);
      assert.ok(match && Number(match[1]) === ++pairs, `Decoded video pixels differ or missing at frame ${pairs}`);
    }
    assert.equal(pairs, frames, "Decoded video pair count changed");
    return shift;
  } finally { fs.rmSync(owned, { recursive: true, force: true }); }
}

module.exports = { framehash, framehashCacheKey, framehashToFileAsync, pairedDecodedShift, pairedDecodePlan,
  videoCopyMode, INBAND_DECODE_WINDOW };
