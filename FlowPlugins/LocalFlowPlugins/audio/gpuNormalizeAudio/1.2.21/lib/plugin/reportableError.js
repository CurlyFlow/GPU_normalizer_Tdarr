"use strict";

// Tdarr's job logger JSON-serializes the fields of whatever a plugin throws. One it
// cannot serialize (assert's BigInt `actual`/`expected`, a cycle) makes the logger
// itself throw, and its TypeError replaces the real cause in the job report.
async function withReportableErrors(run) {
  try {
    return await run();
  } catch (error) {
    if (error instanceof Error) {
      for (const key of Object.keys(error)) {
        try { JSON.stringify(error[key]); } catch { delete error[key]; }
      }
    }
    throw error;
  }
}

module.exports = { withReportableErrors };
