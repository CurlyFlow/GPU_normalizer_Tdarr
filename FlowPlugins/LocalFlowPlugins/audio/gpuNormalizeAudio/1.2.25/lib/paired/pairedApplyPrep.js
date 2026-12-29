"use strict";

const {
  ffmpegProgressFraction,
  gpuProgressFraction,
  logProfileStage,
} = require("../common");
const {
  logCpuLoudnormMeasurement,
} = require("../cpu/cpuLoudnormTelemetry");
const {
  shouldDelayOriginalStatsForCpu,
} = require("../split/splitStatsPolicy");
const { runLimitedParallel } = require("../runtime/runtimeExecution");

async function measurePairedApplyLoudnorm({
  args,
  debugLogging,
  plan,
  planLabel,
  measureSpan,
  progressBase,
  durationSeconds,
  splitStatsTask,
  getCpuLoudnormRecord,
  targetI,
  maxGain,
  updateProgress,
}) {
  const measureRecord = await getCpuLoudnormRecord(plan, (line) => {
    const fraction = ffmpegProgressFraction(line, durationSeconds);
    if (fraction !== null) updateProgress(progressBase + measureSpan * fraction);
  });
  const cpuLoudnormValues = measureRecord.values;
  const { skipNormalization } = logCpuLoudnormMeasurement({ args, debugLogging, plan, planLabel, measureRecord, values: cpuLoudnormValues, targetI, maxGain });
  if (skipNormalization) {
    if (splitStatsTask) await splitStatsTask.promise;
    return { skipReason: `gain limit exceeded on ${planLabel}`, cpuLoudnormValues };
  }
  return { skipReason: "", cpuLoudnormValues };
}

function pairedSplitStatsEnabled({
  plan,
  skipSplitStats,
  canSplitStatsPlan,
}) {
  return !skipSplitStats && canSplitStatsPlan(plan);
}

function startPairedSplitStatsPrepass({
  plan,
  measureSpan,
  normalizeSpan,
  progressBase,
  splitStatsForPlan,
  canFuseAnyCpuLoudnormWithSplitStats,
  startCpuLoudnormTask,
  startSplitStatsTask,
  updateProgress,
}) {
  if (!splitStatsForPlan) return null;
  const delayOriginalStatsForCpu = shouldDelayOriginalStatsForCpu(plan, canFuseAnyCpuLoudnormWithSplitStats);
  if (!canFuseAnyCpuLoudnormWithSplitStats(plan)) startCpuLoudnormTask(plan, { background: true });
  if (delayOriginalStatsForCpu) return null;
  return startSplitStatsTask(plan, "for paired apply", (line) => {
    const fraction = gpuProgressFraction(line);
    if (fraction !== null) updateProgress(progressBase + measureSpan + normalizeSpan * 0.35 * fraction);
  });
}

async function resolvePairedSplitStats({
  args,
  plan,
  planLabel,
  measureSpan,
  normalizeSpan,
  progressBase,
  splitStatsForPlan,
  splitStatsTask,
  cpuLoudnormValues,
  processingSampleRateFor,
  startSplitStatsTask,
  updateProgress,
}) {
  let activeSplitStatsTask = splitStatsTask;
  let splitStatsCacheInput = null;
  const statsSampleRate = processingSampleRateFor(plan, cpuLoudnormValues);
  if (activeSplitStatsTask && activeSplitStatsTask.statsSampleRate !== statsSampleRate) {
    args.jobLog(`GPU normalize split stats prepass sample rate changed for ${planLabel}: cache=${activeSplitStatsTask.statsSampleRate} runtime=${statsSampleRate}; rerunning stats`);
    try {
      await activeSplitStatsTask.promise;
    } catch (err) {
      args.jobLog(`GPU normalize ignored stale split stats prepass for ${planLabel}: ${err.message}`);
    }
    activeSplitStatsTask = null;
  }
  if (splitStatsForPlan && !activeSplitStatsTask) {
    activeSplitStatsTask = startSplitStatsTask(plan, "after measured values for paired apply", (line) => {
      const fraction = gpuProgressFraction(line);
      if (fraction !== null) updateProgress(progressBase + measureSpan + normalizeSpan * 0.35 * fraction);
    }, cpuLoudnormValues);
  }
  if (activeSplitStatsTask) {
    const statsRes = await activeSplitStatsTask.promise;
    splitStatsCacheInput = statsRes.statsCache || plan.statsCache;
    logProfileStage(args, { scope: "plugin", name: "gpu_source_port_streaming_stats", stream: plan.idx, source_stream: plan.sourceIdx, channels: plan.channels, wall_sec: statsRes.wallSec });
  }
  return { splitStatsCacheInput };
}

