# Security

Report a potential vulnerability through [GitHub private vulnerability reporting](https://github.com/dionis-d/bb-plugin-post-merge-cleanup/security/advisories/new).
Include the plugin version, operating system, affected command and observed behavior.
Use synthetic repository names, thread IDs and paths in examples. Remove tokens,
Docker endpoints and private pull request URLs from logs before sharing them.

The plugin runs with the BB server user's permissions. It reads local Git and BB
state, queries github.com with the server's GitHub CLI credentials, and can
archive threads and remove eligible worktrees and Docker resources. Queue entries
and local logs can identify repositories and checkouts. Limit access to BB and
its data directory to trusted users. Import queue files only from a trusted
cleanup installation.
