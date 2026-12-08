# Post-merge cleanup

The plugin keeps a queue of finished PR jobs. A sweep checks each job and,
once GitHub reports the PR merged with the exact registered commit and every
safety check passes, archives the thread (bb then removes its managed
worktree), removes a registered linked Git worktree, and removes the job's
Docker resources. A job that fails a check stays queued with its reason.

## At the end of a PR job

Register only when the requested work and reviews are finished, the final
commit is pushed, and any remaining local files are disposable. Choose **Clean
up after merge** in the thread menu to register its current worktree, even
while the PR is open. Open **Worktree cleanup** to preview, run, or schedule
cleanup. To pass an explicit checkout, PR, or Docker job, use the CLI from
the checkout that produced the PR:

```text
bb post-merge-cleanup finish <PR-URL> [--worktree <checkout-root>] [--docker-job <name>]
```

- `--worktree` selects a linked worktree you created for this job; the
  CLI default is the current directory.
- `--docker-job` names the job's disposable Docker Compose project and Buildx
  builder (see below).
- A child thread with its own PR registers its own checkout.
- If the thread gets more work later, the queued job cancels itself. Register
  again at the next closeout.
- A registration error means the job cannot
  be identified safely, for example a PR head that is not the local HEAD, an
  origin that is not the PR repository, or a shared environment.
- Uncommitted, untracked and ignored files are checked at sweep time, not at
  registration: they keep the job queued instead of failing `finish`.

## Automatic projects

Check a project under **Automatic project cleanup** to include its local BB
worktree threads in scheduled and manual sweeps. A candidate must have a
unique matching merged PR, be idle since the merge and have no live children.
The usual checks for ownership, changes and locks also apply. Discovery uses
the checkout's GitHub origin and exact head commit. Primary checkouts and
unattached worktrees stay in place. Use the thread menu for jobs finished
after the merge or the CLI to resolve an ambiguous PR.

A preview leaves the queue and checkouts untouched. Unchecking a project
pauses its automatic registrations. Manually marked jobs continue. The manual
and automatic worktree flows leave Docker resources alone.

## Disposable Docker jobs

Name a job-specific Buildx builder or Compose project
`<prefix>-<thread id without thr_>-<8 to 32 lowercase hex digits>`. The prefix
is the plugin's `dockerJobPrefix` setting (default `bbjob`), for example
`bbjob-abc123def4-1f2e3d4c` for thread `thr_abc123def4`. Use the configured
Docker context (default `desktop-linux`). `finish` records that context and
its engine endpoint; cleanup only runs against that same engine. Label disposable Compose volumes
`bb.cleanup.disposable=true`; unlabeled volumes are never removed. Keep shared
services and reusable data outside the job project.

## Other commands

| Command | Effect |
| --- | --- |
| `bb post-merge-cleanup list [--all] [--json]` | Active jobs with state and reason, plus the schedule and last sweep. `--all` adds done and cancelled jobs. |
| `bb post-merge-cleanup sweep [--dry-run] [--json]` | Check every queued job now. `--dry-run` changes nothing. |
| `bb post-merge-cleanup cancel <thread>` | Stop cleaning up that thread's job. |
| `bb post-merge-cleanup import <dir> [--replace]` | Import `thr_*.json` jobs from the standalone `cleanup.py` queue. `--replace` overwrites jobs already in the plugin. |

Do not run `sweep` without `--dry-run` unless the user asks for it.

## What keeps a job queued

