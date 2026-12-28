# pi-oracle

Ask ChatGPT or Grok about your project from [Pi](https://pi.dev) and keep working while it answers. Pi saves the reply and any files it can download, then notifies your session. You can ask follow-up questions in the same conversation.

**Pi uploads the selected project files to the website you choose.** If you only want a few files reviewed, name them in your request.

## Get started

- Node.js `>=24.22.3 <25 || >=26.13.1`
  CI qualifies Node 26; Node 24 is best-effort only with no support guarantee.
- Pi 1.9 or later (official Pi or [Fitch Pi](https://github.com/fitchmultz/pi))
- A ChatGPT or Grok account and a desktop browser window for sign-in

```sh
pi install npm:pi-oracle
pi
```

In Pi, run `/oracle-auth chatgpt` or `/oracle-auth grok`. A separate browser window opens for you to sign in. Pi saves that sign-in for future requests. If it can't find Chrome or Chromium, it installs Chrome for Testing.

Try a review in your project:

```text
/oracle Ask ChatGPT to review the CSV export code and its tests. Which edge cases are missing?
```

Pi gives you a job ID. Use it to ask a follow-up after the reply arrives:

```text
/oracle-followup <job-id> Write a regression test for the first case.
```

`/oracle` and `/oracle-followup` are prompts that guide the Pi agent. To continue a ChatGPT conversation started outside Pi, include its conversation ID or `https://chatgpt.com/c/…` URL in an `/oracle` request.

## Manage jobs

These commands work directly in Pi:

| Command                                       | What it does                                                                               |
| --------------------------------------------- | ------------------------------------------------------------------------------------------ |
| `/oracle-auth chatgpt` or `/oracle-auth grok` | Sign in or refresh a saved login.                                                          |
| `/oracle-status`                              | Check sign-in and recent jobs. Add a job ID for details or `--all` for other projects.     |
| `/oracle-read <job-id>`                       | Read the answer and find downloaded files.                                                 |
| `/oracle-cancel <job-id>`                     | Stop an active job.                                                                        |
| `/oracle-clean <job-id>`                      | Remove a finished job's local files. Use `all` instead of an ID to clean up finished jobs. |

## Compatibility and limits

The default is ChatGPT's Pro tier. Ask for another tier or for Grok if your account doesn't offer it. Available options depend on the website and your subscription. Both providers support file downloads. The compressed upload limit is 512 MiB for ChatGPT and 150 MiB for Grok.

Apple Silicon macOS and Linux are actively tested. Windows (`win32`) is supported on a best-effort basis and is not tested in CI. Please file an issue or open a PR if you hit a Windows bug.

## More docs

- [Provider options, configuration and agent tools](https://github.com/fitchmultz/pi-oracle/blob/main/docs/reference.md)
- [How jobs and sign-in work](https://github.com/fitchmultz/pi-oracle/blob/main/docs/ORACLE_DESIGN.md) · [Platform checks](https://github.com/fitchmultz/pi-oracle/blob/main/docs/platform-smoke.md)
- [Changelog](https://github.com/fitchmultz/pi-oracle/blob/main/CHANGELOG.md) · [MIT license](https://github.com/fitchmultz/pi-oracle/blob/main/LICENSE)
- **For AI agents:** see [AGENTS.md](https://github.com/fitchmultz/pi-oracle/blob/main/AGENTS.md) for the architecture map, invariants, and verification commands.
