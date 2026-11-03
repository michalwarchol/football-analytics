#!/usr/bin/env bash
# Manual daily workflow. check makes no provider calls and stores no predictions.
# execute synchronizes FootyStats and may store new prospective rows.
set -euo pipefail
cd "$(dirname "$0")/.."
mode="${1:-}"
if [[ "$mode" != "check" && "$mode" != "execute" ]]; then
  echo "Usage: scripts/daily.sh check|execute" >&2
  exit 2
fi
shift
if [[ "${1:-}" == "--" ]]; then
  shift
fi
exec uv run --directory services/ml python -m football_analytics_ml.cli.prospective daily --mode "$mode" "$@"
