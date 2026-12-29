# This machine

You are on a shared Linux workstation on AWS. Other agents may be working on it, and it turns itself off when nothing is running, so don't leave servers or watchers behind.

- You have no sudo. Docker works and runs as your user.
- Files under `/home/agent` survive a stop and start.
- To keep the machine on for exactly as long as a command runs: `ws-lease run -- <command>`.
