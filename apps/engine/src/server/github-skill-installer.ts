import { gunzipSync } from 'zlib';
import { mkdirSync, writeFileSync } from 'fs';
import { dirname, posix, resolve } from 'path';
import { saveSkillMarkdown, type SkillScope } from './agent-skills';
import { validatePathBoundary } from '../core/file/security-guard';

const MAX_TARBALL_BYTES = 15 * 1024 * 1024; // 15 MB
const MAX_EXTRACTED_FILES = 400;
const MAX_SINGLE_FILE_BYTES = 1 * 1024 * 1024; // 1 MB

export interface ParsedGitHubRepo {
  owner: string;
  repo: string;
  ref?: string;
  subpath?: string;
}

export interface TarFileEntry {
  path: string;
  content: Buffer;
}

export interface InstalledGitHubSkillSummary {
  name: string;
  skillDir: string;
  scope: SkillScope;
  supportingFiles: number;
}

export interface InstallGitHubSkillsResult {
  ok: boolean;
  repo: string;
  installedSkills: InstalledGitHubSkillSummary[];
  message: string;
}

/**
 * Parses a GitHub repository URL (or owner/repo shorthand) into owner, repo, optional ref and subpath.
 * Rejects non-GitHub hosts and malformed inputs.
 */
export function parseGitHubRepoUrl(rawUrl: string): ParsedGitHubRepo | null {
  const trimmed = (rawUrl || '').trim();
  if (!trimmed) return null;

  // Support shorthand owner/repo
  const shorthandMatch = /^([A-Za-z0-9_.-]+)\/([A-Za-z0-9_.-]+)$/.exec(trimmed);
  if (shorthandMatch) {
    return {
      owner: shorthandMatch[1],
      repo: shorthandMatch[2].replace(/\.git$/i, ''),
      ref: undefined,
      subpath: undefined
    };
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') {
    return null;
  }
  const hostname = parsed.hostname.toLowerCase();
  if (hostname !== 'github.com' && hostname !== 'www.github.com') {
    return null;
  }

  const segments = parsed.pathname
    .split('/')
    .map((s) => s.trim())
    .filter(Boolean);
  if (segments.length < 2) {
    return null;
  }

  const owner = segments[0];
  const repo = segments[1].replace(/\.git$/i, '');
  if (!/^[A-Za-z0-9_.-]+$/.test(owner) || !/^[A-Za-z0-9_.-]+$/.test(repo)) {
    return null;
  }

  let ref: string | undefined;
  let subpath: string | undefined;
  if ((segments[2] === 'tree' || segments[2] === 'blob') && segments[3]) {
    ref = segments[3];
    if (segments.length > 4) {
      subpath = segments.slice(4).join('/');
    }
  }

  return { owner, repo, ref, subpath };
}

function readTarString(buf: Buffer, start: number, length: number): string {
  const slice = buf.subarray(start, start + length);
  const nullIdx = slice.indexOf(0);
  const raw = (nullIdx >= 0 ? slice.subarray(0, nullIdx) : slice).toString('utf-8');
  return raw.trim();
}

function sanitizeArchiveEntryPath(rawPath: string): string | null {
  if (!rawPath) return null;
  const normalizedSlashes = rawPath.replace(/\\/g, '/');
  if (normalizedSlashes.startsWith('/')) return null;

  // Strip GitHub's single top-level "<owner>-<repo>-<sha>/" prefix
  const parts = normalizedSlashes.split('/').filter(Boolean);
  if (parts.length <= 1) return null;
  const withoutRoot = parts.slice(1);

  if (withoutRoot.some((seg) => seg === '..' || seg === '.')) {
    return null;
  }
  const normalized = posix.normalize(withoutRoot.join('/'));
  if (!normalized || normalized.startsWith('/') || normalized.startsWith('..')) {
    return null;
  }
  return normalized;
}

/**
 * Parses a gzipped POSIX ustar tar archive into regular file entries in memory.
 * Rejects symlinks, absolute paths, and path-traversal entries.
 */
