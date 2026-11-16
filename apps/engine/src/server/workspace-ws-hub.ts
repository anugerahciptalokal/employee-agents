import type http from 'http';
import { WebSocket, WebSocketServer } from 'ws';

export interface WorkspaceWsEvent {
  type: 'workspace:connected' | 'workspace:updated' | 'browser:sync';
  reason?: string;
  action?: 'open' | 'navigate';
  url?: string;
  title?: string;
  conversationId?: string;
  ts: number;
}

export interface WorkspaceWsAuthResult {
  workspaceId: string;
}

export interface WorkspaceWsAttachOptions {
  authenticateUpgrade?: (req: http.IncomingMessage) => WorkspaceWsAuthResult | null;
}

/**
 * Lightweight WebSocket hub that notifies web clients whenever workspace state
 * (messages, channels, agents, or background turn status) changes on the server,
 * eliminating periodic /api/workspace polling.
 */
export class WorkspaceWsHub {
  private wss: WebSocketServer | null = null;
  private readonly clients = new Set<WebSocket>();
  private readonly clientWorkspaces = new Map<WebSocket, string>();
  private readonly aliveClients = new WeakSet<WebSocket>();
  private readonly attachedServers = new WeakSet<http.Server>();
  private heartbeatTimer: ReturnType<typeof setInterval> | null = null;

  public attachToServer(server: http.Server, options?: WorkspaceWsAttachOptions): void {
    if (this.attachedServers.has(server)) return;
    this.attachedServers.add(server);

    if (!this.wss) {
      this.wss = new WebSocketServer({ noServer: true, maxPayload: 64 * 1024 });
      this.wss.on('connection', (ws) => {
        this.clients.add(ws);
        this.aliveClients.add(ws);
        ws.on('pong', () => {
          this.aliveClients.add(ws);
        });
        this.sendEvent(ws, { type: 'workspace:connected', ts: Date.now() });

        ws.on('close', () => {
          this.clients.delete(ws);
          this.clientWorkspaces.delete(ws);
        });
        ws.on('error', () => {
          this.clients.delete(ws);
          this.clientWorkspaces.delete(ws);
        });
      });

      // Keep WebSocket connections alive through Cloudflare / reverse proxy idle timeouts (~100s)
      if (!this.heartbeatTimer) {
        this.heartbeatTimer = setInterval(() => {
          for (const ws of this.clients) {
            if (!this.aliveClients.has(ws)) {
              this.clients.delete(ws);
              this.clientWorkspaces.delete(ws);
              try {
                ws.terminate();
              } catch {
                // Ignore
              }
              continue;
            }
            this.aliveClients.delete(ws);
            try {
              ws.ping();
            } catch {
              this.clients.delete(ws);
              this.clientWorkspaces.delete(ws);
            }
          }
        }, 25_000);
        this.heartbeatTimer.unref?.();
      }
    }

    server.on('upgrade', (request, socket, head) => {
      try {
        const { pathname } = new URL(request.url || '', 'http://localhost');
        if ((pathname === '/api/workspace/ws' || pathname === '/api/ws') && this.wss) {
          let workspaceId = 'default';
          if (options?.authenticateUpgrade) {
            const auth = options.authenticateUpgrade(request);
            if (!auth) {
              socket.write('HTTP/1.1 401 Unauthorized\r\nConnection: close\r\n\r\n');
              socket.destroy();
              return;
            }
            workspaceId = auth.workspaceId || 'default';
          }

          this.wss.handleUpgrade(request, socket, head, (ws) => {
            this.clientWorkspaces.set(ws, workspaceId);
            this.wss?.emit('connection', ws, request);
          });
        }
      } catch {
        // Ignore malformed upgrade URLs
      }
    });
  }

  public broadcastUpdate(reason?: string, workspaceId?: string): void {
    this.broadcastPayload(
      {
        type: 'workspace:updated',
        reason,
        ts: Date.now()
      },
      workspaceId
    );
  }

  public broadcastBrowserEvent(
    event: {
      action: 'open' | 'navigate';
      url: string;
      title?: string;
      conversationId?: string;
    },
    workspaceId?: string
  ): void {
    this.broadcastPayload(
      {
        type: 'browser:sync',
        action: event.action,
        url: event.url,
        title: event.title,
        conversationId: event.conversationId,
        ts: Date.now()
      },
      workspaceId
    );
  }

  public broadcastExtensionEvent(
    payload: Record<string, unknown> & { type: string },
    workspaceId?: string
  ): void {
    this.broadcastPayload(
      {
        ...payload,
        ts: Date.now()
      } as WorkspaceWsEvent,
      workspaceId
    );
  }

  private broadcastPayload(payload: WorkspaceWsEvent, workspaceId?: string): void {
    if (this.clients.size === 0) return;
    const encoded = JSON.stringify(payload);
    for (const client of this.clients) {
      if (workspaceId) {
        const clientWorkspace = this.clientWorkspaces.get(client);
        if (clientWorkspace !== workspaceId) continue;
      }
      if (client.readyState === WebSocket.OPEN) {
        try {
          client.send(encoded);
        } catch {
          this.clients.delete(client);
          this.clientWorkspaces.delete(client);
        }
      }
    }
  }

  public close(): void {
    if (this.heartbeatTimer) {
      clearInterval(this.heartbeatTimer);
      this.heartbeatTimer = null;
    }
    for (const client of this.clients) {
      try {
        client.close();
      } catch {
        // Ignore
      }
    }
    this.clients.clear();
    this.clientWorkspaces.clear();
    try {
      this.wss?.close();
    } catch {
      // Ignore
    }
    this.wss = null;
  }

  private sendEvent(ws: WebSocket, event: WorkspaceWsEvent): void {
    if (ws.readyState !== WebSocket.OPEN) return;
    try {
      ws.send(JSON.stringify(event));
    } catch {
      // Ignore
    }
  }
}

