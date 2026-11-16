import { spawn, spawnSync } from 'child_process';
import { existsSync, lstatSync, readdirSync, rmSync } from 'fs';
import { join, relative } from 'path';
import type { OpenAIToolDefinition } from '../../core/agents/ai-gateway-client';
import { validatePathBoundary } from '../../core/file/security-guard';
import {
  resolveExecutionPrivilegeOptions,
  type TenantExecutionIdentity
} from '../skill-execution-sandbox';
import {
  defaultWorkspaceStorageQuotaManager,
  StorageQuotaExceededError,
  type WorkspaceStorageQuotaManager
} from '../workspace-storage-quota';

const DEFAULT_TIMEOUT_MS = 15_000;
const MAX_TIMEOUT_MS = 60_000;
const MAX_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_MAX_CONCURRENT = 4;
const DEFAULT_DOCKER_IMAGE = process.env.EA_SANDBOX_DOCKER_IMAGE || 'node:20-alpine';

let activeSandboxCount = 0;
const sandboxWaitQueue: Array<() => void> = [];
let cachedDockerAvailable: boolean | null = null;

async function acquireSandboxSlot(maxConcurrent: number): Promise<() => void> {
  const limit = Math.max(1, Math.floor(maxConcurrent));
  if (activeSandboxCount >= limit) {
    await new Promise<void>((resolveWait) => {
      sandboxWaitQueue.push(resolveWait);
    });
  }
  activeSandboxCount += 1;
  let released = false;
  return () => {
    if (released) return;
    released = true;
    activeSandboxCount = Math.max(0, activeSandboxCount - 1);
    const next = sandboxWaitQueue.shift();
    if (next) next();
  };
}

export function isDockerAvailable(): boolean {
  if (cachedDockerAvailable !== null) return cachedDockerAvailable;
  try {
    const res = spawnSync('docker', ['info', '--format', '{{.ServerVersion}}'], {
      timeout: 3_000,
      stdio: 'ignore'
    });
    cachedDockerAvailable = res.status === 0;
  } catch {
    cachedDockerAvailable = false;
  }
  return cachedDockerAvailable;
}

export function buildDockerSandboxArgs(params: {
  workspaceRoot: string;
  command: string;
  cwdRelative?: string;
  image?: string;
  memoryLimit?: string;
  cpuLimit?: string;
  pidsLimit?: number;
}): string[] {
  const cleanRel = (params.cwdRelative || '')
    .replace(/\\/g, '/')
    .replace(/^\/+|\/+$/g, '');
  const containerWorkdir = cleanRel && cleanRel !== '.' ? `/workspace/${cleanRel}` : '/workspace';
  return [
    'run',
    '--rm',
    '--network=none',
    '--read-only',
    '--tmpfs',
    '/tmp:rw,noexec,nosuid,size=64m',
    `--memory=${params.memoryLimit || '256m'}`,
    `--cpus=${params.cpuLimit || '0.5'}`,
    `--pids-limit=${params.pidsLimit ?? 64}`,
    '--cap-drop=ALL',
    '--security-opt=no-new-privileges',
    '-v',
    `${params.workspaceRoot}:/workspace:rw`,
    '-w',
    containerWorkdir,
    params.image || DEFAULT_DOCKER_IMAGE,
    '/bin/sh',
    '-c',
    params.command
  ];
}

const BLOCKED_COMMAND_PATTERNS: RegExp[] = [
  /\brm\s+-[a-zA-Z]*r[a-zA-Z]*f[a-zA-Z]*\s+\/(?:\s|$)/i,
  /\brm\s+-[a-zA-Z]*f[a-zA-Z]*r[a-zA-Z]*\s+\/(?:\s|$)/i,
  /\bmkfs(?:\.[a-z0-9]+)?\b/i,
  /\bdd\s+if=/i,
  /\b(?:shutdown|reboot|halt|poweroff)\b/i,
  /:\(\)\s*\{\s*:\s*\|\s*:\s*&\s*\}\s*;\s*:/,
  /\bsudo\b/i
];

export interface SandboxExecToolResult {
  ok: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  output: string;
}

export const SANDBOX_EXEC_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'sandbox_exec',
      description:
        'Execute a shell, Node.js, or Python command inside the isolated workspace directory with strict timeout and output limits.',
      parameters: {
        type: 'object',
        properties: {
          command: {
            type: 'string',
            description: 'Command line to run inside the workspace.'
          },
          cwd: {
            type: 'string',
            description: 'Optional relative working directory inside the workspace (defaults to workspace root).'
          },
          timeout_ms: {
            type: 'number',
            description: 'Optional timeout in milliseconds (default 15000, max 60000).'
          }
        },
        required: ['command']
      }
    }
  }
];

