# Phase 2 Provider Abstraction: Technical Design

Status: implementation through Step 5 complete. OpenRouter is the primary provider priority; additional provider adapters are deferred until the core application is complete. No schema or shared-contract change has been made for this priority decision.
Date: 2026-11-05
Repository: `/Users/ivannofickadhanugraha/my-work/dev/employee-agents`

## 0. Provider priority decision

**Decision date:** 2026-11-05

Employee Agents will use **OpenRouter as the only active AI provider for the current core-application phase**.

Rules:

- OpenRouter is accessed through the existing OpenAI-compatible adapter.
- OpenRouter provides access to many models through one OpenAI-compatible API; a separate adapter is not required for each upstream model or vendor.
- Additional provider adapters are deferred until the core application is complete.
- The completed OpenAI-compatible and Anthropic adapter implementations are preserved. They are not removed and remain available for future integration.
- Deferred providers and integration targets:
  - OpenAI direct,
  - Anthropic direct,
  - Gemini,
  - other provider-specific adapters and provider-native session integrations.
- Deferred adapters must not be wired into the active runtime, feature flag, UI, or legacy chat path.
- Provider abstraction, registry, router, config validation, transport, SSE decoding, error normalization, redaction, retry policy, and fake-provider conformance tests remain in place.
- Future adapters can be added by implementing `ProviderAdapter` and registering them with `ProviderRegistry`; no core application rewrite is required.
- This decision does not change shared contracts, database schema, Event Store, Run Engine, Electron lifecycle, or legacy chat.

OpenRouter-first integration means:

```text
OpenRouter model / vendor choice
  -> existing OpenAI-compatible adapter
  -> normalized ProviderEvent stream
  -> same registry, router, transport, retry, and redaction boundaries
```

## 0.1 Authority and scope

Authoritative sources:

- `docs/agent-harness/employee-agents-agent-harness-implementation-roadmap.md`
- `docs/agent-harness/employee-agents-agent-harness-engine-design.md`
- Phase 1 implementation in `src/service/`, `src/shared/contracts/service.ts`, and `src/service/db/migrations/001_initial.ts`
- Existing legacy provider and vault code in `src/main/agents/ai-gateway-client.ts` and `src/main/vault/vault-manager.ts`

Phase 2 scope, per the roadmap:

- Provider adapter interface.
- Provider lifecycle and configuration.
- Normalized model request/response.
- Tool-calling request/response contracts.
- Provider error normalization.
- Timeout, cancellation, retry, and usage metadata.
- Provider capability discovery.
- Fake provider and provider conformance tests.

Phase 2 exclusions:

- No real tool execution.
- No approval UI.
- No planner or planning engine.
- No executor, scheduler, or multi-agent runtime.
- No CLI or ACP adapters. Those are Phase 9.
- No database schema change in this design.
- No shared-contract change without approval.
- No real model calls in this design task.

The planning design previously titled Phase 2 is retained separately as:

```text
docs/agent-harness/phase-2-ai-planning-engine.md
```

It is the initial Phase 4 planning design, not Phase 2.

## 1. Current baseline and constraints

Phase 1 already provides:

- Local Agent Service process and supervisor.
- Loopback HTTP/WebSocket API with token authentication.
- Run, Plan, RunStep, Event persistence.
- Event Store with per-run sequence and replay.
- Recovery and lock ownership.
- No provider adapter, no model call, and no tool execution in the service.

Current legacy provider path:

- `src/main/agents/ai-gateway-client.ts` calls Gemini, Anthropic, and OpenAI-compatible endpoints directly from Electron main.
- It returns text-only results, does not normalize tool calls, does not stream structured events, and has no provider capability catalog.
- It must remain untouched for legacy chat during Phase 2.

Current credential path:

- `VaultManager` is owned by Electron main and uses OS safeStorage.
- The Local Agent Service is a separate process and currently has no vault or safeStorage access.
- This creates a credential-boundary problem that must be resolved before real provider calls from the service.

## 2. Goals and non-goals

### Goals

