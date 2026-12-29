"""Exact-job acceptance consumer and retained-original storage transaction."""

from copy import copy
from pathlib import Path

from media_flow_authority import FlowAuthority
from media_private_state import private_json
from media_integrity_admission import admit_finish, file_binding, read_binding, require_retained_finish, same_binding
from media_original_retention import replace_retaining_original, reserve_original, same_retained_generation
from media_retention_copy import copy_candidate, private_child, retained_copy_identity
from media_retention_publication import verify_retention_history, verify_publication_generation
from media_file_observation import path_identity, path_metadata
from media_restart import restart_from_original, discard_unadmitted_state
from media_finished_checkpoint import (require_finished_audit, checkpoint_origins, checkpoint_records, retain_finished,
                                       retention_root, retained_source_origins, remove_file_checkpoints,
                                       validate_processing_audit)


def replacement_paths(authority, create=True):
    root = retention_root(authority, authority.job_file)
    if create:
        root = private_child(authority.state_root, root.name)
    incoming, original, transaction = [private_child(root, name) if create else root / name
                                       for name in ('incoming', 'original', 'transaction')]
    return {'acceptance': root / 'acceptance.json', 'copy': incoming / 'candidate.mp4',
            'copyRecord': transaction / 'copy.json', 'original': original / authority.job_file.name,
            'journal': transaction / 'replacement.json',
            'destination': authority.job_file.with_suffix('.mp4')}


def replace_verified(authority, scope, binding, checkpoint=lambda _: None, *, processing_audit):
    authority.assert_owner()
    if (scope['original'] != str(authority.job_file) or scope['library'] != authority.library_id
            or scope['stateRoot'] != str(authority.state_root)
            or Path(scope['candidate']).suffix.lower() != '.mp4'):
        raise ValueError('Verified replacement does not identify the exact job')
    paths = replacement_paths(authority, create=False)
    if paths['acceptance'].exists():
        admitted = private_json(paths['acceptance'])
        if (admitted.get('schema') != 'media-admitted-finish.v1'
                or admitted.get('scope') != scope or not same_binding(admitted.get('binding'), binding)
                or admitted.get('processingAudit') != processing_audit):
            raise ValueError('Replacement differs from its immutable acceptance')
        require_retained_finish(admitted)
    else:
        admitted = admit_finish(binding, scope)
        admitted['processingAudit'] = validate_processing_audit(authority, processing_audit,
                                                               admitted['expected']['original'])
        authority.assert_owner()
        paths = replacement_paths(authority)
        reserve_original(paths['acceptance'], admitted, authority.assert_owner)
        checkpoint('acceptance')
    if paths['copyRecord'].exists():
        candidate = retained_copy_identity(paths['copyRecord'], scope['candidate'], paths['copy'],
                                           admitted['expected']['candidate'])
    else:
        candidate = copy_candidate(scope['candidate'], paths['copy'], paths['copyRecord'],
                                   admitted['expected']['candidate'], authority.assert_owner, checkpoint)
    receipt = replace_retaining_original(
        authority.job_file, paths['copy'], paths['destination'], paths['original'], paths['journal'],
        {'original': admitted['expected']['original'], 'candidate': candidate}, authority.assert_owner, checkpoint)
    # A probe, disconnect or crash before publication must not turn a replacement
    # into a fresh normalization input on the next library scan.
    retain_finished(authority, receipt['destination'], processing_audit, receipt['retainedIdentity'],
                    installed_identity=receipt['destinationIdentity'])
    return {'output': receipt['destination'], 'replacement': file_binding(str(paths['journal']) + '.installed')}


