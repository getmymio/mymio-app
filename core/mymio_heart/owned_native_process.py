"""An owned Windows child cannot retain GPU models after its parent exits.

Windows Job Objects use JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE. The child starts
suspended, is assigned to the job, then its own initial thread is resumed.
No user process is enumerated for termination, and assignment failures fail
closed before native model code can run.
"""
from __future__ import annotations

import os
import subprocess


class WindowsChildJob:
    def __init__(self):
        import ctypes
        from ctypes import wintypes
        self.api = ctypes.WinDLL('kernel32', use_last_error=True)
        self.ctypes, self.types = ctypes, wintypes
        size_t = ctypes.c_size_t
        class Basic(ctypes.Structure):
            _fields_ = [('process_time', ctypes.c_longlong), ('job_time', ctypes.c_longlong),
                ('flags', wintypes.DWORD), ('minimum_working_set', size_t), ('maximum_working_set', size_t),
                ('active_process_limit', wintypes.DWORD), ('affinity', size_t),
                ('priority_class', wintypes.DWORD), ('scheduling_class', wintypes.DWORD)]
        class Counters(ctypes.Structure):
            _fields_ = [(name, ctypes.c_ulonglong) for name in ('read_ops', 'write_ops', 'other_ops', 'read_bytes', 'write_bytes', 'other_bytes')]
        class Limits(ctypes.Structure):
            _fields_ = [('basic', Basic), ('io', Counters), ('process_memory', size_t), ('job_memory', size_t),
                ('peak_process_memory', size_t), ('peak_job_memory', size_t)]
        self.api.CreateJobObjectW.argtypes = [ctypes.c_void_p, wintypes.LPCWSTR]
        self.api.CreateJobObjectW.restype = wintypes.HANDLE
        self.api.SetInformationJobObject.argtypes = [wintypes.HANDLE, ctypes.c_int, ctypes.c_void_p, wintypes.DWORD]
        self.api.SetInformationJobObject.restype = wintypes.BOOL
        self.api.AssignProcessToJobObject.argtypes = [wintypes.HANDLE, wintypes.HANDLE]
        self.api.AssignProcessToJobObject.restype = wintypes.BOOL
        self.api.CloseHandle.argtypes = [wintypes.HANDLE]
        self.api.CloseHandle.restype = wintypes.BOOL
        self.handle = self.api.CreateJobObjectW(None, None)
        if not self.handle:
            raise OSError('Could not create the owned native-worker job.')
        limits = Limits()
        limits.basic.flags = 0x00002000  # JOB_OBJECT_LIMIT_KILL_ON_JOB_CLOSE
        if not self.api.SetInformationJobObject(self.handle, 9, ctypes.byref(limits), ctypes.sizeof(limits)):
            self.close()
            raise OSError('Could not configure native-worker parent-exit cleanup.')

    def attach_and_resume(self, child):
        c, t, api = self.ctypes, self.types, self.api
        if not api.AssignProcessToJobObject(self.handle, t.HANDLE(int(child._handle))):
            raise OSError('Could not assign the suspended native worker to its owned job.')
        class ThreadEntry(c.Structure):
            _fields_ = [('size', t.DWORD), ('usage', t.DWORD), ('thread_id', t.DWORD),
                ('owner_pid', t.DWORD), ('base_priority', t.LONG), ('delta_priority', t.LONG), ('flags', t.DWORD)]
        api.CreateToolhelp32Snapshot.argtypes = [t.DWORD, t.DWORD]
        api.CreateToolhelp32Snapshot.restype = t.HANDLE
        api.Thread32First.argtypes = [t.HANDLE, c.POINTER(ThreadEntry)]
        api.Thread32First.restype = t.BOOL
        api.Thread32Next.argtypes = [t.HANDLE, c.POINTER(ThreadEntry)]
        api.Thread32Next.restype = t.BOOL
        api.OpenThread.argtypes = [t.DWORD, t.BOOL, t.DWORD]
        api.OpenThread.restype = t.HANDLE
        api.ResumeThread.argtypes = [t.HANDLE]
        api.ResumeThread.restype = t.DWORD
        snapshot = api.CreateToolhelp32Snapshot(0x00000004, 0)  # TH32CS_SNAPTHREAD
        if not snapshot or snapshot == c.c_void_p(-1).value:
            raise OSError('Could not inspect the suspended worker initial thread.')
        resumed = False
        try:
            entry = ThreadEntry()
            entry.size = c.sizeof(entry)
            found = api.Thread32First(snapshot, c.byref(entry))
            while found:
                if entry.owner_pid == child.pid:
                    thread = api.OpenThread(0x0002, False, entry.thread_id)  # THREAD_SUSPEND_RESUME
                    if not thread:
                        raise OSError('Could not open the owned worker initial thread.')
                    try:
                        previous = api.ResumeThread(thread)
                        if previous == 0xFFFFFFFF:
                            raise OSError('Could not resume the owned worker initial thread.')
                        resumed = True
                        break
                    finally:
                        api.CloseHandle(thread)
                found = api.Thread32Next(snapshot, c.byref(entry))
            if not resumed:
                raise OSError('The owned worker initial thread was not found.')
        finally:
            api.CloseHandle(snapshot)

    def close(self):
        handle, self.handle = getattr(self, 'handle', None), None
        if handle:
            self.api.CloseHandle(handle)

    def __del__(self):
        try:
            self.close()
        except Exception:
            pass


def spawn_owned(command, **kwargs):
    """Return (Popen, job). Keep the job alive for the complete child lifetime."""
    if os.name != 'nt':
        # The optional native distribution is Windows-only. Non-Windows tests
        # can still exercise the protocol and normal owned stop path.
        return subprocess.Popen(command, **kwargs), None
    job, child = WindowsChildJob(), None
    kwargs['creationflags'] = kwargs.get('creationflags', 0) | subprocess.CREATE_NO_WINDOW | 0x00000004  # CREATE_SUSPENDED
    try:
        child = subprocess.Popen(command, **kwargs)
        job.attach_and_resume(child)
        return child, job
    except BaseException:
        # Job close kills an assigned child. If assignment itself failed,
        # terminate exactly our still-suspended Popen handle as well.
        job.close()
        if child is not None and child.poll() is None:
            child.kill()
            child.wait(timeout=3)
        raise
