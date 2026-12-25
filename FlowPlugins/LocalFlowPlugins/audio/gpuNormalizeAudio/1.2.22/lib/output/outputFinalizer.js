"use strict";

const fs = require("node:fs");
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
const { isMovieContainer } = require("./outputAudioSpecs");
const { computeMkvNormalizedInputOffsets } = require("./mkvMuxOffsets");
const { ensureMp4Av1DoviBoxes } = require("../media/container/mediaIsoCarriers");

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
  validateOutputStreams(outputContract, parseOutputProbe(verifyRes.output));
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
      validateOutputStreams(outputContract, parseOutputProbe(transportProbe.output));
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
  const { durationSeconds, container: packageContainer, audioCompatibilityContainer, tmpOutputFilePath, outputFilePath } = model.runtimeConfig.outputPathConfig;
  const container = packageContainer || audioCompatibilityContainer;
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
    let directClockUsed = false;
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
        const muxRes = await runChecked(resolved.buildMux({
          normalizedInputOffsets: mkvOffsets,
          preserveInputTimestamps: mkvOffsets.size > 0,
        }), {
          label: "mux normalized audio streams",
          parseLine: (line) => {
            const fraction = ffmpegProgressFraction(line, durationSeconds);
            if (fraction !== null) updateProgress(completedWork + muxWork * fraction);
          },
        });
        logProfileStage(args, { scope: "plugin", name: "final_mux", wall_sec: muxRes.wallSec });
        if (isMovieContainer(container)) {
          ensureMp4Av1DoviBoxes(args.inputFileObj?.ffProbeData?.streams || [], tmpOutputFilePath);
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
