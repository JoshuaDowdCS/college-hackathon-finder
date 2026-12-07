"""Run one bounded batch per six hours from the checked-out, reviewed revision."""

import argparse
import fcntl
import json
import os
import plistlib
import re
import signal
import subprocess
import sys
import tempfile
import time
from datetime import datetime, timezone
from functools import partial
from pathlib import Path
from urllib.parse import urlsplit

from codex_quota import decide, read_rate_limits


ROOT = Path(__file__).resolve().parents[1]
INTERVAL = 6 * 60 * 60
TASK_ID = re.compile(r"[a-z0-9][a-z0-9-]{0,99}\Z")
CONTROL = {
    "pause_all_ai": False,
    "pause_hosted": False,
    "pause_local": False,
    "paused_areas": [],
    "priorities": [],
}


def atomic_json(path, value):
    with tempfile.NamedTemporaryFile("w", dir=path.parent, delete=False) as stream:
        temp = Path(stream.name)
        try:
            json.dump(value, stream, indent=2)
            stream.write("\n")
            stream.flush()
            os.fsync(stream.fileno())
            os.replace(temp, path)
        finally:
            temp.unlink(missing_ok=True)


def load_json(path, default=None):
    try:
        return json.loads(path.read_text())
    except FileNotFoundError:
        return default


def markdown_json(path):
    parts = re.findall(r"^\x60\x60\x60json\s*\n(.*?)^\x60\x60\x60\s*$", path.read_text(), re.M | re.S)
    if len(parts) != 1:
        raise ValueError(f"{path.name} needs exactly one fenced JSON block")
    data = json.loads(parts[0])
    if not isinstance(data, dict):
        raise ValueError(f"{path.name} must contain a JSON object")
    return data


def strings(value):
    return isinstance(value, list) and all(isinstance(item, str) and item.strip() for item in value)


def control_data(root):
    control = markdown_json(root / "CONTROL.md")
    for key in ("pause_all_ai", "pause_hosted", "pause_local"):
        if type(control.get(key)) is not bool:
            raise ValueError(f"CONTROL.md requires a boolean {key}")
    for key in ("paused_areas", "priorities"):
        if not strings(control.get(key)):
            raise ValueError(f"CONTROL.md requires a string list {key}")
    return control


def init(root):
    private = root / ".private"
    private.mkdir(mode=0o700, exist_ok=True)
    private.chmod(0o700)
    (private / "checkpoints").mkdir(mode=0o700, exist_ok=True)
    for name, title, data in (
        ("CONTROL.md", "Finder steering", CONTROL),
        ("BACKLOG.md", "Finder backlog", {"tasks": []}),
        ("RUNLOG.md", "Finder run log", None),
    ):
        path = root / name
        try:
            with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as stream:
                stream.write(f"# {title}\n\n")
                if data is not None:
                    stream.write("\x60\x60\x60json\n" + json.dumps(data, indent=2) + "\n\x60\x60\x60\n")
        except FileExistsError:
            pass


def log(root, event, **data):
    entry = {"at": datetime.now(timezone.utc).isoformat(), "event": event, **data}
    with (root / "RUNLOG.md").open("a") as stream:
        stream.write("- " + json.dumps(entry, ensure_ascii=True) + "\n")
        stream.flush()
        os.fsync(stream.fileno())


def checkpoint(root, task):
    path = root / ".private" / "checkpoints" / (task["id"] + ".json")
    try:
        current = load_json(path, {})
    except (OSError, ValueError) as error:
        log(root, "worker-checkpoint-unreadable", task=task["id"], error=type(error).__name__)
        current = {}
    if not isinstance(current, dict) or current.get("revision") != task["revision"]:
        return path, {}
    return path, current


def public_url(raw):
    if not isinstance(raw, str) or not raw.isascii():
        return False
    try:
        url = urlsplit(raw)
        host = url.hostname or ""
        return (url.scheme == "https" and url.username is None and url.password is None
                and url.port is None and len(raw) <= 2048
                and re.fullmatch(r"([a-z0-9-]+\.)+[a-z]{2,}", host) is not None
                and not host.endswith((".localhost", ".local", ".internal", ".test",
                                       ".invalid", ".example")))
    except ValueError:
        return False


