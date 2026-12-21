#!/usr/bin/env bash
set -euo pipefail

REPO="CurlyFlow/GPU_normalizer_Tdarr"
VERSION=""
CHANNEL=""
PLUGINS_DIR=""

usage() {
  cat <<'EOF'
Install or update GPU Normalize Audio, and the Media Pipeline Helper its release
names, into Tdarr's LocalFlowPlugins directory.

Usage:
  install.sh [--version <ver>] [--channel latest] <tdarr-plugins-dir>

Examples:
  # Install or update to the latest GitHub release (versioned folder):
  install.sh /path/to/tdarr/server/Tdarr/Plugins

  # Install or update into a stable "latest" folder (existing Flows auto-update):
  install.sh --channel latest /path/to/tdarr/server/Tdarr/Plugins

  # Install a specific release version:
  install.sh --version 1.2.9 /path/to/tdarr/server/Tdarr/Plugins
EOF
}

while [[ $# -gt 0 ]]; do
  case "$1" in
    --version)
      [[ $# -ge 2 ]] || { echo "ERR: --version requires an argument" >&2; exit 2; }
      VERSION="${2#v}"
      shift 2
      ;;
    --channel)
      [[ $# -ge 2 ]] || { echo "ERR: --channel requires an argument" >&2; exit 2; }
      CHANNEL="$2"
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    -*)
      echo "ERR: unknown option: $1" >&2
      usage >&2
      exit 2
      ;;
    *)
      [[ -z "$PLUGINS_DIR" ]] || { echo "ERR: unexpected extra argument: $1" >&2; exit 2; }
      PLUGINS_DIR="$1"
      shift
      ;;
  esac
done

if [[ -z "$PLUGINS_DIR" ]]; then
  usage >&2
  exit 2
fi

if [[ -n "$CHANNEL" && "$CHANNEL" != "latest" ]]; then
  echo "ERR: unsupported --channel '$CHANNEL' (expected 'latest')" >&2
  exit 2
fi

for cmd in curl python3; do
  command -v "$cmd" >/dev/null 2>&1 || { echo "ERR: required command not found: $cmd" >&2; exit 1; }
done

if [[ ! -d "$PLUGINS_DIR" ]]; then
  echo "ERR: Tdarr plugins directory does not exist: $PLUGINS_DIR" >&2
  exit 1
fi
PLUGINS_DIR="$(cd "$PLUGINS_DIR" && pwd -P)"

if [[ -z "$VERSION" ]]; then
  VERSION="$(
    curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 120 --max-filesize 4194304 \
      "https://api.github.com/repos/${REPO}/releases/latest" \
      | python3 -I -c 'import json, sys
raw = sys.stdin.buffer.read(4194305)
if len(raw) > 4194304: raise SystemExit("ERR: release metadata is oversized")
print(json.loads(raw)["tag_name"].lstrip("v"))'
  )"
fi

if [[ ! "$VERSION" =~ ^[0-9]+\.[0-9]+(\.[0-9]+)?$ ]]; then
  echo "ERR: invalid release version resolved: $VERSION" >&2
  exit 1
fi

ASSET="GPU_normalize_audio_tdarr-${VERSION}.zip"
URL="https://github.com/${REPO}/releases/download/v${VERSION}/${ASSET}"
TARGET_SUBDIR="${CHANNEL:-$VERSION}"
DEST_ROOT="${PLUGINS_DIR%/}/FlowPlugins/LocalFlowPlugins/audio/gpuNormalizeAudio"
DEST_DIR="${DEST_ROOT}/${TARGET_SUBDIR}"
HELPER_ROOT="${PLUGINS_DIR%/}/FlowPlugins/LocalFlowPlugins/video/mediaPipelineHelper"

TMP_DIR="$(mktemp -d)"
trap 'rm -rf "$TMP_DIR"' EXIT

echo "Downloading ${ASSET} (v${VERSION})..."
curl -fsSL --proto '=https' --proto-redir '=https' --connect-timeout 10 --max-time 120 --max-filesize 134217728 \
  "$URL" | python3 -I -c '
import os, sys
remaining = int(sys.argv[2])
with open(sys.argv[1], "xb") as output:
    while True:
        chunk = sys.stdin.buffer.read(min(1048576, remaining + 1))
        if len(chunk) > remaining: raise SystemExit("ERR: release download is oversized")
        if not chunk: break
        output.write(chunk)
        remaining -= len(chunk)
    output.flush()
    os.fsync(output.fileno())
' "${TMP_DIR}/${ASSET}" 134217728

SOURCES="$(python3 -I - "${TMP_DIR}/${ASSET}" "${TMP_DIR}/extract" "$VERSION" <<'PY_ARCHIVE'
import hashlib
import json
import os
import pathlib
import re
import stat
import sys
import zipfile

def archive_error(kind, _error, _traceback):
    print('ERR: release archive validation failed (' + kind.__name__ + ')', file=sys.stderr)

sys.excepthook = archive_error
zip_path = pathlib.Path(sys.argv[1])
out_dir = pathlib.Path(sys.argv[2])
version = sys.argv[3]
if zip_path.stat().st_size > 128 * 1024 * 1024:
    raise SystemExit('ERR: release archive is oversized')
out_dir.mkdir(parents=True, exist_ok=True)
with zipfile.ZipFile(zip_path) as archive:
    entries = archive.infolist()
    if not entries or len(entries) > 4096 or sum(row.file_size for row in entries) > 512 * 1024 * 1024:
        raise SystemExit('ERR: release archive inventory is oversized')
    seen, expanded_paths = set(), set()
    for info in entries:
        name = info.filename.rstrip('/')
        parts = name.split('/')
        kind = stat.S_IFMT(info.external_attr >> 16)
        if (not name or len(name.encode()) > 1024 or len(parts) > 32
                or '\\' in name or name.startswith('/') or any(part in ('', '.', '..') for part in parts)
                or name in seen or info.file_size > 256 * 1024 * 1024 or info.flag_bits & 1
                or kind not in (0, stat.S_IFREG, stat.S_IFDIR)
                or bool(kind == stat.S_IFDIR) != info.is_dir() and kind != 0):
            raise SystemExit('ERR: unsafe or ambiguous release archive member')
        seen.add(name)
        expanded_paths.update('/'.join(parts[:index]) for index in range(1, len(parts) + 1))
        if len(expanded_paths) > 4096:
            raise SystemExit('ERR: expanded release inventory is oversized')
    for info in entries:
        destination = pathlib.Path(archive.extract(info, out_dir))
        destination.chmod(0o755 if info.is_dir() or (info.external_attr >> 16) & 0o111 else 0o644)
for directory in out_dir.rglob('*'):
    if directory.is_dir():
        directory.chmod(0o755)
candidates = [out_dir / prefix / 'FlowPlugins' / repository / 'audio/gpuNormalizeAudio' / version
              for prefix in ('', 'GPU_normalize_audio_tdarr-' + version)
              for repository in ('LocalFlowPlugins', 'CommunityFlowPlugins')]
candidates = [root for root in candidates if (root / 'index.js').is_file()]
if len(candidates) != 1:
    raise SystemExit('ERR: release must contain exactly one supported normalizer root')
source = candidates[0]
manifest_path = source / 'release-manifest.json'
if manifest_path.exists():
    if manifest_path.stat().st_size > 4 * 1024 * 1024:
        raise SystemExit('ERR: release manifest is oversized')
    manifest = json.loads(manifest_path.read_bytes())
    if (manifest.get('schema') != 'gpuNormalizeAudio.releaseSnapshot.v1'
            or manifest.get('plugin') != 'gpuNormalizeAudio' or manifest.get('version') != version
            or not isinstance(manifest.get('files'), list) or not manifest['files']):
        raise SystemExit('ERR: release manifest identity differs')
    declared = set()
    for row in manifest['files']:
        name = row.get('path') if isinstance(row, dict) else None
        if (not isinstance(name, str) or name.startswith('/') or '\\' in name
                or any(part in ('', '.', '..') for part in name.split('/'))
                or name in declared or name == 'release-manifest.json' or row.get('mode') not in ('0644', '0755')):
            raise SystemExit('ERR: invalid release manifest member')
        member = source / name
        if not member.is_file() or hashlib.sha256(member.read_bytes()).hexdigest() != row.get('sha256'):
            raise SystemExit('ERR: release manifest content differs')
        member.chmod(int(row['mode'], 8))
        declared.add(name)
    actual = {entry.relative_to(source).as_posix() for entry in source.rglob('*') if entry.is_file()}
    if actual != declared | {'release-manifest.json'}:
        raise SystemExit('ERR: release manifest inventory differs')
    helper_root = manifest.get('helperRoot')
    if helper_root is not None:
        # The helper the audio release was proven with; its own manifest binds every byte.
        if not isinstance(helper_root, str) or not re.fullmatch(
                r'FlowPlugins/LocalFlowPlugins/video/mediaPipelineHelper/[0-9A-Za-z][0-9A-Za-z._-]*', helper_root):
            raise SystemExit('ERR: release manifest helperRoot is invalid')
        helper = source.parents[4] / helper_root
        helper_manifest_path = helper / 'artifact-manifest.json'
        if not helper_manifest_path.is_file() or helper_manifest_path.stat().st_size > 4 * 1024 * 1024:
            raise SystemExit('ERR: release lacks its named helper')
        helper_manifest = json.loads(helper_manifest_path.read_bytes())
        if (helper_manifest.get('schema') != 'media-pipeline.artifacts.v1' or helper_manifest.get('id') != 'mediaPipelineHelper'
                or helper_manifest.get('role') != 'helper' or helper_manifest.get('version') != helper.name
                or not isinstance(helper_manifest.get('files'), list) or not helper_manifest['files']):
            raise SystemExit('ERR: helper manifest identity differs')
        helper_declared = set()
        for row in helper_manifest['files']:
            name = row.get('path') if isinstance(row, dict) else None
            if (not isinstance(name, str) or name.startswith('/') or '\\' in name
                    or any(part in ('', '.', '..') for part in name.split('/'))
                    or name in helper_declared or name == 'artifact-manifest.json' or row.get('mode') not in ('644', '755')):
                raise SystemExit('ERR: invalid helper manifest member')
            member = helper / name
            if not member.is_file() or hashlib.sha256(member.read_bytes()).hexdigest() != row.get('sha256'):
                raise SystemExit('ERR: helper manifest content differs')
            member.chmod(int(row['mode'], 8))
            helper_declared.add(name)
        helper_manifest_path.chmod(0o644)
        if {entry.relative_to(helper).as_posix() for entry in helper.rglob('*') if entry.is_file()} != helper_declared | {'artifact-manifest.json'}:
            raise SystemExit('ERR: helper manifest inventory differs')
        print(helper)
else:
    # Older public archives lack a manifest. Retain their concrete launchers.
    for name in ('loudnorm-gpu-source-port', 'audio_clock_mux', 'aac_encode_mt'):
        executable = source / 'runtime/bin' / name
        if executable.is_file():
            executable.chmod(0o755)
print(source)
PY_ARCHIVE
)"
# Line 1 is the helper root when the release names one; the last line is audio.
SRC_DIR="${SOURCES##*$'\n'}"
HELPER_SRC=""
HELPER_DIR=""
if [[ "$SOURCES" == *$'\n'* ]]; then
  HELPER_SRC="${SOURCES%%$'\n'*}"
  HELPER_DIR="${HELPER_ROOT}/${CHANNEL:-${HELPER_SRC##*/}}"
