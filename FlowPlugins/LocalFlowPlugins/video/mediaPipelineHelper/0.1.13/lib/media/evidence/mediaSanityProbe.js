"use strict";

const path = require("node:path");
const { fileStat } = require("./mediaDigestCore");
const { inspectMedia } = require("./mediaSourceProbe");
const { isOutOfDurationMp4Chapter } = require("../container/mediaIsoCarriers");

function parseTagDuration(value) {
  const match = String(value || "").trim().match(/^(\d+):(\d{2}):(\d{2}(?:\.\d+)?)$/);
  if (!match) return null;
  const seconds = Number(match[1]) * 3600 + Number(match[2]) * 60 + Number(match[3]);
  return Number.isFinite(seconds) && seconds > 0 ? seconds : null;
}

function streamTagDuration(tags) {
  if (!tags || typeof tags !== "object") return null;
  const direct = parseTagDuration(tags.DURATION || tags.duration);
  if (direct !== null) return direct;
  for (const [key, value] of Object.entries(tags)) {
    if (/^duration-[a-z0-9_-]+$/i.test(key)) {
      const parsed = parseTagDuration(value);
      if (parsed !== null) return parsed;
    }
  }
  return null;
}

function finiteDuration(media) {
  const avStreams = (media?.streams || []).filter(
    stream => stream.codec_type === "video" || stream.codec_type === "audio",
  );
  const avDurs = avStreams
    .map((stream) => {
      const numeric = Number(stream?.duration);
      if (Number.isFinite(numeric) && numeric > 0) return numeric;
      return streamTagDuration(stream?.tags);
    })
    .filter(value => Number.isFinite(value) && value > 0);
  if (avDurs.length) return Math.max(...avDurs);
  const formatDur = Number(media?.format?.duration);
  return Number.isFinite(formatDur) && formatDur > 0 ? formatDur : null;
}

function verifyMediaSanity({
  file,
  referenceFile = null,
  ffprobePath = "ffprobe",
  requireVideo = true,
  requireAudio = true,
  requireMp4 = false,
}) {
  if (typeof file !== "string" || !file) throw new Error("Sanity check requires a media file path");
  const stat = fileStat(file);
  if (!stat.isFile() || stat.size < 1) throw new Error("Output media file is missing or empty");
  if (requireMp4 && path.extname(file).toLowerCase() !== ".mp4") {
    throw new Error("Expected MP4 output container");
  }
  const media = inspectMedia(file, ffprobePath);
  const streams = Array.isArray(media?.streams) ? media.streams : [];
  const videoCount = streams.filter(stream => stream.codec_type === "video").length;
  const audioCount = streams.filter(stream => stream.codec_type === "audio").length;
  const subtitleCount = streams.filter(stream => stream.codec_type === "subtitle").length;
  if (requireVideo && videoCount < 1) throw new Error("Output media has no video stream");
  if (requireAudio && audioCount < 1) throw new Error("Output media has no audio stream");
  if (requireMp4) {
    for (const stream of streams) {
      if (stream.codec_type !== "audio") continue;
      const codec = String(stream.codec_name || "").toLowerCase();
      const channels = Number(stream.channels);
      const layout = String(stream.channel_layout || "").trim().toLowerCase();
      if (codec === "aac" && (channels === 5 || channels === 6) && (!layout || layout === "unknown")) {
        throw new Error(`Output MP4 AAC audio stream #${stream.index} (${channels}ch) lacks a standard MPEG-4 channel layout`);
      }
    }
    const chapters = Array.isArray(media?.chapters) ? media.chapters : [];
    const invalidChapters = chapters.filter(chapter => isOutOfDurationMp4Chapter(chapter, media));
    if (invalidChapters.length > 0) {
      throw new Error(`Output MP4 contains ${invalidChapters.length} out-of-duration chapter(s)`);
    }
  }
  const durationSec = finiteDuration(media);
  let refDurationSec = null;
  if (referenceFile && referenceFile !== file) {
    refDurationSec = finiteDuration(inspectMedia(referenceFile, ffprobePath));
    if (durationSec !== null && refDurationSec !== null) {
      const toleranceSec = Math.max(5, refDurationSec * 0.02);
      if (Math.abs(durationSec - refDurationSec) > toleranceSec) {
        throw new Error(`Output duration ${durationSec.toFixed(2)}s differs from reference ${refDurationSec.toFixed(2)}s by more than ${toleranceSec.toFixed(2)}s`);
      }
    }
  }
  return {
    schema: "media-sanity.v1",
    status: "pass",
    file,
    bytes: stat.size,
    durationSec,
    refDurationSec,
    videoCount,
    audioCount,
    subtitleCount,
  };
}

module.exports = { verifyMediaSanity, finiteDuration };