- Make the service talk to model providers through one stable interface.
- Normalize text, tool calls, usage, finish reasons, and errors.
- Support streaming and cancellation without coupling to one vendor.
- Support capability and model discovery without assuming a provider.
- Keep provider credentials out of renderer, plans, events, logs, and error bodies.
- Make each adapter testable against local fake HTTP servers.
- Allow Phase 4 planner and Phase 5 executor to use the same provider contract.
- Preserve all Phase 1 behavior and the legacy chat path.

### Non-goals

- No tool execution.
- No approval lifecycle.
- No planning.
- No executor or scheduler.
- No provider-native session table.
- No CLI/ACP process management.
- No database schema change.
- No real model calls in PR CI.
- No change to the legacy `AIGatewayClient`.

## 3. Provider architecture

```text
Run Engine / future Planner / future Executor
  -> ProviderRouter
       -> ProviderRegistry
            -> ProviderAdapter
                 -> OpenAI-compatible HTTP adapter
                      -> OpenRouter (active priority)
                      -> other OpenAI-compatible endpoints (future)
                 -> Anthropic HTTP adapter (implemented, integration deferred)
                 -> Gemini HTTP adapter (not implemented, deferred)
                 -> OpenAI direct integration (deferred)
                 -> Fake provider (tests)
  -> ProviderTurn stream
       -> normalized text, tool-call, usage, finish, and error events
  -> caller aggregates and persists only when a later phase allows it

Credential boundary:
Electron main (VaultManager + safeStorage)
  <- authenticated parent-port credential broker ->
Local Agent Service (in-memory turn credential only)
```

The deferred adapters remain behind the same `ProviderAdapter` boundary. Adding one later is a registry/config change, not a core application rewrite.

### Components

| Component | Responsibility |
|---|---|
| `ProviderRegistry` | Register adapters by provider id and adapter kind |
| `ProviderRouter` | Select one adapter for a request and enforce capabilities |
| `ProviderAdapter` | Translate one provider wire format to normalized stream events |
| `ModelCatalog` | List known models and capabilities |
| `ProviderConfig` | Non-secret provider configuration and policy |
| `OpenRouter profile` | Non-secret OpenRouter defaults and model discovery metadata; uses the OpenAI-compatible adapter |
| `CredentialBroker` | Resolve a short-lived credential for a specific provider and purpose |
| `FakeProvider` | Deterministic provider behavior for tests |
| `ProviderConformanceSuite` | Shared tests every adapter must pass |

### Why the service owns provider calls

- Provider calls are execution work.
- The service must own cancellation, timeout, usage, and retry classification.
- The renderer must never receive provider keys.
- Future planner and executor both need the same provider boundary.

Electron main remains the supervisor and credential authority, not the provider runtime.

## 4. Provider interface

```ts
interface ProviderAdapter {
  readonly id: string;
  readonly kind: ProviderKind;
  readonly capabilities: ProviderCapabilities;

  listModels(signal?: AbortSignal): Promise<ModelInfo[]>;
  startTurn(request: TurnRequest): AsyncIterable<ProviderEvent>;
  cancel(turnId: string): Promise<void>;
  dispose?(): Promise<void>;
}

type ProviderKind =
  | 'openai-compatible'
  | 'anthropic'
  | 'gemini'
  | 'fake';
```

The adapter must not import Electron, read the vault, write the database, or know about run/step status.

### Provider lifecycle

1. Main or service configuration registers an adapter factory and non-secret config.
2. Registry validates config and constructs the adapter.
3. Optional capability probe calls `listModels` or a small provider health check.
4. A turn starts with `startTurn`.
5. The caller consumes normalized events.
6. Cancellation uses `cancel(turnId)`.
7. Shutdown calls `dispose` if implemented.

No turn state is persisted in Phase 2.

## 5. Provider configuration

```ts
interface ProviderConfig {
  id: string;
  kind: ProviderKind;
  baseUrl: string;
  model: string;
  credentialRef: string;
  timeoutMs: number;
  maxRetries: number;
  streamIdleTimeoutMs: number;
}
```

Rules:

- `id` is a stable local identifier, not a secret.
- `credentialRef` identifies a vault entry or broker lookup; it is never a raw key.
- `baseUrl` must be `http` or `https`; no credentials in URL; no fragment.
- Unknown provider kinds are rejected.
- Provider configuration is never written to run events or plans.
- Legacy vault gateway config can be mapped to a provider config without reading the key into renderer code.

