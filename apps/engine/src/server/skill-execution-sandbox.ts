import { spawn } from 'child_process';
import crypto from 'crypto';
import { chmodSync, chownSync, existsSync, mkdirSync } from 'fs';
import { extname, resolve } from 'path';
import { validatePathBoundary } from '../core/file/security-guard';
import { discoverAgentSkills } from './agent-skills';

function sanitizeIdSegment(raw: string): string {
  const cleaned = String(raw || '')
    .trim()
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  if (!cleaned || cleaned === '.' || cleaned === '..') {
    throw new Error('Invalid sandbox identity segment.');
  }
  return cleaned;
}

function deriveDeterministicTenantUid(
  ownerUserId: string,
  memberUserId?: string
): { uid: number; gid: number } {
  const key = memberUserId
    ? `${sanitizeIdSegment(ownerUserId)}:${sanitizeIdSegment(memberUserId)}`
    : sanitizeIdSegment(ownerUserId);
  const digest = crypto.createHash('sha256').update(key).digest();
  const numericId = 10_000 + (digest.readUInt32BE(0) % 50_000);
  return { uid: numericId, gid: numericId };
}

function ensureIsolatedTenantDirectory(
  dirPath: string,
  identity: { uid: number; gid: number }
): string {
  const resolved = resolve(dirPath);
  mkdirSync(resolved, { recursive: true, mode: 0o700 });
  if (process.platform !== 'win32') {
    chmodSync(resolved, 0o700);
    if (typeof process.getuid === 'function' && process.getuid() === 0) {
      chownSync(resolved, identity.uid, identity.gid);
    }
  }
  return resolved;
}

const MAX_SCRIPT_OUTPUT_BYTES = 64 * 1024;
const DEFAULT_SCRIPT_TIMEOUT_MS = 15_000;
const MAX_SCRIPT_TIMEOUT_MS = 60_000;

export interface TenantExecutionIdentity {
  ownerUserId: string;
  memberUserId?: string;
}

export interface SkillScriptExecutionInput {
  agentId: string;
  skillName: string;
  scriptName: string;
  args?: string[];
  dataRoot?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  tenantIdentity?: TenantExecutionIdentity;
  workingDirectory?: string;
}

/**
 * Resolves spawn privilege-drop options ({ uid, gid }) when running as root on POSIX.
 * Returns an empty object in non-root or non-POSIX environments.
 */
export function resolveExecutionPrivilegeOptions(
  tenantIdentity?: TenantExecutionIdentity,
  env: { platform?: NodeJS.Platform; isRoot?: boolean } = {}
): { uid?: number; gid?: number } {
  if (!tenantIdentity?.ownerUserId) return {};
  const platform = env.platform ?? process.platform;
  if (platform === 'win32') return {};

  const isRoot =
    env.isRoot ?? (typeof process.getuid === 'function' && process.getuid() === 0);
  if (!isRoot) return {};

  return deriveDeterministicTenantUid(tenantIdentity.ownerUserId, tenantIdentity.memberUserId);
}

export interface SkillScriptExecutionResult {
  success: boolean;
  exitCode: number | null;
  stdout: string;
  stderr: string;
  error?: string;
}

function buildSanitizedEnv(isolatedDir?: string): Record<string, string> {
  const safe: Record<string, string> = {};
  for (const key of ['PATH', 'LANG', 'LC_ALL', 'TMPDIR', 'TMP', 'TEMP']) {
    if (process.env[key]) {
      safe[key] = process.env[key]!;
    }
  }
  if (isolatedDir) {
    safe.HOME = isolatedDir;
    safe.TMPDIR = isolatedDir;
    safe.TMP = isolatedDir;
    safe.TEMP = isolatedDir;
  }
  safe.NODE_ENV = 'production';
  return safe;
}

function resolveRunner(scriptPath: string): { command: string; prefixArgs: string[] } | null {
  const ext = extname(scriptPath).toLowerCase();
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') {
    return { command: process.execPath, prefixArgs: [] };
  }
  if (ext === '.py') {
    return { command: 'python3', prefixArgs: [] };
  }
  if (ext === '.sh') {
    return { command: '/bin/sh', prefixArgs: [] };
  }
  return null;
}

/**
 * Executes an allowlisted script inside `<skillDir>/scripts/` with sanitized env,
 * strict path boundary validation, timeout, and output size cap.
 */
