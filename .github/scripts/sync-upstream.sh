#!/usr/bin/env bash
# 把上游 main 合进当前检出的分支；已是最新时写 latest=0，合并后写 latest=1。
# 环境变量：UPSTREAM_URL（默认 riba2534/agy-rotate）、BRANCH（默认 main）、
# GITHUB_OUTPUT、GITHUB_STEP_SUMMARY（本地跑时可缺省）。
set -euo pipefail

UPSTREAM_URL="${UPSTREAM_URL:-https://github.com/riba2534/agy-rotate.git}"
BRANCH="${BRANCH:-main}"

git config user.name "github-actions[bot]"
git config user.email "41898282+github-actions[bot]@users.noreply.github.com"
git remote add upstream "$UPSTREAM_URL" 2>/dev/null || git remote set-url upstream "$UPSTREAM_URL"
git fetch upstream "$BRANCH"

if git merge-base --is-ancestor "upstream/$BRANCH" HEAD; then
  echo "已是最新" >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
  echo "latest=0" >>"${GITHUB_OUTPUT:-/dev/null}"
  exit 0
fi

git merge --no-edit "upstream/$BRANCH"
git log -1 --oneline >>"${GITHUB_STEP_SUMMARY:-/dev/null}"
echo "latest=1" >>"${GITHUB_OUTPUT:-/dev/null}"