### Mapping legacy gateway records

| Legacy provider | Adapter kind |
|---|---|
| `openai` | `openai-compatible` |
| `openrouter` | `openai-compatible` |
| `custom` | `openai-compatible` |
| `anthropic` | `anthropic` |
| `gemini` | `gemini` |

The mapping is a compatibility adapter. It must not make the runtime assume those are the only providers.

## 6. Model request and response contracts

### Turn request

```ts
interface TurnRequest {
  turnId: string;
  providerId: string;
  model: string;
  systemPrompt?: string;
  messages: ProviderMessage[];
  tools?: ToolDescriptor[];
  toolChoice?: 'auto' | 'none' | 'required' | { name: string };
  temperature?: number;
  maxOutputTokens?: number;
  responseFormat?: 'text' | 'json';
  metadata?: Record<string, string>;
  signal: AbortSignal;
  timeoutMs?: number;
}

type ProviderMessage =
  | { role: 'user'; content: string }
  | { role: 'assistant'; content: string; toolCalls?: ToolCall[] }
  | { role: 'tool'; toolCallId: string; content: string; isError?: boolean };
```

Phase 2 supports text and tool proposals. It does not execute tool results; the `tool` message shape is defined so Phase 3/5 can use it without changing the provider boundary.

### Normalized events

```ts
type ProviderEvent =
  | { type: 'text_delta'; text: string }
  | { type: 'tool_call_delta'; index: number; id?: string; name?: string; argumentsDelta?: string }
  | { type: 'tool_call'; call: ToolCall }
  | { type: 'usage'; usage: UsageMetadata }
  | { type: 'finish'; reason: FinishReason; usage?: UsageMetadata }
  | { type: 'error'; error: ProviderError };

type FinishReason =
  | 'stop'
  | 'length'
  | 'tool_calls'
  | 'content_filter'
  | 'cancelled'
  | 'error';
```

Rules:

- Text and tool-call deltas are ordered per turn.
- A complete `tool_call` is emitted after its deltas.
- `usage` may be emitted during or at the end of a stream.
- Exactly one terminal `finish` or `error` event is emitted.
- No provider-specific raw JSON crosses the adapter boundary.

### Aggregated result

```ts
interface TurnResult {
  turnId: string;
  providerId: string;
  model: string;
  text: string;
  toolCalls: ToolCall[];
  usage: UsageMetadata | null;
  finishReason: FinishReason;
  latencyMs: number;
  providerRequestId?: string;
}
```

## 7. Tool-calling contracts

Phase 2 defines the contract and parses calls. It does not execute them.

```ts
interface ToolDescriptor {
  name: string;
  description: string;
  inputSchema: JsonSchema;
  risk: 'read' | 'write' | 'network' | 'execute' | 'destructive';
  idempotent: boolean;
  timeoutMs?: number;
}

interface ToolCall {
  id: string;
  name: string;
  arguments: Record<string, unknown>;
  rawArguments?: string;
}
```

Rules:

- Tool names match `^[a-zA-Z][a-zA-Z0-9_-]{0,63}$`.
- Descriptions are bounded.
- `inputSchema` must be a JSON schema object.
- Unknown tool calls are returned to the caller as data; no execution occurs.
- Provider-specific tool schemas are translated by adapters:
  - OpenAI-compatible: `{ type: "function", function: { name, description, parameters } }`
  - Anthropic: `{ name, description, input_schema }`
  - Gemini: function declarations
- Tool calls are never automatically executed in Phase 2.
- Tool arguments are treated as untrusted until a later validator/policy layer.

The in-memory tool catalog belongs to Phase 2. The full registry, risk policy, approval binding, and execution belong to Phase 3.

## 8. Capability discovery

```ts
interface ProviderCapabilities {
  text: boolean;
  tools: boolean;
  streaming: boolean;
  images: boolean;
  jsonMode: boolean;
  sessions: boolean;
}

interface ModelInfo {
  providerId: string;
  modelId: string;
  displayName?: string;
  capabilities: ProviderCapabilities;
  contextWindow?: number;
  maxOutputTokens?: number;
  inputCostPerMillionUsd?: number;
  outputCostPerMillionUsd?: number;
}
```

