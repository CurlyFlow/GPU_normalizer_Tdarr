import ctypes
from collections import deque
import os
import threading
import time


class AsyncEncodeWriter:
    def __init__(self, handle, *, max_items, zero_copy=False, growable_zero_copy=False, buffer_bytes=0, pool_items=None, writev=False, writev_max_bytes=0, writev_max_items=0):
        self.handle = handle
        self.zero_copy = bool(zero_copy)
        self.growable_zero_copy = bool(growable_zero_copy and zero_copy)
        self.writev = bool(writev)
        self.writev_max_bytes = max(1, int(writev_max_bytes)) if self.writev else 0
        self.writev_max_items = max(1, int(writev_max_items)) if self.writev else 0
        self.writev_iov_max = 1024
        if self.writev and hasattr(os, 'sysconf'):
            try:
                self.writev_iov_max = max(1, int(os.sysconf('SC_IOV_MAX')))
            except (OSError, ValueError):
                self.writev_iov_max = 1024
        self.fd = None
        if self.writev:
            try:
                self.fd = handle.fileno()
            except (AttributeError, OSError):
                self.writev = False
        queue_items = max(1, int(max_items if self.growable_zero_copy else (pool_items if pool_items is not None else max_items)))
        self.condition = threading.Condition()
        self.queue = deque()
        self.free_buffers = deque()
        self.buffer_bytes = max(1, int(buffer_bytes)) if self.zero_copy else 0
        self.pool_limit = queue_items
        self.allocated_buffers = 0
        if self.zero_copy:
            if not self.growable_zero_copy:
                for _ in range(queue_items):
                    self.free_buffers.append(self._allocate_buffer(self.buffer_bytes))
        self.closed = False
        self.aborted = False
        self.error = None
        self.worker_write_time = 0.0
        self.close_wait_time = 0.0
        self.peak_queue = 0
        self.borrowed_writes = 0
        self.borrowed_bytes = 0
        self.cuda_event_writes = 0
        self.cuda_event_wait_time = 0.0
        self.thread = threading.Thread(target=self._worker, name='async encode writer')
        self.thread.start()

    def _require_open(self):
        if self.error is not None:
            raise self.error
        if self.closed:
            raise ValueError('async encode writer is closed')

    def _fail(self, exc):
        with self.condition:
            if self.error is None:
                self.error = exc
            self.closed = True
            self.condition.notify_all()

    def _enqueue(self, item):
        # Ownership transfers only after insertion; callers retain rejected items.
        with self.condition:
            self._require_open()
            while len(self.queue) >= self.pool_limit:
                self.condition.wait()
                self._require_open()
            self.queue.append(item)
            self.peak_queue = max(self.peak_queue, len(self.queue))
            self.condition.notify_all()

    def _take_item(self):
        with self.condition:
            while not self.queue and not self.closed:
                self.condition.wait()
            if self.aborted or self.error is not None or not self.queue:
                return None
            item = self.queue.popleft()
            self.condition.notify_all()
            return item

    def _release_items(self, items):
        for item in items:
            try:
                self._release_item(item)
            except BaseException as exc:
                self._fail(exc)

    def _is_borrowed_item(self, item):
        return isinstance(item, tuple) and len(item) == 3 and item[0] == 'borrowed'

    def _is_cuda_event_item(self, item):
        return isinstance(item, tuple) and len(item) == 6 and item[0] == 'cuda_event_borrowed'

    def _allocate_buffer(self, size):
        buf = bytearray(max(self.buffer_bytes, int(size)))
        ptr = ctypes.addressof(ctypes.c_char.from_buffer(buf))
        self.allocated_buffers += 1
        return buf, ptr

    def _release_item(self, item):
        if self._is_cuda_event_item(item):
            _, cuda, context, event, _, release = item
            try:
                self._destroy_cuda_event(cuda, context, event)
            finally:
                release()
        elif self._is_borrowed_item(item):
            item[2]()
        elif self.zero_copy:
            self.release_buffer(item[0])

    def _item_payload(self, item):
        if self._is_borrowed_item(item):
            return item[1]
        if self.zero_copy:
            buf_info, size = item
            return memoryview(buf_info[0])[:size]
        return memoryview(item)

    def _writev_all(self, payloads):
        views = [payload for payload in payloads if len(payload) > 0]
        while views:
            wrote = os.writev(self.fd, views[:self.writev_iov_max])
            if wrote <= 0:
                raise BrokenPipeError('encode pipe writev wrote no bytes')
            remaining = wrote
            while views and remaining >= len(views[0]):
                remaining -= len(views[0])
                views.pop(0)
            if views and remaining > 0:
                views[0] = views[0][remaining:]

    def _writev_batch(self, first_item):
        batch = [first_item]
        batch_bytes, batch_items = self._item_size(first_item), 1
        with self.condition:
            while (self.queue and not self.aborted and batch_items < self.writev_max_items
                   and batch_bytes < self.writev_max_bytes):
                if self._is_cuda_event_item(self.queue[0]):
                    break
                item = self.queue.popleft()
                batch.append(item)
                batch_bytes += self._item_size(item)
                batch_items += 1
            self.condition.notify_all()
        try:
            t0 = time.perf_counter()
            self._writev_all([self._item_payload(item) for item in batch])
            self.worker_write_time += time.perf_counter() - t0
        except BaseException as exc:
            self._fail(exc)
            raise
        finally:
            self._release_items(batch)

    def _item_size(self, item):
        if self._is_cuda_event_item(item):
            return len(item[4])
        if self._is_borrowed_item(item):
            return len(item[1])
        if self.zero_copy:
            return int(item[1])
        return len(item)

    def _push_cuda_context(self, cuda, context):
        if context is None or not getattr(context, 'value', None):
            return False
        if not getattr(cuda, '_has_ctx_push_api', False):
            raise RuntimeError('CUDA context push API unavailable for event writer')
        rc = cuda.cuCtxPushCurrent_v2(context)
        if rc != 0:
            raise RuntimeError(f'cuCtxPushCurrent(event writer) failed: CUDA error {rc}')
        return True

    def _pop_cuda_context(self, cuda):
        popped = ctypes.c_void_p()
        rc = cuda.cuCtxPopCurrent_v2(ctypes.byref(popped))
        if rc != 0:
            raise RuntimeError(f'cuCtxPopCurrent(event writer) failed: CUDA error {rc}')

    def _destroy_cuda_event(self, cuda, context, event):
        if event is None or not getattr(event, 'value', None):
            return
        pushed = False
        try:
            pushed = self._push_cuda_context(cuda, context)
            try:
                rc = cuda.cuEventSynchronize(event)
                if rc != 0:
                    raise RuntimeError(f'cuEventSynchronize(event discard) failed: CUDA error {rc}')
            finally:
                cuda.cuEventDestroy_v2(event)
                event.value = None
        finally:
            if pushed:
                self._pop_cuda_context(cuda)

    def _write_cuda_event_item(self, item):
        _, cuda, context, event, payload, release = item
        pushed = False
        try:
            pushed = self._push_cuda_context(cuda, context)
            wait_t0 = time.perf_counter()
            rc = cuda.cuEventSynchronize(event)
            self.cuda_event_wait_time += time.perf_counter() - wait_t0
            if rc != 0:
                raise RuntimeError(f'cuEventSynchronize(event writer) failed: CUDA error {rc}')
            t0 = time.perf_counter()
            self.handle.write(payload)
            self.worker_write_time += time.perf_counter() - t0
            self.cuda_event_writes += 1
        except BaseException as exc:
            self._fail(exc)
            raise
        finally:
            try:
                if event is not None and getattr(event, 'value', None):
                    cuda.cuEventDestroy_v2(event)
                    event.value = None
            finally:
                try:
                    if pushed:
                        self._pop_cuda_context(cuda)
                finally:
                    release()

    def _write_item(self, item):
        if self._is_cuda_event_item(item):
            self._write_cuda_event_item(item)
            return
        try:
            t0 = time.perf_counter()
            self.handle.write(self._item_payload(item))
            self.worker_write_time += time.perf_counter() - t0
        except BaseException as exc:
            self._fail(exc)
            raise
        finally:
            self._release_items([item])

    def _worker(self):
        try:
            while True:
                item = self._take_item()
                if item is None:
                    return
                if self.writev and not self._is_cuda_event_item(item):
                    self._writev_batch(item)
                else:
                    self._write_item(item)
        except BaseException as exc:
            self._fail(exc)
        finally:
            with self.condition:
                pending = list(self.queue)
                self.queue.clear()
                self.closed = True
                self.condition.notify_all()
            self._release_items(pending)

    def acquire_buffer(self, size):
        if not self.zero_copy:
            raise RuntimeError('async encode writer is not in zero-copy mode')
        with self.condition:
            self._require_open()
            while not self.free_buffers:
                if self.growable_zero_copy and self.allocated_buffers < self.pool_limit:
                    return self._allocate_buffer(size)
                self.condition.wait()
                self._require_open()
            buf_info = self.free_buffers.popleft()
        if len(buf_info[0]) < size:
            self.release_buffer(buf_info)
            raise RuntimeError(f'zero-copy encode buffer too small: have={len(buf_info[0])} need={size}')
        return buf_info

    def release_buffer(self, buf_info):
        if self.zero_copy and buf_info is not None:
            with self.condition:
                self.free_buffers.append(buf_info)
                self.condition.notify_all()

    def write_acquired(self, buf_info, size):
        self._enqueue((buf_info, size))

    def write_borrowed(self, data, release):
        view = memoryview(data)
        self._enqueue(('borrowed', view, release))
        self.borrowed_writes += 1
        self.borrowed_bytes += len(view)

    def write_cuda_event_borrowed(self, cuda, context, event, data, release):
        view = memoryview(data)
        self._enqueue(('cuda_event_borrowed', cuda, context, event, view, release))
        self.borrowed_writes += 1
        self.borrowed_bytes += len(view)

    def write(self, data):
        payload = bytes(data)
        self._enqueue(payload)

    def close(self):
        with self.condition:
            self.closed = True
            self.condition.notify_all()
        t0 = time.perf_counter()
        self.thread.join()
        self.close_wait_time += time.perf_counter() - t0
        try:
            self.handle.close()
        except BrokenPipeError:
            pass
        if self.error is not None:
            raise self.error

    def abort(self):
        with self.condition:
            self.aborted = True
            self.closed = True
            self.condition.notify_all()
        try:
            self.handle.close()
        except BrokenPipeError:
            pass
        finally:
            # The stream owner stops the encoder first. Never free borrowed CUDA
            # storage while this writer can still access it.
            self.thread.join()
