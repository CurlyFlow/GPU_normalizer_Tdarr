"use strict";

const {
  envFlag,
  intNum,
  loudnormNumber,
  niceCommand,
  q,
} = require("../common");
const {
  createRuntimePlanBuilders,
} = require("../runtime/runtimePlans");
const { buildStereoLoudnormMeasure } = require("../stereoMeasurementCommand");
const { aacEncodeChannelLayout } = require("../audio/audioChannelHelpers");

function createAudioCommandHelpers({
  args,
  sampleRate,
  forcedEncodeSampleRate,
  targetI,
  targetLra,
  targetTp,
  defaultChunkMiB,
  stereoFallbackChunkMiB,
  stereoFallbackApplyChunkMiB,
  originalApplyChunkMiB,
  sourceChannelsFor,
  needsInlineStereoDownmix,
  cpuLoudnormNice,
}) {
  const loudnormFilter = () => `loudnorm=I=${targetI}:LRA=${targetLra}:TP=${targetTp}:print_format=json`;
  const loudnessSummary = (values) => `input ${loudnormNumber(values, "input_i").toFixed(2)} LUFS, true peak ${loudnormNumber(values, "input_tp").toFixed(2)} dBTP, target offset ${loudnormNumber(values, "target_offset").toFixed(2)} dB`;
  const skipMatchingOriginalAformat = envFlag("LOUDNORM_GPU_ORIGINAL_SKIP_MATCHING_AFORMAT", false);
  const firstPassForceDynamic = envFlag("LOUDNORM_GPU_FIRST_PASS_FORCE_DYNAMIC");
  const forceLinearMode = envFlag("LOUDNORM_GPU_FORCE_LINEAR_MODE");
  const stereoFallbackSampleRate = Math.max(0, intNum(process.env.LOUDNORM_GPU_STEREO_FALLBACK_SAMPLE_RATE, 0));
  const originalSampleRate = Math.max(0, intNum(process.env.LOUDNORM_GPU_ORIGINAL_SAMPLE_RATE, 0));
  const originalSourceProcessRateOnly = envFlag("LOUDNORM_GPU_ORIGINAL_SOURCE_PROCESS_RATE_ONLY");
  const originalSourceProcessRateMeasureDefault = envFlag("LOUDNORM_GPU_ORIGINAL_SOURCE_PROCESS_RATE_MEASURE_DEFAULT");
  const originalSourceSampleRate = envFlag("LOUDNORM_GPU_ORIGINAL_SOURCE_SAMPLE_RATE");
  const originalSourceIngressSwr = envFlag("LOUDNORM_GPU_ORIGINAL_SOURCE_INGRESS_SWR");
  const originalEncodeSampleRate = Math.max(0, intNum(process.env.LOUDNORM_GPU_ORIGINAL_ENCODE_SAMPLE_RATE, 0));
  const originalSourceProcessRateEncodeDefault = envFlag("LOUDNORM_GPU_ORIGINAL_SOURCE_PROCESS_RATE_ENCODE_DEFAULT");
  const cpuLoudnormBackgroundNoProgress = envFlag("LOUDNORM_GPU_CPU_LOUDNORM_BACKGROUND_NO_PROGRESS", true);
  const canSkipOriginalAformat = (plan) => skipMatchingOriginalAformat && !plan.stereoFallback && plan.channelLayout && sourceChannelsFor(plan) === plan.channels;
  const cpuLoudnormFilter = (plan) => {
    const loudnorm = loudnormFilter();
    if (needsInlineStereoDownmix(plan)) return `aformat=channel_layouts=stereo,${loudnorm}`;
    return loudnorm;
  };
  const ffmpegLinearMode = (values) => {
    if (!values) return false;
    if (values._gpuFirstPass && firstPassForceDynamic) return false;
    if (forceLinearMode) return true;
    const measuredI = loudnormNumber(values, "input_i");
    const measuredLra = loudnormNumber(values, "input_lra");
    const measuredTp = loudnormNumber(values, "input_tp");
    const measuredThresh = loudnormNumber(values, "input_thresh");
    const linearOffset = targetI - measuredI;
    return measuredTp !== 99.0
      && measuredThresh !== -70.0
      && measuredLra !== 0.0
      && measuredI !== 0.0
      && measuredTp + linearOffset <= targetTp
      && measuredLra <= targetLra;
  };
  const processingSampleRateFor = (plan, values) => {
    if (plan.stereoFallback && stereoFallbackSampleRate > 0) return stereoFallbackSampleRate;
    if (!plan.stereoFallback && originalSampleRate > 0) return originalSampleRate;
    if (!plan.stereoFallback && plan.sourceSampleRate > 0 && originalSourceProcessRateOnly) {
      if (!values && originalSourceProcessRateMeasureDefault) return sampleRate;
      return plan.sourceSampleRate;
    }
    if (!plan.stereoFallback && plan.sourceSampleRate > 0 && originalSourceSampleRate) return plan.sourceSampleRate;
    if (!plan.stereoFallback && plan.sourceSampleRate > 0 && !(values && values._gpuKeepDefaultProcessingRate) && ffmpegLinearMode(values)) return plan.sourceSampleRate;
    return sampleRate;
  };
  const ingressSampleRateFor = (plan, values) => {
    const processingSampleRate = processingSampleRateFor(plan, values);
    if (!originalSourceIngressSwr) return processingSampleRate;
    if (plan.stereoFallback || plan.sourceSampleRate <= 0) return processingSampleRate;
    if (plan.sourceSampleRate === processingSampleRate) return processingSampleRate;
    return plan.sourceSampleRate;
  };
  const encodeSampleRateArgsFor = (plan) => {
    if (forcedEncodeSampleRate > 0) return ["-ar", String(forcedEncodeSampleRate)];
    if (!plan.stereoFallback && originalEncodeSampleRate > 0) return ["-ar", String(originalEncodeSampleRate)];
    if (!plan.stereoFallback && originalSampleRate > 0) return ["-ar", String(originalSampleRate)];
    if (!plan.stereoFallback && plan.sourceSampleRate > 0 && originalSourceProcessRateEncodeDefault && originalSourceProcessRateOnly) return ["-ar", String(Math.min(sampleRate, 96000))];
    if (!plan.stereoFallback && plan.sourceSampleRate > 0 && originalSourceSampleRate) return ["-ar", String(plan.sourceSampleRate)];
    // Default AAC negotiation follows the processing rate, including its native cap.
    return [];
  };
  const decodeAudioArgs = (plan) => {
    if (needsInlineStereoDownmix(plan)) return ["-af", "aformat=channel_layouts=stereo"];
    if (canSkipOriginalAformat(plan)) return [];
    if (plan.channelLayout) return ["-af", `aformat=channel_layouts=${plan.channelLayout}`];
    return ["-ac", String(plan.channels)];
  };
  const rawInputAudioArgs = (plan, values) => {
    const encodeLayout = aacEncodeChannelLayout(plan.channelLayout);
    return [
      "-ac", String(plan.channels),
      ...(encodeLayout ? ["-channel_layout", encodeLayout] : []),
      "-ar", String(processingSampleRateFor(plan, values)),
    ];
  };
  const gpuSwrDownsample96kEnabled = envFlag("LOUDNORM_GPU_SWR_DOWNSAMPLE_96K_F32", true);
  const usesGpuSwrDownsample96k = (plan, values) => {
    if (!gpuSwrDownsample96kEnabled || !plan || !values) return false;
    if (plan.rawInputFormat !== "f64le" || plan.rawGpuFormat !== "f64le") return false;
    if (processingSampleRateFor(plan, values) !== 192000) return false;
    const encodeRateArgs = encodeSampleRateArgsFor(plan);
    return encodeRateArgs.length === 0 || (encodeRateArgs[0] === "-ar" && encodeRateArgs[1] === "96000");
  };
  const floatDecodeCodecs = new Set(["aac", "ac3", "eac3", "mp3", "opus", "vorbis", "wmav2", "pcm_f32le", "pcm_f32be"]);
  const gpuSwrUpsample48kEnabled = envFlag("LOUDNORM_GPU_SWR_UPSAMPLE_48K_F32", true);
  const usesGpuSwrUpsample48k = (plan, valuesOrRate) => {
    if (!gpuSwrUpsample48kEnabled || !plan || originalSourceIngressSwr || needsInlineStereoDownmix(plan)) return false;
    if (plan.rawInputFormat !== "f64le") return false;
    const targetRate = typeof valuesOrRate === "number"
      ? valuesOrRate
      : processingSampleRateFor(plan, valuesOrRate);
    if (plan.sourceSampleRate !== 48000 || targetRate !== 192000) return false;
    if (plan.sourceSampleFmt) return plan.sourceSampleFmt === "fltp" || plan.sourceSampleFmt === "flt";
    return floatDecodeCodecs.has(plan.sourceCodecName || "");
  };
  const streamingRawOutputFormatFor = (plan, values) => (
    usesGpuSwrDownsample96k(plan, values) ? "f32le" : plan.rawGpuFormat
  );
  const streamingRawInputAudioArgs = (plan, values) => {
    const encodeLayout = aacEncodeChannelLayout(plan.channelLayout);
    return [
      "-ac", String(plan.channels),
      ...(encodeLayout ? ["-channel_layout", encodeLayout] : []),
      "-ar", String(usesGpuSwrDownsample96k(plan, values) ? 96000 : processingSampleRateFor(plan, values)),
    ];
  };
  const chunkMiBFor = (plan) => (plan.stereoFallback && stereoFallbackChunkMiB ? stereoFallbackChunkMiB : defaultChunkMiB);
  const applyChunkMiBFor = (plan) => {
    if (plan.stereoFallback && stereoFallbackApplyChunkMiB) return stereoFallbackApplyChunkMiB;
    if (!plan.stereoFallback && originalApplyChunkMiB) return originalApplyChunkMiB;
    return chunkMiBFor(plan);
  };
  const cpuLoudnormProgressArgs = (background) => (background && cpuLoudnormBackgroundNoProgress ? [] : ["-progress", "pipe:2"]);
  const maybeNiceCpuLoudnorm = (command) => niceCommand(command, cpuLoudnormNice);
  const buildCpuLoudnormMeasure = (plan, opts = {}) => plan.stereoFallback
    ? buildStereoLoudnormMeasure({ args, plan, filter: loudnormFilter(),
      progressArgs: cpuLoudnormProgressArgs(opts.background === true), niceLevel: cpuLoudnormNice })
    : maybeNiceCpuLoudnorm([
    q(args.ffmpegPath), "-hide_banner", "-nostats", "-nostdin", ...cpuLoudnormProgressArgs(opts.background === true), "-y", "-i", q(plan.sourceInput),
    "-map", `0:a:${plan.sourceAudioIdx}`, "-vn", "-sn", "-dn",
    "-af", q(cpuLoudnormFilter(plan)),
    "-c:a", "pcm_f32le",
    "-f", "null", (args.platform === "win32" ? "NUL" : "/dev/null"),
  ].join(" "));

  return {
    loudnormFilter,
    loudnessSummary,
    canSkipOriginalAformat,
    cpuLoudnormFilter,
    ffmpegLinearMode,
    ingressSampleRateFor,
    processingSampleRateFor,
    encodeSampleRateArgsFor,
    decodeAudioArgs,
    rawInputAudioArgs,
    usesGpuSwrDownsample96k,
    usesGpuSwrUpsample48k,
    streamingRawOutputFormatFor,
    streamingRawInputAudioArgs,
    chunkMiBFor,
    applyChunkMiBFor,
    cpuLoudnormProgressArgs,
    buildCpuLoudnormMeasure,
  };
}