Rules:

- Static adapter capabilities are declared explicitly.
- `listModels` is optional per adapter; missing support returns an empty list and a typed error only if the caller requires discovery.
- A configured model may be used when discovery is unavailable, but capabilities are `unknown` rather than assumed.
- Capability checks happen before the turn starts.
- Provider capability discovery must not require a model call with side effects.
- Model list caching is optional in Phase 2; no database persistence.

## 9. Error normalization

```ts
type ProviderErrorCode =
  | 'authentication'
  | 'permission'
  | 'invalid_request'
  | 'rate_limit'
  | 'timeout'
  | 'cancelled'
  | 'network'
  | 'provider_unavailable'
  | 'context_length'
  | 'content_filter'
  | 'malformed_response'
  | 'unsupported_capability'
  | 'unknown';

interface ProviderError {
  code: ProviderErrorCode;
  message: string;
  retryable: boolean;
  providerStatus?: number;
  providerCode?: string;
  retryAfterMs?: number;
  requestId?: string;
}
```

Mapping:

| Condition | Code | Retryable |
|---|---|---|
| 401 | `authentication` | No |
| 403 | `permission` | No |
| 400 | `invalid_request` | No |
| 404 model | `invalid_request` or `provider_unavailable` | No |
| 408 / socket timeout | `timeout` | Yes |
| 429 | `rate_limit` | Yes |
| 5xx | `provider_unavailable` | Yes |
| DNS/socket failure | `network` | Yes |
| Abort by user | `cancelled` | No |
| Invalid JSON/SSE | `malformed_response` | No |
| Context too long | `context_length` | No |
| Safety block | `content_filter` | No |
| Missing capability | `unsupported_capability` | No |

Error messages are redacted. Raw provider bodies, headers, and keys never enter events, logs, or the renderer.

## 10. Timeout and cancellation

- Each turn has a hard total timeout.
- Streaming has a separate idle timeout between events.
- A composed `AbortController` distinguishes:
  - caller cancellation,
  - total timeout,
  - stream idle timeout.
- `cancel(turnId)` is idempotent.
- Cancellation after finish is a no-op.
- Cancellation aborts the network stream and emits one terminal `cancelled` error/finish.
- A cancelled turn is never retried.
- Partial text/tool deltas remain in memory for the caller to decide; Phase 2 does not persist them.
- Adapter cleanup must release response bodies and timers.

Proposed defaults:

- total timeout: 120 seconds,
- stream idle timeout: 30 seconds,
- connect timeout: 15 seconds.

## 11. Retry policy

Retry is owned by deterministic provider runtime code, not adapters.

- Retry only `timeout`, `network`, `rate_limit`, and `provider_unavailable`.
- Do not retry `authentication`, `permission`, `invalid_request`, `context_length`, `content_filter`, `unsupported_capability`, `malformed_response`, or `cancelled`.
- Maximum 2 retries after the initial attempt.
- Exponential backoff: 250 ms, 500 ms, capped at 2 seconds, with jitter.
- Respect `Retry-After` within the hard timeout budget.
- If streaming has already emitted text or a tool call, do not blindly retry the turn.
- No automatic provider fallback in Phase 2. Fallback belongs to the executor/Phase 5 policy where side-effect safety can be checked.
- Provider selection and retry decisions are deterministic and recorded in the caller's result, not hidden in an adapter.

## 12. Usage metadata

```ts
interface UsageMetadata {
  inputTokens: number | null;
  outputTokens: number | null;
  totalTokens: number | null;
  cachedInputTokens?: number | null;
  reasoningTokens?: number | null;
}
```

Rules:

- Missing usage is `null`, not zero.
- Usage is normalized from provider responses and final stream chunks.
- Cost is not inferred without explicit model pricing.
- Usage and latency are returned with `TurnResult`.
- Provider raw usage objects are not persisted or exposed.
- Phase 2 does not add a usage table; caller may place usage in event payloads only after an approved event contract.

