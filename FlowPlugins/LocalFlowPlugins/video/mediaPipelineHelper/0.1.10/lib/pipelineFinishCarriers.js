"use strict";

const assert = require("node:assert/strict");
const { inspectMedia } = require("./media/evidence/mediaSourceProbe");
const { framehash } = require("./media/evidence/mediaFrameEvidence");
const { copiedVideoShift } = require("./media/clock/mediaClockEvidence");
const { isMkvToMp4Promotion, verifyMetadataCarriers, verifyPreparedMediaCarriers, verifyStreamMetadata, verifyCopiedStreamProperties } = require("./media/evidence/mediaMetadataEvidence");
const { verifyChapterCarrier } = require("./media/container/mediaChapterCarrier");
const { isTextSubtitleStream, prewarmCanonicalSubtitles, verifyTextSubtitleSemantic } = require("./media/evidence/mediaSubtitleEvidence");
const { verifySubtitleExtractions } = require("./pipelineSubtitleEvidence");
const { isRegeneratedChapterCarrier } = require("./audio/audioChannelHelpers");
const { isMovieContainer, outputAudioDispositions } = require("./output/outputAudioSpecs");

function packetCopy(sourceFile, candidateFile, source, candidate, offset, tools, directory) {
  if (source.codec_type !== candidate.codec_type || source.codec_name !== candidate.codec_name) throw Error("Retained auxiliary stream codec changed");
  const shift = copiedVideoShift(framehash(sourceFile, `0:${source.index}`, "copy", tools.ffmpeg, directory),
    framehash(candidateFile, `0:${candidate.index}`, "copy", tools.ffmpeg, directory));
  if (shift.numerator * BigInt(offset.denominator) !== BigInt(offset.numerator) * shift.denominator) throw Error("Auxiliary presentation clock changed");
}

// Each hop is compared once, by the stage that first sees both of its files.
// Media prepare: original -> prepared copy, retained in the preparation intent.
function preparationCarriers(request, chain, tools, directory, subtitleCache = new Map()) {
  const source = inspectMedia(request.originalFile, tools.ffprobe), candidate = inspectMedia(request.preparedFile, tools.ffprobe);
  const offset = chain.preparation.clock.common_offset;
  const { metadata, pairs } = verifyPreparedMediaCarriers(source, candidate, chain.preparation.intent.mapping.streams, offset);
  const textPairs = pairs.filter(({ before, after, promotedSubtitle }) =>
    promotedSubtitle || (isTextSubtitleStream(before) && isTextSubtitleStream(after)));
  if (textPairs.length > 1) {
    prewarmCanonicalSubtitles(request.originalFile, textPairs.map(({ before }) => `0:${before.index}`), tools, subtitleCache);
    prewarmCanonicalSubtitles(request.preparedFile, textPairs.map(({ after }) => `0:${after.index}`), tools, subtitleCache);
  }
  const copies = pairs.map(({ map, before, after, promotedSubtitle }) => {
    if (promotedSubtitle) {
      verifyTextSubtitleSemantic(request.originalFile, `0:${before.index}`, request.preparedFile, `0:${after.index}`,
        offset, tools, "Promoted subtitle cues or timestamps changed", subtitleCache);
    } else if (isTextSubtitleStream(before) && isTextSubtitleStream(after)) {
      verifyTextSubtitleSemantic(request.originalFile, `0:${before.index}`, request.preparedFile, `0:${after.index}`, offset, tools, undefined, subtitleCache);
    } else if (!["video", "audio"].includes(map.type) && !verifyChapterCarrier(source, candidate, before, after, offset)) {
      packetCopy(request.originalFile, request.preparedFile, before, after, offset, tools, directory);
    }
    return { sourceIndex: map.sourceIndex, candidateIndex: map.preparedIndex, status: "pass" };
  });
  const extractions = verifySubtitleExtractions(request, chain.preparation, tools, directory);
  return { metadata, copies, extractions };
}

