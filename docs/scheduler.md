# Mac scheduler

The scheduler uses Python 3.9 or later and the signed-in Codex CLI. A launchd
user agent wakes the scheduler every minute while the Mac is awake. The
scheduler starts a single batch after at least six elapsed hours since the
previous batch started. After sleep, logout, or shutdown, the next eligible
tick starts one batch and establishes a new six-hour interval. The desktop app
can stay closed. A user LaunchAgent runs after login and while the Mac is
awake.

## Set up private state

Run `python3 ops/scheduler.py init` from the project. This creates private
`CONTROL.md`, `BACKLOG.md`, `RUNLOG.md`, and a `.private/` directory. Rerunning
it preserves existing steering, backlog and logs. Back up the private files
and `.private/checkpoints/` separately from the checkout. The scheduler's
last-started timestamp is in `.private/scheduler-state.json`.

Keep one fenced JSON object in each Markdown control file. Set
`pause_all_ai` to `true` to stop both AI backends and keep deterministic
refreshes running. Use `pause_hosted` or `pause_local` to pause a single
backend, `paused_areas` to pause work by its area, or `priorities` to move
an area to the front of the next batch. A pause affects new launches.
To interrupt an active worker, stop the LaunchAgent. Replace steering files
atomically when editing them by script.

Keep backlog tasks in the `tasks` array. Each eligible task has a stable
`id`, `title`, `area`, `status` of `ready`, `backend` of `hosted` or
`local`, integer `priority` and `revision`, and nonempty string arrays
`acceptance` and `allowed`. Use smaller priority numbers for more urgent
tasks. Current area priorities take precedence. Within an area priority,
unfinished work precedes new work. A completed proposal waits for review.
Use a new revision for a follow-up assignment.

A local task's `allowed` contains public HTTPS source URLs. Its
`public_inputs` contains up to ten objects with a `url` from that list
and an already captured public `text` excerpt. The scheduler keeps the
title, full task, steering, checkpoints, paths and related notes on the
Mac. The coordinator checks that excerpts and URLs are safe to send.
The launcher should forward only the JSON packet to DGX0 and use a
public-data-only environment there.

## Configure hooks

Create `.private/scheduler.json` with a private file mode. Set `codex` to
the absolute path shown by `command -v codex`. Hooks are optional process
argument arrays starting with an absolute executable path. Store execution
paths to the last reviewed revision, including the script argument when an
interpreter is the executable. Hooks receive a JSON object on standard
input. Standard output is a single JSON object, bounded to 1 MiB. Avoid
passing credentials as command arguments. Start with only `refresh`
configured until the worker launchers have been reviewed.

| Key | Job | Contract |
| --- | --- | --- |
| `refresh` | Model-free ingestion, validated publishing and report intake | Receives `batch_started` in Unix seconds. Run only reviewed code. Use transactions and idempotent operations so a stopped batch can safely be rerun. Return an object or exit successfully with empty output. |
| `evidence` | Model-free archive lookup | Receives the selected hosted `task`. Return bounded matching records with identifiers, provenance and freshness. A query failure leaves the task eligible for retry. |
| `hosted` | One bounded Codex invocation | Receives the `task`, `control`, `checkpoint`, `progress`, `progress_path` and any `evidence`. Work in isolation. Queue agents, reviews and retries as separate tasks so the scheduler can check current steering and fresh quota before each launch. Leave paid fallbacks and reset redemption disabled. |
| `local` | One already-scoped DGX0 proposal | Receives task `id`, `acceptance`, `allowed` and `public_inputs`. At launch, check host reachability and an idle suitable GPU through the approved DGX0 mechanism. Return `unavailable` if either check fails. The worker uses only local inference. |

A worker returns `status` of `complete`, `retry` or `unavailable`, plus
a nonempty `next_action`. A complete DGX0 proposal also includes `sources`
from the allowed list, `confirmed` and `unknowns`. Leave publication and
GitHub writes to the coordinator. Hosted hooks can save progress to the
supplied private `progress_path` with the current task `revision`. Use an
atomic replacement so a crash leaves a valid previous checkpoint. Workers
get at most 15 minutes and refresh gets at most 10 minutes. An ordinary
process failure or interrupt leaves the assignment eligible for recovery.

The quota client calls `initialize`, `initialized` and
`account/rateLimits/read` through app-server stdio each time it evaluates a
hosted launch. It identifies the account-wide Codex bucket and checks
window durations of 300 and 10,080 minutes, reset timestamps and included
usage permission. A denied reading skips further hosted launches during
that batch. Refresh and eligible local tasks can still run.

## Register the reviewed copy

From a reviewed checkout, use a separate private state root when the working
checkout is on an implementation branch. Here `FINDER_STATE` is the absolute
path containing the project's steering, backlog and run log.

```sh
python3 ops/scheduler.py --state-root "$FINDER_STATE" init
python3 ops/scheduler.py --state-root "$FINDER_STATE" quota
mkdir -p "$HOME/Library/LaunchAgents"
python3 ops/scheduler.py --state-root "$FINDER_STATE" launch-agent > \
  "$HOME/Library/LaunchAgents/org.hackathon-finder.scheduler.plist"
plutil -lint "$HOME/Library/LaunchAgents/org.hackathon-finder.scheduler.plist"
launchctl bootstrap "gui/$(id -u)" \
  "$HOME/Library/LaunchAgents/org.hackathon-finder.scheduler.plist"
launchctl print "gui/$(id -u)/org.hackathon-finder.scheduler"
```

The generated plist pins the interpreter, reviewed checkout path and private
state path. Keep the reviewed checkout on the deployed revision and update
it only during a reviewed release. After loading the job, inspect
`RUNLOG.md` for the first batch. To stop the local job, run
`launchctl bootout "gui/$(id -u)/org.hackathon-finder.scheduler"`.
A graceful stop terminates the active hook process group. The file lock
also goes to the active hook so it remains held if the scheduler itself
is killed abruptly.

## Test

```sh
PYTHONDONTWRITEBYTECODE=1 python3 -m unittest discover -s tests -p 'scheduler_test.py' -v
```

The tests use simulated workers and clocks. They exercise missed ticks,
overlap, the cutoff and missing or stale readings, deterministic work during
skips, local proposals and unavailability, saved steering and resumption,
additional hosted quota checks, and interrupted checkpoint recovery.

## Pilot a local worker

`ops/dgx_worker.py` reads a task packet on stdin and a separate private config.
It expects an SSH host alias, an immutable container image digest, an existing
read-only model volume, a model name and tag with its manifest SHA-256, and the
absolute path to the local host-stat collector. Use keys `ssh_host`, `image`,
`volume`, `model`, `tag`, `manifest` and `collector`.

The launcher checks current availability and checks for zero GPU activity again
inside the container. It uses one GPU, no external container network, no host
ports and a read-only model volume. It does inference over the supplied excerpts
and sends proposals back over SSH. It never fetches user-submitted links. Check
cited facts and unknown fields against manually reviewed organizer examples
before enabling the hook. Keep a pilot with attribution or accuracy failures
out of the active scheduler configuration.
