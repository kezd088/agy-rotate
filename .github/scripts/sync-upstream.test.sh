#!/usr/bin/env bash
# 用临时 git 仓库测 sync-upstream.sh：合上游、已是最新跳过、冲突停住。
set -euo pipefail

SCRIPT="$(cd "$(dirname "$0")" && pwd)/sync-upstream.sh"
TMP="$(mktemp -d)"
trap 'rm -rf "$TMP"' EXIT

git_init() {
  git -C "$1" init -q -b main
  git -C "$1" config user.name test
  git -C "$1" config user.email test@example.com
}
commit() {
  echo "$2" >"$1/$3"
  git -C "$1" add "$3"
  git -C "$1" commit -q -m "$2"
}
run_sync() {
  (cd "$TMP/fork" && UPSTREAM_URL="$TMP/upstream.git" GITHUB_OUTPUT="$TMP/out" GITHUB_STEP_SUMMARY="$TMP/sum" \
    "$SCRIPT" >/dev/null 2>&1)
}

# 上游、fork 各一份
git init -q --bare -b main "$TMP/upstream.git"
git init -q --bare -b main "$TMP/fork.git"
mkdir -p "$TMP/seed"
git_init "$TMP/seed"
commit "$TMP/seed" init a.txt
git -C "$TMP/seed" push -q "$TMP/upstream.git" main
git clone -q "$TMP/upstream.git" "$TMP/fork"
git -C "$TMP/fork" config user.name test
git -C "$TMP/fork" config user.email test@example.com
git -C "$TMP/fork" remote set-url origin "$TMP/fork.git"
commit "$TMP/fork" fork-only fork.txt
git -C "$TMP/fork" push -q -u origin main

# 1. 上游有新提交：合进 fork，保留 fork 自己的提交，写 latest=1
git clone -q "$TMP/upstream.git" "$TMP/up"
git -C "$TMP/up" config user.name test
git -C "$TMP/up" config user.email test@example.com
commit "$TMP/up" upstream-new b.txt
git -C "$TMP/up" push -q origin main
run_sync
grep -qx 'latest=1' "$TMP/out" || { echo "FAIL 1: latest"; exit 1; }
git -C "$TMP/fork" merge-base --is-ancestor "$(git -C "$TMP/up" rev-parse HEAD)" HEAD || { echo "FAIL 1: 没合上游"; exit 1; }
test -f "$TMP/fork/fork.txt" || { echo "FAIL 1: 丢了 fork 提交"; exit 1; }

# 2. 再跑一次：已是最新，写 latest=0，不多出合并提交
BEFORE="$(git -C "$TMP/fork" rev-parse HEAD)"
: >"$TMP/out"
run_sync
grep -qx 'latest=0' "$TMP/out" || { echo "FAIL 2: latest"; exit 1; }
test "$(git -C "$TMP/fork" rev-parse HEAD)" = "$BEFORE" || { echo "FAIL 2: 记了提交"; exit 1; }

# 3. 冲突：上游和 fork 改同一行，脚本失败，HEAD 不动
commit "$TMP/up" up-change a.txt
git -C "$TMP/up" push -q origin main
commit "$TMP/fork" fork-change a.txt
BEFORE="$(git -C "$TMP/fork" rev-parse HEAD)"
if run_sync; then
  echo "FAIL 3: 冲突应该失败"
  exit 1
fi
test "$(git -C "$TMP/fork" rev-parse HEAD)" = "$BEFORE" || { echo "FAIL 3: 冲突后 HEAD 动了"; exit 1; }
git -C "$TMP/fork" merge --abort 2>/dev/null || true

echo "ok"
