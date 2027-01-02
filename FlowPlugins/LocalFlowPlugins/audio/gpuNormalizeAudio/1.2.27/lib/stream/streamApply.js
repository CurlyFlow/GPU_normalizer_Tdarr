"use strict";

const { gpuProgressFraction, logProfileStage, niceCommand } = require("../common");
const { finishCompletedStream } = require("./streamCompletionTelemetry");

async function runStreamingApply(streamCtx, { planState, splitStatsForPlan, measurement }) {
  const { commands, execution, plans, policy, progress } = streamCtx;
  const { completedWork, onPlanGpuProgress, plan, planLabel, spans, streamStartedAt } = planState;
  const { args } = execution;
  const fallbackNice = plan.stereoFallback ? policy.fallbackApplyNice : 0;
  const decodeCommand = commands.buildStreamingDecodeCommand(plan, measurement.cpuLoudnormValues);
  const encodeCommand = commands.buildStreamingEncodeCommand(plan, measurement.cpuLoudnormValues);
  const statsCacheInput = (splitStatsForPlan || measurement.firstPassStatsCacheInput)
    ? (measurement.splitStatsCacheInput || measurement.firstPassStatsCacheInput || plan.statsCache)
    : "";
  const gpuPlan = commands.buildStreamingGpuPlan(
    plan, measurement.cpuLoudnormValues, decodeCommand, encodeCommand, statsCacheInput,
  );
  const runtimeCommand = niceCommand(gpuPlan, fallbackNice);
  if (fallbackNice > 0) args.jobLog(`GPU normalize lowering parallel serial stereo fallback apply priority with nice ${fallbackNice}`);
  const gpuRes = await commands.runShell(commands.wrapRuntimeProfile(runtimeCommand, plan, "streaming"), {
    args,
    label: `GPU streaming normalize ${planLabel}`,
    allowedCodes: [0, 42],
    capturePath: plan.sourceErr,
    logOnSuccess: execution.debugLogging,
    parseLine: (line) => {
      const fraction = gpuProgressFraction(line);
      if (fraction !== null) {
        progress.updateProgress(completedWork + spans.measure + spans.decode + spans.normalize * fraction);
        if (typeof onPlanGpuProgress === "function") onPlanGpuProgress(plan, fraction);
      }
    },
  });
  logProfileStage(args, { scope: "plugin", name: "gpu_source_port_streaming", stream: plan.idx, source_stream: plan.sourceIdx, channels: plan.channels, wall_sec: gpuRes.wallSec });
  if (splitStatsForPlan || measurement.firstPassStatsCacheInput) logProfileStage(args, { scope: "plugin", name: "gpu_source_port_streaming_total", stream: plan.idx, source_stream: plan.sourceIdx, channels: plan.channels, wall_sec: (Date.now() - streamStartedAt) / 1000 });
  if (gpuRes.code === 42) throw new Error(`GPU gain gate disagrees with the measured per-stream decision on ${planLabel}`);
  if (gpuRes.code !== 0) throw new Error(`GPU streaming normalize failed on ${planLabel}`);
  progress.updateProgress(completedWork + spans.measure + spans.decode + spans.normalize + spans.encode, true);
  await finishCompletedStream({
    args, plan, planLabel, describePlan: plans.describePlan, streamStartedAt,
    cleanupFiles: commands.cleanupFilesForPlan(plan).filter((file) => file !== plan.normalizedAudio),
    runChecked: commands.runChecked,
  });
}

module.exports = { runStreamingApply };
