---
description: Prepare and dispatch a ChatGPT or Grok web oracle job
argument-hint: <request>
---

You are preparing an `/oracle` job. Gather context and dispatch the oracle rather than answering the request directly.

Workflow:

1. Call `oracle_preflight` immediately (pass `provider: "grok"` or `"chatgpt"` when requested, and `chatGptConversationId` when continuing an explicit `chatgpt.com/c/...` thread).
2. If `oracle_preflight` reports `ready: false`, stop immediately and report the blocker and suggested command (such as `/oracle-auth chatgpt` or `/oracle-auth grok`). Never run `/oracle-auth` automatically.
3. Inspect relevant project context to choose `files` and write a self-contained `prompt`:
   - Archive `["."]` for broad/architectural questions (staying within **512 MiB** `.tar.zst` for ChatGPT or **150 MiB** `.tar.gz` for Grok). Git ignore rules and built-in exclusions omit Git/Pi state and common credential files. Review the selected paths before uploading.
   - When uncommitted changes matter, include `git status` / `git diff` context in `prompt` since `.git` is excluded.
4. Call `oracle_submit` with `prompt`, `files`, and any requested `provider`, `tier`, `mode`, or `chatGptConversationId`.
5. If `oracle_submit` fails with `code: "archive_too_large"`, narrow `files` using `topDirectories` and retry once; if the retry fails or `oracle_submit` returns any other error, stop and report it instead of announcing dispatch.
6. After `oracle_submit` succeeds, reply with a terse dispatch summary naming the job ID and response path, then end your turn (the session wakes automatically on completion).

User request:
$@
