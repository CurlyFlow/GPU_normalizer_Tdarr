"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const { fileExists } = require("../media/evidence/mediaDigestCore");
const { whileMoving, canonicalPath, fileDigest, sameFileGeneration } = require("../media/evidence/mediaEvidenceFiles");
const { inspectStreams } = require("../media/evidence/mediaSourceProbe");
const { decodeSubtitleSrt, subtitleCues } = require("../media/evidence/mediaSubtitleEvidence");
const { MP4_CONVERTIBLE_SUBTITLE_CODECS } = require("../output/containerPromotionPolicy");

function subtitleIdentity(file) {
  const stat = whileMoving(() => fs.lstatSync(file));
  if (!stat.isFile() || stat.nlink > 1 || !canonicalPath(file)) throw Error("Subtitle companion is not a canonical single-link file");
  return fileDigest(file);
}

// FFmpeg's SRT demuxer folds exact duplicate cues on read, so a companion is compared
// as the text it stores, against the source (SubRip or ASS) decoded by the same subrip encoder.
// Every cue, empty or duplicated, with its markup and millisecond timing must match.
function verifySubripCompanion(sourceFile, sourceIndex, companionFile, ffmpeg) {
  const { text } = decodeSubtitleSrt(sourceFile, `0:${sourceIndex}`, ffmpeg, {
    codec: "srt",
    label: "Source subtitle could not be decoded",
  });
  assert.deepEqual(subtitleCues(fs.readFileSync(companionFile, "utf8")), subtitleCues(text),
    "Extracted subtitle cues or timestamps changed");
}

function bindSubtitleExtractions(targets, allowMissing) {
  return targets.flatMap(target => {
    if (allowMissing && !fileExists(target.file)) return [];
    return [{ ...target, identity: subtitleIdentity(target.file) }];
  });
}

function verifySubtitleExtractions(request, preparation, tools) {
  const records = preparation.intent.actual.subtitles;
  if (!Array.isArray(records) || records.length > 256) throw Error("Missing subtitle extraction inventory");
  return records.map(record => {
    const source = preparation.source.ffProbeData.streams.find(stream => stream.index === record.sourceIndex);
    if (source?.codec_type !== "subtitle" || !MP4_CONVERTIBLE_SUBTITLE_CODECS.has(source.codec_name)
        || !sameFileGeneration(record.identity, subtitleIdentity(record.file))) throw Error("Subtitle extraction generation changed");
    const streams = inspectStreams(record.file, tools.ffprobe);
    if (streams.length !== 1 || streams[0].codec_type !== "subtitle" || streams[0].codec_name !== "subrip") {
      throw Error("Subtitle extraction has unexpected stream coverage");
    }
    verifySubripCompanion(request.originalFile, source.index, record.file, tools.ffmpeg);
    if (!sameFileGeneration(record.identity, subtitleIdentity(record.file))) throw Error("Subtitle changed during extraction verification");
    return { sourceIndex: record.sourceIndex, file: record.file, identity: record.identity, status: "pass" };
  });
}

module.exports = { bindSubtitleExtractions, verifySubtitleExtractions };