function buildSanitizedEnv(workspaceRoot: string): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP']) {
    if (process.env[key]) {
      safe[key] = process.env[key]!;
    }
  }
  safe.HOME = workspaceRoot;
  safe.NODE_ENV = 'production';
  return safe;
}

function snapshotWorkspaceFiles(rootDir: string): Set<string> {
  const seen = new Set<string>();
  if (!existsSync(rootDir)) return seen;
  const stack: string[] = [rootDir];
  while (stack.length > 0) {
    const dir = stack.pop()!;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const entry of entries) {
      const full = join(dir, entry.name);
      try {
        const st = lstatSync(full);
        if (st.isSymbolicLink()) continue;
        if (st.isDirectory()) {
          stack.push(full);
        } else if (st.isFile()) {
          seen.add(full);
        }
      } catch {
        // ignore
      }
    }
  }
  return seen;
}

function cleanupNewFilesAfterQuotaBreach(rootDir: string, beforeFiles: Set<string>): void {
  if (!existsSync(rootDir)) return;
  const afterFiles = snapshotWorkspaceFiles(rootDir);
  for (const filePath of afterFiles) {
    if (!beforeFiles.has(filePath)) {
      try {
        rmSync(filePath, { force: true });
      } catch {
        // ignore
      }
    }
  }
}

