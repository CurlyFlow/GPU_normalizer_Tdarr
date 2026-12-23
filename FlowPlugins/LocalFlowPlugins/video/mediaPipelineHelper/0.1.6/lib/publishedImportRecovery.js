"use strict";

const path = require("path");
const { runOwnedJsonProcess } = require("./media/evidence/mediaVerificationProcess");

async function recoverPublishedFile(request) {
  if (Buffer.byteLength(JSON.stringify(request)) > 32768) throw Error("Import recovery request exceeds its bound");
  return await runOwnedJsonProcess(process.env.PYTHON || "python3", [
    "-B", path.join(__dirname, "../runtime/bin/arr_recover_published.py"),
  ], request, result => {
    if (result.imported !== true && result.recoveryRequired !== false) throw Error("Unproven import");
  }, {
    timeoutMs: 300000, maxBytes: 65536,
    failure: () => Error("Import recovery is not proven; retain its receipt before retrying"),
    startError: "Import recovery could not start",
    invalidError: "Import recovery returned no valid import evidence",
  });
}

module.exports = { recoverPublishedFile };
