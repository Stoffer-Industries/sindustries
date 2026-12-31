#!/usr/bin/env bash
# Install local pre-commit and pre-push hooks.
#
# Cloud-readiness AC2 source-control guard. The pre-commit hook scans the
# staged diff before each commit; a non-zero exit blocks the commit with the
# secret name + file path in the gitleaks output. CI runs the same scan as a
# separate job (see .github/workflows/ci.yml gitleaks job).
#
# The hook does NOT run gitleaks itself: it calls the shared entrypoint
# infra/cloud/scripts/run-secret-scan.sh, which the CI job and the
# contract test also call, so the config, the flags and the failure
# behaviour cannot drift between the local guard and the merge gate
# (task 2b3962b1).
#
# The same installer also wires the PUBLISH GUARD (task b96af03b, AC2):
#
#   * pre-commit  runs scripts/ops/publish-guard.sh --staged, which resolves
#                 the exact staged path set and REFUSES - offending path
#                 named, the path dropped from the index - when any staged
#                 path is under `.openclaw/` or `memory/`. Those are local
#                 agent scratch and daily-memory files; publishing them into
#                 this PUBLIC repo exposed two depot TLS private keys on
#                 2026-12-15.
#   * pre-push    runs scripts/ops/publish-guard.sh --push, which refuses to
#                 push a history that carries those paths. This gate holds
#                 even on a checkout whose hooks were never installed.
#
# `.gitignore` is NOT the control: it does not stop `git add -f`, a
# programmatic `git add <path>`, or `git commit -a` of an already-tracked
# path. The publish guard is the source-level rule.
#
# A pre-commit hook that this installer did not write is PRESERVED, not
# overwritten: it is moved to `pre-commit.preexisting` and delegated to from
# the installed hook. The workspace repo's `openclaw-sindustries-main-guard`
# hook lives in the same file, and silently replacing it would remove the
# guard that refuses commits in the Edge-managed canonical checkout.
#
# Install: ./scripts/install-hooks.sh
# Uninstall: rm .git/hooks/pre-commit .git/hooks/pre-push
#            (and .git/hooks/pre-commit.preexisting to drop the preserved one)
#
# Requirements: gitleaks >= 8.19 on PATH (the entrypoint uses the `git`,
# `dir` and `protect` subcommands). The script does NOT install gitleaks —
# install it yourself (brew install gitleaks, scoop install gitleaks, or
# grab a release from https://github.com/gitleaks/gitleaks). The script
# fails fast if gitleaks is not on PATH.

set -euo pipefail

CONFIG_PATH=".gitleaks.toml"
ENTRYPOINT="infra/cloud/scripts/run-secret-scan.sh"
PUBLISH_GUARD="scripts/ops/publish-guard.sh"
HOOK_MARKER="publish-guard-hook: installed by scripts/install-hooks.sh"

if ! command -v gitleaks >/dev/null 2>&1; then
  echo "install-hooks.sh: gitleaks not found on PATH" >&2
  echo "  brew install gitleaks        # macOS" >&2
  echo "  scoop install gitleaks       # Windows" >&2
  echo "  https://github.com/gitleaks/gitleaks/releases" >&2
  exit 1
fi

if ! command -v git >/dev/null 2>&1; then
  echo "install-hooks.sh: git not found on PATH" >&2
  exit 1
fi

if [[ ! -f "$CONFIG_PATH" ]]; then
  echo "install-hooks.sh: missing $CONFIG_PATH — refusing to install a hook without a config" >&2
  exit 1
fi

if [[ ! -f "$ENTRYPOINT" ]]; then
  echo "install-hooks.sh: missing $ENTRYPOINT — refusing to install a hook without the shared entrypoint" >&2
  exit 1
fi

if [[ ! -f "$PUBLISH_GUARD" ]]; then
  echo "install-hooks.sh: missing $PUBLISH_GUARD — refusing to install a hook without the publish guard" >&2
  exit 1
fi

if ! git rev-parse --git-dir >/dev/null 2>&1; then
  echo "install-hooks.sh: not inside a git worktree (.git not found)" >&2
  exit 1
fi

