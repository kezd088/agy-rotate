import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
export const LOGIN_SCRIPT = path.resolve(__dirname, '..', 'login.mjs');

export function tempDir(prefix = 'agy-login-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

export function csvCell(v) {
  const s = String(v ?? '');
  if (/[",\n\r]/.test(s)) return '"' + s.replace(/"/g, '""') + '"';
  return s;
}

export function writeAccountsCsv(dir, header, rows) {
  const p = path.join(dir, 'accounts.csv');
  const lines = [header.join(',')];
  for (const r of rows) lines.push(header.map((h) => csvCell(r[h] ?? '')).join(','));
  fs.writeFileSync(p, lines.join('\n') + '\n', { mode: 0o600 });
  return p;
}

export function runCli(args, { onOutput, timeoutMs = 60000, env = {} } = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, [LOGIN_SCRIPT, ...args], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    const timer = setTimeout(() => {
      child.kill('SIGKILL');
      reject(new Error(`CLI 超时\nstdout:\n${stdout}\nstderr:\n${stderr}`));
    }, timeoutMs);
    const onData = (chunk) => {
      const s = chunk.toString();
      stdout += s;
      if (onOutput) onOutput(stdout, stderr);
    };
    child.stdout.on('data', onData);
    child.stderr.on('data', (c) => { stderr += c.toString(); if (onOutput) onOutput(stdout, stderr); });
    child.on('error', (err) => { clearTimeout(timer); reject(err); });
    child.on('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal, stdout, stderr, output: stdout + stderr });
    });
  });
}

export function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}
