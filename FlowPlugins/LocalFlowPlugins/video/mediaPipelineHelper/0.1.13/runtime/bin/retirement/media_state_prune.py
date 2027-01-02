"""Full sidecar, orphan retired-set, decision audit, and import-receipt pruning."""
from __future__ import annotations

import json
import math
import os
from pathlib import Path
import re
import shutil
import stat

from media_package_transaction import package_namespace, sync_directory
from media_private_state import private_json, state_records

DEFAULT_RETIRED_TTL_SECONDS = 7 * 86400
MAX_STAGED_ENTRIES = 128
_MIN_DECISION_GRACE_SECONDS, _MIN_IMPORT_TTL_SECONDS = 3600, 86400
_HEX64, _HEX64_ANY = re.compile(r'^[a-f0-9]{64}$'), re.compile(r'[a-f0-9]{64}')
_PRUNE_ERRORS = (ValueError, KeyError, TypeError, OSError, RecursionError)
_OWNED_SIDECAR_SUFFIXES = (
    '.plan', '.result', '.journal', '.lock', '.history-verified', '.history-registration',
    '.arr-binding', '.arr-binding.lock', '.cleanup', '.cleanup-state',
    '.quality-rejection-plan', '.quality-rejection-complete', '.rejection-plan',
    '.publication-correction', '.siblings-ready', '.siblings-rejected',
)
_IMPORT_SUFFIXES = ('.import-receipt', '.import-journal', '.package.jsonl', '.jsonl')


def _is_valid_num(value: object, *, allow_zero: bool = False) -> bool:
    if isinstance(value, bool) or not isinstance(value, (int, float)) or not math.isfinite(value):
        return False
    return value >= 0 if allow_zero else value > 0


def _is_private_dir(path: Path) -> bool:
    try:
        info = path.lstat()
        return (stat.S_ISDIR(info.st_mode) and path.resolve(strict=True) == path
                and info.st_uid == os.geteuid() and not (info.st_mode & 0o077))
    except OSError:
        return False


def _absent(path: Path) -> bool:
    try:
        path.lstat()
        return False
    except FileNotFoundError:
        return True


def _dir_absent_or_empty(path: Path) -> bool:
    try:
        info = path.lstat()
    except FileNotFoundError:
        return True
    if not stat.S_ISDIR(info.st_mode):
        return False
    with os.scandir(path) as entries:
        return next(entries, None) is None


def _has_retain_pin(root: Path) -> bool:
    return any('.retain' in dns or '.retain' in fns for _, dns, fns in os.walk(root, followlinks=False))


def _retired_timestamp(retired: dict):
    schema = retired.get('schema')
    if schema == 'media-original-retirement.v3':
        ts = retired.get('observedAt')
    elif schema in ('media-original-retirement.v1', 'media-original-retirement.v2'):
        second = retired.get('second')
        ts = second.get('at') if isinstance(second, dict) else None
    else:
        return None
    return ts if _is_valid_num(ts) else None


def _active_staged_refs(read_staged) -> tuple[bool, set[str], set[Path]]:
    if read_staged is None:
        return True, set(), set()
    try:
        stages = read_staged()
    except Exception:
        return False, set(), set()
    if not isinstance(stages, list) or len(stages) > MAX_STAGED_ENTRIES:
        return False, set(), set()
    active_files: set[str] = set()
    active_dirs: set[Path] = set()
    for item in stages:
        if not isinstance(item, dict):
            return False, set(), set()
        for key in ('originalLibraryFile', 'inputFileObj'):
            ref = item.get(key)
            raw = ref.get('_id') if isinstance(ref, dict) else None
            if isinstance(raw, str) and raw:
                active_files.add(raw)
                try:
                    active_dirs.add(Path(raw).parent)
                except (TypeError, ValueError):
                    return False, set(), set()
    return True, active_files, active_dirs


def _path_matches_active(raw_path: object, active_files: set[str], active_dirs: set[Path]) -> bool:
    if not isinstance(raw_path, str) or not raw_path:
        return False
    if raw_path in active_files:
        return True
    try:
        candidate = Path(raw_path)
    except (TypeError, ValueError):
        return True
    return candidate in active_dirs or any(d in candidate.parents for d in active_dirs)


def _plan_is_active(plan_data: object, active_files: set[str], active_dirs: set[Path]) -> bool:
    return isinstance(plan_data, dict) and (
        _path_matches_active(plan_data.get('source'), active_files, active_dirs)
        or _path_matches_active(plan_data.get('target'), active_files, active_dirs)
    )


def _unlink_regular_in_root(path: Path, root: Path) -> bool:
    try:
        if path.parent != root:
            return False
        info = path.lstat()
        if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode):
            return False
        path.unlink()
        return True
    except FileNotFoundError:
        return False


def _unlink_plan_sidecars(root: Path, stem: str) -> int:
    if not _HEX64.fullmatch(stem):
        return 0
    targets = [*(root / f'{stem}{s}' for s in _OWNED_SIDECAR_SUFFIXES),
               *state_records(root, f'{stem}.*.rejection-plan'),
               *state_records(root, f'.{stem}.rejection-plan')]
    return sum(_unlink_regular_in_root(t, root) for t in targets)


