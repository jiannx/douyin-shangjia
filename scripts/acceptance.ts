import { main, reportError } from './stack.js';

const [command, ...args] = process.argv.slice(2);
const usage = 'pnpm test:acceptance <config|n8n-setup|n8n-up|n8n-import|n8n-publish|n8n-restart|n8n-status|n8n-logs|n8n-down|worker|chrome|check|evidence|verify> [job-id] [--env path] [--published]';

if (!command || command === '--help' || command === '-h') {
  console.log(usage);
} else {
  const mapped = ['stage', 'evidence', 'verify'].includes(command) ? ['test', command]
    : command.startsWith('n8n-') ? ['n8n', command.slice(4)] : [command];
  main([...mapped, '--test', ...args]).catch(reportError);
}
