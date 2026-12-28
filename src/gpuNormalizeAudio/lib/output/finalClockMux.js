"use strict";

const { spawn } = require("node:child_process");
const fs = require("node:fs");
const path = require("node:path");
const { runtimeBin } = require("../pluginPaths");
const { AAC_MOVIE_TIMESCALE, isMovieContainer } = require("./movieClockMath");
const { pushOutputAudioMetadata } = require("./outputAudioSpecs");
const { fileExists } = require("../media/evidence/mediaDigestCore");
const { mediaTools } = require("../media/evidence/mediaTools");
const { decoderIdentity } = require("../media/evidence/mediaEvidenceTools");
const { inspectMedia, inspectStreams } = require("../media/evidence/mediaSourceProbe");
const { probeAudioTimelineAsync } = require("../media/audio/mediaNativeAudioClock");
const { audioPresentation } = require("../media/audio/mediaAudioWindow");
const { planAacClock, encodeClockPlan } = require("../audio/audioClockPlan");
const { sourceClockTickForPreparation } = require("../pipeline/pipelinePreparationMap");
const { snapshotCarrier } = require("../media/container/mediaTransportCarrier");
const { ownProcessLifetime, limitRunningTime, missedInput, repeatMissed } = require("../ownedProcessLifetime");

function runProcessAsync(executable, argv, timeoutMs = 900000) {
  return new Promise((resolve, reject) => {
    const child = spawn(executable, argv, { stdio: ["ignore", "pipe", "pipe"] });
    const lifetime = ownProcessLifetime(child);
    let stdout = "", stderr = "", failure = null;
    const stop = error => { failure ??= error; lifetime.stop(); };
    const cancelLimit = limitRunningTime(timeoutMs, () => {
      stop(new Error(`${path.basename(executable)} timed out`));
    });
    child.stdout.on("data", chunk => { stdout += chunk.toString("utf8", 0, 4096).slice(0, 4096 - stdout.length); });
    child.stderr.on("data", chunk => { stderr += chunk.toString("utf8", 0, 4096).slice(0, 4096 - stderr.length); });
    child.stdout.on("error", stop);
    child.stderr.on("error", stop);
    child.on("error", err => {
      failure ??= err;
      lifetime.kill();
    });
    child.on("close", async (code, signal) => {
      try { await lifetime.closed; } catch (error) { failure ??= error; }
      cancelLimit();
      if (failure) return reject(failure);
      resolve({ code, signal, stdout, stderr });
    });
  });
}

// Every started probe owns this shared scratch until settlement, even on failure.
async function awaitMuxObservations(tasks) {
  const results = await Promise.allSettled(tasks);
  const failure = results.find(result => result.status === "rejected");
  if (failure) throw failure.reason;
  return results.map(result => result.value);
}

function buildAudioBundleArgs(audioSpecs, inputStreams, bundlePath) {
  const args = ["-hide_banner", "-loglevel", "error", "-nostats", "-nostdin", "-y"];
  for (const spec of audioSpecs) args.push("-i", spec.plan.normalizedAudio);
  audioSpecs.forEach((_, idx) => args.push("-map", `${idx}:a:0`));
  args.push("-c:a", "copy");
  pushOutputAudioMetadata(args, audioSpecs, inputStreams, "mp4");
  args.push("-movie_timescale", String(AAC_MOVIE_TIMESCALE), bundlePath);
  return args;
}

function timelineNeedsClockMux(timeline) {
  return timeline.segments.length > 1 || timeline.segments[0].start.numerator !== 0n;
}

