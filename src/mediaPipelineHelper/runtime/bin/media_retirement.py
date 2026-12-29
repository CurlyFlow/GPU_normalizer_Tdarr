"""Job-driven retirement of a prior independently verified original.

Default whenever Media finish has an Arr connection: an original is kept until
its ordinary import (or verified Arr upgrade/season pack) passes once past settle
grace. `.retain` pins a library or one original.
"""
from contextlib import ExitStack, contextmanager
from contextvars import ContextVar
import fcntl
import http.client
import math
import os
from pathlib import Path
import re
import shutil
import stat
import time
from types import SimpleNamespace

import helper_runtime_domains  # noqa: F401
from arr_import_recovery import arr_get, PolicyError
from media_decision_audit import read_decision
from media_file_observation import is_full_sample, path_metadata, regular_file_descriptor, same_file_metadata
from media_flow_authority import FlowAuthority, FlowOwnershipError
from media_history_store import publication_record_digest, verify_committed
from media_package_transaction import package_namespace, sync_directory
from media_private_state import private_json, replace_private, retain_private, state_records
from staging_fake_guard import sweep_staging_fake_folders
from media_retirement_policy import (
    HoldReason,
    SETTLE_GRACE_SECONDS,
    STAGED_LIMIT as _STAGED_LIMIT,
    SweepCache as _SweepCache,
    absent as _absent,
    build_v3_record,
    connection_valid as _connection_valid,
    download_registration,
    hold_cooldown as _hold_cooldown,
    hold_count as _hold_count,
    hold_reason_code as _hold_reason_code,
    is_arr_transport_error as _is_arr_transport_error,
    is_retirable_plan as _retirable,
    next_hold_count as _next_hold_count,
    package_entries,
    parse_iso_timestamp,
    private_directory as _private_directory,
    require_retention_clear as _require_retention_clear,
    resolve_archive_view as archive_view,
    resolve_package_targets as _resolve_package_targets,
    sanitize_hold_detail,
    staged_job_path as _staged_job_path,
    terminal_digest as _terminal,
    unique_publication as _unique_publication,
    verify_entry_file,
)
from media_verified_replacement import replacement_paths
from tdarr_media_names import probe_naming_facts


_HOLD_ERRORS = (ValueError, KeyError, TypeError, OSError, AttributeError,
                IndexError, OverflowError, PolicyError, http.client.HTTPException)
_PRUNE_ERRORS = (ValueError, KeyError, TypeError, OSError, RecursionError)
_CLI_STDIN_LIMIT = 4 * 1024 * 1024
SWEEP_LOCK_NAME = '.cleanup-sweep.lock'
DEFAULT_RETIRED_TTL_SECONDS = 30 * 86400
MAX_FINISH_SWEEP_TICKETS = 5
FINISH_SWEEP_SECONDS = 60
SWEEP_SECONDS = 900
_SWEEP_CACHE = ContextVar('media_retirement_sweep_cache', default=None)


