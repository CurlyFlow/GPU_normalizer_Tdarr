#!/usr/bin/env python3
from __future__ import annotations

import argparse
import ast
from contextlib import contextmanager
import ctypes.util
import errno
import fcntl
import hashlib
import json
import os
import re
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
from concurrent.futures import ThreadPoolExecutor
from pathlib import Path
import audio_clock_artifact
import aac_encode_artifact
from audio_clock_artifact import ARTIFACT as CLOCK_ARTIFACT, build_audio_clock, publish_build_manifest
from aac_encode_artifact import ARTIFACT as AAC_MT_ARTIFACT, build_aac_encode_mt
from native_build_inputs import admit_build_root, compiler_inputs


REPO_ROOT = Path(__file__).resolve().parents[1]
PTX_SOURCE = Path('runtime/cuda/loudnorm_source_port_kernels.cu')
PTX_ARTIFACT = Path('runtime/cuda/loudnorm_source_port_kernels.ptx')
PTX_COMPILER = Path('runtime/cuda/compile_cuda_ptx.py')
NATIVE_SOURCE = Path('runtime/bin/opx_loudnorm_channel_stats.c')
NATIVE_ARTIFACT = Path('runtime/bin/opx_loudnorm_channel_stats.so')
ARTIFACT_LOCK = REPO_ROOT / 'work/locks/runtime-artifacts.lock'
BUILD_CACHE = REPO_ROOT / 'work/.runtime-artifacts-build-cache.json'
BUILD_CACHE_SCHEMA = 'runtime-artifacts-build-cache.v1'
BUILD_CACHE_MAX_BYTES = 1024 * 1024
BUILD_SOURCE_SUFFIXES = frozenset({'.c', '.h', '.cu', '.cuh', '.py', '.json'})
BUILD_ARTIFACTS = (
    (PTX_ARTIFACT, 0o644, 'PTX'),
    (NATIVE_ARTIFACT, 0o755, 'native runtime'),
    (CLOCK_ARTIFACT, 0o755, 'audio clock carrier'),
    (AAC_MT_ARTIFACT, 0o755, 'multi-channel AAC encoder'),
)
BUILD_SCRIPTS = (
    Path('scripts/runtime_artifacts.py'),
    Path('scripts/audio_clock_artifact.py'),
    Path('scripts/aac_encode_artifact.py'),
    Path('scripts/native_build_inputs.py'),
    Path('scripts/aacenc_mt.patch'),
)
EXTRA_TOOLCHAIN_BINARIES = ('nasm', 'make', 'git', 'tar', 'patch', 'strip')
COMPILER_ENV_VARS = ('C_INCLUDE_PATH', 'CPATH', 'LIBRARY_PATH', 'GCC_EXEC_PREFIX')
MAX_SDK_RECORD_BYTES = 8 * 1024 * 1024
PTX_ENTRY_PATTERN = re.compile(r'(?m)^\s*(?:\.visible\s+)?\.entry\s+([A-Za-z_$][A-Za-z0-9_$]*)\s*\(')

KERNEL_SYMBOL_PROBE = '''
import json
import sys

sys.path.insert(0, sys.argv[1])
import runtime_domains  # noqa: E402,F401
from cuda_kernel_manifest import CUDA_KERNEL_SYMBOLS

print(json.dumps(list(CUDA_KERNEL_SYMBOLS)))
'''

NATIVE_ABI_PROBE = '''
import os
import sys

runtime_bin, native_path, *symbols = sys.argv[1:]
sys.path.insert(0, runtime_bin)
import runtime_domains  # noqa: E402,F401
os.environ['LOUDNORM_GPU_CHANNEL_STATS_NATIVE_LIB'] = native_path

import stats_channel_native

stats_channel_native._NATIVE_LIB = None
lib = stats_channel_native._load_native_lib()
for symbol in symbols:
    getattr(lib, symbol)
print(f'native_symbols={len(symbols)}')
'''


