"use strict";

const {
  createCpuLoudnormCoordinator,
} = require("../cpu/cpuLoudnorm");
const {
  cachedCpuLoudnorm,
} = require("./pluginBootstrap");

function createPluginCpuLoudnormContext({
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
  processingPlans,
  cpuMeasurementAvailability,
}) {
  return createCpuLoudnormCoordinator({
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
    cachedCpuLoudnormForPlan: (plan) => cachedCpuLoudnorm(args, plan.sourceIdx, plan.channels, sourceChannelsFor(plan) === plan.channels),
    cpuMeasurementAvailability,
    processingPlans,
  });
}

module.exports = {
  createPluginCpuLoudnormContext,
};
