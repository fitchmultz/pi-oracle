#!/usr/bin/env bash
set -euo pipefail

if [[ "$#" -gt 2 ]]; then
  printf 'Usage: %s [actionlint-bin] [shellcheck-bin]\n' "$0" >&2
  exit 2
fi

actionlint_arg="${1:-actionlint}"
shellcheck_arg="${2:-shellcheck}"
if ! actionlint_bin="$(command -v -- "$actionlint_arg")"; then
  printf 'actionlint binary not found or not executable: %s\n' "$actionlint_arg" >&2
  exit 1
fi
if ! shellcheck_bin="$(command -v -- "$shellcheck_arg")"; then
  printf 'shellcheck binary not found or not executable: %s\n' "$shellcheck_arg" >&2
  exit 1
fi

"$actionlint_bin" -version >/dev/null
"$shellcheck_bin" --version >/dev/null

shopt -s nullglob
strict_workflows=()
npm_version_workflow=""
for wf in .github/workflows/*.yml .github/workflows/*.yaml; do
  if [[ "$wf" == ".github/workflows/npm-version.yml" ]]; then
    npm_version_workflow="$wf"
  else
    strict_workflows+=("$wf")
  fi
done
if [[ "${#strict_workflows[@]}" -eq 0 ]]; then
  printf 'No workflows found for strict actionlint\n' >&2
  exit 1
fi
if [[ -z "$npm_version_workflow" ]]; then
  printf 'Expected .github/workflows/npm-version.yml not found\n' >&2
  exit 1
fi

"$actionlint_bin" -shellcheck "$shellcheck_bin" "${strict_workflows[@]}"
awk '
  /^concurrency:[[:space:]]*$/ { in_conc = 1; next }
  in_conc && /^[^[:space:]#]/ { in_conc = 0 }
  in_conc && /^[[:space:]]+queue:/ {
    count++
    if ($0 ~ /^[[:space:]]+queue:[[:space:]]*max([[:space:]]+#.*|[[:space:]]*)?$/) valid++
  }
  END { exit(count == 1 && valid == 1 ? 0 : 1) }
' "$npm_version_workflow"
"$actionlint_bin" -shellcheck "$shellcheck_bin" \
  -ignore 'unexpected key "queue" for "concurrency" section' \
  "$npm_version_workflow"
