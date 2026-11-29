"""Bounded-pipe primitives and isolated subprocess trees for local tools."""

from __future__ import annotations

import os
import select
import signal
import subprocess
import sys
from collections.abc import Callable, Generator, Mapping, Sequence
from contextlib import closing, contextmanager
from time import sleep
from typing import IO

if sys.platform == "win32":
    import ctypes
    import msvcrt
    from ctypes import wintypes

    from app.windows_process import start_job_process

    _peek_pipe = ctypes.WinDLL("kernel32", use_last_error=True).PeekNamedPipe
    _peek_pipe.argtypes = [
        wintypes.HANDLE,
        wintypes.LPVOID,
        wintypes.DWORD,
        wintypes.LPDWORD,
        wintypes.LPDWORD,
        wintypes.LPDWORD,
    ]
    _peek_pipe.restype = wintypes.BOOL

    def read_available(descriptor: int, size: int) -> bytes:
        # Python 3.11 cannot set Windows pipes to nonblocking mode via os.set_blocking.
        available = wintypes.DWORD()
        handle = msvcrt.get_osfhandle(descriptor)
        if _peek_pipe(handle, None, 0, None, ctypes.byref(available), None):
            return os.read(descriptor, min(size, available.value)) if available.value else b""
        error = ctypes.get_last_error()
        if error in (109, 232):  # Writer closed the pipe.
            return b""
        raise ctypes.WinError(error)
else:

    def read_available(descriptor: int, size: int) -> bytes:
        try:
            return os.read(descriptor, size)
        except BlockingIOError:
            return b""


