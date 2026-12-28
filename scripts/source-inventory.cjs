const fs = require('node:fs')
const path = require('node:path')

const productSourceRoots = Object.freeze(['src/gpuNormalizeAudio', 'src/mediaPipelineHelper'])
const tdarrGeneratedArtifacts = Object.freeze([
  'src/gpuNormalizeAudio/runtime/bin/opx_loudnorm_channel_stats.so',
  'src/gpuNormalizeAudio/runtime/cuda/loudnorm_source_port_kernels.ptx',
  'src/gpuNormalizeAudio/runtime/bin/audio_clock_mux',
  'src/gpuNormalizeAudio/runtime/bin/aac_encode_mt',
])
const tdarrToolRoot = 'work/tdarr.d'
const tdarrLayout = `${tdarrToolRoot}/tdarr_domains.py`

// Domain folders of work/tdarr.d, as its layout owner declares them; none without it.
function tdarrToolDomains(root) {
  const layout = path.join(root, tdarrLayout)
  if (!fs.existsSync(layout)) return []
  const declared = /^DOMAINS = \(([^)]*)\)/m.exec(fs.readFileSync(layout, 'utf8'))
  if (!declared) throw Error(`No DOMAINS in ${tdarrLayout}`)
  return [...declared[1].matchAll(/'([a-z][a-z0-9_-]*)'/g)].map(match => `${tdarrToolRoot}/${match[1]}`)
}

const toolingSourceDirectories = Object.freeze(['scripts', 'tools', 'tools/fabrik', tdarrToolRoot, 'work/compare', 'work/tests'])
const maintainedToolingEntries = Object.freeze(['install.sh', 'work/tdarr-owner'])

function runtimeBuildOutput(file) {
  if (tdarrGeneratedArtifacts.includes(file)) return true
  // runtime_artifacts.temp_path_for uses these exact sibling mkstemp names. They are compiler
  // outputs in flight, not source input; release_snapshot_policy.py leaves them out the same way.
  return tdarrGeneratedArtifacts.some(output => {
    const prefix = `.${path.posix.basename(output)}.`
    return path.posix.dirname(file) === path.posix.dirname(output)
      && path.posix.basename(file).startsWith(prefix)
      && /^[a-z0-9_]{8}$/.test(path.posix.basename(file).slice(prefix.length))
  })
}

function maintainedToolingFiles(root) {
  const fromDirs = [...toolingSourceDirectories, ...tdarrToolDomains(root)].flatMap(relative => {
    const directory = path.join(root, relative)
    if (!fs.existsSync(directory)) return []
    if (!fs.lstatSync(directory).isDirectory()) throw Error(`Source directory is not a regular directory: ${relative}`)
    return fs.readdirSync(directory, { withFileTypes: true }).filter(entry => !entry.isDirectory()
      && (relative !== 'work/tests' || /\.(?:js|mjs|cjs|py)$/.test(entry.name)))
      .map(entry => {
        if (!entry.isFile()) throw Error(`Source is not a regular file: ${relative}/${entry.name}`)
        return path.posix.join(relative, entry.name)
      }).filter(file => !file.endsWith('.pyc'))
  })
  const extras = maintainedToolingEntries.filter(relative => {
    const file = path.join(root, relative)
    if (!fs.existsSync(file)) return false
    if (!fs.lstatSync(file).isFile()) throw Error(`Source is not a regular file: ${relative}`)
    return true
  })
  return [...fromDirs, ...extras].sort()
}

function sourceFilesBelow(root, relative) {
  const files = []
  for (const entry of fs.readdirSync(path.join(root, relative), { withFileTypes: true })) {
    const child = path.posix.join(relative, entry.name)
    if (entry.isSymbolicLink()) throw Error(`Source symlink is forbidden: ${child}`)
    if (entry.isDirectory()) {
      if (entry.name !== '__pycache__') files.push(...sourceFilesBelow(root, child))
    } else if (!entry.isFile()) throw Error(`Source is not a regular file: ${child}`)
    else if (!child.endsWith('.pyc') && !runtimeBuildOutput(child)) files.push(child)
  }
  return files.sort()
}

function discoverTests(root, definitions) {
  return definitions.flatMap(([directory, pattern]) => (directory === tdarrToolRoot
    ? [directory, ...tdarrToolDomains(root)] : [directory]).map(item => [item, pattern]))
    .flatMap(([directory, pattern]) => fs.readdirSync(path.join(root, directory), { withFileTypes: true })
    .filter(entry => pattern.test(entry.name))
    .map(entry => {
      if (!entry.isFile()) throw Error(`Test is not a regular file: ${directory}/${entry.name}`)
      return `${directory}/${entry.name}`
    })).sort()
}

function discoverLocalNodeTests(root) {
  return discoverTests(root, [
    ['work/tests', /^.+\.test\.mjs$/],
    ['work/tdarr.d', /^test_.+\.mjs$/],
    ['tools', /^.+\.test\.mjs$/],
  ])
}

function discoverLocalPythonTests(root) {
  return discoverTests(root, [['work/tests', /^test_.+\.py$/], ['work/tdarr.d', /^test_.+\.py$/]])
}

exports.productSourceRoots = productSourceRoots
exports.tdarrToolDomains = tdarrToolDomains
exports.tdarrGeneratedArtifacts = tdarrGeneratedArtifacts
exports.maintainedToolingFiles = maintainedToolingFiles
exports.sourceFilesBelow = sourceFilesBelow
exports.discoverLocalNodeTests = discoverLocalNodeTests
exports.discoverLocalPythonTests = discoverLocalPythonTests
