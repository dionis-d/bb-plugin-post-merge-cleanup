# bb-plugin-post-merge-cleanup

A [bb](https://getbb.app) plugin that retires a finished PR job once GitHub
confirms the merge: it archives the thread (bb then removes its managed
worktree), removes a registered linked Git worktree, and removes the job's
own Docker Compose project and Buildx builder.

It only deletes what it can prove belongs to the merged job. Every job that
fails a check stays queued with a readable reason.

## Install

```text
bb plugin install https://github.com/dionis-d/bb-plugin-post-merge-cleanup
```

Open **Worktree cleanup** in BB. Choose **Enable schedule** to let BB check
the queue periodically. You can also preview or run a sweep on demand.

Requirements on the bb server's machine: `git`, the GitHub CLI `gh` signed in
to github.com, and `docker` when Docker cleanup is used.

## Use

**One worktree.** After the final push and review, open the idle BB thread’s
menu and choose **Clean up after merge**. BB finds the matching GitHub PR
and opens the queue. A scheduled or manual sweep handles cleanup after merge.

**An entire project.** On the **Worktree cleanup** page, expand **Automatic
project cleanup** and check a project. Its idle, local worktree threads become
eligible when the matching PR merges. Choose **Preview sweep** to see what
would happen, or **Sweep now** for real cleanup. Every project starts in
manual mode. Primary checkouts, worktrees without a BB thread, threads with
live children, and threads active after merge are excluded from discovery.

Both options use zero model tokens. Manual registrations keep their own
authorization when a project is switched off. New work or cancellation
prevents rediscovery of the same registered commit. Both UI paths handle
worktrees only. To register a separately linked checkout, an explicit PR
(including a fork PR that discovery cannot match), or disposable Docker
resources, run:

```text
bb post-merge-cleanup finish https://github.com/<owner>/<repo>/pull/<n> [--worktree <root>] [--docker-job <name>]
```

```text
bb post-merge-cleanup list [--all] [--json]     # jobs, state, reason, last sweep
bb post-merge-cleanup sweep [--dry-run] [--json] # check the queue now
bb post-merge-cleanup cancel <thread>
bb post-merge-cleanup import <dir> [--replace]   # migrate a cleanup.py jobs/ queue
```

For settings, Docker naming rules and queue hold reasons, see the
[cleanup reference](docs/cleanup.md).

## Safety checks

A sweep cleans up a job only when all of these hold:

- GitHub reports the PR merged and its head is the registered commit, the
  checkout's `origin` is the PR repository, and the repository is allowed.
- The thread had no new turn, steer, user message, interruption or failure
  since registering (otherwise the job is cancelled), and it has no running
  turn, queued message, pending question, to-dos or background task.
- Every live child thread is idle, had no newer work, and any child checkout
  is a clean worktree of the same repository whose commits are in the PR.
- The checkout is still the registered Git worktree with the same HEAD and
  branch, has no other worktree nested in it, no lock or in-progress
  merge/rebase/cherry-pick/revert/bisect, no local changes or untracked
  files, no ignored files outside generated directories, and no submodules.
- The environment is still on this machine, owned only by this thread
  (no `heldBy`, no additional paths), and no other live thread uses the
  checkout.
- No live thread uses the checkout through another environment's additional
  paths.
- Docker resources match `<prefix>-<thread id without thr_>-<hex>`, live on
  the Docker engine recorded at registration (a local npipe or unix socket),
  volumes carry `bb.cleanup.disposable=true`, and Docker retries recheck the
  merge, commit and allowlist.
- Right before archiving, the thread, its environment, queue, to-dos and
  children are read again.

Primary checkouts are never removed.

## Cleanup queue in Settings

Open Settings → Installed plugins → Post-merge cleanup. **Cleanup queue**
appears below the settings form and shows the schedule, the last sweep time
and error count, and the number of active jobs. Each job links to its bb
thread and GitHub pull request and shows its current status and any hold
reason. Turn on **Show done and cancelled** to include retained history.

- **Preview sweep** checks the queue and shows job details and the number of
  finished records a real sweep would prune. It makes no cleanup changes and
  leaves the queue, last-sweep status, and plugin log untouched.
- **Sweep now** asks for confirmation before running real cleanup. It works
  with the schedule off and runs real cleanup even when scheduled dry-run
  mode is on.
- **Cancel** asks for confirmation before stopping future cleanup for an
  active job. If the registration changes while the confirmation is open,
  Settings refreshes the queue and asks you to review the current job before
  cancelling. Cleanup already performed stays in effect.

## Status

`bb post-merge-cleanup list` shows whether the schedule is on, the last sweep
and its errors. `bb plugin list` shows the latest scheduled outcome, independent
of manual sweeps. While the schedule is enabled, a failure stays visible
through skipped ticks. Real sweeps log their changes and prune count to
`bb plugin logs post-merge-cleanup`.
Manual previews report what they would prune without writing to the queue,
last-sweep status, or log. Scheduled dry runs still record their status and
log their results.

The schedule ticks every minute and starts a sweep when the configured
interval has passed, so changing the interval takes effect without a reload.

### Queue retention

**Keep finished jobs for N days** (`retentionDays`) defaults to 30 and
accepts whole days from 0 to 3650. A real sweep prunes `done` and
`cancelled` job records whose last change is older than that many days.
Set it to 0 to prune jobs already finished when the next real sweep lists
the queue, including legacy records without a valid timestamp. With positive
retention, valid legacy timestamps still determine age. For legacy jobs with
a missing or invalid timestamp, age starts at the first real sweep that sees
them finished. A preview leaves these timestamps untouched. Active jobs stay
in the queue regardless of age.

After pruning, the plugin remembers the last retired or cancelled commit for
the thread to prevent automatic re-registration. The last sweep, last scheduled
outcome, and schedule timestamp each overwrite a single row. Log retention is
independent of job retention. BB 0.51.0 rotates the per-plugin JSONL log before the next append
once it exceeds 5 MiB and keeps one previous file. The plugin SDK has no
log retention controls.

## Migrating from cleanup.py

1. Install with the schedule off (the default).
2. `bb post-merge-cleanup import <path-to>/post-merge-cleanup/jobs`
3. Compare `bb post-merge-cleanup sweep --dry-run` with
   `cleanup.py sweep --dry-run`.
4. Turn off whatever runs `cleanup.py sweep`, then run the import again with
   `--replace` so the plugin takes the script's latest job states, and turn on
   `enabled`. Set `dockerTrim` to `true` to keep the script's Docker Desktop
   disk trim.

## Development

```text
npm ci
npm test          # backend fixtures in temp dirs and mocked BB settings UI
npm run typecheck
bb plugin build
```

`src/policy.ts` holds the safety policy, `src/queue.ts` the job queue (one
`bb.storage.kv` row per thread) and sweep loop, and `server.ts` the settings,
CLI, schedule and RPCs. `app.tsx` registers the thread action, cleanup page and settings section.

## License

MIT

The vendored BB UI components also carry the upstream MIT notice in [LICENSE](LICENSE).
