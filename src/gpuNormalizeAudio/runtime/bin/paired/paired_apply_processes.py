import os
import subprocess
import threading

from paired_apply_output import PairedOutputCapture

TERMINATION_GRACE_SECONDS = 5


class ManagedProcess:
    def __init__(self, name, proc, handles=None):
        self.name = name
        self.proc = proc
        self.handles = list(handles or [])
        self.output = None
        self.stop_requested = False
        self.stop_timer = None
        self.error = None
        self.closed = False
        self.lock = threading.Lock()

    def kill(self):
        try:
            if self.proc.poll() is None:
                self.proc.kill()
        except ProcessLookupError:
            pass
        except OSError as error:
            self.error = self.error or error

    def terminate(self):
        with self.lock:
            if self.closed or self.stop_requested:
                return
            self.stop_requested = True
            if self.proc.poll() is not None:
                return
            try:
                self.proc.terminate()
            except ProcessLookupError:
                pass
            except OSError as error:
                self.error = self.error or error
            self.stop_timer = threading.Timer(TERMINATION_GRACE_SECONDS, self.kill)
            self.stop_timer.start()

    def wait(self):
        try:
            code = self.proc.wait(timeout=TERMINATION_GRACE_SECONDS if self.stop_requested else None)
        except subprocess.TimeoutExpired:
            if not self.stop_requested:
                raise
            self.kill()
            code = self.proc.wait(timeout=TERMINATION_GRACE_SECONDS)
        with self.lock:
            self.closed = True
            timer = self.stop_timer
            if timer is not None:
                timer.cancel()
        if timer is not None:
            timer.join()
        try:
            if self.output is not None:
                self.output.finish()
            if self.error is not None:
                raise self.error
            return code
        finally:
            self.close()

    def close(self):
        while self.handles:
            handle = self.handles.pop()
            try:
                handle.close()
            except Exception:
                pass


class PairedApplyProcessSupervisor:
    def __init__(self):
        self.processes = []

    def terminate_process(self, managed):
        managed.terminate()

    def terminate_all(self):
        for managed in self.processes:
            self.terminate_process(managed)

    def start_shell(self, name, command, *, tee_paths=(), emit_stdout=True, stderr_path=None, pass_fds=(), parent_fds=()):
        handles = []
        stdout = None
        stderr = None
        if tee_paths:
            stdout = subprocess.PIPE
            stderr = subprocess.STDOUT
        elif stderr_path:
            stderr = open(stderr_path, 'ab', buffering=0)
            handles.append(stderr)
        try:
            proc = subprocess.Popen(
                ['/bin/bash', '-lc', command],
                stdin=subprocess.DEVNULL,
                stdout=stdout,
                stderr=stderr,
                start_new_session=False,
                pass_fds=tuple(pass_fds),
            )
        except BaseException:
            for handle in handles:
                handle.close()
            raise
        finally:
            for fd in tuple(pass_fds) + tuple(parent_fds):
                if fd is None:
                    continue
                try:
                    os.close(fd)
                except OSError:
                    pass
        managed = ManagedProcess(name, proc, handles=handles)
        self.processes.append(managed)
        if tee_paths:
            try:
                managed.output = PairedOutputCapture(proc.stdout, tee_paths, emit_stdout,
                                                    managed.terminate, TERMINATION_GRACE_SECONDS)
            except BaseException:
                managed.terminate()
                managed.wait()
                raise
        return managed

    def run_foreground(self, name, command):
        managed = self.start_shell(name, command)
        return managed.wait()

    def close_all(self):
        self.terminate_all()
        error = None
        for managed in self.processes:
            try:
                managed.wait()
            except Exception as failure:
                error = error or failure
        if error is not None:
            raise error
