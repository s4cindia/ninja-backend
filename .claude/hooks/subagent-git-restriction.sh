#!/bin/bash
# ============================================================================
# Subagent Git Restriction
# ============================================================================
# Sub-agents (Agent-tool calls, including "fork") must never commit, push,
# or open/mutate a GitHub PR themselves -- git operations go through the
# main session only, after its own review and leak check.
#
# PreToolUse hook input carries agent_id/agent_type only when the tool call
# originates inside a subagent; the main session's own calls carry neither.
# That is the enforcement point: block git commit/push and any PR-mutating
# `gh pr` subcommand when agent_id is present, regardless of branch or
# command shape. Read-only git/gh (status/diff/log/branch/fetch, gh pr
# list/view/diff/checks) is left untouched.
# ============================================================================

INPUT=$(cat)
AGENT_ID=$(echo "$INPUT" | jq -r '.agent_id // empty')

# Only the main session (no agent_id) may commit/push/open PRs.
if [ -z "$AGENT_ID" ]; then
  exit 0
fi

COMMAND=$(echo "$INPUT" | jq -r '.tool_input.command // empty')

if echo "$COMMAND" | grep -qE "^git (commit|push)" || echo "$COMMAND" | grep -qE "^gh pr (create|edit|merge|close|reopen|review|comment|ready)"; then
  cat >&2 <<EOF
🚫 Sub-agents may not run git commit, git push, or a PR-mutating 'gh pr' command.

Detected command: $COMMAND

Report your findings/diffs back to the main session instead -- it performs
all git commit/push/PR operations itself, after its own review and leak
check.
EOF
  exit 2
fi

exit 0
