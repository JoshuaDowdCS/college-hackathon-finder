"""Read included Codex usage without opening a thread or starting a model turn."""

import json
import os
import selectors
import subprocess
import time
from dataclasses import dataclass


@dataclass(frozen=True)
class QuotaReading:
    result: dict
    received_at: float


def read_rate_limits(executable, timeout=15):
    deadline = time.monotonic() + timeout
    with subprocess.Popen(
        [executable, "app-server", "--listen", "stdio://"],
        stdin=subprocess.PIPE,
        stdout=subprocess.PIPE,
        stderr=subprocess.DEVNULL,
    ) as process, selectors.DefaultSelector() as selector:
        selector.register(process.stdout, selectors.EVENT_READ)
        pending = b""

        def send(message):
            process.stdin.write(json.dumps(message).encode() + b"\n")
            process.stdin.flush()

        def receive(request_id):
            nonlocal pending
            while time.monotonic() < deadline:
                if b"\n" in pending:
                    line, pending = pending.split(b"\n", 1)
                    response = json.loads(line)
                    if response.get("id") != request_id:
                        continue
                    if "error" in response:
                        raise RuntimeError("Codex app-server rejected the usage request")
                    return response["result"]
                if not selector.select(max(0, deadline - time.monotonic())):
                    break
                chunk = os.read(process.stdout.fileno(), 65536)
                if not chunk:
                    raise RuntimeError("Codex app-server exited during the usage request")
                pending += chunk
                if len(pending) > 1048576:
                    raise RuntimeError("Codex app-server response exceeded the size limit")
            raise TimeoutError("Codex app-server usage request timed out")

        try:
            send({"id": 1, "method": "initialize", "params": {
                "clientInfo": {"name": "hackathon_finder_quota", "version": "1.0.0"},
            }})
            receive(1)
            send({"method": "initialized"})
            send({"id": 2, "method": "account/rateLimits/read"})
            return QuotaReading(receive(2), time.time())
        finally:
            if process.poll() is None:
                process.kill()


def decide(reading, now):
    if reading is None:
        return False, "usage unavailable"
    if not 0 <= now - reading.received_at <= 60:
        return False, "usage reading is stale"
    result = reading.result
    if not isinstance(result, dict):
        return False, "usage response is ambiguous"

    buckets = result.get("rateLimitsByLimitId")
    if buckets is not None:
        if not isinstance(buckets, dict):
            return False, "account-wide Codex bucket is ambiguous"
        snapshot = buckets.get("codex")
    else:
        snapshot = result.get("rateLimits")
        if not isinstance(snapshot, dict) or snapshot.get("limitId") != "codex":
            return False, "account-wide Codex bucket is unidentifiable"
    if not isinstance(snapshot, dict) or snapshot.get("limitId") not in (None, "codex"):
        return False, "account-wide Codex bucket is ambiguous"

    mirror = result.get("rateLimits")
    if buckets is not None and isinstance(mirror, dict) and mirror.get("limitId") == "codex":
        for slot in ("primary", "secondary"):
            if mirror.get(slot) != snapshot.get(slot):
                return False, "account-wide Codex bucket conflicts with legacy view"

    windows = {}
    for slot in ("primary", "secondary"):
        window = snapshot.get(slot)
        if not isinstance(window, dict):
            return False, "usage window is missing"
        duration = window.get("windowDurationMins")
        percent = window.get("usedPercent")
        reset = window.get("resetsAt")
        if type(duration) is not int or duration not in (300, 10080) or duration in windows:
            return False, "usage window duration is ambiguous"
        if type(percent) is not int or not 0 <= percent <= 100:
            return False, "usage percentage is ambiguous"
        if type(reset) is not int or reset <= now:
            return False, "usage window requires a fresh reading after reset"
        if reset > now + duration * 60 + 60:
            return False, "usage reset timestamp is ambiguous"
        windows[duration] = percent

    if windows[10080] >= 85:
        return False, "weekly usage is at least 85%"
    if windows[300] >= 100:
        return False, "five-hour usage is exhausted"
    if (result.get("ordinaryUsageAllowed") is not True
            or snapshot.get("rateLimitReachedType") is not None
            or snapshot.get("spendControlReached") is True):
        return False, "included usage permission is unavailable or denied"
    return True, "eligible for included usage"
