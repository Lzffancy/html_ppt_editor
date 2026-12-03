#!/usr/bin/env bash
# 一键跑全部回归。需要 Node 18+ 和 Edge/Chrome。
set -e
cd "$(dirname "$0")"

echo "── 后端单元测试"
python tests/test_server.py

echo ""
echo "── 端到端（会启动本地服务）"
python server.py > /tmp/ppt-server.log 2>&1 &
SRV=$!
trap 'kill $SRV 2>/dev/null || true' EXIT
sleep 2

node tests/e2e.mjs
