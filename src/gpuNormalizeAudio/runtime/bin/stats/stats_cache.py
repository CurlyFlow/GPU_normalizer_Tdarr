import array
import ctypes
from contextlib import contextmanager
import hashlib
import json
import math
import os
import stat

from cuda_driver import chk, copy_device_array
from stats_pass_state import StatsPassResult


MAGIC = 'loudnorm-gpu-stats-cache-v1'
MAX_HEADER_BYTES = 64 * 1024
TAIL_BLOCK_BYTES = 1024 * 1024


# The checksum in the header proves the bytes. File number and times do not: the cache disk
# moves files between RAM and disk, also while they are read.
@contextmanager
def _cache_file(path, *, write=False):
    flags = (os.O_WRONLY | os.O_CREAT) if write else os.O_RDONLY
    try:
        descriptor = os.open(path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        with os.fdopen(descriptor, 'wb' if write else 'rb') as fh:
            info = os.fstat(fh.fileno())
            if not stat.S_ISREG(info.st_mode) or info.st_nlink > 1 or info.st_uid != os.geteuid():
                raise RuntimeError('stats cache must be an owned single-link regular file')
            if write:
                os.fchmod(fh.fileno(), 0o600)
                os.ftruncate(fh.fileno(), 0)
            elif info.st_mode & 0o077:
                raise RuntimeError('stats cache must be private')
            yield fh
            if write:
                fh.flush()
                os.fsync(fh.fileno())
    except OSError as error:
        raise RuntimeError('stats cache file access failed') from error


def _header_line(header):
    return json.dumps(header, separators=(',', ':')).encode('utf-8')


def _validate_header(header, args, cfg):
    if not isinstance(header, dict) or header.get('magic') != MAGIC:
        raise RuntimeError('invalid stats cache magic')
    for key, expected in (
        ('rate', args.rate),
        ('channels', args.channels),
        ('input_format', args.input_format),
        ('output_format', args.output_format),
    ):
        if header.get(key) != expected:
            raise RuntimeError(f'stats cache {key} mismatch: cache={header.get(key)} runtime={expected}')
    for key in ('rate', 'channels', 'nbytes', 'total_samples', 'total_frames', 'windows', 'state_bytes'):
        if type(header.get(key)) is not int or not 0 < header[key] < (1 << 63):
            raise RuntimeError(f'invalid stats cache {key}')
    for key in ('source_exact_precompute', 'source_exact_doubles'):
        if type(header.get(key)) is not int or not 0 <= header[key] < (1 << 63):
            raise RuntimeError(f'invalid stats cache {key}')
    cache_source_exact = header['source_exact_precompute']
    if cache_source_exact not in (0, 1):
        raise RuntimeError('invalid stats cache source-exact mode')
    if cfg.source.source_exact_precompute and not cache_source_exact:
        raise RuntimeError('stats cache source_exact_precompute mismatch')
    sample_bytes = {'f32le': 4, 'f64le': 8}.get(args.input_format)
    frames_per_window = max(1, (args.rate + 5) // 10)
    frames, windows = header['total_frames'], header['windows']
    if (not sample_bytes or header['total_samples'] != frames * args.channels
            or header['nbytes'] != header['total_samples'] * sample_bytes
            or windows != (frames + frames_per_window - 1) // frames_per_window
            or windows > cfg.input_shape.windows):
        raise RuntimeError('stats cache shape exceeds or differs from runtime extent')
    state_stride = args.channels * 4 * 8
    if header['state_bytes'] < windows * state_stride or header['state_bytes'] % state_stride:
        raise RuntimeError('stats cache state extent is invalid')
    if header['source_exact_doubles'] != (windows * 3 if cache_source_exact else 0):
        raise RuntimeError('stats cache source state extent is invalid')
    for key, expected in (('seconds', frames / float(args.rate)), ('mib', header['nbytes'] / (1024 * 1024))):
        value = header.get(key)
        if type(value) not in (int, float) or not math.isfinite(value) or value != expected:
            raise RuntimeError(f'stats cache {key} differs from its extent')


def _result_from_header(header):
    return StatsPassResult(
        nbytes=int(header['nbytes']),
        mib=float(header['mib']),
        total_samples=int(header['total_samples']),
        total_frames=int(header['total_frames']),
        windows=int(header['windows']),
        seconds=float(header['seconds']),
        state_bytes=int(header['state_bytes']),
    )


def _header_pairs(pairs):
    header = {}
    for key, value in pairs:
        if key in header:
            raise RuntimeError('duplicate stats cache header field')
        header[key] = value
    return header


def _read_cache_header(fh, args, cfg):
    line = fh.readline(MAX_HEADER_BYTES + 1)
    if len(line) > MAX_HEADER_BYTES or not line.endswith(b'\n'):
        raise RuntimeError('stats cache header is oversized or incomplete')
    try:
        header = json.loads(line, object_pairs_hook=_header_pairs)
    except (ValueError, UnicodeError) as error:
        raise RuntimeError('invalid stats cache header') from error
    checksum = header.pop('sha256', None)
    _validate_header(header, args, cfg)
    payload_bytes = header['windows'] * 12 + header['state_bytes'] + header['source_exact_doubles'] * 8
    if os.fstat(fh.fileno()).st_size != len(line) + payload_bytes:
        raise RuntimeError('stats cache payload extent is invalid')
    return header, checksum, hashlib.sha256(_header_line(header))


def _read_array(fh, digest, typecode, count, label):
    values = array.array(typecode)
    try:
        values.fromfile(fh, count)
    except (EOFError, ValueError) as error:
        raise RuntimeError(f'short stats cache read for {label}') from error
    if len(values) != count:
        raise RuntimeError(f'short stats cache read for {label}')
    digest.update(values)
    return values


def dump_stats_cache(path, cuda, args, cfg, buffers, stats_result):
    windows = stats_result.windows
    state_doubles = stats_result.state_bytes // 8
    source_exact_doubles = windows * 3 if cfg.source.source_exact_precompute else 0
    header = {
        'magic': MAGIC,
        'rate': args.rate,
        'channels': args.channels,
        'input_format': args.input_format,
        'output_format': args.output_format,
        'nbytes': stats_result.nbytes,
        'mib': stats_result.mib,
        'total_samples': stats_result.total_samples,
        'total_frames': stats_result.total_frames,
        'windows': windows,
        'seconds': stats_result.seconds,
        'state_bytes': stats_result.state_bytes,
        'source_exact_precompute': 1 if cfg.source.source_exact_precompute else 0,
        'source_exact_doubles': source_exact_doubles,
    }
    _validate_header(header, args, cfg)
    sums = copy_device_array(cuda, buffers.d_sums, 'd', windows, 'stats cache sums')
    peaks = copy_device_array(cuda, buffers.d_peaks, 'I', windows, 'stats cache peaks')
    start_states = copy_device_array(cuda, buffers.d_start_states, 'd', state_doubles, 'stats cache start_states')
    source_exact_sums = array.array('d')
    if source_exact_doubles:
        source_exact_sums = copy_device_array(cuda, buffers.d_source_exact_sums, 'd', source_exact_doubles, 'stats cache source_exact_sums')
    payload = [sums, peaks, start_states, source_exact_sums]
    digest = hashlib.sha256(_header_line(header))
    for values in payload:
        digest.update(values)
    with _cache_file(path, write=True) as fh:
        fh.write(_header_line(header | {'sha256': digest.hexdigest()}) + b'\n')
        for values in payload:
            values.tofile(fh)


def load_stats_cache(path, cuda, args, cfg, buffers):
    with _cache_file(path) as fh:
        header, checksum, digest = _read_cache_header(fh, args, cfg)
        windows = header['windows']
        state_bytes = header['state_bytes']
        sums = _read_array(fh, digest, 'd', windows, 'sums')
        peaks = _read_array(fh, digest, 'I', windows, 'peaks')
        state_copy_bytes = min(state_bytes, cfg.input_shape.windows * args.channels * 4 * 8)
        start_states = _read_array(fh, digest, 'd', state_copy_bytes // 8, 'start_states')
        # Streaming producers may retain unused allocation states after actual
        # EOF shrinks the frame count. Keep v1 semantics without allocating that tail.
        tail = state_bytes - state_copy_bytes
        while tail and (block := fh.read(min(tail, TAIL_BLOCK_BYTES))):
            digest.update(block)
            tail -= len(block)
        source_exact_sums = array.array('d')
        source_exact_doubles = header['source_exact_doubles']
        if source_exact_doubles:
            source_exact_sums = _read_array(fh, digest, 'd', source_exact_doubles, 'source_exact_sums')
    if digest.hexdigest() != checksum:
        raise RuntimeError('stats cache content differs from its checksum')

    chk(cuda.cuMemcpyHtoD_v2(buffers.d_sums, ctypes.c_void_p(sums.buffer_info()[0]), sums.itemsize * len(sums)), 'cuMemcpyHtoD(stats cache sums)')
    chk(cuda.cuMemcpyHtoD_v2(buffers.d_peaks, ctypes.c_void_p(peaks.buffer_info()[0]), peaks.itemsize * len(peaks)), 'cuMemcpyHtoD(stats cache peaks)')
    chk(cuda.cuMemcpyHtoD_v2(buffers.d_start_states, ctypes.c_void_p(start_states.buffer_info()[0]), state_copy_bytes), 'cuMemcpyHtoD(stats cache start_states)')
    if cfg.source.source_exact_precompute and source_exact_doubles:
        chk(cuda.cuMemcpyHtoD_v2(buffers.d_source_exact_sums, ctypes.c_void_p(source_exact_sums.buffer_info()[0]), source_exact_sums.itemsize * len(source_exact_sums)), 'cuMemcpyHtoD(stats cache source_exact_sums)')

    return _result_from_header(header)
