"""Plugin-owned terminal boundary: inspect, rename the package and return one path."""

from pathlib import Path
import json
import signal
import sys
import traceback

import helper_runtime_domains  # noqa: F401
from media_flow_authority import FlowAuthority, FlowOwnershipError, parse_min_file_size_bytes
from media_publication import publish_finished_media, retarget_file_objects
from media_finished_checkpoint import finished_checkpoint
from media_private_state import private_json
from media_verified_replacement import (require_retained_installation, admit_restart, active_replacement_pair,
                                        is_legacy_sanity_admission, replacement_paths, restore_legacy_replacement,
                                        verified_continuation, rescanned_origin)


def deferred(objects, file, reason):
    return {'deferredPublication': True, 'deferredReason': reason,
            'fileObjects': retarget_file_objects(objects, file),
            'moveDestination': str(file), 'notifyPath': str(file),
            'originalSource': objects['originalLibraryFile']['_id']}


def _validate_finalize_request(request):
    required = {'fileObjects', 'stagingRoot', 'completedRoot', 'stateRoot', 'ffmpeg', 'ffprobe'}
    resume = request.get('resumeOnly') is True if isinstance(request, dict) else False
    required.add('resumeOnly') if resume else required.update(('replacement', 'processingAudit'))
    if not isinstance(request, dict) or set(request) != required:
        raise ValueError('Exact final Move request is required')
    for key in required - {'fileObjects', 'resumeOnly', 'replacement', 'processingAudit'}:
        if not isinstance(request[key], str) or not request[key] or '\0' in request[key]:
            raise ValueError('Invalid final Move configuration')
    objects = request['fileObjects']
    if not isinstance(objects, dict) or set(objects) != {'inputFileObj', 'originalLibraryFile'}:
        raise ValueError('Both existing file-flow identities are required')
    original, current = objects['originalLibraryFile'], objects['inputFileObj']
    if not isinstance(original, dict) or not isinstance(current, dict):
        raise ValueError('Invalid file-flow identities')
    job_file, library, file = original.get('_id'), original.get('DB'), current.get('_id')
    if any(not isinstance(value, str) or not value or '\0' in value for value in (job_file, library, file)):
        raise ValueError('Original job, library and finished file are required')
    state = Path(request['stateRoot'])
    # The operator provisions this private directory; a worker cannot create an
    # arbitrary state namespace by supplying a new path in a Flow input.
    if not state.is_absolute() or state.resolve(strict=True) != state:
        raise ValueError('Pre-provisioned canonical state directory is required')
    return objects, original, job_file, library, file, state, resume


def _handle_rescanned_origin(authority, request, scope, objects, original, origin, file, resume):
    if resume and active_replacement_pair(authority, origin):
        return {'awaitOriginal': True}, objects
    rescan_published = (authority.load_plan() is not None
                        or authority.journal_path.exists() or authority.result_path.exists())
    authority.bind_rescanned_original(origin)
    scope['original'] = str(origin)
    paths = replacement_paths(authority, create=False)
    if (resume and not rescan_published and paths['acceptance'].exists()
            and is_legacy_sanity_admission(private_json(paths['acceptance']))):
        return restore_legacy_replacement(authority, scope, paths, file), objects
    result = verified_continuation(authority, scope, paths, heal_checkpoint=True)
    if resume:
        return {'resumeFinished': True, **result}, objects
    if any(request[key] != result[key] for key in ('processingAudit', 'replacement')):
        raise ValueError('Rescanned continuation evidence changed')
    return None, {**objects, 'originalLibraryFile': {**original, '_id': str(origin)}}


def _check_admitted_state(authority, request, scope, objects, original, file, resume):
    origin = rescanned_origin(authority, file)
    if origin:
        return origin, *_handle_rescanned_origin(authority, request, scope, objects, original, origin, file, resume)
    if resume:
        result = admit_restart(authority, scope, file)
        if result:
            return None, {'resumeFinished': True, **result}, objects
        if finished_checkpoint(authority, file):
            raise ValueError('Legacy finished bytes lack admitted-original integrity proof')
        return None, {'resumeFinished': False}, objects
    _, audit = require_retained_installation(authority, scope, request['replacement'], file)
    if request['processingAudit'] != audit:
        raise ValueError('Publication processing context differs from replacement')
    return None, None, objects


