# Employee Agents to Universal Agent Harness

Status: read-only technical plan. No implementation has started.
Date: 2026-11-05
Repository: `/Users/ivannofickadhanugraha/my-work/dev/employee-agents`

## Document control

- Evidence labels:
  - **VERIFIED**: read directly from source or executed during this investigation.
  - **INFERRED**: follows from verified code but was not executed.
  - **RECOMMENDATION**: architectural choice proposed by this document.
  - **UNKNOWN**: cannot be determined from the repository as inspected.
- Current-state claims use repository source only. OpenBot public documentation was read as a behavioral reference. No OpenBot code, tests, documentation, fixtures, or naming is copied.
- This document consolidates the six requested deliverables:
  1. Repository Audit
  2. Capability Matrix
  3. Architecture Proposal
  4. Execution Flow
  5. Implementation Roadmap
  6. Technical Risk Assessment
- The final section answers the five required closing questions.
- Companion design document: [employee-agents-agent-harness-engine-design.md](./employee-agents-agent-harness-engine-design.md).
- Reconciliation status (2026-11-05): The authoritative state machines, event contract, sandbox model, native bridge protocol, approval binding, verification contracts, and phased roadmap are in [employee-agents-agent-harness-implementation-roadmap.md](./employee-agents-agent-harness-implementation-roadmap.md). Where this document and the roadmap differ, the roadmap wins.

## Glossary in plain language

- **Agent Harness**: the system that lets an AI agent understand a request, make a plan, use tools, watch progress, recover from failure, and verify the result. It is not the chat UI.
- **Run**: one unit of user work. A run has a goal, a plan, steps, events, and a final outcome.
- **Step**: one action inside a run, such as "read the file", "ask a sub-agent", or "verify the build".
- **Tool**: a controlled capability the agent can call, such as read a file or open a browser page.
- **Tool Registry**: the catalog that describes every tool, its input schema, risk level, timeout, and permission.
- **Provider Adapter**: the code that talks to one AI provider or agent runtime, for example OpenAI-compatible HTTP, Anthropic, Gemini, Codex CLI, or ACP.
- **Context Engine**: the component that decides what the model sees, within a token budget.
- **Planner**: the component that turns the user goal into a typed plan.
- **Executor**: the component that runs plan steps, in order or in parallel, and records what happened.
- **Verification**: checks that prove the work is actually done, not just that the model said it is done.
- **Trace**: an append-only record of model calls, tool calls, approvals, state changes, timing, tokens, and errors.
- **Approval**: a user decision that allows or denies a tool action.
- **Local Agent Service**: a separate local process that owns the run, tools, providers, state, and trace.

# 1. Repository Audit

## 1.1 Runtime topology

Employee Agents has one React renderer consumed by three hosts:

1. **Electron desktop**: main process, preload bridge, renderer.
2. **Vite web and development server**: renderer plus an in-process `/api` middleware.
3. **Capacitor mobile**: WebView client that calls a desktop host over HTTP.

Verified shape:

```text
Electron main (src/main) -- IPC --> preload --> React renderer (src/renderer)
Vite dev server (vite.config.ts) -- HTTP /api --> React renderer
Capacitor mobile WebView --> HTTP /api on a desktop host
```

There is **no production HTTP server in Electron main**. The `/api/*` endpoints exist only in the Vite development middleware. This is a critical fact for desktop and mobile architecture. Evidence: `src/main/index.ts` imports no `http` or `express`; `vite.config.ts:14-629` defines the middleware; `src/main/index.ts:411-446` creates the window and loads either the dev URL or the built HTML.

## 1.2 Desktop architecture

- **Main process entry**: `src/main/index.ts`.
- **Bootstrap**: `app.whenReady()` calls `setupIPCHandlers()` and `createWindow()` (`src/main/index.ts:449-456`).
- **Window**: one `BrowserWindow`, 1200x800, preload bridge, `contextIsolation: true`, `nodeIntegration: false`, `sandbox: false`, `webviewTag: true` (`src/main/index.ts:411-427`).
- **IPC**: 38 `ipcMain.handle` channels registered inside `setupIPCHandlers()` (`src/main/index.ts:26-409`). Groups: file, media, scraper, SQLite, vault, AI chat, native browser.
- **Preload**: one `window.electronAPI` object (`src/preload/index.ts:4-94`). Types live in `src/shared/types.ts:269-286`.
- **Long-lived singletons**: `mainWindow`, `WorkspaceDatabase`, `VaultManager`, `AIGatewayClient` (`src/main/index.ts:22-31`).
- **Data root**: every main-process subsystem uses `process.cwd()/.data` (`src/main/db.ts:11-16`, `src/main/vault/vault-manager.ts:32-33`, `src/main/file/file-manager.ts:28-33`).
- **No HTTP server**: the only server object is a WebSocket server attached to Vite's HTTP server for browser streaming (`src/main/browser/headless-chrome-remote.ts:185-198`, called from `vite.config.ts:58-62`).

## 1.3 Web and development architecture

`vite.config.ts` contains a single middleware plugin, `localVaultDevPlugin()` (`vite.config.ts:14-629`). It reads and writes `.data` directly and serves:

- `GET /api/device/pairing-info` (`vite.config.ts:74`)
- `GET /api/workspace` (`vite.config.ts:90`)
- `POST /api/workspace/sync` (`vite.config.ts:111`)
- `GET|POST /api/vault/gateways` (`vite.config.ts:306`)
- `POST /api/vault/test` (`vite.config.ts:358`)
- `POST /api/ai/chat` (`vite.config.ts:400`)
- `ANY /api/proxy?url=...` (`vite.config.ts:465`)
- `WS /api/browser-stream` (`vite.config.ts:61`)

There is no authentication, CORS is `*`, and the server binds to the LAN (`vite.config.ts:64-67`, `:644-652`). `vite preview` is not verified to serve these routes because the plugin only implements `configureServer`, not `configurePreviewServer`.

## 1.4 Mobile architecture

- `capacitor.config.ts:3-28`: app id `com.employeeagents.app`, `webDir: 'dist'`, Android scheme `http`, iOS scheme `capacitor`, cleartext enabled.
- iOS project: `ios/App/App.xcodeproj`, `Podfile`, `Info.plist`, asset catalog.
- Android project: Gradle, `minSdkVersion 23`, `compileSdk/targetSdk 35`, `android:usesCleartextTraffic="true"`, only `INTERNET` permission.
- Mobile is a thin client: it loads the renderer and calls a host URL.
- Host resolution: `src/renderer/src/utils/api-endpoint.ts:3-42` prefers `localStorage['employee_agents_host_url']`, otherwise Android uses `http://10.0.2.2:3000`, others use `http://localhost:3000`.
- Pairing: `src/utils/pairing-gate-helper.ts:16-88` stores a host URL and a timestamp. The pairing token minted by `/api/device/pairing-info` is never validated by the server. Pairing is a client-side convenience, not authorization.
- QR scanner: `pairing-onboarding-screen.tsx:47-49` starts a camera. No QR decoding library exists in `src`, so the QR payload cannot actually be read by the app. Manual URL entry is the working path.
- iOS `Info.plist` has no `NSCameraUsageDescription` despite camera use.

## 1.5 Agent definitions and lifecycle

- `Agent` type: `{ id, name, model, systemPrompt?, createdAt }` (`src/shared/types.ts:12-18`). There is no role, tools, permissions, memory, or capability field.
- `Channel` type: `{ id, name, description?, isDefault, agentIds?, leaderAgentId?, orchestrationMode?, createdAt }` (`src/shared/types.ts:1-10`).
- `Message` type: `{ id, channelId, senderId, senderName, senderType, content, replyTo?, attachments?, deck?, isStarred?, createdAt }` (`src/shared/types.ts:55-67`).
- Agents are stored in four places:
  1. Renderer Zustand store (`workspace-store.ts:29`, seed empty at `:121-123`).
  2. `localStorage` key `employee_agents_state_v5` (`workspace-store.ts:118`, `:135-209`).
  3. SQLite `agents` table (`src/main/db.ts:36-42`, accessors `:153-192`).
  4. Write-only memory JSON files under `.data/agents/<id>/memory.json` (`vite.config.ts:237-264`), never read back.
- Create: `workspace-store.ts:1380-1429`; UI `new-conversation-view.tsx:130-139`; IPC `agents:create` `src/main/index.ts:179-185`; DB `src/main/db.ts:169-187`.
- Update: only the model can be changed (`workspace-store.ts:1431-1448`, `src/main/db.ts:189-192`).
- Delete: no agent deletion exists anywhere.
- **ID divergence**: the renderer mints one id, the IPC/DB path mints a different id (`workspace-store.ts:1389-1391` vs `src/main/db.ts:171`). On Electron boot, the store is replaced by DB copies (`App.tsx:85-92`), which can orphan messages keyed by the old id.

## 1.6 Routing and delegation

All routing lives in the renderer store:

- `determineResponders` (`workspace-store.ts:257-294`).
- `extractTaggedAgents` (`:491-507`).
- `isConversationalGreeting` (`:299-324`).
- `buildLeaderDirectiveNotice` (`:512-532`).
- `buildDirectAgentSystemPrompt` (`:538-551`).
- `detectAssignedMembers` (`:577-606`).
- `cleanAgentReply` (`:433-445`).

Execution branches in `sendMessageWithReply` (`:1493-1859`):

- Direct agent conversation (`:1551-1606`).
- Broadcast or single-agent channel (`:1635-1682`).
- Direct tagged members, leader bypassed (`:1688-1732`).
- Leader-first orchestration, then delegated members (`:1733-1846`).

Verified limitations:

