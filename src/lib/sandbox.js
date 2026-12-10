import { spawn } from 'child_process';
import { SANDBOX_ROOT, MAX_PROCESS_OUTPUT_BYTES, DOCKER_IMAGE, DOCKER_MEMORY_LIMIT, DOCKER_CPU_LIMIT, DOCKER_PIDS_LIMIT, DOCKER_TMPFS_SIZE, ENABLE_DOCKER_ISOLATION, ALLOW_HOST_EXECUTION } from '../config/constants.js';
import { truncate } from './utils.js';

function killChildProcess(child) {
  try {
    if (child.pid) {
      if (process.platform === 'win32') {
        spawn('taskkill', ['/pid', String(child.pid), '/f', '/t']);
      } else {
        process.kill(-child.pid, 'SIGKILL');
      }
    }
  } catch {
    // Ignore errors during cleanup
  }
}

function hasExceededOutputLimit(stdoutBytes, stderrBytes) {
  return stdoutBytes + stderrBytes > MAX_PROCESS_OUTPUT_BYTES;
}

function runProcess(command, args, { cwd, input, timeoutMs = 30000, env } = {}) {
  return new Promise(resolve => {
    const child = spawn(command, args, {
      cwd,
      env: env || process.env,
      stdio: ['pipe', 'pipe', 'pipe'],
      detached: process.platform !== 'win32',
    });

    let stdout = '';
    let stderr = '';
    let stdoutBytes = 0;
    let stderrBytes = 0;
    let settled = false;

    const settle = (payload) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      resolve(payload);
    };

    const timer = setTimeout(() => {
      killChildProcess(child);
      settle({
        ok: false,
        code: null,
        stdout: truncate(stdout, 8000),
        stderr: truncate(`${stderr}\n[timeout after ${timeoutMs}ms]`, 4000),
        error: `Timed out after ${timeoutMs}ms`,
      });
    }, timeoutMs);

    child.stdout.on('data', chunk => {
      stdoutBytes += chunk.length;
      if (hasExceededOutputLimit(stdoutBytes, stderrBytes)) {
        killChildProcess(child);
        settle({
          ok: false,
          code: null,
          stdout: truncate(stdout, 8000),
          stderr: truncate(`${stderr}\n[output exceeded ${MAX_PROCESS_OUTPUT_BYTES} bytes]`, 4000),
          error: `Process output exceeded ${MAX_PROCESS_OUTPUT_BYTES} bytes`,
        });
        return;
      }
      stdout += chunk.toString();
    });
    child.stderr.on('data', chunk => {
      stderrBytes += chunk.length;
      if (hasExceededOutputLimit(stdoutBytes, stderrBytes)) {
        killChildProcess(child);
        settle({
          ok: false,
          code: null,
          stdout: truncate(stdout, 8000),
          stderr: truncate(`${stderr}\n[output exceeded ${MAX_PROCESS_OUTPUT_BYTES} bytes]`, 4000),
          error: `Process output exceeded ${MAX_PROCESS_OUTPUT_BYTES} bytes`,
        });
        return;
      }
      stderr += chunk.toString();
    });
    child.on('error', error => {
      settle({
        ok: false,
        code: null,
        stdout: truncate(stdout, 8000),
        stderr: truncate(stderr, 4000),
        error: error.message,
      });
    });
    child.on('close', code => {
      settle({
        ok: code === 0,
        code,
        stdout: truncate(stdout, 12000),
        stderr: truncate(stderr, 4000),
      });
    });

    if (input != null) {
      child.stdin.write(typeof input === 'string' ? input : JSON.stringify(input));
    }
    child.stdin.end();
  });
}

async function checkDockerAvailable() {
  try {
    const result = await runProcess('docker', ['--version'], { timeoutMs: 5000 });
    return result.ok;
  } catch {
    return false;
  }
}

let dockerAvailable = null;
async function isDockerAvailable() {
  if (dockerAvailable === null) {
    dockerAvailable = await checkDockerAvailable();
  }
  return dockerAvailable;
}

async function runInDocker({ command, args = [], cwd = SANDBOX_ROOT, input = null, timeoutMs = 30000, env = {} }) {
  const containerName = `turbo-sandbox-${Date.now()}-${Math.random().toString(36).slice(2, 10)}`;
  const mountSource = cwd;
  const mountTarget = '/sandbox';

  const hostUid = process.getuid ? process.getuid() : 1000;
  const hostGid = process.getgid ? process.getgid() : 1000;

  const dockerArgs = [
    'run',
    '--rm',
    '--name', containerName,
    '--memory', DOCKER_MEMORY_LIMIT,
    '--cpus', DOCKER_CPU_LIMIT,
    '--pids-limit', String(DOCKER_PIDS_LIMIT),
    '--network=bridge',
    '--read-only',
    '--tmpfs', `/tmp:rw,noexec,nosuid,size=${DOCKER_TMPFS_SIZE}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '--user', `${hostUid}:${hostGid}`,
    '-v', `${mountSource}:${mountTarget}:rw`,
    '-w', mountTarget,
    DOCKER_IMAGE,
    ...command,
    ...args,
  ];

  const dockerEnv = {
    ...process.env,
    ...env,
  };

  const result = await runProcess('docker', dockerArgs, {
    cwd: SANDBOX_ROOT,
    timeoutMs,
    env: dockerEnv,
  });

  return result;
}

export {
  killChildProcess,
  hasExceededOutputLimit,
  runProcess,
  checkDockerAvailable,
  isDockerAvailable,
  runInDocker,
};
