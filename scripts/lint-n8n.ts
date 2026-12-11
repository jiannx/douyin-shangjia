import fs from 'node:fs';
import path from 'node:path';

interface N8nNode {
  id: string;
  name: string;
  type: string;
  parameters?: Record<string, unknown>;
}

interface N8nConnectionTarget {
  node: string;
  type: string;
  index: number;
}

interface N8nWorkflow {
  name?: string;
  nodes?: N8nNode[];
  connections?: Record<string, Record<string, N8nConnectionTarget[][]>>;
}

const VALID_STAGE_MODULES = new Set([
  'M1_Discover',
  'M2_PriceCheck',
  'M3_Sourcing',
  'M4_Enrich',
  'M5a_Draft',
  'M5b_Publish',
]);

const HARDCODED_SECRET_PATTERNS = [
  /AIza[0-9A-Za-z_-]{20,}/,
  /sk-[0-9A-Za-z]{20,}/,
  /cli_[0-9a-f]{16,}/i,
];

function hasWorkerTokenHeader(node: N8nNode): boolean {
  const headerParams = (node.parameters?.headerParameters as { parameters?: Array<{ name?: string; value?: string }> } | undefined)
    ?.parameters;
  if (!Array.isArray(headerParams)) return false;
  return headerParams.some(
    param =>
      String(param.name ?? '').toLowerCase() === 'x-worker-token' &&
      String(param.value ?? '').includes('INTERNAL_API_TOKEN'),
  );
}

function getDirectTargets(workflow: N8nWorkflow, sourceName: string): string[] {
  const outputs = workflow.connections?.[sourceName];
  if (!outputs) return [];
  const targets: string[] = [];
  for (const groups of Object.values(outputs)) {
    if (!Array.isArray(groups)) continue;
    for (const branch of groups) {
      if (!Array.isArray(branch)) continue;
      for (const target of branch) targets.push(target.node);
    }
  }
  return targets;
}