- `orchestrationMode` is declared but never written by any code path, so broadcast mode is effectively unreachable (`src/shared/types.ts:8`, `workspace-store.ts:1633`).
- `ResponderPlan.responders` is computed but never read in the leader-first branch.
- Delegation is parsed from prose with regexes, not a structured protocol.
- The user prompt is scanned together with the leader reply, so a user @mention can trigger a member even when the leader delegated nothing (`:584`, `:1792`).
- Member replies are not fed back to the leader; there is no second leader pass.
- Members do not see each other's replies.
- Output order across parallel branches is nondeterministic.

## 1.7 AI gateway and provider integration

`src/main/agents/ai-gateway-client.ts` is the only AI client.

- Providers: Gemini (`:47-78`), Anthropic (`:81-115`), OpenAI-compatible including OpenRouter/custom (`:118-188`).
- The five provider enum values collapse onto three wire formats (`src/shared/types.ts:81`).
- Requests are single-turn text only. No `tools`, `tool_choice`, `tool_calls`, or function calling.
- Streaming is absent: OpenAI sends `stream: false` (`:136-137`); Gemini uses non-streaming; Anthropic does not set `stream`.
- SSE parsing at `:151-168` is a defensive buffer parser, not incremental streaming.
- Timeout: 120 seconds hardcoded for chat (`:43`), 8 seconds for probe (`:238`).
- The probe fallback POST has no timeout (`:255-263`).
- No retries, no backup gateway, no circuit breaker.
- No user cancellation. No `AbortSignal` in `ChatCompletionParams` (`:12-19`).
- Token usage, finish reason, and provider metadata are discarded.
- Duplicated gateway selection logic exists in `src/main/index.ts:330-341` and `vite.config.ts:409-426`, and the two have already diverged.
- API key is placed in the URL query for Gemini (`:48`, `:227`).

## 1.8 Conversation and context management

- Context is the last 12 messages, hardcoded (`workspace-store.ts:1533`).
- No token counting, summarization, retrieval, or per-agent context.
- Attachments are stored and rendered, but `contextMessages` only reads `m.content` and `m.replyTo` (`:1533-1549`). Attachment contents never reach the model.
- Presentation decks are rendered in chat but never sent to the model.
- Memory JSON files are write-only: `.data/memory.json`, `.data/agents/<id>/memory.json`, `.data/channels/<id>/memory.json` (`vite.config.ts:221-294`). No reader exists.
- Channel `description` is displayed but never included in a model prompt.
- Conversation history formatting is flat user/assistant, with quoted replies inlined as text (`:1535-1548`).

## 1.9 Tool execution, browser, and scraper

There is **no tool registry and no tool calling** anywhere in the repository. Grep for `tool_calls`, `tool_use`, `function_call`, `toolRegistry` returns no production matches.

Capabilities that could become tools:

- **Filesystem**: `FileManager` `src/main/file/file-manager.ts:88-334`; IPC `file:*` `src/main/index.ts:33-92`.
- **Browser, Electron**: `ElectronBrowserManager` `src/main/browser/electron-browser-manager.ts:73-217`; IPC `browser:*` `src/main/index.ts:363-408`.
- **Browser, headless**: `HeadlessChromeRemoteManager` `src/main/browser/headless-chrome-remote.ts:34-216`, control protocol `:421-553`.
- **Scraper**: `src/main/browser/scraper.ts:104-176`; IPC `browser:scrape-url` `src/main/index.ts:143-153`. The renderer never calls it.
- **Media**: `src/main/media/deck-manager.ts`; PPTX is real, MP4 is a hardcoded stub (`:255-272`).
- **Vault**: `src/main/vault/vault-manager.ts`.
- **SQLite**: `src/main/db.ts`.
- **OS file open/reveal**: `file-manager.ts:305-334`.

Missing for agent tools:

- No screenshot or page capture.
- No DOM query or click by selector.
- No live-page text extraction.
- No shell tool.
- No MCP or plugin loading.
- No tool schema, timeout, risk, or consent.

## 1.10 Filesystem and workspace

- Data root is always `process.cwd()/.data` (`src/main/file/file-manager.ts:28-37`).
- Directories: `attachments`, `artifacts`, `sandboxes`, `browser-sessions`, `agents`, `channels`.
- Path boundary: `validatePathBoundary` (`src/main/file/security-guard.ts:27-41`).
- Blocked extensions: `security-guard.ts:6-22`, double-extension check `:47-66`.
- SVG sanitization: `security-guard.ts:72-90`; it does not cover `foreignObject`, `<style>`, or encoded `javascript:`.
- Media sandbox HTML interpolates deck text unescaped (`src/main/media/deck-manager.ts:12-130`), then opens it via `file://`.
- `validatePathBoundary` is called with inverted arguments at `deck-manager.ts:356` and the result is ignored.
- Python isolation settings exist in `file-manager.ts:69-70` but nothing reads them.

## 1.11 Database and persistence

`src/main/db.ts` is the only database layer.

- Three tables: `channels` (`:26-34`), `agents` (`:36-42`), `messages` (`:44-54`).
- WAL enabled (`:18`), foreign keys disabled (`:19`).
- No migrations, no `user_version`, no version table.
- Message insert drops `replyTo`, `attachments`, `deck`, and `isStarred` (`src/main/index.ts:244-255`).
- `toggleStarMessage` exists (`db.ts:219-225`) but has no IPC handler.
- In packaged Electron, the renderer reads localStorage and never loads messages from SQLite. `getMessages` is implemented but never called in `src`.
- `saveStoredState` posts the full workspace to `/api/workspace/sync` on every mutation (`workspace-store.ts:201-208`). Under packaged Electron that URL has no server and fails silently.
- The development middleware writes full memory JSON copies on every sync (`vite.config.ts:221-294`).
- No event log, no run table, no queue, no session table.
- In-progress generation is only `generatingConversations` in memory (`workspace-store.ts:40-41`, `:1521-1524`, `:1852-1858`). Reload loses it.

## 1.12 Security and permission boundaries

Verified gaps:

- `sandbox: false` on the main window (`src/main/index.ts:423`).
- No IPC sender validation. Every handler ignores `_event` (`src/main/index.ts:33-409`).
- No permission request/check handler, no `will-navigate` policy, no navigation allowlist.
- `setWindowOpenHandler` opens every URL externally and denies the window (`:437-440`).
- `webviewTag: true` but no `<webview>` is used.
- No tool consent or approval flow anywhere.
- Vault fallback AES key is hardcoded (`vault-manager.ts:40`), so the fallback is obfuscation, not encryption.
- `redactSecrets` is never called in production (`vault-manager.ts:185-194`).
- Markdown is rendered as raw HTML with no sanitizer (`src/renderer/src/utils/markdown.ts:50-53`, `:103-104`; `message-bubble.tsx:286`).
- `/api/*` has no auth and binds to the LAN; `/api/proxy` is an open server-side fetch proxy.
- Pairing tokens are not validated server-side.
- `.data` is a shared mutable directory, and tests write into the real workspace.

## 1.13 Streaming and event handling

- No token streaming to the renderer.
- No AI event bus. The preload only exposes `browser:navigated` and `browser:loading` listeners (`src/preload/index.ts:68-83`).
- The only WebSocket is browser streaming (`headless-chrome-remote.ts`, `remote-canvas-viewport.ts:133`).
- The UI shows only a boolean typing indicator.

## 1.14 Error handling and recovery

- Errors become agent chat messages, for example `NO_API_KEY`, `[AI Gateway Error]`, or `Unable to connect` (`workspace-store.ts:1579-1585`, and repeated branches).
- Raw provider error text is persisted into the conversation.
- No retries, fallback model, or degraded mode.
- Multi-agent partial failures are per-agent warning messages; thrown errors only go to `console.error`.
- No cancellation, resume, or crash recovery.
- `generatingConversations` reset is not in a `finally` block.

## 1.15 Testing and CI

- 39 unit files, 250 tests. 1 e2e file, 4 tests. 1 shell file, 9 assertions.
- `vitest.config.ts`: Node environment, `tests/**/*.test.ts` only, no jsdom, no setup file, no coverage, no reporters.
- `tests/e2e/workspace-flow.e2e.test.ts` imports only `VaultManager` and `WorkspaceDatabase`. It is a Node-level integration test, not a UI or process E2E.
- No fake AI provider, mock gateway, temp sandbox root, or fixture factory.
- Tests write into the real `.data` directory.
- `runner.sh` is an interactive launcher, not a test runner. It has no assertions, no JSON output, and returns 0 even after a failed launch.
- No CI configuration at all. No lint or typecheck script.

## 1.16 Verified end-to-end execution path

```text
ChatComposer
  -> sendMessageWithReply (workspace-store.ts:1493)
  -> addMessage(userMsg) (:1518) -> Zustand update + IPC messages:send + saveStoredState
  -> target resolution (:1527-1529)
  -> contextMessages = last 12 messages (:1531-1549)
  -> determineResponders (:257-294) or channel branch
  -> requestAICompletion (:211-242)
       Electron: preload aiChat -> IPC ai:chat -> AIGatewayClient.chatCompletion
       Web/mobile: POST /api/ai/chat -> AIGatewayClient.chatCompletion
  -> cleanAgentReply (:433-445)
  -> addMessage(agentMsg) -> UI + persistence
  -> detectAssignedMembers (:577-606) -> member calls in parallel
  -> generatingConversations false (:1852-1858)
```

## 1.17 Reusable modules versus modules to replace

Reuse:

- `WorkspaceDatabase` as the base for additive migrations.
- `VaultManager` for credential encryption, after hardening.
- `FileManager`, `security-guard`, scraper, browser managers, deck manager.
- Existing React UI components and i18n.
- Pairing helpers, but move validation to the service.
- `runner.sh` for mobile smoke, after adding non-interactive flags.

Replace or move:

