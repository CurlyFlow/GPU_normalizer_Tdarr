"use strict";

const {
  boolInput,
  envFlag,
  intNum,
  normalizeNsysSample,
  num,
  parseDurationSeconds,
} = require("../common");
const {
  normalizeOnlyLanguageOrder,
  stereoFallbackLanguageOrder,
} = require("../audio/audioLanguageOrder");
const fs = require("fs");
const { inputDefaults } = require("../audio/audioInputDefaults");
const { canPromoteMkvToMp4 } = require("../output/outputAudioSpecs");

function hasMediaPipelineContext(args) {
  return Boolean(
    args?.variables?.mediaPipeline
    || args?.variables?.mediaPipelinePreparation
    || args?.variables?.mediaPipelinePreparationEvidence,
  );
}

function createPluginAudioConfig({ args }) {
  const defaultChunkMiB = String(process.env.LOUDNORM_GPU_CHUNK_MIB || "1").trim() || "1";
  const stereoFallbackChunkMiB = String(process.env.LOUDNORM_GPU_STEREO_FALLBACK_CHUNK_MIB || "").trim();
  const stereoFallbackApplyChunkMiB = String(process.env.LOUDNORM_GPU_STEREO_FALLBACK_APPLY_CHUNK_MIB || "").trim();
  const originalApplyChunkMiB = String(process.env.LOUDNORM_GPU_ORIGINAL_APPLY_CHUNK_MIB || "2").trim();

  const sampleRate = intNum(args.inputs.sampleRate, inputDefaults.sampleRate);
  const encodeSampleRateInput = String(args.inputs.encodeSampleRate || "").trim();
  const forcedEncodeSampleRate = encodeSampleRateInput ? intNum(encodeSampleRateInput, sampleRate) : 0;
  const targetI = num(args.inputs.i, Number(inputDefaults.i));
  const targetLra = num(args.inputs.lra, Number(inputDefaults.lra));
  const targetTp = num(args.inputs.tp, Number(inputDefaults.tp));
  const maxGain = num(args.inputs.maxGain, Number(inputDefaults.maxGain));
  const ensureStereo = boolInput(args.inputs.ensureStereo, inputDefaults.ensureStereo);
  const stereoFallbackFirstOnly = boolInput(args.inputs.stereoFallbackFirstOnly, inputDefaults.stereoFallbackFirstOnly);
  const stereoLanguageOrder = stereoFallbackLanguageOrder(args.inputs.stereoFallbackOrder);
  const normalizeOnlyLanguages = normalizeOnlyLanguageOrder(args.inputs.normalizeOnlyLanguages);
  const removeOtherLanguages = boolInput(args.inputs.removeOtherLanguages, inputDefaults.removeOtherLanguages);
  const fallbackToUndetectedAudio = boolInput(args.inputs.fallbackToUndetectedAudio, inputDefaults.fallbackToUndetectedAudio);
  const audioBitrate = String(args.inputs.audioBitrate || inputDefaults.audioBitrate).replace(/[^0-9kKmM]/g, "") || inputDefaults.audioBitrate;
  const encodeThreadsInput = String(process.env.LOUDNORM_GPU_ENCODE_THREADS || "2").trim();
  const originalEncodeThreadsInput = process.env.LOUDNORM_GPU_ORIGINAL_ENCODE_THREADS;
  const stereoFallbackEncodeThreadsInput = process.env.LOUDNORM_GPU_STEREO_FALLBACK_ENCODE_THREADS ?? "1";
  const encodeThreadArgs = (plan = null) => {
    const specificInput = plan
      ? (plan.stereoFallback ? stereoFallbackEncodeThreadsInput : originalEncodeThreadsInput)
      : undefined;
    const threadInput = String(specificInput !== undefined ? specificInput : encodeThreadsInput).trim();
    if (!threadInput) return [];
    return ["-threads", String(Math.max(0, Math.min(64, intNum(threadInput, 0))))];
  };
  const gpuInputFormat = "f64le";
  const gpuInputExt = "f64";
  const gpuOutputFormat = "f64le";
  const gpuOutputExt = "f64";

  return {
    audioBitrate,
    defaultChunkMiB,
    encodeThreadArgs,
    ensureStereo,
    fallbackToUndetectedAudio,
    forcedEncodeSampleRate,
    gpuInputExt,
    gpuInputFormat,
    gpuOutputExt,
    gpuOutputFormat,
    maxGain,
    normalizeOnlyLanguages,
    originalApplyChunkMiB,
    removeOtherLanguages,
    sampleRate,
    stereoFallbackApplyChunkMiB,
    stereoFallbackChunkMiB,
    stereoFallbackFirstOnly,
    stereoLanguageOrder,
    targetI,
    targetLra,
    targetTp,
  };
}

function missingRuntime(label, path) {
  return new Error(`${label} not found: ${path}. Install the GPU loudnorm runtime bundle in the Tdarr container or set the plugin input to the correct path.`);
}

function ensureReadableRuntime(label, path) {
  if (!fs.existsSync(path)) throw missingRuntime(label, path);
  try {
    const stat = fs.statSync(path);
    if (!stat.isFile()) throw new Error(`${label} is not a file: ${path}`);
    fs.accessSync(path, fs.constants.R_OK);
  } catch (err) {
    throw new Error(`${label} is not readable: ${path}. Tdarr may have installed the runtime helper with invalid permissions; reinstall or repair the plugin package. ${err.message}`);
  }
}

function sourcePortPlannerMode(value) {
  const plannerMode = String(value || "gpuSourcePort").trim();
  if (plannerMode !== "gpuSourcePort") throw new Error("Unsupported planner mode; GPU Normalize Audio requires gpuSourcePort.");
  return plannerMode;
}

