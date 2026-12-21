"use strict";

const fs = require("node:fs");
const path = require("node:path");
const {
  boolInput,
} = require("../common");
const {
  initializePluginInputs,
} = require("./pluginBootstrap");
const {
  createPluginRuntimeConfig,
} = require("./pluginConfig");
const {
  createPluginPlanSetup,
} = require("./pluginPlanSetup");
const { rejectInput } = require("../inputRejection");
const { inputDefaults } = require("../audio/audioInputDefaults");
const { installedNormalizerVersion } = require("../output/outputAudioSpecs");
const { inspectMedia } = require("../media/evidence/mediaSourceProbe");
const { mediaTools } = require("../media/evidence/mediaTools");
const { detectTargetedRefresh, isAlreadyNormalized96kMp4 } = require("../versionRefresh");

function initializePluginRun({ args, details }) {
  const { getContainer, getFileName, getPluginWorkDir } = initializePluginInputs(args, details);
  const debugLogging = boolInput(args.inputs.debugLogging, inputDefaults.debugLogging) || args.logFullCliOutput === true;
  args.logFullCliOutput = debugLogging;

  const streams = (((args.inputFileObj || {}).ffProbeData || {}).streams);
  if (!Array.isArray(streams)) throw new Error("GPU Normalize Audio requires probed stream data; refusing to classify an unprobed file as having no audio.");
  args.variables = { ...args.variables, mediaPipelineAudioExpectation: {
    schema: "media-audio-expectation.v1", inputId: args.inputFileObj._id, startedAt: new Date().toISOString(),
    requestedInputs: Object.fromEntries(details().inputs.map(input => [input.name, args.inputs[input.name]])),
  } };
  const audioStreams = streams.filter((stream) => stream.codec_type === "audio");
  let earlyResult = audioStreams.length === 0
    ? rejectInput(args, "noAudioStreams") : null;
  const currentVersion = installedNormalizerVersion();
  const existingTag = String(args.inputFileObj?.ffProbeData?.format?.tags?.gpu_normalize_version || "").trim();
  const container = String(
    args.inputFileObj?.container
    || path.extname(String(args.inputFileObj?._id || "")).slice(1)
    || "",
  ).toLowerCase();
  const wrapped = Boolean(
    args?.variables?.mediaPipeline
    || args?.variables?.mediaPipelinePreparation
    || args?.variables?.mediaPipelinePreparationEvidence,
  );
  let probeForRefresh = args.inputFileObj?.ffProbeData || null;
  if (!earlyResult && !wrapped && (existingTag || isAlreadyNormalized96kMp4(streams, container))
      && !Array.isArray(probeForRefresh?.chapters) && args.inputFileObj?._id && fs.existsSync(args.inputFileObj._id)) {
    try {
      probeForRefresh = inspectMedia(args.inputFileObj._id, mediaTools(args).ffprobe);
    } catch (_) {
      // Fall back to Tdarr's ffProbeData when live chapter probing is unavailable.
    }
  }
  const refreshDecision = !earlyResult
    ? detectTargetedRefresh({ probeData: probeForRefresh, streams, container, existingTag, currentVersion, wrapped })
    : null;
  let targetedRefresh = null;
  if (refreshDecision && refreshDecision.action === "skip") {
    args.jobLog(refreshDecision.reason === "current-version"
      ? `GPU Normalize Audio: file already normalized at current revision (${currentVersion}); skipping.`
      : `GPU Normalize Audio: file already normalized (${refreshDecision.fromVersion}) and satisfies ${currentVersion}; skipping.`);
    if (typeof args.updateWorker === "function") args.updateWorker({ percentage: 100, ETA: "0:00:00" });
    earlyResult = { outputFileObj: args.inputFileObj, outputNumber: 1, variables: args.variables };
  } else if (refreshDecision && refreshDecision.action === "refresh") {
    targetedRefresh = refreshDecision;
  }
  const requireGpuWorker = boolInput(args.inputs.requireGpuWorker, inputDefaults.requireGpuWorker);
  const workerType = String(args.workerType || "").trim().toLowerCase();
  if (!earlyResult && !targetedRefresh && requireGpuWorker && workerType && workerType !== "transcodegpu") {
    throw new Error(`GPU Normalize Audio must run on a Transcode GPU worker; Tdarr scheduled workerType=${workerType}. Add a Worker Type gate or disable Transcode CPU workers for this flow.`);
  }

  return {
    audioStreams,
    debugLogging,
    earlyResult,
    getContainer,
    getFileName,
    getPluginWorkDir,
    requireGpuWorker,
    streams,
    targetedRefresh,
    workerType,
  };
}

function createPlanSetupInput({ args, preflight, runtimeConfig }) {
  const { audioConfig, outputPathConfig } = runtimeConfig;
  return {
    args,
    audioStreams: preflight.audioStreams,
    inputStreams: preflight.streams,
    debugLogging: preflight.debugLogging,
    audioBitrate: audioConfig.audioBitrate,
    base: outputPathConfig.base,
    container: outputPathConfig.audioCompatibilityContainer,
    durationSeconds: outputPathConfig.durationSeconds,
    ensureStereo: audioConfig.ensureStereo,
    fallbackToUndetectedAudio: audioConfig.fallbackToUndetectedAudio,
    gpuInputExt: audioConfig.gpuInputExt,
    gpuInputFormat: audioConfig.gpuInputFormat,
    gpuOutputExt: audioConfig.gpuOutputExt,
    gpuOutputFormat: audioConfig.gpuOutputFormat,
    normalizeOnlyLanguages: audioConfig.normalizeOnlyLanguages,
    removeOtherLanguages: audioConfig.removeOtherLanguages,
    runId: outputPathConfig.runId,
    sampleRate: audioConfig.sampleRate,
    stereoFallbackFirstOnly: audioConfig.stereoFallbackFirstOnly,
    stereoLanguageOrder: audioConfig.stereoLanguageOrder,
    tmpOutputFilePath: outputPathConfig.tmpOutputFilePath,
    workDir: outputPathConfig.workDir,
  };
}

function createPluginMainSetup({
  args,
  details,
  runtimeBin,
}) {
  const preflight = initializePluginRun({ args, details });
  if (preflight.earlyResult) return { earlyResult: preflight.earlyResult };

  const runtimeConfig = createPluginRuntimeConfig({
    args,
    runtimeBin,
    getContainer: preflight.getContainer,
    getFileName: preflight.getFileName,
    getPluginWorkDir: preflight.getPluginWorkDir,
  });
  if (preflight.targetedRefresh) {
    return {
      preflight,
      runtimeConfig,
      targetedRefresh: preflight.targetedRefresh,
    };
  }
  const planSetup = createPluginPlanSetup(createPlanSetupInput({ args, preflight, runtimeConfig }));
  if (planSetup.earlyResult) return { earlyResult: planSetup.earlyResult };

  return {
    planSetup,
    preflight,
    runtimeConfig,
  };
}

module.exports = {
  createPluginMainSetup,
};