@contextmanager
def _sweep_lock(state_root):
    lock_path = Path(state_root) / SWEEP_LOCK_NAME
    fd = os.open(lock_path, os.O_RDWR | os.O_CREAT | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
    try:
        info = os.fstat(fd)
        if (not stat.S_ISREG(info.st_mode) or info.st_nlink != 1
                or info.st_uid != os.geteuid() or info.st_mode & 0o077):
            raise ValueError('Unsafe cleanup sweep lock')
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


class _IdleRetirementAuthority:
    """Job-less exclusive namespace authority for idle verified-import retirement."""

    def __init__(self, library_id, state_root, read_staged):
        if not isinstance(library_id, str) or not library_id:
            raise ValueError('Exact Tdarr library identity is required')
        self.library_id = library_id
        self.state_root = Path(state_root)
        self.read_staged = read_staged
        self.job_file = None
        self.active = False

    @contextmanager
    def acquire(self, package, staging_root, completed_root):
        if self.active or package is not None:
            raise ValueError('Idle retirement authority requires no active package')
        roots = sorted({Path(staging_root), Path(completed_root)})
        root = self.state_root
        if (any(not path.is_absolute() for path in roots)
                or not root.is_absolute() or root.resolve(strict=True) != root
                or any(root == path or path in root.parents for path in roots)):
            raise ValueError('Private state must be outside all operation roots')
        info = root.lstat()
        if not stat.S_ISDIR(info.st_mode) or info.st_uid != os.geteuid() or info.st_mode & 0o077:
            raise ValueError('Private state directory ownership is unsafe')
        with package_namespace(staging_root, completed_root):
            self.active = True
            try:
                self.assert_owner()
                yield self
            finally:
                self.active = False

    def assert_owner(self):
        if not self.active:
            raise PermissionError('Terminal rename lease is not held')
        rows = self.read_staged()
        if not isinstance(rows, list) or len(rows) > _STAGED_LIMIT:
            raise ValueError('Complete staged-job evidence is required')
        for row in rows:
            _staged_job_path(row)
        return True


def _call_with_hold_reason(code, func, *args, **kwargs):
    try:
        return func(*args, **kwargs)
    except HoldReason:
        raise
    except (ValueError, FileNotFoundError) as error:
        raise HoldReason(code, str(error)) from error


def _write_hold(head, at, reason, authority, *, hold_count=1, detail=None, sub_reason=None):
    payload = {'state': 'hold', 'at': at, 'reason': reason, 'holdCount': hold_count}
    if isinstance(detail, str) and detail:
        payload['detail'] = detail
    if isinstance(sub_reason, str) and re.fullmatch(r'[a-z0-9-]{1,48}', sub_reason):
        payload['subReason'] = sub_reason
    replace_private(head, payload, before_commit=authority.assert_owner)


def _retention_base(plan_path, plan):
    result = private_json(plan_path.with_suffix('.result'))
    owner = plan['publicationOwner']
    source = Path(result['originalSource'])
    observed = SimpleNamespace(job_file=source, library_id=owner['library'],
                               state_root=plan_path.parent, publication_owner=owner)
    return replacement_paths(observed, create=False)['original'].parent.parent


def _has_retention_dir(plan_path, plan):
    try:
        base = _retention_base(plan_path, plan)
        orig_dir = base / 'original'
        return (base.exists() or base.is_symlink()) and (orig_dir.exists() or orig_dir.is_symlink())
    except (ValueError, KeyError, TypeError, OSError):
        return False


def _can_close_absent_retention(plan_path, plan):
    try:
        if not verify_committed(plan_path, plan) or not _absent(plan_path.parent / '.retain'):
            return False
        base = _retention_base(plan_path, plan)
        if base.is_symlink() or (base / 'original').is_symlink():
            return False
        if base.exists() and not _absent(base / '.retain'):
            return False
        return not _has_retention_dir(plan_path, plan)
    except (ValueError, KeyError, TypeError, OSError):
        return False


def _verify_decision_pair(path, decisions, report, owner, source, output, admission, finished,
                          archive_identity_mode, allow_upgraded):
    from media_original_retention import same_retained_generation
    matches = []
    for decision in decisions:
        record = read_decision(path.parent, decision, '.decision-after')
        if record['mediaAfterActual'].get('publicationReceipt') == report['receipt']:
            matches.append((decision, record))
    if len(matches) != 1:
        raise HoldReason('terminal-mismatch', 'Expected exactly one terminal processing decision')
    decision, after = matches[0]
    before = read_decision(path.parent, after['beforeEvidence'], '.decision-before')
    actual, archive = after['mediaAfterActual'], report['files'][0]
    archived = archive['actualMedia']['identity']
    digest_ok = isinstance(archived[7], str) and bool(re.fullmatch('[a-f0-9]{64}', archived[7]))
    if not allow_upgraded and archive_identity_mode != 'sampled-3mib':
        digest_ok = digest_ok and archived[7] == finished[7]
    size_ok = (archived[4] > 0) if allow_upgraded else (archived[4] == finished[4])
    if (before.get('reason') != 'processing' or before['source'] != str(source)
            or before['details'] != {'originalId': str(source), 'libraryId': owner['library']}
            or before['fileIdentity'] != admission['expected']['original']
            or after != {**before, 'beforeEvidence': after['beforeEvidence'], 'completedAt': after['completedAt'],
                         'mediaAfterActual': actual}
            or actual['status'] != 'published-and-byte-verified' or actual['output'] != str(output)
            or not same_retained_generation(actual['fileIdentity'], finished, True)
            or not size_ok or not digest_ok):
        raise HoldReason('terminal-mismatch', 'Terminal decision differs from the original or imported generation')
    return decision, after, archive, archived


def retained_terminal_proof(path, plan, report, decisions, registration, *,
                            archive_identity_mode='full', allow_upgraded=False):
    """Reconstruct one completed storage transaction after import, without acquiring a job."""
    from media_integrity_admission import require_retirable_admission
    from media_retention_publication import verify_retention_history
    if archive_identity_mode not in ('full', 'sampled-3mib'):
        raise HoldReason('terminal-mismatch', 'Unsupported archive identity mode')
    result = private_json(path.with_suffix('.result'))
    source, output, owner = Path(result['originalSource']), Path(result['notifyPath']), plan['publicationOwner']
    reg_id = registration['nzo_id'] if registration is not None else None
    if (owner['schema'] != 'media-publication-generation.v1' or owner['package'] != str(source.parent)
            or report['originalSource'] != str(source) or report['publishedPath'] != str(output)
            or report['receipt'] != str(path.with_suffix('.result'))
            or report['publishedName'] != result['publishedName'] or reg_id != report['downloadId']
            or source.parent.exists() or source.parent.is_symlink() or output.exists() or output.is_symlink()
            or not verify_committed(path, plan)):
        raise HoldReason('terminal-mismatch', 'Publication scope or terminal ownership differs')
    observed = SimpleNamespace(job_file=source, library_id=owner['library'], state_root=path.parent, publication_owner=owner)
    paths = replacement_paths(observed, create=False)
    _require_retention_clear(paths['original'])
    admission = _call_with_hold_reason('admission-invalid', private_json, paths['acceptance'])
    installed = _call_with_hold_reason('admission-invalid', private_json, paths['journal'].with_suffix('.json.installed'))
    scope, finished = admission['scope'], installed['destinationIdentity']
    if (admission['schema'] != 'media-admitted-finish.v1' or scope['original'] != str(source)
            or scope['library'] != owner['library'] or scope['stateRoot'] != str(path.parent)
            or scope['completedRoot'] != str(output.parent.parent) or scope['stagingRoot'] != str(source.parent.parent)
            or plan['source'] != str(paths['destination']) or plan['evidence']['finishedIdentity'] != finished
            or admission['expected']['candidate'][7] != finished[7]):
        raise HoldReason('admission-invalid', 'Publication differs from retained admission')
    if not allow_upgraded and archive_identity_mode == 'sampled-3mib' and is_full_sample(finished[4]):
        raise HoldReason('terminal-mismatch', 'Small archive requires full SHA-256 verification')
    _call_with_hold_reason('admission-invalid', require_retirable_admission, admission)
    decision, after, archive, archived = _verify_decision_pair(
        path, decisions, report, owner, source, output, admission, finished, archive_identity_mode, allow_upgraded,
    )
    _call_with_hold_reason('terminal-mismatch', verify_retention_history,
                           observed, paths, admission, installed, verify_original_hash=False)
    _require_retention_clear(paths['original'])
    if (list(path_metadata(Path(archive['path']))) != list(archived[:7])
            or not same_file_metadata(list(path_metadata(paths['original'])), installed['retainedIdentity'][:7])):
        raise HoldReason('terminal-mismatch', 'Archive or retained generation changed')
    return {'terminal': decision.stem, 'retainedIdentity': list(map(str, installed['retainedIdentity'])),
            'transaction': publication_record_digest([admission, installed, plan, result, registration]),
            'archiveIdentity': list(map(str, archived)),
            'publishedAt': parse_iso_timestamp(after.get('completedAt'))}


def _policy(root, application):
    try:
        if application in ('radarr', 'sonarr') and _private_directory(root):
            return 'verified-import'
    except (OSError, RuntimeError):
        pass
    return None


def enroll(plan, after, application):
    policy = _policy(after.parent, application)
    if not policy:
        return
    if (application not in ('radarr', 'sonarr') or plan.parent != after.parent
            or not re.fullmatch(r'[a-f0-9]{64}\.plan', plan.name) or after.suffix != '.decision-after'):
        raise ValueError('Invalid retirement enrollment')
    publication = private_json(plan)
    terminal = read_decision(plan.parent, after, '.decision-after')
    actual = terminal['mediaAfterActual']
    if (terminal['reason'] != 'processing' or actual['status'] != 'published-and-byte-verified'
            or actual['publicationReceipt'] != str(plan.with_suffix('.result'))
            or actual['output'] != publication['target'] or not verify_committed(plan, publication)):
        raise ValueError('Unconfirmed publication enrollment')
    retain_private(plan.with_suffix('.cleanup'), {'application': application, 'decision': str(after),
                   'policy': policy, 'plan': publication_record_digest(publication)})


def _published_at(plan_path, ticket):
    try:
        after = read_decision(plan_path.parent, ticket['decision'], '.decision-after')
    except (ValueError, KeyError, TypeError, OSError, RecursionError) as exc:
        raise HoldReason('terminal-mismatch', 'Terminal decision receipt is missing or unreadable') from exc
    if not isinstance(after, dict):
        raise HoldReason('terminal-mismatch', 'Terminal decision receipt is invalid')
    if 'completedAt' not in after or after['completedAt'] is None:
        try:
            return plan_path.with_suffix('.result').lstat().st_mtime
        except OSError as exc:
            raise HoldReason('terminal-mismatch', 'Publication receipt is missing or unreadable') from exc
    ts = parse_iso_timestamp(after['completedAt'])
    if ts is None:
        raise HoldReason('terminal-mismatch', 'Terminal decision completedAt is invalid')
    return ts


def _observe(request, authority, plan_path, read_file, read, now, *, cache=None):
    obs_read = cache.read if cache is not None else read
    inputs = request['cleanup']
    ticket = private_json(plan_path.with_suffix('.cleanup'))
    plan = private_json(plan_path)
    result = private_json(plan_path.with_suffix('.result'))
    source, output = Path(result['originalSource']), Path(result['notifyPath'])
    entries = package_entries(plan, result)
    owner = plan['publicationOwner']
    if (ticket['application'] != inputs['arr'] or ticket['plan'] != publication_record_digest(plan)
            or not ticket['policy'] or not _policy(authority.state_root, inputs['arr'])
            or owner['library'] != authority.library_id
            or (authority.job_file is not None and source.parent == authority.job_file.parent)
            or source.parent.parent != Path(request['stagingRoot']) or output.parent.parent != Path(request['completedRoot'])
            or (len(entries) > 1 and inputs['arr'] != 'sonarr')):
        raise HoldReason('admission-invalid', 'Publication outside automatic retirement scope')
    observed = SimpleNamespace(job_file=source, library_id=owner['library'], state_root=plan_path.parent, publication_owner=owner)
    paths = replacement_paths(observed, create=False)
    _require_retention_clear(paths['original'])
    if not verify_committed(plan_path, plan):
        raise HoldReason('admission-invalid', 'Pinned or active retention transaction')
    from media_integrity_admission import require_retirable_admission
    admission = _call_with_hold_reason('admission-invalid', private_json, paths['acceptance'])
    _call_with_hold_reason('admission-invalid', require_retirable_admission, admission)
    installed = _call_with_hold_reason('admission-invalid', private_json, paths['journal'].with_suffix('.json.installed'))
    finished = installed['destinationIdentity']
    terminal = _terminal(read_file, output, authority.library_id)
    registration = download_registration(inputs, obs_read, plan_path, result)
    download = registration['nzo_id'] if registration is not None else None
    if cache is not None:
        cache.check_unique(plan_path, source, output, download)
    else:
        _unique_publication(plan_path, source, output, download)
    targets = _resolve_package_targets(inputs, obs_read, entries, download, result, plan_path=plan_path)
    published_at = _published_at(plan_path, ticket)
    libraries = request['libraries']()
    excluded = [request[root] for root in ('stateRoot', 'stagingRoot', 'completedRoot')]
    verified, imported_times = [], []
    for target in targets:
        media_file = target['mediaFile']
        if not target['hasFile'] or not isinstance(media_file, dict):
            raise HoldReason('import-mismatch', 'Arr entity has no valid current file', sub_reason='no-entity-file')
        archive = archive_view(inputs, obs_read, media_file, libraries)
        item_mode, identity, arch_mode, event_ts = verify_entry_file(
            target['entry'], media_file, target['hasFile'], target['eventPair'],
            finished=finished, published_at=published_at, archive=archive,
            excluded_roots=excluded, probe_fn=probe_naming_facts, ffprobe=request['ffprobe'],
        )
        if event_ts is not None:
            imported_times.append(event_ts)
        verified.append({'entityId': target['entityId'], 'archive': archive, 'identity': identity,
                         'itemMode': item_mode, 'archiveMode': arch_mode})
    if now - max(max(imported_times, default=0.0), published_at) < SETTLE_GRACE_SECONDS:
        raise HoldReason('settle-grace', 'Waiting for settle grace')
    primary = verified[0]
    mode = 'pack' if len(verified) > 1 else primary['itemMode']
    archive_mode = 'sampled-3mib' if any(v['archiveMode'] == 'sampled-3mib' for v in verified) else 'full'
    report = {'originalSource': str(source), 'publishedPath': str(output), 'publishedName': result['publishedName'],
              'downloadId': download, 'receipt': str(plan_path.with_suffix('.result')),
              'files': [{'path': str(primary['archive']), 'actualMedia': {'identity': primary['identity']}}]}
    decisions = (cache.decisions_for_receipt(report['receipt']) if cache is not None
                 else state_records(plan_path.parent, '*.decision-after'))
    proof = retained_terminal_proof(plan_path, plan, report, decisions, registration,
                                    archive_identity_mode=primary['archiveMode'],
                                    allow_upgraded=(primary['itemMode'] == 'upgraded'))
    if Path(ticket['decision']) != plan_path.parent / (proof['terminal'] + '.decision-after'):
        raise HoldReason('terminal-mismatch', 'Changed terminal decision')
    ordered = sorted(verified, key=lambda v: v['entityId'])
    return SimpleNamespace(
        paths=paths, entries=entries, result=result, verified=verified,
        archive=primary['archive'], identity=primary['identity'], terminal=terminal,
        source=source, output=output, download=download, proof=proof, enrollment=ticket,
        registration=registration, original_meta=list(path_metadata(paths['original'])),
        mode=mode, entity_ids=[v['entityId'] for v in ordered],
        archives=[list(map(str, v['identity'])) for v in ordered],
        archive_mode=archive_mode, published_at=published_at,
    )


def _sole_owner(authority, require_job, *paths):
    scope = {authority.state_root, *paths}
    rows = authority.read_staged()
    if not isinstance(rows, list) or len(rows) > _STAGED_LIMIT:
        return False
    own = not require_job
    for row in rows:
        try:
            path, original = _staged_job_path(row)
        except ValueError:
            return False
        if require_job and path == authority.job_file and original.get('DB') == authority.library_id:
            own = own or row.get('status') == 'processing'
        elif any(path == root or root in path.parents for root in scope):
            return False
    return own


def _check_one(request, authority, ticket, read_file, read, clock, *, require_job=True, cache=None):
    head = ticket.with_suffix('.cleanup-state')

    def lease():
        return authority.acquire(authority.job_file.parent if require_job else None,
                                 request['stagingRoot'], request['completedRoot'])

    def hold_with_reason(reason, *, detail=None, sub_reason=None):
        _write_hold(head, hold_at, reason, authority, hold_count=_next_hold_count(previous, reason),
                    detail=detail, sub_reason=sub_reason)

    entered_retiring, hold_at, previous = False, None, None
    try:
        with lease():
            previous = private_json(head, missing_ok=True)
            if previous and previous.get('state') not in ('hold', 'observed'):
                return 0
            plan_path = ticket.with_suffix('.plan')
            plan_data = private_json(plan_path)
            if not _has_retention_dir(plan_path, plan_data):
                if _can_close_absent_retention(plan_path, plan_data):
                    replace_private(head, {'state': 'retired', 'reason': 'retention-dir-absent', 'at': clock()},
                                    before_commit=authority.assert_owner)
                    return 1
                hold_at = clock()
                base = _retention_base(plan_path, plan_data)
                if base.exists():
                    hold_with_reason('pinned-or-active', detail='Retention directory pinned or active')
                else:
                    hold_with_reason('no-retention-dir', detail='Retention directory absent')
                return 0
            if previous and clock() - previous['at'] < _hold_cooldown(previous):
                return 0
            started = hold_at = clock()
            _write_hold(head, started, 'in-progress', authority, hold_count=_hold_count(previous) or 1)
            res = private_json(ticket.with_suffix('.result'))
            if not _sole_owner(authority, require_job, Path(res['originalSource']).parent, Path(res['notifyPath']).parent):
                hold_with_reason('not-sole-owner', detail='Another active Tdarr job shares package scope')
                return 0
        checked = _observe(request, authority, plan_path, read_file, read, clock(),
                           cache=cache if cache is not None else _SWEEP_CACHE.get())
        current_at = clock()
        refreshed = _resolve_package_targets(request['cleanup'], read, checked.entries, checked.download,
                                             checked.result, plan_path=plan_path)
        if sorted(t['entityId'] for t in refreshed) != checked.entity_ids or not all(t['hasFile'] for t in refreshed):
            raise HoldReason('import-mismatch', 'Import changed during verification')
        paths, proof = checked.paths, checked.proof
        original, retained = paths['original'], [int(n) for n in proof['retainedIdentity'][:7]]
        ordered = sorted(checked.verified, key=lambda v: v['entityId'])
        record = build_v3_record(
            current_at, checked.mode, checked.entity_ids, checked.archive_mode,
            plan_path.stem, proof['retainedIdentity'], proof['transaction'],
            archive=proof['archiveIdentity'], archives=checked.archives, registration=checked.registration,
            entry_modes=[v['itemMode'] for v in ordered] if checked.mode == 'pack' else None,
        )
        lock = paths['journal'].with_suffix('.json.lock')
        with ExitStack() as stack:
            stack.enter_context(lease())
            stack.enter_context(package_namespace(authority.state_root, authority.state_root))
            descriptor, _ = stack.enter_context(regular_file_descriptor(lock))
            for item in checked.verified:
                stack.enter_context(regular_file_descriptor(item['archive'], item['identity'][:7]))
            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
            _unique_publication(plan_path, checked.source, checked.output, checked.download)
            transaction = [private_json(paths['acceptance']), private_json(paths['journal'].with_suffix('.json.installed')),
                           private_json(plan_path), private_json(plan_path.with_suffix('.result')),
                           private_json(plan_path.with_suffix('.history-registration'), missing_ok=True)
                           or checked.registration]
            scope_paths = (checked.source.parent, checked.output.parent, *(v['archive'] for v in checked.verified))
            if not _sole_owner(authority, require_job, *scope_paths):
                raise HoldReason('not-sole-owner', 'Terminal job ownership changed')
            if not verify_committed(plan_path, transaction[2]):
                raise HoldReason('admission-invalid', 'Terminal job changed')
            if (proof['transaction'] != publication_record_digest(transaction)
                    or _terminal(read_file, checked.output, authority.library_id) != checked.terminal):
                raise HoldReason('terminal-mismatch', 'Terminal job changed')

            def verify_retire_preconditions():
                authority.assert_owner()
                if not _sole_owner(authority, require_job, *scope_paths):
                    raise HoldReason('not-sole-owner', 'Terminal job ownership changed')
                _require_retention_clear(original)
                current_original_meta = list(path_metadata(original))
                if (checked.enrollment != private_json(ticket)
                        or not _policy(authority.state_root, request['cleanup']['arr'])
                        or not _absent(checked.source.parent) or not _absent(checked.output)
                        or any(v['archive'].resolve(strict=True) != v['archive']
                               or list(path_metadata(v['archive'])) != v['identity'][:7]
                               for v in checked.verified)
                        or current_original_meta != checked.original_meta
                        or not same_file_metadata(current_original_meta, retained)):
                    raise ValueError('Retirement authority changed')

            replace_private(head, {'state': 'retiring', **record}, before_commit=verify_retire_preconditions)
            entered_retiring = True
            verify_retire_preconditions()
            original.unlink()
            sync_directory(original.parent)
            retain_private(original.parent.parent / 'retired.json', record)
            replace_private(head, {'state': 'retired', **record}, before_commit=authority.assert_owner)
        return 1
    except FlowOwnershipError:
        raise
    except _HOLD_ERRORS as error:
        if not entered_retiring and hold_at is not None:
            try:
                with lease():
                    current_head = private_json(head, missing_ok=True)
                    if not isinstance(current_head, dict) or current_head.get('state') != 'retiring':
                        cleanup_cfg = request.get('cleanup') if isinstance(request.get('cleanup'), dict) else {}
                        arr_cred = cleanup_cfg.get('arr_api_key')
                        detail = (sanitize_hold_detail(str(error), (arr_cred,) if arr_cred else ())
                                  if isinstance(error, HoldReason) else None)
                        hold_with_reason(_hold_reason_code(error), detail=detail,
                                         sub_reason=getattr(error, 'sub_reason', None))
            except FlowOwnershipError as hold_error:
                if hold_error.code != 'TDARR_OWNER_CONFLICT':
                    raise
        raise


def _due_tickets(root, now):
    due = []
    for ticket in state_records(root, '*.cleanup'):
        if not re.fullmatch(r'[a-f0-9]{64}\.cleanup', ticket.name):
            continue
        try:
            head = private_json(ticket.with_suffix('.cleanup-state'), missing_ok=True)
            plan = private_json(ticket.with_suffix('.plan'))
            if not _retirable(plan):
                continue
        except (ValueError, OSError, RecursionError):
            continue
        if head is None:
            due.append((1, 0, ticket))
        elif (isinstance(head, dict) and head.get('state') in ('hold', 'observed')
              and type(head.get('at')) in (int, float)):
            if (head.get('state') == 'hold' and head.get('reason') == 'no-retention-dir'
                    and _can_close_absent_retention(ticket.with_suffix('.plan'), plan)):
                due.append((0, head['at'], ticket))
            elif 0 < head['at'] <= now - _hold_cooldown(head):
                due.append((0 if head['state'] == 'observed' else 2, head['at'], ticket))
    return [ticket for *_, ticket in sorted(due)]


def _run_fake_guard(request, state_root, read_staged, read, now):
    staging_root = request.get('stagingRoot')
    completed_root = request.get('completedRoot')
    arr_inputs = request.get('cleanup')
    if (not isinstance(staging_root, str) or not isinstance(completed_root, str)
            or not isinstance(arr_inputs, dict) or not _connection_valid(arr_inputs)
            or not Path(staging_root).is_dir() or not Path(completed_root).is_dir()):
        return None
    try:
        return sweep_staging_fake_folders(staging_root, completed_root, state_root, arr_inputs, read_staged,
                                          read=lambda endpoint: read(arr_inputs, endpoint), now=now)
    except Exception:
        return {'status': 'error', 'scanned': 0, 'blocklisted': 0, 'removed': 0, 'skipped': 0}


def sweep(request, read_staged, read_file, *, read=arr_get, now=time.time):
    job = request['fileObjects']['originalLibraryFile']
    authority = FlowAuthority(job['_id'], job['DB'], request['stateRoot'], read_staged)
    if not _connection_valid(request['cleanup']) or not _policy(authority.state_root, request['cleanup']['arr']):
        return None
    if (authority.job_file.parent.parent != Path(request['stagingRoot'])
            or authority.job_file.resolve(strict=True) != authority.job_file or not authority.job_file.is_file()):
        return 0
    try:
        with _sweep_lock(authority.state_root):
            try:
                with authority.acquire(authority.job_file.parent, request['stagingRoot'], request['completedRoot']):
                    due = _due_tickets(authority.state_root, now())
            except FlowOwnershipError as error:
                if error.code == 'TDARR_OWNER_CONFLICT':
                    return 0
                raise
            count, checked, deadline, transport_error = 0, 0, now() + FINISH_SWEEP_SECONDS, False
            token = _SWEEP_CACHE.set(_SweepCache(authority.state_root, read))
            try:
                for ticket in due:
                    if now() >= deadline or checked >= MAX_FINISH_SWEEP_TICKETS:
                        break
                    try:
                        with regular_file_descriptor(ticket) as (descriptor, _):
                            fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                            checked += 1
                            count += _check_one(request, authority, ticket, read_file, read, now)
                    except FlowOwnershipError as error:
                        if error.code == 'TDARR_OWNER_CONFLICT':
                            return count
                        raise
                    except _HOLD_ERRORS as error:
                        if _is_arr_transport_error(error):
                            transport_error = True
                            break
                        continue
            finally:
                _SWEEP_CACHE.reset(token)
            if not transport_error:
                _run_fake_guard(request, authority.state_root, read_staged, read, now)
            return count
    except BlockingIOError:
        return 0


def sweep_idle(request, read_staged, read_file, *, read=arr_get, now=time.time):
    """Retire due verified imports without requiring an active Media finish job."""
    library_id, state_root = request['libraryId'], request['stateRoot']
    staging_root, completed_root, cleanup = request['stagingRoot'], request['completedRoot'], request['cleanup']
    if not isinstance(library_id, str) or not library_id:
        raise ValueError('Exact Tdarr library identity is required')
    budget = request.get('budgetSeconds', SWEEP_SECONDS)
    if isinstance(budget, bool) or not isinstance(budget, (int, float)) or not 0 < budget <= SWEEP_SECONDS:
        raise ValueError('Invalid sweep budget')
    max_tickets = request.get('maxTickets')
    if max_tickets is not None and (isinstance(max_tickets, bool) or not isinstance(max_tickets, int) or max_tickets <= 0):
        raise ValueError('Invalid sweep ticket limit')
    if not _connection_valid(cleanup) or not _policy(Path(state_root), cleanup['arr']):
        return None
    try:
        with _sweep_lock(Path(state_root)):
            authority = _IdleRetirementAuthority(library_id, state_root, read_staged)
            with authority.acquire(None, staging_root, completed_root):
                due = _due_tickets(authority.state_root, now())
            checked = observed = retired = held = skipped = attempted = 0
            transport_error = False
            deadline = now() + budget
            token = _SWEEP_CACHE.set(_SweepCache(authority.state_root, read))
            try:
                for ticket in due:
                    if now() >= deadline or (max_tickets is not None and attempted >= max_tickets):
                        break
                    head = ticket.with_suffix('.cleanup-state')
                    try:
                        with regular_file_descriptor(ticket) as (descriptor, _):
                            try:
                                fcntl.flock(descriptor, fcntl.LOCK_EX | fcntl.LOCK_NB)
                            except BlockingIOError:
                                skipped += 1
                                continue
                            attempted += 1
                            before_head = private_json(head, missing_ok=True)
                            try:
                                delta = _check_one(request, authority, ticket, read_file, read, now, require_job=False)
                            except _HOLD_ERRORS as error:
                                checked += 1
                                held += 1
                                if _is_arr_transport_error(error):
                                    transport_error = True
                                    break
                                continue
                            if delta:
                                checked += 1
                                retired += delta
                                continue
                            after_head = private_json(head, missing_ok=True)
                            if after_head == before_head:
                                skipped += 1
                            elif isinstance(after_head, dict) and after_head.get('state') == 'observed':
                                checked += 1
                                observed += 1
                            else:
                                checked += 1
                                held += 1
                    except BlockingIOError:
                        skipped += 1
                        continue
                    except _HOLD_ERRORS as error:
                        held += 1
                        if _is_arr_transport_error(error):
                            transport_error = True
                            break
                        continue
            finally:
                _SWEEP_CACHE.reset(token)
            pruned = prune_expired_retired(authority.state_root, now())
            summary = {'due': len(due), 'checked': checked, 'observed': observed,
                       'retired': retired, 'held': held, 'skipped': skipped, 'pruned': pruned}
            if not transport_error:
                fake_guard = _run_fake_guard(request, authority.state_root, read_staged, read, now)
                if isinstance(fake_guard, dict) and (fake_guard.get('blocklisted', 0) > 0
                                                     or fake_guard.get('removed', 0) > 0):
                    summary['fakeGuard'] = fake_guard
            return summary
    except BlockingIOError:
        return {'due': 0, 'checked': 0, 'observed': 0, 'retired': 0, 'held': 0, 'skipped': 0, 'pruned': 0}


def _dir_absent_or_empty(path):
    try:
        info = path.lstat()
    except FileNotFoundError:
        return True
    if not stat.S_ISDIR(info.st_mode):
        return False
    with os.scandir(path) as entries:
        return next(entries, None) is None


def _has_retain_pin(root):
    for _dirpath, dirnames, filenames in os.walk(root, followlinks=False):
        if '.retain' in dirnames or '.retain' in filenames:
            return True
    return False


def _retired_timestamp(retired):
    schema = retired.get('schema')
    if schema == 'media-original-retirement.v3':
        ts = retired.get('observedAt')
    elif schema in ('media-original-retirement.v1', 'media-original-retirement.v2'):
        second = retired.get('second')
        ts = second.get('at') if isinstance(second, dict) else None
    else:
        return None
    if isinstance(ts, bool) or not isinstance(ts, (int, float)) or not math.isfinite(ts) or ts <= 0:
        return None
    return ts


def _eligible_expired_retired(root, state_root, cutoff, validate_fn):
    if (root.parent != state_root or root.is_symlink() or not _private_directory(root)
            or not _absent(state_root / '.retain') or not _absent(root / 'retired.json.pending')
            or _has_retain_pin(root)
            or not _dir_absent_or_empty(root / 'original')
            or not _dir_absent_or_empty(root / 'incoming')):
        return False
    retired = private_json(root / 'retired.json')
    if not isinstance(retired, dict):
        return False
    record = private_json(root / 'acceptance.json')
    validate_fn(root, record, retired)
    retired_at = _retired_timestamp(retired)
    return retired_at is not None and retired_at <= cutoff


def prune_expired_retired(state_root, now, *, ttl_seconds=DEFAULT_RETIRED_TTL_SECONDS):
    """Prune empty, pin-free *.retention dirs whose verified retired.json is past TTL."""
    if isinstance(now, bool) or not isinstance(now, (int, float)) or not math.isfinite(now):
        raise ValueError('Invalid current timestamp')
    if isinstance(ttl_seconds, bool) or not isinstance(ttl_seconds, (int, float)) or not math.isfinite(ttl_seconds) or ttl_seconds <= 0:
        raise ValueError('Invalid retired TTL')
    root_dir = Path(state_root)
    try:
        if not _private_directory(root_dir) or not _absent(root_dir / '.retain'):
            return 0
    except OSError:
        return 0
    from media_original_retention import _validate_retirement
    cutoff = now - ttl_seconds
    pruned = 0
    for entry in state_records(root_dir, '*.retention'):
        try:
            if not _eligible_expired_retired(entry, root_dir, cutoff, _validate_retirement):
                continue
            with package_namespace(root_dir, root_dir):
                if (not _eligible_expired_retired(entry, root_dir, cutoff, _validate_retirement)
                        or entry.parent != root_dir or entry.is_symlink()):
                    continue
                shutil.rmtree(entry)
                sync_directory(root_dir)
                pruned += 1
        except _PRUNE_ERRORS:
            continue
    return pruned


def _cli_sweep_idle(stdin_buffer):
    import json
    from tdarr_api import configured_reader
    raw = stdin_buffer.read(_CLI_STDIN_LIMIT + 1)
    if len(raw) > _CLI_STDIN_LIMIT:
        raise SystemExit('sweep-idle request exceeds maximum size')
    try:
        payload = json.loads(raw.decode('utf-8'))
    except (UnicodeDecodeError, json.JSONDecodeError):
        raise SystemExit('Invalid sweep-idle JSON request') from None
    if not isinstance(payload, dict) or 'tdarr' not in payload:
        raise SystemExit('sweep-idle requires a JSON object with tdarr config')
    tdarr_config = payload.pop('tdarr')
    try:
        read_tdarr = configured_reader(tdarr_config)
    except ValueError:
        raise SystemExit('Invalid Tdarr runtime connection') from None

    def libraries():
        rows = read_tdarr('LibrarySettingsJSONDB', 'getAll', '')
        if not isinstance(rows, list):
            raise ValueError('Complete Tdarr library list is required')
        return [row['folder'] for row in rows
                if isinstance(row, dict) and isinstance(row.get('folder'), str) and row['folder'].startswith('/')]

    try:
        return sweep_idle(
            {**payload, 'libraries': libraries},
            lambda: read_tdarr('StagedJSONDB', 'getAll', ''),
            lambda file: read_tdarr('FileJSONDB', 'getById', file),
        )
    except Exception as error:
        raise SystemExit(f'sweep-idle failed: {type(error).__name__}') from None


def adopt(root, application):
    root = Path(root)
    if not _policy(root, application):
        raise ValueError('Retirement needs a private state root and radarr or sonarr')
    receipts = {}
    for after in state_records(root, '*.decision-after'):
        try:
            receipt = read_decision(root, after, '.decision-after')['mediaAfterActual']['publicationReceipt']
        except (ValueError, KeyError, TypeError, OSError, RecursionError):
            continue
        receipts.setdefault(receipt, []).append(after)
    counts = {'enrolled': 0, 'present': 0, 'held': 0}
    for plan in state_records(root, '*.plan'):
        if not _absent(plan.with_suffix('.cleanup')):
            counts['present'] += 1
            continue
        afters = receipts.get(str(plan.with_suffix('.result')), [])
        try:
            if len(afters) != 1:
                raise ValueError('No single terminal decision')
            enroll(plan, afters[0], application)
            counts['enrolled' if not _absent(plan.with_suffix('.cleanup')) else 'held'] += 1
        except (ValueError, KeyError, TypeError, OSError, RecursionError):
            counts['held'] += 1
    return counts


if __name__ == '__main__':
    import json
    import sys
    if len(sys.argv) == 4 and sys.argv[1] == 'adopt':
        print(json.dumps(adopt(sys.argv[2], sys.argv[3])))
    elif len(sys.argv) == 2 and sys.argv[1] == 'sweep-idle':
        print(json.dumps(_cli_sweep_idle(sys.stdin.buffer)))
    else:
        raise SystemExit('usage: media_retirement.py <adopt <state-root> <radarr|sonarr> | sweep-idle>')
