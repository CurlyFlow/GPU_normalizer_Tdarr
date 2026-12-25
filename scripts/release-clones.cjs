"use strict";

const fs = require("node:fs");
const os = require("node:os");
const path = require("node:path");
const { execFileSync } = require("node:child_process");

// For immutable JS snapshots require the configured line minimum in BOTH
// fragments. JSCPD 5 reports only the first span's size, including intervening
// comments and blank lines. No path, version or clone baseline exemptions.
const args = process.argv.slice(2);
const minimum = Number(args[args.indexOf("--min-lines") + 1]);
if (!Number.isSafeInteger(minimum) || minimum < 1) throw Error("Missing release clone line minimum");
const output = fs.mkdtempSync(path.join(os.tmpdir(), "release-clones-"));
try {
  execFileSync(path.resolve(__dirname, "../node_modules/.bin/jscpd"),
    [...args, "--reporters", "json", "--output", output],
    { timeout: 300000, killSignal: "SIGKILL" });
  const report = JSON.parse(fs.readFileSync(path.join(output, "jscpd-report.json"), "utf8"));
  const total = report.statistics.total;
  if (!Array.isArray(report.duplicates) || total.clones !== report.duplicates.length || !(total.sources > 0)) {
    throw Error("Incomplete release clone report");
  }
  for (const { firstFile, secondFile } of report.duplicates) {
    const spans = [firstFile, secondFile].map(({ start, end }) => {
      if (!Number.isSafeInteger(start) || !Number.isSafeInteger(end) || start < 1 || end < start) {
        throw Error("Invalid release clone span");
      }
      return end - start + 1;
    });
    if (Math.min(...spans) >= minimum) {
      throw Error(`Release clone: ${firstFile.name}:${firstFile.start} and ${secondFile.name}:${secondFile.start}`);
    }
  }
} finally {
  fs.rmSync(output, { recursive: true, force: true });
}
