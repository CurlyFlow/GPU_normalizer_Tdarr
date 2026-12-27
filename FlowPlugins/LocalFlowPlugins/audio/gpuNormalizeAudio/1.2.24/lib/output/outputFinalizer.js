"use strict";

const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const {
  ffmpegProgressFraction,
  logProfileStage,
  q,
} = require("../common");
const {
  buildOutputProbeCommand,
  parseOutputProbe,
  validateOutputStreams,
} = require("./outputValidation");
const { verifyAudioOutputClock } = require("../audio/audioOutputClock");
const { observeAudioOutputValues, verifyAudioOutputValues } = require("../audio/audioOutputValues");
const { bindAudioHandoff } = require("../media/audio/mediaAudioHandoff");
const { transportAudioOutput } = require("../audio/audioOutputTransport");
const { maybeRetainNormalizedEofContext } = require("../media/audio/mediaAudioEofContext");
const { gainSkippedStereoCommand } = require("../audio/audioGainPolicy");
const { tryDirectClockFinalMux } = require("./finalClockMux");
const { isEmbeddedTextSubtitle, isMovieContainer } = require("./outputAudioSpecs");
const { computeMkvNormalizedInputOffsets } = require("./mkvMuxOffsets");
const { buildMp4LeadingChapterMetadata, ensureMp4Av1DoviBoxes } = require("../media/container/mediaIsoCarriers");
const { isMp4Container } = require("../audio/audioChannelHelpers");
const { fileExists } = require("../media/evidence/mediaDigestCore");
const { inspectMedia } = require("../media/evidence/mediaSourceProbe");
const { detectCp1252SubtitleStreams } = require("../media/evidence/mediaSubtitleEvidence");
const { mediaTools } = require("../media/evidence/mediaTools");

function hasMediaPipelineContext(args) {
  return Boolean(
    args?.variables?.mediaPipeline
    || args?.variables?.mediaPipelinePreparation
    || args?.variables?.mediaPipelinePreparationEvidence,
  );
}

function externalVerifyDeferred(args) {
  return !hasMediaPipelineContext(args) && process.env.LOUDNORM_GPU_DEFER_EXTERNAL_VERIFY === "1";
}

function stripGeneratedMp4ChapterCarrier(rawOutput, expectedStreams, actualStreams, container, allowGeneratedChapterCarrier) {
  if (!allowGeneratedChapterCarrier || !isMp4Container(container)) return actualStreams;
  if (expectedStreams.some((stream) => stream.type === "data")) return actualStreams;
  const last = actualStreams.at(-1);
  if (!last || last.codec_type !== "data" || last.codec_name !== "bin_data") return actualStreams;
  const chapterLine = new RegExp(
    `^\\s*Stream #0:${last.index}(?:\\[[^\\]]+\\])?(?:\\([^)]+\\))?.*?:\\s+Data:\\s*bin_data\\s*\\(text\\s*/`,
    "m",
  );
  return chapterLine.test(String(rawOutput || "")) ? actualStreams.slice(0, -1) : actualStreams;
}