fi

# The helper installs first: a refused helper leaves audio as it was.
python3 -I - ${HELPER_SRC:+"$HELPER_SRC" "$HELPER_DIR"} "$SRC_DIR" "$DEST_DIR" <<'PY_INSTALL'
import ctypes
import fcntl
import hashlib
from itertools import islice
import os
from pathlib import Path
import shutil
import stat
import sys
import tempfile


def sync_directory(path):
    descriptor = os.open(path, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)


def file_record(path, *, flush=False):
    descriptor = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        if not stat.S_ISREG(before.st_mode) or before.st_nlink != 1 or before.st_size > 256 * 1024 * 1024:
            raise ValueError('Unsafe installed file size or type')
        digest, total = hashlib.sha256(), 0
        with os.fdopen(descriptor, 'rb', closefd=False) as stream:
            while True:
                chunk = stream.read(65536)
                if not chunk:
                    break
                total += len(chunk)
                if total > before.st_size:
                    raise ValueError('Installed file grew during verification')
                digest.update(chunk)
        if flush:
            os.fsync(descriptor)
        fields = ('st_dev', 'st_ino', 'st_mode', 'st_nlink', 'st_uid', 'st_gid', 'st_size', 'st_mtime_ns', 'st_ctime_ns')
        expected = tuple(getattr(before, field) for field in fields)
        for after in (os.fstat(descriptor), path.lstat()):
            if tuple(getattr(after, field) for field in fields) != expected or total != before.st_size:
                raise ValueError('Installed file changed during verification')
        return stat.S_IMODE(before.st_mode), digest.hexdigest(), total
    finally:
        os.close(descriptor)


