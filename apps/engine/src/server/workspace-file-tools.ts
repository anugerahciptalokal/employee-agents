import { appendFileSync, existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'fs';
import { basename, dirname, extname, join, relative, resolve } from 'path';
import { deflateRawSync } from 'zlib';
import type { OpenAIToolDefinition } from '../core/agents/ai-gateway-client';
import { isExtensionBlocked, validatePathBoundary } from '../core/file/security-guard';
import {
  resolveBrowserAttachmentDir,
  type SavedMediaAttachment
} from './tool-loop/browser-media-and-docs';
import {
  defaultWorkspaceStorageQuotaManager,
  StorageQuotaExceededError,
  type WorkspaceStorageQuotaManager
} from './workspace-storage-quota';

const MAX_READ_BYTES = 64 * 1024;
const MAX_LIST_ENTRIES = 100;
const MAX_ATTACHMENT_BYTES = 20 * 1024 * 1024;
const MAX_ZIP_FILES = 200;

export const WORKSPACE_FILE_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'workspace_read_file',
      description: 'Read a UTF-8 text file from the active workspace directory.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative path inside the workspace.' }
        },
        required: ['path']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'workspace_write_file',
      description:
        'Create, overwrite, or append to a UTF-8 text file inside the active workspace directory. For large files (such as full HTML landing pages), write the first part with append=false and continue directly on the same target file with append=true — never create temporary .chunk-* directories or combiner scripts.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path inside the workspace.' },
          content: { type: 'string', description: 'UTF-8 text content to write or append.' },
          append: {
            type: 'boolean',
            description:
              'When true, appends content to the end of the file (creating it if missing) instead of overwriting. Defaults to false.'
          }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'workspace_list_files',
      description: 'List files and subdirectories inside a workspace directory.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative directory path (default ".").' }
        }
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'workspace_patch_file',
      description:
        'Apply an exact targeted text replacement inside an existing UTF-8 workspace file without rewriting the entire file.',
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path inside the workspace.' },
          target: { type: 'string', description: 'Exact existing text block to replace.' },
          replacement: { type: 'string', description: 'Replacement text.' }
        },
        required: ['path', 'target', 'replacement']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'workspace_search_files',
      description:
        'Recursively search filenames and UTF-8 text content inside the workspace directory for a query string.',
      parameters: {
        type: 'object',
        properties: {
          query: { type: 'string', description: 'Case-insensitive text or filename pattern to search for.' },
          path: { type: 'string', description: 'Optional relative subdirectory to search (default ".").' },
          max_results: { type: 'number', description: 'Maximum matches to return (default 20, max 50).' }
        },
        required: ['query']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'workspace_send_file',
      description:
        'Attach one or more workspace files or directories directly to the chat message for download. Single standalone files are attached directly; multiple files or directories are automatically bundled into a .zip archive preserving folder structure.',
      parameters: {
        type: 'object',
        properties: {
          paths: {
            type: 'array',
            items: { type: 'string' },
            description: 'One or more relative file or directory paths inside the workspace.'
          },
          zip_name: {
            type: 'string',
            description: 'Optional archive base name when bundling multiple files or a directory into a .zip file.'
          }
        },
        required: ['paths']
      }
    }
  }
];

