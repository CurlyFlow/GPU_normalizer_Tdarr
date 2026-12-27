#!/usr/bin/env python3
from __future__ import annotations

import hashlib
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
from pathlib import Path

import aac_encode_artifact
import audio_clock_artifact
from native_build_inputs import admit_build_root


BUILD_CACHE_SCHEMA = 'runtime-artifacts-build-cache.v1'
BUILD_CACHE_MAX_BYTES = 1024 * 1024
BUILD_SOURCE_SUFFIXES = frozenset({'.c', '.h', '.cu', '.cuh', '.py', '.json'})
EXTRA_TOOLCHAIN_BINARIES = ('nasm', 'make', 'git', 'tar', 'patch', 'strip')
COMPILER_ENV_VARS = ('C_INCLUDE_PATH', 'CPATH', 'LIBRARY_PATH', 'GCC_EXEC_PREFIX')
MAX_SDK_RECORD_BYTES = 8 * 1024 * 1024


def _stat_stamp(info: os.stat_result) -> list[str]:
    return [str(value) for value in (
        info.st_dev, info.st_ino, info.st_mode,
        info.st_size, info.st_mtime_ns, info.st_ctime_ns,
    )]


def _resolved_binary_stamp(command: str, path_env: str | None = None) -> dict | None:
    found = shutil.which(command, path=path_env) if path_env is not None else shutil.which(command)
    if not found:
        return None
    try:
        resolved = Path(found).resolve(strict=True)
        info = resolved.lstat()
    except OSError:
        return None
    if not stat.S_ISREG(info.st_mode):
        return None
    return {'path': str(resolved), 'stamp': _stat_stamp(info)}


def _digest_json(value: object) -> str:
    payload = json.dumps(value, sort_keys=True, separators=(',', ':')).encode('utf-8')
    return hashlib.sha256(payload).hexdigest()


def _hash_source_entry(path: Path, rel: str, sha256_fn) -> list[object] | None:
    try:
        info = path.lstat()
    except OSError:
        return None
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        return None
    try:
        digest = sha256_fn(path)
    except OSError:
        return None
    return [rel, info.st_size, info.st_mtime_ns, info.st_ctime_ns, digest]


def runtime_source_digest(plugin_root: Path, sha256_fn) -> str | None:
    runtime_root = plugin_root / 'runtime'
    try:
        if runtime_root.is_symlink() or not runtime_root.is_dir():
            return None
    except OSError:
        return None
    entries = []
    for dirpath, dirnames, filenames in os.walk(runtime_root, followlinks=False):
        dirnames[:] = sorted(name for name in dirnames if name != '__pycache__')
        current = Path(dirpath)
        for dirname in dirnames:
            if (current / dirname).is_symlink():
                return None
        for filename in sorted(filenames):
            path = current / filename
            if path.suffix not in BUILD_SOURCE_SUFFIXES:
                continue
            rel = path.relative_to(plugin_root).as_posix()
            entry = _hash_source_entry(path, rel, sha256_fn)
            if entry is None:
                return None
            entries.append(entry)
    if not entries:
        return None
    entries.sort(key=lambda item: item[0])
    return _digest_json(entries)


def build_scripts_digest(repo_root: Path, build_scripts: tuple[Path, ...], sha256_fn) -> str | None:
    entries = []
    for rel in build_scripts:
        entry = _hash_source_entry(repo_root / rel, rel.as_posix(), sha256_fn)
        if entry is None:
            return None
        entries.append(entry)
    return _digest_json(entries)


