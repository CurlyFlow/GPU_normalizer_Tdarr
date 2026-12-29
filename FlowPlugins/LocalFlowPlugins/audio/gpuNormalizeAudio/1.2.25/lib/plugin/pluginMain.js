"use strict";

const {
  runShell,
} = require("../shell");
const {
  logProfileStage,
} = require("../common");
const {
  runResourceTask,
} = require("../concurrencyLock");
const {
  createPluginRuntimeCommandContext,
} = require("./pluginRuntimeCommandContext");
const {
  createPluginStatsCoordinatorContext,
} = require("./pluginStatsCoordinatorContext");
const {
  createPluginProcessingContext,
} = require("./pluginProcessingContext");
const {
  createPluginMainSetup,
} = require("./pluginMainSetup");
const {
  runTargetedVersionRefresh,
} = require("../versionRefresh");

async function runGpuNormalizePlugin(args, {
  details,
  pluginRoot,
}) {
  const pluginStartedAt = Date.now();
  const runtimeRoot = `${pluginRoot}/runtime`;
  const runtimeBin = `${runtimeRoot}/bin`;
  const runtimeCuda = `${runtimeRoot}/cuda`;

  const setup = createPluginMainSetup({
    args,
    runtimeBin,
    details,
  });
  if (setup.earlyResult) return setup.earlyResult;
  if (setup.targetedRefresh) {
    return await runTargetedVersionRefresh({
      args,
      refreshPlan: setup.targetedRefresh,
      runtimeConfig: setup.runtimeConfig,
      pluginStartedAt,
      runShell,
    });
  }

  const {
    planSetup,
    preflight,
    runtimeConfig,
  } = setup;
  const pluginRunContext = {
    core: {
      args,
      pluginStartedAt,
      runtimeCuda,
      runShell,
    },
    planSetup,
    preflight,
    runtimeConfig,
  };
  const runtimeContext = createPluginRuntimeCommandContext(pluginRunContext);
  const statsContext = createPluginStatsCoordinatorContext(pluginRunContext, runtimeContext);
  const processingContext = createPluginProcessingContext(pluginRunContext, runtimeContext, statsContext);
  const {
    finalizeOutput,
    isPairedDirectMuxCompleted,
    processStreams,
  } = processingContext;

  try {
    const streamResult = planSetup.audioPlans.length > 0
      ? await runResourceTask(args, "gpu", async () => {
        if (planSetup.updateProgress && typeof planSetup.updateProgress.markActive === "function") planSetup.updateProgress.markActive();
        try {
          return await processStreams();
        } finally {
          statsContext.cancelBackgroundWork();
          await statsContext.settleBackgroundTasks();
        }
      })
      : { completedWork: 0, directMuxCompleted: false };
    if (streamResult.outputResult) return streamResult.outputResult;
    return await runResourceTask(args, "cpu", () => {
      if (planSetup.updateProgress && typeof planSetup.updateProgress.markActive === "function") planSetup.updateProgress.markActive();
      return finalizeOutput({
        completedWork: streamResult.completedWork,
        muxWork: planSetup.muxWork,
        directMuxCompleted: streamResult.directMuxCompleted || isPairedDirectMuxCompleted(),
      });
    });
  } catch (err) {
    if (err.preserveMediaEvidence === true) {
      args.jobLog("Original-relative verification held; candidate and evidence retained for diagnosis, not publication.");
    } else try {
      const cleanupFailedRes = await runShell(planSetup.cleanupAll, { args, label: "cleanup failed GPU normalize outputs" });
      logProfileStage(args, { scope: "plugin", name: "cleanup_failed", wall_sec: cleanupFailedRes.wallSec, exit_code: cleanupFailedRes.code });
    } catch (cleanupErr) {
      args.jobLog(`GPU normalize cleanup after failure failed: ${cleanupErr.message}`);
    }
    throw err;
  }
}

module.exports = {
  runGpuNormalizePlugin,
};
