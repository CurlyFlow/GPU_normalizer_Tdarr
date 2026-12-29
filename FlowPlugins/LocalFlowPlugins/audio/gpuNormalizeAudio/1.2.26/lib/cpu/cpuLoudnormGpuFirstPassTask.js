"use strict";

const {
  createGpuFirstPassExecutionBackends,
} = require("./cpuLoudnormFirstPassBackends");
const {
  createGpuFirstPassPlan,
} = require("./cpuLoudnormFirstPassPlan");
const {
  loudnormNumber,
} = require("../common");
const { createGpuFirstPassPolicy } = require("./cpuLoudnormFirstPassPolicy");

function compareGpuFirstPassValues(args, planLabel, cpuValues, gpuValues) {
  const keys = ["input_i", "input_tp", "input_lra", "input_thresh", "target_offset"];
  const diffs = keys.map((key) => `${key}=${(loudnormNumber(gpuValues, key) - loudnormNumber(cpuValues, key)).toFixed(4)}`);
  args.jobLog(`GPU normalize first-pass audit ${planLabel}: gpu=${JSON.stringify(gpuValues)} diff_vs_cpu ${diffs.join(" ")}`);
}

function createGpuFirstPassTaskRunner({
  args,
  debugLogging,
  backgroundCpuGroup,
  buildGpuFirstPassInputMeasure,
  buildGpuFirstPassMeasure,
  cpuLoudnormMeasurementStore,
  loudnessSummary,
  planLabelFor,
  processingSampleRateFor,
  runChecked,
  statsCachePathFor,
  trackStatsCachePath,
  wrapRuntimeProfile,
}) {
  const firstPassPolicy = createGpuFirstPassPolicy();
  const runFirstPassBackend = createGpuFirstPassExecutionBackends({
    args,
    debugLogging,
    backgroundCpuGroup,
    buildGpuFirstPassInputMeasure,
    buildGpuFirstPassMeasure,
    firstPassPolicy,
    runChecked,
    wrapRuntimeProfile,
  });
  const compareGpuFirstPassValuesForArgs = (planLabel, cpuValues, gpuValues) => compareGpuFirstPassValues(args, planLabel, cpuValues, gpuValues);

  const runGpuFirstPassMeasure = async (plan, opts = {}) => {
    const background = opts.background === true;
    const writeStatsCache = opts.writeStatsCache === true;
    const planLabel = planLabelFor(plan);
    const firstPassPlan = createGpuFirstPassPlan({
      plan,
      writeStatsCache,
      firstPassPolicy,
      processingSampleRateFor,
      statsCachePathFor,
      trackStatsCachePath,
    });
    const startedAt = Date.now();
    const result = await runFirstPassBackend({
      plan,
      firstPassPlan,
      task: {
        background,
        opts,
        planLabel,
        startedAt,
      },
    });
    if (result.statsSampleRate !== processingSampleRateFor(plan, result.values)) result.statsCache = "";
    return result;
  };

  const startGpuFirstPassTask = (plan, { key, background, queuedAt, opts, measurementStore }) => {
    const store = measurementStore || cpuLoudnormMeasurementStore;
    const planLabel = planLabelFor(plan);
    const task = runGpuFirstPassMeasure(plan, { ...opts, background, queuedAt, writeStatsCache: true }).then((result) => {
      store.publishRecord(key, result);
      if (!background) args.jobLog(`GPU Normalize Audio result: measured ${planLabel}: ${loudnessSummary(result.values)}.`);
      else if (debugLogging) args.jobLog(`GPU normalize GPU loudnorm first pass ${planLabel} prefetched: ${JSON.stringify(result.values)}`);
      return result;
    });
    if (background) {
      task.catch((err) => {
        if (!backgroundCpuGroup.cancelled) args.jobLog(`GPU normalize GPU loudnorm prefetch failed for ${planLabel}: ${err.message}`);
      });
    }
    return task;
  };

  return {
    compareGpuFirstPassValues: compareGpuFirstPassValuesForArgs,
    runGpuFirstPassMeasure,
    startGpuFirstPassTask,
  };
}

module.exports = {
  createGpuFirstPassTaskRunner,
};
