import { randomUUID } from 'crypto';
import type http from 'http';
import { WebSocket, WebSocketServer } from 'ws';
import { evaluateHardSafetyGuardrail } from './tool-policy-guard';

export type IdeToolName =
  | 'ide_read_file'
  | 'ide_list_files'
  | 'ide_search_code'
  | 'ide_edit_file'
  | 'ide_run_command'
  | 'ide_open_folder'
  | 'ide_find_instruction_file'
  | 'ide_capture_screenshot';

export type IdeApprovalMode = 'ask' | 'auto-edits' | 'plan' | 'full';

const MUTATING_IDE_TOOLS = new Set<IdeToolName>(['ide_edit_file', 'ide_run_command']);

export interface IdeNodeInfo {
  deviceId: string;
  workspaceId: string;
  ideName: string;
  projectName: string;
  rootPath?: string;
  approvalMode?: IdeApprovalMode;
  connectedAt: number;
  lastSeenAt: number;
  online: boolean;
}

interface IdeNodeRecord extends IdeNodeInfo {
  ws: WebSocket;
}

interface PendingRpc {
  requestId: string;
  workspaceId: string;
  deviceId: string;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface PendingIdeApproval {
  approvalId: string;
  workspaceId: string;
  conversationId: string;
  toolName: IdeToolName;
  resolve: (approved: boolean) => void;
  timer: ReturnType<typeof setTimeout>;
}

export interface IdeBridgeOptions {
  broadcastWorkspaceEvent?: (
    payload: Record<string, unknown> & { type: string },
    workspaceId?: string
  ) => void;
  onApprovalModeChange?: (workspaceId: string, approvalMode: IdeApprovalMode) => void;
}

export interface IdeBridgeAttachOptions {
  authenticateUpgrade?: (req: http.IncomingMessage) => { workspaceId: string; deviceId?: string } | null;
}

export class IdeBridgeHub {
  private wss: WebSocketServer | null = null;
  private readonly attachedServers = new WeakSet<http.Server>();
  private readonly nodesByWorkspace = new Map<string, Map<string, IdeNodeRecord>>();
  private readonly pendingRpcs = new Map<string, PendingRpc>();
  private readonly pendingApprovals = new Map<string, PendingIdeApproval>();
  private readonly broadcastWorkspaceEvent?: IdeBridgeOptions['broadcastWorkspaceEvent'];
  private readonly onApprovalModeChange?: IdeBridgeOptions['onApprovalModeChange'];
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  constructor(options?: IdeBridgeOptions) {
    this.broadcastWorkspaceEvent = options?.broadcastWorkspaceEvent;
    this.onApprovalModeChange = options?.onApprovalModeChange;
  }

  public attachToServer(server: http.Server, options?: IdeBridgeAttachOptions): void {
    if (this.attachedServers.has(server)) return;
    this.attachedServers.add(server);

    if (!this.wss) {
      this.wss = new WebSocketServer({ noServer: true, maxPayload: 8 * 1024 * 1024 });
    }

    // Keep IDE WebSocket connections alive through Cloudflare / reverse proxy idle timeouts (~100s)
    if (!this.heartbeatTimer) {
      this.heartbeatTimer = setInterval(() => {
        for (const [wsId, wsMap] of this.nodesByWorkspace.entries()) {
          for (const [devId, node] of wsMap.entries()) {
            if (node.ws.readyState !== 1) {
              this.unregisterNode(wsId, devId, node.ws);
              continue;
            }
            try {
              node.ws.ping();
            } catch {
              this.unregisterNode(wsId, devId, node.ws);
            }
          }
        }
      }, 25_000);
      this.heartbeatTimer.unref?.();
    }

    server.on('upgrade', (request, socket, head) => {
      try {
        const parsed = new URL(request.url || '', 'http://localhost');
        if (parsed.pathname !== '/api/ide/ws' || !this.wss) return;

        let workspaceId = 'default';
        let deviceId = (parsed.searchParams.get('deviceId') || '').trim();

        if (options?.authenticateUpgrade) {
          const auth = options.authenticateUpgrade(request);
          if (!auth) {
            socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
            socket.destroy();
            return;
          }
          workspaceId = auth.workspaceId || 'default';
          if (auth.deviceId) deviceId = auth.deviceId;
        }

        if (!deviceId) {
          socket.write('HTTP/1.1 400 Bad Request\r\nConnection: close\r\n\r\n');
          socket.destroy();
          return;
        }

        this.wss.handleUpgrade(request, socket, head, (ws) => {
          this.registerNode(ws, {
            workspaceId,
            deviceId,
            ideName: parsed.searchParams.get('ideName') || 'IDE',
            projectName: parsed.searchParams.get('projectName') || 'workspace'
          });

          ws.on('message', (raw) => {
            try {
              const msg = JSON.parse(String(raw)) as Record<string, unknown>;
              this.handleNodeMessage(workspaceId, deviceId, msg);
            } catch {
              // Ignore malformed frames
            }
          });

          ws.on('close', () => {
            this.unregisterNode(workspaceId, deviceId, ws);
          });

          ws.on('error', () => {
            this.unregisterNode(workspaceId, deviceId, ws);
          });
        });
      } catch {
        // Ignore malformed upgrade URLs
      }
    });
  }