export async function executeSkillScript(
  input: SkillScriptExecutionInput
): Promise<SkillScriptExecutionResult> {
  const skills = discoverAgentSkills(input.agentId, input.dataRoot).filter((s) => s.enabled);
  const skill = skills.find(
    (s) => s.name.trim().toLowerCase() === input.skillName.trim().toLowerCase()
  );
  if (!skill) {
    return {
      success: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      error: `Skill "${input.skillName}" not found or disabled.`
    };
  }

  const scriptsDir = resolve(skill.dirPath, 'scripts');
  const boundary = validatePathBoundary(scriptsDir, input.scriptName);
  if (!boundary.isSafe || !existsSync(boundary.resolvedPath)) {
    return {
      success: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      error: `Script "${input.scriptName}" is outside skill scripts/ boundary or does not exist.`
    };
  }

  const runner = resolveRunner(boundary.resolvedPath);
  if (!runner) {
    return {
      success: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      error: `Unsupported script extension for "${input.scriptName}".`
    };
  }

  const timeoutMs = Math.min(
    MAX_SCRIPT_TIMEOUT_MS,
    Math.max(1_000, input.timeoutMs ?? DEFAULT_SCRIPT_TIMEOUT_MS)
  );

  if (input.signal?.aborted) {
    return {
      success: false,
      exitCode: null,
      stdout: '',
      stderr: '',
      error: 'Script execution aborted.'
    };
  }

  const privilegeOpts = resolveExecutionPrivilegeOptions(input.tenantIdentity);
  let executionCwd = skill.dirPath;
  if (input.workingDirectory) {
    if (input.tenantIdentity && privilegeOpts.uid !== undefined && privilegeOpts.gid !== undefined) {
      executionCwd = ensureIsolatedTenantDirectory(input.workingDirectory, {
        uid: privilegeOpts.uid,
        gid: privilegeOpts.gid
      });
    } else {
      executionCwd = resolve(input.workingDirectory);
    }
  }

  return new Promise<SkillScriptExecutionResult>((resolvePromise) => {
    const child = spawn(
      runner.command,
      [...runner.prefixArgs, boundary.resolvedPath, ...(input.args || [])],
      {
        cwd: executionCwd,
        env: buildSanitizedEnv(input.workingDirectory ? executionCwd : undefined),
        stdio: ['ignore', 'pipe', 'pipe'],
        ...privilegeOpts
      }
    );

    let stdout = '';
    let stderr = '';
    let killedByTimeout = false;
    let killedByAbort = false;

    const onAbort = () => {
      killedByAbort = true;
      child.kill('SIGKILL');
    };
    input.signal?.addEventListener('abort', onAbort, { once: true });

    const timer = setTimeout(() => {
      killedByTimeout = true;
      child.kill('SIGKILL');
    }, timeoutMs);

    child.stdout?.on('data', (chunk: Buffer) => {
      if (stdout.length < MAX_SCRIPT_OUTPUT_BYTES) {
        stdout += chunk.toString('utf-8').slice(0, MAX_SCRIPT_OUTPUT_BYTES - stdout.length);
      }
    });

    child.stderr?.on('data', (chunk: Buffer) => {
      if (stderr.length < MAX_SCRIPT_OUTPUT_BYTES) {
        stderr += chunk.toString('utf-8').slice(0, MAX_SCRIPT_OUTPUT_BYTES - stderr.length);
      }
    });

    child.on('error', (err) => {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      resolvePromise({
        success: false,
        exitCode: null,
        stdout,
        stderr,
        error: err.message
      });
    });

    child.on('close', (code) => {
      clearTimeout(timer);
      input.signal?.removeEventListener('abort', onAbort);
      if (killedByAbort) {
        resolvePromise({
          success: false,
          exitCode: code,
          stdout,
          stderr,
          error: 'Script execution aborted.'
        });
        return;
      }
      if (killedByTimeout) {
        resolvePromise({
          success: false,
          exitCode: code,
          stdout,
          stderr,
          error: `Script timed out after ${timeoutMs}ms.`
        });
        return;
      }
      resolvePromise({
        success: code === 0,
        exitCode: code,
        stdout,
        stderr,
        error: code === 0 ? undefined : stderr || `Script exited with code ${code}.`
      });
    });
  });
}

export const SKILL_SCRIPT_OPENAI_TOOLS = [
  {
    type: 'function' as const,
    function: {
      name: 'run_skill_script',
      description: 'Execute an allowlisted script inside an enabled skill scripts/ directory.',
      parameters: {
        type: 'object',
        properties: {
          skill_name: { type: 'string' },
          script_name: { type: 'string' },
          args: { type: 'array', items: { type: 'string' } }
        },
        required: ['skill_name', 'script_name']
      }
    }
  }
];