- Renderer-owned orchestration.
- `AIGatewayClient` single-turn client.
- localStorage as conversation source of truth.
- Vite middleware as the only backend.
- Regex delegation.
- In-memory generation flags.

## 1.18 Critical verified defects

1. Renderer and SQLite generate different agent/channel ids.
2. Electron never reads messages back from SQLite.
3. Attachments and decks never enter model context.
4. `orchestrationMode` is dead config.
5. No tool calling, cancellation, retry, streaming, or trace.
6. No production HTTP server.
7. No IPC sender validation and `sandbox:false`.
8. Markdown XSS and unsanitized media HTML.
9. Vault fallback key is hardcoded; redaction is unused.
10. No DB migrations and no CI.

## 1.19 Maturity assessment

- Product UI: functional prototype with good visual coverage.
- Persistence: fragmented.
- Agent runtime: absent.
- Tool execution: absent.
- Observability: absent.
- Test harness: Node-only unit tests.
- Security: not ready for autonomous execution.

# 2. Capability Matrix

Legend: **I** = implemented, **P** = partially implemented, **N** = not implemented, **U** = unknown.

| # | Capability | Status | Current evidence | Main gap | Recommendation | Phase |
|---|---|---|---|---|---|---|
| 1 | Dynamic Context Engine | P | Last 12 messages only (`workspace-store.ts:1533`); attachments/decks ignored | No token budget, summaries, retrieval, attachments | Build context assembler in service with token budget, pinned run state, summaries, retrieval | 4 |
| 2 | Intent Understanding | P | Greeting heuristic (`:299-324`), mention parsing (`:491-507`), direct/channel routing | No typed intent, no clarification, no task vs chat classification | Add deterministic fast path plus typed intent classifier; use model only for ambiguity | 4 |
| 3 | Dynamic Planning Engine | N | No plan type, no planner, no plan persistence | Nothing exists | Typed plan schema, planner call, validation, repair loop | 4 |
| 4 | Plan Revision and Recovery | N | Only one synchronous cascade; no revision model | No replanning, no preserved completed steps | Plan revisions as diffs; preserve completed steps; explicit reasons | 6 |
| 5 | Agent Orchestration | P | Leader-first, tagged, broadcast (`:1608-1849`) | Regex prose, no structured delegation, no leader feedback loop | Structured assignment objects; leader sees member results; no regex parsing | 5 |
| 6 | Multi-Agent Execution | P | `Promise.allSettled` fan-out (`:1637-1843`) | No dependency DAG, no concurrency limits, nondeterministic order | Scheduler with DAG, concurrency caps, ordered events, result aggregation | 5 |
| 7 | Agent Runtime | N | Orchestration in renderer; no run state machine | No persistent runtime, no cancellation, no resume | Local Agent Service with run engine and state machine | 1, 5 |
| 8 | Tool Registry | N | No tool schema or registry | Capabilities are IPC handlers, not model-callable tools | Descriptor registry with schema, risk, timeout, idempotency | 3 |
| 9 | Tool Permission and Consent | N | No consent or approval flow | No policy, no approval UI, no audit | Risk levels, allow/ask/deny, scoped approvals, audit log | 3 |
| 10 | Execution Monitoring | N | Boolean typing indicator only | No events, timeline, metrics | Append-only event log, WebSocket stream, run timeline | 1, 5 |
| 11 | Persistent Execution State | N | `generatingConversations` in memory | Reload loses work; no run table | `runs`, `run_steps`, `events`, `approvals` tables; recovery | 1 |
| 12 | Trace Recording | N | No AI/tool trace; no token usage | No diagnostics or evaluation evidence | JSONL/SQLite trace with redaction, latency, tokens, errors | 1, 5 |
| 13 | Result Verification | N | No verification; only text cleanup | Model output trusted blindly | Deterministic checks first, LLM judge only for subjective outputs | 6 |
| 14 | Scenario-based E2E Harness | N | Node unit tests only; e2e is integration | No fake provider, no real app E2E, no reports | Harness with fake provider, temp state, service E2E, desktop/mobile E2E | 0, 11 |
| 15 | Provider Simulation | N | No fake provider | Cannot test deterministically | Fake OpenAI/Anthropic/Gemini server with scripted responses and errors | 0, 2 |
| 16 | Desktop Integration | P | React UI + Electron IPC | No service client, no run view, no approvals | Desktop client of local service; plan/timeline/approval UI | 7 |
| 17 | Mobile Integration | P | Capacitor thin client, client-side pairing | No real auth, no WS, no run view | Authenticated thin client over HTTP/WS; no tools or keys on device | 8 |
| 18 | Provider CLI/ACP Adapters | N | Only HTTP gateway | No process manager, no ACP, no sessions | Add adapter interface first, then CLI/ACP adapters | 9 |
| 19 | Persistent Provider Sessions | N | No provider session binding | Every turn is stateless | `provider_sessions` table; resume/load semantics per provider | 9 |
| 20 | Browser Host for Agents | P | Browser managers exist, no agent tool surface | No screenshot, DOM extraction, click-by-selector | Browser host with isolated profiles and read/write tools | 10 |
| 21 | Computer Use | N | No OS input/screenshot tool | None | Defer until consent and sandbox are mature | Later |
| 22 | Remote/Team Collaboration | N | No team protocol | None | Out of scope for the harness first release | Later |
| 23 | Accounts/Marketplace/Hosted Server | N | None | None | Out of scope; separate product surface | Later |

# 3. Architecture Proposal

## 3.1 Design principles

1. **One execution authority.** The Local Agent Service owns runs, plans, tools, providers, state, and trace.
2. **Clients render, they do not orchestrate.** Renderer and mobile send commands and consume events.
3. **Deterministic work stays deterministic.** Routing, scheduling, persistence, and verification checks are code, not AI agents.
4. **Every action is an event.** Model calls, tool calls, approvals, and state changes are append-only records.
5. **Security before autonomy.** No destructive tool without a policy and an approval path.
6. **Additive migration.** New tables and new paths first; no destructive schema changes.
7. **Feature flags and rollback.** Legacy chat remains until the new path reaches parity.
8. **Test at the boundary.** Fake providers and temp state for deterministic E2E; real providers only for evaluation.

## 3.2 Target topology

```text
Desktop renderer (React)
  -> preload IPC -> Electron main (supervisor, native bridge)
  -> local HTTP/WS -> Local Agent Service

Mobile client (Capacitor)
  -> authenticated HTTP/WS -> Local Agent Service

Local Agent Service (Node process)
  -> API/auth/pairing
  -> Run engine + planner + executor + scheduler
  -> Context engine
  -> Tool registry + sandbox + approval service
  -> Provider adapters (HTTP, CLI, ACP)
  -> Browser host
  -> SQLite (runs, steps, events, tool calls, messages, agents, channels)
  -> workspace, artifacts, traces

Electron main
  -> service lifecycle supervision
  -> native dialogs, notifications, OS permissions
  -> WebContentsView browser for the desktop UI
```

## 3.3 Component responsibilities

### Local Agent Service

- Separate Node process. It must not import Electron.
- Owns SQLite as the single writer.
- Exposes HTTP commands and WebSocket events on loopback.
- Can run headless for tests and evals.
- Is supervised by Electron main in desktop mode.
- Owns run state, provider sessions, tool execution, approvals, context, and traces.

### API, auth, and pairing

- Local loopback token for desktop, generated at service start and passed through Electron main.
- Device pairing for mobile: server-generated short-lived code, device identity, signed session token, expiry, revocation.
- The current client-side `pair_*` token must be replaced with server-validated pairing.
- All state-changing endpoints require auth.

### Run engine

- One row per run. States: `queued`, `planning`, `running`, `waiting_approval`, `paused`, `verifying`, `completed`, `failed`, `cancelled`.
- Each transition writes an event.
- Cancellation propagates to providers and tools.
- Pause stops scheduling new steps and lets the current step finish or cancels it by policy.
- Recovery reads the event log and resumes from the last safe state.

### Context engine

- Token-aware assembly: system prompt, agent profile, pinned goal/plan/current step, recent messages, summaries, tool results, attachments, retrieval.
- Stores summaries and context snapshots.
- Truncates tool output with references to full artifacts.
- Redacts secrets before any model call.
- Supports per-agent context and shared channel context.

### Intent and planner

- Fast deterministic path for greetings, slash commands, approvals, cancellations, and explicit mentions.
- Typed intent schema: `chat`, `task`, `clarify`, `modify_plan`, `approve`, `cancel`.
- Planner returns a typed plan: steps, dependencies, assignee, tool, inputs, acceptance criteria.
- Plan validation and repair loop.
- The planner is a service function, not a persona agent.
- Agent personas execute steps; the planner does not pretend to be one of them.

### Executor and scheduler

- DAG scheduler with sequential and parallel steps.
- Per-step state machine, retries with backoff, idempotency keys, max attempts.
- Concurrency limits per provider and per run.
- Structured delegation: `assignee_agent_id` and a task payload, not `@name` prose parsing.
- Aggregates member results and can feed them back to the leader.
- Emits step and run events.

### Tool registry

- Descriptor: name, namespace, description, JSON schema, risk level, default policy, timeout, idempotency, required capability.
- Risk levels: `read`, `write`, `network`, `execute`, `destructive`.
- Policies: `allow`, `ask`, `deny`, scoped once/run/agent.
- Tools: filesystem read/write/list, browser navigate/extract/screenshot/click/type, DB read-only, media deck, web fetch, agent delegate, human ask.
- No shell tool by default.
- All tool calls are recorded.

### Provider adapters