// Media finish, before the video step: prepared copy -> audio output.
function audioCarriers(request, chain, tools, directory, subtitleCache = new Map()) {
  const source = inspectMedia(request.preparedFile, tools.ffprobe), candidate = inspectMedia(request.audioFile, tools.ffprobe);
  const offset = chain.audio.clock?.common_offset || { numerator: "0", denominator: "1" };
  const containerPromotion = isMkvToMp4Promotion(source, candidate);
  const metadata = verifyMetadataCarriers(source, candidate, offset, { containerPromotion });
  if (!chain.audio.handoff) {
    assert.deepEqual(source, candidate, "Audio passthrough changed metadata");
    return { metadata, copies: source.streams.length, primaryAudio: source.streams.filter(stream => stream.codec_type === "audio").length };
  }
  const before = source.streams.filter(stream => stream.codec_type !== "audio");
  const afterAll = candidate.streams.filter(stream => stream.codec_type !== "audio");
  const after = containerPromotion
    ? afterAll.filter(stream => !isRegeneratedChapterCarrier("mp4", stream))
    : afterAll;
  if (before.length !== after.length) throw Error("Audio processing changed non-audio stream coverage");
  const textStreams = before.map((stream, index) => ({ stream, after: after[index] }))
    .filter(({ stream, after: target }) => isTextSubtitleStream(stream) && isTextSubtitleStream(target));
  if (textStreams.length > 1) {
    prewarmCanonicalSubtitles(request.preparedFile, textStreams.map(({ stream }) => `0:${stream.index}`), tools, subtitleCache);
    prewarmCanonicalSubtitles(request.audioFile, textStreams.map(({ after: target }) => `0:${target.index}`), tools, subtitleCache);
  }
  before.forEach((stream, index) => {
    const promotedSubtitle = containerPromotion && stream.codec_type === "subtitle"
      && ["subrip", "ass"].includes(stream.codec_name) && after[index].codec_name === "mov_text";
    verifyStreamMetadata(stream, after[index], promotedSubtitle, {
      containerPromotion,
      allowDefaultPromotion: containerPromotion,
      sourceFormat: source.format,
      candidateFormat: candidate.format,
    });
    verifyCopiedStreamProperties(stream, after[index], { containerPromotion });
    if (promotedSubtitle) {
      verifyTextSubtitleSemantic(request.preparedFile, `0:${stream.index}`, request.audioFile, `0:${after[index].index}`,
        offset, tools, "Promoted subtitle cues or timestamps changed", subtitleCache);
    } else if (isTextSubtitleStream(stream) && isTextSubtitleStream(after[index])) {
      verifyTextSubtitleSemantic(request.preparedFile, `0:${stream.index}`, request.audioFile, `0:${after[index].index}`, offset, tools, undefined, subtitleCache);
    } else if (stream.codec_type !== "video" && !verifyChapterCarrier(source, candidate, stream, after[index], offset)) {
      packetCopy(request.preparedFile, request.audioFile, stream, after[index], offset, tools, directory);
    }
  });
  const sourceAudio = source.streams.filter(stream => stream.codec_type === "audio"), candidateAudio = candidate.streams.filter(stream => stream.codec_type === "audio");
  const maps = chain.audio.values ? chain.audio.values.request.maps : chain.audio.handoff.selection.maps;
  if (candidateAudio.length !== maps.length) throw Error("Audio metadata coverage changed");
  const outputSources = maps.map(map => sourceAudio[map.sourceIndex]);
  const movie = String(candidate.format?.format_name || "").split(",").find(isMovieContainer);
  const dispositions = outputAudioDispositions(outputSources, movie);
  maps.forEach((map, index) => verifyStreamMetadata({ ...outputSources[index], disposition: dispositions[index] },
    candidateAudio[map.candidateIndex], map.kind !== "copy", {
      containerPromotion,
      allowDefaultPromotion: containerPromotion,
      sourceFormat: source.format,
      candidateFormat: candidate.format,
    }));
  return { metadata, copies: before.length, primaryAudio: maps.filter(map => !map.stereo).length, generatedStereo: maps.filter(map => map.stereo).length };
}

// Media finish, after the video step: the audio -> candidate hop of each video stage.
function videoCarriers(receipts, tools) {
  return receipts.map(receipt => {
    const before = inspectMedia(receipt.request.sourceFile, tools.ffprobe);
    const after = inspectMedia(receipt.output.file, tools.ffprobe);
    return verifyMetadataCarriers(before, after, receipt.commonOffset, {
      containerPromotion: isMkvToMp4Promotion(before, after),
    });
  });
}

module.exports = { preparationCarriers, audioCarriers, videoCarriers };