if sys.platform == "darwin":
    import ctypes
    import errno

    _PROC_PGRP_ONLY = 2
    _PROC_PIDT_SHORTBSDINFO = 13
    _PROC_FLAG_INEXIT = 4
    _SZOMB = 5
    _libproc = ctypes.CDLL("/usr/lib/libproc.dylib", use_errno=True)
    _list_pids = _libproc.proc_listpids
    _list_pids.argtypes = [ctypes.c_uint32, ctypes.c_uint32, ctypes.c_void_p, ctypes.c_int]
    _list_pids.restype = ctypes.c_int
    _pid_info = _libproc.proc_pidinfo
    _pid_info.argtypes = [
        ctypes.c_int,
        ctypes.c_int,
        ctypes.c_uint64,
        ctypes.c_void_p,
        ctypes.c_int,
    ]
    _pid_info.restype = ctypes.c_int

    class _ShortProcessInfo(ctypes.Structure):
        # Keep the full proc_bsdshortinfo layout even where fields are unused.
        _fields_ = [
            ("pid", ctypes.c_uint32),
            ("ppid", ctypes.c_uint32),
            ("pgid", ctypes.c_uint32),
            ("status", ctypes.c_uint32),
            ("name", ctypes.c_char * 16),
            ("flags", ctypes.c_uint32),
            ("remaining", ctypes.c_uint32 * 7),
        ]

    def _group_has_live_processes(group_id: int, *, include_exiting: bool = True) -> bool:
        capacity = 32
        while True:
            pids = (ctypes.c_int * capacity)()
            size = ctypes.sizeof(pids)
            ctypes.set_errno(0)
            length: int = _list_pids(_PROC_PGRP_ONLY, group_id, pids, size)
            error = ctypes.get_errno()
            if not length and error:
                raise OSError(error, "proc_listpids failed")
            if length < size:
                break
            capacity *= 2

        info = _ShortProcessInfo()
        for pid in pids[: length // ctypes.sizeof(ctypes.c_int)]:
            # A process moves to the zombie list before kernel cleanup is complete.
            # Include that list (arg=1) and then check for the final SZOMB state.
            received: int = _pid_info(
                pid, _PROC_PIDT_SHORTBSDINFO, 1, ctypes.byref(info), ctypes.sizeof(info)
            )
            if not received:
                error = ctypes.get_errno()
                if error == errno.ESRCH:  # No longer has a process entry.
                    continue
                raise OSError(error, "proc_pidinfo failed")
            # The enumerated PID may have been reused after its original process exited.
            if info.pgid != group_id or info.status == _SZOMB:
                continue
            if include_exiting or not info.flags & _PROC_FLAG_INEXIT:
                return True
        return False

elif sys.platform != "win32":

    def _group_has_live_processes(group_id: int) -> bool:
        expected_group = str(group_id).encode("ascii")
        for pid in os.listdir("/proc"):
            if not pid.isascii() or not pid.isdigit():
                continue
            try:
                with open(f"/proc/{pid}/stat", "rb") as status:
                    # The command name can contain ')' and spaces. State and
                    # group follow the last ')' and are separate fields.
                    fields = status.read().rpartition(b")")[2].split(maxsplit=18)
            except (FileNotFoundError, ProcessLookupError, PermissionError):
                continue
            if len(fields) < 18 or fields[2] != expected_group:
                continue
            # num_threads is field 20. A zombie group leader can have live threads.
            if fields[0] not in (b"Z", b"X") or int(fields[17]) > 1:
                return True
        return False


if sys.platform != "win32":

    def _terminate_posix_group(group_id: int) -> None:
        # The unreaped group leader reserves the group ID until this returns.
        while True:
            try:
                os.killpg(group_id, signal.SIGKILL)
            except ProcessLookupError:
                pass
            except PermissionError:
                # Darwin may reject a signal when the group only contains exiting
                # processes and zombies. Wait for their exit bookkeeping below.
                if sys.platform != "darwin" or _group_has_live_processes(
                    group_id, include_exiting=False
                ):
                    raise
            if not _group_has_live_processes(group_id):
                return
            sleep(0.01)


@contextmanager
def _start_process_group(
    start: Callable[[int], subprocess.Popen[bytes]],
) -> Generator[subprocess.Popen[bytes], None, None]:
    if sys.platform == "win32":
        with start_job_process(start) as process:
            yield process
    else:
        with start(0) as process:
            try:
                yield process
            finally:
                _terminate_posix_group(process.pid)


@contextmanager
def _watch_process_exit(
    process: subprocess.Popen[bytes],
) -> Generator[Callable[[], bool], None, None]:
    if sys.platform == "win32":
        yield lambda: process.poll() is not None
    elif sys.platform == "darwin":
        # Python 3.11 on macOS has no os.waitid. kqueue also observes exit
        # without reaping the process and releasing its PID for reuse.
        with closing(select.kqueue()) as queue:
            event = select.kevent(
                process.pid, filter=select.KQ_FILTER_PROC, fflags=select.KQ_NOTE_EXIT
            )
            try:
                queue.control([event], 0, 0)
            except ProcessLookupError:
                yield lambda: True
            else:
                yield lambda: bool(queue.control(None, 1, 0))
    else:
        flags = os.WEXITED | os.WNOHANG | os.WNOWAIT
        yield lambda: os.waitid(os.P_PID, process.pid, flags) is not None


@contextmanager
def process_tree(
    args: Sequence[str],
    *,
    stderr: int = subprocess.PIPE,
    env: Mapping[str, str] | None = None,
) -> Generator[tuple[subprocess.Popen[bytes], Callable[[], bool]], None, None]:
    """Yield a process with an exit observer that preserves its POSIX group ID.

    Exiting the context terminates the tree before closing pipes and reaping its leader.
    Callers must not poll/wait for a POSIX process while the context is active.
    """

    def start(creationflags: int) -> subprocess.Popen[bytes]:
        return subprocess.Popen(
            list(args),
            executable=args[0],
            stdin=subprocess.DEVNULL,
            stdout=subprocess.PIPE,
            stderr=stderr,
            env=env,
            shell=False,
            start_new_session=sys.platform != "win32",
            creationflags=creationflags,
        )

    with _start_process_group(start) as process, _watch_process_exit(process) as has_exited:
        yield process, has_exited


def output_descriptor(pipe: IO[bytes]) -> int:
    descriptor = pipe.fileno()
    if sys.platform != "win32":
        os.set_blocking(descriptor, False)
    return descriptor
