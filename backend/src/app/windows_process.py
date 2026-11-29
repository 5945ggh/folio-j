"""Windows Job Objects for the launcher and independent local tools."""

from __future__ import annotations

import ctypes
import subprocess
import sys
from collections.abc import Callable, Generator
from contextlib import closing, contextmanager
from ctypes import wintypes
from time import sleep


class _BasicLimits(ctypes.Structure):
    _fields_ = [
        ("PerProcessUserTimeLimit", ctypes.c_int64),
        ("PerJobUserTimeLimit", ctypes.c_int64),
        ("LimitFlags", wintypes.DWORD),
        ("MinimumWorkingSetSize", ctypes.c_size_t),
        ("MaximumWorkingSetSize", ctypes.c_size_t),
        ("ActiveProcessLimit", wintypes.DWORD),
        ("Affinity", ctypes.c_size_t),
        ("PriorityClass", wintypes.DWORD),
        ("SchedulingClass", wintypes.DWORD),
    ]


class _IoCounters(ctypes.Structure):
    _fields_ = [
        (name, ctypes.c_uint64)
        for name in (
            "ReadOperationCount",
            "WriteOperationCount",
            "OtherOperationCount",
            "ReadTransferCount",
            "WriteTransferCount",
            "OtherTransferCount",
        )
    ]


class _ExtendedLimits(ctypes.Structure):
    _fields_ = [
        ("BasicLimitInformation", _BasicLimits),
        ("IoInfo", _IoCounters),
        ("ProcessMemoryLimit", ctypes.c_size_t),
        ("JobMemoryLimit", ctypes.c_size_t),
        ("PeakProcessMemoryUsed", ctypes.c_size_t),
        ("PeakJobMemoryUsed", ctypes.c_size_t),
    ]