def _verified_finished_audit(authority, file, admitted, receipt, *, heal_checkpoint, allow_absent_destination=False):
    try:
        return require_finished_audit(authority, file, receipt)
    except ValueError as error:
        if str(error) != 'Finished continuation lacks one original processing context':
            raise
        existing = [record for record in checkpoint_records(authority)
                    if record['source'] == str(file) and record['library'] == authority.library_id
                    and record['identity'] == receipt['destinationIdentity']
                    and 'processingAudit' in record]
        if existing:
            raise
        audit = validate_processing_audit(authority, admitted['processingAudit'], receipt['retainedIdentity'])
        if not allow_absent_destination:
            destination = Path(file)
            if not destination.exists():
                raise
            if receipt['destinationIdentity'] != list(path_identity(destination)):
                raise ValueError('Retained replacement generation changed')
        if not heal_checkpoint:
            return audit
        authority.assert_owner()
        retain_finished(authority, file, audit, receipt['retainedIdentity'],
                        installed_identity=receipt['destinationIdentity'])
        return require_finished_audit(authority, file, receipt)


def require_retained_installation(authority, scope, binding, file, *, heal_checkpoint=False):
    authority.assert_owner()
    paths = replacement_paths(authority, create=False)
    if (not isinstance(binding, dict)
            or binding.get('file') != str(paths['journal']) + '.installed'
            or str(file) != str(paths['destination'])):
        raise ValueError('Verified retained replacement is required before publication')
    receipt = read_binding(binding)
    admitted = private_json(paths['acceptance'])
    if (admitted.get('schema') != 'media-admitted-finish.v1'
            or any(admitted.get('scope', {}).get(key) != value for key, value in scope.items())):
        raise ValueError('Publication differs from admitted replacement scope')
    require_retained_finish(admitted)
    verify_retention_history(authority, paths, admitted, receipt)
    plan = authority.load_plan() if authority.publication_owner is not None else None
    if plan is not None:
        verify_publication_generation(authority, scope, paths, receipt, plan)
    elif (receipt['destinationIdentity'] != list(path_identity(paths['destination']))
            or paths['copy'].exists()
            or (authority.job_file != paths['destination'] and authority.job_file.exists())):
        raise ValueError('Retained replacement generation changed')
    audit = _verified_finished_audit(authority, file, admitted, receipt,
                                     heal_checkpoint=heal_checkpoint and plan is None,
                                     allow_absent_destination=plan is not None)
    if admitted['processingAudit'] != audit:
        raise ValueError('Finished processing context differs from admission')
    if plan is None:
        authority.installed_identity = receipt['destinationIdentity']
    return receipt, audit


def inspect_retained_checkpoint(authority, scope, file):
    """Read only; never complete an interrupted copy or replacement."""
    authority.assert_owner()
    origin = rescanned_origin(authority, file)
    if origin:
        authority = copy(authority)
        authority.job_file = origin
        scope = {**scope, 'original': str(origin)}
    paths = replacement_paths(authority, create=False)
    installed = Path(str(paths['journal']) + '.installed')
    if not installed.exists():
        return False
    # Older installs retained both files but no full producer chain. Allow
    # read-only inventory of this pair; Move still requires full admission.
    if private_json(paths['acceptance'])['evidence']['schema'] == 'media-finish-sanity.v1':
        authority.assert_owner()
        return False
    require_retained_installation(authority, scope, file_binding(installed), file)
    authority.assert_owner()
    return True


def verified_continuation(authority, scope, paths, *, heal_checkpoint=False):
    result = {'output': str(paths['destination']),
              'replacement': file_binding(str(paths['journal']) + '.installed')}
    _, result['processingAudit'] = require_retained_installation(
        authority, scope, result['replacement'], result['output'], heal_checkpoint=heal_checkpoint)
    authority.assert_owner()
    return result