def fail(message: str) -> None:
    print(f'ERR: {message}', file=sys.stderr)
    raise SystemExit(1)


def sha256(path: Path) -> str:
    digest = hashlib.sha256()
    with path.open('rb') as handle:
        for block in iter(lambda: handle.read(1024 * 1024), b''):
            digest.update(block)
    return digest.hexdigest()


def require_file(path: Path) -> None:
    if not path.is_file():
        fail(f'required runtime artifact input is missing: {path}')


def nvrtc_environment() -> dict[str, str]:
    env = os.environ.copy()
    local_nvrtc = REPO_ROOT / 'work/tools/nvrtc/nvidia/cuda_nvrtc/lib/libnvrtc.so.12'
    if not env.get('NVRTC_LIB') and local_nvrtc.is_file():
        lib_dir = str(local_nvrtc.parent)
        env['NVRTC_LIB'] = str(local_nvrtc)
        env['LD_LIBRARY_PATH'] = lib_dir + (f':{env["LD_LIBRARY_PATH"]}' if env.get('LD_LIBRARY_PATH') else '')
    return env


def normalize_ptx(path: Path) -> None:
    lines = path.read_bytes().splitlines()
    path.write_bytes(b'\n'.join(line.rstrip(b' \t') for line in lines) + b'\n')


def temp_path_for(target: Path) -> Path:
    fd, raw_path = tempfile.mkstemp(prefix=f'.{target.name}.', dir=target.parent)
    os.close(fd)
    return Path(raw_path)


def replace_if_changed(temp_path: Path, target_path: Path) -> bool:
    temp_stat = temp_path.lstat()
    try:
        target_stat = target_path.lstat()
    except FileNotFoundError:
        os.replace(temp_path, target_path)
        return True
    if (
        stat.S_ISREG(target_stat.st_mode)
        and not stat.S_ISLNK(target_stat.st_mode)
        and stat.S_IMODE(target_stat.st_mode) == stat.S_IMODE(temp_stat.st_mode)
        and target_stat.st_size == temp_stat.st_size
        and sha256(temp_path) == sha256(target_path)
    ):
        temp_path.unlink(missing_ok=True)
        return False
    os.replace(temp_path, target_path)
    return True


def _lock_stamp(info):
    return (info.st_dev, info.st_ino, info.st_mode, info.st_uid, info.st_nlink,
            info.st_size, info.st_mtime_ns, info.st_ctime_ns)


