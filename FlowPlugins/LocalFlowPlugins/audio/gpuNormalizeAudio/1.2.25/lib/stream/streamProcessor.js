"use strict";

const { createStreamRouteStrategy } = require("./streamRouteStrategies");
const { createStreamRoutePolicy } = require("./streamRoutePolicy");
const { sleep } = require("../shell");

function prefetchInitialCpuLoudnorm({ earlyCpuPrefetch, earlyCpuPrefetchLimit, pairStereoFallbackApply, prefetchCpuLoudnormFrom }) {
  if (!earlyCpuPrefetch) return 0;
  const prefetchStart = pairStereoFallbackApply ? 0 : 1;
  const prefetchLimit = pairStereoFallbackApply ? Math.max(earlyCpuPrefetchLimit, 2) : earlyCpuPrefetchLimit;
  return prefetchCpuLoudnormFrom(prefetchStart, prefetchLimit, "before first GPU stream starts") || 0;
}

function createStreamProcessor(streamPipelineInterfaces) {
  const { execution, pairedApply, plans, prefetch, progress, stats } = streamPipelineInterfaces;
  const policy = createStreamRoutePolicy({
    gpuFirstPassMeasure: execution.gpuFirstPassMeasure,
    gpuFirstPassOriginalOnly: execution.gpuFirstPassOriginalOnly,
    processingPlans: plans.processingPlans,
    canSplitStatsPlan: stats.canSplitStatsPlan,
    pairedFallbackApplyPartner: pairedApply.pairedFallbackApplyPartner,
  });
  const processStreams = async () => {
    const prefetchedCpuTasks = prefetchInitialCpuLoudnorm({
      earlyCpuPrefetch: prefetch.earlyCpuPrefetch,
      earlyCpuPrefetchLimit: prefetch.earlyCpuPrefetchLimit,
      pairStereoFallbackApply: pairedApply.pairStereoFallbackApply,
      prefetchCpuLoudnormFrom: prefetch.prefetchCpuLoudnormFrom,
    });
    const headstartMs = prefetchedCpuTasks > 0 ? policy.cpuLoudnormHeadstartMs : 0;
    if (headstartMs > 0) {
      execution.args.jobLog(`GPU normalize waiting ${headstartMs}ms CPU loudnorm headstart before first GPU stream starts`);
      await sleep(headstartMs);
    }
    progress.updateProgress(0, true);
    const streamExecutionContext = {
      commands: streamPipelineInterfaces.commands,
      execution,
      output: streamPipelineInterfaces.output,
      pairedApply,
      plans,
      policy,
      prefetch,
      progress,
      stats,
    };
    const routeStrategy = createStreamRouteStrategy(policy);
    streamExecutionContext.route = routeStrategy;
    return await routeStrategy.run(streamExecutionContext);
  };
  return { processStreams };
}

module.exports = { createStreamProcessor };
