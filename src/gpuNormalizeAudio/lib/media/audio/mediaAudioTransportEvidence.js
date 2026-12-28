"use strict";

const assert = require("node:assert/strict");
const { inspectMedia } = require("../evidence/mediaSourceProbe");
const { stripRegeneratedChapterCarrier } = require("../evidence/mediaDomainPolicy");
const { verifyClockFiles, prewarmClockEvidence } = require("../clock/mediaClockVerification");
const { verifyCopiedAudio } = require("./mediaCopiedAudio");
const { framehash } = require("../evidence/mediaFrameEvidence");
const { fileDigestAsync, confirmFileDigestAsync, sameFileGeneration } = require("../evidence/mediaEvidenceFiles");
const { comparePacketPayloads, copiedVideoShift } = require("../clock/mediaClockEvidence");
const { inspectAudioWindows, audioPresentation, compareTransportWindows } = require("./mediaAudioWindow");
const { verifyMetadataCarriers, verifyStreamMetadata, verifyCopiedStreamProperties } = require("../evidence/mediaMetadataEvidence");
const { verifyChapterCarrier } = require("../container/mediaChapterCarrier");
const { isTextSubtitleStream, verifyTextSubtitleSemantic } = require("../evidence/mediaSubtitleEvidence");

async function verifyTransportOutput(spec, output, plans, tools) {
  const before = inspectMedia(spec.candidateFile, tools.ffprobe);
  const after = inspectMedia(output, tools.ffprobe);
  const streams = after.streams.map(stream => ({ ...stream, type: stream.codec_type }));
  const beforeClean = stripRegeneratedChapterCarrier(before, before.streams).streams;
  const afterClean = stripRegeneratedChapterCarrier(after, after.streams).streams;
  const extraFramehashes = [];
  if (spec.evidenceCache && beforeClean.length === afterClean.length) {
    beforeClean.forEach((stream, index) => {
      if (stream.codec_type === "video" || isTextSubtitleStream(stream)) return;
      extraFramehashes.push(
        { file: spec.candidateFile, selector: `0:${stream.index}`, codec: "copy" },
        { file: output, selector: `0:${afterClean[index].index}`, codec: "copy" },
      );
    });
  }
  const copyMap = spec.audioMap.map(map => ({ ...map, sourceIndex: map.candidateIndex, compareSamples: true }));
  const prewarmSpec = { ...spec, candidateFile: output, candidateStreams: streams,
    ffmpegPath: tools.ffmpeg, ffprobePath: tools.ffprobe, deferPostDigest: true };
  // Await prewarm before verifyCopiedAudio so it hits the warm cache instead of duplicating framehash.
  const [, outputDigest] = await Promise.all([
    prewarmClockEvidence(prewarmSpec, spec.evidenceCache, extraFramehashes),
    fileDigestAsync(output),
  ]);
  const values = await verifyCopiedAudio({ sourceFile: spec.candidateFile, candidateFile: output,
    sourceStreams: spec.candidateStreams, candidateStreams: streams, audioMap: copyMap,
    ffmpegPath: tools.ffmpeg, directory: spec.directory, evidenceCache: spec.evidenceCache, allowPacketCopyFastPath: true });
  const initialDigests = new Map(spec.initialDigests || []);
  initialDigests.set(output, outputDigest);
  const clock = verifyClockFiles({ ...prewarmSpec, initialDigests });
  assert.deepEqual(clock.errors, [], "Transported original clocks or copied video differ");
  assert.ok(values.every(item => item.status === "pass"), "Transport changed complete native audio samples");
  assert.equal(beforeClean.length, afterClean.length, "Transport changed stream coverage");
  const payloads = [];
  beforeClean.forEach((stream, index) => {
    const target = afterClean[index];
    verifyStreamMetadata(stream, target, false, { candidateFormat: after.format });
    verifyCopiedStreamProperties(stream, target);
    if (verifyChapterCarrier(before, after, stream, target, { numerator: "0", denominator: "1" })) return;
    if (isTextSubtitleStream(stream) && isTextSubtitleStream(target)) {
      verifyTextSubtitleSemantic(spec.candidateFile, `0:${stream.index}`, output, `0:${target.index}`,
        { numerator: "0", denominator: "1" }, tools, "Transport changed text subtitle cues or timestamps");
      return;
    }
    const input = framehash(spec.candidateFile, `0:${stream.index}`, "copy", tools.ffmpeg, spec.directory, null, spec.evidenceCache);
    const actual = framehash(output, `0:${target.index}`, "copy", tools.ffmpeg, spec.directory, null, spec.evidenceCache);
    if (stream.codec_type === "audio") payloads.push({ index: payloads.length, ...comparePacketPayloads(input, actual) });
    else assert.equal(copiedVideoShift(input, actual).numerator, 0n, "Transport changed a retained stream clock");
  });
  const metadata = verifyMetadataCarriers(before, after, { numerator: "0", denominator: "1" });
  const tables = audioPresentation(output);
  const windows = compareTransportWindows(inspectAudioWindows(spec.candidateFile), tables, plans);
  const postOutputDigest = await confirmFileDigestAsync(output, outputDigest);
  assert.ok(sameFileGeneration(outputDigest, postOutputDigest), "Transported output changed during verification");
  return { clock, values, payloads, metadata, windows, index: tables.index };
}

module.exports = { verifyTransportOutput };
