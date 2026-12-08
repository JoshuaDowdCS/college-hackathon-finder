import fcntl
import json
import sys
import tempfile
import unittest
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "ops"))
from codex_quota import QuotaReading, decide, read_rate_limits
from scheduler import CONTROL, INTERVAL, atomic_json, init, load_json, tick


NOW = 1770000000
SOURCE = "https://example.edu/hackathon"
COMMANDS = {kind: [f"/bin/{kind}"] for kind in ("refresh", "hosted", "local", "evidence")}
COMMANDS["codex"] = "/bin/codex"


def reading(weekly=84, short=4, now=NOW):
    return QuotaReading({
        "ordinaryUsageAllowed": True,
        "rateLimitsByLimitId": {
            "codex": {
                "limitId": "codex",
                # Exercise reversed window ordering.
                "primary": {"windowDurationMins": 10080, "usedPercent": weekly, "resetsAt": now + 1800},
                "secondary": {"windowDurationMins": 300, "usedPercent": short, "resetsAt": now + 900},
            },
            "other-model": {},
        },
    }, now)


def task(task_id, area="research", backend="hosted", priority=1):
    return {
        "id": task_id, "title": task_id, "area": area, "status": "ready",
        "backend": backend, "priority": priority, "revision": 1,
        "acceptance": ["Return sources and a restart point"],
        "allowed": [SOURCE],
        "public_inputs": [{"url": SOURCE, "text": "Hackathon on March 1."}],
    }


def markdown(path, value):
    fence = chr(96) * 3
    path.write_text(f"# Test state\n\n{fence}json\n{json.dumps(value)}\n{fence}\n")


class QuotaTests(unittest.TestCase):
    def test_windows_identified_by_duration_and_weekly_threshold(self):
        for usage, allowed in [(84, True), (85, False), (90, False)]:
            with self.subTest(usage=usage):
                self.assertEqual(decide(reading(weekly=usage), NOW)[0], allowed)

    def test_app_server_starts_no_model_turn(self):
        with tempfile.TemporaryDirectory() as temporary:
            fake = Path(temporary) / "codex"
            payload = json.dumps(reading().result)
            fake.write_text(f"""#!{sys.executable}
import json
import sys

assert sys.argv[1:] == ["app-server", "--listen", "stdio://"]
request = json.loads(sys.stdin.readline())
assert request["method"] == "initialize"
print(json.dumps({{"id": request["id"], "result": {{}}}}), flush=True)
print(json.dumps({{"method": "test-notification", "params": {{}}}}), flush=True)
assert json.loads(sys.stdin.readline()) == {{"method": "initialized"}}
request = json.loads(sys.stdin.readline())
assert request["method"] == "account/rateLimits/read"
print(json.dumps({{"id": request["id"], "result": json.loads({payload!r})}}), flush=True)
assert not sys.stdin.readline(), "unexpected additional request"
""")
            fake.chmod(0o700)
            self.assertEqual(read_rate_limits(str(fake)).result, reading().result)

    def test_exhausted_missing_stale_ambiguous_and_fresh_after_reset(self):
        duplicate = reading()
        duplicate.result["rateLimitsByLimitId"]["codex"]["secondary"]["windowDurationMins"] = 10080
        missing_permission = reading()
        missing_permission.result["ordinaryUsageAllowed"] = None
        past_reset = reading(now=NOW - 900)
        conflicting = reading()
        conflicting.result["rateLimits"] = reading(weekly=90).result["rateLimitsByLimitId"]["codex"]
        for bad in (reading(short=100), None, reading(now=NOW - 61), duplicate,
                    missing_permission, past_reset, conflicting, QuotaReading({}, NOW)):
            with self.subTest(reading=bad):
                self.assertFalse(decide(bad, NOW)[0])
        self.assertTrue(decide(reading(weekly=0, short=0), NOW)[0])