export function extractTarGzEntries(archiveBuffer: Buffer): TarFileEntry[] {
  const tarBuf = gunzipSync(archiveBuffer);
  const entries: TarFileEntry[] = [];
  let offset = 0;
  let paxPathOverride: string | null = null;

  while (offset + 512 <= tarBuf.length) {
    const header = tarBuf.subarray(offset, offset + 512);
    // Two consecutive zero blocks mark end-of-archive
    let allZero = true;
    for (let i = 0; i < 512; i++) {
      if (header[i] !== 0) {
        allZero = false;
        break;
      }
    }
    if (allZero) break;

    const name = readTarString(header, 0, 100);
    const prefix = readTarString(header, 345, 155);
    const sizeOctal = readTarString(header, 124, 12);
    const typeFlag = String.fromCharCode(header[156] || 48);
    const size = Number.parseInt(sizeOctal || '0', 8) || 0;

    const dataStart = offset + 512;
    const dataEnd = dataStart + size;
    const paddedSize = Math.ceil(size / 512) * 512;
    offset = dataStart + paddedSize;

    if (dataEnd > tarBuf.length) break;

    // PAX extended header ('x') may carry long path attributes
    if (typeFlag === 'x') {
      const paxText = tarBuf.subarray(dataStart, dataEnd).toString('utf-8');
      const pathMatch = /\d+\s+path=([^\n]+)/.exec(paxText);
      if (pathMatch?.[1]) {
        paxPathOverride = pathMatch[1].trim();
      }
      continue;
    }

    // GNU LongLink ('L')
    if (typeFlag === 'L') {
      paxPathOverride = tarBuf.subarray(dataStart, dataEnd).toString('utf-8').replace(/\0+$/, '');
      continue;
    }

    const fullRawPath = paxPathOverride ?? (prefix ? `${prefix}/${name}` : name);
    paxPathOverride = null;

    // Only regular files ('0' or '\0')
    if (typeFlag !== '0' && typeFlag !== '\0') {
      continue;
    }
    if (size > MAX_SINGLE_FILE_BYTES) {
      continue;
    }

    const safeRelPath = sanitizeArchiveEntryPath(fullRawPath);
    if (!safeRelPath) {
      continue;
    }

    entries.push({
      path: safeRelPath,
      content: Buffer.from(tarBuf.subarray(dataStart, dataEnd))
    });

    if (entries.length >= MAX_EXTRACTED_FILES) {
      break;
    }
  }

  return entries;
}

function extractFrontmatterSkillName(markdown: string): string | null {
  const match = /^---\r?\n([\s\S]*?)\r?\n---/.exec(markdown.trimStart());
  if (!match) return null;
  const nameLine = /^\s*name\s*:\s*(.+)$/m.exec(match[1]);
  if (!nameLine?.[1]) return null;
  const cleaned = nameLine[1].trim().replace(/^["']|["']$/g, '').trim();
  return cleaned || null;
}

function normalizeSkillSlug(raw: string): string {
  return raw
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9._-]+/g, '-')
    .replace(/^-+|-+$/g, '');
}

/**
 * Downloads a GitHub repository tarball over HTTPS, auto-detects every SKILL.md directory,
 * and installs each discovered skill + supporting files into the workspace or agent skill registry.
 */