export async function executeSandboxExecTool(params: {
  workspaceRoot: string;
  quotaRoot?: string;
  quotaManager?: WorkspaceStorageQuotaManager;
  args: Record<string, unknown>;
  tenantIdentity?: TenantExecutionIdentity;
  isMultiTenant?: boolean;
  executionMode?: 'auto' | 'docker' | 'local';
  dockerImage?: string;
  dockerAvailableOverride?: boolean;
  maxConcurrent?: number;
  signal?: AbortSignal;
}): Promise<SandboxExecToolResult> {
  const command = typeof params.args.command === 'string' ? params.args.command.trim() : '';
  if (!command) {
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      output: '[sandbox_exec] Error: command is required.'
    };
  }

  for (const pattern of BLOCKED_COMMAND_PATTERNS) {
    if (pattern.test(command)) {
      return {
        ok: false,
        exitCode: null,
        stdout: '',
        stderr: '',
        output: '[sandbox_exec] Error: command blocked by sandbox security policy.'
      };
    }
  }

  const rawCwd = typeof params.args.cwd === 'string' && params.args.cwd.trim() ? params.args.cwd.trim() : '.';
  const boundary = validatePathBoundary(params.workspaceRoot, rawCwd);
  if (!boundary.isSafe) {
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      output: `[sandbox_exec] Error: cwd "${rawCwd}" escapes workspace boundary.`
    };
  }

  const requireDocker =
    params.executionMode === 'docker' ||
    (Boolean(params.isMultiTenant) && params.executionMode !== 'local');
  const dockerReady =
    typeof params.dockerAvailableOverride === 'boolean'
      ? params.dockerAvailableOverride
      : isDockerAvailable();

  if (requireDocker && !dockerReady) {
    return {
      ok: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      output:
        '[sandbox_exec] Error: isolated container runtime (Docker) is required in multi-tenant mode and is currently unavailable.'
    };
  }

  const requestedTimeout =
    typeof params.args.timeout_ms === 'number' && Number.isFinite(params.args.timeout_ms)
      ? params.args.timeout_ms
      : DEFAULT_TIMEOUT_MS;
  const timeoutMs = Math.min(MAX_TIMEOUT_MS, Math.max(100, Math.floor(requestedTimeout)));

  const useDocker = requireDocker && dockerReady;
  const relCwd = relative(params.workspaceRoot, boundary.resolvedPath).replace(/\\/g, '/');
  const privilegeOpts = useDocker ? {} : resolveExecutionPrivilegeOptions(params.tenantIdentity);
  const spawnCmd = useDocker ? 'docker' : process.platform === 'win32' ? 'cmd.exe' : '/bin/sh';
  const spawnArgs = useDocker
    ? buildDockerSandboxArgs({
        workspaceRoot: params.workspaceRoot,
        command,
        cwdRelative: relCwd,
        image: params.dockerImage
      })
    : process.platform === 'win32'
    ? ['/c', command]
    : ['-c', command];

  const quotaManager = params.quotaManager ?? defaultWorkspaceStorageQuotaManager;
  const quotaRoot = params.quotaRoot;
  if (quotaRoot) {
    try {
      const usage = quotaManager.getUsage(quotaRoot, { forceRecalculate: true });
      if (usage.usedBytes >= usage.limitBytes) {
        throw new StorageQuotaExceededError({
          usedBytes: usage.usedBytes,
          limitBytes: usage.limitBytes,
          incomingBytes: 1
        });
      }
    } catch (err) {
      if (err instanceof StorageQuotaExceededError) {
        return {
          ok: false,
          exitCode: null,
          stdout: '',
          stderr: '',
          output: `[sandbox_exec] Error: ${err.message}`
        };
      }
      throw err;
    }
  }
  const beforeFiles = quotaRoot ? snapshotWorkspaceFiles(params.workspaceRoot) : null;

  const releaseSlot = await acquireSandboxSlot(params.maxConcurrent ?? DEFAULT_MAX_CONCURRENT);
  try {
    return await new Promise<SandboxExecToolResult>((resolvePromise) => {
      const child = spawn(spawnCmd, spawnArgs, {
        cwd: useDocker ? undefined : boundary.resolvedPath,
        env: useDocker ? process.env : buildSanitizedEnv(params.workspaceRoot),
        stdio: ['ignore', 'pipe', 'pipe'],
        ...(privilegeOpts.uid !== undefined ? { uid: privilegeOpts.uid } : {}),
        ...(privilegeOpts.gid !== undefined ? { gid: privilegeOpts.gid } : {})
      });

    let stdout = '';
    let stderr = '';
    let timedOut = false;
    let settled = false;

    const finish = (result: SandboxExecToolResult) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      if (params.signal) {
        params.signal.removeEventListener('abort', onAbort);
      }
      resolvePromise(result);
    };

    const onAbort = () => {
      child.kill('SIGKILL');
      finish({
        ok: false,
        exitCode: null,
        stdout,
        stderr,
        output: '[sandbox_exec] Error: command cancelled.'
      });
    };

    if (params.signal) {
      if (params.signal.aborted) {
        onAbort();
        return;
      }
      params.signal.addEventListener('abort', onAbort, { once: true });
    }

    const timer = setTimeout(() => {
      timedOut = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout.on('data', (chunk: Buffer) => {
      if (Buffer.byteLength(stdout, 'utf-8') < MAX_OUTPUT_BYTES) {
        stdout += chunk.toString('utf-8');
        if (Buffer.byteLength(stdout, 'utf-8') > MAX_OUTPUT_BYTES) {
          stdout = `${stdout.slice(0, MAX_OUTPUT_BYTES)}\n[Truncated]`;
        }
      }
    });

    child.stderr.on('data', (chunk: Buffer) => {
      if (Buffer.byteLength(stderr, 'utf-8') < MAX_OUTPUT_BYTES) {
        stderr += chunk.toString('utf-8');
        if (Buffer.byteLength(stderr, 'utf-8') > MAX_OUTPUT_BYTES) {
          stderr = `${stderr.slice(0, MAX_OUTPUT_BYTES)}\n[Truncated]`;
        }
      }
    });

    child.on('error', (err) => {
      finish({
        ok: false,
        exitCode: null,
        stdout,
        stderr,
        output: `[sandbox_exec] Error: ${err.message}`
      });
    });

    child.on('close', (code) => {
      if (quotaRoot) {
        const postUsage = quotaManager.recalculate(quotaRoot);
        if (postUsage.usedBytes > postUsage.limitBytes) {
          if (beforeFiles) {
            cleanupNewFilesAfterQuotaBreach(params.workspaceRoot, beforeFiles);
            quotaManager.recalculate(quotaRoot);
          }
          const err = new StorageQuotaExceededError({
            usedBytes: postUsage.usedBytes,
            limitBytes: postUsage.limitBytes,
            incomingBytes: postUsage.usedBytes - postUsage.limitBytes
          });
          finish({
            ok: false,
            exitCode: code,
            stdout,
            stderr,
            output: `[sandbox_exec] Error: ${err.message}`
          });
          return;
        }
      }
      if (timedOut) {
        finish({
          ok: false,
          exitCode: code,
          stdout,
          stderr,
          output: `[sandbox_exec] Error: command timed out after ${timeoutMs}ms.`
        });
        return;
      }
      const ok = code === 0;
      const parts = [
        `[sandbox_exec] exitCode=${code ?? 'null'}`,
        stdout.trim() ? `STDOUT:\n${stdout.trim()}` : '',
        stderr.trim() ? `STDERR:\n${stderr.trim()}` : ''
      ].filter(Boolean);
      finish({
        ok,
        exitCode: code,
        stdout,
        stderr,
        output: parts.join('\n')
      });
    });
    });
  } finally {
    releaseSlot();
  }
}