## 13. Credential security

### Problem

The service needs provider keys, but the vault currently lives in Electron main and uses OS safeStorage. The service cannot read OS safeStorage directly and must not read raw keys from renderer.

### Recommended boundary

Electron main remains the credential authority:

1. Service requests a credential for `providerId` and a short-lived purpose.
2. Main validates the service nonce and parent-port context.
3. Main resolves the encrypted vault entry through `VaultManager`.
4. Main returns the decrypted secret only to the service process through the authenticated parent port.
5. Service holds it in memory for the turn only.
6. The key is never written to DB, events, logs, prompts, plans, metrics, or renderer.

```ts
interface CredentialBroker {
  resolve(providerId: string, purpose: 'provider_turn' | 'model_discovery'): Promise<ProviderCredential>;
}

interface ProviderCredential {
  secret: string;
  expiresAt?: number;
}
```

### Rules

- `credentialRef` is not a secret.
- The broker response is never logged.
- Provider errors are redacted for secret-like values.
- Provider config snapshots omit the key.
- The renderer has no credential API.
- No real keys in CI; fake keys only.
- If the broker is unavailable, the provider call fails closed with `authentication`/`unsupported` error, not fallback to plaintext.

### Alternatives

| Option | Assessment |
|---|---|
| Main injects all decrypted keys at service start | Simpler, but long-lived secrets in service memory and env/log risk |
| Service reads vault file and decrypts | Not viable for OS safeStorage entries in a utility process |
| Service asks main per turn | Recommended; short-lived and main-owned |
| Renderer stores/sends keys | Forbidden |

## 14. Testing strategy

### Contract and conformance tests

Every adapter must pass:

- text response,
- streamed text deltas,
- tool-call response and argument delta assembly,
- usage extraction,
- finish reason normalization,
- 401, 403, 400, 429, 5xx, timeout, DNS failure,
- malformed JSON/SSE,
- cancellation,
- capability declaration,
- model discovery or typed unsupported result,
- no secret leakage.

### Fake provider

- Scripted deterministic scenarios for each wire format.
- No real API keys.
- No network access in core tests.
- Scenario fixtures for text, tool calls, split SSE chunks, usage, 429 with Retry-After, timeout, malformed body, and abort.

### Security tests

- Secret fixtures never appear in errors, events, logs, or results.
- Provider error body echo is redacted.
- Broker failure fails closed.
- No provider key is written to SQLite.

### Regression

- All Phase 1 tests remain green.
- Legacy chat with provider flag off is unchanged.
- No tool executes.
- No planner runs.

## 15. Implementation steps

### Step 0: Decisions

Approve contract location, credential broker, adapter order, streaming semantics, tool catalog scope, and feature flag.

### Step 1: Provider contracts and fake adapter

Files:

- `src/shared/contracts/provider.ts` if approved,
- `src/shared/contracts/tool.ts` if approved,
- `src/service/providers/registry.ts`,
- `src/service/providers/fake-provider.ts`,
- contract tests.

### Step 2: Transport, SSE, errors, and redaction

Files:

- `src/service/providers/http-transport.ts`,
- `src/service/providers/stream-decoder.ts`,
- `src/service/providers/errors.ts`,
- `src/service/providers/redaction.ts`,
- tests.

### Step 3: Registry, config, and router

Files:

- `src/service/providers/provider-config.ts`,
- `src/service/providers/provider-router.ts`,
- tests for capability filtering and config validation.

### Step 4: OpenAI-compatible adapter

Files:

- `src/service/providers/openai-compatible.ts`,
- fake server fixtures,
- conformance tests.

This adapter covers OpenAI, OpenRouter, and compatible custom endpoints.

### Step 5: Anthropic adapter

Files:

- `src/service/providers/anthropic.ts`,
- conformance tests.

### Roadmap adjustment

The original Gemini/tool-catalog/discovery/broker/integration order is replaced by an OpenRouter-first order:

| Previous step | New step |
|---|---|
| Step 6 Gemini adapter | Deferred |
| Step 7 tool catalog | New Step 8 |
| Step 8 model discovery | New Step 6, focused on OpenRouter |
| Step 9 credential broker | New Step 7, OpenRouter first consumer |
| Step 10 integration | New Step 9, OpenRouter runtime integration |