def active_replacement_pair(authority, origin):
    """Two processing claims can defer before Move. They can never authorize it."""
    output = origin.with_suffix('.mp4')
    if (origin == output or authority.publication_owner is None or authority.staged_file not in (origin, output)
            or origin.exists() or origin.is_symlink() or authority.load_plan() is not None
            or authority.journal_path.exists() or authority.result_path.exists()):
        return False
    stages = authority.staged_package()
    if len(stages) != 2 or {row[0] for row in stages} != {origin, output}:
        return False
    inspection = copy(authority)
    inspection.job_file = origin
    paths = replacement_paths(inspection, create=False)
    installed = private_json(Path(str(paths['journal']) + '.installed'))
    if (installed['status'] != 'installed' or installed['destination'] != str(output)
            or installed['retained'] != str(paths['original'])
            or installed['retainedIdentity'][:7] != list(path_metadata(paths['original']))
            or installed['destinationIdentity'][:7] != list(path_metadata(output))):
        return False
    for path, original, item in stages:
        identity = installed['destinationIdentity' if path == output else 'retainedIdentity']
        observed = original.get('statSync')
        if (item.get('status') != 'processing' or original.get('DB') != authority.library_id
                or original['_id'] != str(path) or not isinstance(observed, dict)
                or any(type(observed.get(key)) is not int or observed[key] != identity[index]
                       for key, index in (('dev', 0), ('ino', 1), ('size', 4)))):
            return False
    return True


def _verify_retained_origin_admission(authority, root, origin, file_path):
    try:
        origin_authority = copy(authority)
        origin_authority.job_file = origin
        paths = replacement_paths(origin_authority, create=False)
        tx = root / 'transaction'
        installed_path = Path(str(paths['journal']) + '.installed')
        if (root.is_symlink() or tx.is_symlink() or paths['acceptance'].is_symlink()
                or installed_path.is_symlink() or paths['original'].is_symlink()
                or not paths['acceptance'].exists() or not installed_path.exists()
                or not paths['original'].exists()):
            raise ValueError('Missing or unsafe retained replacement evidence')
        admitted = private_json(paths['acceptance'])
        admitted_scope = admitted.get('scope')
        if (admitted.get('schema') != 'media-admitted-finish.v1'
                or not isinstance(admitted_scope, dict)
                or admitted_scope.get('original') != str(origin)
                or admitted_scope.get('library') != authority.library_id
                or admitted_scope.get('stateRoot') != str(authority.state_root)):
            raise ValueError('Retained acceptance scope mismatch')
        require_retained_finish(admitted)
        installed = private_json(installed_path)
        if (installed.get('status') != 'installed'
                or installed.get('destination') != str(file_path)
                or installed.get('retained') != str(paths['original'])):
            raise ValueError('Installed receipt mismatch')
        verify_retention_history(origin_authority, paths, admitted, installed)
        validate_processing_audit(origin_authority, admitted['processingAudit'], installed['retainedIdentity'])
        if installed.get('destinationIdentity') != list(path_identity(file_path)):
            raise ValueError('Destination identity mismatch')
    except (ValueError, OSError, KeyError, TypeError):
        raise ValueError('Retained replacement lacks its original processing context') from None


def rescanned_origin(authority, file):
    """Bind only a replacement belonging to this physical package, including after Move."""
    file_path = Path(file)
    if file_path != authority.job_file or file_path.suffix != '.mp4':
        return None
    origins = set(checkpoint_origins(authority, file))
    matches = [origin for origin in origins if retention_root(authority, origin).exists()]
    if not matches:
        candidates = retained_source_origins(authority, authority.job_file)
        if not candidates:
            return None
        if len(candidates) != 1:
            raise ValueError('Rescanned output differs from retained original scope')
        root, origin = candidates[0]
        if (origin.exists() or origin.is_symlink()
                or retention_root(authority, authority.job_file).exists()):
            raise ValueError('Rescanned output differs from retained original scope')
        _verify_retained_origin_admission(authority, root, origin, file_path)
        return origin
    if (len(matches) != 1 or matches[0].exists() or matches[0].is_symlink()
            or retention_root(authority, authority.job_file).exists()):
        raise ValueError('Rescanned output differs from retained original scope')
    return matches[0]


def is_legacy_sanity_admission(admitted):
    return (isinstance(admitted, dict) and admitted.get('schema') == 'media-admitted-finish.v1'
            and isinstance(admitted.get('evidence'), dict)
            and admitted['evidence'].get('schema') == 'media-finish-sanity.v1')


def _is_unpublished(authority):
    return (authority.publication_owner is not None and authority.load_plan() is None
            and not authority.journal_path.exists() and not authority.result_path.exists())


