"use strict";

const fs = require("node:fs");
const { fileDigest, sameFileGeneration } = require("./mediaEvidenceFiles");
const { inspectStreams } = require("./mediaSourceProbe");
const { verifyTextSubtitleSemantic } = require("./mediaSubtitleEvidence");

function subtitleIdentity(file) {
  const stat = fs.lstatSync(file);
  if (!stat.isFile() || stat.nlink !== 1 || fs.realpathSync(file) !== file) throw Error("Subtitle companion is not a canonical single-link file");
  return fileDigest(file);
}

function bindSubtitleExtractions(targets, allowMissing) {
  return targets.flatMap(target => {
    if (allowMissing && !fs.existsSync(target.file)) return [];
    return [{ ...target, identity: subtitleIdentity(target.file) }];
  });
}

function verifySubtitleExtractions(request, preparation, tools) {
  const records = preparation.intent.actual.subtitles;
  if (!Array.isArray(records) || records.length > 256) throw Error("Missing subtitle extraction inventory");
  const zeroOffset = { numerator: "0", denominator: "1" };
  return records.map(record => {
    const source = preparation.source.ffProbeData.streams.find(stream => stream.index === record.sourceIndex);
    if (source?.codec_type !== "subtitle" || source.codec_name !== "subrip"
        || !sameFileGeneration(record.identity, subtitleIdentity(record.file))) throw Error("Subtitle extraction generation changed");
    const streams = inspectStreams(record.file, tools.ffprobe);
    if (streams.length !== 1 || streams[0].codec_type !== "subtitle" || streams[0].codec_name !== "subrip") {
      throw Error("Subtitle extraction has unexpected stream coverage");
    }
    verifyTextSubtitleSemantic(
      request.originalFile, `0:${source.index}`,
      record.file, "0:s:0",
      zeroOffset, tools, "Extracted subtitle cues or timestamps changed",
    );
    if (!sameFileGeneration(record.identity, subtitleIdentity(record.file))) throw Error("Subtitle changed during extraction verification");
    return { sourceIndex: record.sourceIndex, file: record.file, identity: record.identity, status: "pass" };
  });
}

module.exports = { bindSubtitleExtractions, verifySubtitleExtractions };