def _maybe_defer_sibling(authority, objects, file, read_file, remove_file):
    if not Path(file).exists() or authority.load_plan() is not None:
        return None
    authority.prune_below_min_companions(file, remove_file=remove_file)
    if not authority.sibling_media(file):
        return None
    authority.mark_sibling_ready(file)
    _, pending = authority.partition_siblings(file, read_file)
    return deferred(objects, file, 'sibling') if pending else None


def finalize_move(request, read_staged, read_file=None, *, min_file_size_bytes=0, remove_file=None,
                  preserve_directory_name=False):
    objects, original, job_file, library, file, state, resume = _validate_finalize_request(request)
    authority = FlowAuthority(job_file, library, state, read_staged,
                              min_file_size_bytes=min_file_size_bytes, allow_sibling_jobs=True)
    scope = {'original': job_file, 'library': library,
             **{key: request[key] for key in ('stagingRoot', 'completedRoot', 'stateRoot', 'ffmpeg', 'ffprobe')}}
    with authority.acquire(Path(job_file).parent, request['stagingRoot'], request['completedRoot']):
        authority.bind_publication(request['completedRoot'])
        origin, early, objects = _check_admitted_state(authority, request, scope, objects, original, file, resume)
        if early is not None:
            return early
        if not origin:
            sibling_defer = _maybe_defer_sibling(authority, objects, file, read_file, remove_file)
            if sibling_defer is not None:
                return sibling_defer
    authority.package_exclusive = True
    try:
        return publish_finished_media(file, request['stagingRoot'], request['completedRoot'],
                                      authority.journal_path, objects, authority,
                                      ffprobe=request['ffprobe'], ffmpeg=request['ffmpeg'], read_file=read_file,
                                      publication_owner=authority.publication_owner,
                                      preserve_directory_name=preserve_directory_name)
    except FlowOwnershipError as error:
        if origin or error.code != 'TDARR_OWNER_CONFLICT' or authority.installed_identity is None:
            raise
        # A scanner can start during the unlocked naming pass. Recheck both
        # claims under the namespace lease. Only the rescan may continue later.
        authority.package_exclusive = False
        with authority.acquire(Path(job_file).parent, request['stagingRoot'], request['completedRoot']):
            if not active_replacement_pair(authority, Path(job_file)):
                raise
            return deferred(objects, file, 'rescan')


class StepStoppedError(BaseException):
    """The parent's SIGTERM. No handler for a failed read, file or ticket may swallow or repeat it."""


