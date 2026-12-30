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

EXPECTED_ACTIONLINT_VERSION="1.7.12"
EXPECTED_SHELLCHECK_VERSION="0.12.0"

actionlint_version="$("$actionlint_bin" -version | head -n 1 | tr -d '\r')"
if [[ "$actionlint_version" != "$EXPECTED_ACTIONLINT_VERSION" ]]; then
  printf 'Expected actionlint %s, got %s (%s)\n' \
    "$EXPECTED_ACTIONLINT_VERSION" "$actionlint_version" "$actionlint_bin" >&2
  exit 1
fi

shellcheck_version="$("$shellcheck_bin" --version | awk '/^version:[[:space:]]*/ { print $2; exit }' | tr -d '\r')"
if [[ "$shellcheck_version" != "$EXPECTED_SHELLCHECK_VERSION" ]]; then
  printf 'Expected shellcheck %s, got %s (%s)\n' \
    "$EXPECTED_SHELLCHECK_VERSION" "$shellcheck_version" "$shellcheck_bin" >&2
  exit 1
fi

shell_scripts=()
while IFS= read -r -d '' script_path; do
  shell_scripts+=("$script_path")
done < <(git ls-files -z '*.sh' '*.bash')
if [[ "${#shell_scripts[@]}" -eq 0 ]]; then
  printf 'No Git-tracked shell scripts found for ShellCheck\n' >&2
  exit 1
fi
"$shellcheck_bin" "${shell_scripts[@]}"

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
if ! queue_line="$(awk '
  /^concurrency:[[:space:]]*(#.*)?$/ { conc_count++; in_conc = 1; next }
  in_conc && /^[^[:space:]#]/ { in_conc = 0 }
  in_conc && /^[[:space:]]+cancel-in-progress:/ {
    cancel_count++
    if ($0 ~ /^[[:space:]]+cancel-in-progress:[[:space:]]*false([[:space:]]+#.*|[[:space:]]*)?$/) cancel_valid++
  }
  in_conc && /^[[:space:]]+queue:/ {
    queue_count++
    if ($0 ~ /^[[:space:]]+queue:[[:space:]]*max([[:space:]]+#.*|[[:space:]]*)?$/) {
      queue_valid++
      queue_line = NR
    }
  }
  END {
    if (conc_count == 1 && cancel_count == 1 && cancel_valid == 1 && queue_count == 1 && queue_valid == 1 && queue_line > 0) {
      print queue_line
      exit 0
    }
    exit 1
  }
' "$npm_version_workflow")" || [[ ! "$queue_line" =~ ^[0-9]+$ ]]; then
  printf '%s: expected concurrency.cancel-in-progress: false and exactly one top-level concurrency.queue: max\n' \
    "$npm_version_workflow" >&2
  exit 1
fi
# Surgical actionlint diagnostic filter per Baseline v1.8 §8: actionlint 1.7.12 does not yet
# recognize GitHub Actions concurrency.queue (rhysd/actionlint#657). Run unfiltered actionlint
# and allow ONLY the single diagnostic on the awk-validated top-level concurrency.queue: max line.
actionlint_rc=0
actionlint_out="$("$actionlint_bin" -oneline -shellcheck "$shellcheck_bin" "$npm_version_workflow" 2>&1)" || actionlint_rc=$?
if [[ "$actionlint_rc" -ne 0 && "$actionlint_rc" -ne 1 ]]; then
  printf '%s\n' "$actionlint_out" >&2
  exit "$actionlint_rc"
fi
if [[ "$actionlint_rc" -eq 0 ]]; then
  if [[ -n "$actionlint_out" ]]; then
    printf '%s\n' "$actionlint_out" >&2
    exit 1
  fi
else
  allowed_re="^\\.github/workflows/npm-version\\.yml:${queue_line}:[0-9]+: unexpected key \"queue\" for \"concurrency\" section"
  unexpected_lines=()
  matched_count=0
  while IFS= read -r diag_line; do
    [[ -n "$diag_line" ]] || continue
    if [[ "$diag_line" =~ $allowed_re ]]; then
      matched_count=$((matched_count + 1))
    else
      unexpected_lines+=("$diag_line")
    fi
  done <<< "$actionlint_out"
  if [[ "${#unexpected_lines[@]}" -gt 0 || "$matched_count" -ne 1 ]]; then
    if [[ "${#unexpected_lines[@]}" -gt 0 ]]; then
      printf '%s\n' "${unexpected_lines[@]}" >&2
    else
      printf '%s: actionlint failed without expected queue diagnostic\n' "$npm_version_workflow" >&2
    fi
    exit 1
  fi
fi

node scripts/check-pins.mjs
