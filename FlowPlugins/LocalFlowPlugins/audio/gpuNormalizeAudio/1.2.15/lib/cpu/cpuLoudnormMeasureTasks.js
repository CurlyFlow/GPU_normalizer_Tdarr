"use strict";

const {
  parseLoudnormJson,
} = require("../common");
const {
  validateLoudnormValues,
} = require("./cpuLoudnormTaskUtils");

function createCpuLoudnormMeasureTaskRunners({
  args,
  debugLogging,
  backgroundCpuGroup,
  buildCpuLoudnormMeasure,
  compareGpuFirstPassValues,
  cpuLoudnormMeasurementStore,
  gpuFirstPassAudit,
  loudnessSummary,
  planLabelFor,
  runGpuFirstPassMeasure,
  runChecked,
}) {
  const startSingleCpuLoudnormTask = (plan, { key, background, queuedAt, opts, measurementStore }) => {
    const store = measurementStore || cpuLoudnormMeasurementStore;
    const planLabel = planLabelFor(plan);
    const task = (async () => {
      const startedAt = Date.now();
      const measureRes = await runChecked(buildCpuLoudnormMeasure(plan, { background }), {
        label: `${background ? "prefetch " : ""}CPU loudnorm first pass ${planLabel}`,
        capturePath: plan.measureErr,
        logOnSuccess: debugLogging && !background,
        processGroup: backgroundCpuGroup,
        parseLine: background ? undefined : opts.parseLine,
      });
      const values = parseLoudnormJson(measureRes.output);
      validateLoudnormValues(values);
      if (gpuFirstPassAudit) {
        const gpuAudit = await runGpuFirstPassMeasure(plan, { background, writeStatsCache: false });
        compareGpuFirstPassValues(planLabel, values, gpuAudit.values);
      }
      const result = {
        values,
        wallSec: measureRes.wallSec,
        source: background ? "prefetched" : "measured",
        background,
        queuedSec: (startedAt - queuedAt) / 1000,
      };
      store.publishRecord(key, result);
      if (!background) args.jobLog(`GPU Normalize Audio result: measured ${planLabel}: ${loudnessSummary(values)}.`);
      else if (debugLogging) args.jobLog(`GPU normalize CPU loudnorm first pass ${planLabel} prefetched: ${JSON.stringify(values)}`);
      return result;
    })();
    if (background) {
      task.catch((err) => {
        if (!backgroundCpuGroup.cancelled) args.jobLog(`GPU normalize CPU loudnorm prefetch failed for ${planLabel}: ${err.message}`);
      });
    }
    store.publishTask(key, task);
    return task;
  };

  return {
    startSingleCpuLoudnormTask,
  };
}

module.exports = {
  createCpuLoudnormMeasureTaskRunners,
};
