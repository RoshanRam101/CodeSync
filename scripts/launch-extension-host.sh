#!/usr/bin/env bash
# Launch one isolated CodeSync Extension Development Host.
# Cursor/Grok Build's debugger cannot do this: extensionHost sessions
# reuse the current Electron window and ignore --user-data-dir.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"
HOST_ID="${1:-}"

if [[ "$HOST_ID" != "a" && "$HOST_ID" != "b" ]]; then
  echo "Usage: $0 <a|b>" >&2
  exit 1
fi

if [[ "$HOST_ID" == "a" ]]; then
  WORKSPACE="$ROOT/fixtures/workspace-a"
else
  WORKSPACE="$ROOT/fixtures/workspace-b"
fi

USER_DATA="$ROOT/.vscode-test-user-data/host-$HOST_ID"
EXT_DIR="$ROOT/.vscode-test-user-data/host-$HOST_ID-extensions"
EXT_PATH="$ROOT/apps/vscode-extension"

mkdir -p "$USER_DATA" "$EXT_DIR"

resolve_editor_bin() {
  if [[ -n "${CODESYNC_EDITOR_BIN:-}" && -x "${CODESYNC_EDITOR_BIN}" ]]; then
    printf '%s\n' "$CODESYNC_EDITOR_BIN"
    return 0
  fi

  local running
  running="$(ps -x -o command= 2>/dev/null | awk '/\.app\/Contents\/MacOS\/Cursor$/ {print $1; exit}')"
  if [[ -n "$running" && -x "$running" ]]; then
    printf '%s\n' "$running"
    return 0
  fi

  local candidate
  for candidate in \
    "/Applications/Grok Build.app/Contents/MacOS/Cursor" \
    "/Applications/Cursor.app/Contents/MacOS/Cursor" \
    "$HOME/Applications/Grok Build.app/Contents/MacOS/Cursor" \
    "$HOME/Applications/Cursor.app/Contents/MacOS/Cursor"
  do
    if [[ -x "$candidate" ]]; then
      printf '%s\n' "$candidate"
      return 0
    fi
  done

  echo "Could not find Cursor or Grok Build. Set CODESYNC_EDITOR_BIN to the editor binary." >&2
  exit 1
}

EDITOR_BIN="$(resolve_editor_bin)"

# The Cursor CLI forwards to the already-running window when these are set
# (including from the integrated terminal). Force a new Electron process.
unset VSCODE_IPC_HOOK_CLI
unset VSCODE_PID
unset ELECTRON_RUN_AS_NODE
unset CURSOR_CLI

echo "[codesync] host=$HOST_ID"
echo "[codesync] editor=$EDITOR_BIN"
echo "[codesync] user-data=$USER_DATA"
echo "[codesync] extensions=$EXT_DIR"
echo "[codesync] workspace=$WORKSPACE"

"$EDITOR_BIN" \
  --user-data-dir="$USER_DATA" \
  --extensions-dir="$EXT_DIR" \
  --extensionDevelopmentPath="$EXT_PATH" \
  --disable-workspace-trust \
  --new-window \
  "$WORKSPACE" \
  >/dev/null 2>>"$USER_DATA/launch.log" &

echo "[codesync] launched pid=$!"