export function lintN8nWorkflows(dir = path.resolve('n8n')): { files: number; webhooks: string[]; errors: string[] } {
  const errors: string[] = [];
  const webhookOwners = new Map<string, string>();
  const workflowNames = new Map<string, string>();

  if (!fs.existsSync(dir)) {
    return { files: 0, webhooks: [], errors: [`目录不存在: ${dir}（修复：确认仓库根目录包含 n8n/）`] };
  }

  const files = fs
    .readdirSync(dir)
    .filter(name => name.endsWith('.json'))
    .sort();

  if (files.length === 0) {
    return { files: 0, webhooks: [], errors: [`${dir} 中未找到任何 n8n 工作流 JSON`] };
  }

  for (const file of files) {
    const fullPath = path.join(dir, file);
    const raw = fs.readFileSync(fullPath, 'utf8');

    for (const pattern of HARDCODED_SECRET_PATTERNS) {
      if (pattern.test(raw)) {
        errors.push(`${file}: 检测到疑似硬编码密钥（修复：改用 $env 环境变量引用）`);
      }
    }

    let workflow: N8nWorkflow;
    try {
      workflow = JSON.parse(raw) as N8nWorkflow;
    } catch (error) {
      errors.push(`${file}: JSON 解析失败 (${error instanceof Error ? error.message : String(error)})`);
      continue;
    }

    const workflowName = typeof workflow.name === 'string' ? workflow.name.trim() : '';
    if (!workflowName) {
      errors.push(`${file}: 缺少工作流 name 字段（修复：在顶层添加 "name"）`);
    } else if (workflowNames.has(workflowName)) {
      errors.push(
        `${file}: 工作流名称 "${workflowName}" 与 ${workflowNames.get(workflowName)} 重复（修复：保证每个工作流 name 唯一以支持幂等导入）`,
      );
    } else {
      workflowNames.set(workflowName, file);
    }
    if (!Array.isArray(workflow.nodes) || workflow.nodes.length === 0) {
      errors.push(`${file}: nodes 必须是非空数组`);
      continue;
    }

    const nodeByName = new Map<string, N8nNode>();
    const nodeIds = new Set<string>();
    let hasWebhookTrigger = false;

    for (const node of workflow.nodes) {
      if (!node.name || !node.id || !node.type) {
        errors.push(`${file}: 存在缺少 id/name/type 的节点`);
        continue;
      }
      if (nodeByName.has(node.name)) errors.push(`${file}: 节点名称重复 "${node.name}"（修复：为每个节点设置唯一 name）`);
      if (nodeIds.has(node.id)) errors.push(`${file}: 节点 ID 重复 "${node.id}"（修复：为每个节点设置唯一 id）`);
      nodeByName.set(node.name, node);
      nodeIds.add(node.id);

      if (node.type === 'n8n-nodes-base.webhook') {
        hasWebhookTrigger = true;
        const hookPath = String(node.parameters?.path ?? '').trim();
        if (!hookPath) {
          errors.push(`${file}: Webhook 节点 "${node.name}" 缺少 path（修复：配置 parameters.path）`);
        } else if (webhookOwners.has(hookPath)) {
          errors.push(`${file}: Webhook 路径 "/${hookPath}" 与 ${webhookOwners.get(hookPath)} 冲突（修复：保证每个工作流 Webhook path 唯一）`);
        } else {
          webhookOwners.set(hookPath, file);
        }
      }

      if (node.type === 'n8n-nodes-base.httpRequest') {
        const url = String(node.parameters?.url ?? '');
        const body = String(node.parameters?.jsonBody ?? '');

        if (url.includes('FEISHU_GATEWAY_BASE_URL') || url.includes(':3101')) {
          errors.push(`${file}: 节点 "${node.name}" 仍指向已废弃的 3101 飞书网关（修复：改用 $env.WORKER_BASE_URL 指向 3100 Worker）`);
        }

        const callsWorkerApi =
          url.includes('/api/jobs') ||
          url.includes('/api/external/jobs') ||
          url.includes('/api/stages/') ||
          url.includes('/api/stage-recovery');
        if (callsWorkerApi && !hasWorkerTokenHeader(node)) {
          errors.push(`${file}: 节点 "${node.name}" 调用 Worker API 但未携带 X-Worker-Token 请求头（修复：在 headerParameters 中加入 X-Worker-Token = $env.INTERNAL_API_TOKEN）`);
        }

        const stageMatch = url.match(/\/api\/stages\/([A-Za-z0-9_]+)/);
        if (stageMatch) {
          const stageModule = stageMatch[1];
          if (!VALID_STAGE_MODULES.has(stageModule)) {
            errors.push(`${file}: 节点 "${node.name}" 调用了非法阶段模块 "${stageModule}"（修复：使用 M1_Discover..M5b_Publish 枚举值）`);
          }
          if (!body.includes('job_id')) {
            errors.push(`${file}: 节点 "${node.name}" 调用 /api/stages/${stageModule} 缺少 job_id 字段（修复：在 jsonBody 中传入 job_id）`);
          }
          const isSync = body.includes('sync: true') || body.includes('"sync":true') || body.includes('"sync": true');
          const hasResumeUrl = body.includes('resume_url');
          if (!isSync && !hasResumeUrl) {
            errors.push(`${file}: 节点 "${node.name}" 异步调用 /api/stages/${stageModule} 但未传 resume_url（修复：传入 resume_url: $execution.resumeUrl 或显式设置 sync: true）`);
          }
          if (hasResumeUrl) {
            const nodes = workflow.nodes;
            const directTargets = getDirectTargets(workflow, node.name);
            const waitsAfter = (targets: string[]) => nodes.some(target =>
              targets.includes(target.name) && target.type === 'n8n-nodes-base.wait');
            const connectsToWait = waitsAfter(directTargets) || nodes.some(target =>
              directTargets.includes(target.name) && target.type === 'n8n-nodes-base.if' &&
              waitsAfter(getDirectTargets(workflow, target.name)));
            if (!connectsToWait) {
              errors.push(`${file}: 节点 "${node.name}" 传入了 resume_url 但未连接回调分支（修复：直接或通过 If 节点连接 n8n-nodes-base.wait）`);
            }
          }
        }

        if (url.includes('/approve-publish') && !body.includes('publish')) {
          errors.push(`${file}: 节点 "${node.name}" 调用 approve-publish 缺少 publish 字段（修复：在 jsonBody 中显式传递 publish 布尔值）`);
        }
      }
    }

    if (hasWebhookTrigger) {
      const checksAuth = workflow.nodes.some(
        n => n.type === 'n8n-nodes-base.if' && JSON.stringify(n.parameters ?? {}).includes('INTERNAL_API_TOKEN'),
      );
      const has401 = workflow.nodes.some(
        n => n.type === 'n8n-nodes-base.respondToWebhook' && (n.parameters?.options as { responseCode?: number } | undefined)?.responseCode === 401,
      );
      if (!checksAuth || !has401) {
        errors.push(`${file}: Webhook 工作流缺少 INTERNAL_API_TOKEN 校验或 401 拒绝节点（修复：在入口添加 If 凭证校验节点并连接 401 respondToWebhook）`);
      }
    }

    const connections = workflow.connections ?? {};
    for (const [sourceName, outputs] of Object.entries(connections)) {
      if (!nodeByName.has(sourceName)) {
        errors.push(`${file}: connections 源节点 "${sourceName}" 不存在（修复：删除残留连线或修正节点名）`);
        continue;
      }
      for (const groups of Object.values(outputs)) {
        if (!Array.isArray(groups)) continue;
        for (const branch of groups) {
          if (!Array.isArray(branch)) continue;
          for (const target of branch) {
            if (!nodeByName.has(target.node)) {
              errors.push(`${file}: "${sourceName}" 连向不存在的目标节点 "${target.node}"（修复：修正连线目标节点名）`);
            }
          }
        }
      }
    }
  }

  const orchestratorPath = path.join(dir, 'workflow-orchestrator.json');
  if (fs.existsSync(orchestratorPath)) {
    const rawOrch = fs.readFileSync(orchestratorPath, 'utf8');
    for (const expectedHook of [
      'stage-m1-discover',
      'stage-m2-price-check',
      'stage-m3-sourcing',
      'stage-m4-enrich',
      'stage-m5a-draft',
    ]) {
      if (rawOrch.includes(expectedHook) && !webhookOwners.has(expectedHook)) {
        errors.push(`workflow-orchestrator.json 引用了未定义的阶段 Webhook "/${expectedHook}"（修复：补齐对应 stage-*.json 工作流）`);
      }
    }
  }

  return { files: files.length, webhooks: [...webhookOwners.keys()].sort(), errors };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const result = lintN8nWorkflows();
  if (result.errors.length > 0) {
    console.error('[lint:n8n] 校验失败：');
    for (const err of result.errors) console.error('  -', err);
    process.exit(1);
  }
  console.log(`[lint:n8n] 通过：共校验 ${result.files} 个工作流，Webhook 路径：${result.webhooks.map(w => '/' + w).join(', ')}`);
}
