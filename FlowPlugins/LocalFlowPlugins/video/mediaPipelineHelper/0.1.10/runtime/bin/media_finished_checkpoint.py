"""Plugin content-bound terminal continuation, never a normalization guess."""
import hashlib
import json
import stat
from pathlib import Path

from media_private_state import private_json, retain_private, state_records
from media_decision_audit import read_decision
from media_original_retention import same_retained_generation
from media_package_transaction import sync_directory
from media_file_observation import path_identity, path_metadata, same_generation


def retention_root(authority, original):
    owner = authority.publication_owner
    if owner is not None:
        package = owner['directory']
    else:
        parent = authority.job_file.parent
        if parent.resolve(strict=True) != parent:
            raise ValueError('Retention package is not canonical')
        info = parent.stat()
        package = [info.st_dev, info.st_ino]
    identity = hashlib.sha256(json.dumps([authority.library_id, str(original), package]).encode()).hexdigest()
    return authority.state_root / (identity + '.retention')


def retained_source_origins(authority, output):
    """Return matching (retention_root, origin) pairs for an output path."""
    matches = []
    for root in state_records(authority.state_root, '*.retention'):
        folder = root / 'original'
        if root.is_symlink() or folder.is_symlink():
            raise ValueError('Unsafe retained original directory')
        if not folder.exists():
            continue
        for entry in folder.iterdir():
            origin = output.with_name(entry.name)
            if origin != output and origin.with_suffix('.mp4') == output and retention_root(authority, origin) == root:
                if entry.is_symlink():
                    raise ValueError('Unsafe retained original directory')
                matches.append((root, origin))
    return matches


def has_retained_source(authority, output):
    """A rename before checkpoint can veto pruning or reprocessing, never permit Move."""
    return bool(retained_source_origins(authority, output))


def checkpoint_prefix(authority):
    value = json.dumps([authority.library_id, str(authority.job_file.parent)])
    return hashlib.sha256(value.encode()).hexdigest()


def validate_processing_audit(authority, audit, retained_original):
    if (not isinstance(audit, dict)
            or set(audit) != {'beforeEvidence', 'audioExpectation', 'audioOutcome'}
            or not isinstance(audit['beforeEvidence'], str)
            or any(value is not None and not isinstance(value, dict)
                   for value in (audit['audioExpectation'], audit['audioOutcome']))):
        raise ValueError('Exact original processing context is required')
    before = read_decision(authority.state_root, Path(audit['beforeEvidence']), '.decision-before')
    if (before.get('reason') != 'processing' or before.get('source') != str(authority.job_file)
            or before.get('details', {}).get('originalId') != str(authority.job_file)
            or before.get('details', {}).get('libraryId') != authority.library_id
            or not isinstance(retained_original, list) or len(retained_original) != 8
            or not isinstance(before.get('fileIdentity'), list) or len(before['fileIdentity']) != 8
            or not same_retained_generation(retained_original, before.get('fileIdentity'), True)):
        raise ValueError('Processing context differs from the retained original')
    return audit


def retain_finished(authority, file, processing_audit=None, retained_original=None, *, installed_identity=None):
    authority.assert_owner()
    file = Path(file)
    if file.parent != authority.job_file.parent or file.resolve(strict=True) != file:
        raise ValueError('Finished checkpoint must identify the owned package file')
    metadata = path_metadata(file)
    if not stat.S_ISREG(metadata[2]):
        raise ValueError('Finished checkpoint must identify the owned package file')
    if installed_identity is not None:
        if (not isinstance(installed_identity, (list, tuple)) or len(installed_identity) != 8
                or any(type(value) is not int for value in installed_identity[:7])
                or not same_generation(installed_identity, installed_identity)
                or tuple(installed_identity[:7]) != metadata):
            raise ValueError('Finished generation changed before checkpoint')
        identity = list(installed_identity)
    else:
        identity = list(path_identity(file))
    record = {'source': str(file), 'identity': identity, 'library': authority.library_id}
    if processing_audit is not None or retained_original is not None:
        record['processingAudit'] = validate_processing_audit(authority, processing_audit, retained_original)
    digest = hashlib.sha256(json.dumps(record, sort_keys=True).encode()).hexdigest()
    authority.assert_owner()
    retain_private(authority.state_root / (checkpoint_prefix(authority) + '.' + digest + '.finished'), record)


def _verified_checkpoints(authority):
    authority.assert_owner()
    prefix = checkpoint_prefix(authority)
    paths = list(authority.state_root.glob(prefix + '.*.finished'))
    if len(paths) > 128:
        raise ValueError('Finished checkpoint inventory exceeds bound')
    items = []
    for path in paths:
        record = private_json(path)
        digest = hashlib.sha256(json.dumps(record, sort_keys=True).encode()).hexdigest()
        if (set(record) not in ({'source', 'identity', 'library'},
                                {'source', 'identity', 'library', 'processingAudit'})
                or path.name != prefix + '.' + digest + '.finished'):
            raise ValueError('Finished checkpoint content identity differs')
        items.append((path, record))
    return items


def checkpoint_records(authority):
    return [record for _, record in _verified_checkpoints(authority)]


def require_finished_audit(authority, file, installed):
    matches = [record for record in checkpoint_records(authority)
               if record['source'] == str(file) and record['library'] == authority.library_id
               and record['identity'] == installed['destinationIdentity']
               and 'processingAudit' in record]
    if len(matches) != 1:
        raise ValueError('Finished continuation lacks one original processing context')
    return validate_processing_audit(authority, matches[0]['processingAudit'], installed['retainedIdentity'])


def file_checkpoints(authority, file):
    return [record for record in checkpoint_records(authority) if record['source'] == str(file)
            and record['library'] == authority.library_id]


def finished_checkpoint(authority, file):
    matching = file_checkpoints(authority, file)
    if not matching:
        return False
    identity = list(path_identity(Path(file)))
    authority.assert_owner()
    return any(record['identity'] == identity for record in matching)


def checkpoint_origins(authority, file):
    """Candidate identities only. Admission still requires the retained transaction."""
    for record in file_checkpoints(authority, file):
        if 'processingAudit' not in record:
            continue
        path = Path(record['processingAudit']['beforeEvidence'])
        before = read_decision(authority.state_root, path, '.decision-before')
        original = Path(before['source'])
        if original != authority.job_file:
            if (original.with_suffix('.mp4') != authority.job_file
                    or before['details']['libraryId'] != authority.library_id):
                raise ValueError('Rescanned output differs from retained original scope')
            yield original


def remove_file_checkpoints(authority, file, expected_identity):
    """Remove only exact verified checkpoints for one unverified legacy output."""
    removed = False
    for path, record in _verified_checkpoints(authority):
        if (record['source'] == str(file) and record['library'] == authority.library_id
                and record['identity'] == expected_identity):
            path.unlink()
            removed = True
    if removed:
        sync_directory(authority.state_root)
