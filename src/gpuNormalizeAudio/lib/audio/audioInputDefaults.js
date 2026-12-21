"use strict";

// Public-input representations stay exact; runtime consumers convert numeric
// strings at their existing parsing boundary. Oracle qualification is separate.
const inputDefaults = Object.freeze({
  debugLogging: false,
  removeOtherLanguages: false,
  fallbackToUndetectedAudio: true,
  ensureStereo: true,
  stereoFallbackFirstOnly: true,
  maxConcurrentCpuJobs: "1",
  maxConcurrentJobs: "1",
  audioBitrate: "192k",
  mp4CompatibleAudio: false,
  i: "-18.0",
  lra: "7.0",
  tp: "-2.0",
  maxGain: "15",
  sampleRate: 192000,
  channels: "auto",
  requireGpuWorker: true,
});

module.exports = { inputDefaults };