Step 4 and Step 5 implementations are preserved. Anthropic remains implemented but inactive.

### Step 6: OpenRouter provider profile and model catalog

This is the active provider-priority step. It uses the existing OpenAI-compatible adapter and does not add a vendor-specific adapter.

Files:

- `src/service/providers/openrouter.ts` for the non-secret OpenRouter profile and defaults,
- `src/service/providers/model-catalog.ts` for OpenRouter model discovery and capability mapping,
- tests for model discovery, unavailable discovery, unauthorized discovery, and model capability mapping.

Rules:

- OpenRouter remains the only active provider.
- The OpenAI-compatible adapter remains the transport for OpenRouter.
- Model and vendor selection happens through OpenRouter; no per-vendor adapter is required.
- No real provider call in PR CI; fake OpenRouter fixtures only.
- No credential broker yet; tests use an injected fake credential resolver.

### Step 7: Credential broker boundary

Files:

- `src/main/credential-broker.ts` or an authenticated parent-port broker,
- service-side broker client,
- tests with fake secrets and logs.

Rules:

- OpenRouter is the first consumer.
- Electron main remains the credential authority.
- The service holds a turn credential in memory only.
- No key in DB, events, logs, plans, or renderer.
- This step is the hard prerequisite before real OpenRouter turns from the Local Agent Service.

### Step 8: Tool descriptor normalization and in-memory catalog

Files:

- `src/service/tools/descriptor.ts`,
- `src/service/tools/catalog.ts`,
- tests.

No execution.

### Step 9: OpenRouter runtime integration and regression

- Provider flag off preserves legacy chat.
- Provider flag on exposes OpenRouter provider tests without planner or executor.
- OpenRouter profile and model catalog are wired through the existing registry/router.
- All Phase 1 tests pass.
- No schema or shared-contract regression unless approved.
- No Electron lifecycle change without separate approval.

### Deferred work

These are intentionally not scheduled in the active Phase 2 execution order:

- Gemini adapter (`src/service/providers/gemini.ts`),
- OpenAI direct integration,
- Anthropic direct integration (the adapter remains implemented but is not wired),
- other provider-specific adapters and provider-native session integrations.

## 16. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Provider schema drift | Adapter breakage | Conformance fixtures per wire format |
| Deferred adapter drift | Preserved Anthropic/OpenAI-compatible code becomes stale | Keep tests green, do not wire, revalidate when core application is complete |
| OpenRouter model metadata changes | Incorrect model capability assumptions | Discover through OpenRouter and fail closed when capabilities are unknown |
| OpenRouter outage or rate limit | Core application unavailable | Normalized errors, Retry-After, no hidden fallback, user-visible retry state |
| Tool-call delta semantics differ | Incorrect arguments | Normalize deltas and validate complete call |
| Secret leakage through provider errors | Critical | Redaction and fake-secret tests |
| Credential broker gap | Service cannot call providers securely | Approve broker before implementation |
| Streaming retry duplicates output | Duplicate text/tool calls | No retry after first emitted event |
| Usage absent or inconsistent | Wrong accounting | Nullable normalized usage, no inferred cost |
| Model discovery unavailable | Bad model selection | Configured model fallback with unknown capabilities |
| Fallback hidden inside adapter | Non-deterministic behavior | Router owns selection; no automatic fallback in Phase 2 |
| Legacy chat coupling | Regression | Keep `AIGatewayClient` untouched behind flag |
| Real keys in CI | Secret exposure | Fake servers and fake keys only |
| Event contract expansion | Shared contract change | Defer provider event persistence or approve extension |

## 17. Decisions requiring approval

