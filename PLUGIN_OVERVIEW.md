Clean up after merged pull requests without losing work.

## What you get

- Choose **Clean up after merge** in a thread's menu to mark a worktree
  ready, or enable automatic cleanup for selected projects.
- Open **Worktree cleanup** to preview candidates, run a sweep, pause the
  schedule or cancel a queued job.
- A scheduled sweep that archives the thread, removes its worktree and its
  explicitly registered Docker resources once GitHub confirms the merge.
  Use `bb post-merge-cleanup finish` to specify a PR, checkout or Docker job.
- `list`, `sweep --dry-run` and `cancel` commands that show each job's state
  and the reason it is still queued.

## How it stays safe

Nothing is removed unless the PR merged with the exact registered commit, the
thread and its children did no new work, and the checkout is clean, unlocked
and used by no other thread. Docker cleanup only touches resources named for
the job on a local engine. The sweep is off until you turn it on, and a
dry-run mode reports without changing anything.

## Requirements

The BB server uses Git and an authenticated GitHub CLI to verify pull requests
on github.com. Docker cleanup also requires access to a local Docker engine.
Use the Cleanup queue in Settings to preview a sweep or run one manually.
Scheduled and manual sweeps run locally without calling a model.
