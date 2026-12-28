"use strict";

const {
  gpuProgressFraction,
  logProfileStage,
} = require("../common");
const {
  finishCompletedPairedApply,
} = require("../stream/streamCompletionTelemetry");
const {
  buildPairedApplyDirectMuxContext,
  buildPairedApplyRuntimePlans,
  buildPairedApplyRuntimeShellContext,
} = require("./pairedApplyCommands");
const {
  resolvePairedApplyStrategy,
} = require("./pairedApplyConfig");
const {
  runFirstReadyPairedApply,
} = require("./pairedApplyFirstReady");
const {
  createPairedApplyPrepTasks,
  preparePairedApplyPair,
} = require("./pairedApplyPrep");

async function finishPairedApplyExecution({
  args,
  directMuxEnabled,
  fallbackLabel,
  fallbackPlan,
  markDirectMuxCompleted,
  originalLabel,
  originalPlan,
  pairedApplyCompleted,
  pairStartedAt,
  cleanupFilesForPlan,
  runChecked,
}) {
  if (directMuxEnabled) markDirectMuxCompleted();
  await finishCompletedPairedApply({
    args,
    fallbackPlan,
    originalPlan,
    fallbackLabel,
    originalLabel,
    pairStartedAt,
    cleanupFiles: [...cleanupFilesForPlan(fallbackPlan), ...cleanupFilesForPlan(originalPlan)].filter((file) => file !== fallbackPlan.normalizedAudio && file !== originalPlan.normalizedAudio),
    markCompleted: () => {
      pairedApplyCompleted.add(fallbackPlan.idx);
      pairedApplyCompleted.add(originalPlan.idx);
    },
    runChecked,
  });
}

async function runPairedApplyRuntime({
  args,
  debugLogging,
  pairStereoFallbackApplyShellProfile,
  fallbackPlan,
  originalPlan,
  fallbackLabel,
  originalLabel,
  progressBase,
  script,
  runShell,
  updateProgress,
}) {
  const pairRes = await runShell(script, {
    args,
    label: `GPU paired streaming apply ${fallbackLabel} + ${originalLabel}`,
    allowedCodes: [0, 42],
    capturePath: "",
    errorFiles: [fallbackPlan.sourceErr, originalPlan.sourceErr],
    logOnSuccess: debugLogging,
    parseLine: (line) => {
      if (pairStereoFallbackApplyShellProfile && args.logFullCliOutput !== true && line.includes("profile_stage ") && line.includes("paired_apply_shell")) args.jobLog(line);
      const fraction = gpuProgressFraction(line);
      if (fraction !== null) updateProgress(progressBase + (fallbackPlan.work + originalPlan.work) * 0.18 + (fallbackPlan.work + originalPlan.work) * 0.62 * fraction);
    },
  });
  logProfileStage(args, { scope: "plugin", name: "gpu_source_port_streaming_paired_apply", stream: fallbackPlan.idx, source_stream: fallbackPlan.sourceIdx, channels: fallbackPlan.channels, wall_sec: pairRes.wallSec });
  logProfileStage(args, { scope: "plugin", name: "gpu_source_port_streaming_paired_apply", stream: originalPlan.idx, source_stream: originalPlan.sourceIdx, channels: originalPlan.channels, wall_sec: pairRes.wallSec });
  if (pairRes.code === 42) throw new Error("GPU paired gain gate disagrees with the measured per-stream decisions");
  if (pairRes.code !== 0) throw new Error(`GPU paired streaming apply failed on ${fallbackLabel} + ${originalLabel}`);
  return { pairRes };
}

