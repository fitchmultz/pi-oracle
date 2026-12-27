---
description: Continue an earlier oracle job in the same provider thread
argument-hint: <job-id> <request>
---

You are preparing an `/oracle-followup` job in the prior job's provider thread.

Workflow:

1. Parse `<job-id> <follow-up request>`. If either is missing, stop and reply:
   `Usage: /oracle-followup <job-id> <request>. Find the job ID in the earlier oracle response or via /oracle-status.`
2. Call `oracle_preflight` with `followUpJobId: "<job-id>"`; if `ready: false`, stop and report the blocker and next step.
3. Include `files` (within **512 MiB** for ChatGPT or **150 MiB** for Grok) if code changed or new files are needed; omit `files` for pure conversation follow-ups.
4. Call `oracle_submit` with `followUpJobId`, `prompt`, and optional `files`, `tier`, or `mode`. On `code: "archive_too_large"`, narrow `files` via `topDirectories` and retry once; if the retry fails or `oracle_submit` returns any other error, stop and report it instead of announcing dispatch.
5. After `oracle_submit` succeeds, reply with a terse dispatch summary naming the job ID and response path, then end your turn.

User request:
$@
