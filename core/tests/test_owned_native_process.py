"""Owned child lifetime tests use tiny Python processes, never neural models."""
import json
import os
from pathlib import Path
import subprocess
import sys
import time
from types import SimpleNamespace

import pytest

from mymio_heart import owned_native_process as owned


def test_job_assignment_failure_kills_only_the_still_suspended_owned_child(monkeypatch):
    events = []
    class Job:
        def attach_and_resume(self, child):
            events.append('attach')
            raise OSError('fixture assignment failed')
        def close(self): events.append('job-close')
    class Child:
        def poll(self): return None
        def kill(self): events.append('owned-child-kill')
        def wait(self, timeout): events.append('owned-child-joined')
    monkeypatch.setattr(owned, 'os', SimpleNamespace(name='nt'))
    monkeypatch.setattr(owned, 'WindowsChildJob', Job)
    calls = []
    monkeypatch.setattr(owned.subprocess, 'Popen', lambda command, **kwargs: calls.append(kwargs) or Child())
    monkeypatch.setattr(owned.subprocess, 'CREATE_NO_WINDOW', 0x08000000, raising=False)
    with pytest.raises(OSError, match='assignment failed'):
        owned.spawn_owned(['our-owned-fixture'])
    assert events == ['attach', 'job-close', 'owned-child-kill', 'owned-child-joined']
    assert calls[0]['creationflags'] & 0x00000004  # CREATE_SUSPENDED


@pytest.mark.skipif(os.name != 'nt', reason='The optional native package and Job Object guard are Windows-only.')
def test_actual_windows_job_reaps_owned_child_when_python_parent_is_terminated(tmp_path):
    import ctypes
    from ctypes import wintypes
    child_file = tmp_path/'owned-child.py'
    child_file.write_text('import time\nwhile True: time.sleep(1)\n', 'utf-8')
    receipt = tmp_path/'owned-child.json'
    parent_file = tmp_path/'owned-parent.py'
    parent_file.write_text('''import json,sys,time
from pathlib import Path
from mymio_heart.owned_native_process import spawn_owned
child,job=spawn_owned([sys.executable,'-X','utf8',sys.argv[1]],stdin=-3,stdout=-3,stderr=-3)
Path(sys.argv[2]).write_text(json.dumps({'pid':child.pid}),'utf-8')
while True: time.sleep(1)
''', 'utf-8')
    env = {**os.environ, 'PYTHONPATH': str(Path(__file__).resolve().parents[1]), 'PYTHONUTF8': '1'}
    parent = subprocess.Popen([sys.executable, '-X', 'utf8', str(parent_file), str(child_file), str(receipt)],
        stdin=subprocess.DEVNULL, stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL, env=env,
        creationflags=subprocess.CREATE_NO_WINDOW)
    api = ctypes.WinDLL('kernel32', use_last_error=True)
    api.OpenProcess.argtypes = [wintypes.DWORD, wintypes.BOOL, wintypes.DWORD]
    api.OpenProcess.restype = wintypes.HANDLE
    api.WaitForSingleObject.argtypes = [wintypes.HANDLE, wintypes.DWORD]
    api.WaitForSingleObject.restype = wintypes.DWORD
    api.TerminateProcess.argtypes = [wintypes.HANDLE, wintypes.UINT]
    api.CloseHandle.argtypes = [wintypes.HANDLE]
    handle = None
    try:
        deadline = time.monotonic()+8
        while not receipt.exists() and parent.poll() is None and time.monotonic() < deadline:
            time.sleep(.02)
        assert receipt.exists(), 'The owned child did not finish its job-object handshake.'
        identifier = json.loads(receipt.read_text('utf-8'))['pid']
        # Hold the process handle before terminating its parent: cleanup never
        # targets a later process which happens to reuse the same numeric PID.
        handle = api.OpenProcess(0x00100000 | 0x0001, False, identifier)
        assert handle and api.WaitForSingleObject(handle, 0) == 258  # WAIT_TIMEOUT: child is alive
        parent.terminate()
        parent.wait(timeout=3)
        assert api.WaitForSingleObject(handle, 5000) == 0, 'Parent exit left an owned native child alive.'
    finally:
        if parent.poll() is None:
            parent.kill()
            parent.wait(timeout=3)
        if handle:
            if api.WaitForSingleObject(handle, 0) == 258:
                api.TerminateProcess(handle, 1)
                api.WaitForSingleObject(handle, 3000)
            api.CloseHandle(handle)