  public registerNode(
    ws: WebSocket,
    info: {
      workspaceId: string;
      deviceId: string;
      ideName: string;
      projectName: string;
      rootPath?: string;
      approvalMode?: IdeApprovalMode;
    }
  ): void {
    let wsMap = this.nodesByWorkspace.get(info.workspaceId);
    if (!wsMap) {
      wsMap = new Map();
      this.nodesByWorkspace.set(info.workspaceId, wsMap);
    }

    const now = Date.now();
    wsMap.set(info.deviceId, {
      deviceId: info.deviceId,
      workspaceId: info.workspaceId,
      ideName: info.ideName,
      projectName: info.projectName,
      rootPath: info.rootPath,
      approvalMode: info.approvalMode || 'ask',
      connectedAt: now,
      lastSeenAt: now,
      online: true,
      ws
    });

    this.broadcastNodesUpdate(info.workspaceId);
  }

  public unregisterNode(workspaceId: string, deviceId: string, expectedWs?: WebSocket): void {
    const wsMap = this.nodesByWorkspace.get(workspaceId);
    if (!wsMap) return;
    const existing = wsMap.get(deviceId);
    if (!existing) return;
    if (expectedWs && existing.ws !== expectedWs) return;

    wsMap.delete(deviceId);
    if (wsMap.size === 0) {
      this.nodesByWorkspace.delete(workspaceId);
    }

    for (const [reqId, pending] of this.pendingRpcs.entries()) {
      if (pending.workspaceId === workspaceId && pending.deviceId === deviceId) {
        clearTimeout(pending.timer);
        this.pendingRpcs.delete(reqId);
        pending.reject(new Error('IDE node disconnected before completing the request.'));
      }
    }

    this.broadcastNodesUpdate(workspaceId);
  }

  public listNodes(workspaceId: string): IdeNodeInfo[] {
    const wsMap = this.nodesByWorkspace.get(workspaceId);
    if (!wsMap) return [];
    const result: IdeNodeInfo[] = [];
    for (const node of wsMap.values()) {
      result.push({
        deviceId: node.deviceId,
        workspaceId: node.workspaceId,
        ideName: node.ideName,
        projectName: node.projectName,
        rootPath: node.rootPath,
        approvalMode: node.approvalMode,
        connectedAt: node.connectedAt,
        lastSeenAt: node.lastSeenAt,
        online: true
      });
    }
    return result;
  }