if sys.platform == "win32":
    _CREATE_SUSPENDED = 0x00000004
    _JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION = 1
    _JOB_OBJECT_EXTENDED_LIMIT_INFORMATION = 9
    _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE = 0x2000
    _PROCESS_SET_QUOTA_AND_TERMINATE = 0x0101
    _TH32CS_SNAPTHREAD = 0x00000004
    _THREAD_SUSPEND_RESUME = 0x0002
    _INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value
    _RESUME_FAILED = 0xFFFFFFFF

    class _BasicAccounting(ctypes.Structure):
        _fields_ = [
            ("TotalUserTime", ctypes.c_int64),
            ("TotalKernelTime", ctypes.c_int64),
            ("ThisPeriodTotalUserTime", ctypes.c_int64),
            ("ThisPeriodTotalKernelTime", ctypes.c_int64),
            ("TotalPageFaultCount", wintypes.DWORD),
            ("TotalProcesses", wintypes.DWORD),
            ("ActiveProcesses", wintypes.DWORD),
            ("TotalTerminatedProcesses", wintypes.DWORD),
        ]

    class _ThreadEntry(ctypes.Structure):
        _fields_ = [
            ("dwSize", wintypes.DWORD),
            ("cntUsage", wintypes.DWORD),
            ("th32ThreadID", wintypes.DWORD),
            ("th32OwnerProcessID", wintypes.DWORD),
            ("tpBasePri", wintypes.LONG),
            ("tpDeltaPri", wintypes.LONG),
            ("dwFlags", wintypes.DWORD),
        ]

    _kernel = ctypes.WinDLL("kernel32", use_last_error=True)
    _kernel.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
    _kernel.CreateJobObjectW.restype = wintypes.HANDLE
    _kernel.SetInformationJobObject.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
    ]
    _kernel.SetInformationJobObject.restype = wintypes.BOOL
    _kernel.QueryInformationJobObject.argtypes = [
        wintypes.HANDLE,
        ctypes.c_int,
        ctypes.c_void_p,
        wintypes.DWORD,
        wintypes.LPDWORD,
    ]
    _kernel.QueryInformationJobObject.restype = wintypes.BOOL
    _kernel.TerminateJobObject.argtypes = [wintypes.HANDLE, wintypes.UINT]
    _kernel.TerminateJobObject.restype = wintypes.BOOL
    _kernel.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
    _kernel.AssignProcessToJobObject.restype = wintypes.BOOL
    _kernel.GetCurrentProcess.argtypes = []
    _kernel.GetCurrentProcess.restype = wintypes.HANDLE
    _kernel.CloseHandle.argtypes = [wintypes.HANDLE]
    _kernel.CloseHandle.restype = wintypes.BOOL
    _kernel.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _kernel.OpenProcess.restype = wintypes.HANDLE
    _kernel.CreateToolhelp32Snapshot.argtypes = [wintypes.DWORD, wintypes.DWORD]
    _kernel.CreateToolhelp32Snapshot.restype = wintypes.HANDLE
    _kernel.Thread32First.argtypes = [wintypes.HANDLE, ctypes.POINTER(_ThreadEntry)]
    _kernel.Thread32First.restype = wintypes.BOOL
    _kernel.Thread32Next.argtypes = [wintypes.HANDLE, ctypes.POINTER(_ThreadEntry)]
    _kernel.Thread32Next.restype = wintypes.BOOL
    _kernel.OpenThread.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    _kernel.OpenThread.restype = wintypes.HANDLE
    _kernel.ResumeThread.argtypes = [wintypes.HANDLE]
    _kernel.ResumeThread.restype = wintypes.DWORD

    class _Job:
        def __init__(self) -> None:
            handle: int | None = _kernel.CreateJobObjectW(None, None)
            if not handle:
                raise ctypes.WinError(ctypes.get_last_error())
            self.handle = handle
            limits = _ExtendedLimits()
            limits.BasicLimitInformation.LimitFlags = _JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
            if not _kernel.SetInformationJobObject(
                handle,
                _JOB_OBJECT_EXTENDED_LIMIT_INFORMATION,
                ctypes.byref(limits),
                ctypes.sizeof(limits),
            ):
                failure = ctypes.WinError(ctypes.get_last_error())
                self.close()
                raise failure

        def assign(self, process_handle: int) -> None:
            if not _kernel.AssignProcessToJobObject(self.handle, process_handle):
                raise ctypes.WinError(ctypes.get_last_error())

        def terminate_and_wait(self) -> None:
            if not _kernel.TerminateJobObject(self.handle, 1):
                raise ctypes.WinError(ctypes.get_last_error())
            accounting = _BasicAccounting()
            while True:
                if not _kernel.QueryInformationJobObject(
                    self.handle,
                    _JOB_OBJECT_BASIC_ACCOUNTING_INFORMATION,
                    ctypes.byref(accounting),
                    ctypes.sizeof(accounting),
                    None,
                ):
                    raise ctypes.WinError(ctypes.get_last_error())
                if not accounting.ActiveProcesses:
                    return
                sleep(0.01)

        def close(self) -> None:
            if self.handle:
                _kernel.CloseHandle(self.handle)
                self.handle = 0

    def _assign_suspended(job: _Job, pid: int) -> None:
        handle: int | None = _kernel.OpenProcess(_PROCESS_SET_QUOTA_AND_TERMINATE, False, pid)
        if not handle:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            job.assign(handle)
        finally:
            _kernel.CloseHandle(handle)

    def _resume_suspended(pid: int) -> None:
        # Popen closes the primary thread handle. Find the only thread in the
        # suspended process using the Win32 thread inventory.
        snapshot: int | None = _kernel.CreateToolhelp32Snapshot(_TH32CS_SNAPTHREAD, 0)
        if not snapshot or snapshot == _INVALID_HANDLE_VALUE:
            raise ctypes.WinError(ctypes.get_last_error())
        try:
            entry = _ThreadEntry()
            entry.dwSize = ctypes.sizeof(entry)
            found = _kernel.Thread32First(snapshot, ctypes.byref(entry))
            while found and entry.th32OwnerProcessID != pid:
                found = _kernel.Thread32Next(snapshot, ctypes.byref(entry))
            if not found:
                raise ctypes.WinError(ctypes.get_last_error())
            thread: int | None = _kernel.OpenThread(
                _THREAD_SUSPEND_RESUME, False, entry.th32ThreadID
            )
            if not thread:
                raise ctypes.WinError(ctypes.get_last_error())
            try:
                if _kernel.ResumeThread(thread) == _RESUME_FAILED:
                    raise ctypes.WinError(ctypes.get_last_error())
            finally:
                _kernel.CloseHandle(thread)
        finally:
            _kernel.CloseHandle(snapshot)

    @contextmanager
    def start_job_process(
        start: Callable[[int], subprocess.Popen[bytes]],
    ) -> Generator[subprocess.Popen[bytes], None, None]:
        """Assign the suspended process before it can create descendants."""
        with closing(_Job()) as job:
            with start(subprocess.CREATE_NO_WINDOW | _CREATE_SUSPENDED) as process:
                try:
                    _assign_suspended(job, process.pid)
                except BaseException:
                    process.kill()
                    raise
                try:
                    _resume_suspended(process.pid)
                    yield process
                finally:
                    # Complete tree termination before Popen reaps the direct child.
                    try:
                        job.terminate_and_wait()
                    finally:
                        job.close()


def contain_process_tree() -> None:
    """Join the launcher job before spawning and retain it until launcher exit."""
    if sys.platform != "win32":
        raise OSError("Windows Job Objects require Windows")
    else:
        job = _Job()
        try:
            job.assign(_kernel.GetCurrentProcess())
        except BaseException:
            job.close()
            raise
        # The non-inheritable handle deliberately remains open. Windows closes
        # it on normal or forced process exit, terminating remaining descendants.
