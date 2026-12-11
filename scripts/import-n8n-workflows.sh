#!/usr/bin/env bash
set -euo pipefail

exec node --import tsx "$(dirname "$0")/n8n-docker.ts" import "$@"