async function preparePairedApplyPlan({
  args,
  debugLogging,
  plan,
  measureSpan,
  normalizeSpan,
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
  skipSplitStats = false,
  updateProgress,
}) {
  const planLabel = planLabelFor(plan);
  const splitStatsForPlan = pairedSplitStatsEnabled({ plan, skipSplitStats, canSplitStatsPlan });
  const splitStatsTask = startPairedSplitStatsPrepass({
    plan,
    measureSpan,
    normalizeSpan,
    progressBase,
    splitStatsForPlan,
    canFuseAnyCpuLoudnormWithSplitStats,
    startCpuLoudnormTask,
    startSplitStatsTask,
    updateProgress,
  });
  const measured = await measurePairedApplyLoudnorm({
    args,
    debugLogging,
    plan,
    planLabel,
    measureSpan,
    progressBase,
    durationSeconds,
    splitStatsTask,
    getCpuLoudnormRecord,
    targetI,
    maxGain,
    updateProgress,
  });
  const cpuLoudnormValues = measured.cpuLoudnormValues;
  if (measured.skipReason) {
    return { skipReason: measured.skipReason };
  }
  const { splitStatsCacheInput } = await resolvePairedSplitStats({
    args,
    plan,
    planLabel,
    measureSpan,
    normalizeSpan,
    progressBase,
    splitStatsForPlan,
    splitStatsTask,
    cpuLoudnormValues,
    processingSampleRateFor,
    startSplitStatsTask,
    updateProgress,
  });
  return { cpuLoudnormValues, splitStatsCacheInput };
}

function createPairedApplyPrepTasks({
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
  skipSplitStats = false,
  updateProgress,
}) {
  const fallbackMeasureSpan = fallbackPlan.work * 0.18;
  const originalMeasureSpan = originalPlan.work * 0.18;
  const fallbackNormalizeSpan = fallbackPlan.work * 0.54;
  const originalNormalizeSpan = originalPlan.work * 0.54;
  return {
    fallbackPrepPromise: preparePairedApplyPlan({
      args,
      debugLogging,
      plan: fallbackPlan,
      measureSpan: fallbackMeasureSpan,
      normalizeSpan: fallbackNormalizeSpan,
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
      skipSplitStats,
      updateProgress,
    }),
    originalPrepPromise: preparePairedApplyPlan({
      args,
      debugLogging,
      plan: originalPlan,
      measureSpan: originalMeasureSpan,
      normalizeSpan: originalNormalizeSpan,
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
      skipSplitStats,
      updateProgress,
    }),
  };
}

async function preparePairedApplyPair(opts) {
  const { fallbackPrepPromise, originalPrepPromise } = createPairedApplyPrepTasks(opts);
  const tasks = [fallbackPrepPromise, originalPrepPromise];
  const [fallbackPrep, originalPrep] = await runLimitedParallel(tasks, tasks.length, task => task);
  return {
    fallbackPrep,
    gate: [fallbackPrep, originalPrep].find((item) => item && item.skipReason),
    originalPrep,
  };
}

module.exports = {
  createPairedApplyPrepTasks,
  measurePairedApplyLoudnorm,
  pairedSplitStatsEnabled,
  preparePairedApplyPair,
  preparePairedApplyPlan,
  resolvePairedSplitStats,
  startPairedSplitStatsPrepass,
};
