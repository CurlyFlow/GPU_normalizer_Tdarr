"""Build the bit-exact multi-channel AAC-LC encoder from local Jellyfin FFmpeg 7.1.2 source."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shlex
import shutil
import subprocess
import tempfile
from native_build_inputs import identity, assert_inputs, tree_inputs, compiler_inputs, read_record, write_record, admit_build_root, shared_repo_root

ROOT = Path(__file__).resolve().parents[1]
SHARED_ROOT = shared_repo_root(ROOT)
SOURCE = SHARED_ROOT / 'work/ffmpeg-loudnorm-cuda-filter/jellyfin-ffmpeg-v7.1.2-2'
NASM_DIR = SHARED_ROOT / 'work/ffmpeg-loudnorm-cuda-filter/tools/nasm-2.16.03'
PATCH = ROOT / 'scripts/aacenc_mt.patch'
BUILDS = SHARED_ROOT / 'work/runtime-aac-encode'
ARTIFACT = Path('runtime/bin/aac_encode_mt')
ARCHIVES = (
    'libavformat/libavformat.a',
    'libavcodec/libavcodec.a',
    'libswresample/libswresample.a',
    'libavutil/libavutil.a',
)
SDK_OUTPUTS = (*ARCHIVES, 'config.h', 'config_components.h', 'libavutil/avconfig.h', 'libavutil/ffversion.h')
CONFIGURE = (
    '--prefix=/usr', '--disable-everything', '--disable-programs', '--disable-doc', '--disable-debug',
    '--disable-autodetect', '--disable-network', '--disable-avfilter', '--disable-avdevice',
    '--disable-swscale', '--enable-pic', '--enable-x86asm', '--enable-swresample',
    '--enable-encoder=aac', '--enable-muxer=mp4,ipod,adts', '--enable-protocol=file,pipe',
)


def _build_env() -> dict[str, str]:
    path_parts = [os.defpath]
    if NASM_DIR.is_dir():
        path_parts.insert(0, str(NASM_DIR))
    return {
        'PATH': ':'.join(path_parts),
        'LC_ALL': 'C',
        'LANG': 'C',
        'TZ': 'UTC',
        'SOURCE_DATE_EPOCH': '0',
        'TMPDIR': '/tmp',
    }


def _run_build(command: list[str], cwd: Path, log: Path, env: dict[str, str]) -> None:
    with log.open('ab') as out:
        result = subprocess.run(command, cwd=cwd, stdout=out, stderr=subprocess.STDOUT, timeout=1800, env=env)
    if result.returncode:
        with log.open('rb') as out:
            out.seek(max(0, log.stat().st_size - 6000))
            detail = out.read().decode(errors='replace')
        raise RuntimeError(f'AAC encoder SDK build failed ({result.returncode}): {detail}')


def _sdk_spec(plugin_root: Path, compiler: list[str]) -> dict:
    env = _build_env()
    header = plugin_root / 'runtime/bin/aacenc_mt.h'
    head_rev = subprocess.check_output(['git', '-C', str(SOURCE), 'rev-parse', 'HEAD'], text=True, timeout=10).strip()
    version = subprocess.check_output([*compiler, '--version'], text=True, timeout=10)
    return {
        'schema': 'aac-encode-mt-sdk.v2',
        'head': head_rev,
        'inputs': [identity(PATCH), identity(header), identity(Path(__file__).resolve()),
                   identity(ROOT / 'scripts/native_build_inputs.py')],
        'configure': list(CONFIGURE),
        'compiler': list(compiler),
        'compilerVersion': version,
        'environment': env,
        'tools': compiler_inputs(compiler, env, extra=('nasm', 'make', 'git', 'tar', 'patch', 'strip')),
    }


def _sdk(plugin_root: Path, compiler: list[str]) -> tuple[Path, Path, dict]:
    spec = _sdk_spec(plugin_root, compiler)
    digest = hashlib.sha256(json.dumps(spec, sort_keys=True).encode()).hexdigest()
    admit_build_root(BUILDS)
    record = BUILDS / f'sdk-{digest}.json'
    if record.exists() or record.is_symlink():
        saved = read_record(record)
        src_dir = Path(saved['src_dir'])
        build_dir = Path(saved['build_dir'])
        if (saved.get('spec') != spec or src_dir.name != 'src' or build_dir.name != 'build'
                or src_dir.parent != build_dir.parent or src_dir.parent.parent != BUILDS
                or not src_dir.parent.name.startswith('aac-sdk-')
                or src_dir.resolve(strict=True) != src_dir or build_dir.resolve(strict=True) != build_dir
                or tree_inputs(src_dir) != saved.get('source')
                or [identity(build_dir / rel) for rel in SDK_OUTPUTS] != saved.get('outputs')):
            raise ValueError('Previously source-built AAC SDK changed')
        return src_dir, build_dir, saved
    return _build_sdk(plugin_root, compiler, spec, record, digest)


def _prune_superseded_sdks(keep_record: Path, keep_root: Path, keep: int = 2) -> None:
    records = [item for item in BUILDS.glob('sdk-*.json') if item.is_file() and not item.is_symlink()]
    records.sort(key=lambda item: (item == keep_record, item.stat().st_mtime_ns), reverse=True)
    for old_record in records[keep:]:
        try:
            saved = read_record(old_record)
            src_dir = Path(saved.get('src_dir', ''))
            sdk_root = src_dir.parent
            if (src_dir.name == 'src' and sdk_root.parent == BUILDS
                    and sdk_root.name.startswith('aac-sdk-') and sdk_root != keep_root
                    and not sdk_root.is_symlink()):
                if (sdk_root / '.retain').exists():
                    continue
                shutil.rmtree(sdk_root, ignore_errors=True)
            old_record.unlink(missing_ok=True)
        except (OSError, ValueError, KeyError, json.JSONDecodeError):
            continue


def _build_sdk(plugin_root, compiler, spec, record, digest):
    env = spec['environment']

    root_dir = Path(tempfile.mkdtemp(prefix=f'aac-sdk-{digest[:12]}-', dir=BUILDS))
    try:
        src_dir = root_dir / 'src'
        build_dir = root_dir / 'build'
        src_dir.mkdir()
        build_dir.mkdir()
        log = root_dir / 'build.log'

        with subprocess.Popen(['git', '-C', str(SOURCE), 'archive', spec['head']], stdout=subprocess.PIPE) as archive:
            try:
                subprocess.run(['tar', '-x', '-C', str(src_dir)], stdin=archive.stdout, check=True, timeout=120)
                if archive.wait(timeout=30) != 0:
                    raise RuntimeError('git archive of pinned Jellyfin FFmpeg source failed')
            finally:
                if archive.poll() is None:
                    archive.kill()
                    archive.wait(timeout=5)

        shutil.copy2(plugin_root / 'runtime/bin/aacenc_mt.h', src_dir / 'libavcodec/aacenc_mt.h')
        subprocess.run(['patch', '-p1', '-i', str(PATCH)], cwd=src_dir, check=True, stdout=subprocess.DEVNULL, timeout=30)
        (build_dir / 'src').symlink_to(src_dir, target_is_directory=True)
        applied_source = tree_inputs(src_dir)
        _run_build(['src/configure', *CONFIGURE, '--cc=' + shlex.join(compiler)], build_dir, log, env)
        jobs = min(12, len(os.sched_getaffinity(0)))
        _run_build(['make', '-j', str(jobs), *ARCHIVES], build_dir, log, env)
        if _sdk_spec(plugin_root, compiler) != spec or tree_inputs(src_dir) != applied_source:
            raise ValueError('AAC SDK source or tool changed while compiling')
        saved = {'spec': spec, 'src_dir': str(src_dir), 'build_dir': str(build_dir),
                 'source': applied_source, 'outputs': [identity(build_dir / rel) for rel in SDK_OUTPUTS]}
        write_record(record, saved)
    except BaseException:
        shutil.rmtree(root_dir, ignore_errors=True)
        raise
    _prune_superseded_sdks(record, root_dir)
    return src_dir, build_dir, saved


def build_aac_encode_mt(plugin_root: Path, output: Path, compiler: list[str]) -> None:
    compiler = [str(Path(shutil.which(compiler[0])).resolve(strict=True)), *compiler[1:]]
    env = _build_env()
    src_dir, build_dir, sdk = _sdk(plugin_root, compiler)
    driver = plugin_root / 'runtime/bin/aac_encode_mt.c'
    command = [
        *compiler, '-std=c11', '-O3', '-Wall', '-Wextra', '-Werror', '-D_FILE_OFFSET_BITS=64',
        f'-ffile-prefix-map={ROOT}=.', '-Wl,--build-id=none',
        '-I', str(build_dir), '-I', str(src_dir), str(driver),
        '-Wl,--start-group', *[str(build_dir / name) for name in ARCHIVES], '-Wl,--end-group',
        '-lm', '-latomic', '-pthread', '-o', str(output),
    ]
    inputs = sdk['source'] + sdk['outputs'] + sdk['spec']['inputs'] + sdk['spec']['tools'] + [identity(driver)]
    assert_inputs(inputs)
    subprocess.run(command, check=True, timeout=120, env=env)
    strip = shutil.which('strip', path=env['PATH'])
    if strip:
        subprocess.run([strip, '--strip-unneeded', str(output)], check=True, timeout=30, env=env)
    assert_inputs(inputs)
    output.chmod(0o755)
    version = subprocess.check_output([str(output), '-version'], text=True, timeout=10).strip()
    if not version.startswith('aac-encode-mt.v1 '):
        raise ValueError(f'Invalid aac_encode_mt ABI: {version}')
    print(f'OK: source-built {version}')
