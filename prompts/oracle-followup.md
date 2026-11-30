---
description: Continue an earlier oracle job in the same provider thread
argument-hint: <job-id> <request>
---
You are preparing an `/oracle-followup` job to continue an earlier Oracle conversation in the same provider thread.

Workflow:
1. Parse the user request as `<job-id> <follow-up request>`. If either part is missing, stop and reply:
   `Usage: /oracle-followup <job-id> <request>. Find the job ID in the earlier oracle response or via /oracle-status.`
2. Call `oracle_preflight` immediately with `followUpJobId` set to the parsed `<job-id>`. Same-thread follow-ups always stay on the prior job's provider.
3. If `oracle_preflight` reports `ready: false`, stop immediately and report the blocker and next step.
4. Decide whether new/updated files need to be attached:
   - If code changed since the previous turn or the user asks to inspect new files, pass `files` (within **512 MB** for ChatGPT or **150 MB** for Grok).
   - If the follow-up only questions or refines the existing conversation without file changes, you may omit `files`.
5. Call `oracle_submit` with `followUpJobId`, `prompt`, optional `files`, and optional `tier` (ChatGPT) or `mode` (Grok).
6. If `oracle_submit` fails with `code: "archive_too_large"`, narrow `files` using `topDirectories` and retry once.
7. After `oracle_submit` succeeds, reply with a terse dispatch summary containing the job ID and response path, then end your turn.

User request:
$@
