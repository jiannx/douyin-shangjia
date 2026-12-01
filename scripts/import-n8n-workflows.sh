#!/usr/bin/env bash
set -euo pipefail

echo "[n8n:import] 正在导入 /workflows 目录下的全部工作流模板..."
docker compose "$@" exec -T n8n n8n import:workflow --separate --input=/workflows

echo "[n8n:import] 导入完成。请在对应 n8n 实例检查并激活工作流。"