def _ffmpeg_source_state(source: Path, is_clock_source: bool) -> dict | None:
    try:
        if not source.is_dir() or source.resolve(strict=True) != source:
            return None
        head_run = subprocess.run(
            ['git', '-C', str(source), 'rev-parse', 'HEAD'],
            capture_output=True, text=True, timeout=10, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    head = head_run.stdout.strip()
    if head_run.returncode != 0 or not head:
        return None
    if is_clock_source:
        try:
            names = audio_clock_artifact.source_names()
        except (OSError, subprocess.SubprocessError, ValueError):
            return None
        digest = hashlib.sha256()
        for name in names:
            try:
                info = os.lstat(source / name)
            except OSError:
                return None
            if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
                return None
            digest.update(f'{name}\0{":".join(_stat_stamp(info))}\n'.encode('utf-8'))
        return {'source': str(source), 'head': head, 'mode': 'inventory',
                'count': len(names), 'digest': digest.hexdigest()}
    try:
        status_run = subprocess.run(
            ['git', '-C', str(source), 'status', '--porcelain'],
            capture_output=True, text=True, timeout=30, check=False,
        )
    except (OSError, subprocess.SubprocessError):
        return None
    if status_run.returncode != 0 or status_run.stdout:
        return None
    return {'source': str(source), 'head': head, 'mode': 'clean'}


def _ffmpeg_sources_fingerprint() -> list[dict] | None:
    clock_source = audio_clock_artifact.SOURCE
    aac_source = aac_encode_artifact.SOURCE
    clock_state = _ffmpeg_source_state(clock_source, is_clock_source=True)
    if clock_state is None:
        return None
    states = [clock_state]
    if aac_source != clock_source:
        aac_state = _ffmpeg_source_state(aac_source, is_clock_source=False)
        if aac_state is None:
            return None
        states.append(aac_state)
    return states


def _find_shared_library(soname: str, env: dict[str, str]) -> Path | None:
    if '/' in soname:
        candidates = [Path(soname)]
    else:
        candidates = [
            Path(entry) / soname
            for entry in env.get('LD_LIBRARY_PATH', '').split(':')
            if entry
        ]
        try:
            ldconfig = subprocess.run(
                ['ldconfig', '-p'],
                capture_output=True, text=True, timeout=5, check=False,
            )
        except (OSError, subprocess.SubprocessError):
            ldconfig = None
        if ldconfig is not None and ldconfig.returncode == 0:
            pattern = re.compile(rf'^\s*{re.escape(soname)}\s+\(.*\)\s*=>\s*(\S+)\s*$')
            for line in ldconfig.stdout.splitlines():
                match = pattern.match(line)
                if match:
                    candidates.append(Path(match.group(1)))
        candidates.append(Path(soname))
    for candidate in candidates:
        try:
            resolved = candidate.resolve(strict=True)
            info = resolved.lstat()
        except OSError:
            continue
        if stat.S_ISREG(info.st_mode):
            return resolved
    return None


def _resolve_nvrtc_library(env: dict[str, str], find_library_fn) -> dict | None:
    raw = env.get('NVRTC_LIB', '')
    candidates = [raw] if raw else []
    if not raw:
        try:
            found = find_library_fn('nvrtc')
        except (OSError, RuntimeError):
            found = None
        if found:
            candidates.append(found)
        candidates.extend(('libnvrtc.so', 'libnvrtc.so.12'))
    for candidate in candidates:
        resolved = _find_shared_library(candidate, env)
        if resolved is None:
            continue
        try:
            info = resolved.lstat()
        except OSError:
            return None
        if stat.S_ISREG(info.st_mode):
            return {'path': str(resolved), 'stamp': _stat_stamp(info)}
    return None


def _toolchain_fingerprint(nvrtc_env: dict[str, str], compiler_inputs_fn, find_library_fn) -> dict | None:
    compiler = shlex.split(os.environ.get('CC', 'cc'))
    if not compiler:
        return None
    try:
        cc_version = subprocess.check_output(
            [*compiler, '--version'], text=True, timeout=10,
        ).splitlines()[0]
        python_exec = Path(sys.executable).resolve(strict=True)
        python_stamp = _stat_stamp(python_exec.lstat())
    except (OSError, subprocess.SubprocessError, IndexError):
        return None
    cc_stamp = _resolved_binary_stamp(compiler[0])
    if cc_stamp is None:
        return None
    nvrtc_state = _resolve_nvrtc_library(nvrtc_env, find_library_fn)
    if nvrtc_state is None:
        return None
    aac_env = aac_encode_artifact._build_env()
    try:
        cc_resolved = [cc_stamp['path'], *compiler[1:]]
        compiler_tools = compiler_inputs_fn(cc_resolved, aac_env, extra=EXTRA_TOOLCHAIN_BINARIES)
    except (OSError, subprocess.SubprocessError, ValueError, TypeError):
        return None
    return {
        'python': {'path': str(python_exec), 'stamp': python_stamp, 'version': sys.version},
        'cc': {'command': compiler, 'version': cc_version, 'binary': cc_stamp},
        'compiler_tools': compiler_tools,
        'compiler_env': {key: os.environ.get(key, '') for key in COMPILER_ENV_VARS},
        'nvrtc_lib': nvrtc_env.get('NVRTC_LIB', ''),
        'nvrtc_binary': nvrtc_state,
        'ld_library_path': nvrtc_env.get('LD_LIBRARY_PATH', ''),
        'nasm_dir_exists': aac_encode_artifact.NASM_DIR.is_dir(),
    }


def compute_build_input_fingerprint(
    plugin_root: Path,
    *,
    repo_root: Path,
    build_scripts: tuple[Path, ...],
    nvrtc_env: dict[str, str],
    compiler_inputs_fn,
    find_library_fn,
    sha256_fn,
) -> dict | None:
    runtime_digest = runtime_source_digest(plugin_root, sha256_fn)
    if runtime_digest is None:
        return None
    scripts_digest = build_scripts_digest(repo_root, build_scripts, sha256_fn)
    if scripts_digest is None:
        return None
    ffmpeg_states = _ffmpeg_sources_fingerprint()
    if ffmpeg_states is None:
        return None
    toolchain = _toolchain_fingerprint(nvrtc_env, compiler_inputs_fn, find_library_fn)
    if toolchain is None:
        return None
    return {
        'runtime_sources': runtime_digest,
        'build_scripts': scripts_digest,
        'ffmpeg_sources': ffmpeg_states,
        'toolchain': toolchain,
    }


def _read_private_json(path: Path, max_bytes: int) -> dict | None:
    try:
        info = path.lstat()
        if (path.resolve(strict=True) != path or stat.S_ISLNK(info.st_mode)
                or not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid != os.geteuid() or info.st_mode & 0o077
                or info.st_size < 1 or info.st_size > max_bytes):
            return None
        data = json.loads(path.read_text(encoding='utf-8'))
    except (OSError, ValueError, TypeError):
        return None
    return data if isinstance(data, dict) else None


def read_build_cache(cache_path: Path) -> dict | None:
    receipt = _read_private_json(cache_path, BUILD_CACHE_MAX_BYTES)
    if not receipt or receipt.get('schema') != BUILD_CACHE_SCHEMA:
        return None
    return receipt


def write_build_cache(cache_path: Path, receipt: dict, temp_path_fn) -> None:
    admit_build_root(cache_path.parent)
    payload = json.dumps(receipt, sort_keys=True).encode('utf-8')
    if len(payload) > BUILD_CACHE_MAX_BYTES:
        return
    temp = temp_path_fn(cache_path)
    try:
        with temp.open('wb') as handle:
            handle.write(payload)
            handle.flush()
            os.fsync(handle.fileno())
        temp.chmod(0o600)
        os.replace(temp, cache_path)
        dir_fd = os.open(cache_path.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
        try:
            os.fsync(dir_fd)
        finally:
            os.close(dir_fd)
    finally:
        temp.unlink(missing_ok=True)


def _private_file_record(path: Path, include_sha256: bool, sha256_fn) -> dict | None:
    try:
        resolved = path.resolve(strict=True)
        info = resolved.lstat()
    except OSError:
        return None
    if (resolved != path or stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode)
            or info.st_nlink != 1 or info.st_uid != os.geteuid() or info.st_mode & 0o077):
        return None
    record = {'file': str(path), 'size': info.st_size, 'stamp': _stat_stamp(info)}
    if include_sha256:
        try:
            record['sha256'] = sha256_fn(path)
        except OSError:
            return None
    return record


def _matches_private_record(expected: object, include_sha256: bool, sha256_fn) -> Path | None:
    if not isinstance(expected, dict) or not isinstance(expected.get('file'), str):
        return None
    actual = _private_file_record(Path(expected['file']), include_sha256=include_sha256, sha256_fn=sha256_fn)
    if actual is None or actual != expected:
        return None
    return Path(expected['file'])


def _record_outputs(plugin_root: Path, build_artifacts: tuple, sha256_fn) -> dict[str, dict]:
    recorded = {}
    for rel, _expected_mode, _label in build_artifacts:
        target = plugin_root / rel
        info = target.lstat()
        recorded[rel.as_posix()] = {
            'size': info.st_size,
            'mode': stat.S_IMODE(info.st_mode),
            'sha256': sha256_fn(target),
        }
    return recorded


def _regular_file_record(path: Path, sha256_fn) -> dict | None:
    try:
        resolved = path.resolve(strict=True)
        info = path.lstat()
    except OSError:
        return None
    if resolved != path or stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        return None
    try:
        digest = sha256_fn(path)
    except OSError:
        return None
    return {
        'file': str(path),
        'size': info.st_size,
        'mtime_ns': info.st_mtime_ns,
        'stamp': _stat_stamp(info),
        'sha256': digest,
    }


def _record_sdk_outputs(sdk_path: Path, sha256_fn) -> list[dict] | None:
    sdk_data = _read_private_json(sdk_path, MAX_SDK_RECORD_BYTES)
    if sdk_data is None:
        return None
    raw_outputs = sdk_data.get('outputs')
    if not isinstance(raw_outputs, list) or not raw_outputs:
        return None
    recorded = []
    for item in raw_outputs:
        if not isinstance(item, dict) or not isinstance(item.get('file'), str):
            return None
        actual = _regular_file_record(Path(item['file']), sha256_fn)
        if actual is None:
            return None
        if 'sha256' in item and actual['sha256'] != item['sha256']:
            return None
        if 'stamp' in item and actual['stamp'] != item['stamp']:
            return None
        recorded.append(actual)
    return recorded


def _verify_sdk_outputs(expected_outputs: object, sha256_fn) -> bool:
    if not isinstance(expected_outputs, list) or not expected_outputs:
        return False
    for expected in expected_outputs:
        if not isinstance(expected, dict) or not isinstance(expected.get('file'), str):
            return False
        actual = _regular_file_record(Path(expected['file']), sha256_fn)
        if actual is None or actual != expected:
            return False
    return True


def _verify_cached_outputs(plugin_root: Path, receipt: dict, build_artifacts: tuple, sha256_fn) -> Path | None:
    outputs = receipt.get('outputs')
    if not isinstance(outputs, dict):
        return None
    for rel, expected_mode, _label in build_artifacts:
        expected = outputs.get(rel.as_posix())
        if not isinstance(expected, dict):
            return None
        target = plugin_root / rel
        try:
            info = target.lstat()
        except OSError:
            return None
        if (stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode)
                or stat.S_IMODE(info.st_mode) != expected_mode
                or expected.get('mode') != expected_mode
                or info.st_size != expected.get('size')):
            return None
        try:
            if sha256_fn(target) != expected.get('sha256'):
                return None
        except OSError:
            return None
    manifest_path = _matches_private_record(receipt.get('manifest'), include_sha256=True, sha256_fn=sha256_fn)
    if manifest_path is None:
        return None
    if receipt.get('sdk') is not None:
        if _matches_private_record(receipt.get('sdk'), include_sha256=True, sha256_fn=sha256_fn) is None:
            return None
        if not _verify_sdk_outputs(receipt.get('sdk_outputs'), sha256_fn):
            return None
    return manifest_path


