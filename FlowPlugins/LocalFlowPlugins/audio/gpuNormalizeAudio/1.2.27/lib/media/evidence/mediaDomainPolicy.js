"use strict";

const { isRegeneratedChapterCarrier } = require("../../audio/audioChannelHelpers");

// Codec-internal rate-control and timing hints stripped only on transcoded video streams.
const TRANSCODE_EPHEMERAL_SIDE_DATA = new Set(["CPB properties", "GOP timecode"]);

const SACRED_VIDEO_SIDE_DATA_RE = /HDR Dynamic Metadata|DOVI|Dolby Vision|Mastering display|Content light|Display Matrix|displaymatrix|Spherical|Stereo 3D|Ambient viewing|ICC Profile|Closed Captions/i;

function classifyVideoSideData(list) {
  const sacred = [];
  const ephemeral = [];
  const unknown = [];
  for (const entry of Array.isArray(list) ? list : []) {
    const type = String(entry?.side_data_type || "").trim();
    if (SACRED_VIDEO_SIDE_DATA_RE.test(type)) {
      sacred.push(type);
    } else if (TRANSCODE_EPHEMERAL_SIDE_DATA.has(type)) {
      ephemeral.push(type);
    } else {
      unknown.push(type || "unknown");
    }
  }
  return { sacred, ephemeral, unknown };
}

function stripRegeneratedChapterCarrier(media, streams = media?.streams || []) {
  if (!Array.isArray(streams)) return { streams: [], stripped: false };
  const isMov = String(media?.format?.format_name || "").split(",").includes("mov");
  const hasChapters = Array.isArray(media?.chapters) && media.chapters.length > 0;
  if (!isMov || !hasChapters) return { streams, stripped: false };
  const carriers = streams.filter((stream) => isRegeneratedChapterCarrier("mp4", stream));
  if (carriers.length !== 1) return { streams, stripped: false };
  return {
    streams: streams.filter((stream) => !isRegeneratedChapterCarrier("mp4", stream)),
    stripped: true,
  };
}

module.exports = {
  TRANSCODE_EPHEMERAL_SIDE_DATA,
  SACRED_VIDEO_SIDE_DATA_RE,
  classifyVideoSideData,
  stripRegeneratedChapterCarrier,
};
