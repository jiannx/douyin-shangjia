import { main, reportError } from './worker.js';

const [command, ...args] = process.argv.slice(2);
const usage = 'pnpm test:acceptance <start|config|chrome|status|evidence|verify> [job-id] [--env path] [--published]';

if (!command || command === '--help' || command === '-h') {
  console.log(usage);
} else {
  const mapped = ['stage', 'evidence', 'verify'].includes(command) ? ['test', command]
    : command === 'check' ? ['status'] : ['worker', 'up'].includes(command) ? ['start'] : [command];
  main([...mapped, '--test', ...args]).catch(reportError);
}
