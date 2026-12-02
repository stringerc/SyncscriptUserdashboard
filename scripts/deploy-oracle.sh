#!/usr/bin/env bash
# deploy-oracle.sh — sync the repo to the Oracle runtime and restart it.
#
# Target is /opt/cortex-runtime (systemd cortex-runtime.service, funnel
# cortex-oracle.tailc088d4.ts.net). NOT ~/syncscript — that copy is stale.
#
# Excludes matter on a 45G disk at ~97%:
#   - tool venvs/node_modules are Mac-arm64 binaries, useless on Linux and
#     ~1.7G of dead weight (removed once already; don't let them return)
#   - .cortex-runtime holds live agent state — never overwrite
set -euo pipefail
cd "$(dirname "$0")/.."

rsync -az --delete \
  --exclude node_modules --exclude .git --exclude dist \
  --exclude .cortex-runtime --exclude '*.log' --exclude '.env*' \
  --exclude '.DS_Store' \
  --exclude 'tools/**/.venv' --exclude 'tools/**/node_modules' \
  --exclude '**/__pycache__' --exclude '*.pyc' \
  --exclude 'adapters/' --exclude '.audit-shots/' \
  --exclude 'integrations/engram_translator/perf_results/' \
  -e ssh ./ oracle:/opt/cortex-runtime/

ssh oracle 'sudo -n systemctl restart cortex-runtime.service && sleep 5 && systemctl is-active cortex-runtime.service && curl -s -o /dev/null -w "oracle:5174 -> %{http_code}\n" http://127.0.0.1:5174/ && df -h / | tail -1'