def inventory(root):
    if root.is_symlink() or not root.is_dir():
        raise ValueError('Unsafe installed payload root')
    items = list(islice(root.rglob('*'), 4097))
    if len(items) > 4096:
        raise ValueError('Unsafe installed payload root or inventory size')
    result, total = {}, 0
    for item in sorted(items):
        info = item.lstat()
        if not (stat.S_ISREG(info.st_mode) or stat.S_ISDIR(info.st_mode)):
            raise ValueError('Unsafe installed payload entry')
        record = (stat.S_IMODE(info.st_mode), None, 0)
        if stat.S_ISREG(info.st_mode):
            record = file_record(item)
            total += record[2]
            if total > 512 * 1024 * 1024:
                raise ValueError('Installed payload is oversized')
        result[item.relative_to(root).as_posix()] = record
    return result


def rename_exclusive(source, destination, exchange=False):
    library = ctypes.CDLL(None, use_errno=True)
    rename = library.renameat2
    rename.argtypes = (ctypes.c_int, ctypes.c_char_p, ctypes.c_int, ctypes.c_char_p, ctypes.c_uint)
    rename.restype = ctypes.c_int
    if rename(-100, os.fsencode(source), -100, os.fsencode(destination), 2 if exchange else 1):
        raise OSError(ctypes.get_errno(), 'Atomic installer rename refused')