@contextmanager
def artifact_lock():
    parent = ARTIFACT_LOCK.parent
    if parent.resolve() != parent:
        raise ValueError('Runtime artifact lock parent is not canonical')
    admit_build_root(parent)
    directory = os.open(parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        directory_info = os.fstat(directory)
        if directory_info.st_uid != os.geteuid() or directory_info.st_mode & 0o022:
            raise ValueError('Runtime artifact lock parent is not safely owned')
        descriptor = os.open(ARTIFACT_LOCK.name, os.O_CREAT | os.O_RDWR | os.O_NOFOLLOW | os.O_NONBLOCK,
                             0o600, dir_fd=directory)
        try:
            before = os.fstat(descriptor)
            if (not stat.S_ISREG(before.st_mode) or before.st_nlink != 1
                    or before.st_uid != os.geteuid() or before.st_mode & 0o022):
                raise ValueError('Runtime artifact lock is not a safely owned regular file')

            def assert_current():
                current_parent = parent.lstat()
                if (parent.resolve(strict=True) != parent
                        or (current_parent.st_dev, current_parent.st_ino, current_parent.st_mode, current_parent.st_uid)
                        != (directory_info.st_dev, directory_info.st_ino, directory_info.st_mode, directory_info.st_uid)
                        or _lock_stamp(os.stat(ARTIFACT_LOCK.name, dir_fd=directory, follow_symlinks=False))
                        != _lock_stamp(before) or _lock_stamp(os.fstat(descriptor)) != _lock_stamp(before)):
                    raise ValueError('Runtime artifact lock generation changed')

            assert_current()
            try:
                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            except OSError as error:
                if error.errno not in (errno.EAGAIN, errno.EACCES):
                    raise
                print('ERR: runtime artifact build lock is busy', file=sys.stderr)
                raise SystemExit(75) from None
            assert_current()
            yield
            assert_current()
        finally:
            os.close(descriptor)
    finally:
        os.close(directory)


def clean_stale(plugin_root: Path) -> None:
    removed = []
    for relative in (PTX_ARTIFACT, NATIVE_ARTIFACT, CLOCK_ARTIFACT, AAC_MT_ARTIFACT):
        target = plugin_root / relative
        for path in sorted(target.parent.glob(f'.{target.name}.*')):
            if path.is_file():
                path.unlink()
                removed.append(path.relative_to(plugin_root).as_posix())
    print(f'OK: stale runtime artifact cleanup removed={len(removed)}')
    for path in removed:
        print(f'REMOVED: {path}')


def build_ptx(plugin_root: Path, output: Path) -> None:
    subprocess.run(
        [
            sys.executable,
            str(plugin_root / PTX_COMPILER),
            str(plugin_root / PTX_SOURCE),
            str(output),
        ],
        check=True,
        env=nvrtc_environment(),
    )
    normalize_ptx(output)


def native_compiler() -> list[str]:
    compiler = shlex.split(os.environ.get('CC', 'cc'))
    if not compiler:
        fail('CC resolved to an empty compiler command')
    try:
        version = subprocess.check_output([*compiler, '--version'], text=True).splitlines()[0]
    except (OSError, subprocess.CalledProcessError, IndexError) as exc:
        fail(f'unable to inspect native compiler {compiler[0]!r}: {exc}')
    print(f'native_cc={version}')
    return compiler


def build_native(plugin_root: Path, output: Path) -> None:
    subprocess.run(
        [
            *native_compiler(),
            '-O3',
            '-fPIC',
            '-shared',
            '-pthread',
            str(plugin_root / NATIVE_SOURCE),
            '-o',
            str(output),
            '-lm',
        ],
        check=True,
    )


def run_python_probe(script: str, args: list[str], label: str) -> str:
    result = subprocess.run(
        [sys.executable, '-c', script, *args],
        capture_output=True,
        text=True,
    )
    if result.returncode != 0:
        detail = (result.stderr or result.stdout).strip() or 'no diagnostic output'
        fail(f'{label} failed with exit code {result.returncode}: {detail}')
    return result.stdout.strip()


def runtime_native_symbols(plugin_root: Path) -> tuple[str, ...]:
    symbols = set()
    runtime_bin = plugin_root / 'runtime/bin'
    for source_path in sorted(runtime_bin.rglob('*.py')):
        module = ast.parse(source_path.read_text(), filename=str(source_path))
        symbols.update(
            node.attr
            for node in ast.walk(module)
            if isinstance(node, ast.Attribute) and node.attr.startswith('opx_loudnorm_')
        )
    if not symbols:
        fail(f'native runtime references no opx_loudnorm symbols under {runtime_bin}')
    return tuple(sorted(symbols))


def validate_native_abi(plugin_root: Path, artifact: Path, label: str) -> None:
    symbols = runtime_native_symbols(plugin_root)
    output = run_python_probe(
        NATIVE_ABI_PROBE,
        [str(plugin_root / 'runtime/bin'), str(artifact.resolve()), *symbols],
        f'{label} native ABI load',
    )
    print(f'OK: {label} native ABI load {output}')


def runtime_ptx_symbols(plugin_root: Path) -> tuple[str, ...]:
    output = run_python_probe(
        KERNEL_SYMBOL_PROBE,
        [str(plugin_root / 'runtime/bin')],
        'CUDA kernel manifest load',
    )
    try:
        symbols = tuple(json.loads(output))
    except (json.JSONDecodeError, TypeError) as exc:
        fail(f'CUDA kernel manifest returned invalid symbol JSON: {exc}')
    if not symbols or any(not isinstance(symbol, str) or not symbol for symbol in symbols):
        fail('CUDA kernel manifest returned an empty or invalid symbol list')
    if len(set(symbols)) != len(symbols):
        fail('CUDA kernel manifest contains duplicate symbols')
    return symbols


def validate_ptx_symbols(plugin_root: Path, artifact: Path, label: str) -> None:
    expected = runtime_ptx_symbols(plugin_root)
    actual = tuple(PTX_ENTRY_PATTERN.findall(artifact.read_text()))
    duplicate = sorted({symbol for symbol in actual if actual.count(symbol) > 1})
    missing = sorted(set(expected) - set(actual))
    errors = []
    if duplicate:
        errors.append('duplicate entries: ' + ', '.join(duplicate))
    if missing:
        errors.append('missing entries: ' + ', '.join(missing))
    if errors:
        fail(f'{label} PTX symbol validation failed: ' + '; '.join(errors))
    extra_count = len(set(actual) - set(expected))
    print(f'OK: {label} PTX symbols={len(actual)} required={len(expected)} extra={extra_count}')


def validate_artifact_abi(plugin_root: Path, ptx_artifact: Path, native_artifact: Path, label: str) -> None:
    validate_ptx_symbols(plugin_root, ptx_artifact, label)
    validate_native_abi(plugin_root, native_artifact, label)


def validate_inputs(plugin_root: Path) -> None:
    for rel in (
        PTX_SOURCE,
        PTX_COMPILER,
        NATIVE_SOURCE,
        Path('runtime/bin/audio_clock_mux.c'),
        Path('runtime/bin/aac_encode_mt.c'),
        Path('runtime/bin/aacenc_mt.h'),
    ):
        require_file(plugin_root / rel)


def compile_all(plugin_root: Path, ptx: Path, native: Path, clock: Path, aac: Path) -> dict:
    # The four compilers share no outputs or SDK records; run them together and
    # settle every one before reporting, so no compiler outlives a failure.
    with ThreadPoolExecutor(max_workers=4) as pool:
        futures = [
            pool.submit(build_ptx, plugin_root, ptx),
            pool.submit(build_native, plugin_root, native),
            pool.submit(build_audio_clock, plugin_root, clock, native_compiler()),
            pool.submit(build_aac_encode_mt, plugin_root, aac, native_compiler()),
        ]
        errors = [future.exception() for future in futures]
    for error in errors:
        if error is not None:
            raise error
    return futures[2].result()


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


def _hash_source_entry(path: Path, rel: str) -> list[object] | None:
    try:
        info = path.lstat()
    except OSError:
        return None
    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        return None
    try:
        digest = sha256(path)
    except OSError:
        return None
    return [rel, info.st_size, info.st_mtime_ns, info.st_ctime_ns, digest]


def _runtime_source_digest(plugin_root: Path) -> str | None:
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
            entry = _hash_source_entry(path, rel)
            if entry is None:
                return None
            entries.append(entry)
    if not entries:
        return None
    entries.sort(key=lambda item: item[0])
    return _digest_json(entries)


def _build_scripts_digest() -> str | None:
    entries = []
    for rel in BUILD_SCRIPTS:
        entry = _hash_source_entry(REPO_ROOT / rel, rel.as_posix())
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


def _resolve_nvrtc_library(env: dict[str, str]) -> dict | None:
    raw = env.get('NVRTC_LIB', '')
    candidates = [raw] if raw else []
    if not raw:
        try:
            found = ctypes.util.find_library('nvrtc')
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


def _toolchain_fingerprint() -> dict | None:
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
    env = nvrtc_environment()
    nvrtc_state = _resolve_nvrtc_library(env)
    if nvrtc_state is None:
        return None
    aac_env = aac_encode_artifact._build_env()
    try:
        cc_resolved = [cc_stamp['path'], *compiler[1:]]
        compiler_tools = compiler_inputs(cc_resolved, aac_env, extra=EXTRA_TOOLCHAIN_BINARIES)
    except (OSError, subprocess.SubprocessError, ValueError, TypeError):
        return None
    return {
        'python': {'path': str(python_exec), 'stamp': python_stamp, 'version': sys.version},
        'cc': {'command': compiler, 'version': cc_version, 'binary': cc_stamp},
        'compiler_tools': compiler_tools,
        'compiler_env': {key: os.environ.get(key, '') for key in COMPILER_ENV_VARS},
        'nvrtc_lib': env.get('NVRTC_LIB', ''),
        'nvrtc_binary': nvrtc_state,
        'ld_library_path': env.get('LD_LIBRARY_PATH', ''),
        'nasm_dir_exists': aac_encode_artifact.NASM_DIR.is_dir(),
    }


def compute_build_input_fingerprint(plugin_root: Path) -> dict | None:
    runtime_digest = _runtime_source_digest(plugin_root)
    if runtime_digest is None:
        return None
    scripts_digest = _build_scripts_digest()
    if scripts_digest is None:
        return None
    ffmpeg_states = _ffmpeg_sources_fingerprint()
    if ffmpeg_states is None:
        return None
    toolchain = _toolchain_fingerprint()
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


def _read_build_cache(cache_path: Path) -> dict | None:
    receipt = _read_private_json(cache_path, BUILD_CACHE_MAX_BYTES)
    if not receipt or receipt.get('schema') != BUILD_CACHE_SCHEMA:
        return None
    return receipt


def _write_build_cache(cache_path: Path, receipt: dict) -> None:
    admit_build_root(cache_path.parent)
    payload = json.dumps(receipt, sort_keys=True).encode('utf-8')
    if len(payload) > BUILD_CACHE_MAX_BYTES:
        return
    temp = temp_path_for(cache_path)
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


def _private_file_record(path: Path, include_sha256: bool) -> dict | None:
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
            record['sha256'] = sha256(path)
        except OSError:
            return None
    return record


def _matches_private_record(expected: object, include_sha256: bool) -> Path | None:
    if not isinstance(expected, dict) or not isinstance(expected.get('file'), str):
        return None
    actual = _private_file_record(Path(expected['file']), include_sha256=include_sha256)
    if actual is None or actual != expected:
        return None
    return Path(expected['file'])


def _record_outputs(plugin_root: Path) -> dict[str, dict]:
    recorded = {}
    for rel, _expected_mode, _label in BUILD_ARTIFACTS:
        target = plugin_root / rel
        info = target.lstat()
        recorded[rel.as_posix()] = {
            'size': info.st_size,
            'mode': stat.S_IMODE(info.st_mode),
            'sha256': sha256(target),
        }
    return recorded


def _regular_file_record(path: Path) -> dict | None:
    try:
        resolved = path.resolve(strict=True)
        info = path.lstat()
    except OSError:
        return None
    if resolved != path or stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
        return None
    try:
        digest = sha256(path)
    except OSError:
        return None
    return {
        'file': str(path),
        'size': info.st_size,
        'mtime_ns': info.st_mtime_ns,
        'stamp': _stat_stamp(info),
        'sha256': digest,
    }


def _record_sdk_outputs(sdk_path: Path) -> list[dict] | None:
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
        actual = _regular_file_record(Path(item['file']))
        if actual is None:
            return None
        if 'sha256' in item and actual['sha256'] != item['sha256']:
            return None
        if 'stamp' in item and actual['stamp'] != item['stamp']:
            return None
        recorded.append(actual)
    return recorded


def _verify_sdk_outputs(expected_outputs: object) -> bool:
    if not isinstance(expected_outputs, list) or not expected_outputs:
        return False
    for expected in expected_outputs:
        if not isinstance(expected, dict) or not isinstance(expected.get('file'), str):
            return False
        actual = _regular_file_record(Path(expected['file']))
        if actual is None or actual != expected:
            return False
    return True


def _verify_cached_outputs(plugin_root: Path, receipt: dict) -> Path | None:
    outputs = receipt.get('outputs')
    if not isinstance(outputs, dict):
        return None
    for rel, expected_mode, _label in BUILD_ARTIFACTS:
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
            if sha256(target) != expected.get('sha256'):
                return None
        except OSError:
            return None
    manifest_path = _matches_private_record(receipt.get('manifest'), include_sha256=True)
    if manifest_path is None:
        return None
    if receipt.get('sdk') is not None:
        if _matches_private_record(receipt.get('sdk'), include_sha256=True) is None:
            return None
        if not _verify_sdk_outputs(receipt.get('sdk_outputs')):
            return None
    return manifest_path


def _try_build_cache_hit(plugin_root: Path, fingerprint: dict | None) -> Path | None:
    if fingerprint is None or os.environ.get('TDARR_ARTIFACTS_FORCE_BUILD') == '1':
        return None
    receipt = _read_build_cache(BUILD_CACHE)
    if (receipt is None
            or receipt.get('plugin_root') != str(plugin_root)
            or receipt.get('fingerprint') != fingerprint):
        return None
    manifest = _verify_cached_outputs(plugin_root, receipt)
    if manifest is None:
        return None
    print('OK: build cache hit (skipping rebuild)')
    outputs = receipt['outputs']
    for rel, _mode, label in BUILD_ARTIFACTS:
        print(f'OK: built {label} sha256={outputs[rel.as_posix()]["sha256"]}')
    print(f'OK: audio clock build proof={manifest}')
    return manifest


def _store_build_cache(
    plugin_root: Path,
    fingerprint_before: dict | None,
    manifest: Path,
    clock_proof: dict,
) -> None:
    if fingerprint_before is None:
        return
    fingerprint_after = compute_build_input_fingerprint(plugin_root)
    if fingerprint_after != fingerprint_before:
        return
    manifest_record = _private_file_record(manifest, include_sha256=True)
    if manifest_record is None:
        return
    sdk_record = None
    sdk_outputs = None
    sdk_meta = clock_proof.get('sdk') if isinstance(clock_proof, dict) else None
    if isinstance(sdk_meta, dict) and isinstance(sdk_meta.get('file'), str):
        sdk_path = Path(sdk_meta['file'])
        sdk_record = _private_file_record(sdk_path, include_sha256=True)
        sdk_outputs = _record_sdk_outputs(sdk_path)
        if sdk_record is None or sdk_outputs is None:
            return
    receipt = {
        'schema': BUILD_CACHE_SCHEMA,
        'plugin_root': str(plugin_root),
        'fingerprint': fingerprint_before,
        'outputs': _record_outputs(plugin_root),
        'manifest': manifest_record,
        'sdk': sdk_record,
        'sdk_outputs': sdk_outputs,
    }
    _write_build_cache(BUILD_CACHE, receipt)


def build(plugin_root: Path) -> None:
    validate_inputs(plugin_root)
    fingerprint_before = compute_build_input_fingerprint(plugin_root)
    if _try_build_cache_hit(plugin_root, fingerprint_before) is not None:
        return
    ptx_target = plugin_root / PTX_ARTIFACT
    native_target = plugin_root / NATIVE_ARTIFACT
    ptx_temp = temp_path_for(ptx_target)
    native_temp = temp_path_for(native_target)
    clock_target = plugin_root / CLOCK_ARTIFACT
    clock_temp = temp_path_for(clock_target)
    aac_target = plugin_root / AAC_MT_ARTIFACT
    aac_temp = temp_path_for(aac_target)
    try:
        clock_proof = compile_all(plugin_root, ptx_temp, native_temp, clock_temp, aac_temp)
        ptx_temp.chmod(0o644)
        native_temp.chmod(0o755)
        validate_artifact_abi(plugin_root, ptx_temp, native_temp, 'rebuilt')
        replace_if_changed(ptx_temp, ptx_target)
        replace_if_changed(native_temp, native_target)
        replace_if_changed(clock_temp, clock_target)
        replace_if_changed(aac_temp, aac_target)
        manifest = publish_build_manifest(clock_proof, clock_target)
    finally:
        ptx_temp.unlink(missing_ok=True)
        native_temp.unlink(missing_ok=True)
        clock_temp.unlink(missing_ok=True)
        aac_temp.unlink(missing_ok=True)
    _store_build_cache(plugin_root, fingerprint_before, manifest, clock_proof)
    print(f'OK: built PTX sha256={sha256(ptx_target)}')
    print(f'OK: built native runtime sha256={sha256(native_target)}')
    print(f'OK: built audio clock carrier sha256={sha256(clock_target)}')
    print(f'OK: built multi-channel AAC encoder sha256={sha256(aac_target)}')
    print(f'OK: audio clock build proof={manifest}')


def assert_matches(expected: Path, rebuilt: Path, label: str) -> None:
    expected_hash = sha256(expected)
    rebuilt_hash = sha256(rebuilt)
    if expected_hash != rebuilt_hash or expected.read_bytes() != rebuilt.read_bytes():
        fail(
            f'{label} artifact does not match its deterministic rebuild: '
            f'expected_sha256={expected_hash} rebuilt_sha256={rebuilt_hash}; '
            'run scripts/runtime_artifacts.py build <plugin-root>'
        )
    print(f'OK: verified {label} sha256={expected_hash}')


def verify(plugin_root: Path) -> None:
    validate_inputs(plugin_root)
    ptx_target = plugin_root / PTX_ARTIFACT
    native_target = plugin_root / NATIVE_ARTIFACT
    clock_target = plugin_root / CLOCK_ARTIFACT
    aac_target = plugin_root / AAC_MT_ARTIFACT
    require_file(ptx_target)
    require_file(native_target)
    require_file(clock_target)
    require_file(aac_target)
    ptx_temp = temp_path_for(ptx_target)
    native_temp = temp_path_for(native_target)
    clock_temp = temp_path_for(clock_target)
    aac_temp = temp_path_for(aac_target)
    try:
        compile_all(plugin_root, ptx_temp, native_temp, clock_temp, aac_temp)
        ptx_temp.chmod(0o644)
        native_temp.chmod(0o755)
        assert_matches(ptx_target, ptx_temp, 'PTX')
        assert_matches(native_target, native_temp, 'native runtime')
        assert_matches(clock_target, clock_temp, 'audio clock carrier')
        assert_matches(aac_target, aac_temp, 'multi-channel AAC encoder')
        validate_artifact_abi(plugin_root, ptx_target, native_target, 'packaged')
        validate_artifact_abi(plugin_root, ptx_temp, native_temp, 'rebuilt')
    finally:
        ptx_temp.unlink(missing_ok=True)
        native_temp.unlink(missing_ok=True)
        clock_temp.unlink(missing_ok=True)
        aac_temp.unlink(missing_ok=True)


def main() -> None:
    parser = argparse.ArgumentParser(description='Build or verify deterministic gpuNormalizeAudio runtime artifacts.')
    parser.add_argument('command', choices=('build', 'verify', 'clean-stale'))
    parser.add_argument('plugin_root', type=Path)
    args = parser.parse_args()
    plugin_root = args.plugin_root.resolve()
    if not plugin_root.is_dir():
        fail(f'plugin root is not a directory: {plugin_root}')
    with artifact_lock():
        if args.command == 'build':
            build(plugin_root)
        elif args.command == 'verify':
            verify(plugin_root)
        else:
            clean_stale(plugin_root)


if __name__ == '__main__':
    main()
