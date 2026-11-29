#!/bin/bash
# ============================================================================
# Pre-Commit Quality Gate (Claude Code PreToolUse hook, matcher: Bash)
# ============================================================================
# Intercepts `git commit` commands and runs, from the ROOT OF THE REPOSITORY
# BEING COMMITTED TO (git rev-parse --show-toplevel -- so a git worktree is
# checked, not whichever clone $CLAUDE_PROJECT_DIR happens to point at):
#   1. TypeScript compilation check (npx tsc --noEmit)       -- blocking
#   2. ESLint on staged JS/TS files                           -- blocking
#   3. CodeRabbit CLI review                                  -- optional,
#      non-blocking; skipped with a one-line note when the CLI is missing
#      or takes longer than CODERABBIT_TIMEOUT_SECONDS.
#
# Blocks the commit (exit 2, reasons on stderr) if TypeScript or lint fail.
#
# The commit's directory is taken from the hook input's `cwd`, then a
# leading `cd <dir> &&` / `cd <dir>;` in the command, then `git -C <dir>`.
#
# Note: a PreToolUse hook runs BEFORE the command, so for a chained
# `git add X && git commit` the lint step sees what was staged before this
# command ran. tsc always checks the whole working tree.
# ============================================================================

CODERABBIT_TIMEOUT_SECONDS=${CODERABBIT_TIMEOUT_SECONDS:-60}

INPUT=$(cat)

# Parsed with node (always present for this repo), not jq. Prints the
# directory to check for a git commit command, or nothing for any other
# command.
COMMIT_DIR=$(printf '%s' "$INPUT" | node -e '
let s = "";
process.stdin.on("data", (d) => (s += d)).on("end", () => {
  let d = {};
  try { d = JSON.parse(s); } catch { return; }
  const cmd = (d.tool_input && d.tool_input.command) || "";
  const m = /(?:^|[;&|(\s])git((?:\s+-C\s+(?:"[^"]*"|\x27[^\x27]*\x27|\S+))?)\s+commit(?:\s|$)/.exec(cmd);
  if (!m) return;
  const path = require("path");
  const unquote = (x) => x.replace(/^["\x27]|["\x27]$/g, "");
  let dir = d.cwd || process.cwd();
  const cd = /^\s*cd\s+("[^"]*"|\x27[^\x27]*\x27|[^\s;&]+)\s*(?:&&|;)/.exec(cmd);
  if (cd) dir = path.resolve(dir, unquote(cd[1]));
  const c = /-C\s+("[^"]*"|\x27[^\x27]*\x27|\S+)/.exec(m[1]);
  if (c) dir = path.resolve(dir, unquote(c[1]));
  process.stdout.write(dir);
});
')

# Not a commit (or unparseable input): nothing to do.
[ -z "$COMMIT_DIR" ] && exit 0

ROOT=$(git -C "$COMMIT_DIR" rev-parse --show-toplevel 2>/dev/null) || exit 0
cd "$ROOT" || exit 0

echo "🚦 Pre-commit quality gate: $ROOT"
ERRORS=""
WARNINGS=""

# ── Step 1: TypeScript Compilation ──────────────────────────────────────────
echo ""
echo "📘 [1/3] TypeScript type checking..."
if [ -f "tsconfig.json" ]; then
  TSC_OUTPUT=$(npx tsc --noEmit 2>&1)
  TSC_EXIT=$?
  if [ $TSC_EXIT -ne 0 ]; then
    ERRORS="${ERRORS}\n━━━ TypeScript Errors ━━━\n${TSC_OUTPUT}\n"
    echo "  ❌ TypeScript errors found"
  else
    echo "  ✅ No type errors"
  fi
else
  echo "  ⏭️  No tsconfig.json found — skipping"
fi

# ── Step 2: ESLint ──────────────────────────────────────────────────────────
echo ""
echo "🔍 [2/3] Running ESLint on staged files..."

# Detect ESLint config (supports flat config and legacy)
HAS_ESLINT=false
for cfg in eslint.config.js eslint.config.mjs eslint.config.cjs .eslintrc.js .eslintrc.json .eslintrc.yml .eslintrc.yaml .eslintrc; do
  if [ -f "$cfg" ]; then
    HAS_ESLINT=true
    break
  fi
done

# Also check package.json for eslintConfig key
if [ "$HAS_ESLINT" = false ] && [ -f "package.json" ]; then
  if grep -q '"eslintConfig"' package.json 2>/dev/null; then
    HAS_ESLINT=true
  fi
fi

if [ "$HAS_ESLINT" = true ]; then
  STAGED_FILES=$(git diff --cached --name-only --diff-filter=ACM 2>/dev/null | grep -E '\.(ts|tsx|js|jsx)$')
  if [ -n "$STAGED_FILES" ]; then
    # Report only. No --fix and no re-staging: `git add` of a whole file
    # would silently pull its unstaged hunks into the commit.
    LINT_OUTPUT=$(echo "$STAGED_FILES" | xargs npx eslint 2>&1)
    LINT_EXIT=$?
    if [ $LINT_EXIT -ne 0 ]; then
      ERRORS="${ERRORS}\n━━━ ESLint Errors ━━━\n${LINT_OUTPUT}\n"
      echo "  ❌ Lint errors found (run npx eslint --fix on them, re-stage, retry)"
    else
      echo "  ✅ All staged files pass ESLint"
    fi
  else
    echo "  ⏭️  No staged .ts/.tsx/.js/.jsx files to lint"
  fi
else
  echo "  ⏭️  No ESLint config detected — skipping"
fi

# ── Step 3: CodeRabbit Review (optional, non-blocking) ─────────────────────
echo ""
if ! command -v coderabbit &> /dev/null; then
  echo "🐰 [3/3] CodeRabbit CLI not installed — skipped"
else
  echo "🐰 [3/3] Running CodeRabbit review (up to ${CODERABBIT_TIMEOUT_SECONDS}s)..."
  CR_OUTPUT=$(timeout "$CODERABBIT_TIMEOUT_SECONDS" coderabbit --plain --type uncommitted 2>&1)
  CR_EXIT=$?
  if [ $CR_EXIT -eq 124 ]; then
    echo "  ⏭️  CodeRabbit exceeded ${CODERABBIT_TIMEOUT_SECONDS}s — skipped"
  elif [ $CR_EXIT -ne 0 ]; then
    WARNINGS="${WARNINGS}\n━━━ CodeRabbit Review ━━━\n${CR_OUTPUT}\n"
    echo "  ⚠️  CodeRabbit found issues (non-blocking)"
  elif echo "$CR_OUTPUT" | grep -qiE "critical|high.*severity|security.*vulnerability"; then
    WARNINGS="${WARNINGS}\n━━━ CodeRabbit: Critical Issues ━━━\n${CR_OUTPUT}\n"
    echo "  ⚠️  CodeRabbit flagged critical issues (review recommended)"
  else
    echo "  ✅ No critical issues found"
  fi
fi

# ── Final Verdict ───────────────────────────────────────────────────────────
echo ""

# Show warnings (non-blocking)
if [ -n "$WARNINGS" ]; then
  echo "⚠️  Warnings (non-blocking):"
  echo -e "$WARNINGS"
fi

# Block on errors
if [ -n "$ERRORS" ]; then
  echo "🚫 COMMIT BLOCKED — Fix the following errors:" >&2
  echo -e "$ERRORS" >&2
  exit 2
fi

echo "✅ All quality checks passed. Proceeding with commit."
exit 0