def task_queue(root, control):
    tasks = markdown_json(root / "BACKLOG.md").get("tasks")
    if not isinstance(tasks, list):
        raise ValueError("BACKLOG.md requires a tasks array")
    ready = []
    ids = set()
    for task in tasks:
        if not isinstance(task, dict):
            raise ValueError("Backlog task must be an object")
        task_id = task.get("id")
        if not isinstance(task_id, str) or not TASK_ID.fullmatch(task_id) or task_id in ids:
            raise ValueError("Invalid or duplicate backlog task ID")
        ids.add(task_id)
        if task.get("status") != "ready":
            continue
        if not all(isinstance(task.get(key), str) and task[key].strip()
                   for key in ("title", "area")):
            raise ValueError(f"Task {task_id} needs a title and area")
        if not strings(task.get("acceptance")) or not task["acceptance"]:
            raise ValueError(f"Task {task_id} needs acceptance criteria")
        if not strings(task.get("allowed")) or not task["allowed"]:
            raise ValueError(f"Task {task_id} needs a list of allowed files or sources")
        if task.get("backend") not in ("hosted", "local"):
            raise ValueError(f"Task {task_id} needs a known backend")
        if type(task.get("priority")) is not int or type(task.get("revision")) is not int:
            raise ValueError(f"Task {task_id} needs integer priority and revision")
        if task["backend"] == "local":
            public_inputs = task.get("public_inputs")
            if (
                not all(public_url(url) for url in task["allowed"])
                or not isinstance(public_inputs, list) or not 1 <= len(public_inputs) <= 10
                or not all(
                    isinstance(source, dict) and set(source) == {"url", "text"}
                    and source["url"] in task["allowed"] and isinstance(source["text"], str)
                    and len(source["text"]) <= 50000 for source in public_inputs
                )
            ):
                raise ValueError(f"Local task {task_id} needs bounded public source excerpts")
        path, previous = checkpoint(root, task)
        if previous.get("state") != "needs_review":
            ready.append((task, path, previous))

    def priority(candidate):
        task, _, previous = candidate
        preferences = control["priorities"]
        rank = preferences.index(task["area"]) if task["area"] in preferences else len(preferences)
        recovering = previous.get("state") in ("running", "retry")
        return rank, not recovering, task["priority"], task["id"]

    return sorted(ready, key=priority)


def check_command(command):
    if not strings(command) or not command or not Path(command[0]).is_absolute():
        raise ValueError("Hooks must be argument arrays with absolute executable paths")


def run_hook(command, root, timeout, packet, lock_fd=None):
    check_command(command)
    # A temporary file bounds memory use and avoids exposing hook output in the public tree.
    with tempfile.TemporaryFile(dir=root / ".private") as output:
        with subprocess.Popen(
            command, cwd=root, stdin=subprocess.PIPE, stdout=output,
            stderr=subprocess.DEVNULL, start_new_session=True,
            pass_fds=() if lock_fd is None else (lock_fd,),
        ) as process:
            try:
                process.communicate(json.dumps(packet).encode() + b"\n", timeout=timeout)
            except BaseException:
                try:
                    os.killpg(process.pid, signal.SIGKILL)
                except ProcessLookupError:
                    pass
                process.wait()
                raise
            if process.returncode:
                raise RuntimeError(f"hook exited with code {process.returncode}")
        output.seek(0)
        result = output.read(1048577)
        if len(result) > 1048576:
            raise ValueError("hook result exceeded the size limit")
        if not result.strip():
            return None
        parsed = json.loads(result)
        if not isinstance(parsed, dict):
            raise ValueError("hook result must be a JSON object")
        return parsed


def disabled(control, task):
    return (control["pause_all_ai"] or task["area"] in control["paused_areas"]
            or control["pause_" + task["backend"]])