function createPluginRuntimePlanContext({
  args,
  sampleRate,
  forcedEncodeSampleRate,
  targetI,
  targetLra,
  targetTp,
  defaultChunkMiB,
  stereoFallbackChunkMiB,
  stereoFallbackApplyChunkMiB,
  originalApplyChunkMiB,
  sourceChannelsFor,
  needsInlineStereoDownmix,
  cpuLoudnormNice,
  gpuPlanCoreCommand,
  maxGain,
  runtimeCuda,
  durationSeconds,
  usesStereoFallbackSourcePath,
}) {
  const {
    loudnormFilter,
    loudnessSummary,
    canSkipOriginalAformat,
    ingressSampleRateFor,
    processingSampleRateFor,
    encodeSampleRateArgsFor,
    decodeAudioArgs,
    rawInputAudioArgs,
    usesGpuSwrDownsample96k,
    usesGpuSwrUpsample48k,
    streamingRawOutputFormatFor,
    streamingRawInputAudioArgs,
    chunkMiBFor,
    applyChunkMiBFor,
    buildCpuLoudnormMeasure,
  } = createAudioCommandHelpers({
    args,
    sampleRate,
    forcedEncodeSampleRate,
    targetI,
    targetLra,
    targetTp,
    defaultChunkMiB,
    stereoFallbackChunkMiB,
    stereoFallbackApplyChunkMiB,
    originalApplyChunkMiB,
    sourceChannelsFor,
    needsInlineStereoDownmix,
    cpuLoudnormNice,
  });
  const {
    buildGpuFirstPassInputMeasure,
    buildGpuFirstPassMeasure,
    buildStatsRuntimePlan,
    buildStreamingGpuPlan,
    buildPairedStreamingGpuPlan,
  } = createRuntimePlanBuilders({
    gpuPlanCoreCommand,
    ffmpegPath: args.ffmpegPath,
    decodeAudioArgs,
    ingressSampleRateFor,
    processingSampleRateFor,
    usesGpuSwrDownsample96k,
    usesGpuSwrUpsample48k,
    targetI,
    targetLra,
    targetTp,
    maxGain,
    chunkMiBFor,
    applyChunkMiBFor,
    runtimeCuda,
    durationSeconds,
    usesStereoFallbackSourcePath,
  });

  return {
    applyChunkMiBFor,
    buildCpuLoudnormMeasure,
    buildGpuFirstPassInputMeasure,
    buildGpuFirstPassMeasure,
    buildPairedStreamingGpuPlan,
    buildStatsRuntimePlan,
    buildStreamingGpuPlan,
    canSkipOriginalAformat,
    decodeAudioArgs,
    encodeSampleRateArgsFor,
    loudnessSummary,
    loudnormFilter,
    ingressSampleRateFor,
    processingSampleRateFor,
    rawInputAudioArgs,
    streamingRawInputAudioArgs,
    streamingRawOutputFormatFor,
    usesGpuSwrDownsample96k,
    usesGpuSwrUpsample48k,
  };
}

module.exports = {
  createPluginRuntimePlanContext,
};
