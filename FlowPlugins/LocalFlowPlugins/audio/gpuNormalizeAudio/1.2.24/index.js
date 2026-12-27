"use strict";

Object.defineProperty(exports, "__esModule", { value: true });
exports.plugin = exports.details = void 0;

const {
  details,
} = require("./lib/plugin/pluginDetails");
const {
  runGpuNormalizePlugin,
} = require("./lib/plugin/pluginMain");
const { audioInput, audioResult } = require("./lib/pipeline/pipelineContract");
const { withReportableErrors } = require("./lib/plugin/reportableError");

const PLUGIN_ROOT = __dirname;

exports.details = details;

const plugin = async (args) => withReportableErrors(async () => {
  audioInput(args);
  const inputId = args.inputFileObj._id;
  const working = { ...args, inputs: { ...args.inputs, removeRejectedFromTdarr: false },
    variables: { ...args.variables, removeFromTdarr: false } };
  const result = await runGpuNormalizePlugin(working, {
    details,
    pluginRoot: PLUGIN_ROOT,
  });
  return audioResult(working, inputId, result);
});
exports.plugin = plugin;