async function publishOutputPackage({
  args,
  container = "",
  ffmpegPath,
  outputContract,
  audioSpecs,
  pluginStartedAt,
  tmpOutputFilePath,
  outputFilePath,
  cleanupAll,
  publishLabel = "publish GPU normalize output",
  resultMessage,
  runChecked,
  observeValues,
  verifyValues,
  transportAudio,
  retainEofContext,
  directClockUsed = false,
  requireCpuAudit = false,
  allowGeneratedChapterCarrier = false,
  verifyLabel = "validate GPU normalize output streams",
}) {
  const transaction = {
    cleanup: "pending",
    outputFilePath,
    publish: "pending",
    state: "verify_tmp",
    tmpOutputFilePath,
    verifyTmp: "pending",
  };
  const verifyRes = await runChecked(buildOutputProbeCommand({
    ffmpegPath,
    outputPath: tmpOutputFilePath,
  }), { label: verifyLabel });
  validateOutputStreams(
    outputContract,
    stripGeneratedMp4ChapterCarrier(verifyRes.output, outputContract, parseOutputProbe(verifyRes.output), container, allowGeneratedChapterCarrier),
  );
  const deferVerify = externalVerifyDeferred(args);
  const wrapped = hasMediaPipelineContext(args);
  const strictCpuAudit = args?.variables?.mediaPipelineCpuValueAudit === true
    || (wrapped && args?.variables?.mediaPipelineCpuValueAudit === undefined)
    || process.env.LOUDNORM_GPU_STRICT_CPU_AUDIT === "1";
  const runCpuValueAudit = (wrapped && strictCpuAudit) || (requireCpuAudit && !deferVerify);
  const strictClock = wrapped || requireCpuAudit || process.env.LOUDNORM_GPU_STRICT_CLOCK_TRANSPORT === "1";
  const standaloneIsoClockTransport = !directClockUsed && !wrapped && isMovieContainer(container);
  if (deferVerify) {
    args.jobLog("GPU normalize deferred post-publish verification to external comparator.");
    args.variables = { ...args.variables, gpuNormalizeExternalVerifyDeferred: true };
  }
  const valueBasis = runCpuValueAudit ? await observeValues(args, tmpOutputFilePath, audioSpecs, outputContract) : null;
  const eofContext = (strictClock || standaloneIsoClockTransport)
    ? retainEofContext(args, { valueBasis, audioSpecs, outputContract, candidateFile: tmpOutputFilePath })
    : null;
  const shouldTransportAudio = standaloneIsoClockTransport || (strictClock && (!deferVerify || isMovieContainer(container)));
  if (shouldTransportAudio) {
    const transported = await transportAudio(args, tmpOutputFilePath, audioSpecs, outputContract, eofContext);
    if (transported !== tmpOutputFilePath) {
      tmpOutputFilePath = transported;
      transaction.tmpOutputFilePath = transported;
      const transportProbe = await runChecked(buildOutputProbeCommand({ ffmpegPath, outputPath: transported }),
        { label: "validate transported package streams" });
      validateOutputStreams(
        outputContract,
        stripGeneratedMp4ChapterCarrier(transportProbe.output, outputContract, parseOutputProbe(transportProbe.output), container, allowGeneratedChapterCarrier),
      );
    }
  }
  if (!deferVerify) {
    if (strictClock) await verifyAudioOutputClock(args, tmpOutputFilePath, audioSpecs, outputContract, eofContext);
    if (runCpuValueAudit) await verifyValues(args, tmpOutputFilePath, audioSpecs, outputContract, valueBasis);
  }
  transaction.verifyTmp = "done";
  transaction.state = "publish";
  logProfileStage(args, { scope: "plugin", name: "verify_output", wall_sec: verifyRes.wallSec });
  const publishRes = await runChecked(`mv -f ${q(tmpOutputFilePath)} ${q(outputFilePath)}`, { label: publishLabel });
  if (!deferVerify) {
    if (strictClock) {
      bindAudioHandoff(args, tmpOutputFilePath, outputFilePath, { audioSpecs, outputContract });
    } else {
      args.variables = {
        ...args.variables,
        gpuNormalizeAudioHandoff: {
          schema: "media-audio-handoff.sanity.v1",
          status: "pass",
          source: { file: args.inputFileObj?._id },
          candidate: { file: outputFilePath },
        },
      };
    }
  }
  transaction.publish = "done";
  transaction.state = "cleanup";
  logProfileStage(args, { scope: "plugin", name: "publish_output", wall_sec: publishRes.wallSec });
  try {
    const cleanupFinalRes = await runChecked(cleanupAll, { label: "cleanup GPU normalize intermediates" });
    // A cache move during the rename leaves a second copy under the old name.
    fs.rmSync(tmpOutputFilePath, { force: true });
    transaction.cleanup = "done";
    logProfileStage(args, { scope: "plugin", name: "cleanup", wall_sec: cleanupFinalRes.wallSec });
  } catch (err) {
    transaction.cleanup = "failed";
    args.jobLog(`GPU normalize cleanup after publish failed; output already published: ${err.message || err}`);
  }
  transaction.state = "complete";
  logProfileStage(args, { scope: "plugin", name: "whole_plugin", wall_sec: (Date.now() - pluginStartedAt) / 1000 });
  args.jobLog(resultMessage);
  if (typeof args.updateWorker === "function") args.updateWorker({ percentage: 100, ETA: "0:00:00" });
  return { outputFileObj: { _id: outputFilePath }, outputNumber: 1, variables: args.variables };
}

