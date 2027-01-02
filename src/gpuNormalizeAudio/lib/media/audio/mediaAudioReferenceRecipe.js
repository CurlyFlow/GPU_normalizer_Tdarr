"use strict";

const path = require("node:path");

// The benchmark and runtime must prepare the same independent reference input.
function stereoReferenceRecipe(input, output, sourceAudioIndex, { rebasePositiveStart = false } = {}) {
  const forceMatroska = [".mov", ".mp4"].includes(path.extname(output).toLowerCase());
  const filter = rebasePositiveStart ? "aformat=channel_layouts=stereo,asettb=1/sr,asetpts=N" : "aformat=channel_layouts=stereo";
  return {
    recipe: { kind: "stereo-source", sourceAudioIndex, filter,
      rate: 192000, codec: "pcm_f64le", container: forceMatroska ? "matroska" : "auto",
      ...(rebasePositiveStart ? { rebasePositiveStart: true } : {}) },
    args: ["-hide_banner", "-nostats", "-nostdin", "-y", "-i", input,
      "-map", `0:a:${sourceAudioIndex}`, "-vn", "-sn", "-dn", "-af", filter,
      "-ar", "192000", "-c:a", "pcm_f64le", ...(forceMatroska ? ["-f", "matroska"] : [])],
  };
}

function singleAudioReferenceRecipe(input, sourceAudioIndex, { rebasePositiveStart = false, remapChannelLayout = "" } = {}) {
  const sourceExt = path.extname(input).toLowerCase();
  const extension = [".mp4", ".mov", ".m4a"].includes(sourceExt) ? sourceExt : ".mkv";
  const avoidNegativeTs = rebasePositiveStart ? "make_zero" : "disabled";
  if (remapChannelLayout) {
    const filter = rebasePositiveStart
      ? `channelmap=channel_layout=${remapChannelLayout},asettb=1/sr,asetpts=N`
      : `channelmap=channel_layout=${remapChannelLayout}`;
    // Keep the source filename extension so Tdarr CPU normalizeAudio emits the
    // matching output container (e.g. MP4 elst trimming), while writing lossless
    // WavPack in Matroska bytes so channel_layout=5.1/5.0 survives without loss.
    return { extension,
      recipe: { kind: "single-audio-source", sourceAudioIndex, codec: "wavpack", container: "matroska",
        filter, remapChannelLayout, copyts: !rebasePositiveStart, avoid_negative_ts: avoidNegativeTs,
        ...(rebasePositiveStart ? { rebasePositiveStart: true } : {}) },
      args: ["-hide_banner", "-nostats", "-nostdin", "-y", ...(rebasePositiveStart ? [] : ["-copyts"]), "-i", input,
        "-map", `0:a:${sourceAudioIndex}`, "-vn", "-sn", "-dn", "-af", filter,
        "-c:a", "wavpack", "-compression_level", "0",
        "-avoid_negative_ts", avoidNegativeTs, "-f", "matroska"] };
  }
  const container = extension === ".mkv" ? "matroska" : extension === ".mov" ? "mov" : "mp4";
  return { extension,
    recipe: { kind: "single-audio-source", sourceAudioIndex, codec: "copy", container,
      copyts: !rebasePositiveStart, avoid_negative_ts: avoidNegativeTs,
      ...(rebasePositiveStart ? { rebasePositiveStart: true } : {}) },
    args: ["-hide_banner", "-nostats", "-nostdin", "-y", ...(rebasePositiveStart ? [] : ["-copyts"]), "-i", input,
      "-map", `0:a:${sourceAudioIndex}`, "-vn", "-sn", "-dn", "-c:a", "copy",
      "-avoid_negative_ts", avoidNegativeTs, "-f", container] };
}

module.exports = { stereoReferenceRecipe, singleAudioReferenceRecipe };
