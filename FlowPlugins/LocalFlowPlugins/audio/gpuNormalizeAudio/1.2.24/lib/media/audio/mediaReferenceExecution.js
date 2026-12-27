"use strict";

const assert = require("node:assert/strict");

// Observe the pinned CPU plugin's own CLI events. Never infer its second-pass
// mode from the first-pass JSON or change its executable, arguments or filters.
function createCpuExecutionObserver({ ffmpegPath, prepared, inputs, sourceRate }) {
  const commands = [], exits = [], formats = [], outputRates = [], modes = [];
  let pending = "", failed = null, running = false;
  const reject = message => { failed ||= Error(`CPU normalization execution ${message}`); };
  const nativeLine = line => {
    if (commands.length !== 2 || !running) return;
    const format = /^Output #0, ([a-z0-9_]+), to '(.*)':$/.exec(line.trim());
    if (format) formats.push({ container: format[1], file: format[2] });
    if (formats.length) {
      const audio = /^\s*Stream #0:\d+.*Audio: aac\b.*?, (\d+) Hz,/.exec(line);
      if (audio) outputRates.push(Number(audio[1]));
    }
    const mode = /^Normalization Type:\s+(Linear|Dynamic)$/.exec(line.trim());
    if (mode) modes.push(mode[1].toLowerCase());
    if (formats.length > 1 || outputRates.length > 1 || modes.length > 1) reject("has ambiguous native output");
  };
  const flush = () => { if (pending) nativeLine(pending); pending = ""; };
  const observe = line => {
    if (failed) return;
    if (typeof line !== "string") { reject("has a non-text event"); return; }
    const prefix = `Running ${ffmpegPath} `;
    const closed = `CLI ${ffmpegPath} exited with code: `;
    if (line.startsWith(prefix)) {
      flush();
      if (running || commands.length >= 2 || line.length > 32768) { reject("has invalid command order"); return; }
      commands.push(line.slice(prefix.length));
      running = true;
      return;
    }
    if (line.startsWith(closed)) {
      flush();
      if (!running || line !== `${closed}0`) { reject("did not close successfully"); return; }
      exits.push(0);
      running = false;
      return;
    }
    if (!running) return;
    // Native chunks and progress CRs need not align with lines. Bound one line,
    // not the whole long-media report; retain only the three observed fields.
    for (const piece of line.replace(/\r/g, "\n").split(/(?<=\n)/)) {
      pending += piece;
      if (pending.length > 16384) { reject("output line exceeds its bound"); return; }
      if (pending.endsWith("\n")) { nativeLine(pending.trimEnd()); pending = ""; }
    }
  };
  const finish = (output, measurement, encodedRate) => {
    flush();
    if (failed) throw failed;
    const require = (condition, message) => assert.ok(condition, `CPU normalization execution ${message}`);
    require(!running && commands.length === exits.length && commands.length > 0, "is incomplete");
    const { i, lra, tp, maxGain } = inputs;
    const first = `-i ${prepared} -af loudnorm=I=${i}:LRA=${lra}:TP=${tp}:print_format=json -f null ${process.platform === "win32" ? "NUL" : "/dev/null"}`;
    require(commands[0] === first && measurement, "first-pass command or measurements differ");
    if (output === prepared) {
      require(commands.length === 1 && Number(i) - Number(measurement.input_i) > Number(maxGain), "skip is not gain-authorized");
      return { schema: "tdarr-cpu-execution.v1", outcome: "skipped", commands };
    }
    const filter = `loudnorm=print_format=summary:linear=true:I=${i}:LRA=${lra}:TP=${tp}:`
      + `measured_i=${measurement.input_i}:measured_lra=${measurement.input_lra}:`
      + `measured_tp=${measurement.input_tp}:measured_thresh=${measurement.input_thresh}:offset=${measurement.target_offset}`;
    const second = `-i ${prepared} -map 0 -c copy -c:a aac -b:a 192k -af ${filter} ${output}`;
    require(commands.length === 2 && commands[1] === second, "second-pass command differs");
    require(formats.length === 1 && formats[0].file === output && outputRates.length === 1 && modes.length === 1,
      "native output profile is incomplete");
    require(Number.isSafeInteger(sourceRate) && sourceRate > 0 && Number.isSafeInteger(encodedRate)
      && encodedRate > 0 && outputRates[0] === encodedRate, "native output rate differs");
    return { schema: "tdarr-cpu-execution.v1", outcome: "normalized", commands,
      normalizationMode: modes[0], processingRate: modes[0] === "dynamic" ? 192000 : sourceRate,
      encodedRate, container: formats[0].container };
  };
  return { observe, finish };
}

module.exports = { createCpuExecutionObserver };
