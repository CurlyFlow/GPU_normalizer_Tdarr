"""Bounded Arr-verified fake-download staging folder guard (under .cleanup-sweep.lock)."""
from __future__ import annotations

import os
from pathlib import Path, PurePosixPath
import stat
import time

from arr_import_recovery import arr_get_all_pages
from media_flow_authority import MEDIA_SUFFIXES
from media_package_transaction import identity, package_namespace, sync_directory
from media_private_state import private_json, replace_private

VIDEO_EXTENSIONS = MEDIA_SUFFIXES | {'.iso', '.mpg', '.mpeg', '.vob', '.wmv', '.flv', '.evo'}
DEFAULT_MIN_AGE_SECONDS, DEFAULT_SWEEP_COOLDOWN_SECONDS = 600, 900
DEFAULT_FOLDER_COOLDOWN_SECONDS, DEFAULT_MAX_FOLDERS_PER_SWEEP = 3600, 5
MAX_FOLDER_ENTRIES, MAX_STATE_ENTRIES, MAX_STAGED_ENTRIES = 128, 256, 128
FAKE_STATE_NAME = '.fake-guard-state'
_BLOCKLISTABLE_STATES = frozenset({'importPending', 'importBlocked'})
_HEADER_READ_BYTES, _ISO_PVD_OFFSET = 4096, 32768
_ZERO = {'scanned': 0, 'blocklisted': 0, 'removed': 0, 'skipped': 0}


def _is_canonical_dir(path: Path) -> bool:
    try:
        return path.resolve(strict=True) == path and path.is_dir()
    except OSError:
        return False


def _is_num(value: object) -> bool:
    return isinstance(value, (int, float)) and not isinstance(value, bool)


def _is_valid_video_file(path: Path) -> bool:
    try:
        info = path.lstat()
    except OSError:
        return True
    if not stat.S_ISREG(info.st_mode) or info.st_size <= 0 or getattr(info, 'st_blocks', 1) <= 0:
        return False
    try:
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
    except OSError:
        return True
    try:
        if any(os.read(fd, _HEADER_READ_BYTES)):
            return True
        if path.suffix.lower() == '.iso' and info.st_size > _ISO_PVD_OFFSET:
            os.lseek(fd, _ISO_PVD_OFFSET, os.SEEK_SET)
            block = os.read(fd, _HEADER_READ_BYTES)
            return block[1:6] == b'CD001' or any(block)
    except OSError:
        return True
    finally:
        os.close(fd)
    return False


def _walk_folder_bounded(folder: Path):
    """Return (files, dirs, has_valid_video, newest_mtime) or None if unsafe/over-bound."""
    try:
        root_stat = folder.lstat()
    except OSError:
        return None
    if not stat.S_ISDIR(root_stat.st_mode):
        return None
    files: list[tuple[Path, list[int]]] = []
    dirs: list[Path] = []
    has_valid_video, newest_mtime, total, stack = False, root_stat.st_mtime, 0, [folder]
    while stack:
        try:
            with os.scandir(stack.pop()) as it:
                for entry in it:
                    total += 1
                    info = entry.stat(follow_symlinks=False)
                    if total > MAX_FOLDER_ENTRIES or stat.S_ISLNK(info.st_mode):
                        return None
                    newest_mtime = max(newest_mtime, info.st_mtime)
                    child = Path(entry.path)
                    if stat.S_ISDIR(info.st_mode):
                        dirs.append(child)
                        stack.append(child)
                    elif stat.S_ISREG(info.st_mode):
                        has_valid_video |= child.suffix.lower() in VIDEO_EXTENSIONS and _is_valid_video_file(child)
                        files.append((child, identity(child)))
                    else:
                        return None
        except OSError:
            return None
    return files, dirs, has_valid_video, newest_mtime


def _matching_queue_download_id(folder_name: str, queue_rows: list[dict]) -> str | None:
    ids: set[str] = set()
    for row in queue_rows:
        if (not isinstance(row, dict) or str(row.get('status') or '').lower() != 'completed'
                or row.get('trackedDownloadState') not in _BLOCKLISTABLE_STATES
                or not isinstance(row.get('outputPath'), str)
                or PurePosixPath(row['outputPath']).name != folder_name):
            continue
        download_id = row.get('downloadId')
        if not isinstance(download_id, str) or not download_id.strip():
            return None
        ids.add(download_id)
    return next(iter(ids)) if len(ids) == 1 else None


def _is_within(raw_path: object, folder: Path) -> bool:
    if not isinstance(raw_path, str) or not raw_path:
        return False
    try:
        candidate = Path(raw_path)
    except (TypeError, ValueError):
        return False
    return candidate == folder or folder in candidate.parents


def _folder_in_staged(folder: Path, read_staged) -> bool:
    try:
        stages = read_staged()
    except Exception:
        return True
    if not isinstance(stages, list) or len(stages) > MAX_STAGED_ENTRIES:
        return True
    return any(
        not isinstance(item, dict)
        or any(isinstance(item.get(k), dict) and _is_within(item[k].get('_id'), folder)
               for k in ('originalLibraryFile', 'inputFileObj'))
        for item in stages
    )


def _default_blocklist(inputs, package_name, *, read=None, delete=None):
    try:
        from arr_import_recovery import blocklist_rejected_queue_item
    except ImportError:
        return {'status': 'unavailable', 'matchedIds': []}
    return blocklist_rejected_queue_item(inputs, package_name, read=read, delete=delete)


