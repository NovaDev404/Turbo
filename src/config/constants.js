import path from 'path';
import { fileURLToPath } from 'url';
import fssync from 'fs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT = path.dirname(path.dirname(__dirname));
const VENV_PYTHON = path.join(ROOT, '.venv', process.platform === 'win32' ? 'Scripts' : 'bin', process.platform === 'win32' ? 'python.exe' : 'python');
const PYTHON_EXECUTABLE = process.env.TURBO_PYTHON || (fssync.existsSync(VENV_PYTHON) ? VENV_PYTHON : 'python3');
const SANDBOX_ROOT = path.join(ROOT, 'sandbox');
const SCRIPTS_ROOT = path.join(ROOT, 'scripts');
const WEB_ROOT = '/var/www/sideloading/htdocs/bot';

const OWNER_USER_ID = process.env.OWNER_USER_ID || '1343335014502498388';
const MAX_DOWNLOAD_BYTES = Number(process.env.MAX_DOWNLOAD_BYTES || 50 * 1024 * 1024);
const MAX_IMAGE_BYTES = Number(process.env.MAX_IMAGE_BYTES || 20 * 1024 * 1024);
const MAX_CONTEXT_MESSAGES = 30;
const MAX_PROCESS_OUTPUT_BYTES = Number(process.env.MAX_PROCESS_OUTPUT_BYTES || 2 * 1024 * 1024);
const REQUEST_TIMEOUT_MS = Number(process.env.REQUEST_TIMEOUT_MS || 20000);
const MAX_REDIRECTS = Number(process.env.MAX_REDIRECTS || 5);
const ALLOWED_DOWNLOAD_DOMAINS = String(process.env.ALLOWED_DOWNLOAD_DOMAINS || '')
  .split(',')
  .map(item => item.trim().toLowerCase())
  .filter(Boolean);

const DOCKER_IMAGE = process.env.DOCKER_IMAGE || 'python:3';
const DOCKER_MEMORY_LIMIT = process.env.DOCKER_MEMORY_LIMIT || '512m';
const DOCKER_CPU_LIMIT = process.env.DOCKER_CPU_LIMIT || '1.0';
const DOCKER_PIDS_LIMIT = Number(process.env.DOCKER_PIDS_LIMIT || 128);
const DOCKER_TMPFS_SIZE = process.env.DOCKER_TMPFS_SIZE || '64m';
const ENABLE_DOCKER_ISOLATION = process.env.ENABLE_DOCKER_ISOLATION !== 'false';
const ALLOW_HOST_EXECUTION = process.env.ALLOW_HOST_EXECUTION === 'true';

const TEXT_FILE_EXTENSIONS = new Set([
  '.txt', '.md', '.markdown', '.json', '.jsonl', '.csv', '.tsv', '.xml',
  '.yaml', '.yml', '.toml', '.ini', '.cfg', '.conf', '.log', '.env',
  '.js', '.jsx', '.ts', '.tsx', '.mjs', '.cjs', '.py', '.rb', '.go',
  '.rs', '.java', '.c', '.h', '.cpp', '.hpp', '.cs', '.php', '.sh',
  '.bash', '.zsh', '.sql', '.html', '.htm', '.css', '.scss', '.less',
  '.gitignore', '.dockerignore', '.editorconfig',
]);

const IMAGE_FILE_EXTENSIONS = new Set([
  '.png', '.jpg', '.jpeg', '.webp', '.gif', '.bmp', '.ico', '.avif', '.heic', '.heif',
]);

function ensureDirs() {
  if (!fssync.existsSync(SANDBOX_ROOT)) fssync.mkdirSync(SANDBOX_ROOT, { recursive: true });
}

ensureDirs();

export {
  ROOT,
  VENV_PYTHON,
  PYTHON_EXECUTABLE,
  SANDBOX_ROOT,
  SCRIPTS_ROOT,
  WEB_ROOT,
  OWNER_USER_ID,
  MAX_DOWNLOAD_BYTES,
  MAX_IMAGE_BYTES,
  MAX_CONTEXT_MESSAGES,
  MAX_PROCESS_OUTPUT_BYTES,
  REQUEST_TIMEOUT_MS,
  MAX_REDIRECTS,
  ALLOWED_DOWNLOAD_DOMAINS,
  DOCKER_IMAGE,
  DOCKER_MEMORY_LIMIT,
  DOCKER_CPU_LIMIT,
  DOCKER_PIDS_LIMIT,
  DOCKER_TMPFS_SIZE,
  ENABLE_DOCKER_ISOLATION,
  ALLOW_HOST_EXECUTION,
  TEXT_FILE_EXTENSIONS,
  IMAGE_FILE_EXTENSIONS,
};
