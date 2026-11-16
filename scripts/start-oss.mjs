import fs from 'fs';
import path from 'path';
import { spawn, spawnSync } from 'child_process';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const rootDir = path.resolve(__dirname, '..');

const npmCmd = process.platform === 'win32' ? 'npm.cmd' : 'npm';
const forceRebuild = process.argv.includes('--rebuild') || process.argv.includes('--build');

function runSyncOrExit(cmd, args, label) {
  console.log(`[employee-agents] ${label}...`);
  const res = spawnSync(cmd, args, {
    cwd: rootDir,
    stdio: 'inherit',
    env: process.env
  });
  if (res.status !== 0) {
    process.exit(res.status ?? 1);
  }
}

const hasDeps =
  fs.existsSync(path.join(rootDir, 'node_modules', 'better-sqlite3')) &&
  fs.existsSync(path.join(rootDir, 'node_modules', 'ws'));

if (!hasDeps) {
  runSyncOrExit(npmCmd, ['install'], 'Installing dependencies (first run)');
}

const engineBundlePath = path.join(rootDir, 'apps', 'engine', 'dist', 'engine.mjs');
if (forceRebuild || !fs.existsSync(engineBundlePath)) {
  runSyncOrExit(npmCmd, ['run', 'engine:build'], 'Building Employee Agents engine');
}

const child = spawn(process.execPath, [engineBundlePath], {
  cwd: rootDir,
  stdio: 'inherit',
  env: {
    ...process.env,
    PORT: process.env.PORT || '4100'
  }
});

const forwardSignal = (sig) => {
  if (!child.killed) {
    try {
      child.kill(sig);
    } catch {
      // Ignore already-exited child errors
    }
  }
};

process.on('SIGINT', () => forwardSignal('SIGINT'));
process.on('SIGTERM', () => forwardSignal('SIGTERM'));

child.on('exit', (code) => {
  process.exit(code ?? 0);
});