def _eligible_retention(entry: Path, state_root: Path, cutoff: float, validate_fn,
                        active_files: set[str], active_dirs: set[Path]):
    if (entry.parent != state_root or entry.is_symlink() or not _is_private_dir(entry)
            or not _absent(state_root / '.retain') or not _absent(entry / 'retired.json.pending')
            or _has_retain_pin(entry) or not _dir_absent_or_empty(entry / 'original')
            or not _dir_absent_or_empty(entry / 'incoming')):
        return None
    retired = private_json(entry / 'retired.json')
    if not isinstance(retired, dict):
        return None
    validate_fn(entry, private_json(entry / 'acceptance.json'), retired)
    retired_at, stem = _retired_timestamp(retired), retired.get('plan')
    if retired_at is None or retired_at > cutoff or not isinstance(stem, str) or not _HEX64.fullmatch(stem):
        return None
    plan_data = private_json(state_root / f'{stem}.plan', missing_ok=True)
    return None if (active_files and _plan_is_active(plan_data, active_files, active_dirs)) else stem


def _path_exists_safe(raw_path: object) -> bool:
    if not isinstance(raw_path, str) or not raw_path:
        return False
    try:
        candidate = Path(raw_path)
        return candidate.exists() or candidate.is_symlink()
    except OSError:
        return True  # Fail closed if stat fails (e.g. unmounted/transient error).


def _finished_is_resumable(data: object, active_files: set[str], active_dirs: set[Path]) -> bool:
    if not isinstance(data, dict):
        return True
    audit = data.get('processingAudit')
    for container in (data, audit if isinstance(audit, dict) else {}):
        for key in ('source', 'target', 'output'):
            val = container.get(key)
            if _path_exists_safe(val) or _path_matches_active(val, active_files, active_dirs):
                return True
    return False


def _finished_before_refs(data: object) -> set[str]:
    if not isinstance(data, dict):
        return set()
    audit = data.get('processingAudit')
    raw_audit = audit.get('beforeEvidence', '') if isinstance(audit, dict) else ''
    return set(_HEX64_ANY.findall(json.dumps([data.get('beforeEvidence', ''), raw_audit])))


def _collect_referenced_stems(root: Path) -> set[str]:
    refs: set[str] = set()
    for pattern in ('*.plan', '*.cleanup', '*.rejection-plan', '*.decision-after', '*.finished'):
        for path in state_records(root, pattern):
            try:
                if path.is_symlink() or not path.is_file():
                    continue
                if path.suffix in ('.decision-after', '.finished'):
                    refs.update(_finished_before_refs(private_json(path)))
                else:
                    refs.update(_HEX64_ANY.findall(path.read_text(encoding='utf-8', errors='ignore')))
                    refs.add(path.name.split('.', 1)[0])
            except _PRUNE_ERRORS:
                continue
    for retention in state_records(root, '*.retention'):
        stem = retention.name.removesuffix('.retention')
        if _HEX64.fullmatch(stem):
            refs.add(stem)
        for name in ('retired.json', 'acceptance.json'):
            try:
                data = private_json(retention / name, missing_ok=True)
                if data is not None:
                    refs.update(_HEX64_ANY.findall(json.dumps(data)))
            except _PRUNE_ERRORS:
                continue
    return refs


def _prune_retention_pass(root: Path, cutoff: float, validate_fn, active_files, active_dirs) -> tuple[int, int]:
    retention_pruned = sidecars_pruned = 0
    for entry in state_records(root, '*.retention'):
        try:
            if _eligible_retention(entry, root, cutoff, validate_fn, active_files, active_dirs) is None:
                continue
            with package_namespace(root, root):
                verified = _eligible_retention(entry, root, cutoff, validate_fn, active_files, active_dirs)
                if verified is None:
                    continue
                shutil.rmtree(entry)
                retention_pruned += 1
                sidecars_pruned += _unlink_plan_sidecars(root, verified)
                sync_directory(root)
        except _PRUNE_ERRORS:
            continue
    return retention_pruned, sidecars_pruned


def _prune_orphan_retired_pass(root: Path, cutoff: float, active_files, active_dirs) -> tuple[int, int]:
    orphan_sets = sidecars_pruned = 0
    for state_file in state_records(root, '*.cleanup-state'):
        stem = state_file.name.removesuffix('.cleanup-state')
        if not _HEX64.fullmatch(stem) or not _absent(root / f'{stem}.retention'):
            continue
        try:
            head = private_json(state_file, missing_ok=True)
            if (not isinstance(head, dict) or head.get('state') != 'retired'
                    or not _is_valid_num(head.get('at')) or head['at'] > cutoff):
                continue
            if active_files and _plan_is_active(private_json(root / f'{stem}.plan', missing_ok=True), active_files, active_dirs):
                continue
            with package_namespace(root, root):
                if not _absent(root / f'{stem}.retention'):
                    continue
                count = _unlink_plan_sidecars(root, stem)
                if count > 0:
                    orphan_sets += 1
                    sidecars_pruned += count
                    sync_directory(root)
        except _PRUNE_ERRORS:
            continue
    return orphan_sets, sidecars_pruned


