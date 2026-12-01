#!/usr/bin/env node
/**
 * Checks the package `npm publish` would upload, then proves it runs: the tarball's file list is judged by
 * `findPackProblems`, and the tarball is installed into an empty project whose `deepseek-agent-acp` binary must answer an
 * ACP `initialize` with its own name and the version it was packed as. CI runs it after `npm run build` (job "Verify
 * package"); `npm run verify:package` runs it locally.
 */
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

/** Everything the package may contain: its metadata files and the compiled output (JavaScript and declarations only). */
export const ALLOWED_PATHS = [/^(?:LICENSE|README\.md|package\.json)$/, /^dist\/(?:[\w-][\w.-]*\/)*[\w-][\w.-]*(?:\.d\.ts|\.js)$/];

/** What a consumer needs to find: the metadata, and the entry point with its declarations. */
export const REQUIRED_PATHS = ['LICENSE', 'README.md', 'package.json', 'dist/index.js', 'dist/index.d.ts'];

/** 0.7.0 is 69,645 bytes packed and 247,050 unpacked; a budget at about three times that catches an accident, not growth. */
export const LIMITS = { packedBytes: 200_000, unpackedBytes: 600_000 };

const SMOKE_TIMEOUT_MS = 20_000;

/** Host variables that could switch on tracing or change the adapter's behaviour; the smoke run sets its own. */
const HOST_SETTINGS = /^(OTEL_|PHOENIX_|ACP_|BUZZ_|DEEPSEEK_)/;

/** What is wrong with a package, judged from the JSON `npm pack --json` prints for it; an empty list means fine. */
export function findPackProblems(pack, limits = LIMITS) {
  const problems = [];
  const present = new Set(pack.files.map((file) => file.path));
  for (const file of present) {
    if (!ALLOWED_PATHS.some((pattern) => pattern.test(file))) {
      problems.push(`unexpected file in the package: ${file}`);
    }
  }
  for (const file of REQUIRED_PATHS) {
    if (!present.has(file)) {
      problems.push(`missing from the package: ${file}`);
    }
  }
  if (pack.size > limits.packedBytes) {
    problems.push(`the packed tarball is ${pack.size} bytes, over the ${limits.packedBytes} byte budget`);
  }
  if (pack.unpackedSize > limits.unpackedBytes) {
    problems.push(`the unpacked package is ${pack.unpackedSize} bytes, over the ${limits.unpackedBytes} byte budget`);
  }
  return problems;
}

/**
 * Installs the tarball into an empty project and asks its binary to initialize, which must name the package and
 * `version`, read from the installed package.json; resolves with the problems found.
 */
function smokeTest(tarball, projectDir, version) {
  fs.writeFileSync(path.join(projectDir, 'package.json'), JSON.stringify({ name: 'verify-package-scratch', private: true }));
  try {
    execFileSync('npm', ['install', '--ignore-scripts', '--no-audit', '--no-fund', tarball], { cwd: projectDir, stdio: 'inherit' });
  } catch (error) {
    return Promise.resolve([`installing the tarball failed: ${error.message}`]);
  }
  const env = {};
  for (const [name, value] of Object.entries(process.env)) {
    if (!HOST_SETTINGS.test(name)) {
      env[name] = value;
    }
  }
  env.DEEPSEEK_API_KEY = 'sk-verify-package-0000000000000000';

  return new Promise((resolve) => {
    const child = spawn(path.join(projectDir, 'node_modules', '.bin', 'deepseek-agent-acp'), [], {
      cwd: projectDir,
      env,
      stdio: ['pipe', 'pipe', 'pipe']
    });
    let stdout = '';
    let stderr = '';
    let settled = false;
    const finish = (problems) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        child.kill();
        resolve(problems);
      }
    };
    const timer = setTimeout(() => {
      finish([`the binary did not answer initialize within ${SMOKE_TIMEOUT_MS / 1000} s; stderr: ${stderr.slice(0, 400) || '(empty)'}`]);
    }, SMOKE_TIMEOUT_MS);
    child.on('error', (error) => finish([`the binary could not start: ${error.message}`]));
    child.on('close', (code) => {
      finish([`the binary exited (${code}) before answering initialize; stderr: ${stderr.slice(0, 400) || '(empty)'}`]);
    });
    child.stderr.on('data', (chunk) => {
      stderr += chunk;
    });
    child.stdout.on('data', (chunk) => {
      stdout += chunk;
      for (const line of stdout.split('\n').filter(Boolean)) {
        let message;
        try {
          message = JSON.parse(line);
        } catch {
          continue;
        }
        if (message.id !== 1) {
          continue;
        }
        const { protocolVersion, agentInfo } = message.result ?? {};
        finish(
          protocolVersion === 1 && agentInfo?.name === 'deepseek-agent-acp' && agentInfo?.version === version
            ? []
            : [`the binary answered initialize with an unexpected result: ${line.slice(0, 300)}`]
        );
      }
    });
    child.stdin.write(`${JSON.stringify({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} })}\n`);
  });
}

async function main() {
  const scratch = fs.mkdtempSync(path.join(os.tmpdir(), 'verify-package-'));
  try {
    const output = execFileSync('npm', ['pack', '--json', '--ignore-scripts', '--pack-destination', scratch], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'inherit']
    });
    const [pack] = JSON.parse(output);
    const problems = findPackProblems(pack);
    if (problems.length === 0) {
      const projectDir = path.join(scratch, 'project');
      fs.mkdirSync(projectDir);
      problems.push(...(await smokeTest(path.join(scratch, pack.filename), projectDir, pack.version)));
    }
    if (problems.length > 0) {
      for (const problem of problems) {
        console.error(`verify-package: ${problem}`);
      }
      process.exitCode = 1;
      return;
    }
    console.log(
      `verify-package: ${pack.name}@${pack.version} has ${pack.entryCount} files (${pack.size} bytes packed) and its binary answers initialize as ${pack.version}`
    );
  } finally {
    fs.rmSync(scratch, { recursive: true, force: true });
  }
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch((error) => {
    console.error(`verify-package: ${error.stack ?? error}`);
    process.exitCode = 1;
  });
}