| Reason | Meaning |
| --- | --- |
| `PR open` | Not merged yet. |
| `PR head changed; register the final commit` | The PR got commits after registering. Register again. |
| `worktree HEAD changed`, `branch changed` | The checkout moved after registering. |
| `checkout has local changes or untracked files` | Commit or delete them, or cancel the job. |
| `ignored local content needs review: <path>` | Ignored files outside the generated directories. Delete them, or ask the user to add the directory name to `extraIgnoredDirs`. |
| `Git operation or worktree lock present` | A merge, rebase, cherry-pick, bisect, `index.lock` or `git worktree lock`. |
| `another thread owns this checkout`, `a thread is using the worktree` | Another live thread works in the checkout. |
| `a child has independent or newer work and needs its own closeout` | A child thread did work after registering, or has its own checkout with commits outside the PR. |
| `thread still has work`, `child thread still has work` | A turn, queue, pending question or background task is still active. |
| `repository … is not in the allowlist` | The repository is outside `repoAllowlist`. |
| `merged; cleanup waits until …` | `mergeDelayMinutes` has not passed yet. |
| `merged and checks passed; archiving is turned off …` | `archiveThreads` is off. |
| `Docker cleanup is turned off …` | `dockerCleanup` is off. The job waits in `docker-pending` and cleans up once it is turned on again. |
| `Docker context … no longer points at the engine recorded at registration` | The context was changed or removed since `finish`. |
| `retry: …` | git, gh, docker or bb failed. The next sweep retries. |

`cancelled` with `new work arrived` means the thread got a new message after
registering. Finished jobs stay in the history until a real sweep prunes
them according to `retentionDays`. With positive retention, legacy records
with valid timestamps age from those timestamps. For a finished record with a
missing or invalid timestamp, age starts at the first real sweep that sees it.

## Settings

Change them in Settings → Installed plugins → Post-merge cleanup, or with
`bb plugin config post-merge-cleanup set <key> <value>`.

The **Cleanup queue** section below the settings form shows the schedule,
last sweep time, active job count and last sweep errors. Each job links to
its thread and PR and shows its status and any hold reason. Turn on
**Show done and cancelled** to see retained finished records.

- **Preview sweep** shows what a sweep would do, including how many finished
  records would be pruned. It leaves the queue, last-sweep status and plugin
  log untouched, like `sweep --dry-run`.
- **Sweep now** runs real cleanup after confirmation, even when the schedule
  is off or in dry-run mode. Use it only when the user explicitly asks for
  a real sweep.
- **Cancel** stops future cleanup for an active job after confirmation.
  Cleanup already performed stays in effect.

| Key | Default | Effect |
| --- | --- | --- |
| `enabled` | `false` | Runs the scheduled sweep. Commands work either way. |
| `sweepIntervalMinutes` | `20` | Minutes between scheduled sweeps (1 to 1440). |
| `dryRun` | `false` | Scheduled sweeps report and record their results without changing the queue, pruning records, or cleaning up jobs. |
| `retentionDays` | `30` | Whole days to keep done and cancelled jobs after their last change (0 to 3650). Use 0 to prune finished jobs on the next real sweep. |
| `archiveThreads` | `true` | Archive merged threads and remove registered linked worktrees. |
| `mergeDelayMinutes` | `0` | Wait after the merge before cleaning up. |
| `repoAllowlist` | empty | `owner/repo` per line; empty allows all. |
| `extraIgnoredDirs` | empty | More ignored directory names that may be deleted with a worktree. |
| `dockerCleanup` | `true` | Remove the job's Docker containers, networks, labeled volumes and builder. Off defers Docker cleanup; it does not cancel it. |
| `dockerContext` | `desktop-linux` | Docker context for new registrations; must be a local engine. |
| `dockerJobPrefix` | `bbjob` | Prefix of Docker job names. |
| `dockerTrim` | `false` | After each job's Docker step, fstrim Docker Desktop's WSL data disk (Windows), also for jobs without a Docker job. |
| `gitPath`, `ghPath`, `dockerPath` | empty | Executable paths; empty finds them on PATH. |

## Constraints

- Only environments on the bb server's own machine are handled; `finish`
  refuses others.
- Only `github.com` pull requests. `gh` must be signed in on the server
  machine.
- Primary checkouts are never removed; their jobs only release Docker
  resources.
- A Docker job name registered under one prefix is held if the prefix
  setting changes before cleanup.
- The plugin's queue and locks live in one bb server. Stop any other cleanup
  worker (such as the standalone script) before turning the schedule on.
- `list` shows each job's Docker result under `Docker:`. `sweep --dry-run`
  does not change the last-sweep status.