def _prune_decisions_pass(root: Path, now: float, ttl_seconds: float, has_staged_proof: bool,
                          active_files: set[str], active_dirs: set[Path]) -> int:
    grace_cutoff = now - (0 if ttl_seconds == 0 and has_staged_proof else max(ttl_seconds, _MIN_DECISION_GRACE_SECONDS))
    pruned = 0
    # Prune orphaned .finished checkpoints first; keep resumable ones and protect their decision-before refs.
    with package_namespace(root, root):
        for path in state_records(root, '*.finished'):
            try:
                info = path.lstat()
                if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode) or info.st_mtime > grace_cutoff:
                    continue
                if _finished_is_resumable(private_json(path), active_files, active_dirs):
                    continue
                pruned += int(_unlink_regular_in_root(path, root))
            except _PRUNE_ERRORS:
                continue
        refs = _collect_referenced_stems(root)
        for suffix in ('.decision-before', '.decision-after'):
            for path in state_records(root, f'*{suffix}'):
                try:
                    info = path.lstat()
                    if stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode) or info.st_mtime > grace_cutoff:
                        continue
                    if path.name.split('.', 1)[0] in refs or path.name in refs:
                        continue
                    if has_staged_proof and active_files:
                        raw = path.read_text(encoding='utf-8', errors='ignore')
                        if any(item in raw for item in active_files) or any(str(d) in raw for d in active_dirs):
                            continue
                    pruned += int(_unlink_regular_in_root(path, root))
                except _PRUNE_ERRORS:
                    continue
        if pruned:
            sync_directory(root)
    return pruned


def _receipt_matches_active(path: Path, active_files: set[str], active_dirs: set[Path]) -> bool:
    if not active_files:
        return False
    try:
        intent = json.loads(path.read_text(encoding='utf-8').splitlines()[0])
        return isinstance(intent, dict) and _path_matches_active(intent.get('file'), active_files, active_dirs)
    except (IndexError, ValueError, OSError):
        return True


def _prune_imports_pass(imports_path: Path, cutoff: float, active_files: set[str], active_dirs: set[Path]) -> int:
    if not _is_private_dir(imports_path) or not _absent(imports_path / '.retain'):
        return 0
    pruned = 0
    for entry in state_records(imports_path, '*'):
        if not any(entry.name.endswith(s) for s in _IMPORT_SUFFIXES):
            continue
        try:
            info = entry.lstat()
            if (stat.S_ISLNK(info.st_mode) or not stat.S_ISREG(info.st_mode) or info.st_mtime > cutoff
                    or _receipt_matches_active(entry, active_files, active_dirs)):
                continue
            pruned += int(_unlink_regular_in_root(entry, imports_path))
        except _PRUNE_ERRORS:
            continue
    if pruned:
        sync_directory(imports_path)
    return pruned


def prune_retired_state(
    state_root, now, *, ttl_seconds=DEFAULT_RETIRED_TTL_SECONDS,
    read_staged=None, validate_fn=None, imports_dir=None,
) -> dict:
    """Prune expired retentions, sibling sidecars, orphan retired sets, decisions, and import receipts."""
    counts = {'retentionPruned': 0, 'sidecarsPruned': 0, 'orphanSetsPruned': 0,
              'decisionsPruned': 0, 'importsPruned': 0}
    if not _is_valid_num(now):
        raise ValueError('Invalid current timestamp')
    if not _is_valid_num(ttl_seconds, allow_zero=True):
        raise ValueError('Invalid retired TTL')
    if ttl_seconds == 0 and read_staged is None:
        raise ValueError('Zero TTL requires live read_staged proof')
    root = Path(state_root)
    if not _is_private_dir(root) or not _absent(root / '.retain'):
        return counts
    ok, active_files, active_dirs = _active_staged_refs(read_staged)
    if not ok:
        return {**counts, 'skipped': 'staged-unavailable'}
    if validate_fn is None:
        from media_original_retention import _validate_retirement
        validate_fn = _validate_retirement
    cutoff = now - ttl_seconds
    ret_n, sc1 = _prune_retention_pass(root, cutoff, validate_fn, active_files, active_dirs)
    orph_n, sc2 = _prune_orphan_retired_pass(root, cutoff, active_files, active_dirs)
    dec_n = _prune_decisions_pass(root, now, ttl_seconds, read_staged is not None, active_files, active_dirs)
    imp_path = Path(imports_dir) if imports_dir is not None else (root / 'imports')
    imp_cutoff = now - (0 if ttl_seconds == 0 else max(ttl_seconds, _MIN_IMPORT_TTL_SECONDS))
    imp_n = _prune_imports_pass(imp_path, imp_cutoff, active_files, active_dirs) if imp_path.exists() else 0
    return {
        'retentionPruned': ret_n, 'sidecarsPruned': sc1 + sc2,
        'orphanSetsPruned': orph_n, 'decisionsPruned': dec_n, 'importsPruned': imp_n,
    }