async function tryDirectClockFinalMux({
  args,
  container,
  inputFile,
  inputStreams,
  audioSpecs,
  tmpOutputFilePath,
}) {
  if (process.env.LOUDNORM_GPU_DIRECT_CLOCK_MUX === "0") return { used: false };
  if (!inputFile || !isMovieContainer(container) || !fileExists(inputFile)) return { used: false };
  if (!Array.isArray(audioSpecs) || audioSpecs.length === 0
      || !audioSpecs.every(spec => spec.kind === "normalizedFile" && spec.plan?.normalizedAudio)) {
    return { used: false };
  }
  const carrierPath = runtimeBin("audio_clock_mux");
  if (!fs.existsSync(carrierPath)) return { used: false };

  const startedAt = Date.now();
  const tools = mediaTools(args);
  const decoder = decoderIdentity(tools.ffmpeg);
  const prober = decoderIdentity(tools.ffprobe);
  const ffmpegExec = (decoder.native || decoder).executable;
  const ffprobeExec = (prober.native || prober).executable;
  const sourceTickRaw = sourceClockTickForPreparation(args, ffprobeExec);
  const sourceTick = sourceTickRaw
    ? { numerator: BigInt(sourceTickRaw.numerator), denominator: BigInt(sourceTickRaw.denominator) } : null;

  const workDir = fs.mkdtempSync(path.join(path.dirname(tmpOutputFilePath), ".clock-final-mux-"));
  try {
    const sourceInfo = inspectMedia(inputFile, ffprobeExec);
    const formatNames = String(sourceInfo.format?.format_name || "").split(",");
    if (!formatNames.includes("mov")) return { used: false };
    if ((sourceInfo.streams || []).some(stream => Number(stream.disposition?.attached_pic) === 1)) {
      return { used: false };
    }
    const sourceStreams = inspectStreams(inputFile, ffprobeExec);
    const sourceAudio = sourceStreams.filter(stream => stream.type === "audio");
    const uniqueSourceIndices = [...new Set(audioSpecs.map(spec => spec.plan.sourceAudioIdx))];
    if (uniqueSourceIndices.some(idx => !sourceAudio[idx])) return { used: false };

    const bundlePath = path.join(workDir, "audio-bundle.mp4");
    const probeSourceTask = awaitMuxObservations(uniqueSourceIndices.map(async idx => {
      const timeline = await probeAudioTimelineAsync(inputFile, idx, sourceAudio[idx], ffprobeExec, workDir, sourceTick);
      return [idx, timeline];
    }));
    const buildAndProbeBundleTask = (async () => {
      const bundleArgs = buildAudioBundleArgs(audioSpecs, inputStreams, bundlePath);
      const bundleRes = await repeatMissed(() => runProcessAsync(ffmpegExec, bundleArgs), result => result.code !== 0 && missedInput(result.stderr));
      if (bundleRes.signal || bundleRes.code !== 0) {
        throw new Error(`Audio bundle mux failed: ${bundleRes.stderr.trim()}`);
      }
      const bundleStreams = inspectStreams(bundlePath, ffprobeExec);
      const bundleAudio = bundleStreams.filter(stream => stream.type === "audio");
      if (bundleAudio.length !== audioSpecs.length || bundleAudio.some(stream => stream.codec_name !== "aac")) {
        throw new Error("Audio bundle did not produce complete AAC streams");
      }
      const presentation = audioPresentation(bundlePath);
      if (presentation.tracks.length !== bundleAudio.length) {
        throw new Error("Audio bundle presentation track count mismatch");
      }
      const timelines = await awaitMuxObservations(bundleAudio.map(async (stream, idx) =>
        await probeAudioTimelineAsync(bundlePath, idx, stream, ffprobeExec, workDir, null)));
      return { presentation, timelines };
    })();

    const [sourceEntries, bundle] = await awaitMuxObservations([probeSourceTask, buildAndProbeBundleTask]);
    const sourceTimelines = new Map(sourceEntries);
    const exactIntegerLengthMatch = audioSpecs.every((spec, idx) => {
      const src = sourceTimelines.get(spec.plan.sourceAudioIdx);
      const cand = bundle.timelines[idx];
      return src && cand && cand.samples * BigInt(src.rate) === src.samples * BigInt(cand.rate);
    });
    if (!exactIntegerLengthMatch && ![...sourceTimelines.values()].some(timelineNeedsClockMux)) {
      return { used: false };
    }

    const zeroOffset = { numerator: 0n, denominator: 1n };
    const plans = audioSpecs.map((spec, idx) => {
      const sourceTimeline = sourceTimelines.get(spec.plan.sourceAudioIdx);
      const candTimeline = bundle.timelines[idx];
      const window = bundle.presentation.tracks[idx];
      return {
        streamIndex: idx,
        plan: planAacClock(sourceTimeline, candTimeline, zeroOffset),
        durationRuns: window.durationRuns,
        declaredEnd: window.declaredEnd,
      };
    });

    const planPath = path.join(workDir, "clock.txt");
    fs.writeFileSync(planPath, encodeClockPlan(plans), { flag: "wx", mode: 0o600 });
    fs.rmSync(tmpOutputFilePath, { force: true });
    const carrier = snapshotCarrier(workDir);
    const muxRes = await runProcessAsync(carrier.snapshot.file, ["--mux-audio", bundlePath, inputFile, tmpOutputFilePath, planPath]);
    if (muxRes.signal || muxRes.code !== 0 || muxRes.stdout) {
      fs.rmSync(tmpOutputFilePath, { force: true });
      return { used: false, reason: muxRes.stderr.trim() || `exit ${muxRes.code}` };
    }
    return { used: true, wallSec: (Date.now() - startedAt) / 1000 };
  } catch (err) {
    fs.rmSync(tmpOutputFilePath, { force: true });
    return { used: false, reason: String(err?.message || err).slice(0, 200) };
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
}

module.exports = {
  tryDirectClockFinalMux,
  timelineNeedsClockMux,
};