# Resolve the hooks directory from git rather than assuming `.git` is a
# directory: in a linked worktree `.git` is a FILE, and the hooks directory
# is the one in the common git dir, shared with every other worktree.
HOOKS_DIR="$(git rev-parse --git-path hooks)"
case "$HOOKS_DIR" in
  /*) : ;;
  *) HOOKS_DIR="$(git rev-parse --show-toplevel)/$HOOKS_DIR" ;;
esac
mkdir -p "$HOOKS_DIR"

HOOK_PATH="$HOOKS_DIR/pre-commit"
PRESERVED_HOOK="$HOOKS_DIR/pre-commit.preexisting"
PRE_PUSH_PATH="$HOOKS_DIR/pre-push"
PRESERVED_PRE_PUSH="$HOOKS_DIR/pre-push.preexisting"

# Preserve a hook this installer did not write. Moving it aside (and
# delegating to it below) is the only safe answer: overwriting it would
# silently remove whatever protection it carried.
preserve_foreign_hook() {
  local hook_path="$1"
  local preserved_path="$2"
  if [[ ! -f "$hook_path" ]]; then
    return 0
  fi
  if grep -q "$HOOK_MARKER" "$hook_path" 2>/dev/null; then
    return 0   # our own hook - it is replaced below
  fi
  if [[ -f "$preserved_path" ]]; then
    echo "install-hooks.sh: refusing to overwrite the foreign hook at $hook_path" >&2
    echo "  a preserved hook already exists at $preserved_path; merge them by hand" >&2
    return 1
  fi
  mv "$hook_path" "$preserved_path"
  echo "install-hooks.sh: preserved the existing hook at $hook_path as $preserved_path"
}

preserve_foreign_hook "$HOOK_PATH" "$PRESERVED_HOOK" || exit 1
preserve_foreign_hook "$PRE_PUSH_PATH" "$PRESERVED_PRE_PUSH" || exit 1

cat > "$HOOK_PATH" <<'HOOK'
#!/usr/bin/env bash
# Pre-commit publish guard + secret scan — installed by scripts/install-hooks.sh.
# publish-guard-hook: installed by scripts/install-hooks.sh
# Do not edit by hand; rerun the installer to update.
#
# The scan itself lives in the shared entrypoint, which the CI merge gate
# also runs, so the local guard and the merge gate cannot drift apart.
#
# This hook also preserves the openclaw-sindustries-main-guard hook: when a
# hook that this installer did not write was in place, it is kept at
# `pre-commit.preexisting` and delegated to below, so installing this hook
# never removes an existing protection.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
HOOKS_DIR="$(git rev-parse --git-path hooks)"

# 1. A hook this installer did not write is delegated to, never discarded.
if [ -f "$HOOKS_DIR/pre-commit.preexisting" ]; then
  bash "$HOOKS_DIR/pre-commit.preexisting" || exit 1
fi

# 2. The publish guard (task b96af03b): resolve the exact staged path set and
#    refuse - offending path named, the path dropped from the index - when
#    any staged path is under `.openclaw/` or `memory/`.
if [ -f scripts/ops/publish-guard.sh ]; then
  bash scripts/ops/publish-guard.sh --staged || exit 1
else
  # Fail closed: a guard that cannot be found cannot decide, and a path set
  # it cannot resolve is a refusal per its own contract - not a warning that
  # lets the commit through.
  echo "pre-commit: scripts/ops/publish-guard.sh is missing - REFUSING (fail closed, the publish guard cannot be bypassed by removing it)" >&2
  exit 1
fi

# 3. The secret scan.
if ! command -v gitleaks >/dev/null 2>&1; then
  echo "pre-commit: gitleaks is not on PATH; blocking the commit" >&2
  echo "  install with brew/scoop, then rerun scripts/install-hooks.sh" >&2
  exit 1
fi

exec bash infra/cloud/scripts/run-secret-scan.sh --staged
HOOK

chmod +x "$HOOK_PATH"

cat > "$PRE_PUSH_PATH" <<'HOOK'
#!/usr/bin/env bash
# Pre-push publish guard — installed by scripts/install-hooks.sh.
# publish-guard-hook: installed by scripts/install-hooks.sh
# Do not edit by hand; rerun the installer to update.
#
# The commit-time guard refuses a bad COMMIT; this one refuses a bad PUSH, so
# the control still holds on a checkout whose commit hooks were never
# installed and on a branch that was committed elsewhere.

set -euo pipefail

REPO_ROOT="$(git rev-parse --show-toplevel)"
cd "$REPO_ROOT"
HOOKS_DIR="$(git rev-parse --git-path hooks)"

if [ -f "$HOOKS_DIR/pre-push.preexisting" ]; then
  bash "$HOOKS_DIR/pre-push.preexisting" || exit 1
fi

if [ -f scripts/ops/publish-guard.sh ]; then
  bash scripts/ops/publish-guard.sh --push || exit 1
else
  # Fail closed, matching the pre-commit hook above: a missing guard cannot
  # resolve the path set, so it must refuse, not warn and let the push through.
  echo "pre-push: scripts/ops/publish-guard.sh is missing - REFUSING (fail closed, the publish guard cannot be bypassed by removing it)" >&2
  exit 1
fi
HOOK

chmod +x "$PRE_PUSH_PATH"

echo "install-hooks.sh: pre-commit hook installed at $HOOK_PATH"
echo "install-hooks.sh: pre-push hook installed at $PRE_PUSH_PATH"
echo "  config:        $CONFIG_PATH"
echo "  publish guard: $PUBLISH_GUARD"
echo "  gitleaks:      $(command -v gitleaks) ($(gitleaks version 2>/dev/null | head -1 || echo unknown))"
echo "  to uninstall:  rm $HOOK_PATH $PRE_PUSH_PATH"
if [ -f "$PRESERVED_HOOK" ]; then
  echo "  preserved hook: $PRESERVED_HOOK (delegated to by the installed hook)"
fi