function createRuntimePathConfig({ args, runtimeBin }) {
  sourcePortPlannerMode(args.inputs.plannerMode);
  const gpuPlanCorePath = String(args.inputs.gpuPlanCorePath || `${runtimeBin}/loudnorm-gpu-source-port`).trim();
  const pythonPath = String(process.env.PYTHON || "python3").trim() || "python3";
  const gpuPlanCoreCommand = () => {
    ensureReadableRuntime("GPU plan core", gpuPlanCorePath);
    return [pythonPath, "-X", "faulthandler", gpuPlanCorePath];
  };

  ensureReadableRuntime("GPU plan core", gpuPlanCorePath);

  return {
    gpuPlanCoreCommand,
  };
}

function createOutputPathConfig({
  args,
  getContainer,
  getFileName,
  getPluginWorkDir,
}) {
  const durationSeconds = parseDurationSeconds(args.inputFileObj) || 1;
  const inputContainer = getContainer(args.inputFileObj._id);
  const streams = Array.isArray(args.inputFileObj?.ffProbeData?.streams)
    ? args.inputFileObj.ffProbeData.streams
    : [];
  const promoteMkvToMp4 = hasMediaPipelineContext(args) && canPromoteMkvToMp4(inputContainer, streams);
  const container = promoteMkvToMp4 ? "mp4" : inputContainer;
  const workDir = getPluginWorkDir(args);
  const base = getFileName(args.inputFileObj._id);
  const runId = `${process.pid}-${Date.now()}`;
  const outputFilePath = `${workDir}/${base}.${container}`;
  const tmpOutputFilePath = `${workDir}/${base}.tmp-${runId}.${container}`;
  if (outputFilePath === args.inputFileObj._id) throw new Error(`GPU normalize output path equals input path: ${outputFilePath}`);

  return {
    base,
    container,
    inputContainer,
    promoteMkvToMp4,
    // Codec compatibility can target a later remux without changing this package's container.
    audioCompatibilityContainer: boolInput(args.inputs.mp4CompatibleAudio, inputDefaults.mp4CompatibleAudio)
      ? "mp4"
      : (promoteMkvToMp4 ? inputContainer : container),
    durationSeconds,
    outputFilePath,
    runId,
    tmpOutputFilePath,
    workDir,
  };
}

function createRuntimeFeatureConfig({
  args,
  durationSeconds,
}) {
  const gpuFirstPassMinSeconds = Math.max(0, Math.min(86400, intNum(process.env.LOUDNORM_GPU_FIRST_PASS_MIN_SECONDS, 120)));
  const gpuFirstPassDefault = Number(durationSeconds) >= gpuFirstPassMinSeconds;
  const gpuFirstPassMeasure = args.platform !== "win32" && envFlag("LOUDNORM_GPU_FIRST_PASS_MEASURE", gpuFirstPassDefault);
  const gpuFirstPassOriginalOnly = gpuFirstPassMeasure && envFlag("LOUDNORM_GPU_FIRST_PASS_ORIGINAL_ONLY", true);
  const gpuFirstPassAudit = args.platform !== "win32" && !gpuFirstPassMeasure && envFlag("LOUDNORM_GPU_FIRST_PASS_AUDIT");
  const cpuLoudnormNice = args.platform !== "win32" ? Math.max(0, Math.min(19, intNum(process.env.LOUDNORM_GPU_CPU_LOUDNORM_NICE, 0))) : 0;

  return {
    cpuLoudnormNice,
    gpuFirstPassAudit,
    gpuFirstPassMeasure,
    gpuFirstPassOriginalOnly,
    gpuFirstPassMinSeconds,
  };
}

function createDiagnosticsConfig({ workDir }) {
  const nsysRuntimeProfile = envFlag("LOUDNORM_GPU_NSYS");
  const nsysBin = String(process.env.LOUDNORM_GPU_NSYS_BIN || "nsys").trim() || "nsys";
  const nsysTrace = String(process.env.LOUDNORM_GPU_NSYS_TRACE || "cuda,osrt,nvtx").trim() || "cuda,osrt,nvtx";
  const nsysSample = normalizeNsysSample(process.env.LOUDNORM_GPU_NSYS_SAMPLE || "none");
  const nsysOutputDir = String(process.env.LOUDNORM_GPU_NSYS_OUTPUT_DIR || workDir).trim() || workDir;

  return {
    nsysBin,
    nsysOutputDir,
    nsysRuntimeProfile,
    nsysSample,
    nsysTrace,
  };
}

function createPluginRuntimeConfig({
  args,
  runtimeBin,
  getContainer,
  getFileName,
  getPluginWorkDir,
}) {
  const runtimePathConfig = createRuntimePathConfig({ args, runtimeBin });
  const audioConfig = createPluginAudioConfig({
    args,
  });
  const outputPathConfig = createOutputPathConfig({
    args,
    getContainer,
    getFileName,
    getPluginWorkDir,
  });
  const featureConfig = createRuntimeFeatureConfig({
    args,
    durationSeconds: outputPathConfig.durationSeconds,
  });
  const diagnosticsConfig = createDiagnosticsConfig({
    workDir: outputPathConfig.workDir,
  });

  return {
    audioConfig,
    diagnosticsConfig,
    featureConfig,
    outputPathConfig,
    runtimePathConfig,
  };
}

module.exports = {
  createPluginAudioConfig,
  createPluginAudioConfig,
  createPluginRuntimeConfig,
  sourcePortPlannerMode,
};