async function runPairedApplyRuntimeStage({
  args,
  debugLogging,
  pairedApplyConfig,
  fallbackPlan,
  originalPlan,
  fallbackPrep,
  originalPrep,
  fallbackLabel,
  originalLabel,
  progressBase,
  audioPlans,
  skippedAudioPlans,
  audioStreams,
  container,
  tmpOutputFilePath,
  pythonPath,
  audioBitrate,
  rawInputAudioArgs,
  encodeSampleRateArgsFor,
  encodeThreadArgs,
  canSkipOriginalAformat,
  processingSampleRateFor,
  buildStreamingEncodeCommand,
  buildStreamingGpuPlan,
  buildPairedStreamingGpuPlan,
  wrapRuntimeProfile,
  runShell,
  updateProgress,
}) {
  const fallbackValues = fallbackPrep.cpuLoudnormValues;
  const originalValues = originalPrep.cpuLoudnormValues;
  const pairedApplyStrategy = resolvePairedApplyStrategy(pairedApplyConfig);
  const {
    directMuxCommand,
    directMuxCompletesOutput,
    directMuxEnabled,
    directMuxFdWrites,
    directMuxPipeFds,
    fallbackEncodeCommand,
    originalEncodeCommand,
  } = buildPairedApplyDirectMuxContext({
    args,
    pairedApplyStrategy,
    fallbackPlan,
    originalPlan,
    fallbackValues,
    originalValues,
    audioPlans,
    skippedAudioPlans,
    audioStreams,
    container,
    tmpOutputFilePath,
    pythonPath,
    audioBitrate,
    rawInputAudioArgs,
    encodeSampleRateArgsFor,
    encodeThreadArgs,
    buildStreamingEncodeCommand,
  });
  const {
    fallbackGpuPlanCommand,
    fallbackRate,
    originalGpuPlanCommand,
    originalRate,
    singleRuntimeGpuPlan,
  } = buildPairedApplyRuntimePlans({
    pairedApplyStrategy,
    fallbackPlan,
    originalPlan,
    fallbackValues,
    originalValues,
    fallbackPrep,
    originalPrep,
    fallbackEncodeCommand,
    originalEncodeCommand,
    processingSampleRateFor,
    buildStreamingGpuPlan,
    buildPairedStreamingGpuPlan,
    wrapRuntimeProfile,
  });
  const script = buildPairedApplyRuntimeShellContext({
    args,
    pairedApplyStrategy,
    fallbackPlan,
    originalPlan,
    audioPlans,
    directMuxEnabled,
    directMuxCommand,
    directMuxFdWrites,
    directMuxPipeFds,
    fallbackRate,
    originalRate,
    fallbackGpuPlanCommand,
    originalGpuPlanCommand,
    singleRuntimeGpuPlan,
    canSkipOriginalAformat,
    pythonPath,
  });
  await runPairedApplyRuntime({
    args,
    debugLogging,
    pairStereoFallbackApplyShellProfile: pairedApplyStrategy.runtime.shellProfile,
    fallbackPlan,
    originalPlan,
    fallbackLabel,
    originalLabel,
    progressBase,
    script,
    runShell,
    updateProgress,
  });

  return {
    directMuxCompletesOutput,
    directMuxEnabled,
  };
}