def _unlink_inventoried_folder(folder: Path, files, dirs, staging_root: Path) -> None:
    if folder.resolve(strict=True) != folder:
        raise ValueError('Staging folder path changed before removal')
    for file_path, expected_id in files:
        try:
            if identity(file_path) != expected_id:
                raise ValueError('Staging file identity changed before unlink')
            file_path.unlink()
        except FileNotFoundError:
            continue
    for target in [*sorted(dirs, key=lambda p: len(p.parts), reverse=True), folder]:
        try:
            target.rmdir()
        except OSError:
            continue
    sync_directory(staging_root)


def _load_state(state_path: Path) -> dict:
    try:
        raw = private_json(state_path, missing_ok=True)
    except (OSError, ValueError, RecursionError):
        raw = None
    if not isinstance(raw, dict):
        return {'lastSweep': 0, 'folders': {}}
    folders = raw.get('folders')
    return {
        'lastSweep': raw['lastSweep'] if _is_num(raw.get('lastSweep')) else 0,
        'folders': {k: v for k, v in folders.items() if isinstance(k, str) and _is_num(v)}
        if isinstance(folders, dict) else {},
    }


def _save_state(state_root: Path, state_path: Path, state: dict, present: set[str], now_ts: float) -> None:
    pruned = {k: v for k, v in state['folders'].items() if k in present}
    if len(pruned) > MAX_STATE_ENTRIES:
        pruned = dict(sorted(pruned.items(), key=lambda item: item[1], reverse=True)[:MAX_STATE_ENTRIES])

    def verify_root():
        if not _is_canonical_dir(state_root):
            raise ValueError('State root changed during fake-guard persistence')

    replace_private(state_path, {'lastSweep': now_ts, 'folders': pruned}, before_commit=verify_root)


def _evaluate_and_clean(
    folder: Path, staging: Path, completed: Path, inputs, read_staged, queue_rows: list[dict],
    *, read, delete, blocklist_fn, current_time: float, min_age_seconds: float,
) -> str:
    if (completed / folder.name).exists():
        return 'cooldown'
    if _matching_queue_download_id(folder.name, queue_rows) is None:
        return 'skip'
    with package_namespace(staging, completed):
        if _folder_in_staged(folder, read_staged):
            return 'skip'
        walked = _walk_folder_bounded(folder)
        if walked is None:
            return 'cooldown'
        files, dirs, has_valid_video, newest_mtime = walked
        if newest_mtime > current_time - min_age_seconds:
            return 'skip'
        if has_valid_video:
            return 'cooldown'
    outcome = blocklist_fn(inputs, folder.name, read=read, delete=delete)
    if not isinstance(outcome, dict) or outcome.get('status') != 'blocklisted':
        return 'skip'
    with package_namespace(staging, completed):
        if not _is_canonical_dir(folder) or _folder_in_staged(folder, read_staged):
            return 'blocklisted'
        try:
            _unlink_inventoried_folder(folder, files, dirs, staging)
        except (OSError, ValueError):
            return 'blocklisted'
    return 'removed'


def sweep_staging_fake_folders(
    staging_root, completed_root, state_root, inputs, read_staged,
    *, read, delete=None, queue_rows=None, blocklist_fn=None, now=time.time,
    min_age_seconds=DEFAULT_MIN_AGE_SECONDS, sweep_cooldown_seconds=DEFAULT_SWEEP_COOLDOWN_SECONDS,
    folder_cooldown_seconds=DEFAULT_FOLDER_COOLDOWN_SECONDS, max_folders_per_sweep=DEFAULT_MAX_FOLDERS_PER_SWEEP,
):
    staging, completed, state_dir = Path(staging_root), Path(completed_root), Path(state_root)
    if not (_is_canonical_dir(staging) and _is_canonical_dir(completed) and _is_canonical_dir(state_dir)):
        return {'status': 'invalid-root', **_ZERO}
    current_time, state_path = now(), state_dir / FAKE_STATE_NAME
    state = _load_state(state_path)
    if state['lastSweep'] > 0 and current_time - state['lastSweep'] < sweep_cooldown_seconds:
        return {'status': 'cooldown', **_ZERO}
    if queue_rows is None:
        try:
            queue_rows = arr_get_all_pages(read, 'queue', max_pages=5)
        except Exception:
            return {'status': 'arr-unavailable', **_ZERO}
    candidates = [e for e in sorted(staging.iterdir(), key=lambda p: p.name)
                  if not e.name.startswith('.') and e.parent == staging and _is_canonical_dir(e)]
    do_blocklist = blocklist_fn or _default_blocklist
    scanned = blocklisted = removed = skipped = 0
    for folder in candidates:
        if scanned >= max_folders_per_sweep:
            break
        last_seen = state['folders'].get(folder.name, 0)
        if last_seen > 0 and current_time - last_seen < folder_cooldown_seconds:
            continue
        scanned += 1
        result = _evaluate_and_clean(
            folder, staging, completed, inputs, read_staged, queue_rows,
            read=read, delete=delete, blocklist_fn=do_blocklist,
            current_time=current_time, min_age_seconds=min_age_seconds,
        )
        if result == 'removed':
            blocklisted += 1
            removed += 1
            state['folders'].pop(folder.name, None)
        else:
            blocklisted += int(result == 'blocklisted')
            skipped += 1
            if result == 'cooldown':
                state['folders'][folder.name] = current_time
    _save_state(state_dir, state_path, state, {e.name for e in candidates}, current_time)
    return {'status': 'ok', 'scanned': scanned, 'blocklisted': blocklisted, 'removed': removed, 'skipped': skipped}
