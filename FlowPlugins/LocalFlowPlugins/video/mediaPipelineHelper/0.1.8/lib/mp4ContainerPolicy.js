"use strict";

const path = require("node:path");
const { installedArtifactVersion } = require("./common");
const { canonicalMp4Language } = require("./media/evidence/mediaMetadataEvidence");

function installedHelperVersion() {
  return installedArtifactVersion(path.resolve(__dirname, ".."));
}

// Direct-Play target video codecs for Plex MP4 publication: HEVC (`hvc1`) and
// AV1 (`av01`, including 10-bit HDR10 / Dolby Vision Profile 10) stay copied;
// legacy codecs (H.264, MPEG-4, VP9, MPEG-2) convert to HEVC (`hvc1`).
const PLEX_DIRECT_VIDEO_CODECS = new Set(["hevc", "av1"]);

// H.265 Annex E `chroma_sample_loc_type` values for 4:2:0 VUI preservation when
// `hevc_nvenc` omits `chroma_loc_info_present_flag`.
const HEVC_CHROMA_SAMPLE_LOC = Object.freeze({
  left: 0,
  center: 1,
  topleft: 2,
  top: 3,
  bottomleft: 4,
  bottom: 5,
});

const YUV420_PIX_FMTS = new Set(["yuv420p", "yuvj420p", "yuv420p10le", "yuv420p12le", "nv12", "p010le"]);

function isPlexDirectVideoCodec(codecName) {
  return PLEX_DIRECT_VIDEO_CODECS.has(String(codecName || "").toLowerCase());
}

function sourceVideoTimescale(streams) {
  for (const stream of streams || []) {
    if ((stream.codec_type || stream.type) !== "video") continue;
    const match = String(stream.time_base || "").match(/^1\/([1-9]\d{0,9})$/);
    if (match && Number(match[1]) > 0 && Number(match[1]) <= 1000000) return match[1];
  }
  return null;
}

function pushPlexMp4VideoTagArgs(outputs, videoOrdinal, targetCodecName) {
  // Apple TV / tvOS / iOS / macOS / Safari Plex Direct Play requires `hvc1`
  // rather than FFmpeg's default `hev1` sample-entry tag on MP4 HEVC tracks.
  if (String(targetCodecName || "").toLowerCase() === "hevc") {
    outputs.push(`-tag:v:${videoOrdinal}`, "hvc1");
  }
}

function pushHevcChromaLocationBsfArgs(outputs, stream, videoOrdinal) {
  const loc = HEVC_CHROMA_SAMPLE_LOC[stream?.chroma_location];
  if (loc === undefined || loc === 0) return;
  if (stream?.pix_fmt && !YUV420_PIX_FMTS.has(stream.pix_fmt)) return;
  outputs.push(`-bsf:v:${videoOrdinal}`, `hevc_metadata=chroma_sample_loc_type=${loc}`);
}

function pushCanonicalMp4StreamLanguageArgs(outputs, streams) {
  (streams || []).forEach((stream, outputIndex) => {
    const rawLang = stream?.tags?.language;
    if (typeof rawLang !== "string" || !rawLang.trim()) return;
    const normalized = canonicalMp4Language(rawLang);
    if (normalized !== rawLang.trim().toLowerCase()) {
      outputs.push(`-metadata:s:${outputIndex}`, `language=${normalized}`);
    }
  });
}

function pushPlexFinalMp4Flags(outputs) {
  // Place `moov` before `mdat` (`+faststart`) for instant Plex Direct Play start
  // over network/VFS mounts while preserving custom metadata tags and DV/HDR atoms.
  outputs.push(
    "-movflags", "+faststart",
    "-movflags", "+use_metadata_tags",
    "-metadata", `media_pipeline_version=${installedHelperVersion()}`,
    "-strict", "-2",
  );
}

function secondsToMicros(value) {
  const match = String(value ?? "0").match(/^(-?)(\d+)(?:\.(\d{1,6}))?$/);
  if (!match) return null;
  const micros = BigInt(match[2]) * 1000000n + BigInt((match[3] || "").padEnd(6, "0") || "0");
  return match[1] ? -micros : micros;
}

function microsToSeconds(micros) {
  const size = micros < 0n ? -micros : micros;
  return `${micros < 0n ? "-" : ""}${size / 1000000n}.${String(size % 1000000n).padStart(6, "0")}`;
}

// FFmpeg stream copy rescales audio from a coarse input time base (Matroska 1/1000)
// to 1/sample_rate through av_rescale_delta(). Its state starts at 0, not
// AV_NOPTS_VALUE, so a first packet exactly one input tick from the rebased origin
// is clamped toward 0 (1ms -> 0.5ms; movenc then floors the edit to 0). Translate
// every input by whole ticks until no copied audio starts at +-1 tick. Relative
// A/V/subtitle timing stays exact; verifiers measure the translation as common_offset.
function coarseAudioStartShift(streams, formatStartTime) {
  const originMicros = secondsToMicros(formatStartTime);
  if (originMicros === null) return null;
  let ticksPerSecond = null;
  const starts = [];
  for (const stream of streams || []) {
    if ((stream.codec_type || stream.type) !== "audio") continue;
    const base = String(stream.time_base || "").match(/^1\/([1-9]\d{0,6})$/);
    const rate = Number(stream.sample_rate);
    if (!base || !/^-?\d+$/.test(String(stream.start_pts ?? "")) || !(rate > Number(base[1]))) continue;
    const scale = BigInt(base[1]);
    if (ticksPerSecond !== null && ticksPerSecond !== scale) return null;
    ticksPerSecond = scale;
    const scaled = originMicros * scale;
    if (scaled % 1000000n !== 0n || 1000000n % scale !== 0n) return null;
    starts.push(BigInt(stream.start_pts) - scaled / 1000000n);
  }
  if (ticksPerSecond === null) return null;
  for (let shift = 0n; shift <= 8n; shift += 1n) {
    if (starts.every(start => start + shift !== 1n && start + shift !== -1n)) {
      if (shift === 0n) return null;
      return microsToSeconds(shift * (1000000n / ticksPerSecond));
    }
  }
  return null;
}

// Prefix one uniform translation to every input of a copy plan.
function shiftedInputs(inputs, shift) {
  if (shift === null) return inputs;
  const shifted = [];
  for (let index = 0; index < inputs.length; index += 1) {
    if (inputs[index] === "-i") shifted.push("-itsoffset", shift);
    shifted.push(inputs[index]);
  }
  return shifted;
}

// FFmpeg rebases an input by its own start time, which a "+nofillin" input does not
// have. State the rebase its sibling inputs get, or its streams stay behind theirs.
function unfilledInputShift(shift, formatStartTime) {
  const micros = (secondsToMicros(shift) ?? 0n) - (secondsToMicros(formatStartTime) ?? 0n);
  return micros === 0n ? null : microsToSeconds(micros);
}

module.exports = {
  HEVC_CHROMA_SAMPLE_LOC,
  PLEX_DIRECT_VIDEO_CODECS,
  coarseAudioStartShift,
  isPlexDirectVideoCodec,
  pushCanonicalMp4StreamLanguageArgs,
  pushHevcChromaLocationBsfArgs,
  pushPlexFinalMp4Flags,
  pushPlexMp4VideoTagArgs,
  shiftedInputs,
  sourceVideoTimescale,
  unfilledInputShift,
};
