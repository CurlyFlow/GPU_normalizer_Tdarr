"use strict";

const {
  q,
} = require("../common");

function createRuntimeExecution({
  args,
  base,
  runId,
  workDir,
  runShell,
  planLabelFor,
  diagnostics,
}) {
  const runChecked = async (command, opts) => {
    const res = await runShell(command, { args, ...opts });
    if (!(opts.allowedCodes || [0]).includes(res.code)) throw new Error(`${opts.label} failed`);
    return res;
  };

  const {
    nsysBin = "nsys",
    nsysRuntimeProfile = false,
    nsysTrace = "cuda,osrt,nvtx",
    nsysSample = "none",
    nsysOutputDir = workDir,
  } = diagnostics || {};
  const wrapRuntimeProfile = (command, plan, label) => {
    if (!nsysRuntimeProfile) return command;
    const profileBase = `${nsysOutputDir}/${base}.gpu-normalize.${runId}.${label}.stream${plan.idx}`.replace(/[^A-Za-z0-9_./-]/g, "_");
    args.jobLog(`GPU normalize Nsight Systems profile enabled for ${planLabelFor(plan)}: ${profileBase}.nsys-rep`);
    return [
      "mkdir", "-p", q(nsysOutputDir), "&&",
      q(nsysBin), "profile",
      "--force-overwrite=true",
      "--export=sqlite",
      `--trace=${q(nsysTrace)}`,
      `--sample=${q(nsysSample)}`,
      `--output=${q(profileBase)}`,
      command,
    ].join(" ");
  };

  return {
    runChecked,
    wrapRuntimeProfile,
  };
}

async function runLimitedParallel(items, limit, worker, opts = {}) {
  const results = new Array(items.length);
  let nextIndex = 0;
  let firstError;
  let failed = false;
  let notifiedError = false;
  const workerCount = Math.min(limit, items.length);
  const runners = Array.from({ length: workerCount }, async () => {
    while (nextIndex < items.length && !failed) {
      const idx = nextIndex;
      nextIndex += 1;
      try {
        results[idx] = await worker(items[idx], idx);
      } catch (err) {
        if (!failed) { firstError = err; failed = true; }
        if (!notifiedError && typeof opts.onError === "function") {
          notifiedError = true;
          opts.onError(err);
        }
      }
    }
  });
  // Failure notifications may throw too; neither path releases started siblings.
  await Promise.allSettled(runners);
  if (failed) throw firstError;
  return results;
}

module.exports = {
  createRuntimeExecution,
  runLimitedParallel,
};
