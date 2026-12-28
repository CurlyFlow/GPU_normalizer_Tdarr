"use strict";

const path = require("path");
const { runOwnedJsonProcess } = require("../media/evidence/mediaVerificationProcess");

function formatRecoveryDiagnostic(output) {
  if (typeof output !== "string" || !output.trim()) return "";
  try {
    const parsed = JSON.parse(output);
    if (!parsed || typeof parsed !== "object" || Array.isArray(parsed)) return "";
    const parts = ["arr_recover"];
    if (typeof parsed.error === "string" && /^[A-Za-z0-9_.-]{1,40}$/.test(parsed.error)) {
      parts.push(parsed.error);
    }
    if (Number.isInteger(parsed.status) && parsed.status >= 100 && parsed.status <= 599) {
      parts.push(String(parsed.status));
    }
    if (typeof parsed.endpoint === "string" && /^\/[A-Za-z0-9/_-]{1,64}$/.test(parsed.endpoint)) {
      parts.push(parsed.endpoint);
    }
    return parts.length > 1 ? parts.join(":").slice(0, 120) : "";
  } catch {
    return "";
  }
}

async function recoverPublishedFile(request, onProgress = () => {}) {
  if (Buffer.byteLength(JSON.stringify(request)) > 32768) throw Error("Import recovery request exceeds its bound");
  return await runOwnedJsonProcess(process.env.PYTHON || "python3", [
    "-B", path.join(__dirname, "../../runtime/bin/arr_recover_published.py"),
  ], request, result => {
    if (result.imported !== true && result.recoveryRequired !== false) throw Error("Unproven import");
  }, {
    // Every step inside has its own limit and may repeat a read after a pause. This one only
    // stops a real hang: a kill between submission and receipt holds the import for good.
    timeoutMs: 1800000, maxBytes: 65536, onProgress,
    failure: (output) => {
      const detail = formatRecoveryDiagnostic(output);
      const error = Error("Import recovery is not proven; retain its receipt before retrying");
      if (detail) error.diagnosticDetail = detail;
      return error;
    },
    startError: "Import recovery could not start",
    invalidError: "Import recovery returned no valid import evidence",
  });
}

module.exports = { recoverPublishedFile };
