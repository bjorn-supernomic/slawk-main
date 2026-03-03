#!/usr/bin/env bash
set -euo pipefail

if [[ -z "${DEV_AGENT_COMMAND:-}" ]]; then
  echo "DEV_AGENT_COMMAND secret is not configured."
  exit 2
fi

echo "Executing developer agent command for issue #${ISSUE_NUMBER:-unknown}"
bash -lc "${DEV_AGENT_COMMAND}"
