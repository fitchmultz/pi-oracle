# Oracle reference

[Quick start](../README.md) · [Architecture and security](ORACLE_DESIGN.md)

## Providers and uploads

| Website | Choices                                          | Default  | Compressed archive limit |
| ------- | ------------------------------------------------ | -------- | ------------------------ |
| ChatGPT | `instant`, `medium`, `high`, `extra_high`, `pro` | `pro`    | 512 MiB, `.tar.zst`      |
| Grok    | `auto`, `fast`, `expert`, `build`, `heavy`       | `expert` | 150 MiB, `.tar.gz`       |

`/oracle-auth chatgpt` and `/oracle-auth grok` open an isolated window rather than cloning your normal browser profile. Saved browser state lives at `~/.pi/agent/oracle/state/<provider>.json` by default (mode `0600` on POSIX). Repeat sign-in if the site ends the session.

New conversations require at least one project path. Use specific paths to limit the upload; `.` selects the project subject to ignore and exclusion rules. The archive excludes Git history, Pi state and common credential files. Include relevant local changes in the question when the diff matters. Follow-ups can omit files or send updated ones.

The npm install supplies `agent-browser` with native binaries through optional dependencies. It can install Chrome for Testing during sign-in. Archives use `modern-tar` and Node's `node:zlib` for Zstandard or gzip; no system archiver is needed. While jobs are active, `JobWatcher` uses `fs.promises.watch` and a fallback reconciliation timer. The timer stops when there are no tracked jobs. Use `/oracle-status` and `/oracle-read <job-id>` if you miss a notification.

## Configuration

All settings are optional. Global settings go in `~/.pi/agent/oracle.json`. Trusted projects can override `defaults`, `worker`, `artifacts` and `cleanup` in `.pi/oracle.json`. Project `cleanup` overrides apply only to jobs from that project; jobs from other projects use the global retention settings. Browser and authentication settings are global only. These are the defaults from [config.ts](../extensions/oracle/config.ts):

```json
{
  "defaults": {
    "provider": "chatgpt",
    "chatgptTier": "pro",
    "grokMode": "expert"
  },
  "browser": {
    "runMode": "headless",
    "maxConcurrentJobs": 2,
    "idleTimeout": "2m",
    "args": ["--disable-blink-features=AutomationControlled"]
  },
  "auth": {
    "pollMs": 1500,
    "timeoutMs": 600000
  },
  "worker": {
    "pollMs": 4000,
    "completionTimeoutMs": 5400000
  },
  "artifacts": {
    "capture": true
  },
  "cleanup": {
    "completeJobRetentionMs": 1209600000,
    "failedJobRetentionMs": 2592000000
  }
}
```

Use `browser.runMode: "headed"` to see the browser during jobs. Set `artifacts.capture` to `false` to skip downloads.

## Agent tools

The [tool registrations](../extensions/oracle/index.ts) return structured results in `details` and `structuredContent` for codemode. Fields that don't apply to the provider or job may be absent.

1. `oracle_preflight`: pass an optional `provider`, `followUpJobId` for a prior job, or `chatGptConversationId` for a ChatGPT ID or conversation URL. Inspect `ready`, `provider`, `authenticated`, `defaultTier` or `defaultMode`, `archiveFormat` and `maxArchiveBytes`. If not ready, report `blocker` and `nextStep` instead of starting sign-in.
2. `oracle_submit`: send `prompt`, `files`, the same provider or conversation target, and optionally ChatGPT `tier` or Grok `mode`. Success returns `jobId`, `provider`, `status`, `responsePath`, `artifactsDir` and any archive counts. For `archive_too_large`, `archiveBytes` is a lower bound because compression stops as soon as the archive exceeds the limit. Use `topDirectories` to narrow the upload and retry once. After submission, report the ID and end the turn.
3. `oracle_status`: pass `jobId` for `status`, `phase`, `chatUrl`, `responsePath`, `artifactCount` and any `error`. Omit the ID for a `jobs` list (default 20, maximum 100); `includeAllProjects` expands the search.
4. `oracle_read`: pass `jobId` for `responseText`, `responseTruncated`, `responsePath`, `artifacts` and `artifactWarnings`. Read the saved file for the full answer when the preview is truncated.
5. `oracle_cancel`: pass `jobId`; the result includes `jobId`, `status`, `cancelled` and `completedAt`. Already finished jobs return `cancelled: false`.

An ambiguous job prefix returns `code: "ambiguous_job_id"` and `candidateJobIds`. Retry with the full ID of the intended job.