1. **Contract location**: approve `src/shared/contracts/provider.ts` and `src/shared/contracts/tool.ts`.
2. **Credential broker**: approve main-owned short-lived parent-port broker (recommended).
3. **Adapter order**: OpenRouter through the OpenAI-compatible adapter is the only active priority. OpenAI direct, Anthropic direct, Gemini, and other provider-specific adapters are deferred until the core application is complete. The completed Anthropic adapter is preserved but not wired.
4. **Streaming semantics**: approve delta plus complete tool-call events.
5. **Tool catalog scope**: in-memory descriptor catalog only; no execution.
6. **Provider events**: do not persist provider events in Phase 2, or approve event contract extension.
7. **Fallback**: no automatic fallback in Phase 2; deterministic routing only.
8. **Feature flag**: `EMPLOYEE_AGENTS_AI_PROVIDERS=1`, default off.
9. **Timeouts**: 120s total, 30s stream idle, 15s connect.
10. **Retry**: 2 retries, 250/500 ms backoff, 2s cap, no retry after partial stream.
11. **Usage**: nullable normalized usage; no cost inference without pricing.
12. **Real provider evaluation**: nightly/manual only, never PR CI.
13. **Provider priority**: OpenRouter is the primary and only active provider. Additional adapters are deferred until core application completion.

## 18. File impact proposal

New, subject to approval:

```text
src/shared/contracts/provider.ts
src/shared/contracts/tool.ts
src/service/providers/registry.ts
src/service/providers/provider-config.ts
src/service/providers/provider-router.ts
src/service/providers/http-transport.ts
src/service/providers/stream-decoder.ts
src/service/providers/errors.ts
src/service/providers/redaction.ts
src/service/providers/openai-compatible.ts
src/service/providers/openrouter.ts
src/service/providers/anthropic.ts
src/service/providers/gemini.ts (deferred)
src/service/providers/fake-provider.ts
src/service/providers/model-catalog.ts
src/service/tools/descriptor.ts
src/service/tools/catalog.ts
src/main/credential-broker.ts
src/service/credentials/broker-client.ts
tests/service/providers/*
```

Modified, subject to approval:

```text
src/service/runtime/service-runtime.ts
src/service/api/server.ts only if provider test endpoints are needed
```

Must remain unchanged in Phase 2:

```text
src/shared/contracts/service.ts
src/service/db/migrations/*
src/service/runtime/run-engine.ts except future approved integration
src/main/agents/ai-gateway-client.ts legacy path
src/main/vault/vault-manager.ts behavior
src/renderer legacy chat
android/ios
```

## 19. Compatibility with Phase 1

- Provider abstraction is additive.
- No provider is called by Phase 1 run creation, bootstrap, pause, resume, or cancel.
- No schema migration is required.
- No provider events are persisted unless Bos approves event contract changes.
- The service process remains the execution authority for provider turns.
- Electron main remains the supervisor and credential authority.
- Legacy chat continues through the existing `AIGatewayClient` when the provider flag is off.

## 20. Required Step 7 security follow-ups

These are mandatory before an OpenRouter runtime can be exposed beyond tests.

1. **Scope vault credentials by category and service domain**
   - Operational vault credentials referenced by OpenRouter must be category `api_token`.
   - `serviceDomain` must match an OpenRouter domain. Missing or mismatched metadata fails closed.
   - The broker must not return a credential for another service.
   - Legacy OpenRouter gateway references remain provider-scoped and are allowed only when the gateway provider is OpenRouter.

2. **Timeout and cancellation in the main credential resolver**
   - Main broker must impose a resolver timeout.
   - Service cancellation must notify main by request id and abort the pending resolver.
   - A resolver that returns after timeout or cancellation must not send a late secret response.
   - Late responses are suppressed, not just ignored by the client.
   - Tests must cover timeout, client cancellation, late resolver completion, and secret redaction.

## 21. Step 8 and Step 9 combined execution gate

Step 8 and Step 9 may be combined only if all of these remain true:

- Step 8 is pure descriptor normalization and in-memory catalog work, with no tool execution and no network access.
- Step 9 composes the existing OpenRouter adapter, registry, router, model catalog, tool catalog, and credential broker; it does not add a planner, executor, scheduler, approval service, or UI.
- No new public provider turn endpoint is added without separate approval.
- Both Step 7 security follow-ups above are completed first.
- The provider feature flag remains default OFF.
- Legacy chat and `AIGatewayClient` remain unchanged.

If a public HTTP turn endpoint, renderer wiring, or run-engine integration is required, split Step 9 from Step 8 and review it separately.