export async function installSkillsFromGitHub(params: {
  repoUrl: string;
  targetScope: 'workspace' | 'agent';
  agentId?: string;
  ownerUserId?: string;
  dataRoot?: string;
  fetchImpl?: typeof fetch;
}): Promise<InstallGitHubSkillsResult> {
  const parsed = parseGitHubRepoUrl(params.repoUrl);
  if (!parsed) {
    return {
      ok: false,
      repo: params.repoUrl,
      installedSkills: [],
      message: `Invalid GitHub repository URL: "${params.repoUrl}". Expected https://github.com/<owner>/<repo>.`
    };
  }

  const repoSlug = `${parsed.owner}/${parsed.repo}`;
  const scope: SkillScope = params.targetScope === 'agent' ? 'agent' : 'workspace';
  if (scope === 'agent' && !params.agentId?.trim()) {
    return {
      ok: false,
      repo: repoSlug,
      installedSkills: [],
      message: 'target_agent_id or target_agent_name is required when target_scope is "agent".'
    };
  }

  const tarballUrl = parsed.ref
    ? `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/tarball/${encodeURIComponent(parsed.ref)}`
    : `https://api.github.com/repos/${parsed.owner}/${parsed.repo}/tarball`;

  const fetchFn = params.fetchImpl ?? fetch;
  let archiveBuffer: Buffer;
  try {
    const response = await fetchFn(tarballUrl, {
      headers: {
        Accept: 'application/vnd.github+json',
        'User-Agent': 'open-employee-skill-installer'
      },
      redirect: 'follow'
    });
    if (!response.ok) {
      return {
        ok: false,
        repo: repoSlug,
        installedSkills: [],
        message: `Failed to download GitHub repository ${repoSlug} (HTTP ${response.status}).`
      };
    }
    const arrayBuf = await response.arrayBuffer();
    if (arrayBuf.byteLength > MAX_TARBALL_BYTES) {
      return {
        ok: false,
        repo: repoSlug,
        installedSkills: [],
        message: `Repository archive exceeds ${Math.round(MAX_TARBALL_BYTES / (1024 * 1024))} MB safety limit.`
      };
    }
    archiveBuffer = Buffer.from(arrayBuf);
  } catch (err) {
    return {
      ok: false,
      repo: repoSlug,
      installedSkills: [],
      message: `Network error downloading ${repoSlug}: ${err instanceof Error ? err.message : String(err)}`
    };
  }

  let entries: TarFileEntry[];
  try {
    entries = extractTarGzEntries(archiveBuffer);
  } catch (err) {
    return {
      ok: false,
      repo: repoSlug,
      installedSkills: [],
      message: `Failed to extract archive from ${repoSlug}: ${err instanceof Error ? err.message : String(err)}`
    };
  }

  const filteredEntries = parsed.subpath
    ? entries.filter(
        (entry) => entry.path === parsed.subpath || entry.path.startsWith(`${parsed.subpath}/`)
      )
    : entries;

  const skillEntries = filteredEntries.filter((entry) => {
    const base = posix.basename(entry.path).toLowerCase();
    return base === 'skill.md';
  });

  if (skillEntries.length === 0) {
    return {
      ok: false,
      repo: repoSlug,
      installedSkills: [],
      message: `No SKILL.md files were found in ${repoSlug}.`
    };
  }

  const installedSkills: InstalledGitHubSkillSummary[] = [];

  for (const skillEntry of skillEntries) {
    const skillDirInRepo = posix.dirname(skillEntry.path);
    const markdown = skillEntry.content.toString('utf-8');
    const folderFallback =
      skillDirInRepo && skillDirInRepo !== '.'
        ? posix.basename(skillDirInRepo)
        : parsed.repo;
    const rawName = extractFrontmatterSkillName(markdown) || folderFallback;
    const skillName = normalizeSkillSlug(rawName) || normalizeSkillSlug(parsed.repo);

    const saved = saveSkillMarkdown({
      name: skillName,
      markdown,
      scope,
      agentId: scope === 'agent' ? params.agentId : undefined,
      ownerUserId: params.ownerUserId,
      dataRoot: params.dataRoot
    });

    if (!saved.ok || !saved.skillDir) {
      continue;
    }

    let supportingFiles = 0;
    const prefix = skillDirInRepo && skillDirInRepo !== '.' ? `${skillDirInRepo}/` : '';
    for (const candidate of filteredEntries) {
      if (candidate.path === skillEntry.path) continue;
      if (prefix && !candidate.path.startsWith(prefix)) continue;
      const relInsideSkill = prefix ? candidate.path.slice(prefix.length) : candidate.path;
      if (!relInsideSkill || relInsideSkill.toLowerCase().endsWith('/skill.md')) continue;

      const destPath = resolve(saved.skillDir, relInsideSkill);
      const boundary = validatePathBoundary(saved.skillDir, destPath);
      if (!boundary.isSafe) continue;

      mkdirSync(dirname(destPath), { recursive: true });
      writeFileSync(destPath, candidate.content);
      supportingFiles += 1;
    }

    installedSkills.push({
      name: skillName,
      skillDir: saved.skillDir,
      scope,
      supportingFiles
    });
  }

  if (installedSkills.length === 0) {
    return {
      ok: false,
      repo: repoSlug,
      installedSkills: [],
      message: `Found ${skillEntries.length} SKILL.md file(s) in ${repoSlug}, but none passed validation.`
    };
  }

  const targetDesc =
    scope === 'agent' ? `agent "${params.agentId}"` : 'entire workspace (all agents)';
  const namesList = installedSkills.map((s) => s.name).join(', ');
  return {
    ok: true,
    repo: repoSlug,
    installedSkills,
    message: `Installed ${installedSkills.length} skill(s) from ${repoSlug} into ${targetDesc}: ${namesList}.`
  };
}