function createOutputFinalizer({ model, runtimeContext, observeValues = observeAudioOutputValues, verifyValues = verifyAudioOutputValues,
  transportAudio = transportAudioOutput, retainEofContext = maybeRetainNormalizedEofContext, requireCpuAudit = false }) {
  const { args, pluginStartedAt } = model.core;
  const {
    durationSeconds,
    container: packageContainer,
    inputContainer: configuredInputContainer,
    audioCompatibilityContainer,
    tmpOutputFilePath,
    outputFilePath,
  } = model.runtimeConfig.outputPathConfig;
  const container = packageContainer || audioCompatibilityContainer;
  const inputContainer = configuredInputContainer
    || path.extname(String(args.inputFileObj?._id || "")).slice(1).toLowerCase();
  const promoteMkvToMp4 = isMovieContainer(container)
    && String(inputContainer || "").replace(/^\./, "").trim().toLowerCase() === "mkv";
  const {
    buildMux, cleanupAll, finalAudioSpecs,
    audioPlans, skippedAudioPlans, removedAudioPlans = [], finalOutputContract, updateProgress,
  } = model.planSetup;
  const { runChecked } = runtimeContext;
  const gainSkipped = new Map();
  const skipNormalization = async (plan, reason) => {
    if (!audioPlans.includes(plan)) throw Error("Gain outcome belongs to an unknown audio plan");
    if (gainSkipped.has(plan.idx)) return await gainSkipped.get(plan.idx);
    const task = (async () => {
      args.jobLog(`GPU Normalize Audio: gain gate exceeded (${reason}); retaining only audio stream ${plan.sourceIdx}${plan.stereoFallback ? " as requested stereo without normalization" : " unchanged"}.`);
      if (plan.stereoFallback) await runChecked(gainSkippedStereoCommand(args, plan,
        model.runtimeConfig.audioConfig.audioBitrate), { label: "encode gain-skipped stereo without normalization" });
    })();
    gainSkipped.set(plan.idx, task);
    return await task;
  };
  const finalizeOutput = async ({ completedWork, muxWork, directMuxCompleted }) => {
    const resolved = gainSkipped.size ? model.planSetup.finalOutputFor(new Set(gainSkipped.keys()))
      : { buildMux, audioSpecs: finalAudioSpecs, outputContract: finalOutputContract };
    if (directMuxCompleted && gainSkipped.size) throw Error("Direct mux cannot publish changed gain outcomes");
    if (directMuxCompleted && promoteMkvToMp4) throw Error("Direct mux cannot perform MKV to MP4 promotion");
    let directClockUsed = false;
    let allowGeneratedChapterCarrier = false;
    if (directMuxCompleted) {
      logProfileStage(args, { scope: "plugin", name: "final_mux", wall_sec: 0, direct_paired: 1 });
    } else {
      const directClock = await tryDirectClockFinalMux({
        args,
        container,
        inputFile: args.inputFileObj?._id,
        inputStreams: args.inputFileObj?.ffProbeData?.streams || [],
        audioSpecs: resolved.audioSpecs,
        tmpOutputFilePath,
      });
      if (directClock.used) {
        directClockUsed = true;
        updateProgress(completedWork + muxWork);
        logProfileStage(args, { scope: "plugin", name: "final_mux", wall_sec: directClock.wallSec, direct_clock_mux: 1 });
      } else {
        if (directClock.reason && args.inputs?.debugLogging) {
          args.jobLog(`GPU normalize direct clock mux skipped (${directClock.reason}); using standard final mux.`);
        }
        const mkvOffsets = computeMkvNormalizedInputOffsets({
          args,
          container,
          inputFile: args.inputFileObj?._id,
          audioSpecs: resolved.audioSpecs,
        });
        const inputStreams = args.inputFileObj?.ffProbeData?.streams || [];
        const inputFile = args.inputFileObj?._id;
        let sourceMedia = null;
        let chapterMetaPath = null;
        try {
          if (promoteMkvToMp4 && inputFile && fileExists(inputFile)) {
            sourceMedia = inspectMedia(inputFile, mediaTools(args).ffprobe);
            allowGeneratedChapterCarrier = Array.isArray(sourceMedia?.chapters) && sourceMedia.chapters.length > 0;
            const chapterMeta = buildMp4LeadingChapterMetadata(sourceMedia);
            if (chapterMeta) {
              chapterMetaPath = path.join(path.dirname(tmpOutputFilePath), `.chapters-${randomUUID()}.ffmeta`);
              fs.writeFileSync(chapterMetaPath, chapterMeta, { mode: 0o600 });
            }
          }
          const textSubs = promoteMkvToMp4 ? inputStreams.filter(isEmbeddedTextSubtitle) : [];
          const cp1252Subtitles = (textSubs.length > 0 && inputFile && fileExists(inputFile))
            ? detectCp1252SubtitleStreams(
              inputFile,
              textSubs.map((stream) => stream.index).filter((idx) => Number.isInteger(idx) && idx >= 0),
              mediaTools(args).ffmpeg,
            )
            : [];
          const muxRes = await runChecked(resolved.buildMux({
            normalizedInputOffsets: mkvOffsets,
            preserveInputTimestamps: mkvOffsets.size > 0,
            ...(cp1252Subtitles.length ? { cp1252Subtitles } : {}),
            ...(chapterMetaPath ? { chapterMetaPath } : {}),
            ...(promoteMkvToMp4 ? { inputFormatStartTime: sourceMedia?.format?.start_time ?? args.inputFileObj?.ffProbeData?.format?.start_time } : {}),
          }), {
            label: "mux normalized audio streams",
            parseLine: (line) => {
              const fraction = ffmpegProgressFraction(line, durationSeconds);
              if (fraction !== null) updateProgress(completedWork + muxWork * fraction);
            },
          });
          logProfileStage(args, { scope: "plugin", name: "final_mux", wall_sec: muxRes.wallSec });
          if (isMovieContainer(container)) {
            ensureMp4Av1DoviBoxes(sourceMedia?.streams || inputStreams, tmpOutputFilePath);
          }
        } finally {
          if (chapterMetaPath) fs.rmSync(chapterMetaPath, { force: true });
        }
      }
    }
    return await publishOutputPackage({
      args,
      container,
      ffmpegPath: args.ffmpegPath,
      outputContract: resolved.outputContract,
      audioSpecs: resolved.audioSpecs,
      pluginStartedAt,
      tmpOutputFilePath,
      outputFilePath,
      cleanupAll,
      resultMessage: `GPU Normalize Audio result: ${audioPlans.length - gainSkipped.size} normalized audio stream(s), ${gainSkipped.size} gain-limited stream(s), ${skippedAudioPlans.length} unselected stream(s), and ${removedAudioPlans.length} removed stream(s).`,
      runChecked,
      observeValues,
      verifyValues,
      transportAudio,
      retainEofContext,
      directClockUsed,
      requireCpuAudit,
      allowGeneratedChapterCarrier,
    });
  };

  return {
    finalizeOutput,
    skipNormalization,
  };
}

module.exports = {
  createOutputFinalizer,
  externalVerifyDeferred,
};
