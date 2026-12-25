from contextlib import ExitStack
import os
import selectors
import sys
import threading
import time


class PairedOutputCapture:
    """Drain accepted output; a root exit cannot wait forever on inherited pipes."""

    def __init__(self, pipe, paths, emit_stdout, on_error, grace_seconds):
        self.pipe = pipe
        self.paths = paths
        self.emit_stdout = emit_stdout
        self.on_error = on_error
        self.grace_seconds = grace_seconds
        self.root_closed = threading.Event()
        self.error = None
        self.thread = threading.Thread(target=self._run)
        self.thread.start()

    def _run(self):
        try:
            with ExitStack() as stack:
                pipe = stack.enter_context(self.pipe)
                handles = [stack.enter_context(open(path, 'ab', buffering=0)) for path in self.paths]
                selector = stack.enter_context(selectors.DefaultSelector())
                selector.register(pipe, selectors.EVENT_READ)
                remaining, seen = self.grace_seconds, None
                while True:
                    if self.root_closed.is_set():
                        # Running time only: a paused container freezes the pipe, not the clock.
                        now = time.monotonic()
                        # A round waits at most 0.1 s, so a pause costs one round.
                        remaining -= 0 if seen is None else min(now - seen, 0.1)
                        seen = now
                        if remaining <= 0:
                            raise RuntimeError('Paired output pipe did not settle after root exit')
                    if not selector.select(0.1):
                        continue
                    chunk = os.read(pipe.fileno(), 65536)
                    if not chunk:
                        return
                    if self.emit_stdout:
                        sys.stdout.buffer.write(chunk)
                        sys.stdout.buffer.flush()
                    for handle in handles:
                        handle.write(chunk)
        except BaseException as error:
            self.error = error
            self.on_error()

    def finish(self):
        self.root_closed.set()
        self.thread.join()
        if self.error is not None:
            raise self.error
