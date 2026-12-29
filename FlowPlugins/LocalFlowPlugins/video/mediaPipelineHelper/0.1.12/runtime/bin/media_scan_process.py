"""Bounded, fail-closed transport for plugin media evidence processes."""

import os
import re
import selectors
import signal
import stat
import subprocess
import time

_BENIGN_MEDIA_DIAGNOSTICS = (
    re.compile(r'^\[mov,mp4,m4a,3gp,3g2,mj2 @ 0x[0-9a-f]+\] Referenced QT chapter track not found$'),
    re.compile(r'^\[mpeg2video @ 0x[0-9a-f]+\] ignoring pic cod ext after \d+$'),
)


# The cache moves files; at that instant opening the path finds nothing. A tool that has shown
# no evidence yet (FFprobe prints its document header before it opens the input) runs again.
_MISSED_INPUT = re.compile(rb': (?:No such file or directory|Stale file handle)\s*$', re.MULTILINE)
_READ_RUNS = 5
_HEADER_BOUND = 4096


class _MissedInput(Exception):
    pass


_outer_process_group = None


def adopt_process_group():
    """Keep scans inside the detached group owned by the terminal launcher."""
    global _outer_process_group
    if os.getpgrp() != os.getpid() or os.getsid(0) != os.getpid():
        raise ValueError('A terminal-owned session leader is required')
    _outer_process_group = os.getpid()


def validate_probe_diagnostics(diagnostics, streams):
    """Only tolerate FFprobe's missing decoder warning for declared bin_data.

    AV_CODEC_ID_BIN_DATA (98314) describes opaque data, not damaged A/V.
    Match both the exact message and the stream index from this input's probe.
    """
    allowed = {f"Unsupported codec with id 98314 for input stream {stream['index']}"
               for stream in streams if stream.get('codec_type') == 'data'
               and stream.get('codec_name') == 'bin_data'
               and type(stream.get('index')) is int and stream['index'] >= 0}
    if any(line not in allowed and not any(pattern.match(line) for pattern in _BENIGN_MEDIA_DIAGNOSTICS)
           for line in diagnostics.decode('utf-8').splitlines()):
        raise ValueError('Media scanner reported unverified diagnostics; evidence is incomplete')


def process_chunks(command, timeout, *, diagnostics=None, diagnostics_bound=65536, pass_fds=()):
    """Stream bounded process evidence; the consumer owns exit-code admission."""
    for attempt in range(1, _READ_RUNS + 1):
        try:
            return (yield from _process_chunks(command, timeout, diagnostics, diagnostics_bound, pass_fds,
                                               last=attempt == _READ_RUNS))
        except _MissedInput:
            time.sleep(0.02)


def _process_chunks(command, timeout, diagnostics, diagnostics_bound, pass_fds, *, last):
    if type(diagnostics_bound) is not int or not 1 <= diagnostics_bound <= 2 * 1024 * 1024:
        raise ValueError('Invalid media diagnostic bound')
    own_session = _outer_process_group is None
    if not own_session and os.getpgrp() != _outer_process_group:
        raise ValueError('Terminal process-group ownership changed')
    child = subprocess.Popen(command, stdout=subprocess.PIPE, stderr=subprocess.PIPE,
                             start_new_session=own_session, pass_fds=pass_fds)
    # Running time only: a paused container freezes the scan but not the clock.
    remaining, seen = timeout, time.monotonic()
    # Held until the input is known to be open: the first output bytes and every diagnostic.
    header, errors = bytearray(), bytearray()
    opened = False
    try:
        with selectors.DefaultSelector() as selector:
            selector.register(child.stdout, selectors.EVENT_READ, 'evidence')
            selector.register(child.stderr, selectors.EVENT_READ, 'errors')
            while selector.get_map():
                now = time.monotonic()
                # A round waits at most 1 s, so a pause costs one round.
                remaining, seen = remaining - min(now - seen, 1), now
                if remaining <= 0:
                    raise TimeoutError('Media evidence scan exceeded its deadline')
                for key, _ in selector.select(min(remaining, 1)):
                    chunk = os.read(key.fileobj.fileno(), 65536)
                    if not chunk:
                        selector.unregister(key.fileobj)
                    elif key.data == 'errors':
                        if diagnostics is None and opened:
                            raise ValueError('Media scanner reported diagnostics; evidence is incomplete')
                        if len(errors) + len(chunk) > diagnostics_bound:
                            raise ValueError('Media scan diagnostics exceed the evidence bound')
                        errors.extend(chunk)
                    elif opened:
                        yield chunk
                    else:
                        header.extend(chunk)
                        opened = len(header) > _HEADER_BOUND
                        if opened:
                            yield bytes(header)
        code = child.wait(timeout=max(1, remaining))
        if code != 0 and not opened and not last and _MISSED_INPUT.search(errors):
            raise _MissedInput
        if errors and diagnostics is None:
            raise ValueError('Media scanner reported diagnostics; evidence is incomplete')
        if errors:
            diagnostics.extend(errors)
        if header and not opened:
            yield bytes(header)
        return code
    finally:
        if child.poll() is None:
            try:
                if own_session:
                    os.killpg(child.pid, signal.SIGKILL)
                else:
                    child.kill()
            except ProcessLookupError:
                pass
        child.wait()
        child.stdout.close()
        child.stderr.close()


def evidence_chunks(file, command, timeout, *, diagnostics=None):
    before = os.stat(file, follow_symlinks=False)
    # The tiered cache moves files: same bytes and mtime, new inode and ctime.
    identity = lambda value: (stat.S_IFMT(value.st_mode), value.st_size, value.st_mtime_ns)
    code = yield from process_chunks(command, timeout, diagnostics=diagnostics)
    if code != 0:
        raise ValueError('Media evidence process failed')
    if identity(before) != identity(os.stat(file, follow_symlinks=False)):
        raise ValueError('Media changed during evidence scan')
