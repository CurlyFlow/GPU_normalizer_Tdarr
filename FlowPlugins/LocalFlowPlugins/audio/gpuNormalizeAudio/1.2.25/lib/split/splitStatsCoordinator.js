"use strict";

const {
  createSplitStatsConfig,
} = require("./splitStatsConfig");
const {
  createSplitStatsPolicy,
} = require("./splitStatsPolicy");
const {
  createSplitStatsTaskStarters,
} = require("./splitStatsTaskStarters");
const {
  cancelShellProcessGroup,
} = require("../shell");

function createSplitStatsCoordinator({
  args,
  debugLogging,
  gpuFirstPassMeasure,
  fallbackPlans,
  audioPlans,
  processingPlans,
  processingOrder,
  needsInlineStereoDownmix,
  usesStereoFallbackSourcePath,
  processingSampleRateFor,
  trackStatsPaths,
  buildStatsRuntimePlan,
  loudnormFilter,
  decodeAudioArgs,
  runShell,
  wrapRuntimeProfile,
  planLabelFor,
  cpuLoudnormMeasurementStore,
  cpuLoudnormKey,
  knownCpuLoudnormValues,
  startCpuLoudnormTask,
  splitStatsConfig: providedSplitStatsConfig,
  splitStatsPolicy: providedSplitStatsPolicy,
}) {
  const splitStatsTasks = new Map();
  const splitStatsResults = new Map();
  const splitStatsGroup = { procs: new Set(), cancelled: false };
  const retainSplitStatsTask = (key, taskRecord) => {
    splitStatsTasks.set(key, taskRecord);
    // Prefetch and paired partners may fail before their consumer is ready.
    // Observe without replacing the promise or hiding its error from waiters.
    taskRecord.promise.catch(() => {});
  };

  const splitStatsConfig = providedSplitStatsConfig || createSplitStatsConfig({
    args,
    fallbackPlans,
  });
  const {
    pairStereoFallbackSplitStatsFuseMeasure,
    splitPrefetchNextStatsAtProgress,
    splitPrefetchNextStatsDuringStats,
  } = splitStatsConfig;

  const {
    canFuseAnyCpuLoudnormWithSplitStats,
    canFuseCpuLoudnormWithSplitStats,
    canFuseOriginalCpuLoudnormWithSplitStats,
    canSplitStatsPlan,
    createPrefetchNextSplitStats,
    pairedSplitStatsPartner,
    splitStatsKey,
  } = providedSplitStatsPolicy || createSplitStatsPolicy({
    splitStatsConfig,
    gpuFirstPassMeasure,
    fallbackPlans,
    audioPlans,
    processingPlans,
    processingOrder,
    needsInlineStereoDownmix,
    usesStereoFallbackSourcePath,
  });

  const startTask = createSplitStatsTaskStarters({
    args,
    debugLogging,
    usesStereoFallbackSourcePath,
    processingSampleRateFor,
    trackStatsPaths,
    buildStatsRuntimePlan,
    loudnormFilter,
    runShell: (command, options) => runShell(command, { ...options, processGroup: splitStatsGroup }),
    planLabelFor,
    knownCpuLoudnormValues,
    cpuLoudnormMeasurementStore,
    cpuLoudnormKey,
    splitStatsKey,
    splitStatsResults,
    splitStatsTasks,
    retainSplitStatsTask,
    splitStatsConfig,
    decodeAudioArgs,
    wrapRuntimeProfile,
    canFuseOriginalCpuLoudnormWithSplitStats,
    canFuseAnyCpuLoudnormWithSplitStats,
    pairedSplitStatsPartner,
    pairStereoFallbackSplitStatsFuseMeasure,
  });
  const startSplitStatsTask = (...params) => {
    if (splitStatsGroup.cancelled) throw new Error("GPU normalize job work was cancelled");
    return startTask(...params);
  };

  const prefetchNext = createPrefetchNextSplitStats(startSplitStatsTask, {
    knownCpuLoudnormValues,
    startCpuLoudnormTask,
  });

  return {
    canFuseAnyCpuLoudnormWithSplitStats,
    canFuseCpuLoudnormWithSplitStats,
    canFuseOriginalCpuLoudnormWithSplitStats,
    canSplitStatsPlan,
    cancelSplitStats: () => cancelShellProcessGroup(splitStatsGroup),
    prefetchNextSplitStats: (...params) => !splitStatsGroup.cancelled && prefetchNext(...params),
    settleSplitStatsTasks: () => Promise.allSettled(Array.from(splitStatsTasks.values(), (task) => task.promise)),
    splitPrefetchNextStatsDuringStats,
    splitPrefetchNextStatsAtProgress,
    startSplitStatsTask,
  };
}

module.exports = {
  createSplitStatsCoordinator,
};
