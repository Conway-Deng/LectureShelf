#!/usr/bin/env node
// One-command local launcher for LectureShelf.
// Reads optional local .env / .dev.vars (never logged), builds dist/ if needed,
// and starts the loopback server with browser session access + ILMU AI if configured.
import { execFileSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { build } from './build.mjs';
import { FLASH_MODEL } from '../src/shelf-organization-wire.mjs';
import { createLocalTutorServer } from '../server/local-tutor.mjs';

const root = path.dirname(path.dirname(fileURLToPath(import.meta.url)));

function loadEnvFile(filePath) {
  if (!fs.existsSync(filePath)) return;
  for (const rawLine of fs.readFileSync(filePath, 'utf8').split(/\r?\n/u)) {
    const line = rawLine.trim();
    if (!line || line.startsWith('#')) continue;
    const eq = line.indexOf('=');
    if (eq <= 0) continue;
    const key = line.slice(0, eq).trim();
    let value = line.slice(eq + 1).trim();
    if ((value.startsWith('"') && value.endsWith('"')) || (value.startsWith("'") && value.endsWith("'"))) {
      value = value.slice(1, -1);
    }
    if (key && process.env[key] === undefined) process.env[key] = value;
  }
}

function loadWindowsDpapiKey() {
  if (process.platform !== 'win32') return '';
  const localAppData = process.env.LOCALAPPDATA;
  if (!localAppData) return '';
  const dpapiPath = path.join(localAppData, 'LectureShelf', 'ILMU.dpapi');
  if (!fs.existsSync(dpapiPath)) return '';
  try {
    const script = [
      "[void][Reflection.Assembly]::Load('System.Security, Version=4.0.0.0, Culture=neutral, PublicKeyToken=b03f5f7f11d50a3a')",
      '$plain = [Security.Cryptography.ProtectedData]::Unprotect([IO.File]::ReadAllBytes($env:LECTURESHELF_DPAPI_PATH), $null, [Security.Cryptography.DataProtectionScope]::CurrentUser)',
      'try {',
      '  [Console]::OutputEncoding = [Text.Encoding]::UTF8',
      '  [Console]::Out.Write([Text.Encoding]::UTF8.GetString($plain).Trim())',
      '} finally { [Array]::Clear($plain, 0, $plain.Length) }',
    ].join('; ');
    return execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'ignore'],
      windowsHide: true,
      env: { ...process.env, LECTURESHELF_DPAPI_PATH: dpapiPath },
    }).trim();
  } catch {
    return '';
  }
}

loadEnvFile(path.join(root, '.env'));
loadEnvFile(path.join(root, '.dev.vars'));

const distDir = path.join(root, 'dist');
if (!fs.existsSync(path.join(distDir, 'index.html'))) {
  build(distDir);
}

const port = Number(process.argv[2] ?? process.env.PORT ?? 8787);
if (!Number.isInteger(port) || port < 1 || port > 65535) {
  console.error('Use a port from 1 through 65535.');
  process.exit(1);
}

const invite = process.env.TUTOR_MOCK_INVITE || randomBytes(16).toString('hex');
const envKey = process.env.ILMU_PRODUCT_API_KEY || process.env.ILMU_API_KEY || '';
const dpapiKey = envKey ? '' : loadWindowsDpapiKey();
const organizationKey = envKey || dpapiKey;
const keySource = envKey ? 'env' : dpapiKey ? 'Windows DPAPI' : 'none';
const organizationMode = process.env.COURSE_ORGANIZATION_MODE || (organizationKey ? 'flash' : 'disabled');
const databasePath = path.resolve(root, process.env.TUTOR_MOCK_DB || path.join('server', 'local-tutor.sqlite'));

const server = createLocalTutorServer({
  invite,
  root: distDir,
  databasePath,
  organizationMode,
  organizationKey,
  courseAITotalTokenLimit: process.env.COURSE_AI_TOTAL_TOKEN_LIMIT,
  courseAIAnalysisModel: process.env.COURSE_AI_ANALYSIS_MODEL || FLASH_MODEL,
  browserAccess: true,
});

server.listen(port, '127.0.0.1', () => {
  const aiReady = organizationMode === 'flash' && Boolean(organizationKey);
  console.log('');
  console.log(`  LectureShelf running at http://127.0.0.1:${port}`);
  console.log(`  AI Status: ${aiReady ? `AI Ready (ILMU connected via ${keySource === 'Windows DPAPI' ? 'Windows DPAPI' : '.env / env'})` : 'Local Mode (set ILMU_PRODUCT_API_KEY in .env to enable AI)'}`);
  console.log('  Press Ctrl+C to stop.');
  console.log('');
});
