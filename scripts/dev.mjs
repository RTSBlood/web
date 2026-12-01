// Développement : lance le serveur (rechargement automatique) et l'interface Vite côte à côte.
// L'interface (http://localhost:5173) relaie /api vers le serveur (http://127.0.0.1:8080).
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = join(dirname(fileURLToPath(import.meta.url)), '..');

const services = [
  {
    name: 'serveur',
    cwd: root,
    args: ['--disable-warning=ExperimentalWarning', '--watch', 'apps/server/src/index.ts'],
  },
  {
    name: 'web',
    cwd: join(root, 'apps', 'web'),
    args: [join(root, 'node_modules', 'vite', 'bin', 'vite.js')],
  },
];

let stopping = false;
const children = [];

function stopAll(code) {
  if (stopping) {
    return;
  }
  stopping = true;
  process.exitCode = code;
  for (const child of children) {
    child.kill();
  }
}

for (const { name, cwd, args } of services) {
  const child = spawn(process.execPath, args, { cwd, stdio: ['ignore', 'pipe', 'pipe'] });
  for (const stream of [child.stdout, child.stderr]) {
    let pending = '';
    stream.setEncoding('utf8');
    stream.on('data', (data) => {
      pending += data;
      const lines = pending.split(/\r?\n/);
      pending = lines.pop() ?? '';
      for (const line of lines) {
        process.stdout.write(`[${name}] ${line}\n`);
      }
    });
  }
  child.on('exit', (code) => {
    process.stdout.write(`[${name}] arrêté (code ${code ?? 0})\n`);
    stopAll(code ?? 0);
  });
  children.push(child);
}

process.on('SIGINT', () => stopAll(0));
process.on('SIGTERM', () => stopAll(0));
