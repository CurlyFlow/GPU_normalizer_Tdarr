"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { inspectStreams, inspectMedia } = require("../media/evidence/mediaSourceProbe");
const { verifyMappedAudioClocks, equivalentHevcExtradata } = require("../media/clock/mediaClockVerification");
const { probeAudioTimeline } = require("../media/audio/mediaNativeAudioClock");
const { planAacPreservation, encodeClockPlan, reduceRational } = require("../audio/audioClockPlan");
const { snapshotCarrier, runPreservingCarrier } = require("../media/container/mediaTransportCarrier");
const {
  audioPresentation,
  storedAudioPresentation,
  storedSoundPresentation,
  comparePreservedWindows,
  compareStageAudioWindows,
  validateDeclaredWindow,
} = require("../media/audio/mediaAudioWindow");
const { fileStat, openToRead } = require("../media/evidence/mediaDigestCore");
const { fileDigest, confirmFileDigest, sameFileGeneration } = require("../media/evidence/mediaEvidenceFiles");
const { framehash } = require("../media/evidence/mediaFrameEvidence");
const { comparePacketPayloads, copiedVideoShift } = require("../media/clock/mediaClockEvidence");
const { verifyMetadataCarriers, verifyStreamMetadata, verifyCopiedStreamProperties } = require("../media/evidence/mediaMetadataEvidence");
const { stripRegeneratedChapterCarrier } = require("../media/evidence/mediaDomainPolicy");
const { verifyChapterCarrier } = require("../media/container/mediaChapterCarrier");
const { isTextSubtitleStream, verifyTextSubtitleSemantic } = require("../media/evidence/mediaSubtitleEvidence");

function verifyPreservedPayloads(source, template, output, sourceStreams, templateStreams, tools, directory) {
  const actual = inspectStreams(output, tools.ffprobe), audio = sourceStreams.filter(stream => stream.type === "audio");
  const templateMedia = inspectMedia(template, tools.ffprobe), outputMedia = inspectMedia(output, tools.ffprobe);
  const sourceMedia = audio.length ? inspectMedia(source, tools.ffprobe) : null;
  const templateStripped = stripRegeneratedChapterCarrier(templateMedia, templateStreams);
  const outputStripped = stripRegeneratedChapterCarrier(outputMedia, actual);
  if (templateStripped.stripped || outputStripped.stripped) {
    verifyMetadataCarriers(templateMedia, outputMedia, { numerator: "0", denominator: "1" });
  }
  const templateClean = templateStripped.streams, outputClean = outputStripped.streams;
  assert.equal(outputClean.length, templateClean.length, "Merged stream coverage changed");
  let ordinal = 0;
  return outputClean.map((stream, index) => {
    const before = stream.type === "audio" ? audio[ordinal++] : templateClean[index];
    const input = stream.type === "audio" ? source : template;
    assert.ok(before); assert.equal(stream.type, templateClean[index].type);
    verifyStreamMetadata(before, stream, false, {
      sourceFormat: stream.type === "audio" ? sourceMedia.format : templateMedia.format,
      candidateFormat: outputMedia.format,
    });
    verifyCopiedStreamProperties(before, stream);
    if (stream.type !== "audio") {
      const chapter = verifyChapterCarrier(templateMedia, outputMedia, before, stream, { numerator: "0", denominator: "1" });
      if (chapter) return { index, ...chapter };
      if (isTextSubtitleStream(before) && isTextSubtitleStream(stream)) {
        verifyTextSubtitleSemantic(input, `0:${before.index}`, output, `0:${stream.index}`,
          { numerator: "0", denominator: "1" }, tools, "Merged text subtitle cues or timestamps changed");
        return { index, status: "pass" };
      }
    }
    const left = framehash(input, `0:${before.index}`, "copy", tools.ffmpeg, directory);
    const right = framehash(output, `0:${stream.index}`, "copy", tools.ffmpeg, directory);
    if (stream.type === "audio") return { index, status: "pass", ...comparePacketPayloads(left, right) };
    const shiftOptions = before.codec_name === "hevc" && stream.codec_name === "hevc"
      ? { allowEquivalentExtradata: () => equivalentHevcExtradata(input, before.index, output, stream.index, tools.ffprobe) }
      : {};
    const shift = copiedVideoShift(left, right, shiftOptions);
    assert.equal(shift.numerator, 0n, "Merged non-audio clock changed");
    return { index, status: "pass" };
  });
}

