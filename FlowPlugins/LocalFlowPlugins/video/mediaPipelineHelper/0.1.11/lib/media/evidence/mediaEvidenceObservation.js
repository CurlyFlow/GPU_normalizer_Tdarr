"use strict";

const assert = require("node:assert/strict");

// One cache belongs to one generation-bound verification. Failed observations
// remain failures; a retry requires a new verification/cache, not a cache miss.
function observationValue(record) {
  assert.ok(record && ["pending", "pass", "fail"].includes(record.state), "Invalid evidence observation");
  if (record.state === "fail") throw record.error;
  assert.equal(record.state, "pass", "Await pending evidence before strict verification");
  return record.value;
}

function seedObservation(records, key, value) {
  assert.ok(!records.has(key), "Evidence observation is already owned");
  records.set(key, { state: "pass", value });
}

function observeSync(records, key, produce) {
  if (!records) return produce();
  if (records.has(key)) return observationValue(records.get(key));
  try {
    const value = produce();
    records.set(key, { state: "pass", value });
    return value;
  } catch (error) {
    records.set(key, { state: "fail", error });
    throw error;
  }
}

function observeAsync(records, key, produce) {
  if (records?.has(key)) {
    const record = records.get(key);
    return record.state === "pending" ? record.promise : Promise.resolve().then(() => observationValue(record));
  }
  let complete, fail;
  const promise = new Promise((resolve, reject) => { complete = resolve; fail = reject; });
  records?.set(key, { state: "pending", promise });
  const passed = value => { records?.set(key, { state: "pass", value }); complete(value); };
  const failed = error => { records?.set(key, { state: "fail", error }); fail(error); };
  // Claim ownership before starting, but preserve immediate child setup so
  // callers can attach cancellation and observe the existing deadline boundary.
  try { Promise.resolve(produce()).then(passed, failed); }
  catch (error) { failed(error); }
  return promise;
}

module.exports = { observationValue, seedObservation, observeSync, observeAsync };
