import { spawn } from 'node:child_process';
import { cpSync, existsSync, mkdirSync, mkdtempSync, rmSync, symlinkSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { basename, join, relative } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';

const entry = fileURLToPath(import.meta.url);
const project = fileURLToPath(new URL('../', import.meta.url));
const [script, ...args] = process.argv.slice(2);
if (!script) throw new Error('Expected the build and test command');

function run(executable, parameters, options = {}) {
  const detached = process.platform !== 'win32';
  const child = spawn(executable, parameters, { stdio: 'inherit', detached, ...options });
  const send = signal => {
    try {
      if (child.pid && detached) process.kill(-child.pid, signal);
      else child.kill(signal);
    } catch (error) {
      if (error.code !== 'ESRCH') throw error;
    }
  };
  const interrupt = () => send('SIGINT');
  const terminate = () => send('SIGTERM');
  process.on('SIGINT', interrupt);
  process.on('SIGTERM', terminate);
  return new Promise((resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => resolve({ code, signal, group: detached ? child.pid : null }));
  }).finally(() => {
    process.off('SIGINT', interrupt);
    process.off('SIGTERM', terminate);
  });
}

const shared = process.env.CODEX_TEST_RUN;
const runner = process.env.CODEX_TEST_RUNNER ?? join(homedir(), '.codex/bin/disposable-test-run');
if (!shared && process.platform === 'darwin' && existsSync(runner)) {
  const result = await run(runner, ['--prefer-local', '--', process.execPath, entry, script, ...args]);
  process.exitCode = result.code ?? 1;
} else {
  const root = mkdtempSync(join(shared ?? process.env.RUNNER_TEMP ?? tmpdir(), 'test-build-'));
  let result;
  try {
    const checkout = join(root, 'checkout');
    const ignored = new Set(['.git', 'dist', '.next', '.sites-runtime', '.wrangler', 'pages-dist', 'test-results', 'coverage']);
    cpSync(project, checkout, {
      recursive: true,
      verbatimSymlinks: true,
      filter: source => basename(source) !== 'node_modules' && !ignored.has(relative(project, source).split(/[\\/]/)[0]),
    });
    const dependencies = join(project, 'node_modules');
    if (existsSync(dependencies)) symlinkSync(dependencies, join(checkout, 'node_modules'), 'junction');
    const privateTemp = join(root, 'tmp');
    mkdirSync(privateTemp);
    const env = { ...process.env, TMPDIR: privateTemp, TEMP: privateTemp, TMP: privateTemp };
    delete env.SITES_ENV_READY;
    delete env.SITES_PROJECT_ROOT;
    delete env.SITES_RUNTIME_ROOT;
    result = await run('/bin/sh', ['-ec', script, 'test', ...args], { cwd: checkout, env });
    process.exitCode = result.code ?? (result.signal === 'SIGINT' ? 130 : 143);
  } finally {
    if (!shared) {
      while (result?.group) {
        try { process.kill(-result.group, 0); }
        catch (error) {
          if (error.code === 'ESRCH') break;
          throw error;
        }
        await delay(250);
      }
      rmSync(root, { recursive: true, force: true });
    }
  }
}
