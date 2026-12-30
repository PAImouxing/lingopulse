"""Zero-dependency Win32 process-tree CPU%, RSS, threads, handles & GPU VRAM sampler.

Strictly follows measurement discipline:
- Uses Win32 kernel32/psapi ctypes (NO psutil required).
- When a metric cannot be read, returns None with an explicit reason string —
  NEVER substitutes 0 or -1 into numeric averages!
"""
from __future__ import annotations

import ctypes
import os
import subprocess
import time
from ctypes import wintypes as wt
from typing import Any

_KERNEL = ctypes.WinDLL("kernel32", use_last_error=True)
_PSAPI = ctypes.WinDLL("psapi", use_last_error=True)

PROCESS_QUERY_LIMITED_INFORMATION = 0x1000
TH32CS_SNAPPROCESS = 0x00000002
INVALID_HANDLE_VALUE = ctypes.c_void_p(-1).value


class PROCESSENTRY32W(ctypes.Structure):
    _fields_ = [
        ("dwSize", wt.DWORD),
        ("cntUsage", wt.DWORD),
        ("th32ProcessID", wt.DWORD),
        ("th32DefaultHeapID", ctypes.c_size_t),
        ("th32ModuleID", wt.DWORD),
        ("cntThreads", wt.DWORD),
        ("th32ParentProcessID", wt.DWORD),
        ("pcPriClassBase", ctypes.c_long),
        ("dwFlags", wt.DWORD),
        ("szExeFile", wt.WCHAR * 260),
    ]


class FILETIME(ctypes.Structure):
    _fields_ = [("dwLowDateTime", wt.DWORD), ("dwHighDateTime", wt.DWORD)]


class PROCESS_MEMORY_COUNTERS(ctypes.Structure):
    _fields_ = [
        ("cb", wt.DWORD),
        ("PageFaultCount", wt.DWORD),
        ("PeakWorkingSetSize", ctypes.c_size_t),
        ("WorkingSetSize", ctypes.c_size_t),
        ("QuotaPeakPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPagedPoolUsage", ctypes.c_size_t),
        ("QuotaPeakNonPagedPoolUsage", ctypes.c_size_t),
        ("QuotaNonPagedPoolUsage", ctypes.c_size_t),
        ("PagefileUsage", ctypes.c_size_t),
        ("PeakPagefileUsage", ctypes.c_size_t),
    ]


def _ft_to_100ns(ft: FILETIME) -> int:
    return (int(ft.dwHighDateTime) << 32) | int(ft.dwLowDateTime)


def get_process_tree_pids(root_pid: int) -> tuple[list[int], dict[int, tuple[str, int]]]:
    """Return all PIDs in tree rooted at root_pid (inclusive), plus {pid: (exe_name, threads)}."""
    snap = _KERNEL.CreateToolhelp32Snapshot(TH32CS_SNAPPROCESS, 0)
    if snap == INVALID_HANDLE_VALUE or not snap:
        return [root_pid], {}
    children_map: dict[int, list[int]] = {}
    info: dict[int, tuple[str, int]] = {}
    try:
        pe = PROCESSENTRY32W()
        pe.dwSize = ctypes.sizeof(PROCESSENTRY32W)
        ok = _KERNEL.Process32FirstW(snap, ctypes.byref(pe))
        while ok:
            pid = int(pe.th32ProcessID)
            ppid = int(pe.th32ParentProcessID)
            info[pid] = (pe.szExeFile, int(pe.cntThreads))
            children_map.setdefault(ppid, []).append(pid)
            ok = _KERNEL.Process32NextW(snap, ctypes.byref(pe))
    finally:
        _KERNEL.CloseHandle(snap)

    seen: set[int] = set()
    stack = [root_pid]
    result: list[int] = []
    while stack:
        p = stack.pop()
        if p in seen:
            continue
        seen.add(p)
        result.append(p)
        stack.extend(children_map.get(p, ()))
    return result, info


def _query_pid_stats(pid: int) -> tuple[int | None, int | None, int | None]:
    """Return (cpu_100ns, rss_bytes, handle_count) for a single PID; None on failure."""
    h = _KERNEL.OpenProcess(PROCESS_QUERY_LIMITED_INFORMATION, False, pid)
    if not h:
        return None, None, None
    try:
        c_ft, e_ft, k_ft, u_ft = FILETIME(), FILETIME(), FILETIME(), FILETIME()
        cpu_100ns: int | None = None
        if _KERNEL.GetProcessTimes(h, ctypes.byref(c_ft), ctypes.byref(e_ft), ctypes.byref(k_ft), ctypes.byref(u_ft)):
            cpu_100ns = _ft_to_100ns(k_ft) + _ft_to_100ns(u_ft)

        pmc = PROCESS_MEMORY_COUNTERS()
        pmc.cb = ctypes.sizeof(PROCESS_MEMORY_COUNTERS)
        rss_bytes: int | None = None
        if _PSAPI.GetProcessMemoryInfo(h, ctypes.byref(pmc), pmc.cb):
            rss_bytes = int(pmc.WorkingSetSize)

        hc = wt.DWORD(0)
        handles: int | None = None
        if _KERNEL.GetProcessHandleCount(h, ctypes.byref(hc)):
            handles = int(hc.value)
        return cpu_100ns, rss_bytes, handles
    finally:
        _KERNEL.CloseHandle(h)


