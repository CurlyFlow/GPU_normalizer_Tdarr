"use strict";

const path = require("node:path");
const { installedArtifactVersion } = require("../common");
const {
  coarseAudioStartShift,
  pushCanonicalMp4StreamLanguageArgs,
  pushPlexMp4VideoTagArgs,
  shiftedInputs,
  sourceVideoTimescale,
  unfilledInputShift,
} = require("../output/containerPromotionPolicy");

function installedHelperVersion() {
  return installedArtifactVersion(path.resolve(__dirname, "../.."));
}

// Direct-Play target video codecs for Plex MP4 publication: HEVC (`hvc1`) and
// AV1 (`av01`, including 10-bit HDR10 / Dolby Vision Profile 10) stay copied;
// legacy codecs (H.264, MPEG-4, VP9, MPEG-2) convert to HEVC (`hvc1`).
const PLEX_DIRECT_VIDEO_CODECS = new Set(["hevc", "av1"]);
const INTERLACED_FIELD_ORDERS = new Set(["tt", "bb", "tb", "bt"]);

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

function isInterlacedVideoStream(stream) {
  return INTERLACED_FIELD_ORDERS.has(String(stream?.field_order || "").toLowerCase());
}

function shouldConvertVideoStream(stream) {
  const codec = String(stream?.codec_name || "").toLowerCase();
  if (isPlexDirectVideoCodec(codec)) return false;
  if (isInterlacedVideoStream(stream)) {
    if (codec === "h264") return false;
    throw new Error(`Interlaced ${stream?.codec_name || "unknown"} video cannot be transcoded to HEVC without deinterlacing; original retained`);
  }
  return true;
}

function pushHevcChromaLocationBsfArgs(outputs, stream, videoOrdinal) {
  const loc = HEVC_CHROMA_SAMPLE_LOC[stream?.chroma_location];
  if (loc === undefined || loc === 0) return;
  if (stream?.pix_fmt && !YUV420_PIX_FMTS.has(stream.pix_fmt)) return;
  outputs.push(`-bsf:v:${videoOrdinal}`, `hevc_metadata=chroma_sample_loc_type=${loc}`);
}

function pushPlexFinalMp4Flags(outputs) {
  // Place `moov` before `mdat` (`+faststart`) for instant Plex Direct Play start
  // over network/VFS mounts while preserving custom metadata tags and DV/HDR atoms.
  // Disable automatic `tmcd` data track synthesis when video carries a `timecode` tag.
  outputs.push(
    "-movflags", "+faststart",
    "-movflags", "+use_metadata_tags",
    "-write_tmcd", "0",
    "-metadata", `media_pipeline_version=${installedHelperVersion()}`,
    "-strict", "-2",
  );
}

module.exports = {
  coarseAudioStartShift,
  isInterlacedVideoStream,
  isPlexDirectVideoCodec,
  pushCanonicalMp4StreamLanguageArgs,
  pushHevcChromaLocationBsfArgs,
  pushPlexFinalMp4Flags,
  pushPlexMp4VideoTagArgs,
  shiftedInputs,
  shouldConvertVideoStream,
  sourceVideoTimescale,
  unfilledInputShift,
};
