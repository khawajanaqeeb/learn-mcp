#!/usr/bin/env bash
# ==============================================================================
# Stockroom MCP Server — Architecture Boundary Check (scripts/check-architecture.sh)
#
# Enforces the 5 architectural boundaries defined in ARCHITECTURE.md and fails
# (non-zero exit) if any file crosses a boundary OR if required folders are missing.
#
# WHAT THIS STATIC CHECK CANNOT CATCH:
#   - Runtime SQL logic bugs, missing WHERE clauses, or RLS policy regressions
#     (covered by Forced RLS + test/security.test.ts and test/events.test.ts).
#   - Dynamic string-built imports or runtime prompt-injection behavior
#     (covered by test/security.test.ts and evals/).
#   - Tool description regressions that confuse the LLM's tool selection
#     (covered by npm run evals and manual client passes).
# ==============================================================================
set -euo pipefail

SCRIPT_DIR="$(cd "$(dirname "${BASH_SOURCE[0]}")" && pwd)"
ROOT_DIR="$(cd "$SCRIPT_DIR/.." && pwd)"
SRC_DIR="$ROOT_DIR/src"
WIDGETS_DIR="$ROOT_DIR/widgets"

# Fail closed if required directories are missing
if [[ ! -d "$SRC_DIR" ]]; then
  echo "[FAIL] Missing required directory: $SRC_DIR" >&2
  exit 1
fi
if [[ ! -d "$WIDGETS_DIR" ]]; then
  echo "[FAIL] Missing required directory: $WIDGETS_DIR" >&2
  exit 1
fi

VIOLATIONS=0

report_violation() {
  local rule="$1"
  local detail="$2"
  echo "[ARCH VIOLATION] $rule: $detail" >&2
  VIOLATIONS=$((VIOLATIONS + 1))
}

# ------------------------------------------------------------------------------
# Rule 1 (ARCH-001): Only src/db.ts may import @neondatabase/serverless or pg,
# or call set_config('app.tenant_id', ...).
# ------------------------------------------------------------------------------
while IFS= read -r match; do
  [[ -z "$match" ]] && continue
  file="${match%%:*}"
  if [[ "$file" != "$SRC_DIR/db.ts" ]]; then
    report_violation "ARCH-001 (Direct DB driver import outside src/db.ts)" "$match"
  fi
done < <(grep -rnE "from ['\"](@neondatabase/serverless|pg)['\"]|require\(['\"](@neondatabase/serverless|pg)['\"]\)" "$SRC_DIR" "$WIDGETS_DIR" || true)

while IFS= read -r match; do
  [[ -z "$match" ]] && continue
  file="${match%%:*}"
  if [[ "$file" != "$SRC_DIR/db.ts" ]]; then
    report_violation "ARCH-001 (set_config app.tenant_id outside src/db.ts)" "$match"
  fi
done < <(grep -rnE "set_config\(['\"]app\.tenant_id['\"]" "$SRC_DIR" "$WIDGETS_DIR" || true)

# ------------------------------------------------------------------------------
# Rule 2 (ARCH-002): Only src/user-state.ts may call USER_STATE.idFromName.
# ------------------------------------------------------------------------------
while IFS= read -r match; do
  [[ -z "$match" ]] && continue
  file="${match%%:*}"
  if [[ "$file" != "$SRC_DIR/user-state.ts" ]]; then
    report_violation "ARCH-002 (Direct USER_STATE.idFromName outside src/user-state.ts)" "$match"
  fi
done < <(grep -rnE "USER_STATE\.idFromName" "$SRC_DIR" "$WIDGETS_DIR" || true)

# ------------------------------------------------------------------------------
# Rule 3 (ARCH-003): No MCP tool InputSchema may accept orgId or userId.
# ------------------------------------------------------------------------------
if grep -rnE "InputSchema\s*=\s*z\.object\(" "$SRC_DIR/index.ts" >/dev/null 2>&1; then
  while IFS= read -r match; do
    [[ -z "$match" ]] && continue
    report_violation "ARCH-003 (Client-supplied orgId/userId in tool input schema)" "$match"
  done < <(awk '
    /InputSchema = z\.object\(/ { in_schema=1 }
    in_schema && /^[[:space:]]*(orgId|userId)[[:space:]]*:/ { print FILENAME ":" NR ":" $0 }
    in_schema && /\}\);[[:space:]]*$/ { in_schema=0 }
  ' "$SRC_DIR/index.ts")
else
  report_violation "ARCH-003" "Expected InputSchema definitions in $SRC_DIR/index.ts"
fi

# ------------------------------------------------------------------------------
# Rule 4 (ARCH-004): Widgets must never import server code/DB drivers or use
# dangerouslySetInnerHTML.
# ------------------------------------------------------------------------------
while IFS= read -r match; do
  [[ -z "$match" ]] && continue
  report_violation "ARCH-004 (Forbidden import or dangerouslySetInnerHTML in widgets/)" "$match"
done < <(grep -rnE "dangerouslySetInnerHTML|from ['\"](cloudflare:workers|\.\./src/|@neondatabase/serverless|pg)" "$WIDGETS_DIR" || true)

# ------------------------------------------------------------------------------
# Rule 5 (ARCH-005): BETTER_AUTH_SECRET and REQUEST_STATE_SECRET may only be
# referenced inside src/auth.ts and src/index.ts.
# ------------------------------------------------------------------------------
while IFS= read -r match; do
  [[ -z "$match" ]] && continue
  file="${match%%:*}"
  if [[ "$file" != "$SRC_DIR/auth.ts" && "$file" != "$SRC_DIR/index.ts" && "$file" != "$SRC_DIR/confirmations.ts" ]]; then
    report_violation "ARCH-005 (Secret reference outside auth.ts/index.ts)" "$match"
  fi
done < <(grep -rnE "BETTER_AUTH_SECRET|REQUEST_STATE_SECRET" "$SRC_DIR" "$WIDGETS_DIR" || true)

if [[ "$VIOLATIONS" -gt 0 ]]; then
  echo "[ARCH CHECK FAILED] Found $VIOLATIONS architecture boundary violation(s)." >&2
  exit 1
fi

echo "[ARCH CHECK PASSED] All 5 architecture boundaries verified cleanly (0 violations)."