- `ProviderAdapter` interface: capabilities, `startTurn`, `cancel`, `listModels`, `resumeSession`.
- Normalized events: text delta, tool call, usage, finish, error.
- HTTP adapters first: OpenAI-compatible, Anthropic, Gemini.
- CLI and ACP adapters later: process manager, session IDs, model discovery, auth state.
- Error classification: billing, rate limit, authentication, network, timeout, provider unavailable.
- Backup model list and fallback policy per run.

### Verification engine

- Deterministic checks first: file exists and matches, schema valid, exit code, tests pass, URL reachable, artifact hash.
- LLM judge only for subjective acceptance criteria, with a rubric and evidence.
- Verification failure triggers replanning or human review.

### Event log and trace

- Append-only `events` table with `run_id`, `seq`, `type`, `payload_json`, `created_at`.
- Trace includes model request metadata, tool calls, approvals, state changes, token usage, latency, errors, and redacted inputs/outputs.
- Export JSON for E2E and evaluation.

### Workspace and sandbox

- Per-run and per-agent workspace roots.
- Path boundary checks, blocked extensions, no writes outside allowed roots.
- Tool-level network allowlist and budget.
- Artifacts stored with hashes and manifests.

### Browser host

- Desktop UI embedded browser remains in Electron main (WebContentsView).
- Agent browser tools use an isolated browser host with profiles per agent/channel.
- Tools: navigate, extract text, screenshot, click, type, wait for selector.
- No page can access the preload bridge or the service token.

### Electron main

- Supervises the service: start, health check, restart, shutdown.
- Holds the local service token and proxies renderer commands.
- Provides native capabilities: file dialogs, open external, notifications, OS permissions, embedded browser.
- Validates every IPC sender and payload.
- Never owns agent orchestration.

### Desktop renderer

- Connects through preload IPC to main, which proxies to the service.
- Displays chat, run plan, step timeline, tool calls, approvals, artifacts, errors, and trace.
- Sends commands: create run, modify instruction, approve, deny, cancel, pause, resume.
- Keeps only UI preferences in localStorage.

### Mobile client

- Authenticated thin client over HTTP/WS.
- Displays task status, approvals, cancellation, and results.
- No provider keys, no tool execution, no local agent runtime.
- Reconnects and resumes event streams.

## 3.4 Data model

Additive SQLite schema. All new tables are created through numbered migrations with `PRAGMA user_version`. Existing tables are preserved.

Core tables:

```sql
runs(
  id TEXT PRIMARY KEY,
  conversation_id TEXT NOT NULL,
  agent_id TEXT,
  channel_id TEXT,
  goal TEXT NOT NULL,
  status TEXT NOT NULL,
  current_plan_id TEXT,
  parent_run_id TEXT,
  cancel_requested INTEGER NOT NULL DEFAULT 0,
  error_code TEXT,
  error_message TEXT,
  created_at INTEGER NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  metadata_json TEXT
);

plans(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  status TEXT NOT NULL,
  plan_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

plan_revisions(
  id TEXT PRIMARY KEY,
  plan_id TEXT NOT NULL,
  version INTEGER NOT NULL,
  reason TEXT NOT NULL,
  diff_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

run_steps(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  plan_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  title TEXT NOT NULL,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  assignee_agent_id TEXT,
  tool_name TEXT,
  input_json TEXT,
  output_json TEXT,
  error_code TEXT,
  error_message TEXT,
  attempt INTEGER NOT NULL DEFAULT 0,
  max_attempts INTEGER NOT NULL DEFAULT 1,
  depends_on_json TEXT,
  started_at INTEGER,
  completed_at INTEGER
);

tool_calls(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  step_id TEXT NOT NULL,
  tool_name TEXT NOT NULL,
  arguments_json TEXT NOT NULL,
  result_json TEXT,
  status TEXT NOT NULL,
  risk TEXT NOT NULL,
  approval_id TEXT,
  idempotency_key TEXT NOT NULL,
  started_at INTEGER,
  completed_at INTEGER,
  error_code TEXT,
  error_message TEXT
);

approvals(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  step_id TEXT,
  tool_call_id TEXT,
  status TEXT NOT NULL,
  scope TEXT NOT NULL,
  reason TEXT,
  requested_at INTEGER NOT NULL,
  responded_at INTEGER,
  responder TEXT
);

events(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(run_id, seq)
);

provider_sessions(
  id TEXT PRIMARY KEY,
  agent_id TEXT NOT NULL,
  provider TEXT NOT NULL,
  model TEXT NOT NULL,
  native_session_id TEXT,
  status TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);

context_snapshots(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  step_id TEXT,
  token_count INTEGER,
  summary TEXT,
  pinned_json TEXT,
  created_at INTEGER NOT NULL
);

verifications(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  step_id TEXT,
  kind TEXT NOT NULL,
  status TEXT NOT NULL,
  details_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);

artifacts(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  step_id TEXT,
  path TEXT NOT NULL,
  mime_type TEXT,
  size_bytes INTEGER,
  sha256 TEXT,
  created_at INTEGER NOT NULL
);
```

Existing `messages` table should gain nullable columns through `ALTER TABLE`:

- `run_id`, `step_id`, `role`, `tool_call_id`, `attachments_json`, `metadata_json`.

Rules:

- `foreign_keys = ON` for new tables.
- WAL mode.
- No destructive migration.
- Every migration is reversible by disabling the feature flag, not by dropping data.
- Old tables remain for rollback.

## 3.5 API and events

HTTP commands:

- `POST /v1/runs` create a run from an instruction.
- `GET /v1/runs/:id` get run, plan, steps, status.
- `POST /v1/runs/:id/instructions` modify the instruction while running.
- `POST /v1/runs/:id/cancel`
- `POST /v1/runs/:id/pause`
- `POST /v1/runs/:id/resume`
- `GET /v1/runs/:id/events?after=seq`
- `POST /v1/approvals/:id` approve or deny.
- `GET /v1/agents`, `GET /v1/channels`, `GET /v1/tools`, `GET /v1/providers`.
- `GET /v1/health`

WebSocket events:

- `run.created`, `run.state_changed`
- `plan.created`, `plan.revised`
- `step.started`, `step.completed`, `step.failed`
- `message.delta`, `message.completed`
- `tool.requested`, `tool.approval_required`, `tool.completed`, `tool.failed`
- `run.completed`, `run.failed`, `run.cancelled`
- `trace.appended`

Event envelope:

```json
{
  "event_id": "uuid",
  "run_id": "uuid",
  "seq": 42,
  "type": "step.completed",
  "created_at": 1760000000000,
  "payload": {}
}
```

Auth:

- Desktop: local token held by Electron main, never exposed to the renderer.
- Mobile: device pairing code, signed session token, expiry, revocation.
- All state-changing routes require a token.

## 3.6 State ownership

- SQLite via the Local Agent Service is the source of truth for runs, plans, steps, events, messages, agents, channels, tools, approvals, and provider sessions.
- Renderer state is a projection. localStorage stores UI preferences only, not conversations.
- Mobile caches read-only data for offline display; it never becomes the source of truth.
- Vault remains the credential store, owned by the service or main, never exposed to clients.

## 3.7 Provider abstraction

```ts
interface ProviderAdapter {
  id: string;
  capabilities: {
    text: boolean;
    tools: boolean;
    streaming: boolean;
    images: boolean;
    sessions: boolean;
  };
  listModels(): Promise<ModelInfo[]>;
  startTurn(request: TurnRequest): AsyncIterable<ProviderEvent>;
  cancel(turnId: string): Promise<void>;
  resumeSession?(sessionId: string): Promise<void>;
}
```

Normalized events:

- `text_delta`
- `tool_call`
- `usage`
- `finish`
- `error`

Error classes:

- `billing`, `rate_limit`, `authentication`, `network`, `timeout`, `provider_unavailable`, `invalid_request`.

Policy:

- One primary model, ordered backup models.
- Fallback only when the turn has not performed a side effect.
- No fallback after a tool write, to avoid duplicate actions.
- Retry only idempotent requests.

## 3.8 Tool permission model

- Each tool has a risk level and a default policy.
- Default policies:
  - read tools: allow inside workspace.
  - write tools: ask once per run unless the agent has a grant.
  - network tools: ask or allowlist.
  - execute/destructive: deny by default; explicit approval required.
- Approval scopes: once, this run, this agent.
- Approval card shows: tool, purpose, arguments (redacted), risk, scope, and what will change.
- All approvals are recorded and auditable.
- Budgets: max steps, max tool calls, max tokens, max wall time, max cost.

## 3.9 Context engine

- Per-model token budget.
- Reserved space: system, tools, output.
- Assembly order: pinned goal and plan, current step, recent messages, summaries, tool results, attachments, retrieval, agent memory.
- Tool outputs are truncated and linked to artifacts.
- Attachments: text extraction; images only for vision-capable models.
- Secret redaction before assembly.
- Summary generation only when the budget requires it.
- History search/read tools for omitted text, independent implementation.

## 3.10 Planner and plan schema

```json
{
  "goal": "user goal",
  "assumptions": [],
  "steps": [
    {
      "id": "step-1",
      "title": "Inspect repository",
      "kind": "tool",
      "assignee": "agent-id",
      "tool": "fs.read",
      "input": {},
      "depends_on": [],
      "acceptance": [{ "type": "file_exists", "path": "..." }]
    }
  ],
  "verification": [],
  "risks": []
}
```

Rules:

- Validate with a schema.
- Repair invalid plans with one bounded retry.
- Ask a clarification only when a missing fact blocks progress.
- Do not create one AI agent per deterministic step.
- Plan revisions are diffs with a reason, not full resets.

## 3.11 Executor state machine

Run states:

```text
queued -> planning -> running -> verifying -> completed
                         |          |
                         |          -> failed
                         -> waiting_approval -> running
                         -> paused -> running
                         -> cancelled
```

Step states:

```text
pending -> ready -> running -> completed
                 |        -> failed -> retrying -> running
                 |        -> failed -> blocked
                 -> waiting_approval -> running
                 -> cancelled
```

Rules:

- A step becomes ready only when dependencies are complete.
- Parallel steps respect concurrency limits.
- Every attempt writes an event.
- Cancellation is cooperative and propagates to providers and tools.
- Completed steps are never rerun on replan.

## 3.12 Verification

- Deterministic checks first.
- Examples: file exists, file content matches, JSON schema valid, allowlisted test-runner exit code, URL reachable, artifact hash matches.
- LLM judge only for subjective criteria, with a rubric and cited evidence.
- Verification failure triggers a plan revision or a human review.
- Verification results are stored and shown in the run timeline.

## 3.13 Trace and monitoring

- Append-only `events` table is the canonical trace.
- Include run, step, tool, approval, model, usage, latency, and error metadata.
- Redact secrets and sensitive paths before writing.
- Export JSON for E2E and evaluation.
- UI shows run timeline, step status, tool calls, approvals, and final verification.

## 3.14 Desktop and mobile integration

Desktop:

- Renderer uses preload IPC to main, main proxies to the local service.
- Event stream is forwarded to the renderer.
- UI adds task mode, plan view, step timeline, approval cards, cancel/pause, artifacts, and trace.
- Legacy chat remains behind a flag.

Mobile:

- Capacitor client connects to the service over authenticated HTTP/WS.
- Pairing is server-validated.
- UI shows task status, approvals, cancel, and results.
- No tools, provider keys, or agent runtime on the device.
- Reconnect and resume from the last event sequence.

## 3.15 Migration and feature flags

- `agentHarness` feature flag, default off.
- Phase 1: service starts, new tables exist, legacy path unchanged.
- Phase 2: new Task mode uses the service; chat legacy.
- Phase 3: migrate desktop chat to the service.
- Phase 4: migrate mobile.
- Data import: existing channels, agents, messages, vault records, and localStorage conversations are copied into new tables with stable ids.
- No dual write. One writer at a time, selected by the flag.
- Rollback: disable the flag, stop the service, legacy path reads old tables/localStorage. New tables remain but are unused.
- No destructive migrations.

## 3.16 Evaluation of the temporary architecture assumptions

| Assumption | Verdict | Explanation |
|---|---|---|
| Local Agent Service as execution center | Correct | The renderer cannot own persistent runs, tools, or cancellation. A separate process is testable and mobile-friendly. |
| Electron main as supervisor and native provider | Correct with limits | Main should supervise and provide native capabilities, not own agent logic. Browser/OS capabilities stay native. |
| Renderer and mobile as clients | Correct | They must stop owning orchestration and state. |
| SQLite as primary execution state | Correct, but incomplete today | Current SQLite is not the desktop source of truth. This requires a real migration and a single writer. |
| Feature-flag migration | Correct | It is the only safe way to preserve existing behavior. |
| Legacy features keep working | Required | The old chat path must remain until parity. |
| Hybrid testing | Correct | Fake providers for determinism, E2E for behavior, real providers for evaluation. |
| No destructive DB changes | Required | Additive migrations only, with old tables preserved. |

## 3.17 Alternatives considered

- **Keep orchestration in the renderer**: rejected. It cannot survive reload, cannot cancel, cannot execute tools safely, and cannot serve mobile.
- **Use Electron main as the runtime**: possible, but it couples the runtime to the desktop app lifecycle and makes headless testing harder. It can be a fallback, not the primary design.
- **Use Vite middleware as the backend**: rejected. It is dev-only, unauthenticated, and not present in packaged Electron.
- **Full product parity in one wave**: rejected. It would combine provider CLIs, ACP, computer use, remote/team, accounts, and marketplace. The harness must come first.
- **One AI agent per responsibility**: rejected. Routing, scheduling, persistence, and verification checks are deterministic code.

## 3.18 Security architecture

- Validate IPC sender and payload for every handler.
- Keep `contextIsolation: true`; evaluate `sandbox: true` with a preload compatibility pass.
- Service token is held by main, not the renderer.
- Mobile pairing is server-validated with expiry and revocation.
- Tool sandbox: workspace roots, path boundaries, blocked extensions, network allowlist, timeouts, budgets.
- Approval required for writes and network actions by default.
- Secret redaction on prompts, logs, traces, and errors.
- Markdown sanitizer and strict CSP.
- SSRF protection on fetch/proxy tools.
- No shell tool in the first release.
- Audit log for every tool call and approval.
- Prompt injection defenses: treat web/file content as untrusted, delimit it, never let it grant permissions.

# 4. Execution Flow

## 4.1 Simple user conversation

```mermaid
sequenceDiagram
  participant U as User
  participant C as Desktop/Mobile Client
  participant S as Local Agent Service
  participant P as Provider
  U->>C: "Explain this error"
  C->>S: POST /v1/runs {intent: chat}
  S->>S: classify intent = chat
  S->>P: model turn with context
  P-->>S: text deltas
  S-->>C: message.delta events
  S->>S: persist message + trace
  S-->>C: run.completed
  C-->>U: render answer
```

No plan, no tools. The service still creates a run and a trace so the conversation is auditable.

## 4.2 Complex multi-step task

```mermaid
sequenceDiagram
  participant U as User
  participant C as Client
  participant S as Service
  participant PL as Planner
  participant E as Executor
  participant T as Tool Registry
  participant P as Provider
  U->>C: "Add tests and fix the failing build"
  C->>S: POST /v1/runs
  S->>PL: plan(goal, context)
  PL-->>S: typed plan with steps and dependencies
  S-->>C: plan.created + step timeline
  loop each ready step
    S->>E: dispatch step
    E->>P: model turn with allowed tools
    P-->>E: tool_call or text
    E->>T: execute tool (with approval if needed)
    T-->>E: result
    E->>S: step.completed + events
    S-->>C: step events
  end
  S->>S: verification checks
  S-->>C: run.completed with evidence
```

## 4.3 Multi-agent delegation

```mermaid
sequenceDiagram
  participant S as Service
  participant L as Leader Agent
  participant A as Member A
  participant B as Member B
  participant T as Tools
  S->>L: orchestrate goal
  L-->>S: structured assignments
  par parallel members
    S->>A: task payload + context
    A->>T: tools
    T-->>A: results
    A-->>S: result + artifacts
  and
    S->>B: task payload + context
    B->>T: tools
    T-->>B: results
    B-->>S: result + artifacts
  end
  S->>L: aggregate member results
  L-->>S: final synthesis
  S->>S: verify and persist
```

Assignments are structured objects, not `@name` prose parsing.

## 4.4 Dynamic replanning after a new instruction

```mermaid
sequenceDiagram
  participant U as User
  participant C as Client
  participant S as Service
  participant R as Run Engine
  participant PL as Planner
  U->>C: "Actually, use Postgres, not SQLite"
  C->>S: POST /v1/runs/:id/instructions
  S->>R: record instruction event
  R->>R: pause new steps, keep running steps
  R->>PL: revise plan with completed-step facts
  PL-->>R: plan diff
  R->>R: apply revision, keep completed steps
  R-->>C: plan.revised + step changes
  C-->>U: show revised plan
```

The planner receives completed step results and constraints. It never restarts finished work.

## 4.5 Tool execution failure and recovery

```mermaid
sequenceDiagram
  participant E as Executor
  participant T as Tool
  participant S as Service
  participant PL as Planner
  E->>T: execute write_file
  T-->>E: error (permission denied)
  E->>S: tool.failed event
  S->>S: classify error
  alt retryable
    S->>E: retry with backoff
    E->>T: execute again
    T-->>E: success
  else non-retryable
    S->>PL: replan with failure evidence
    PL-->>S: alternative step or human review
  end
  S-->>S: persist outcome and trace
```

Retries are bounded and idempotent. Writes are not retried blindly.

## 4.6 User cancellation

```mermaid
sequenceDiagram
  participant U as User
  participant C as Client
  participant S as Service
  participant R as Run Engine
  participant P as Provider
  participant T as Tool
  U->>C: Cancel
  C->>S: POST /v1/runs/:id/cancel
  S->>R: set cancel_requested
  R->>P: cancel current turn
  R->>T: cancel current tool if supported
  R->>R: mark run cancelled and preserve partial artifacts
  R-->>C: run.cancelled
  C-->>U: show cancelled state
```

Cancellation is cooperative. Tools that cannot be cancelled finish and are marked interrupted.

## 4.7 Desktop and mobile execution

```mermaid
sequenceDiagram
  participant D as Desktop Client
  participant M as Mobile Client
  participant S as Local Agent Service
  participant N as Electron Native Bridge
  D->>S: authenticated local command
  M->>S: authenticated device command
  S->>S: same run engine and tool registry
  S->>N: request native capability when needed
  N-->>S: native result
  S-->>D: events
  S-->>M: events
```

Desktop and mobile use the same run engine. Native capabilities are only available through Electron main and policy.

## 4.8 Persistent session recovery after restart

```mermaid
sequenceDiagram
  participant S as Service
  participant DB as SQLite
  participant R as Run Engine
  participant P as Provider
  S->>DB: read incomplete runs and last event seq
  S->>R: rebuild run state
  R->>R: mark interrupted steps
  R->>P: resume provider session if supported
  R->>R: continue from last safe step
  R-->>S: emit recovery events
```

Recovery uses the append-only event log. It never assumes a step completed unless a completion event exists.

# 5. Implementation Roadmap