def query_gpu_metrics() -> dict[str, Any]:
    """Query system-wide VRAM used (MB) and GPU utilization (%) via nvidia-smi."""
    try:
        out = subprocess.check_output(
            ["nvidia-smi", "--query-gpu=memory.used,memory.total,utilization.gpu", "--format=csv,noheader,nounits"],
            creationflags=subprocess.CREATE_NO_WINDOW,
            timeout=3,
        ).decode("utf-8", errors="replace").strip().splitlines()[0]
        used, total, util = [int(x.strip()) for x in out.split(",")]
        return {"vram_used_mb": used, "vram_total_mb": total, "gpu_util_pct": util, "gpu_unavailable_reason": None}
    except Exception as exc:
        return {"vram_used_mb": None, "vram_total_mb": None, "gpu_util_pct": None, "gpu_unavailable_reason": type(exc).__name__}


class Win32ProcessTreeSampler:
    """Stateful sampler reporting delta CPU% (normalized to 100% = full machine) and process-tree RSS."""

    def __init__(self, root_pid: int | None = None) -> None:
        self.root_pid = root_pid if root_pid is not None else os.getpid()
        self.ncpu = max(1, os.cpu_count() or 1)
        self._prev_wall_ns: int | None = None
        self._prev_cpu_100ns: dict[int, int] = {}
        # Prime baseline sample
        self.sample(include_gpu=False)

    def sample(self, include_gpu: bool = True) -> dict[str, Any]:
        now_ns = time.perf_counter_ns()
        pids, info = get_process_tree_pids(self.root_pid)
        cur_cpu: dict[int, int] = {}
        rss_total_bytes = 0
        rss_ok = False
        threads_total = 0
        handles_total = 0
        handles_ok = False
        per_proc: list[dict[str, Any]] = []
        delta_cpu_100ns = 0
        cpu_valid = self._prev_wall_ns is not None

        for pid in pids:
            cpu_100ns, rss_b, hcnt = _query_pid_stats(pid)
            exe, tcnt = info.get(pid, ("", 0))
            threads_total += tcnt
            if rss_b is not None:
                rss_total_bytes += rss_b
                rss_ok = True
            if hcnt is not None:
                handles_total += hcnt
                handles_ok = True
            if cpu_100ns is not None:
                cur_cpu[pid] = cpu_100ns
                if pid in self._prev_cpu_100ns:
                    d = cpu_100ns - self._prev_cpu_100ns[pid]
                    if d > 0:
                        delta_cpu_100ns += d
                elif cpu_valid:
                    # Newly spawned child process: count its CPU time accumulated since creation
                    delta_cpu_100ns += cpu_100ns
            per_proc.append({
                "pid": pid,
                "exe": exe,
                "rss_mb": round(rss_b / (1024 * 1024), 2) if rss_b is not None else None,
                "threads": tcnt,
            })

        cpu_pct_machine: float | None = None
        cpu_pct_single_core: float | None = None
        if cpu_valid and self._prev_wall_ns is not None:
            dt_s = (now_ns - self._prev_wall_ns) / 1_000_000_000.0
            if dt_s >= 0.05:
                cpu_s = delta_cpu_100ns / 10_000_000.0
                cpu_pct_single_core = round((cpu_s / dt_s) * 100.0, 2)
                cpu_pct_machine = round((cpu_s / (dt_s * self.ncpu)) * 100.0, 2)

        self._prev_wall_ns = now_ns
        self._prev_cpu_100ns = cur_cpu

        res: dict[str, Any] = {
            "ts_wall": round(time.time(), 3),
            "root_pid": self.root_pid,
            "tree_pids": pids,
            "tree_count": len(pids),
            "cpu_pct_machine": cpu_pct_machine,
            "cpu_pct_one_core": cpu_pct_single_core,
            "cpu_unavailable_reason": None if cpu_pct_machine is not None else "warming_or_short_interval",
            "rss_mb": round(rss_total_bytes / (1024 * 1024), 2) if rss_ok else None,
            "rss_unavailable_reason": None if rss_ok else "open_process_failed",
            "threads": threads_total,
            "handles": handles_total if handles_ok else None,
            "per_proc": per_proc,
        }
        if include_gpu:
            res.update(query_gpu_metrics())
        return res
