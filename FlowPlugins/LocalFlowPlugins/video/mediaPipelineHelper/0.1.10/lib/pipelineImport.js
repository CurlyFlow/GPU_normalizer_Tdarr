"use strict";

const path = require("node:path");
const { recoverPublishedFile } = require("./publishedImportRecovery");

const ORDINARY_HANDOFF_STATUSES = new Set([
  "published-source-no-longer-present",
  "no-identity-rejection-observed",
]);

function isOrdinaryHandoffOutcome(result) {
  return result?.imported === true
    || (result?.recoveryRequired === false && ORDINARY_HANDOFF_STATUSES.has(result?.status));
}

function sanitizeImportDetail(raw, credentialValues) {
  let text = String(raw || "");
  for (const credential of credentialValues) {
    if (typeof credential === "string" && credential.length >= 4) text = text.split(credential).join("[redacted]");
  }
  return text
    .replace(/https?:\/\/[^\s"'<>]+/gi, "[redacted-url]")
    .replace(/\b[a-f0-9]{16,}\b/gi, "[redacted-token]")
    .replace(/((?:api[_-]?key|token|password|authorization)\s*[:=]\s*)[^\s,;]+/gi, "$1[redacted]")
    .replace(/(?:^|[\s:(])\/(?:[^\s"',;)]+\/)+[^\s"',;)]*/g, (match) => match.startsWith("/") ? "[redacted-path]" : `${match[0]}[redacted-path]`)
    .replace(/[\u0000-\u001f\u007f]+/g, " ")
    .replace(/\s+/g, " ")
    .trim();
}

function formatImportErrorDetail(error, credentialValues) {
  if (typeof error?.diagnosticDetail === "string"
      && /^arr_recover:[A-Za-z0-9_.:/-]{1,108}$/.test(error.diagnosticDetail)) {
    return error.diagnosticDetail.slice(0, 120);
  }
  const parts = [];
  const status = error?.response?.status;
  if (Number.isInteger(status) && status >= 100 && status <= 599) parts.push(`http:${status}`);
  if (typeof error?.code === "string" && /^[A-Z0-9_]{2,32}$/.test(error.code)) parts.push(`code:${error.code}`);
  const message = sanitizeImportDetail(error?.message, credentialValues);
  if (message && !parts.includes(message)) parts.push(message);
  return parts.join(" ").slice(0, 120).trim();
}

function entityId(value) {
  if (typeof value !== "number" && (typeof value !== "string" || !/^[1-9]\d*$/.test(value))) return -1;
  const id = Number(value);
  return Number.isSafeInteger(id) && id > 0 ? id : -1;
}

// A pause outlasts the request timeout. A read runs again, the refresh below never does.
async function readArr(args, request) {
  const delay = args.deps?.delay || (ms => new Promise(resolve => setTimeout(resolve, ms)));
  for (let attempt = 1; ; attempt += 1) {
    try {
      return await args.deps.axios({ ...request, method: "get" });
    } catch (error) {
      if (attempt === 3 || !["ECONNABORTED", "ETIMEDOUT"].includes(error?.code)) throw error;
      await delay(Math.min(1000 * attempt, 4000));
    }
  }
}

async function getId(args, app, host, request, title) {
  const imdb = /\b(tt|nm|co|ev|ch|ni)\d{7,10}\b/i.exec(title)?.[0] || "";
  const entity = app === "radarr" ? "movie" : "series";
  if (imdb) {
    const response = await readArr(args, { ...request,
      url: `${host}/api/v3/${entity}/lookup?term=imdb:${imdb}` });
    const id = entityId(response.data?.[0]?.id);
    if (id !== -1) return id;
  }
  const response = await readArr(args, { ...request,
      url: `${host}/api/v3/parse?title=${encodeURIComponent(title)}` });
  return entityId(response.data?.[entity]?.id);
}

async function notifyPublishedPackage(args) {
  const app = String(args.inputs.arr);
  if (!["radarr", "sonarr"].includes(app)) throw new Error("Unsupported Arr application");
  const host = String(args.inputs.arr_host).trim().replace(/\/$/, "");
  const headers = { "Content-Type": "application/json", "X-Api-Key": String(args.inputs.arr_api_key), Accept: "application/json" };
  const request = { headers, timeout: 15000, maxContentLength: 4194304, maxRedirects: 0 };
  const original = args.originalLibraryFile?._id || "";
  const current = args.inputFileObj?._id || "";
  try {
    // The verified release name owns title/year. Real media basenames can be
    // arbitrary (and omit both); do not strip a release's last dotted token.
    const titles = [args.variables?.gpuNormalizeAudioNaming?.publishedName,
      path.basename(original, path.extname(original)), path.basename(current, path.extname(current))];
    let id = -1;
    for (const title of new Set(titles.filter(value => typeof value === "string" && value))) {
      id = await getId(args, app, host, request, title);
      if (id !== -1) break;
    }
    let notified = id !== -1;
    if (notified) {
      await args.deps.axios({ ...request, method: "post", url: `${host}/api/v3/command`,
        data: JSON.stringify(app === "radarr" ? { name: "RefreshMovie", movieIds: [id] }
          : { name: "RefreshSeries", seriesId: id }) });
      args.jobLog("Arr refresh queued.");
    }
    args.variables = { ...args.variables, gpuNormalizeAudioImport: {
      state: notified ? "refreshQueued" : "importPending", imported: false,
      retryScope: "handoff", pendingReason: notified ? "awaitingImport" : "unidentified",
    } };
    const hasRecovery = Boolean(String(args.inputs.recovery_receipt_directory || "").trim());
    if (hasRecovery) {
      const result = await recoverPublishedFile({ application: app, host,
        "apiKey": String(args.inputs.arr_api_key), file: current,
        receiptDirectory: String(args.inputs.recovery_receipt_directory),
        publicationDirectory: String(args.inputs.namingStateDirectory),
        ...(args.variables.gpuNormalizeAudioNaming?.publicationPlan
          ? { publicationPlan: args.variables.gpuNormalizeAudioNaming.publicationPlan } : {}) },
        () => args.jobLog("Waiting for the ordinary Arr import of the published file."));
      const imported = result.imported === true;
      const handoffOk = isOrdinaryHandoffOutcome(result);
      args.variables = { ...args.variables, gpuNormalizeAudioImport: {
        ...result,
        state: imported ? "imported" : (handoffOk && notified ? "refreshQueued" : "importPending"),
        imported, retryScope: "handoff",
        ...(result.status ? { pendingReason: result.status } : {}),
      } };
      args.jobLog(imported ? "Ordinary Arr import verified." : "Arr import remains governed by normal import decisions.");
      return { outputFileObj: args.inputFileObj, outputNumber: handoffOk ? 1 : 2, variables: args.variables };
    }
    return { outputFileObj: args.inputFileObj, outputNumber: notified ? 1 : 2, variables: args.variables };
  } catch (error) {
    const errorDetail = formatImportErrorDetail(error, [args.inputs.arr_api_key]);
    args.variables = { ...args.variables, gpuNormalizeAudioImport: {
      state: "importPending", imported: false, pendingReason: "notificationFailed", retryScope: "handoff",
      ...(errorDetail ? { errorDetail } : {}),
    } };
    args.jobLog(errorDetail
      ? `Package published; Arr handoff remains pending (${errorDetail}). Retry the handoff from publication evidence.`
      : "Package published; Arr handoff remains pending. Retry the handoff from publication evidence.");
    return { outputFileObj: args.inputFileObj, outputNumber: 2, variables: args.variables };
  }
}

module.exports = { notifyPublishedPackage, ORDINARY_HANDOFF_STATUSES, isOrdinaryHandoffOutcome };