def try_build_cache_hit(
    plugin_root: Path,
    fingerprint: dict | None,
    *,
    cache_path: Path,
    build_artifacts: tuple,
    sha256_fn,
) -> Path | None:
    if fingerprint is None or os.environ.get('TDARR_ARTIFACTS_FORCE_BUILD') == '1':
        return None
    receipt = read_build_cache(cache_path)
    if (receipt is None
            or receipt.get('plugin_root') != str(plugin_root)
            or receipt.get('fingerprint') != fingerprint):
        return None
    manifest = _verify_cached_outputs(plugin_root, receipt, build_artifacts, sha256_fn)
    if manifest is None:
        return None
    print('OK: build cache hit (skipping rebuild)')
    outputs = receipt['outputs']
    for rel, _mode, label in build_artifacts:
        print(f'OK: built {label} sha256={outputs[rel.as_posix()]["sha256"]}')
    print(f'OK: audio clock build proof={manifest}')
    return manifest


def store_build_cache(
    plugin_root: Path,
    fingerprint_before: dict | None,
    manifest: Path,
    clock_proof: dict,
    *,
    cache_path: Path,
    build_artifacts: tuple,
    fingerprint_fn,
    sha256_fn,
    temp_path_fn,
) -> None:
    if fingerprint_before is None:
        return
    if fingerprint_fn(plugin_root) != fingerprint_before:
        return
    manifest_record = _private_file_record(manifest, include_sha256=True, sha256_fn=sha256_fn)
    if manifest_record is None:
        return
    sdk_record = None
    sdk_outputs = None
    sdk_meta = clock_proof.get('sdk') if isinstance(clock_proof, dict) else None
    if isinstance(sdk_meta, dict) and isinstance(sdk_meta.get('file'), str):
        sdk_path = Path(sdk_meta['file'])
        sdk_record = _private_file_record(sdk_path, include_sha256=True, sha256_fn=sha256_fn)
        sdk_outputs = _record_sdk_outputs(sdk_path, sha256_fn)
        if sdk_record is None or sdk_outputs is None:
            return
    receipt = {
        'schema': BUILD_CACHE_SCHEMA,
        'plugin_root': str(plugin_root),
        'fingerprint': fingerprint_before,
        'outputs': _record_outputs(plugin_root, build_artifacts, sha256_fn),
        'manifest': manifest_record,
        'sdk': sdk_record,
        'sdk_outputs': sdk_outputs,
    }
    write_build_cache(cache_path, receipt, temp_path_fn)
