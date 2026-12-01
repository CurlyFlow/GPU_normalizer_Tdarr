"use strict";

const { writePrivateReceipt } = require("./mediaEvidenceFiles");
const { verifyMediaSanity } = require("./mediaSanityProbe");

async function verifyFinish(args, _settings, directory, tools) {
  try {
    const continuation = args.variables.mediaPipeline;
    const sanity = verifyMediaSanity({
      file: args.inputFileObj._id,
      referenceFile: continuation.originalId,
      ffprobePath: tools.ffprobe,
      requireVideo: true,
      requireAudio: true,
      requireMp4: true,
    });
    const receipt = writePrivateReceipt(directory, "media-finish", {
      schema: "media-finish-sanity.v1",
      status: "pass",
      request: {
        originalFile: continuation.originalId,
        candidateFile: args.inputFileObj._id,
        stagingRoot: args.librarySettings.folder,
        completedRoot: continuation.completedDirectory,
        stateRoot: continuation.stateDirectory,
        libraryId: continuation.libraryId,
        ffmpegPath: tools.ffmpeg,
        ffprobePath: tools.ffprobe,
      },
      sanity,
    });
    args.variables.mediaPipelineIntegrity = receipt;
    return receipt;
  } catch (error) {
    error.code = "MEDIA_INTEGRITY_HELD";
    error.preserveMediaEvidence = true;
    throw error;
  }
}

module.exports = { verifyFinish };
