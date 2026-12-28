"""Build the packet-copy carrier from original-workspace FFmpeg source, not old archives."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import re
import shlex
import shutil
import subprocess
import tempfile
from native_build_inputs import identity, compiler_inputs, read_record, write_record, admit_build_root, shared_repo_root

ROOT = Path(__file__).resolve().parents[1]
SHARED_ROOT = shared_repo_root(ROOT)
SOURCE = SHARED_ROOT / 'work/ffmpeg-loudnorm-cuda-filter/jellyfin-ffmpeg-v7.1.2-2'
BUILDS = SHARED_ROOT / 'work/runtime-audio-clock'
ARTIFACT = Path('runtime/bin/audio_clock_mux')
ARCHIVES = ('libavformat/libavformat.a', 'libavcodec/libavcodec.a', 'libavutil/libavutil.a')
SDK_OUTPUTS = (*ARCHIVES, 'config.h', 'config_components.h', 'libavutil/avconfig.h', 'libavutil/ffversion.h')
BUILD_ENV = {'PATH': os.defpath, 'LC_ALL': 'C', 'LANG': 'C', 'TZ': 'UTC',
             'SOURCE_DATE_EPOCH': '0', 'TMPDIR': '/tmp'}
CONFIGURE = (
    '--prefix=/usr', '--disable-everything', '--disable-programs', '--disable-doc', '--disable-debug',
    '--disable-autodetect', '--disable-network', '--disable-x86asm', '--disable-avfilter',
    '--disable-avdevice', '--disable-swscale', '--disable-swresample', '--enable-pic',
    '--enable-demuxer=mov', '--enable-muxer=mp4,mov', '--enable-protocol=file',
)


def source_names() -> list[str]:
    def listed(*options):
        return subprocess.check_output(['git', '-C', str(SOURCE), 'ls-files', *options, '-z'], timeout=30).decode().split('\0')
    names = listed('--cached')
    # Preserve all tracked inputs and local source additions, not pre-existing
    # diagnostic executables/archives. They are neither linked nor rebuilt here.
    additions = listed('--others', '--exclude-standard')
    source_suffixes = {'.c', '.h', '.asm', '.S', '.inc', '.mak', '.mk', '.sh', '.py', '.cpp', '.cc', '.hpp', '.m', '.mm'}
    names.extend(name for name in additions if Path(name).suffix in source_suffixes
                 or Path(name).name in {'Makefile', 'configure', 'VERSION', 'RELEASE'})
    if len(names) < 1000 or len(names) > 20000:
        raise ValueError('Unexpected FFmpeg source inventory')
    return [name for name in sorted(set(names)) if name]


def source_inputs() -> list[dict]:
    return [identity(SOURCE / name) for name in source_names()]


def run_build(command: list[str], directory: Path, log: Path) -> None:
    with log.open('ab') as output:
        result = subprocess.run(command, cwd=directory, stdout=output, stderr=subprocess.STDOUT, timeout=1800, env=BUILD_ENV)
    if result.returncode:
        with log.open('rb') as output:
            output.seek(max(0, log.stat().st_size - 6000))
            detail = output.read().decode(errors='replace')
        raise RuntimeError(f'Clock source build failed ({result.returncode}): {detail}')


def sdk(compiler: list[str]) -> tuple[Path, Path]:
    admit_build_root(BUILDS)
    inputs = source_inputs()
    version = subprocess.check_output([*compiler, '--version'], text=True, timeout=10)
    spec = {'schema': 'audio-clock-source-sdk.v1', 'source': inputs, 'configure': CONFIGURE,
            'compiler': compiler, 'compilerVersion': version, 'tools': compiler_inputs(compiler, BUILD_ENV),
            'environment': BUILD_ENV, 'owner': identity(Path(__file__).resolve()),
            'identity_owner': identity(ROOT / 'scripts/native_build_inputs.py')}
    digest = hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()
    record = BUILDS / f'{digest}.json'
    if record.exists() or record.is_symlink():
        saved = read_record(record)
        directory = Path(saved['directory'])
        if (saved['spec'] != json.loads(json.dumps(spec)) or directory.parent != BUILDS
                or directory.is_symlink() or not directory.is_dir()
                or [identity(directory / name) for name in SDK_OUTPUTS] != saved['outputs']):
            raise ValueError('Previously source-built clock SDK changed')
        return directory, record
    directory = Path(tempfile.mkdtemp(prefix='sdk-', dir=BUILDS))
    try:
        # FFmpeg explicitly supports a src/ build reference. It points at the original
        # workspace; no checkout, source copy, in-tree rebuild or old archive is used.
        (directory / 'src').symlink_to(SOURCE, target_is_directory=True)
        log = directory / 'build.log'
        run_build(['src/configure', *CONFIGURE, '--cc=' + shlex.join(compiler)], directory, log)
        jobs = min(8, len(os.sched_getaffinity(0)))
        run_build(['make', '-j', str(jobs), *ARCHIVES], directory, log)
        if (inputs != source_inputs() or spec['tools'] != compiler_inputs(compiler, BUILD_ENV)
                or spec['owner'] != identity(Path(__file__).resolve())
                or spec['identity_owner'] != identity(ROOT / 'scripts/native_build_inputs.py')):
            raise ValueError('Original FFmpeg source changed during SDK compilation')
        saved = {'spec': spec, 'directory': str(directory),
                 'outputs': [identity(directory / name) for name in SDK_OUTPUTS]}
        write_record(record, saved)
    except BaseException:
        shutil.rmtree(directory, ignore_errors=True)
        raise
    _prune_superseded_sdks(record, directory)
    return directory, record


def _pinned_sdk_refs() -> tuple[set[Path], set[Path]]:
    pinned_records: set[Path] = set()
    pinned_dirs: set[Path] = set()
    for carrier_dir in BUILDS.iterdir():
        if (not carrier_dir.is_dir() or carrier_dir.is_symlink()
                or not carrier_dir.name.startswith('carrier-')
                or not (carrier_dir / '.retain').exists()):
            continue
        manifest_path = carrier_dir / 'manifest.json'
        if not manifest_path.is_file() or manifest_path.is_symlink():
            continue
        try:
            manifest = read_record(manifest_path)
            sdk_file = manifest.get('sdk', {}).get('file')
            if isinstance(sdk_file, str) and sdk_file:
                sdk_path = Path(sdk_file)
                if sdk_path.parent == BUILDS:
                    pinned_records.add(sdk_path)
                    if sdk_path.is_file() and not sdk_path.is_symlink():
                        saved = read_record(sdk_path)
                        sdk_dir = Path(saved.get('directory', ''))
                        if sdk_dir.parent == BUILDS and sdk_dir.name.startswith('sdk-'):
                            pinned_dirs.add(sdk_dir)
        except (OSError, ValueError, KeyError, AttributeError, json.JSONDecodeError):
            continue
    return pinned_records, pinned_dirs


def _prune_superseded_sdks(keep_record: Path, keep_dir: Path, keep: int = 2) -> None:
    pinned_records, pinned_dirs = _pinned_sdk_refs()
    records = [item for item in BUILDS.glob('*.json')
               if item.is_file() and not item.is_symlink() and re.fullmatch(r'[0-9a-f]{64}\.json', item.name)]
    records.sort(key=lambda item: (item == keep_record, item.stat().st_mtime_ns), reverse=True)
    for old_record in records[keep:]:
        if old_record in pinned_records:
            continue
        try:
            saved = read_record(old_record)
            sdk_dir = Path(saved.get('directory', ''))
            if (sdk_dir.parent == BUILDS and sdk_dir.name.startswith('sdk-')
                    and sdk_dir != keep_dir and sdk_dir not in pinned_dirs
                    and not sdk_dir.is_symlink()):
                if (sdk_dir / '.retain').exists():
                    continue
                shutil.rmtree(sdk_dir, ignore_errors=True)
            old_record.unlink(missing_ok=True)
        except (OSError, ValueError, KeyError, json.JSONDecodeError):
            continue


def _prune_superseded_carriers(keep_dir: Path, keep: int = 2) -> None:
    carriers = [item for item in BUILDS.iterdir()
                if item.is_dir() and not item.is_symlink()
                and re.fullmatch(r'carrier-[a-z0-9_]{8}', item.name)
                and (item / 'manifest.json').is_file()
                and not (item / '.retain').exists()]
    carriers.sort(key=lambda item: (item == keep_dir, item.stat().st_mtime_ns), reverse=True)
    for old_dir in carriers[keep:]:
        shutil.rmtree(old_dir, ignore_errors=True)


def build_audio_clock(plugin_root: Path, output: Path, compiler: list[str]) -> dict:
    compiler = [str(Path(shutil.which(compiler[0])).resolve(strict=True)), *compiler[1:]]
    directory, record = sdk(compiler)
    native = plugin_root / 'runtime/bin'
    files = [native / name for name in ('audio_clock_mux.c', 'audio_clock_plan.c', 'audio_clock_edits.c', 'audio_clock_merge.c',
                                      'audio_clock_plan.h', 'audio_clock_io.h', 'audio_clock_edits.h', 'audio_clock_mux.h')]
    flags = ['-std=c11', '-Wall', '-Wextra', '-Werror', '-O2', '-D_FILE_OFFSET_BITS=64',
             '-I', str(directory), '-I', str(directory / 'src')]
    headers = set(files)
    for file in files[:4]:
        text = subprocess.check_output([*compiler, *flags, '-M', str(file)], text=True, timeout=30, env=BUILD_ENV)
        headers.update(Path(name).resolve(strict=True) for name in shlex.split(text.replace('\\\n', ' ').split(':', 1)[1]))
    inputs = sorted(headers | {directory / name for name in SDK_OUTPUTS})
    before, tools = [identity(file) for file in inputs], compiler_inputs(compiler, BUILD_ENV)
    command = [*compiler, *flags, *map(str, files[:4]),
               '-Wl,--start-group', *[str(directory / name) for name in ARCHIVES], '-Wl,--end-group',
               '-lm', '-latomic', '-pthread', '-o', str(output)]
    subprocess.run(command, check=True, timeout=120, env=BUILD_ENV)
    if [identity(file) for file in inputs] != before or tools != compiler_inputs(compiler, BUILD_ENV):
        raise ValueError('Clock carrier source changed while compiling')
    output.chmod(0o755)
    version = subprocess.check_output([str(output), '-version'], text=True, timeout=10).strip()
    if not version.startswith('audio-clock-mux.v1 '):
        raise ValueError('Invalid clock carrier ABI')
    print(f'OK: source-built {version}')
    return {'schema': 'audio-clock-carrier-build.v1', 'scope': 'packet-copy-proof-only', 'version': version,
            'sdk': identity(record), 'inputs': before + tools + [identity(Path(__file__).resolve()),
             identity(ROOT / 'scripts/runtime_artifacts.py'), identity(ROOT / 'scripts/native_build_inputs.py')]}


def publish_build_manifest(proof: dict, artifact: Path) -> Path:
    directory = Path(tempfile.mkdtemp(prefix='carrier-', dir=BUILDS))
    try:
        manifest = directory / 'manifest.json'
        write_record(manifest, {**proof, 'artifact': identity(artifact)})
    except BaseException:
        shutil.rmtree(directory, ignore_errors=True)
        raise
    _prune_superseded_carriers(directory)
    return manifest
