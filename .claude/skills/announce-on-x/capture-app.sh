#!/bin/sh
# Capture one product window as a PNG for an X ship note.
# Window-only (no desktop, no other apps). Optionally hide other apps first.
#
#   capture-app.sh [--app Sideboard] [--out .context/cli/announce.png] [--hide-others]
set -eu

app="Sideboard"
out=""
hide_others=0

while [ $# -gt 0 ]; do
  case "$1" in
    --app)
      app="${2:?}"
      shift 2
      ;;
    --out)
      out="${2:?}"
      shift 2
      ;;
    --hide-others)
      hide_others=1
      shift
      ;;
    -h|--help)
      echo "usage: capture-app.sh [--app Sideboard] [--out path.png] [--hide-others]" >&2
      exit 0
      ;;
    *)
      echo "unknown arg: $1" >&2
      exit 2
      ;;
  esac
done

if [ -z "$out" ]; then
  mkdir -p .context/cli
  out=".context/cli/announce-$(date +%Y%m%d-%H%M%S).png"
fi

mkdir -p "$(dirname "$out")"

# Resolve the largest on-screen window for this owner (or Electron when Sideboard is absent).
# Prints: windowId\towner
resolve_window() {
  ANNOUNCE_CAPTURE_APP="$1" swift -e '
import CoreGraphics
import Foundation
let want = ProcessInfo.processInfo.environment["ANNOUNCE_CAPTURE_APP"] ?? "Sideboard"
let opts = CGWindowListOption(arrayLiteral: .optionOnScreenOnly, .excludeDesktopElements)
guard let info = CGWindowListCopyWindowInfo(opts, kCGNullWindowID) as? [[String: Any]] else {
  fputs("no windows\n", stderr); exit(1)
}
struct Hit { let id: Int; let owner: String; let area: Double }
var hits: [Hit] = []
for w in info {
  let layer = w[kCGWindowLayer as String] as? Int ?? -1
  if layer != 0 { continue }
  let owner = w[kCGWindowOwnerName as String] as? String ?? ""
  guard let bounds = w[kCGWindowBounds as String] as? [String: Any] else { continue }
  let width = (bounds["Width"] as? NSNumber)?.doubleValue ?? 0
  let height = (bounds["Height"] as? NSNumber)?.doubleValue ?? 0
  if width < 200 || height < 200 { continue }
  let id = w[kCGWindowNumber as String] as? Int ?? 0
  if id == 0 { continue }
  hits.append(Hit(id: id, owner: owner, area: width * height))
}
func best(named name: String) -> Hit? {
  hits.filter { $0.owner == name }.max(by: { $0.area < $1.area })
}
if let hit = best(named: want) {
  print("\(hit.id)\t\(hit.owner)")
  exit(0)
}
if want == "Sideboard", let hit = best(named: "Electron") {
  print("\(hit.id)\t\(hit.owner)")
  exit(0)
}
fputs("no on-screen window for \(want)\n", stderr)
exit(1)
'
}

# Activate, then optionally hide every other visible app (restored after capture).
hidden_file=""
activate_and_maybe_hide() {
  owner="$1"
  osascript >/dev/null <<APPLESCRIPT
tell application "System Events"
  if exists process "$owner" then
    set frontmost of process "$owner" to true
  end if
end tell
delay 0.25
APPLESCRIPT
  if [ "$hide_others" -eq 0 ]; then
    return 0
  fi
  hidden_file=$(mktemp -t announce-hidden)
  osascript <<APPLESCRIPT | tr ',' '\n' | sed '/^$/d' >"$hidden_file"
tell application "System Events"
  set names to {}
  repeat with p in (every process whose background only is false and visible is true)
    set n to name of p
    if n is not "$owner" and n is not "Finder" and n is not "Sideboard" then
      set end of names to n
      set visible of p to false
    end if
  end repeat
  set AppleScript's text item delimiters to ","
  return names as text
end tell
APPLESCRIPT
}

restore_hidden() {
  if [ -z "${hidden_file:-}" ] || [ ! -f "$hidden_file" ]; then
    return 0
  fi
  while IFS= read -r name; do
    [ -n "$name" ] || continue
    osascript >/dev/null 2>&1 <<APPLESCRIPT || true
tell application "System Events"
  if exists process "$name" then set visible of process "$name" to true
end tell
APPLESCRIPT
  done <"$hidden_file"
  rm -f "$hidden_file"
}

row=$(resolve_window "$app")
window_id=$(printf '%s' "$row" | cut -f1)
owner=$(printf '%s' "$row" | cut -f2)

activate_and_maybe_hide "$owner"
trap restore_hidden EXIT INT TERM

# -l window id, -o omit shadow, -x silent. Result is the window only.
screencapture -x -o -l "$window_id" "$out"

if [ ! -s "$out" ]; then
  echo "capture failed: empty file $out" >&2
  exit 1
fi

printf '%s\n' "$out"
