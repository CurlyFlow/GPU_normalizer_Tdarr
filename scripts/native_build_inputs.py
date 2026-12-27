"""Shared native-build byte/generation evidence; SDK source policies stay with their owners."""
from __future__ import annotations

import hashlib
import json
import os
from pathlib import Path
import shutil
import stat
import subprocess

MAX_INPUT_BYTES = 256 * 1024 * 1024
MAX_RECORD_BYTES = 8 * 1024 * 1024


def _stamp(info):
    return [str(value) for value in (info.st_dev, info.st_ino, info.st_mode,
                                    info.st_size, info.st_mtime_ns, info.st_ctime_ns)]


def _read(file, limit, private=False):
    file = Path(file)
    if not file.is_absolute() or file.resolve(strict=True) != file:
        raise ValueError('Native build input is not canonical')
    descriptor = os.open(file, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    try:
        before = os.fstat(descriptor)
        if (not stat.S_ISREG(before.st_mode) or before.st_size > limit
                or (private and (before.st_nlink != 1 or before.st_uid != os.geteuid()
                                 or before.st_mode & 0o077))):
            raise ValueError('Native build input type, size or ownership differs')
        with os.fdopen(descriptor, 'rb', closefd=False) as stream:
            data = stream.read(before.st_size + 1)
        if (len(data) != before.st_size or _stamp(os.fstat(descriptor)) != _stamp(before)
                or _stamp(file.lstat()) != _stamp(before)):
            raise ValueError('Native build input changed while reading')
        return data, _stamp(before)
    finally:
        os.close(descriptor)


def identity(file: Path) -> dict:
    data, stamp = _read(file, MAX_INPUT_BYTES)
    return {'file': str(file), 'stamp': stamp, 'sha256': hashlib.sha256(data).hexdigest()}


def assert_inputs(inputs):
    if [identity(Path(value['file'])) for value in inputs] != inputs:
        raise ValueError('Native build source, tool or output changed')


def shared_repo_root(repo_root: Path) -> Path:
    """Resolve the main repository root for linked/detached git worktrees without spawning git."""
    ffmpeg_rel = Path('work/ffmpeg-loudnorm-cuda-filter/jellyfin-ffmpeg-v7.1.2-2')
    if (repo_root / ffmpeg_rel).is_dir():
        return repo_root
    git_file = repo_root / '.git'
    try:
        if not git_file.is_file():
            return repo_root
        content = git_file.read_text(encoding='utf-8').strip()
        if not content.startswith('gitdir:'):
            return repo_root
        raw_gitdir = content[len('gitdir:'):].strip()
        if not raw_gitdir:
            return repo_root
        gitdir = Path(raw_gitdir)
        if not gitdir.is_absolute():
            gitdir = repo_root / gitdir
        gitdir = gitdir.resolve(strict=True)
        commondir_file = gitdir / 'commondir'
        if commondir_file.is_file():
            raw_common = commondir_file.read_text(encoding='utf-8').strip()
            if not raw_common:
                return repo_root
            common = Path(raw_common)
            if not common.is_absolute():
                common = gitdir / common
            common = common.resolve(strict=True)
        elif gitdir.parent.name == 'worktrees':
            common = gitdir.parent.parent.resolve(strict=True)
        else:
            return repo_root
        if common.name == '.git' and common.is_dir():
            candidate = common.parent
            if (candidate / ffmpeg_rel).is_dir() or (candidate / 'work/tools').is_dir():
                return candidate
    except (OSError, ValueError):
        return repo_root
    return repo_root


def admit_build_root(root: Path):
    root.mkdir(parents=True, exist_ok=True, mode=0o700)
    info = root.lstat()
    if root.resolve(strict=True) != root or not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid():
        raise ValueError('Native build root is not canonical and owned')


def tree_inputs(root: Path) -> list[dict]:
    if root.resolve(strict=True) != root or root.is_symlink() or not root.is_dir():
        raise ValueError('Native SDK source root differs')
    paths = []
    for file in root.rglob('*'):
        if file.is_symlink():
            raise ValueError('Linked native SDK source')
        if file.is_dir():
            continue
        paths.append(file)
        if len(paths) > 20000:
            raise ValueError('Native SDK source inventory exceeds its bound')
    result = [identity(file) for file in sorted(paths)]
    if not result or sum(int(item['stamp'][3]) for item in result) > MAX_INPUT_BYTES:
        raise ValueError('Native SDK source extent differs')
    return result


def compiler_inputs(compiler: list[str], environment: dict, extra=()) -> list[dict]:
    files = {Path(shutil.which(compiler[0], path=environment['PATH'])).resolve(strict=True)}
    for name in ('cc1', 'collect2', 'as', 'ld', 'ar', 'ranlib'):
        value = subprocess.check_output([*compiler, '-print-prog-name=' + name],
                                        text=True, timeout=10, env=environment).strip()
        files.add(Path(value if '/' in value else shutil.which(value, path=environment['PATH'])).resolve(strict=True))
    for name in extra:
        executable = shutil.which(name, path=environment['PATH'])
        if executable is None:
            raise ValueError(f'Required native build tool is missing: {name}')
        files.add(Path(executable).resolve(strict=True))
    return [identity(file) for file in sorted(files)]


def read_record(file: Path):
    return json.loads(_read(file, MAX_RECORD_BYTES, private=True)[0])


def write_record(file: Path, value):
    data = json.dumps(value, sort_keys=True).encode()
    if len(data) > MAX_RECORD_BYTES:
        raise ValueError('Native build record exceeds its bound')
    descriptor = os.open(file, os.O_WRONLY | os.O_CREAT | os.O_EXCL | os.O_NOFOLLOW, 0o600)
    with os.fdopen(descriptor, 'wb') as stream:
        stream.write(data)
        stream.flush()
        os.fsync(stream.fileno())
    descriptor = os.open(file.parent, os.O_RDONLY | os.O_DIRECTORY | os.O_NOFOLLOW)
    try:
        os.fsync(descriptor)
    finally:
        os.close(descriptor)
