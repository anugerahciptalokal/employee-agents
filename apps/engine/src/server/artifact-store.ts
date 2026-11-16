import { randomUUID } from 'crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'fs';
import { extname, resolve } from 'path';
import type { WorkspaceDatabase, ArtifactRecord } from '../core/db';
import { getDataLayoutPaths } from '../core/data-root';
import type { OpenAIToolDefinition } from '../core/agents/ai-gateway-client';
import {
  defaultWorkspaceStorageQuotaManager,
  type WorkspaceStorageQuotaManager
} from './workspace-storage-quota';

export const ARTIFACT_OPENAI_TOOLS: OpenAIToolDefinition[] = [
  {
    type: 'function',
    function: {
      name: 'save_artifact',
      description:
        'Save a structured deliverable (report, summary, code, CSV, or markdown document) as a persistent workspace artifact in storage/.',
      parameters: {
        type: 'object',
        properties: {
          title: {
            type: 'string',
            description: 'Human-readable title of the artifact.'
          },
          file_name: {
            type: 'string',
            description: 'File name with extension, e.g. report.md or data.csv.'
          },
          content: {
            type: 'string',
            description: 'Full text content of the artifact.'
          },
          mime_type: {
            type: 'string',
            description: 'Optional MIME type (defaults based on extension).'
          }
        },
        required: ['title', 'file_name', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'read_artifact',
      description: 'Read the content and metadata of a saved workspace artifact by ID.',
      parameters: {
        type: 'object',
        properties: {
          artifact_id: {
            type: 'string',
            description: 'Artifact ID returned by save_artifact or artifact listing.'
          }
        },
        required: ['artifact_id']
      }
    }
  }
];

function inferMimeType(fileName: string): string {
  const ext = extname(fileName).toLowerCase();
  if (ext === '.md') return 'text/markdown';
  if (ext === '.json') return 'application/json';
  if (ext === '.csv') return 'text/csv';
  if (ext === '.html') return 'text/html';
  return 'text/plain';
}

export class ArtifactStore {
  private readonly db: WorkspaceDatabase;
  private readonly dataRootDir: string;
  private readonly storageDir: string;
  private readonly quotaManager: WorkspaceStorageQuotaManager;

  constructor(
    db: WorkspaceDatabase,
    dataRoot?: string,
    options?: { quotaManager?: WorkspaceStorageQuotaManager }
  ) {
    this.db = db;
    const layout = getDataLayoutPaths(dataRoot);
    this.dataRootDir = layout.rootDir;
    this.storageDir = layout.storageDir;
    this.quotaManager = options?.quotaManager ?? defaultWorkspaceStorageQuotaManager;
    mkdirSync(this.storageDir, { recursive: true });
  }

  public saveArtifact(input: {
    conversationId: string;
    agentId?: string;
    title: string;
    fileName: string;
    content: string;
    mimeType?: string;
  }): ArtifactRecord {
    const id = randomUUID();
    const safeFileName = input.fileName
      .trim()
      .replace(/[^a-zA-Z0-9._-]/g, '_')
      .replace(/^\.+/, '') || `artifact_${id}.md`;
    const diskName = `${id.slice(0, 8)}_${safeFileName}`;
    const fullPath = resolve(this.storageDir, diskName);

    const prefix = this.storageDir.endsWith('/') ? this.storageDir : `${this.storageDir}/`;
    if (!fullPath.startsWith(prefix)) {
      throw new Error('Invalid artifact path.');
    }

    const buffer = Buffer.from(input.content, 'utf-8');
    this.quotaManager.assertQuota(this.dataRootDir, buffer.byteLength);
    writeFileSync(fullPath, buffer);
    this.quotaManager.recordDelta(this.dataRootDir, buffer.byteLength, 'artifacts');

    const existingVersions = this.db
      .listArtifacts(input.conversationId)
      .filter((a) => a.fileName === safeFileName);
    const latestPrevious = existingVersions[0];
    const nextVersion = latestPrevious ? (latestPrevious.version ?? 1) + 1 : 1;

    const record: ArtifactRecord = {
      id,
      conversationId: input.conversationId,
      agentId: input.agentId || null,
      title: input.title.trim() || safeFileName,
      fileName: safeFileName,
      relativePath: `storage/${diskName}`,
      mimeType: input.mimeType?.trim() || inferMimeType(safeFileName),
      sizeBytes: buffer.byteLength,
      version: nextVersion,
      parentArtifactId: latestPrevious?.id ?? null,
      createdAt: Date.now()
    };

    this.db.createArtifactRecord(record);
    return record;
  }

  public readArtifactContent(artifactId: string): { record: ArtifactRecord; content: string } | null {
    const record = this.db.getArtifactById(artifactId);
    if (!record) return null;
    const fileName = record.relativePath.replace(/^storage\//, '');
    const fullPath = resolve(this.storageDir, fileName);
    if (!existsSync(fullPath)) return null;
    return {
      record,
      content: readFileSync(fullPath, 'utf-8')
    };
  }
}
