"use strict";

const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { randomUUID } = require("node:crypto");
const { inspectStreams, inspectMedia } = require("./media/evidence/mediaSourceProbe");
const { verifyMappedAudioClocks, equivalentHevcExtradata } = require("./media/clock/mediaClockVerification");
const { probeAudioTimeline } = require("./media/audio/mediaNativeAudioClock");
const { planAacPreservation, encodeClockPlan } = require("./audio/audioClockPlan");
const { snapshotCarrier, runPreservingCarrier } = require("./media/container/mediaTransportCarrier");
const { audioPresentation, storedAudioPresentation, comparePreservedWindows, compareStageAudioWindows } = require("./media/audio/mediaAudioWindow");
const { fileStat } = require("./media/evidence/mediaDigestCore");
const { fileDigest, confirmFileDigest, sameFileGeneration } = require("./media/evidence/mediaEvidenceFiles");
const { framehash } = require("./media/evidence/mediaFrameEvidence");
const { comparePacketPayloads, copiedVideoShift } = require("./media/clock/mediaClockEvidence");
const { verifyMetadataCarriers, verifyStreamMetadata, verifyCopiedStreamProperties } = require("./media/evidence/mediaMetadataEvidence");
const { verifyChapterCarrier } = require("./media/container/mediaChapterCarrier");
const { isTextSubtitleStream, verifyTextSubtitleSemantic } = require("./media/evidence/mediaSubtitleEvidence");

function verifyPreservedPayloads(source, template, output, sourceStreams, templateStreams, tools, directory) {
  const actual = inspectStreams(output, tools.ffprobe), audio = sourceStreams.filter(stream => stream.type === "audio");
  const templateMedia = inspectMedia(template, tools.ffprobe), outputMedia = inspectMedia(output, tools.ffprobe);
  assert.equal(actual.length, templateStreams.length, "Merged stream coverage changed");
  let ordinal = 0;
  return actual.map((stream, index) => {
    const before = stream.type === "audio" ? audio[ordinal++] : templateStreams[index];
    const input = stream.type === "audio" ? source : template;
    assert.ok(before); assert.equal(stream.type, templateStreams[index].type);
    verifyStreamMetadata(before, stream, false, { candidateFormat: outputMedia.format });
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
    assert.equal(stream.codec_name, "aac"); assert.equal(candidate[index].codec_name, "aac");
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

function preserveVideoAudio(request, sourceStreams, templateStreams, audioMap, offset, directory, tools, evidenceCache = null) {
  const spec = { sourceFile: request.sourceFile, candidateFile: request.candidateFile, sourceStreams,
    candidateStreams: templateStreams, audioMap, ffprobePath: tools.ffprobe, directory, evidenceCache };
  const clock = verifyMappedAudioClocks(spec, offset);
  if (!clock.errors.length) {
    try {
      const windows = compareStageAudioWindows(storedAudioPresentation(request.sourceFile).tracks,
        storedAudioPresentation(request.candidateFile).tracks,
        templateStreams.filter(stream => stream.type === "audio").map(stream => stream.index), offset);
      return { output: request.candidateFile, transport: null, windows };
    } catch (error) { clock.errors.push(error.message); }
  }
  try { return repairVideoAudio(request, sourceStreams, templateStreams, offset, directory, tools); }
  catch (error) { throw Error(`${clock.errors.slice(0, 3).join("; ")}; audio transport held: ${error.message}`); }
}

module.exports = { preserveVideoAudio, verifyPreservedPayloads };