def main():

    def interrupted(*_):
        raise StepStoppedError('Final media step interrupted')

    signal.signal(signal.SIGTERM, interrupted)
    # The parent owns the time limit and sends SIGTERM; an alarm here would count paused time.
    try:
        if sys.argv[1:] == ['--owned-process-group']:
            from media_scan_process import adopt_process_group
            adopt_process_group()
        elif len(sys.argv) != 1:
            raise ValueError('Invalid terminal worker invocation')
        data = sys.stdin.buffer.read(4 * 1024 * 1024 + 1)
        if len(data) > 4 * 1024 * 1024:
            raise ValueError('Final Move request is oversized')
        request = json.loads(data)
        from tdarr_api import configured_file_remover, configured_reader
        config = request.pop('tdarr')
        min_file_size_bytes = parse_min_file_size_bytes(request.pop('minFileSizeBytes', 0))
        read_tdarr = configured_reader(config)

        def read_staged():
            return read_tdarr('StagedJSONDB', 'getAll', '')

        def read_file(file):
            return read_tdarr('FileJSONDB', 'getById', file)

        if 'decisionAudit' in request:
            from media_processing_audit import processing_audit
            application = request.pop('enrollCleanup', None)
            connection = request.pop('cleanup', None)
            if connection is not None:
                from media_retirement import sweep
                probe = request.pop('ffprobe')
                if request['decisionAudit']['stage'] != 'beforeReplace':
                    raise ValueError('Cleanup requires a verified finish')
            result = processing_audit(request, read_staged, min_file_size_bytes=min_file_size_bytes)
            if connection is not None:
                def libraries():
                    # Read inside the sweep: an unreadable list skips cleanup, never the job.
                    return [row['folder'] for row in read_tdarr('LibrarySettingsJSONDB', 'getAll', '')
                            if isinstance(row, dict) and isinstance(row.get('folder'), str)
                            and row['folder'].startswith('/')]
                retired = sweep({**request, 'cleanup': connection, 'ffprobe': probe, 'libraries': libraries},
                                read_staged, read_file)
                if retired is not None:
                    result['retired'] = retired
            if application is not None and request['decisionAudit']['stage'] == 'published':
                from media_retirement import enroll
                enroll(Path(request['decisionAudit']['publicationPlan']), Path(result['afterEvidence']), application)
        elif 'completedRejection' in request:
            from media_completed_rejection import try_completed_rejection
            from arr_import_recovery import arr_get, blocklist_rejected_queue_item, inspect_rejected_arr_queue
            require_ack = request.pop('requireDownloaderAck', True)
            if type(require_ack) is not bool:
                raise ValueError('Invalid completed rejection configuration')
            connection = request.pop('completedRejection')
            if (set(connection) != {'application', 'host', 'apiKey'}
                    or connection['application'] != request.get('application')):
                raise ValueError('Exact Arr decision connection is required')
            inputs = {'arr': connection['application'], 'arr_host': connection['host'], 'arr_api_key': connection['apiKey']}
            result = try_completed_rejection(
                request, read_staged, lambda endpoint: arr_get(inputs, endpoint),
                read_file, configured_file_remover(config),
                inspect_arr=(lambda sab, message: inspect_rejected_arr_queue(inputs, sab, message)) if require_ack else None,
                require_downloader_ack=require_ack,
                blocklist_arr=None if require_ack else (lambda name: blocklist_rejected_queue_item(inputs, name)),
            )
        elif 'inputRecovery' in request:
            from media_input_recovery_audit import record_input_recovery
            result = record_input_recovery(request, read_staged, min_file_size_bytes=min_file_size_bytes)
        elif 'rejection' in request:
            from media_rejection_step import reject_download
            from arr_import_recovery import blocklist_rejected_queue_item, inspect_rejected_arr_queue
            prepare = request.pop('prepareRejection', False)
            require_ack = request.pop('requireDownloaderAck', False)
            if type(prepare) is not bool or type(require_ack) is not bool:
                raise ValueError('Invalid rejection configuration')
            arr_connection = request.pop('arrConnection', None)
            inspect_arr = None
            blocklist_arr = None
            if arr_connection is not None:
                if not isinstance(arr_connection, dict) or set(arr_connection) != {'application', 'host', 'apiKey'}:
                    raise ValueError('Exact Arr rejection inspection connection is required')
                if not prepare:
                    inputs = {'arr': arr_connection['application'], 'arr_host': arr_connection['host'],
                              'arr_api_key': arr_connection['apiKey']}
                    if require_ack:
                        inspect_arr = lambda sab, message: inspect_rejected_arr_queue(inputs, sab, message)
                    elif all(isinstance(arr_connection.get(k), str) and arr_connection[k].strip()
                             for k in ('application', 'host', 'apiKey')):
                        blocklist_arr = lambda name: blocklist_rejected_queue_item(inputs, name)
            result = reject_download(request, read_staged, prepare_only=prepare,
                                     min_file_size_bytes=min_file_size_bytes,
                                     remove_file=configured_file_remover(config),
                                     inspect_arr=inspect_arr,
                                     blocklist_arr=blocklist_arr,
                                     require_downloader_ack=require_ack)
        elif 'retainOriginal' in request:
            from media_verified_replacement import replacement_request
            result = replacement_request(request, read_staged, min_file_size_bytes=min_file_size_bytes)
        else:
            preserve_dir = request.pop('preserveDirectoryName', False)
            if type(preserve_dir) is not bool:
                raise ValueError('Invalid directory naming option')
            result = finalize_move(request, read_staged, read_file,
                                   min_file_size_bytes=min_file_size_bytes,
                                   remove_file=configured_file_remover(config),
                                   preserve_directory_name=preserve_dir)
        print(json.dumps(result))
    except (Exception, StepStoppedError) as error:
        location = traceback.extract_tb(error.__traceback__)[-1]
        # Code identity is safe operational evidence; messages/locals can contain
        # private media names, API origins or credentials and are never emitted.
        print(json.dumps({'error': type(error).__name__, 'published': False,
                          **({'failureCode': error.code} if isinstance(error, FlowOwnershipError) else {}),
                          'failureLocation': f'{Path(location.filename).name}:{location.lineno}'}))
        raise SystemExit(1) from None


if __name__ == '__main__':
    main()