> **Superseded (2026-11-05).** The authoritative phased roadmap, dependencies, scope, exclusions, acceptance criteria, and rollback strategy are in [employee-agents-agent-harness-implementation-roadmap.md](./employee-agents-agent-harness-implementation-roadmap.md). The phase details below are retained for context and must not be used as the implementation contract where they differ. In particular, the authoritative roadmap defines Phase 2 with a tool-catalog contract, Phase 3 with read-only browser tools, and Phase 10 with interactive browser and computer use.

Priorities are ordered by risk reduction and dependency. Each phase must keep the legacy application working.

## Phase 0: Baseline, safety, and harness foundation

- **Objective**: make the repository safe and testable before adding a runtime.
- **Technical changes**:
  - Add CI for install, typecheck, unit tests, shell tests, and build.
  - Add `lint` and `typecheck` scripts.
  - Fix security blockers: IPC sender validation, markdown sanitizer, vault fallback key, `redactSecrets` wiring, proxy auth, and `sandbox` decision.
  - Add data-root override and temp workspace support.
  - Add fake provider server and temp state helpers.
  - Add JSON report schema.
- **Files to create**:
  - `.github/workflows/ci.yml` or `.gitlab-ci.yml`
  - `src/main/ipc/validate-sender.ts`
  - `src/renderer/src/utils/sanitize-html.ts`
  - `tests/harness/fake-gateway.ts`
  - `tests/harness/temp-state.ts`
  - `tests/harness/report.ts`
  - `scripts/harness/run.ts`
- **Files to modify**:
  - `src/main/index.ts`
  - `src/main/vault/vault-manager.ts`
  - `src/renderer/src/utils/markdown.ts`
  - `src/renderer/src/components/chat/message-bubble.tsx`
  - `vite.config.ts`
  - `package.json`
- **Reuse**: `security-guard`, `VaultManager`, existing Vitest setup.
- **Dependencies**: none.
- **Security**: this phase is the security baseline.
- **Acceptance**: CI green; fake provider runs offline; no API key required; temp state does not touch `.data`.
- **E2E scenarios**: gateway success, timeout, 401, 429, corrupt response; markdown XSS blocked; IPC sender rejected.
- **Definition of Done**: all checks run in CI; no regression in 254 existing tests.
- **Rollback**: revert individual commits; no schema change.

## Phase 1: Local Agent Service skeleton and data ownership

- **Objective**: create the execution authority and additive state.
- **Technical changes**:
  - New Node service process with health endpoint, HTTP commands, WS events, and auth token.
  - Electron main supervisor with start, restart, and shutdown.
  - Additive SQLite migrations for runs, plans, steps, tool calls, approvals, events, provider sessions, context snapshots, verifications, artifacts.
  - Single writer: the service owns SQLite.
  - Event log append and replay.
- **Files to create**:
  - `src/service/main.ts`
  - `src/service/api/server.ts`
  - `src/service/api/auth.ts`
  - `src/service/db/migrations/`
  - `src/service/runtime/run-engine.ts`
  - `src/service/runtime/events.ts`
  - `src/main/service-supervisor.ts`
  - `src/shared/contracts/service.ts`
- **Files to modify**:
  - `src/main/index.ts`
  - `package.json`
  - `src/shared/types.ts`
- **Reuse**: `WorkspaceDatabase` patterns, `VaultManager`, existing DB path rules.
- **Dependencies**: Phase 0.
- **Security**: loopback only; token required; no renderer token exposure.
- **Acceptance**: service starts and stops; creates a run; persists events; survives restart; legacy app unaffected.
- **E2E scenarios**: start service, create run, append events, restart, read run.
- **Definition of Done**: service has a health check and a passing lifecycle test.
- **Rollback**: disable the service feature flag and stop the process; new tables remain unused.

## Phase 2: Provider abstraction and tool calling

- **Objective**: make model turns support tools, streaming, usage, and cancellation.
- **Technical changes**:
  - `ProviderAdapter` interface and normalized events.
  - HTTP adapters: OpenAI-compatible, Anthropic, Gemini.
  - Tool schema normalization per provider.
  - Streaming turn events over WS.
  - Retry, timeout, cancellation, error classification, backup model policy.
  - Fake provider with scripted tool calls.
- **Files to create**:
  - `src/service/providers/types.ts`
  - `src/service/providers/openai-compatible.ts`
  - `src/service/providers/anthropic.ts`
  - `src/service/providers/gemini.ts`
  - `src/service/providers/normalize.ts`
  - `src/service/providers/errors.ts`
  - `tests/harness/fake-provider.ts`
- **Files to modify**:
  - `src/service/runtime/run-engine.ts`
  - `src/service/api/server.ts`
- **Reuse**: `AIGatewayClient` request shapes as reference; do not copy.
- **Dependencies**: Phase 1.
- **Security**: API keys stay in the service/vault; never send to clients; redact errors.
- **Acceptance**: scripted tool-call loop completes; streaming deltas arrive; timeout and 429 are classified; cancellation stops a turn.
- **E2E scenarios**: text-only, tool-call then text, tool-call error, timeout, 429, cancel.
- **Definition of Done**: provider conformance tests pass for all three HTTP adapters.
- **Rollback**: legacy `AIGatewayClient` remains for the old chat path.

## Phase 3: Tool registry, sandbox, and consent

- **Objective**: make tools safe and model-callable.
- **Technical changes**:
  - Tool descriptor and registry.
  - Filesystem tools with workspace boundaries.
  - Browser tools with isolated sessions.
  - DB read-only tool.
  - Media deck tool.
  - Approval policy and UI cards.
  - Budgets and audit log.
- **Files to create**:
  - `src/service/tools/registry.ts`
  - `src/service/tools/fs-tools.ts`
  - `src/service/tools/browser-tools.ts`
  - `src/service/tools/db-tools.ts`
  - `src/service/tools/media-tools.ts`
  - `src/service/tools/approval.ts`
  - `src/main/native-bridge/`
  - `src/renderer/src/components/approvals/`
- **Files to modify**:
  - `src/service/runtime/run-engine.ts`
  - `src/main/index.ts`
  - `src/shared/contracts/tools.ts`
- **Reuse**: `security-guard`, `FileManager`, `ElectronBrowserManager`, `HeadlessChromeRemoteManager`, `deck-manager`.
- **Dependencies**: Phase 2.
- **Security**: no shell; write and network require approval by default; path traversal and blocked extensions enforced.
- **Acceptance**: path traversal rejected; double extension rejected; write outside workspace rejected; approval required and recorded; timeout enforced.
- **E2E scenarios**: read, write with approval, deny, path traversal, blocked extension, tool timeout, browser navigation.
- **Definition of Done**: every tool has a schema, risk level, timeout, and test.
- **Rollback**: disable tool registry; tools unavailable; chat unaffected.

## Phase 4: Context engine, intent, and planner

- **Objective**: turn arbitrary instructions into a typed plan.
- **Technical changes**:
  - Context assembler with token budget, summaries, retrieval, attachments, and redaction.
  - Intent schema and deterministic fast path.
  - Planner with typed plan schema, validation, and repair.
  - Clarification policy.
- **Files to create**:
  - `src/service/context/assembler.ts`
  - `src/service/context/token-budget.ts`
  - `src/service/context/redaction.ts`
  - `src/service/planner/intent.ts`
  - `src/service/planner/plan-schema.ts`
  - `src/service/planner/planner.ts`
  - `src/shared/contracts/plan.ts`
- **Files to modify**:
  - `src/service/runtime/run-engine.ts`
- **Reuse**: `cleanAgentReply`, mention parsing as reference, existing attachments and memory files.
- **Dependencies**: Phase 1, Phase 2.
- **Security**: prompt injection defenses; redact secrets; treat files and web content as untrusted.
- **Acceptance**: simple chat bypasses planning; task produces a valid plan; invalid plan is repaired once; ambiguous request asks a clarification.
- **E2E scenarios**: chat, task, ambiguous task, plan validation failure, context budget overflow, attachment context.
- **Definition of Done**: plan schema is versioned and tested; context budget is deterministic.
- **Rollback**: disable planner; fall back to legacy chat.

## Phase 5: Executor, orchestration, and monitoring

- **Objective**: execute plans with parallel and sequential steps.
- **Technical changes**:
  - Run and step state machines.
  - DAG scheduler with concurrency limits.
  - Structured delegation and result aggregation.
  - Cancellation, pause, resume.
  - Event stream and trace.
- **Files to create**:
  - `src/service/runtime/executor.ts`
  - `src/service/runtime/scheduler.ts`
  - `src/service/runtime/state-machine.ts`
  - `src/service/runtime/trace.ts`
  - `src/service/runtime/cancellation.ts`
- **Files to modify**:
  - `src/service/runtime/run-engine.ts`
  - `src/service/api/server.ts`
- **Reuse**: existing agent personas and channel membership.
- **Dependencies**: Phase 3, Phase 4.
- **Security**: cancellation and permissions checked before every tool call.
- **Acceptance**: sequential and parallel steps; cancellation; pause/resume; partial failure; leader receives member results.
- **E2E scenarios**: two independent steps in parallel, dependent steps, cancel mid-run, pause/resume, member failure, leader aggregation.
- **Definition of Done**: run state and step state are persisted for every transition.
- **Rollback**: disable executor; new Task mode off; legacy chat remains.

## Phase 6: Verification, replanning, and recovery

- **Objective**: prove results and recover from failure.
- **Technical changes**:
  - Deterministic verification checks.
  - Optional LLM judge for subjective criteria.
  - Plan revision diffs.
  - Crash recovery from the event log.
  - Idempotency keys for tools.
- **Files to create**:
  - `src/service/verification/checks.ts`
  - `src/service/verification/verifier.ts`
  - `src/service/planner/revision.ts`
  - `src/service/runtime/recovery.ts`
- **Files to modify**:
  - `src/service/runtime/run-engine.ts`
  - `src/service/runtime/executor.ts`