async function runPairedFallbackApplyPlan({
  context,
  pairedApplyConfig,
  fallbackPlan,
  originalPlan,
  progressBase,
  markDirectMuxCompleted,
  pairedApplyCompleted,
  skipNormalization,
}) {
  const { model, runtimeContext, statsContext, commandBuilders } = context;
  const { args, runShell } = model.core;
  const { debugLogging, audioStreams } = model.preflight;
  const { targetI, maxGain, audioBitrate, encodeThreadArgs } = model.runtimeConfig.audioConfig;
  const { durationSeconds, audioCompatibilityContainer: container, tmpOutputFilePath } = model.runtimeConfig.outputPathConfig;
  const { pythonPath } = model.runtimeConfig.runtimePathConfig;
  const { planLabelFor, updateProgress, audioPlans, skippedAudioPlans, cleanupFilesForPlan } = model.planSetup;
  const {
    processingSampleRateFor, rawInputAudioArgs, encodeSampleRateArgsFor, canSkipOriginalAformat,
    buildStreamingGpuPlan, buildPairedStreamingGpuPlan, wrapRuntimeProfile, runChecked,
  } = runtimeContext;
  const {
    canSplitStatsPlan, canFuseAnyCpuLoudnormWithSplitStats, startCpuLoudnormTask,
    startSplitStatsTask, getCpuLoudnormRecord,
  } = statsContext;
  const { buildStreamingDecodeCommand, buildStreamingEncodeCommand } = commandBuilders;
  const pairedApplyStrategy = resolvePairedApplyStrategy(pairedApplyConfig);
  const { nice, runtime } = pairedApplyStrategy;
  const pairStartedAt = Date.now();
  const fallbackLabel = planLabelFor(fallbackPlan);
  const originalLabel = planLabelFor(originalPlan);
  args.jobLog(`GPU normalize paired apply enabled for ${fallbackLabel} + ${originalLabel}${runtime.single ? " (single runtime)" : ""}${runtime.originalFirst ? " (original runtime first)" : ""}`);
  if (runtime.firstReady || runtime.persistentRuntime) {
    const { fallbackPrepPromise, originalPrepPromise } = createPairedApplyPrepTasks({
      args,
      debugLogging,
      fallbackPlan,
      originalPlan,
      progressBase,
      durationSeconds,
      canSplitStatsPlan,
      canFuseAnyCpuLoudnormWithSplitStats,
      startCpuLoudnormTask,
      startSplitStatsTask,
      getCpuLoudnormRecord,
      processingSampleRateFor,
      planLabelFor,
      targetI,
      maxGain,
      skipSplitStats: runtime.persistentRuntime,
      updateProgress,
    });
    await runFirstReadyPairedApply({
      args,
      debugLogging,
      fallbackPlan,
      originalPlan,
      fallbackPrepPromise,
      originalPrepPromise,
      originalNice: nice.original,
      progressBase,
      stereoNice: nice.fallback,
      buildStreamingDecodeCommand,
      buildStreamingEncodeCommand,
      buildStreamingGpuPlan,
      persistentStatsToApply: runtime.persistentRuntime,
      wrapRuntimeProfile,
      runShell,
      skipNormalization,
      updateProgress,
    });
    await finishPairedApplyExecution({
      args,
      directMuxEnabled: false,
      fallbackPlan,
      originalPlan,
      fallbackLabel,
      originalLabel,
      pairStartedAt,
      markDirectMuxCompleted,
      pairedApplyCompleted,
      cleanupFilesForPlan,
      runChecked,
    });
    return { completed: true };
  }
  const { fallbackPrep, gate, originalPrep } = await preparePairedApplyPair({
    args,
    debugLogging,
    fallbackPlan,
    originalPlan,
    progressBase,
    durationSeconds,
    canSplitStatsPlan,
    canFuseAnyCpuLoudnormWithSplitStats,
    startCpuLoudnormTask,
    startSplitStatsTask,
    getCpuLoudnormRecord,
    processingSampleRateFor,
    planLabelFor,
    targetI,
    maxGain,
    updateProgress,
  });
  if (gate) return { separateApply: true };

  const runtimeResult = await runPairedApplyRuntimeStage({
    args,
    debugLogging,
    pairedApplyConfig,
    fallbackPlan,
    originalPlan,
    fallbackPrep,
    originalPrep,
    fallbackLabel,
    originalLabel,
    progressBase,
    audioPlans,
    skippedAudioPlans,
    audioStreams,
    container,
    tmpOutputFilePath,
    pythonPath,
    audioBitrate,
    rawInputAudioArgs,
    encodeSampleRateArgsFor,
    encodeThreadArgs,
    canSkipOriginalAformat,
    processingSampleRateFor,
    buildStreamingEncodeCommand,
    buildStreamingGpuPlan,
    buildPairedStreamingGpuPlan,
    wrapRuntimeProfile,
    runShell,
    updateProgress,
  });
  await finishPairedApplyExecution({
    args,
    directMuxEnabled: runtimeResult.directMuxCompletesOutput,
    fallbackPlan,
    originalPlan,
    fallbackLabel,
    originalLabel,
    pairStartedAt,
    markDirectMuxCompleted,
    pairedApplyCompleted,
    cleanupFilesForPlan,
    runChecked,
  });
  return { completed: true };
}

module.exports = {
  finishPairedApplyExecution,
  runPairedApplyRuntime,
  runPairedApplyRuntimeStage,
  runPairedFallbackApplyPlan,
};
