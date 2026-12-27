"use strict";

// Owner of artifact-relative locations. lib/ nests domain folders at any depth;
// runtime files stay at the artifact root, beside lib/.
const path = require("node:path");

const libRoot = typeof __dirname === "string" ? __dirname : "";
const pluginRoot = libRoot && path.dirname(libRoot);

function runtimeBin(name) {
  return path.join(pluginRoot, "runtime", "bin", name);
}

// lib/ root of another installed copy of this library, given its copy of one module.
function installedLibRoot(file, relative) {
  const suffix = `${path.sep}${relative}`;
  if (typeof file !== "string" || !path.isAbsolute(file) || !file.endsWith(suffix)) throw Error("Foreign stage producer");
  return file.slice(0, -suffix.length);
}

// Nearest enclosing lib/ of an installed module file: the root of its artifact library.
function enclosingLibRoot(file) {
  for (let directory = path.dirname(file); directory !== path.dirname(directory); directory = path.dirname(directory)) {
    if (path.basename(directory) === "lib") return directory;
  }
  throw Error("Module outside any plugin library");
}

module.exports = { libRoot, pluginRoot, runtimeBin, installedLibRoot, enclosingLibRoot };
