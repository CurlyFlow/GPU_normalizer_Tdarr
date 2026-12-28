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
const { installedNormalizerVersion } = require("../output/containerPromotionPolicy");
const { fileExists } = require("../media/evidence/mediaDigestCore");
const { inspectMedia } = require("../media/evidence/mediaSourceProbe");
const { mediaTools } = require("../media/evidence/mediaTools");
const { detectTargetedRefresh, isAlreadyNormalized96kMp4 } = require("../versionRefresh");

const UNPROBED_STREAM_ERROR = "GPU Normalize Audio requires probed stream data; refusing to classify an unprobed file as having no audio.";

function isStandaloneReplaceTarget(args, inputPath, wrapped) {
  return !wrapped && (!args.originalLibraryFile?._id || args.originalLibraryFile._id === inputPath);
}

function lstatOrNull(filePath) {
  try {
    return fs.lstatSync(filePath);
  } catch (err) {
    if (err && err.code === "ENOENT") return null;
    throw err;
  }
}

function isCanonicalRegularSingleLink(filePath, stat) {
  if (!stat || !stat.isFile() || stat.isSymbolicLink() || stat.nlink !== 1 || stat.size <= 0) {
    return false;
  }
  try {
    return fs.realpathSync(filePath) === filePath;
  } catch (_) {
    return false;
  }
}

function restoreInterruptedReplaceBackup({ args, inputPath, wrapped }) {
  if (!isStandaloneReplaceTarget(args, inputPath, wrapped)) return false;
  const partialOldPath = `${inputPath}.partial.old`;
  const backupStat = lstatOrNull(partialOldPath);
  if (!isCanonicalRegularSingleLink(partialOldPath, backupStat)) return false;
  try {
    fs.linkSync(partialOldPath, inputPath);
    fs.unlinkSync(partialOldPath);
  } catch (err) {
    if (err && err.code === "EEXIST") return true;
    if (err && ["EPERM", "EXDEV", "ENOSYS", "ENOTSUP"].includes(err.code)) {
      if (lstatOrNull(inputPath) !== null) return true;
      fs.renameSync(partialOldPath, inputPath);
    } else {
      throw err;
    }
  }
  args.jobLog(`GPU Normalize Audio: restored interrupted Replace Original File backup (${path.basename(partialOldPath)}) to original path.`);
  return true;
}

function resolveMissingInputStreams({ args, wrapped }) {
  const inputPath = String(args?.inputFileObj?._id || "");
  if (!inputPath) throw new Error(UNPROBED_STREAM_ERROR);
  let inputStat;
  try {
    inputStat = fs.lstatSync(inputPath);
  } catch (err) {
    if (err && err.code === "ENOENT") {
      if (!restoreInterruptedReplaceBackup({ args, inputPath, wrapped })) {
        throw new Error("GPU Normalize Audio requires probed stream data; refusing to classify an unprobed file as having no audio (source file not found on disk).");
      }
      inputStat = lstatOrNull(inputPath);
    } else {
      throw new Error(`GPU Normalize Audio requires probed stream data; refusing to classify an unprobed file as having no audio (${err?.code || err?.message}).`);
    }
  }
  if (!inputStat || !inputStat.isFile() || inputStat.isSymbolicLink()) {
    throw new Error(UNPROBED_STREAM_ERROR);
  }
  let probed;
  try {
    probed = inspectMedia(inputPath, mediaTools(args).ffprobe);
  } catch (_) {
    throw new Error(UNPROBED_STREAM_ERROR);
  }
  if (!Array.isArray(probed?.streams)) {
    throw new Error(UNPROBED_STREAM_ERROR);
  }
  args.inputFileObj.ffProbeData = probed;
  args.jobLog("GPU Normalize Audio: probed input streams directly because Tdarr provided no ffProbeData.");
  return probed.streams;
}

function initializePluginRun({ args, details }) {
  const { getContainer, getFileName, getPluginWorkDir } = initializePluginInputs(args, details);
  const debugLogging = boolInput(args.inputs.debugLogging, inputDefaults.debugLogging) || args.logFullCliOutput === true;
  args.logFullCliOutput = debugLogging;

  const wrapped = Boolean(
    args?.variables?.mediaPipeline
    || args?.variables?.mediaPipelinePreparation
    || args?.variables?.mediaPipelinePreparationEvidence,
  );
  const existingStreams = (((args.inputFileObj || {}).ffProbeData || {}).streams);
  const streams = Array.isArray(existingStreams)
    ? existingStreams
    : resolveMissingInputStreams({ args, wrapped });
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
  let probeForRefresh = args.inputFileObj?.ffProbeData || null;
  if (!earlyResult && !wrapped && (existingTag || isAlreadyNormalized96kMp4(streams, container))
      && !Array.isArray(probeForRefresh?.chapters) && args.inputFileObj?._id && fileExists(args.inputFileObj._id)) {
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
    outputContainer: outputPathConfig.container,
    inputContainer: outputPathConfig.inputContainer,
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
