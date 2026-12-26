"use strict";

const {
  runFirstReadyApplyPlan,
} = require("./pairedApplyFirstReadyPlan");
const { runLimitedParallel } = require("../runtime/runtimeExecution");

async function runFirstReadyPairedApply({
  args,
  debugLogging,
  fallbackPlan,
  originalPlan,
  fallbackPrepPromise,
  originalPrepPromise,
  originalNice = 0,
  progressBase,
  stereoNice = 0,
  buildStreamingDecodeCommand,
  buildStreamingEncodeCommand,
  buildStreamingGpuPlan,
  persistentStatsToApply = false,
  wrapRuntimeProfile,
  runShell,
  skipNormalization,
  updateProgress,
}) {
  if (persistentStatsToApply) {
    args.jobLog("GPU normalize paired apply persistent-runtime scout enabled; waiting for both gain gates before per-stream stats+apply.");
    const prepTasks = [
      fallbackPrepPromise.then((prep) => ({ plan: fallbackPlan, prep })),
      originalPrepPromise.then((prep) => ({ plan: originalPlan, prep })),
    ];
    const readyPlans = await runLimitedParallel(prepTasks, prepTasks.length, task => task);
    await runLimitedParallel(readyPlans, readyPlans.length, async (ready) => ready.prep.skipReason
      ? skipNormalization(ready.plan, ready.prep.skipReason) : runFirstReadyApplyPlan({
        args,
        debugLogging,
        plan: ready.plan,
        prep: ready.prep,
        niceLevel: ready.plan.stereoFallback ? stereoNice : originalNice,
        progressBase,
        buildStreamingDecodeCommand,
        buildStreamingEncodeCommand,
        buildStreamingGpuPlan,
        persistentStatsToApply,
        wrapRuntimeProfile,
        runShell,
        updateProgress,
      }));
    return { completed: true };
  }

  args.jobLog("GPU normalize paired apply first-ready scout enabled; starting each final-mux apply as soon as its gain gate is ready.");
  const startWhenReady = (plan, prepPromise) => prepPromise.then((prep) => {
    if (prep.skipReason) return skipNormalization(plan, prep.skipReason);
    return runFirstReadyApplyPlan({
      args,
      debugLogging,
      plan,
      prep,
      niceLevel: plan.stereoFallback ? stereoNice : originalNice,
      progressBase,
      buildStreamingDecodeCommand,
      buildStreamingEncodeCommand,
      buildStreamingGpuPlan,
      persistentStatsToApply: false,
      wrapRuntimeProfile,
      runShell,
      updateProgress,
    });
  });
  const applyPromises = [
    startWhenReady(fallbackPlan, fallbackPrepPromise),
    startWhenReady(originalPlan, originalPrepPromise),
  ];
  await runLimitedParallel(applyPromises, applyPromises.length, task => task);
  return { completed: true };
}

module.exports = {
  runFirstReadyPairedApply,
};
