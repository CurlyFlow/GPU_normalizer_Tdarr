"use strict";

const {
  createCpuLoudnormScheduler,
} = require("./cpuLoudnormScheduler");
const {
  createCpuLoudnormTaskRunners,
} = require("./cpuLoudnormTaskRunners");
const {
  createLoudnormMeasurementStore,
} = require("../loudnormMeasurementStore");

function createCpuLoudnormCoordinator({
  args,
  debugLogging,
  gpuFirstPassMeasure,
  gpuFirstPassOriginalOnly,
  gpuFirstPassAudit,
  runChecked,
  wrapRuntimeProfile,
  buildGpuFirstPassInputMeasure,
  buildGpuFirstPassMeasure,
  buildCpuLoudnormMeasure,
  processingSampleRateFor,
  statsCachePathFor,
  trackStatsCachePath,
  sourceChannelsFor,
  planLabelFor,
  loudnessSummary,
  cachedCpuLoudnormForPlan,
  cpuMeasurementAvailability,
  processingPlans,
}) {
  const backgroundCpuGroup = { procs: new Set(), cancelled: false };

  const cpuLoudnormKey = (plan) => `${plan.sourceIdx}:${plan.channels}`;
  const cpuLoudnormMeasurementStore = createLoudnormMeasurementStore({ keyForPlan: cpuLoudnormKey });
  const {
    startGpuFirstPassTask,
    startSingleCpuLoudnormTask,
  } = createCpuLoudnormTaskRunners({
    args,
    debugLogging,
    backgroundCpuGroup,
    buildCpuLoudnormMeasure,
    buildGpuFirstPassInputMeasure,
    buildGpuFirstPassMeasure,
    cpuLoudnormMeasurementStore,
    gpuFirstPassAudit,
    loudnessSummary,
    planLabelFor,
    processingSampleRateFor,
    runChecked,
    statsCachePathFor,
    trackStatsCachePath,
    wrapRuntimeProfile,
  });
  const {
    cancelBackgroundCpu,
    getCpuLoudnormRecord,
    knownCpuLoudnormValues,
    prefetchCpuLoudnormFrom,
    prefetchNextCpuLoudnorm,
    settleCpuLoudnormTasks,
    startCpuLoudnormTask,
  } = createCpuLoudnormScheduler({
    args,
    backgroundCpuGroup,
    cachedCpuLoudnormForPlan,
    cpuMeasurementAvailability,
    cpuLoudnormKey,
    cpuLoudnormMeasurementStore,
    gpuFirstPassMeasure,
    gpuFirstPassOriginalOnly,
    planLabelFor,
    processingPlans,
    startGpuFirstPassTask,
    startSingleCpuLoudnormTask,
  });

  return {
    backgroundCpuGroup,
    cancelBackgroundCpu,
    cpuLoudnormKey,
    cpuLoudnormMeasurementStore,
    getCpuLoudnormRecord,
    knownCpuLoudnormValues,
    prefetchCpuLoudnormFrom,
    prefetchNextCpuLoudnorm,
    settleCpuLoudnormTasks,
    startCpuLoudnormTask,
  };
}

module.exports = {
  createCpuLoudnormCoordinator,
};