function repairVideoAudio(request, sourceStreams, templateStreams, offset, directory, tools) {
  const source = sourceStreams.filter(stream => stream.type === "audio"), candidate = templateStreams.filter(stream => stream.type === "audio");
  const available = fs.statfsSync(directory, { bigint: true });
  const required = BigInt(fileStat(request.sourceFile).size + fileStat(request.candidateFile).size) * 2n + 67108864n;
  assert.ok(available.bavail * available.bsize >= required, "Insufficient capacity for audio-preserving video mux");
  const presentation = audioPresentation(request.sourceFile);
  assert.equal(presentation.tracks.length, source.length); assert.equal(candidate.length, source.length);
  const plans = source.map((stream, index) => {
    if (stream.codec_name !== "aac") {
      throw Error(`Cannot packet-merge non-AAC audio codec ${stream.codec_name}; original retained`);
    }
    if (candidate[index].codec_name !== "aac") {
      throw Error(`Cannot packet-merge non-AAC audio codec ${candidate[index].codec_name}; original retained`);
    }
    const timeline = probeAudioTimeline(request.sourceFile, index, stream, tools.ffprobe, directory);
    return { streamIndex: candidate[index].index, sourceTrackId: presentation.tracks[index].id,
      plan: planAacPreservation(timeline, offset), durationRuns: presentation.tracks[index].durationRuns,
      declaredEnd: presentation.tracks[index].declaredEnd };
  });
  const carrier = snapshotCarrier(directory), plan = path.join(directory, "preserve-audio.txt");
  fs.writeFileSync(plan, encodeClockPlan(plans), { flag: "wx", mode: 0o600 });
  const planIdentity = fileDigest(plan), output = path.join(path.dirname(request.candidateFile), `.audio-preserved-${randomUUID()}.mp4`);
  runPreservingCarrier(carrier, request.sourceFile, request.candidateFile, output, plan);
  const outputIdentity = fileDigest(output);
  const outputPresentation = audioPresentation(output);
  const windows = comparePreservedWindows(presentation.tracks, outputPresentation.tracks, plans);
  const payloads = verifyPreservedPayloads(request.sourceFile, request.candidateFile, output, sourceStreams, templateStreams, tools, directory);
  const metadata = verifyMetadataCarriers(inspectMedia(request.candidateFile, tools.ffprobe), inspectMedia(output, tools.ffprobe),
    { numerator: "0", denominator: "1" });
  assert.ok(sameFileGeneration(planIdentity, fileDigest(plan)), "Preservation plan changed");
  assert.ok(sameFileGeneration(outputIdentity, confirmFileDigest(output, outputIdentity)), "Merged output changed during verification");
  return { output, windows, transport: { operation: "preserved", output: { file: output, identity: outputIdentity },
    carrier, plan: { file: plan, identity: planIdentity }, plans, windows,
    payloads, metadata, index: outputPresentation.index } };
}

const ISO_TOP_BOXES = new Set(["ftyp", "moov", "free", "wide", "mdat", "skip", "pnot"]);

function isIsoMovie(file) {
  const fd = openToRead(file);
  try {
    const head = Buffer.alloc(12);
    const bytes = fs.readSync(fd, head, 0, head.length, 0);
    return bytes >= 8 && ISO_TOP_BOXES.has(head.toString("ascii", 4, 8));
  } finally { fs.closeSync(fd); }
}

function promotedAudioWindows(outputTracks, streamIndexes, offset) {
  assert.equal(outputTracks.length, streamIndexes.length, "Promoted audio window coverage differs");
  assert.ok(typeof offset.numerator === "bigint" && typeof offset.denominator === "bigint" && offset.denominator > 0n);
  return outputTracks.map((after, ordinal) => {
    assert.ok(after && after.declaredEnd && typeof after.rate === "string" && typeof after.presentationEnd === "string"
      && after.last && typeof after.last.duration === "string" && typeof after.mediaTime === "string",
    `Missing stored audio window (${after?.sampleEntry || "missing"})`);
    assert.equal(after.id, String(streamIndexes[ordinal] + 1));
    const on = BigInt(after.declaredEnd.numerator), od = BigInt(after.declaredEnd.denominator);
    const reduced = reduceRational(on * offset.denominator - offset.numerator * od, od * offset.denominator);
    const declared = {
      input: { numerator: String(reduced.numerator), denominator: String(reduced.denominator) },
      output: after.declaredEnd,
      shift: { numerator: String(offset.numerator), denominator: String(offset.denominator) },
    };
    validateDeclaredWindow(declared);
    const ticks = offset.numerator * BigInt(after.rate);
    const inputEnd = ticks % offset.denominator === 0n
      ? String(BigInt(after.presentationEnd) - ticks / offset.denominator)
      : null;
    return {
      id: after.id,
      status: "pass",
      declared,
      inputEnd,
      outputEnd: after.presentationEnd,
      lastDuration: after.last.duration,
      priming: after.mediaTime,
    };
  });
}

function preserveVideoAudio(request, sourceStreams, templateStreams, audioMap, offset, directory, tools, evidenceCache = null) {
  const spec = { sourceFile: request.sourceFile, candidateFile: request.candidateFile, sourceStreams,
    candidateStreams: templateStreams, audioMap, ffprobePath: tools.ffprobe, directory, evidenceCache };
  const clock = verifyMappedAudioClocks(spec, offset);
  const streamIndexes = templateStreams.filter(stream => stream.type === "audio").map(stream => stream.index);
  // Non-ISO sources (e.g., Matroska passed through before MKV->MP4 promotion) have no
  // MP4 box tables or preserving carrier path; rely on the verified packet clock check
  // and record the promoted candidate's stored MP4 audio windows.
  if (!isIsoMovie(request.sourceFile)) {
    if (clock.errors.length) throw Error(clock.errors.slice(0, 3).join("; "));
    const windows = promotedAudioWindows(storedSoundPresentation(request.candidateFile).tracks, streamIndexes, offset);
    return { output: request.candidateFile, transport: null, windows };
  }
  if (!clock.errors.length) {
    try {
      const windows = compareStageAudioWindows(storedAudioPresentation(request.sourceFile).tracks,
        storedAudioPresentation(request.candidateFile).tracks, streamIndexes, offset);
      return { output: request.candidateFile, transport: null, windows };
    } catch (error) { clock.errors.push(error.message); }
  }
  const allAac = sourceStreams.filter(stream => stream.type === "audio").every(stream => stream.codec_name === "aac");
  if (!allAac) {
    throw Error(clock.errors.slice(0, 3).join("; ") || "Non-AAC audio stream cannot use AAC packet merge");
  }
  try { return repairVideoAudio(request, sourceStreams, templateStreams, offset, directory, tools); }
  catch (error) { throw Error(`${clock.errors.slice(0, 3).join("; ")}; audio transport held: ${error.message}`); }
}

module.exports = { preserveVideoAudio, promotedAudioWindows, verifyPreservedPayloads };
