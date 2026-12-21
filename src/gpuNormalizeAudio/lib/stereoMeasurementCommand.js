"use strict";

const assert = require("node:assert/strict");
const path = require("node:path");
const { stereoReferenceRecipe } = require("./media/audio/mediaAudioReferenceRecipe");
const { niceCommand } = require("./common");
const { renderShellCommand } = require("./commandRenderer");

// Match the prepared reference domain without a long-lived PCM bridge file.
// A decoder/filter reconfiguration must not restart the independent meter.
function buildStereoLoudnormMeasure({ args, plan, filter, progressArgs, niceLevel }) {
  assert.ok(plan.stereoFallback && plan.channels === 2);
  assert.ok(Number.isSafeInteger(plan.sourceAudioIdx) && plan.sourceAudioIdx >= 0);
  assert.equal(plan.sourceInput, args.inputFileObj._id);
  const source = args.inputFileObj.ffProbeData.streams.filter(stream => stream.codec_type === "audio")[plan.sourceAudioIdx];
  assert.ok(source, "Stereo measurement source stream is missing");
  const rebasePositiveStart = [".mp4", ".mov", ".m4a"].includes(path.extname(plan.sourceInput).toLowerCase())
    && Number(source.start_pts) > 0;
  const preparation = stereoReferenceRecipe(plan.sourceInput, "reference-input.mkv", plan.sourceAudioIdx, { rebasePositiveStart });
  const producer = renderShellCommand([args.ffmpegPath, ...preparation.args, "-f", "matroska", "pipe:1"]);
  const meter = renderShellCommand([args.ffmpegPath, "-hide_banner", "-nostats", "-nostdin", ...progressArgs,
    "-y", "-f", "matroska", "-i", "pipe:0", "-map", "0:a:0", "-vn", "-sn", "-dn",
    "-af", filter, "-c:a", "pcm_f32le", "-f", "null", args.platform === "win32" ? "NUL" : "/dev/null"]);
  return `set -o pipefail; ${niceCommand(producer, niceLevel)} | ${niceCommand(meter, niceLevel)}`;
}

module.exports = { buildStereoLoudnormMeasure };