- **Reuse**: existing test runner, file checks, build scripts.
- **Dependencies**: Phase 5.
- **Security**: verification evidence must be stored and redacted.
- **Acceptance**: failed check triggers revision; restart resumes incomplete run; completed steps are not rerun.
- **E2E scenarios**: file check pass/fail, test failure, restart recovery, replan after new instruction, duplicate tool call prevention.
- **Definition of Done**: no run is marked complete without a verification record.
- **Rollback**: disable verification; runs require manual approval.

## Phase 7: Desktop client integration

- **Objective**: expose runs, plans, approvals, and traces in the desktop UI.
- **Technical changes**:
  - Renderer service client through preload IPC proxy.
  - Task mode, plan view, step timeline, approval cards, cancel/pause, artifacts, trace.
  - Legacy chat behind a flag.
- **Files to create**:
  - `src/renderer/src/services/agent-service-client.ts`
  - `src/renderer/src/components/runs/`
  - `src/renderer/src/store/run-store.ts`
- **Files to modify**:
  - `src/renderer/src/App.tsx`
  - `src/renderer/src/components/chat/`
  - `src/preload/index.ts`
  - `src/main/index.ts`
- **Reuse**: existing UI components, i18n, chat layout.
- **Dependencies**: Phase 1-6.
- **Security**: renderer never sees the service token; all commands go through main.
- **Acceptance**: desktop E2E with fake provider shows plan, approvals, tool calls, verification, and cancellation.
- **E2E scenarios**: create task, approve tool, deny tool, cancel run, view trace, refresh and resume.
- **Definition of Done**: feature flag on/off works without regressions.
- **Rollback**: turn the flag off; legacy chat remains.

## Phase 8: Mobile client integration

- **Objective**: make mobile an authenticated thin client.
- **Technical changes**:
  - Server-validated pairing code and device token.
  - HTTP/WS client with reconnect and event resume.
  - Mobile run view, approval, cancel, result.
  - No provider keys or tools on device.
- **Files to create**:
  - `src/service/api/pairing.ts`
  - `src/service/api/device-auth.ts`
  - `src/renderer/src/services/mobile-service-client.ts`
  - mobile run and approval components.
- **Files to modify**:
  - `src/renderer/src/utils/api-endpoint.ts`
  - `src/utils/pairing-gate-helper.ts`
  - `src/renderer/src/components/pairing/`
  - `capacitor.config.ts`
- **Reuse**: existing pairing UI and Capacitor shell.
- **Dependencies**: Phase 1, Phase 7.
- **Security**: server-side token validation; expiry; revocation; device identity.
- **Acceptance**: mobile pairs, creates a task, approves a tool, cancels, reconnects, and resumes events.
- **E2E scenarios**: pairing success/failure, expired token, reconnect, approval, cancel.
- **Definition of Done**: mobile E2E passes on iOS simulator and Android emulator.
- **Rollback**: mobile stays on the legacy path.

## Phase 9: CLI and ACP provider adapters

- **Objective**: reach OpenBot-style provider parity.
- **Technical changes**:
  - Provider runtime manager for CLI discovery, install, versioning, sign-in state.
  - ACP client and process transport.
  - Persistent provider session bindings.
  - Model catalog per provider.
  - Conformance tests with fake agents.
- **Files to create**:
  - `src/service/providers/cli/runtime-manager.ts`
  - `src/service/providers/cli/codex.ts`
  - `src/service/providers/cli/claude.ts`
  - `src/service/providers/cli/grok.ts`
  - `src/service/providers/acp/client.ts`
  - `src/service/providers/acp/transport.ts`
  - `src/service/providers/conformance.ts`
- **Files to modify**:
  - `src/service/providers/types.ts`
  - `src/service/runtime/run-engine.ts`
  - `src/service/db/migrations/`
- **Reuse**: HTTP adapter interface, event model, trace.
- **Dependencies**: Phase 2, Phase 6.
- **Security**: process isolation, environment allowlist, no secret leakage, signed binaries where possible.
- **Acceptance**: fake ACP agent completes a turn; provider session resumes; model list works; auth state is correct.
- **E2E scenarios**: fake ACP turn, session resume, model discovery, sign-in required, provider crash, cancellation.
- **Definition of Done**: provider conformance suite passes for at least one CLI and one ACP adapter.
- **Rollback**: disable CLI/ACP adapters; HTTP providers remain.

## Phase 10: Browser host and computer use

- **Objective**: give agents controlled browser and optional OS capability.
- **Technical changes**:
  - Browser host with isolated profiles, navigation, extraction, screenshot, click, type, wait.
  - Desktop embedded browser remains in Electron main.
  - Computer use helper with explicit consent and OS permissions.
- **Files to create**:
  - `src/service/browser/host.ts`
  - `src/service/browser/session.ts`
  - `src/service/tools/browser-tools.ts`
  - `src/service/computer-use/`
- **Files to modify**:
  - `src/service/tools/registry.ts`
  - `src/main/native-bridge/`
- **Reuse**: `ElectronBrowserManager`, `HeadlessChromeRemoteManager`, `scraper.ts`.
- **Dependencies**: Phase 3, Phase 9.
- **Security**: profile isolation, no bridge access, screenshot redaction, consent for input.
- **Acceptance**: navigate, extract, screenshot, click, type; session isolation; consent for computer use.
- **E2E scenarios**: browser session isolation, DOM extraction, screenshot, click/type, blocked page.
- **Definition of Done**: browser tools are stable under repeated runs and do not leak sessions.
- **Rollback**: disable browser tools; existing UI browser remains.

## Phase 11: Full E2E matrix, CI, and rollout

- **Objective**: make the harness a quality gate.
- **Technical changes**:
  - Service E2E suite with fake providers and temp state.
  - Desktop Playwright/Electron suite.
  - Mobile Maestro/Appium smoke.
  - Real-provider evaluation, separate and budgeted.
  - CI lanes, artifacts, flaky controls.
- **Files to create**:
  - `tests/harness/service/`
  - `tests/harness/desktop/`
  - `tests/harness/mobile/`
  - `evals/scenarios/`
  - `scripts/harness/report.ts`
- **Files to modify**:
  - CI configuration
  - `package.json`
  - `runner.sh`
- **Reuse**: existing shell test helpers, runner target parsing, Vitest.
- **Dependencies**: Phase 7, Phase 8.
- **Security**: no real keys in PR CI; redact artifacts.
- **Acceptance**: offline suite passes; artifacts are uploaded; a failing scenario blocks merge; real eval is nightly/manual.
- **E2E scenarios**: full task, failure, recovery, cancellation, mobile pairing, approval, verification.
- **Definition of Done**: CI has separate lanes for static, unit, service E2E, desktop E2E, mobile smoke, and nightly eval.
- **Rollback**: CI lanes can be disabled independently.

# 6. Technical Risk Assessment

| ID | Risk | Category | Likelihood | Impact | Evidence | Mitigation | Phase |
|---|---|---|---|---|---|---|---|
| R1 | Renderer-to-service migration causes regressions | Migrasi | High | High | Orchestration is in `workspace-store.ts:1493-1859` | Feature flag, legacy path, incremental cutover, E2E | 1, 7 |
| R2 | Dual source of truth causes data loss or divergence | Migrasi | High | High | localStorage is desktop read model; SQLite is write-only for messages | Single writer, additive tables, import/backfill, rollback plan | 1, 7 |
| R3 | Tool execution escapes workspace | Security | High | Critical | Path checks exist but no tool layer; `sandbox:false` | Workspace roots, boundary checks, blocked extensions, no shell, approvals | 3 |
| R4 | Prompt injection grants unauthorized actions | Security | High | Critical | Web/file content is untrusted | Delimit untrusted content, never let content grant permissions, approval policy | 3, 4 |
| R5 | IPC sender not validated | Security | High | High | All handlers ignore `_event` | Sender validation, payload schema, least privilege | 0 |
| R6 | Markdown XSS | Security | High | High | `markdown.ts:50-53`, `message-bubble.tsx:286` | Sanitizer, CSP, tests | 0 |
| R7 | Vault fallback key is hardcoded | Security | Medium | High | `vault-manager.ts:40` | Use OS keychain only, fail closed, migrate keys | 0 |
| R8 | Secret leakage in traces or errors | Security | High | High | `redactSecrets` unused | Redaction at every boundary, tests | 0, 1 |
| R9 | Provider CLI/ACP complexity | Reliability | High | High | Current app has no process manager | Start with HTTP adapters; add CLI/ACP behind conformance tests | 9 |
| R10 | Duplicate side effects on retry | Reliability | High | High | No idempotency today | Idempotency keys, no retry after writes, run event log | 5, 6 |
| R11 | Event ordering or loss under reconnect | Reliability | Medium | High | No event stream today | Sequence numbers, replay from last seq, idempotent events | 1, 8 |
| R12 | SQLite contention or migration failure | Reliability | Medium | High | Single writer needed; no migrations today | WAL, single writer, numbered additive migrations, backup before upgrade | 1 |
| R13 | Context overflow and cost | Performance | High | Medium | Hardcoded 12 messages; no token budget | Token budget, summaries, truncation, usage tracking | 4 |
| R14 | Parallel agent fan-out overload | Performance | Medium | Medium | `Promise.allSettled` unbounded | Concurrency limits, per-provider caps, queue | 5 |
| R15 | Mobile pairing is not real auth | Security | High | High | Token never validated | Server-validated pairing, device tokens, expiry, revocation | 8 |
| R16 | No CI, no real E2E | Quality | High | High | Node-only tests; no CI | Harness and CI in Phase 0, expand each phase | 0, 11 |
| R17 | Test flakiness and real-provider cost | Quality | High | Medium | No harness today | Fake providers, state waits, separate nightly eval, budget caps | 0, 11 |
| R18 | Scope explosion from full parity | Delivery | High | High | Full OpenBot product is large | Phase 0-8 first; CLI/ACP and computer use later; explicit non-goals | All |
| R19 | Independent implementation vs license | Legal | Medium | High | OpenBot is PolyForm Noncommercial 1.0.0 | Clean-room spec, own naming, no copied code/docs/fixtures, legal review | All |
| R20 | Process lifecycle and packaging | Operability | Medium | Medium | New service process | Supervisor, health checks, restart, logs, single-instance lock | 1 |
| R21 | Browser/computer use permissions | Security | Medium | High | OS permissions and full access | Consent, OS-level permissions, isolated profiles, disable by default | 10 |
| R22 | Backward compatibility with old data | Compatibility | High | High | localStorage, old tables, write-only memory files | Import, additive schema, dual read in migration window | 1, 7 |