  public handleNodeMessage(
    workspaceId: string,
    deviceId: string,
    msg: Record<string, unknown>
  ): void {
    const node = this.nodesByWorkspace.get(workspaceId)?.get(deviceId);
    if (node) {
      node.lastSeenAt = Date.now();
      if (msg.type === 'ide:register') {
        if (typeof msg.ideName === 'string' && msg.ideName.trim()) {
          node.ideName = msg.ideName.trim();
        }
        if (typeof msg.projectName === 'string' && msg.projectName.trim()) {
          node.projectName = msg.projectName.trim();
        }
        if (typeof msg.rootPath === 'string' && msg.rootPath.trim()) {
          node.rootPath = msg.rootPath.trim();
        }
        if (
          msg.approvalMode === 'ask' ||
          msg.approvalMode === 'auto-edits' ||
          msg.approvalMode === 'plan' ||
          msg.approvalMode === 'full'
        ) {
          node.approvalMode = msg.approvalMode;
        }
        this.broadcastNodesUpdate(workspaceId);
        return;
      }
      if (msg.type === 'ide:set_approval_mode') {
        if (
          msg.approvalMode === 'ask' ||
          msg.approvalMode === 'auto-edits' ||
          msg.approvalMode === 'plan' ||
          msg.approvalMode === 'full'
        ) {
          const nextMode = msg.approvalMode;
          node.approvalMode = nextMode;
          const wsMap = this.nodesByWorkspace.get(workspaceId);
          if (wsMap) {
            for (const [siblingId, sibling] of wsMap.entries()) {
              if (siblingId === deviceId) continue;
              sibling.approvalMode = nextMode;
              if (sibling.ws.readyState === 1) {
                try {
                  sibling.ws.send(
                    JSON.stringify({
                      type: 'ide:sync_approval_mode',
                      approvalMode: nextMode
                    })
                  );
                } catch {
                  // Ignore transient socket send failures
                }
              }
            }
          }
          this.onApprovalModeChange?.(workspaceId, nextMode);
          this.broadcastNodesUpdate(workspaceId);
        }
        return;
      }
    }

    if (msg.type === 'ide:rpc_result' && typeof msg.requestId === 'string') {
      const pending = this.pendingRpcs.get(msg.requestId);
      if (!pending) return;
      clearTimeout(pending.timer);
      this.pendingRpcs.delete(msg.requestId);
      if (msg.ok) {
        pending.resolve(msg.result);
      } else {
        pending.reject(
          new Error(typeof msg.error === 'string' ? msg.error : 'IDE tool execution failed.')
        );
      }
    }
  }

  public syncApprovalMode(workspaceId: string, approvalMode: IdeApprovalMode): number {
    const wsMap = this.nodesByWorkspace.get(workspaceId);
    if (!wsMap || wsMap.size === 0) return 0;
    let synced = 0;
    for (const node of wsMap.values()) {
      node.approvalMode = approvalMode;
      if (node.ws.readyState === 1) {
        try {
          node.ws.send(
            JSON.stringify({
              type: 'ide:sync_approval_mode',
              approvalMode
            })
          );
          synced += 1;
        } catch {
          // Ignore transient socket send failures
        }
      }
    }
    this.broadcastNodesUpdate(workspaceId);
    return synced;
  }

  public resolveApproval(approvalId: string, approved: boolean): boolean {
    const pending = this.pendingApprovals.get(approvalId);
    if (!pending) return false;
    clearTimeout(pending.timer);
    this.pendingApprovals.delete(approvalId);
    this.broadcastWorkspaceEvent?.(
      {
        type: 'tool:approval_resolved',
        data: { approvalId, approved }
      },
      pending.workspaceId
    );
    pending.resolve(approved);
    return true;
  }