export function executeWorkspaceFileTool(params: {
  toolName: string;
  args: Record<string, unknown>;
  workspaceRoot: string;
  quotaRoot?: string;
  quotaManager?: WorkspaceStorageQuotaManager;
}): string {
  const rawPath = typeof params.args.path === 'string' && params.args.path.trim() ? params.args.path.trim() : '.';
  const boundary = validatePathBoundary(params.workspaceRoot, rawPath);
  if (!boundary.isSafe) {
    return `[${params.toolName}] Error: path "${rawPath}" escapes workspace boundary.`;
  }

  const quotaManager = params.quotaManager ?? defaultWorkspaceStorageQuotaManager;
  const quotaRoot = params.quotaRoot;

  if (params.toolName === 'workspace_read_file') {
    if (!existsSync(boundary.resolvedPath)) {
      return `[workspace_read_file] Error: file "${rawPath}" does not exist.`;
    }
    const stat = statSync(boundary.resolvedPath);
    if (!stat.isFile()) {
      return `[workspace_read_file] Error: "${rawPath}" is not a file.`;
    }
    const content = readFileSync(boundary.resolvedPath, 'utf-8');
    const bounded = content.length > MAX_READ_BYTES ? `${content.slice(0, MAX_READ_BYTES)}\n[Truncated]` : content;
    return `[workspace_read_file] ${rawPath}\n${bounded}`;
  }

  if (params.toolName === 'workspace_write_file') {
    if (isExtensionBlocked(rawPath)) {
      return `[workspace_write_file] Error: file extension for "${rawPath}" is blocked by security policy.`;
    }
    const content = typeof params.args.content === 'string' ? params.args.content : '';
    const append = params.args.append === true;
    const incomingBytes = Buffer.byteLength(content, 'utf-8');
    const existingBytes = existsSync(boundary.resolvedPath) && statSync(boundary.resolvedPath).isFile()
      ? statSync(boundary.resolvedPath).size
      : 0;
    const deltaBytes = append ? incomingBytes : Math.max(0, incomingBytes - existingBytes);
    if (quotaRoot) {
      try {
        quotaManager.assertQuota(quotaRoot, deltaBytes);
      } catch (err) {
        if (err instanceof StorageQuotaExceededError) {
          return `[workspace_write_file] Error: ${err.message}`;
        }
        throw err;
      }
    }
    mkdirSync(dirname(boundary.resolvedPath), { recursive: true });
    if (append) {
      appendFileSync(boundary.resolvedPath, content, 'utf-8');
      if (quotaRoot) quotaManager.recordDelta(quotaRoot, incomingBytes);
      return `[workspace_write_file] Appended ${incomingBytes} bytes to ${rawPath}.`;
    }
    writeFileSync(boundary.resolvedPath, content, 'utf-8');
    if (quotaRoot) quotaManager.recordDelta(quotaRoot, incomingBytes - existingBytes);
    return `[workspace_write_file] Wrote ${incomingBytes} bytes to ${rawPath}.`;
  }

  if (params.toolName === 'workspace_list_files') {
    if (!existsSync(boundary.resolvedPath)) {
      return `[workspace_list_files] Error: directory "${rawPath}" does not exist.`;
    }
    const entries = readdirSync(boundary.resolvedPath, { withFileTypes: true })
      .slice(0, MAX_LIST_ENTRIES)
      .map((entry) => `${entry.isDirectory() ? '[dir]' : '[file]'} ${entry.name}`);
    const rel = relative(params.workspaceRoot, boundary.resolvedPath) || '.';
    return `[workspace_list_files] ${rel}\n${entries.join('\n') || '(empty)'}`;
  }

  if (params.toolName === 'workspace_patch_file') {
    if (isExtensionBlocked(rawPath)) {
      return `[workspace_patch_file] Error: file extension for "${rawPath}" is blocked by security policy.`;
    }
    if (!existsSync(boundary.resolvedPath)) {
      return `[workspace_patch_file] Error: file "${rawPath}" does not exist.`;
    }
    const stat = statSync(boundary.resolvedPath);
    if (!stat.isFile()) {
      return `[workspace_patch_file] Error: "${rawPath}" is not a file.`;
    }
    const target = typeof params.args.target === 'string' ? params.args.target : '';
    const replacement = typeof params.args.replacement === 'string' ? params.args.replacement : '';
    if (!target) {
      return '[workspace_patch_file] Error: non-empty "target" string is required.';
    }
    const existing = readFileSync(boundary.resolvedPath, 'utf-8');
    if (!existing.includes(target)) {
      return `[workspace_patch_file] Error: target text not found in "${rawPath}".`;
    }
    const updated = existing.replace(target, replacement);
    const updatedBytes = Buffer.byteLength(updated, 'utf-8');
    const deltaBytes = Math.max(0, updatedBytes - stat.size);
    if (quotaRoot) {
      try {
        quotaManager.assertQuota(quotaRoot, deltaBytes);
      } catch (err) {
        if (err instanceof StorageQuotaExceededError) {
          return `[workspace_patch_file] Error: ${err.message}`;
        }
        throw err;
      }
    }
    writeFileSync(boundary.resolvedPath, updated, 'utf-8');
    if (quotaRoot) quotaManager.recordDelta(quotaRoot, updatedBytes - stat.size);
    return `[workspace_patch_file] Patched "${rawPath}" (${updatedBytes} bytes).`;
  }

  if (params.toolName === 'workspace_search_files') {
    const query = typeof params.args.query === 'string' ? params.args.query.trim() : '';
    if (!query) {
      return '[workspace_search_files] Error: query is required.';
    }
    if (!existsSync(boundary.resolvedPath)) {
      return `[workspace_search_files] Error: directory "${rawPath}" does not exist.`;
    }
    const maxResults = Math.min(
      50,
      Math.max(1, Math.floor(typeof params.args.max_results === 'number' ? params.args.max_results : 20))
    );
    const needle = query.toLowerCase();
    const matches: string[] = [];
    const scanDir = (dirAbs: string) => {
      if (matches.length >= maxResults) return;
      const entries = readdirSync(dirAbs, { withFileTypes: true });
      for (const entry of entries) {
        if (matches.length >= maxResults) return;
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist') continue;
        const childAbs = join(dirAbs, entry.name);
        const relPath = relative(params.workspaceRoot, childAbs).replace(/\\/g, '/');
        if (entry.isDirectory()) {
          scanDir(childAbs);
        } else if (entry.isFile() && !isExtensionBlocked(entry.name)) {
          if (relPath.toLowerCase().includes(needle)) {
            matches.push(`${relPath} (filename match)`);
            continue;
          }
          try {
            const st = statSync(childAbs);
            if (st.size > 512 * 1024) continue;
            const text = readFileSync(childAbs, 'utf-8');
            const lines = text.split(/\r?\n/);
            for (let i = 0; i < lines.length; i++) {
              if (lines[i].toLowerCase().includes(needle)) {
                matches.push(`${relPath}:${i + 1}: ${lines[i].trim().slice(0, 160)}`);
                break;
              }
            }
          } catch {
            // Skip unreadable or binary files
          }
        }
      }
    };
    scanDir(boundary.resolvedPath);
    if (matches.length === 0) {
      return `[workspace_search_files] No matches for "${query}".`;
    }
    return `[workspace_search_files] Matches for "${query}" (${matches.length}):\n${matches.join('\n')}`;
  }

  return `[${params.toolName}] Error: unsupported workspace file tool.`;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let j = 0; j < 8; j++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function computeCrc32(buf: Buffer): number {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

/**
 * Pure Node.js ZIP archive builder (DEFLATE, UTF-8 filenames) with zero external dependencies.
 */
export function createZipBuffer(entries: Array<{ name: string; data: Buffer }>): Buffer {
  const localParts: Buffer[] = [];
  const centralParts: Buffer[] = [];
  let offset = 0;

  for (const entry of entries) {
    const normalizedName = entry.name.replace(/\\/g, '/').replace(/^\/+/, '');
    const nameBuf = Buffer.from(normalizedName, 'utf-8');
    const uncompressed = entry.data;
    const compressed = deflateRawSync(uncompressed);
    const crc = computeCrc32(uncompressed);

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0); // Local file header signature
    localHeader.writeUInt16LE(20, 4); // Version needed
    localHeader.writeUInt16LE(0x0800, 6); // UTF-8 filename flag
    localHeader.writeUInt16LE(8, 8); // Compression method: deflate
    localHeader.writeUInt16LE(0, 10); // Mod time
    localHeader.writeUInt16LE(0, 12); // Mod date
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(compressed.length, 18);
    localHeader.writeUInt32LE(uncompressed.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28); // Extra length

    localParts.push(localHeader, nameBuf, compressed);

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0); // Central directory signature
    centralHeader.writeUInt16LE(20, 4); // Version made by
    centralHeader.writeUInt16LE(20, 6); // Version needed
    centralHeader.writeUInt16LE(0x0800, 8); // UTF-8 flag
    centralHeader.writeUInt16LE(8, 10); // Compression method: deflate
    centralHeader.writeUInt16LE(0, 12);
    centralHeader.writeUInt16LE(0, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(compressed.length, 20);
    centralHeader.writeUInt32LE(uncompressed.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(0, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + compressed.length;
  }

  const centralSize = centralParts.reduce((sum, b) => sum + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0); // End of central directory signature
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function guessMimeTypeFromFilename(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  const map: Record<string, string> = {
    '.zip': 'application/zip',
    '.html': 'text/html',
    '.htm': 'text/html',
    '.css': 'text/css',
    '.js': 'application/javascript',
    '.mjs': 'application/javascript',
    '.ts': 'text/typescript',
    '.json': 'application/json',
    '.md': 'text/markdown',
    '.txt': 'text/plain',
    '.csv': 'text/csv',
    '.xml': 'application/xml',
    '.svg': 'image/svg+xml',
    '.png': 'image/png',
    '.jpg': 'image/jpeg',
    '.jpeg': 'image/jpeg',
    '.webp': 'image/webp',
    '.gif': 'image/gif',
    '.pdf': 'application/pdf'
  };
  return map[ext] || 'application/octet-stream';
}

function collectFilesRecursive(
  absDir: string,
  workspaceRoot: string,
  out: Array<{ relPath: string; absPath: string }>
): void {
  const entries = readdirSync(absDir, { withFileTypes: true });
  for (const entry of entries) {
    if (out.length >= MAX_ZIP_FILES) return;
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue;
    const childAbs = join(absDir, entry.name);
    if (entry.isDirectory()) {
      collectFilesRecursive(childAbs, workspaceRoot, out);
    } else if (entry.isFile() && !isExtensionBlocked(entry.name)) {
      const relPath = relative(workspaceRoot, childAbs).replace(/\\/g, '/');
      out.push({ relPath, absPath: childAbs });
    }
  }
}

/**
 * Packages one or more workspace files/directories as a chat attachment.
 * Single standalone files are copied directly; multiple files or directories are auto-zipped.
 */
export function sendWorkspaceFilesAsAttachment(options: {
  paths: string[];
  zipName?: string;
  workspaceRoot: string;
  conversationId: string;
  dataRoot?: string;
}): { ok: boolean; message: string; attachment?: SavedMediaAttachment } {
  const cleanPaths = (options.paths || [])
    .filter((p): p is string => typeof p === 'string' && p.trim().length > 0)
    .map((p) => p.trim());

  if (cleanPaths.length === 0) {
    return { ok: false, message: 'At least one relative workspace file or directory path is required.' };
  }

  const collected: Array<{ relPath: string; absPath: string }> = [];
  const seenRel = new Set<string>();
  let includesDirectory = false;

  for (const rawPath of cleanPaths) {
    const boundary = validatePathBoundary(options.workspaceRoot, rawPath);
    if (!boundary.isSafe) {
      return { ok: false, message: `Path "${rawPath}" escapes workspace boundary.` };
    }
    if (!existsSync(boundary.resolvedPath)) {
      return { ok: false, message: `Path "${rawPath}" does not exist in workspace.` };
    }
    const stat = statSync(boundary.resolvedPath);
    if (stat.isDirectory()) {
      includesDirectory = true;
      const dirFiles: Array<{ relPath: string; absPath: string }> = [];
      collectFilesRecursive(boundary.resolvedPath, options.workspaceRoot, dirFiles);
      for (const item of dirFiles) {
        if (!seenRel.has(item.relPath)) {
          seenRel.add(item.relPath);
          collected.push(item);
        }
      }
    } else if (stat.isFile()) {
      if (isExtensionBlocked(rawPath)) {
        return { ok: false, message: `File extension for "${rawPath}" is blocked by security policy.` };
      }
      const relPath = relative(options.workspaceRoot, boundary.resolvedPath).replace(/\\/g, '/');
      if (!seenRel.has(relPath)) {
        seenRel.add(relPath);
        collected.push({ relPath, absPath: boundary.resolvedPath });
      }
    }
  }

  if (collected.length === 0) {
    return { ok: false, message: 'No eligible files found to attach.' };
  }

  const safeConv = (options.conversationId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_');
  const targetDir = resolveBrowserAttachmentDir(options.conversationId, options.dataRoot);
  mkdirSync(targetDir, { recursive: true });

  const shouldZip = includesDirectory || collected.length > 1;

  if (!shouldZip) {
    const single = collected[0];
    const data = readFileSync(single.absPath);
    if (data.byteLength > MAX_ATTACHMENT_BYTES) {
      return { ok: false, message: `File "${single.relPath}" exceeds the 20MB attachment limit.` };
    }
    const safeFileName = basename(single.relPath).replace(/[^a-zA-Z0-9._-]/g, '_') || `file_${Date.now()}`;
    const destPath = resolve(targetDir, safeFileName);
    writeFileSync(destPath, data);
    const mimeType = guessMimeTypeFromFilename(safeFileName);
    const relativePath = `attachments/${safeConv}/${safeFileName}`;
    return {
      ok: true,
      message: `Attached file "${safeFileName}" (${data.byteLength} bytes) for download.`,
      attachment: {
        relativePath,
        apiUrl: `/api/attachments/${safeConv}/${safeFileName}`,
        fileName: safeFileName,
        mimeType,
        size: data.byteLength
      }
    };
  }

  const entries: Array<{ name: string; data: Buffer }> = [];
  let totalRawBytes = 0;
  for (const item of collected) {
    const data = readFileSync(item.absPath);
    totalRawBytes += data.byteLength;
    if (totalRawBytes > MAX_ATTACHMENT_BYTES * 2) {
      return { ok: false, message: 'Selected files exceed the maximum archive size limit.' };
    }
    entries.push({ name: item.relPath, data });
  }

  const zipBuffer = createZipBuffer(entries);
  if (zipBuffer.byteLength > MAX_ATTACHMENT_BYTES) {
    return { ok: false, message: `Generated ZIP archive (${zipBuffer.byteLength} bytes) exceeds 20MB limit.` };
  }

  const rawZipBase = (options.zipName || 'workspace-files')
    .trim()
    .replace(/\.zip$/i, '')
    .replace(/[^a-zA-Z0-9._-]/g, '_');
  const zipFileName = `${rawZipBase || 'workspace-files'}.zip`;
  const destPath = resolve(targetDir, zipFileName);
  writeFileSync(destPath, zipBuffer);
  const relativePath = `attachments/${safeConv}/${zipFileName}`;
  return {
    ok: true,
    message: `Bundled ${entries.length} files into "${zipFileName}" (${zipBuffer.byteLength} bytes) for download.`,
    attachment: {
      relativePath,
      apiUrl: `/api/attachments/${safeConv}/${zipFileName}`,
      fileName: zipFileName,
      mimeType: 'application/zip',
      size: zipBuffer.byteLength
    }
  };
}
