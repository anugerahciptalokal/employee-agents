# Employee Agents Engine (Open Source)

Self-hosted, local-first AI agent runtime engine powering persistent AI teammates with multi-provider LLM routing, tool sandboxing, MCP/connectors, local SQLite state, and per-agent isolated headless browser sessions.

Connect this open-source engine directly to the official **Employee Agents** Web, Desktop, or Mobile client at [employee-agents.com](https://employee-agents.com) — your API keys, workspace files, and browser sessions stay 100% on your own machine or VPS.

## Quickstart

### Option 1: Docker Compose (Recommended)

```bash
cp apps/engine/.env.example .env
docker compose -f apps/engine/docker-compose.yml up -d
```

The engine will start on `http://localhost:4100`.

### Option 2: Node.js (v20+, 1 Command)

```bash
npm start
```

`npm start` automatically installs dependencies on the first run, builds the engine, and starts it on `http://localhost:4100` (with a 1-click Connect URL & QR code printed right in your terminal). To force a rebuild after pulling updates, run `npm run dev`.

Verify health:

```bash
curl http://localhost:4100/api/health
curl http://localhost:4100/api/meta
```

## Connect with Official Frontend

1. Start the engine locally (`http://localhost:4100`) or on your own HTTPS VPS.
2. Open [employee-agents.com](https://employee-agents.com) (or the Employee Agents Desktop/Mobile app).
3. Choose **Connect Self-Hosted Engine** and enter your engine URL (`http://localhost:4100`).

> Want zero-setup managed cloud hosting, multi-workspace RBAC, team invites, and cloud sync? Use [Employee Agents Cloud](https://employee-agents.com).

## Core Capabilities

- **Multi-Provider LLM Router:** Anthropic, OpenAI-compatible gateways, OpenRouter, Codex, with streaming, retry policies, and secret redaction.
- **Tool Sandbox & Interactive Approvals:** Policy-enforced tool execution, MCP client integration, and interactive human-in-the-loop approvals.
- **Per-Agent Browser Isolation:** Isolated headless Chromium sessions and profiles per agent/channel scope.
- **Local-First Persistence:** Encrypted vault + SQLite workspace database stored under `.data/`.
- **Real-Time WebSocket Hub:** Live turn streaming, workspace sync, and IDE bridge support.

## License

This repository is licensed under the **GNU Affero General Public License v3.0 (AGPL-3.0)** — see [LICENSE](./LICENSE).

You are free to self-host, inspect, and modify the engine for personal or commercial use. If you modify the engine and offer it as a networked service/SaaS, AGPL-3.0 requires you to make your modified source code available under AGPL-3.0.

For commercial licensing without AGPL-3.0 obligations or Enterprise multi-tenant deployments, contact us via [employee-agents.com](https://employee-agents.com).