def restore_legacy_replacement(authority, scope, paths, file):
    """Clean-restart an unpublished legacy sanity-v1 replacement from its intact original."""
    authority.assert_owner(package_exclusive=True)
    if not _is_unpublished(authority):
        raise ValueError('Published or unowned legacy replacement cannot be restored automatically')
    admitted = private_json(paths['acceptance'])
    if (not is_legacy_sanity_admission(admitted)
            or any(admitted.get('scope', {}).get(key) != scope[key]
                   for key in ('original', 'library', 'stagingRoot', 'completedRoot', 'stateRoot'))):
        raise ValueError('Complete admitted-original finish acceptance is required')
    installed_path = Path(str(paths['journal']) + '.installed')
    if not installed_path.exists():
        raise ValueError('Legacy replacement lacks installed retention receipt')
    installed = private_json(installed_path)
    if (installed.get('status') != 'installed' or installed.get('destination') != str(file)
            or installed.get('retained') != str(paths['original'])
            or paths['destination'] != Path(file)
            or not same_retained_generation(installed['retainedIdentity'], admitted['expected']['original'], True)
            or not paths['original'].exists() or not Path(file).exists()
            or not same_retained_generation(list(path_identity(paths['original'])), installed['retainedIdentity'], True)
            or not same_retained_generation(list(path_identity(Path(file))), installed['destinationIdentity'], True)):
        raise ValueError('Legacy replacement or retained original generation changed')
    restart_from_original(authority, paths, admitted)
    remove_file_checkpoints(authority, file, installed['destinationIdentity'])
    return {'restoredOriginal': True, 'originalSource': str(authority.job_file)}


def admit_restart(authority, scope, file):
    """An installed replacement can only continue through full verification."""
    authority.assert_owner()
    paths = replacement_paths(authority, create=False)
    if not paths['acceptance'].parent.exists():
        return None
    if not paths['acceptance'].exists():
        discard_unadmitted_state(authority, paths['acceptance'].parent)
        return None
    admitted = private_json(paths['acceptance'])
    if (any(admitted.get('scope', {}).get(key) != value for key, value in scope.items())
            or str(file) not in {str(authority.job_file), str(paths['destination'])}):
        raise ValueError('Finished continuation differs from the admitted job')
    installed = Path(str(paths['journal']) + '.installed')
    if (installed.exists() or installed.is_symlink()
            or (authority.publication_owner is not None and authority.load_plan() is not None)):
        if (installed.exists() and not installed.is_symlink()
                and is_legacy_sanity_admission(admitted) and _is_unpublished(authority)):
            restore_legacy_replacement(authority, scope, paths, file)
            return None
        return verified_continuation(authority, scope, paths, heal_checkpoint=True)
    restart_from_original(authority, paths, admitted)
    return None


def replacement_request(request, read_staged, *, min_file_size_bytes=0):
    if (not isinstance(request, dict) or set(request) != {
            'fileObjects', 'stagingRoot', 'completedRoot', 'stateRoot', 'ffmpeg', 'ffprobe', 'integrity',
            'retainOriginal', 'processingAudit'}
            or request['retainOriginal'] is not True):
        raise ValueError('Exact retained replacement request is required')
    objects = request['fileObjects']
    if not isinstance(objects, dict) or set(objects) != {'inputFileObj', 'originalLibraryFile'}:
        raise ValueError('Exact file-flow identities are required')
    original, current = objects['originalLibraryFile'], objects['inputFileObj']
    scope = {'original': original['_id'], 'candidate': current['_id'], 'library': original['DB'],
             **{key: request[key] for key in ('stagingRoot', 'completedRoot', 'stateRoot', 'ffmpeg', 'ffprobe')}}
    authority = FlowAuthority(scope['original'], scope['library'], scope['stateRoot'], read_staged,
                              min_file_size_bytes=min_file_size_bytes, allow_sibling_jobs=True)
    with authority.acquire(Path(scope['original']).parent, scope['stagingRoot'], scope['completedRoot']):
        return replace_verified(authority, scope, request['integrity'], processing_audit=request['processingAudit'])