def identity(path):
    try:
        value = path.lstat()
    except FileNotFoundError:
        return None
    return value.st_dev, value.st_ino


def install(source, destination):
    source, destination = Path(source), Path(destination)
    root = destination.parent
    if not root.is_absolute() or root.resolve(strict=False) != root:
        raise ValueError('Installer destination is not canonical')
    missing, ancestor = [], root
    while not ancestor.exists():
        missing.append(ancestor)
        ancestor = ancestor.parent
    for directory in reversed(missing):
        try:
            directory.mkdir(mode=0o755)
        except FileExistsError:
            if directory.is_symlink() or not directory.is_dir():
                raise ValueError('Installer namespace changed during creation')
        else:
            directory.chmod(0o755)
            sync_directory(directory)
            sync_directory(directory.parent)
    if root.resolve(strict=True) != root:
        raise ValueError('Installer namespace is not canonical')
    lock = os.open(root / ('.' + destination.name + '.install.lock'),
                   os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(lock)
        if not stat.S_ISREG(info.st_mode) or info.st_nlink != 1 or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise ValueError('Unsafe installation lock')
        fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        install_locked(source, destination)
    finally:
        os.close(lock)


def install_locked(source, destination):
    root = destination.parent
    previous = identity(destination)
    if previous is not None and (destination.is_symlink() or not destination.is_dir()):
        raise ValueError('Existing installation is not a directory')
    expected = inventory(source)
    stage = Path(tempfile.mkdtemp(prefix='.' + destination.name + '.staging.', dir=root))
    owned = identity(stage)
    committed = False
    try:
        shutil.copytree(source, stage, dirs_exist_ok=True)
        stage.chmod(0o755)
        if inventory(stage) != expected:
            raise ValueError('Staged installation differs')
        for item in stage.rglob('*'):
            if item.is_file():
                if file_record(item, flush=True) != expected[item.relative_to(stage).as_posix()]:
                    raise ValueError('Staged payload changed before durable publication')
        for directory in sorted((item for item in stage.rglob('*') if item.is_dir()), reverse=True):
            sync_directory(directory)
        sync_directory(stage)
        if identity(destination) != previous:
            raise ValueError('Installation changed before replacement')
        rename_exclusive(stage, destination, exchange=previous is not None)
        if inventory(destination) != expected:
            raise ValueError('Installed payload differs')
        sync_directory(root)
        committed = True
    except BaseException as failure:
        if identity(destination) == owned:
            if previous is not None and identity(stage) != previous:
                raise RuntimeError('Installation changed; original evidence retained at ' + str(stage))
            try:
                if previous is not None:
                    rename_exclusive(stage, destination, exchange=True)
                else:
                    rename_exclusive(destination, stage)
                sync_directory(root)
            except BaseException as recovery:
                raise RuntimeError('Rollback did not settle; inspect destination and retained stage ' + str(stage)) from recovery
        elif previous is not None and identity(stage) == previous:
            raise RuntimeError('Installation identity changed; original retained at ' + str(stage)) from failure
        raise
    finally:
        current = identity(stage)
        if current is not None and (current == owned or committed and current == previous):
            shutil.rmtree(stage)
            sync_directory(root)


if __name__ == '__main__':
    try:
        pairs = sys.argv[1:]
        if len(pairs) not in (2, 4):
            raise ValueError('Installer needs source and destination pairs')
        for index in range(0, len(pairs), 2):
            install(pairs[index], pairs[index + 1])
    except Exception as error:
        raise SystemExit('ERR: installation refused: ' + str(error))
PY_INSTALL

[[ -z "$HELPER_DIR" ]] || echo "Installed Media Pipeline Helper ${HELPER_SRC##*/} -> ${HELPER_DIR}"
echo "Installed GPU Normalize Audio v${VERSION} -> ${DEST_DIR}"
echo "Next step: in Tdarr WebUI click 'Sync Plugins' (or restart Tdarr Server/Node), then select 'GPU Normalize Audio' under Local Flow Plugins."
