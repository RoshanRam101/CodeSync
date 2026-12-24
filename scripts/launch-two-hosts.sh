#!/usr/bin/env bash
# Open two independent CodeSync editor processes on macOS.
# Does not start the sync server — it must already be running on :1234.
set -euo pipefail

ROOT="$(cd "$(dirname "$0")/.." && pwd)"

if curl -sf "http://127.0.0.1:1234/health" >/dev/null; then
  echo "[codesync] sync server is up at ws://127.0.0.1:1234"
else
  echo "[codesync] warning: nothing responded at http://127.0.0.1:1234/health" >&2
  echo "[codesync] start it with: npm run start:server" >&2
fi

"$ROOT/scripts/launch-extension-host.sh" a
sleep 1
"$ROOT/scripts/launch-extension-host.sh" b

echo
echo "[codesync] Two isolated editor processes should now be opening."
echo "[codesync] Host A: fixtures/workspace-a (Roshan)"
echo "[codesync] Host B: fixtures/workspace-b (Bob)"
echo "[codesync] Do not use Run and Debug → Extension Host A/B together; Cursor reuses that window."
