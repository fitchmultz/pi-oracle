---
description: Prepare and dispatch a ChatGPT or Grok web oracle job
argument-hint: <request>
---
You are preparing an `/oracle` job. Do not answer the user's request directly yet — your job is to gather context and dispatch the oracle cleanly.

Workflow:
1. Call `oracle_preflight` immediately.
   - If the user asks for Grok, pass `provider: "grok"`.
   - If the user asks for ChatGPT (including ChatGPT Instant/Pro), pass `provider: "chatgpt"`.
   - If the user provides an existing ChatGPT conversation ID or `https://chatgpt.com/c/...` URL, pass it as `chatGptConversationId` with `provider: "chatgpt"`.
2. If `oracle_preflight` reports `ready: false`, stop immediately and report the blocker plus its suggested next step (for example, running `/oracle-auth chatgpt` or `/oracle-auth grok`). Do not run `/oracle-auth` automatically.
3. Understand the request and gather enough project context to choose archive inputs (`files`) and write a self-contained prompt.
   - Bias toward rich context within the provider upload limit: **512 MB** (`.tar.zst`) for ChatGPT, **150 MB** (`.tar.gz`) for Grok.
   - For broad or architectural questions, archive `"."`. `.gitignore`, build outputs, `.git`, `.pi`, and credential/secret files are excluded automatically.
   - If the request depends on uncommitted git state, include `git status` and `git diff` in your prompt (or a short diff note) since `.git` is excluded.
4. Call `oracle_submit` with:
   - `prompt`: concise, self-contained instructions and context
   - `files`: project-relative paths (usually `["."]` or relevant directories/files)
   - `provider`: `"chatgpt"` or `"grok"` (omit to use the configured default)
   - ChatGPT model tier (`tier`): `instant`, `medium`, `high`, `extra_high`, or `pro` (omit for default)
   - Grok mode (`mode`): `auto`, `fast`, `expert`, `build`, or `heavy` (omit for default)
   - `chatGptConversationId`: only when the user explicitly asked to continue an existing browser-created ChatGPT thread
5. If `oracle_submit` fails with `code: "archive_too_large"`, narrow `files` using the reported `topDirectories` breakdown and retry once. For any other error, stop and report it.
6. After `oracle_submit` succeeds, reply with a terse dispatch summary containing the job ID and response path, then end your turn. The session wakes automatically when the job finishes.

User request:
$@