class SchedulerTests(unittest.TestCase):
    def setUp(self):
        temporary = tempfile.TemporaryDirectory()
        self.addCleanup(temporary.cleanup)
        self.root = Path(temporary.name)
        init(self.root)
        self.private = self.root / ".private"
        atomic_json(self.private / "scheduler.json", COMMANDS)
        self.now = NOW
        self.calls = []
        self.quota_calls = []
        self.reading = reading()
        self.local_status = "complete"
        self.refresh_down = False
        self.refresh_partial = False

    def backlog(self, *tasks):
        markdown(self.root / "BACKLOG.md", {"tasks": list(tasks)})

    def control(self, **fields):
        markdown(self.root / "CONTROL.md", {**CONTROL, **fields})

    def quota(self, command):
        self.quota_calls.append(command)
        return self.reading

    def hook(self, command, root, timeout, packet):
        kind = Path(command[0]).name
        self.calls.append((kind, packet))
        if kind == "refresh":
            if self.refresh_down:
                raise RuntimeError("feed down")
            if self.refresh_partial:
                return {"ok": False, "refreshed": 1, "failed": 1}
            return {"refreshed": 1}
        if kind == "evidence":
            return {"records": [{"id": "checked-edition"}]}
        if kind == "local":
            return {"status": self.local_status, "next_action": "Verify source",
                    "sources": [SOURCE], "confirmed": ["Hackathon announced"], "unknowns": ["deadline"]}
        return {"status": "complete", "next_action": "Review proposed changes"}

    def tick(self):
        return tick(self.root, now=lambda: self.now, quota_reader=self.quota, hook=self.hook)

    def kinds(self):
        return [kind for kind, _ in self.calls]

    def events(self):
        return [json.loads(line[2:]) for line in (self.root / "RUNLOG.md").read_text().splitlines()
                if line.startswith("- ")]

    def test_partial_refresh_logs_partial_and_still_dispatches_worker(self):
        self.refresh_partial = True
        self.backlog(task("partial-refresh"))

        self.assertEqual(self.tick(), "ran")

        self.assertEqual(self.kinds(), ["refresh", "evidence", "hosted"])
        entries = self.events()
        event_names = [entry["event"] for entry in entries]
        self.assertEqual(event_names, ["batch-started", "refresh-partial", "worker-started",
                                      "worker-finished", "batch-finished"])
        self.assertEqual(entries[1]["result"], {"ok": False, "refreshed": 1, "failed": 1})
        self.assertEqual(entries[2]["task"], "partial-refresh")

    def test_refresh_exception_logs_failure_and_still_dispatches_worker(self):
        self.refresh_down = True
        self.backlog(task("failed-refresh"))

        self.assertEqual(self.tick(), "ran")

        self.assertEqual(self.kinds(), ["refresh", "evidence", "hosted"])
        entries = self.events()
        event_names = [entry["event"] for entry in entries]
        self.assertEqual(event_names, ["batch-started", "refresh-failed", "worker-started",
                                      "worker-finished", "batch-finished"])
        self.assertEqual(entries[1]["error"], "RuntimeError")
        self.assertEqual(entries[2]["task"], "failed-refresh")

    def test_due_lock_and_only_one_batch_after_downtime(self):
        with (self.private / "scheduler.lock").open("a") as held_lock:
            fcntl.flock(held_lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertEqual(self.tick(), "locked")
        self.assertEqual(self.tick(), "ran")
        self.now += INTERVAL - 1
        self.assertEqual(self.tick(), "not due")
        self.now += INTERVAL * 4
        self.assertEqual(self.tick(), "ran")
        self.assertEqual(self.tick(), "not due")
        self.assertEqual(self.kinds(), ["refresh", "refresh"])

    def test_hosted_skip_cases_still_refresh_and_dispatch_local(self):
        ambiguous = reading()
        ambiguous.result["rateLimitsByLimitId"] = {"other-model": {}}
        cases = [reading(85), reading(90), reading(short=100), None, reading(now=NOW - 61), ambiguous]
        for index, bad in enumerate(cases):
            with self.subTest(reading=bad):
                self.now = NOW + index * INTERVAL
                self.reading = bad and QuotaReading(bad.result, self.now - (NOW - bad.received_at))
                self.backlog(task(f"hosted-{index}"), task(f"local-{index}", backend="local"))
                self.calls.clear()
                self.assertEqual(self.tick(), "ran")
                self.assertEqual(self.kinds(), ["refresh", "evidence", "local"])
                self.assertFalse((self.private / "checkpoints" / f"hosted-{index}.json").exists())
                self.assertEqual(set(self.calls[-1][1]), {"id", "allowed", "public_inputs", "acceptance"})

    def test_84_percent_and_fresh_after_reset_launch_hosted(self):
        self.backlog(task("before-reset"))
        self.assertEqual(self.tick(), "ran")
        self.assertEqual(self.kinds(), ["refresh", "evidence", "hosted"])
        self.assertEqual(self.calls[-1][1]["evidence"]["records"][0]["id"], "checked-edition")
        self.now += INTERVAL
        self.reading = reading(0, short=0, now=self.now)
        self.backlog(task("after-reset"))
        self.assertEqual(self.tick(), "ran")
        self.assertEqual(self.kinds().count("hosted"), 2)

    def test_steering_pause_then_resume_with_independent_rechecks(self):
        self.backlog(task("ui", area="ui", priority=0), task("community", area="community"),
                     task("extract", backend="local"))
        self.control(pause_all_ai=True)
        self.assertEqual(self.tick(), "ran")
        self.assertEqual(self.kinds(), ["refresh"])
        self.assertEqual(self.quota_calls, [])
        self.control(paused_areas=["ui"], priorities=["community"])
        self.now += INTERVAL
        self.reading = reading(now=self.now)
        self.assertEqual(self.tick(), "ran")
        self.assertEqual(self.kinds(), ["refresh", "refresh", "evidence", "hosted", "local"])
        self.assertEqual(self.calls[-2][1]["task"]["id"], "community")

    def test_additional_hosted_launch_rechecks_quota(self):
        self.backlog(task("a"), task("b"))
        limits = iter([reading(), reading(85)])
        self.assertEqual(tick(self.root, now=lambda: self.now, quota_reader=lambda _: next(limits),
                              hook=self.hook), "ran")
        self.assertEqual(self.kinds(), ["refresh", "evidence", "hosted", "evidence"])

    def test_local_unavailable_leaves_retry_and_refresh(self):
        self.backlog(task("extract", backend="local"))
        self.local_status = "unavailable"
        self.assertEqual(self.tick(), "ran")
        self.assertEqual(self.kinds(), ["refresh", "local"])
        path = self.private / "checkpoints" / "extract.json"
        self.assertEqual(load_json(path)["state"], "retry")
        self.now += INTERVAL
        self.local_status = "complete"
        self.assertEqual(self.tick(), "ran")
        self.assertEqual(load_json(path)["state"], "needs_review")

    def test_interrupted_worker_recovers_progress_on_next_eligible_tick(self):
        self.backlog(task("interrupted"))

        def interrupt(command, root, timeout, packet):
            if Path(command[0]).name == "hosted":
                atomic_json(Path(packet["progress_path"]), {"revision": 1, "commit": "fixture-checkpoint"})
                raise KeyboardInterrupt
            return self.hook(command, root, timeout, packet)

        with self.assertRaises(KeyboardInterrupt):
            tick(self.root, now=lambda: self.now, quota_reader=self.quota, hook=interrupt)
        self.backlog(task("interrupted", priority=10), task("new-task", priority=0))
        self.assertEqual(self.tick(), "not due")
        self.now += INTERVAL
        self.reading = reading(now=self.now)
        self.assertEqual(self.tick(), "ran")
        workers = [packet for kind, packet in self.calls if kind == "hosted"]
        self.assertEqual([packet["task"]["id"] for packet in workers], ["interrupted", "new-task"])
        self.assertEqual(workers[0]["checkpoint"]["state"], "running")
        self.assertEqual(workers[0]["progress"]["commit"], "fixture-checkpoint")

    def test_corrupt_progress_keeps_checkpoint_and_independent_worker(self):
        self.backlog(task("report-" + "a" * 64), task("local-task", backend="local"))
        checkpoint = self.private / "checkpoints" / ("report-" + "a" * 64 + ".json")
        atomic_json(checkpoint, {"revision": 1, "state": "retry", "next_action": "Resume review"})
        checkpoint.with_suffix(".progress.json").write_text("{")
        self.assertEqual(self.tick(), "ran")
        workers = [packet for kind, packet in self.calls if kind == "hosted"]
        self.assertEqual(workers[0]["checkpoint"]["next_action"], "Resume review")
        self.assertEqual(workers[0]["progress"], {})
        self.assertIn("local", self.kinds())

    def test_invalid_steering_disables_ai_and_keeps_refresh(self):
        self.backlog(task("a"), task("b", backend="local"))
        (self.root / "CONTROL.md").write_text("bad steering")
        self.assertEqual(self.tick(), "ran")
        self.assertEqual(self.kinds(), ["refresh"])
        self.assertEqual(self.quota_calls, [])


if __name__ == "__main__":
    unittest.main()