## Preconditions before autonomous execution

1. IPC sender validation and payload schemas are enforced.
2. Markdown and media HTML are sanitized.
3. Secrets are redacted in prompts, logs, traces, and errors.
4. Tool sandbox and workspace boundaries are tested.
5. Approval policy exists for write, network, and destructive tools.
6. Cancellation and timeout work for providers and tools.
7. Event log and run state survive restart.
8. Verification checks exist for deterministic outcomes.
9. Fake-provider E2E passes in CI.
10. Mobile pairing is server-validated.

# 7. Final Answers

## 7.1 Current architectural maturity

Employee Agents is a **functional chat workspace with multi-persona routing**, not an agent harness. The UI, vault, SQLite, file manager, browser manager, and scraper are usable building blocks. The execution layer is missing: no tool calling, no persistent run, no event log, no cancellation, no verification, no trace, and no production backend.

Maturity by area:

- UI and product flows: medium.
- Persistence: low to medium, fragmented.
- Agent runtime: none.
- Tool execution: none.
- Security: low for autonomous use.
- Observability: none.
- Testing: low for application behavior; medium for pure logic.
- CI: none.

## 7.2 Biggest technical bottlenecks

1. Orchestration lives in the renderer store.
2. No tool calling or tool registry.
3. No persistent run state or event log.
4. `/api` exists only in the Vite dev server.
5. Security boundary is not ready for autonomous tools.
6. No scenario E2E harness and no CI.

## 7.3 Most important architectural decisions

1. A **Local Agent Service** owns execution and SQLite.
2. Renderer and mobile become clients, not orchestrators.
3. SQLite becomes the source of truth, with additive migrations.
4. A typed **Run, Plan, Step** model drives execution.
5. A **Tool Registry** with risk and consent controls every action.
6. An append-only event log is the trace and recovery source.
7. Feature flags and a legacy path protect existing behavior.
8. Hybrid testing starts in Phase 0, not at the end.

## 7.4 Recommended implementation starting point

Start with **Phase 0 and Phase 1**:

- Make the repo safe and testable.
- Add the fake provider, temp state, and JSON report.
- Start the Local Agent Service with health, auth, additive schema, run creation, and event persistence.
- Keep the legacy chat path unchanged.

Then Phase 2 and Phase 3:

- Add provider tool calling.
- Add the tool registry, sandbox, and consent.

Do not start with the planner UI. The planner is only useful after the runtime, tools, and events exist.

## 7.5 Features that should NOT be implemented yet

- 11 provider CLI and ACP adapters in the first release.
- Computer use and remote desktop.
- Accounts, marketplace, hosted server, Team WebRTC.
- Shell tool or unrestricted filesystem access.
- Autonomous destructive tools without approval.
- Provider keys or tool execution on mobile.
- Custom planning DSL. Use JSON schema.
- LLM judge for checks that deterministic code can perform.
- Multi-tenant hosting.
- Automatic execution of high-risk plans without a human review.

## 7.6 Decisions that genuinely need founder approval

These are the only decisions that cannot be settled by engineering analysis alone.

1. **Parity boundary**
   - Recommendation: 17 target capabilities plus HTTP providers, then CLI/ACP. Exclude accounts, marketplace, remote desktop, and Team WebRTC.
   - Consequence: a focused harness product. Including the whole OpenBot product would turn this into a multi-product program.

2. **New process and packaging**
   - Recommendation: allow a separate Local Agent Service process, supervised by Electron main.
   - Consequence: better testability and mobile support, but new lifecycle, port, auth, and packaging work.

3. **Source of truth migration**
   - Recommendation: move conversations from localStorage to SQLite through additive migrations and a feature flag.
   - Consequence: a real migration project, but required for persistence, recovery, and multi-client behavior.

4. **Autonomy policy**
   - Recommendation: no destructive or write tool without approval in the first release.
   - Consequence: less autonomous at first, but safe enough to ship.

5. **Provider priority**
   - Recommendation: HTTP providers first, CLI/ACP second.
   - Consequence: OpenBot CLI parity arrives later, but the runtime stabilizes faster.

6. **Real-provider evaluation**
   - Recommendation: no real keys in pull-request CI; nightly or manual evaluation with budget caps.
   - Consequence: slower quality signal, but no accidental cost or key leakage.

7. **Desktop-first rollout**
   - Recommendation: desktop first, mobile after pairing and WebSocket are stable.
   - Consequence: mobile lags one phase, but the service contract is proven before mobile depends on it.

## 7.7 Closing statement

The repository has enough reusable UI, persistence, vault, file, and browser building blocks to evolve. The missing piece is the execution authority. Building a Local Agent Service first, then provider tool calling, then tools and planner, is the lowest-risk path that preserves existing behavior and produces a real Agent Harness rather than a larger chat prompt.

# 8. Reconciliation Addendum (2026-11-05)

This addendum resolves the inconsistencies found when the two architecture documents were compared. It does not delete the original audit or design detail. It states which parts are authoritative and which parts are amended.

## 8.1 Authoritative document

The authoritative source for the following is [employee-agents-agent-harness-implementation-roadmap.md](./employee-agents-agent-harness-implementation-roadmap.md):

- State machines and valid transitions for Run, Step, ToolCall, Approval, and Plan.
- The definitions of `interrupted`, `needs_verification`, `blocked`, `superseded`, `waiting_approval`, `paused`, `cancelled`, `failed`, and `completed`.
- Event persistence, `UNIQUE(run_id, seq)`, atomic state-and-event writes, commit-then-broadcast, replay, and crash recovery.
- Sandbox layers: application checks, OS-level isolation, and Electron native capabilities.
- Native bridge authentication, schemas, allowed operations, timeouts, cancellation, errors, and audit.
- Approval binding and timeout-with-side-effect behavior.
- Multi-agent workspace isolation, path locks, conflict resolution, and deterministic ordering.
- Verification contracts and the allowlisted test runner.
- Mid-run instruction change policy.
- Phase 0 and Phase 1 exit criteria.
- The final phased roadmap, dependencies, exclusions, acceptance criteria, and rollback strategy.

## 8.2 Corrections to this document

- **Section 3.4 Data model**: `events` must have `UNIQUE(run_id, seq)`. The roadmap adds `leases`, `run_instructions`, `run_squads`, `run_squad_members`, and `tool_policies`. A state transition and its event are one transaction; broadcasting happens only after commit.
- **Section 3.8 Tool permission model**: approvals bind to the authenticated user, run, tool call, argument hash, scope, expiry, and policy version. Model text never grants approval. A non-idempotent tool that times out after a possible side effect becomes `needs_verification`; it is not retried automatically.
- **Section 3.11 Executor state machine**: the diagrams are illustrative. The roadmap contains the full transition table and the missing states `interrupted`, `needs_verification`, `blocked`, and `superseded`.
- **Section 3.12 Verification**: verification commands are not arbitrary model-generated shell. They run through an allowlisted test runner with structured contracts. Only the verification engine can move a run to `completed`.
- **Section 3.18 Security architecture**: path validation, extension blocklists, and network allowlists are application-level checks, not an OS sandbox. The roadmap defines the required OS isolation and platform limitations. `BrowserHost` must not call Electron directly; it uses a typed `NativeCapabilityClient`.
- **Section 5 Implementation Roadmap**: superseded by the authoritative roadmap. The roadmap resolves the Phase 2 versus Phase 3 ordering (tool-catalog contract first, then tool registry and execution), places read-only browser tools in Phase 3, and places interactive browser and computer use in Phase 10.

## 8.3 Authoritative decisions

1. The Local Agent Service is the only execution authority.
2. SQLite is the source of truth for execution state; localStorage becomes UI preferences.
3. Renderer and mobile are clients.
4. AI proposes; deterministic code owns permissions, transitions, scheduling, persistence, verification, and completion.
5. Approvals are explicit, user-bound, argument-bound, scoped, expiring, and policy-versioned.
6. Verification is deterministic first; the model cannot declare completion.
7. Migration is additive and feature-flagged; legacy chat remains until parity.
8. Hybrid testing starts in Phase 0.

## 8.4 Deferred capabilities

- CLI and ACP providers are Phase 9.
- Interactive browser input and computer use are Phase 10.
- Remote/team, accounts, marketplace, and hosted servers are outside the first program.
- Shell tools and unrestricted filesystem access are not in the first release.
- Mobile tool execution and provider keys on device are prohibited.

## 8.5 Remaining unknowns

- Whether `sandbox: true` is compatible with the current preload.
- Which OS-level isolation mechanism is available on macOS, Windows, and Linux.
- The final browser engine for agent tools.
- The path-lock implementation.
- The localStorage-to-SQLite migration mapping.
- Mobile authentication transport.
- Real-provider evaluation budget.

These unknowns are documented in the roadmap, Section 14. They do not block Phase 0 or Phase 1 unless listed there.