def dispatch(root, config, now, quota_reader, hook):
    try:
        tasks = task_queue(root, control_data(root))
    except (OSError, ValueError) as error:
        log(root, "invalid-steering", error=type(error).__name__)
        return

    attempts = 0
    denied = None
    for task, path, previous in tasks:
        if attempts >= 2:
            break
        task_id = task["id"]
        backend = task["backend"]
        if backend not in config:
            log(root, "worker-skipped", task=task_id, reason=f"{backend} hook unavailable")
            continue
        try:
            control = control_data(root)
        except (OSError, ValueError):
            log(root, "invalid-steering")
            break
        if disabled(control, task):
            log(root, "worker-skipped", task=task_id, reason="paused")
            continue

        if backend == "local":
            # Send only already-scoped excerpts from sources the orchestrator classified public.
            packet = {key: task[key] for key in ("id", "allowed", "public_inputs", "acceptance")}
        else:
            if denied is not None:
                log(root, "worker-skipped", task=task_id, reason=denied)
                continue
            progress_path = path.with_suffix(".progress.json")
            try:
                progress = load_json(progress_path, {})
            except (OSError, ValueError) as error:
                log(root, "worker-progress-unreadable", task=task_id,
                    error=type(error).__name__)
                progress = {}
            if not isinstance(progress, dict) or progress.get("revision") != task["revision"]:
                progress = {}
            packet = {
                "task": task, "checkpoint": previous, "progress": progress,
                "progress_path": str(progress_path), "control": control,
            }
            if "evidence" in config:
                try:
                    packet["evidence"] = hook(config["evidence"], root, 60, {"task": task})
                except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
                    log(root, "evidence-query-failed", task=task_id, error=type(error).__name__)
                    continue
            try:
                reading = quota_reader(config["codex"])
                eligible, reason = decide(reading, now())
            except (AttributeError, KeyError, OSError, RuntimeError, TypeError, ValueError):
                eligible, reason = False, "usage unavailable"
            if not eligible:
                denied = reason
                log(root, "worker-skipped", task=task_id, reason=reason)
                continue

        try:
            if disabled(control_data(root), task):
                log(root, "worker-skipped", task=task_id, reason="paused")
                continue
        except (OSError, ValueError):
            log(root, "invalid-steering")
            break
        atomic_json(path, {
            **previous, "task": task, "revision": task["revision"],
            "state": "running", "next_action": "Resume this task from its latest saved checkpoint",
        })
        attempts += 1
        log(root, "worker-started", task=task_id, backend=backend)
        try:
            outcome = hook(config[backend], root, 900, packet)
            if not isinstance(outcome, dict) or outcome.get("status") not in ("complete", "retry", "unavailable"):
                raise ValueError("worker status is missing")
            if not isinstance(outcome.get("next_action"), str) or not outcome["next_action"].strip():
                raise ValueError("worker restart point is missing")
            if backend == "local" and outcome["status"] == "complete":
                citations = outcome.get("sources")
                if (not strings(citations) or not citations
                        or not set(citations).issubset(task["allowed"])
                        or not isinstance(outcome.get("confirmed"), list)
                        or not isinstance(outcome.get("unknowns"), list)):
                    raise ValueError("local proposal needs cited facts and unknowns")
            state = "needs_review" if outcome["status"] == "complete" else "retry"
            atomic_json(path, {
                **previous, "task": task, "revision": task["revision"], "state": state,
                "outcome": outcome, "next_action": outcome["next_action"],
            })
            log(root, "worker-finished", task=task_id, outcome=outcome["status"])
        except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
            log(root, "worker-failed", task=task_id, error=type(error).__name__)
    if attempts == 0:
        log(root, "ai-idle", reason="no eligible tasks launched")


def tick(root, now=time.time, quota_reader=read_rate_limits, hook=None):
    private = root / ".private"
    with (private / "scheduler.lock").open("a") as lock:
        try:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
        except BlockingIOError:
            return "locked"
        batch_hook = hook if hook is not None else partial(run_hook, lock_fd=lock.fileno())
        state_path = private / "scheduler-state.json"
        state = load_json(state_path, {})
        started = now()
        if "last_started" in state and started < state["last_started"] + INTERVAL:
            return "not due"
        atomic_json(state_path, {"last_started": started})
        log(root, "batch-started")
        config = load_json(private / "scheduler.json", {})
        try:
            if "refresh" in config:
                outcome = batch_hook(config["refresh"], root, 600, {"batch_started": started})
                event = "refresh-partial" if isinstance(outcome, dict) and outcome.get("ok") is False else "refresh-complete"
                log(root, event, result=outcome)
            else:
                log(root, "refresh-skipped", reason="no refresh hook configured")
        except (OSError, RuntimeError, ValueError, subprocess.TimeoutExpired) as error:
            log(root, "refresh-failed", error=type(error).__name__)
        dispatch(root, config, now, quota_reader, batch_hook)
        log(root, "batch-finished")
        return "ran"


def launch_agent(root):
    if sys.platform != "darwin":
        raise ValueError("LaunchAgents require macOS")
    return plistlib.dumps({
        "Label": "org.hackathon-finder.scheduler",
        "ProgramArguments": [sys.executable, str(Path(__file__).resolve()),
                             "--state-root", str(root), "tick"],
        "WorkingDirectory": str(root),
        "RunAtLoad": True,
        "StartInterval": 60,
        "ProcessType": "Background",
        "StandardOutPath": str(root / ".private" / "launchd.out"),
        "StandardErrorPath": str(root / ".private" / "launchd.err"),
    })


def terminate(_signal, _frame):
    raise KeyboardInterrupt


def main():
    os.umask(0o077)
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--state-root", type=Path, default=ROOT)
    parser.add_argument("command", choices=("init", "tick", "launch-agent", "quota"))
    args = parser.parse_args()
    root = args.state_root.resolve()
    if args.command == "init":
        init(root)
    elif args.command == "tick":
        signal.signal(signal.SIGTERM, terminate)
        try:
            tick(root)
        except KeyboardInterrupt:
            return 130
    elif args.command == "launch-agent":
        sys.stdout.buffer.write(launch_agent(root))
    else:
        config = load_json(root / ".private" / "scheduler.json", {})
        try:
            reading = read_rate_limits(config["codex"])
            eligible, reason = decide(reading, time.time())
        except (AttributeError, KeyError, OSError, RuntimeError, TypeError, ValueError):
            eligible, reason = False, "usage unavailable"
        print(json.dumps({"eligible": eligible, "reason": reason}))
        return 0 if eligible else 1
    return 0


if __name__ == "__main__":
    raise SystemExit(main())