  public async invokeTool(
    workspaceId: string,
    deviceId: string,
    options: {
      toolName: IdeToolName;
      args: Record<string, unknown>;
      conversationId: string;
      timeoutMs?: number;
      skipApproval?: boolean;
    }
  ): Promise<unknown> {
    const node = this.nodesByWorkspace.get(workspaceId)?.get(deviceId);
    if (!node || node.ws.readyState !== 1) {
      throw new Error(
        'Target IDE node is offline. Open VS Code or Antigravity with Employee Agents connected.'
      );
    }

    const timeoutMs = options.timeoutMs ?? 60_000;

    if (MUTATING_IDE_TOOLS.has(options.toolName) && !options.skipApproval) {
      if (node.approvalMode === 'plan') {
        throw new Error(
          `IDE is in Plan mode (read-only). Switch permission mode in the extension to allow "${options.toolName}".`
        );
      }
      const guardrail = evaluateHardSafetyGuardrail(options.toolName, options.args);
      const autoApproved =
        !guardrail.triggered &&
        (node.approvalMode === 'full' ||
          (node.approvalMode === 'auto-edits' && options.toolName === 'ide_edit_file'));

      if (!autoApproved) {
        const approved = await this.requestApproval({
          workspaceId,
          conversationId: options.conversationId,
          toolName: options.toolName,
          args: options.args,
          timeoutMs,
          reason: guardrail.triggered ? guardrail.reason : undefined
        });
        if (!approved) {
          throw new Error(`IDE action "${options.toolName}" was denied by user.`);
        }
      }
    }

    const liveNode = this.nodesByWorkspace.get(workspaceId)?.get(deviceId);
    if (!liveNode || liveNode.ws.readyState !== 1) {
      throw new Error('Target IDE node went offline before executing the approved action.');
    }

    const requestId = randomUUID();
    return new Promise<unknown>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pendingRpcs.delete(requestId);
        reject(new Error(`IDE tool "${options.toolName}" timed out after ${timeoutMs}ms.`));
      }, timeoutMs);

      this.pendingRpcs.set(requestId, {
        requestId,
        workspaceId,
        deviceId,
        resolve,
        reject,
        timer
      });

      liveNode.ws.send(
        JSON.stringify({
          type: 'ide:rpc_request',
          requestId,
          toolName: options.toolName,
          args: options.args,
          conversationId: options.conversationId
        })
      );
    });
  }

  public close(): void {
    for (const pending of this.pendingApprovals.values()) {
      clearTimeout(pending.timer);
      pending.resolve(false);
    }
    this.pendingApprovals.clear();

    for (const pending of this.pendingRpcs.values()) {
      clearTimeout(pending.timer);
      pending.reject(new Error('IDE bridge shutting down.'));
    }
    this.pendingRpcs.clear();

    for (const wsMap of this.nodesByWorkspace.values()) {
      for (const node of wsMap.values()) {
        try {
          node.ws.close();
        } catch {
          // Ignore close errors
        }
      }
    }
    this.nodesByWorkspace.clear();

    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    if (this.wss) {
      try {
        this.wss.close();
      } catch {
        // Ignore
      }
      this.wss = null;
    }
  }

  private requestApproval(options: {
    workspaceId: string;
    conversationId: string;
    toolName: IdeToolName;
    args: Record<string, unknown>;
    timeoutMs: number;
    reason?: string;
  }): Promise<boolean> {
    const approvalId = randomUUID();
    return new Promise<boolean>((resolve) => {
      const timer = setTimeout(() => {
        if (this.pendingApprovals.delete(approvalId)) {
          this.broadcastWorkspaceEvent?.(
            {
              type: 'tool:approval_resolved',
              data: { approvalId, approved: false }
            },
            options.workspaceId
          );
          resolve(false);
        }
      }, options.timeoutMs);

      this.pendingApprovals.set(approvalId, {
        approvalId,
        workspaceId: options.workspaceId,
        conversationId: options.conversationId,
        toolName: options.toolName,
        resolve,
        timer
      });

      const expiresAt = Date.now() + options.timeoutMs;
      this.broadcastWorkspaceEvent?.(
        {
          type: 'tool:approval_request',
          data: {
            approvalId,
            conversationId: options.conversationId,
            toolName: options.toolName,
            arguments: options.args,
            expiresAt,
            reason: options.reason || `Remote IDE request: ${options.toolName}`
          }
        },
        options.workspaceId
      );
    });
  }

  private broadcastNodesUpdate(workspaceId: string): void {
    this.broadcastWorkspaceEvent?.(
      {
        type: 'ide:nodes_updated',
        nodes: this.listNodes(workspaceId)
      },
      workspaceId
    );
  }
}
