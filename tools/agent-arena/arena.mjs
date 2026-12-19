#!/usr/bin/env node
/**
 * Zero-flag launcher for `tools/agent-arena/cli.ts` that works on both
 * Node 22.18+/23+/25 (native TypeScript stripping) and Node 22.6–22.17
 * (automatically passes `--experimental-strip-types`).
 */
import { spawn } from 'node:child_process';
import { dirname, join } from 'node:path';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const cliPath = join(dirname(fileURLToPath(import.meta.url)), 'cli.ts');
const [major, minor] = process.versions.node.split('.').map(Number);
const nativeTs = major > 22 || (major === 22 && minor >= 18);

if (nativeTs) {
  const { runCli } = await import(pathToFileURL(cliPath).href);
  runCli(process.argv.slice(2)).then(
    code => { process.exitCode = code; },
    error => {
      process.stdout.write(`${JSON.stringify({ ok: false, code: 'cli-error', reason: error instanceof Error ? error.message : String(error) }, null, 2)}\n`);
      process.exitCode = 1;
    },
  );
} else {
  const child = spawn(
    process.execPath,
    ['--experimental-strip-types', '--no-warnings=ExperimentalWarning', cliPath, ...process.argv.slice(2)],
    { stdio: 'inherit' },
  );
  child.on('exit', (code, signal) => {
    if (signal) process.kill(process.pid, signal);
    else process.exitCode = code ?? 1;
  });
}
