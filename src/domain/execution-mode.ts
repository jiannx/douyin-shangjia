export type ExecutionMode = 'mock' | 'web-live' | 'live';

export function parseExecutionMode(value?: string, fallback: ExecutionMode = 'mock'): ExecutionMode {
  const mode = value?.trim() || fallback;
  if (mode === 'mock' || mode === 'web-live' || mode === 'live') return mode;
  throw new Error('EXECUTION_MODE 只能是 mock、web-live 或 live');
}
