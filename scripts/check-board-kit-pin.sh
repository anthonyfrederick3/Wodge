#!/usr/bin/env bash
# Fail if the sibling board-kit checkout is not at the pinned revision (and clean).
#
# board-kit ships as a `file:../board-kit` dependency with no registry pin, so a
# drifted OR dirty checkout produces a silently-wrong, non-reproducible build.
# This turns that into a LOUD failure. Run it before `docker build` (deploy path);
# dev-up.sh calls it in --warn mode so a dev is told but not blocked.
#
#   scripts/check-board-kit-pin.sh            # hard: exit 1 on drift/dirty
#   scripts/check-board-kit-pin.sh --warn     # soft: print a warning, exit 0
set -euo pipefail
root="$(cd "$(dirname "$0")/.." && pwd)"
warn=false; [ "${1:-}" = "--warn" ] && warn=true

fail() { $warn && { echo "$1"; exit 0; } || { echo "$1" >&2; exit 1; }; }

pin="$(grep -oiE '[0-9a-f]{40}' "$root/board-kit.pin" | head -1)"
[ -n "$pin" ] || { echo "[board-kit-pin] no SHA in board-kit.pin" >&2; exit 1; }

bk="${BOARD_KIT_DIR:-$root/../board-kit}"
# rev-parse works for a normal repo, a worktree, or a submodule (where .git is a
# FILE, not a directory) — so don't test for a `.git` directory.
if ! git -C "$bk" rev-parse --git-dir >/dev/null 2>&1; then
  fail "[board-kit-pin] no board-kit git checkout at $bk (set BOARD_KIT_DIR) — skipping"
fi

have="$(git -C "$bk" rev-parse HEAD)"
if [ "$have" != "$pin" ]; then
  fail "$(printf '%s\n  fix:  git -C %q fetch && git -C %q checkout %s\n  or:   update board-kit.pin deliberately for the new revision, then rebuild + retest' \
    "[board-kit-pin] board-kit is at ${have:0:12} but board-kit.pin wants ${pin:0:12}" "$bk" "$bk" "$pin")"
fi

# At the right commit but with uncommitted changes the image is still not
# reproducible — the build copies the dirty working tree, not the pinned commit.
if [ -n "$(git -C "$bk" status --porcelain 2>/dev/null)" ]; then
  fail "[board-kit-pin] board-kit is at the pinned commit but has UNCOMMITTED changes — build would not be reproducible"
fi

echo "[board-kit-pin] OK (board-kit at ${pin:0:12}, clean)"
