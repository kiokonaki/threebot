#!/usr/bin/env node
import { spawnSync } from 'node:child_process';
import { readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import path from 'node:path';

const root = fileURLToPath(new URL('../', import.meta.url));
const TEST_TIMEOUT = '--test-timeout=120000';
const windows = process.platform === 'win32';
const run = (command: string, args: string[], cwd = root) => {
  const shim = windows && command === 'npm';
  const { status } = shim
    ? spawnSync(process.env.ComSpec ?? 'cmd.exe', ['/d', '/s', '/c', ['npm.cmd', ...args].join(' ')], { cwd, stdio: 'inherit', windowsVerbatimArguments: true })
    : spawnSync(command, args, { cwd, stdio: 'inherit' });
  if (status !== 0) process.exit(status ?? 1);
};
run('npm', ['test'], path.join(root, 'web'));
run('npm', ['run', 'build'], path.join(root, 'web'));
run('npm', ['run', 'typecheck:tests'], path.join(root, 'web'));
run('npm', ['run', 'typecheck'], path.join(root, 'server'));
run('node', ['--test', TEST_TIMEOUT, ...readdirSync(path.join(root, 'server')).filter((name) => name.endsWith('.test.mts'))], path.join(root, 'server'));
run('node', ['--test', TEST_TIMEOUT, 'scripts/fixture.test.mts']);
run('node', [path.join(root, 'server', 'node_modules', 'tsrs', 'bin', 'tsrs'), '-p', 'telemetry/tsconfig.json']);
run('node', ['--test', TEST_TIMEOUT, 'telemetry/test/worker.test.ts']);
run('node', ['--test', TEST_TIMEOUT, 'scripts/verify-assets.test.mts', 'scripts/release-notes.test.mts']);
console.log('All checks passed.');
