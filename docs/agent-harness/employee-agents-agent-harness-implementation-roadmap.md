# Employee Agents: Agent Harness Implementation Roadmap and Reconciliation

Status: authoritative design and documentation reconciliation. No implementation has started.
Date: 2026-11-05
Repository: `/Users/ivannofickadhanugraha/my-work/dev/employee-agents`

## 0. Authority and relationship to the other documents

This document is the authoritative source for:

- State machines and valid transitions.
- Event persistence and replay contracts.
- Sandbox and native-bridge boundaries.
- Approval binding and retry safety.
- Multi-agent isolation.
- Verification contracts.
- Mid-run instruction policy.
- Phase 0 and Phase 1 exit criteria.
- The implementation roadmap, dependencies, exclusions, acceptance criteria, and rollback strategy.

The other two documents are:

1. [employee-agents-universal-agent-harness.md](./employee-agents-universal-agent-harness.md): repository audit, capability matrix, target architecture, execution flows, and risk assessment.
2. [employee-agents-agent-harness-engine-design.md](./employee-agents-agent-harness-engine-design.md): deeper engine design for the ten core capabilities.

Where this document and either companion differ, this document wins. The companions retain their useful audit and design detail, but their diagrams and phase lists are not the implementation contract.

Evidence labels used here:

- **VERIFIED**: confirmed directly in repository source or by execution.
- **INFERRED**: follows from verified code but was not executed.
- **RECOMMENDATION**: proposed design decision.
- **UNKNOWN**: cannot be established from the repository today.

## 1. Reconciliation findings

The two companion documents were internally useful but not consistent enough to implement from. The following contradictions were found and corrected.

| ID | Finding | Correction | Authority |
|---|---|---|---|
| C1 | Run states were listed but transition owners and guards were missing. | Full transition tables now exist in Section 2. | This document |
| C2 | `interrupted`, `needs_verification`, `blocked`, and `superseded` appeared in examples but not in the formal state machines. | All four are defined as first-class states with transitions. | Section 2 |
| C3 | Step and tool-call states used `waiting_approval` without defining who moves the state. | Approval service owns the wait; executor owns resume or cancellation. | Section 2 |
| C4 | Plan revisions were described as diffs but plan states did not include a revision state. | Plan versions are explicit; the old version becomes `superseded`. | Section 2.5 |
| C5 | Event storage did not require a unique `(run_id, seq)` constraint. | Unique constraint, atomic state and event transaction, and commit-then-broadcast are mandatory. | Section 3 |
| C6 | Crash between database commit and client notification was undefined. | Clients reconnect and replay from the last acknowledged `seq`; events are not re-sent from memory. | Section 3.6 |
| C7 | "Sandbox" was treated as path validation, extension blocklist, and network allowlist. | Application-level checks are not an OS sandbox. The full isolation boundary is defined in Section 4. | Section 4 |
| C8 | The architecture diagram showed `BROWSERHOST --> NB`, a direct dependency between the service browser host and Electron native bridge. | BrowserHost calls a typed `NativeCapabilityClient`; only that client talks to Electron main over the bridge protocol. | Section 5 |
| C9 | Approval scopes were listed but not bound to user, run, tool call, arguments, expiry, or policy version. | Approval binding is mandatory; model text can never approve. | Section 6 |
| C10 | Timeout retry could duplicate a write. | A tool that times out after a possible side effect becomes `needs_verification`; no automatic retry. | Section 6.4 |
| C11 | Multi-agent isolation did not define path locks, lock expiry, or conflict resolution. | Per-agent workspace, path locks with ownership and expiry, and deterministic result order are required. | Section 7 |
| C12 | Verification allowed arbitrary `command_exit_zero` checks. | Verification uses an allowlisted test runner and structured contracts. The model cannot declare completion. | Section 8 |
| C13 | Mid-run instruction changes did not define behavior for running write or destructive tools. | A policy matrix now defines finish, stop, and renewed approval conditions. | Section 9 |
| C14 | Phase 2 introduced provider tool calling before a tool catalog existed, while Phase 3 introduced the tool registry. | Phase 2 defines `ToolDescriptor` and an in-memory catalog with execution disabled; Phase 3 adds policy, sandbox, approval, and real execution. | Section 12 |
| C15 | Browser tools appeared as "now" in one parity table and Phase 10 in the roadmap. | Read-only browser tools are Phase 3; interactive input and computer use are Phase 10. | Section 12 |
| C16 | Fake provider and E2E were sometimes Phase 0 and sometimes Phase 11. | Phase 0 establishes the fake provider, temp state, report, and smoke scenarios; every phase adds scenarios; Phase 11 is the full matrix and CI gate. | Section 12 |
| C17 | `interrupted` recovery was mentioned but not tied to side-effect safety. | Read-only steps may resume; write/destructive steps require verification or renewed approval. | Sections 2.2 and 3.7 |
| C18 | Native bridge lacked authentication, schemas, timeouts, cancellation, and audit. | The protocol is defined in Section 5. | Section 5 |

## 2. Authoritative state machines

Every transition below is owned by deterministic code. A model may propose a transition, but it cannot execute one.

### 2.1 Ownership

| Component | Owns |
|---|---|
| Run engine | Run state transitions, cancellation, pause, resume, recovery |
| Scheduler | Step readiness, leases, concurrency, deterministic ordering |
| Executor | Step attempts and step outcome |
| Tool executor | Tool-call state, policy checks, execution, retries |
| Approval service | Approval lifecycle and expiry |
| Plan repository | Plan versions and supersession |
| Verification engine | Verification result and final completion eligibility |

### 2.2 Run states

States: `queued`, `planning`, `running`, `waiting_approval`, `paused`, `verifying`, `completed`, `failed`, `cancelled`, `interrupted`.

| From | To | Owner | Guard | Event | Recovery |
|---|---|---|---|---|---|
| queued | planning | Run engine | Run persisted and policy valid | `run.planning_started` | Resume planning |
| planning | running | Run engine | Plan validated | `run.started` | Resume execution |
| planning | failed | Run engine | Plan invalid after one repair | `run.failed` | Terminal |
| planning | paused | Run engine | User pause or provider unavailable | `run.paused` | Resume planning |
| running | waiting_approval | Run engine | A step requests approval | `approval.requested` | Wait for user or expiry |
| waiting_approval | running | Run engine | Approval granted | `approval.approved` | Resume step |
| waiting_approval | cancelled | Run engine | User cancels or approval expires and policy blocks | `run.cancelled` | Terminal |
| running | paused | Run engine | User pause or provider unavailable | `run.paused` | Resume from last completed step |
| paused | running | Run engine | User resume and budget remains | `run.resumed` | Resume ready steps |
| paused | cancelled | Run engine | User cancels a paused run | `run.cancelled` | Terminal |
| running | verifying | Run engine | All required steps completed | `verification.started` | Run verification |
| verifying | completed | Verification engine | All deterministic checks pass and no blocking judge failure | `run.completed` | Terminal |
| verifying | running | Run engine | Verification failed and plan revision adds work | `plan.revised` | Resume execution |
| verifying | failed | Verification engine | Verification failed and no revision is possible | `run.failed` | Terminal |
| running | failed | Run engine | Non-recoverable step failure | `run.failed` | Terminal |
| running | cancelled | Run engine | User cancellation | `run.cancelled` | Terminal |
| any non-terminal | interrupted | Recovery manager | Service crash or lease loss | `run.interrupted` | Rebuild from events |
| interrupted | running | Recovery manager | Safe steps only, policy re-checked | `run.recovered` | Resume |
| interrupted | failed | Recovery manager | Unsafe side effect cannot be verified | `run.failed` | Terminal |

Rules:

- `completed` requires a verification record.
- `failed` is terminal.
- `cancelled` is terminal.
- `paused` and `interrupted` are recoverable.
- `waiting_approval` is a run-level reflection of a step-level approval; it never grants approval.
- A paused run may be cancelled directly. This emits one `run.cancelled` event and satisfies the Phase 1 lifecycle requirement to create, pause, resume, and cancel a run.
- `plan.validated` is the guard that permits `planning -> running`; the run transition persists `run.started` as its single domain event. The plan validation event is not reused.

### 2.3 Step states

States: `pending`, `ready`, `running`, `waiting_approval`, `retrying`, `blocked`, `needs_verification`, `completed`, `failed`, `cancelled`, `interrupted`, `superseded`.

| From | To | Owner | Guard | Event |
|---|---|---|---|---|
| pending | ready | Scheduler | Dependencies completed and policy valid | `step.ready` |
| ready | running | Scheduler | Lease acquired, budget available | `step.started` |
| running | waiting_approval | Executor | Tool or action needs approval | `step.waiting_approval` |
| waiting_approval | running | Executor | Approval granted and not expired | `step.approval_granted` |
| waiting_approval | blocked | Executor | Approval denied or expired | `step.blocked` |
| waiting_approval | cancelled | Executor | User cancels | `step.cancelled` |
| running | completed | Executor | Tool or model result satisfies step contract | `step.completed` |
| running | failed | Executor | Non-retryable error | `step.failed` |
| running | retrying | Executor | Retryable error and attempts remain | `step.retrying` |
| retrying | running | Executor | Backoff elapsed | `step.retry_started` |
| retrying | failed | Executor | Attempts exhausted | `step.failed` |
| running | needs_verification | Executor | Timeout after possible side effect | `step.needs_verification` |
| needs_verification | completed | Verification engine | Evidence confirms the side effect | `step.verified` |
| needs_verification | failed | Verification engine | Evidence shows failure or duplicate risk | `step.failed` |
| running | interrupted | Recovery manager | Crash or lease loss | `step.interrupted` |
| interrupted | ready | Recovery manager | Read-only or idempotent, policy re-checked | `step.recovered` |
| interrupted | needs_verification | Recovery manager | Write or destructive, unknown outcome | `step.needs_verification` |
| any non-terminal | superseded | Plan revision engine | New plan version invalidates the step | `step.superseded` |
| pending | cancelled | Scheduler | Run cancelled before start | `step.cancelled` |

Rules:

- A step cannot go from `failed` to `completed` without an explicit retry or verification path.
- `blocked` requires user or plan action. In Phase 1 its only exit is `superseded` through the "any non-terminal -> superseded" rule. There is no `blocked -> ready` or `blocked -> cancelled` transition; the approval and tool phases must define the unblock contract before adding one.
- `superseded` preserves history and artifacts; it is not deletion.
- `needs_verification` is not a retry state.

### 2.4 Tool-call states

States: `requested`, `policy_check`, `waiting_approval`, `running`, `completed`, `failed`, `needs_verification`, `denied`, `cancelled`.

| From | To | Owner | Guard | Event |
|---|---|---|---|---|
| requested | policy_check | Tool executor | Schema valid | `tool.requested` |
| policy_check | running | Tool executor | Policy allow | `tool.started` |
| policy_check | waiting_approval | Tool executor | Policy ask | `tool.approval_required` |
| policy_check | denied | Tool executor | Policy deny | `tool.denied` |
| waiting_approval | running | Tool executor | Approval valid and unexpired | `tool.approved` |
| waiting_approval | cancelled | Tool executor | Approval expired or cancelled | `tool.cancelled` |
| waiting_approval | denied | Tool executor | User denied | `tool.denied` |
| running | completed | Tool executor | Result received | `tool.completed` |
| running | failed | Tool executor | Known failure | `tool.failed` |
| running | needs_verification | Tool executor | Timeout after possible side effect | `tool.needs_verification` |
| running | cancelled | Tool executor | Cancellation acknowledged | `tool.cancelled` |
| needs_verification | completed | Verification engine | Evidence confirms result | `tool.verified` |
| needs_verification | failed | Verification engine | Evidence shows failure | `tool.failed` |

Rules:

- No automatic retry after `needs_verification`.
- No tool call may run without a policy check.
- `denied` and `cancelled` are terminal for that call.
- A new attempt is a new tool-call row with a new idempotency key or an explicit retry intent.

### 2.5 Plan states

States: `draft`, `validated`, `active`, `superseded`, `rejected`.

| From | To | Owner | Guard | Event |
|---|---|---|---|---|
| draft | validated | Plan validator | Schema, references, cycles, budget pass | `plan.validated` |
| draft | rejected | Plan validator | Invalid after one repair | `plan.rejected` |
| validated | active | Run engine | Run starts execution | `plan.activated` |
| active | superseded | Plan revision engine | New version applied | `plan.revised` |
| validated | superseded | Plan revision engine | New version applied before execution | `plan.revised` |
| rejected | draft | Planner | User or system retries with new constraints | `plan.retry` |

Rules:

- Only one plan per run is `active`.
- The previous active plan becomes `superseded`; it is never deleted.
- A revision increments `plans.version`.
- Completed steps are preserved.

### 2.6 Approval states

States: `pending`, `approved`, `denied`, `expired`, `cancelled`.

| From | To | Owner | Guard | Event |
|---|---|---|---|---|
| pending | approved | Approval service | Authenticated user, binding valid, not expired | `approval.approved` |
| pending | denied | Approval service | Authenticated user | `approval.denied` |
| pending | expired | Approval service | TTL elapsed | `approval.expired` |
| pending | cancelled | Approval service | Run cancelled or tool no longer needed | `approval.cancelled` |

Rules:

- Approval is bound to `user_id`, `run_id`, `tool_call_id`, `arguments_hash`, `scope`, `expires_at`, and `policy_version`.
- An approval for one tool call or argument hash cannot authorize another.
- Model-generated text is never an approval.

## 3. Authoritative event contract

### 3.1 Storage

```sql
events(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  seq INTEGER NOT NULL,
  type TEXT NOT NULL,
  payload_json TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  UNIQUE(run_id, seq)
);
```

Rules:

- Append-only. No update or delete in normal operation.
- `seq` is allocated per run inside the same transaction as the state change.
- The state row and the event row commit together.
- The event payload is redacted before persistence.
- Event retention is a separate archival policy; it never changes ordering.

### 3.2 Atomic state and event write

Every transition does:

1. Validate the transition and guard.
2. Begin transaction.
3. Update the state row with a compare-and-set on the previous state and version.
4. Insert the event with the next `seq`.
5. Commit.
6. Broadcast to subscribers.
7. Update the in-memory projection.

If the transaction fails, the state and event both roll back.

### 3.3 Broadcasting

- Broadcast only after a successful commit.
- The broadcast payload is the persisted event, not an in-memory object that might differ.
- Clients receive `seq` and must process events in order.
- A slow client must not block the writer. Use a bounded per-client queue and disconnect a client that cannot keep up.

### 3.4 Reconnection and replay

- Client stores the last acknowledged `seq`.
- On reconnect, client calls `GET /v1/runs/:id/events?after=<seq>`.
- The service returns events in ascending `seq` order.
- The client applies them idempotently by `event_id` and `seq`.
- If the client has no `seq`, it requests a full snapshot and then events after the snapshot `seq`.

### 3.5 Crash between commit and notification

- The event is already durable.
- The client never received the notification.
- On reconnect, the client replays from its last `seq` and receives the missing event.
- The service does not keep an in-memory "unsent" log as the source of truth.

### 3.6 Recovery and side effects

- Recovery reads the event log and state tables.
- A step that was `running` becomes `interrupted`.
- Read-only and idempotent steps may be retried after policy re-check.
- Write and destructive steps become `needs_verification`.
- No external side effect is replayed automatically without evidence or renewed approval.

## 4. Sandbox and isolation

### 4.1 Three different layers

| Layer | What it does | What it does not do |
|---|---|---|
| Application-level permission checks | Tool policy, workspace roots, path validation, extension blocklist, argument schema | It is not an OS security boundary. A bug in the service can bypass it. |
| OS-level sandbox | Process isolation, filesystem confinement, network restrictions, resource limits | It is platform-specific and may not cover every native capability. |
| Electron native capabilities | File dialogs, notifications, WebContentsView, OS permissions | They are not a general-purpose tool sandbox. They must be explicit and audited. |

### 4.2 Required isolation boundaries

**Filesystem**

- A per-run workspace root and a per-agent workspace root.
- Resolve paths with `realpath`; reject symlinks that escape the root.
- Reject `..` after canonicalization, not only lexically.
- Deny writes outside the run workspace and the approved shared artifact directory.
- Use a deny-by-default extension and MIME policy for executable content.
- Separate read-only, write, and shared-directory capabilities.

**Process execution**

- No shell tool in the first release.
- If a process tool is added, use an allowlisted executable, no shell interpolation, a fixed working directory, a clean environment, a timeout, and a process-group kill.
- Record the exact command, args, cwd, environment hash, exit code, and output hash.

**Environment variables**

- Do not inherit the full parent environment.
- Allowlist variables required for the tool.
- Never pass provider keys, vault secrets, or user tokens to arbitrary tools.
- Redact values in logs and traces.

**Network egress**

- Deny by default for tools that do not need network.
- For allowed network tools, use a host allowlist and block private, loopback, link-local, and metadata addresses unless explicitly permitted.
- Strip credentials from URLs and errors.
- Apply timeouts and response-size limits.
- Prevent DNS rebinding and redirect escapes.

**Resource limits**

- Per-tool timeout, output-size cap, memory cap where the platform supports it, and max concurrency.
- Per-run budget: steps, tool calls, tokens, wall time, cost.
- Kill the process group on timeout.

**Symlinks and path traversal**

- Canonicalize with `realpath`.
- Reject symlinks that resolve outside the workspace.
- Reject paths that change after validation.
- Use file descriptors or handles where possible.

**Temporary files**

- Use a per-run temporary directory.
- Clean up on completion, cancellation, and crash recovery.
- Never place temporary files in the user's home or the production `.data` directory.

**Native capabilities**

- Only through the typed bridge in Section 5.
- Each capability has its own permission policy.
- No generic `eval`, `exec`, or arbitrary IPC passthrough.

### 4.3 Platform limitations

- **macOS**: App Sandbox and Seatbelt profiles are available but require signing and entitlement decisions. A sandboxed helper may not access every user-selected path without security-scoped bookmarks.
- **Windows**: AppContainer and Job Objects provide isolation but require a separate helper and packaging work.
- **Linux**: namespaces, cgroups, and seccomp are available but vary by distribution and container environment.
- **Electron renderer**: `sandbox: true` is constrained by the preload bundle. The current preload compatibility is **UNKNOWN**; Phase 0 must test it before claiming it as a security boundary.

If a platform cannot provide the required isolation, document the limitation and keep the capability disabled or require explicit user approval per call.

## 5. Native bridge protocol

The Local Agent Service must not import Electron. The bridge is a typed, authenticated request/response protocol.

### 5.1 Transport

Recommended: a dedicated loopback WebSocket or a child-process JSON-RPC channel with a per-process random token. The service is started by Electron main and receives the bridge endpoint and token through its environment.

The bridge is separate from the public client API. Mobile clients cannot call native capabilities directly.

### 5.2 Request schema

```json
{
  "request_id": "uuid",
  "operation": "dialog.open_file",
  "arguments": {},
  "timeout_ms": 30000,
  "run_id": "uuid",
  "step_id": "uuid",
  "actor": "service"
}
```

### 5.3 Response schema

```json
{
  "request_id": "uuid",
  "status": "ok|denied|timeout|cancelled|error",
  "result": {},
  "error": {
    "code": "string",
    "message": "string",
    "retryable": false
  }
}
```

### 5.4 Allowed operations

- `dialog.open_file`
- `dialog.save_file`
- `shell.open_external`
- `shell.show_item_in_folder`
- `notification.show`
- `os.permission_status`
- `os.request_permission`
- `browser_view.attach`
- `browser_view.navigate`
- `browser_view.set_bounds`
- `browser_view.screenshot`
- `browser_view.close`

Operations that are not on this list are rejected. There is no generic IPC passthrough.

### 5.5 Authentication and permission checks

- The bridge token is generated at service start and rotated on restart.
- Electron main validates the token, the request schema, the operation allowlist, the sender process, and the permission policy.
- The service cannot request a native capability that the current run policy does not allow.
- User approval is required for operations that expose private data or control the desktop.

### 5.6 Timeouts, cancellation, and errors

- Every request has a timeout.
- The service can cancel a request by `request_id`.
- Electron main returns `cancelled` if the user cancels a dialog or a browser operation.
- Errors use stable codes; raw OS errors are redacted.
- Every request and response is audited.

### 5.7 BrowserHost boundary

`BrowserHost` runs in the service. It does not call Electron main directly. It calls a `NativeCapabilityClient` that implements the bridge. Only that client talks to Electron main. The desktop UI `WebContentsView` is a native capability, not the agent's general browser runtime.

## 6. Tool approval and retry

### 6.1 Approval binding

An approval record must contain:

- `approval_id`
- `user_id`
- `run_id`
- `step_id`
- `tool_call_id`
- `tool_name`
- `arguments_hash`
- `scope`: `once`, `run`, `agent`
- `policy_version`
- `created_at`
- `expires_at`
- `status`
- `responder`

An approval is valid only when all of these match. A model message, a quoted message, or a copied token is never an approval.

### 6.2 Scope

- `once`: this tool call only.
- `run`: this tool and this run, within the policy version.
- `agent`: this tool and this agent, until revoked or policy changes.

Scope does not cross runs. Scope does not cross policy versions.

### 6.3 Expiry

- Every approval has a short TTL.
- Expired approvals become `expired`.
- The step moves to `blocked` or requires a new approval.

### 6.4 Timeout after a possible side effect

If a tool times out and the tool is not idempotent, or the runtime cannot prove that no side effect occurred:

1. Mark the tool call `needs_verification`.
2. Do not retry automatically.
3. Run an allowlisted verification check or ask the user to confirm the external state.
4. Only then mark the call completed or failed.

This rule prevents duplicate writes, duplicate messages, and duplicate purchases.

## 7. Multi-agent isolation

### 7.1 Workspace

- Each agent has a persistent workspace root.
- Each run has a run workspace root.
- Shared artifacts live in a run-scoped shared directory with explicit grants.
- Agents cannot write to another agent's workspace without an explicit shared grant.

### 7.2 Read and write permissions

- Read: own workspace, run shared artifacts, approved read-only mounts.
- Write: own workspace and approved run shared artifacts.
- No write to production `.data`, the user's home, or another agent's private workspace.

### 7.3 Path locks

- A write step acquires a lock for each path it will modify.
- Lock record: `lock_id`, `run_id`, `step_id`, `path_hash`, `owner`, `acquired_at`, `expires_at`.
- Locks are exclusive for write and shared for read.
- Lock expiry is short and renewed by heartbeat.
- A stale lock can be reclaimed only after ownership verification.

### 7.4 Conflict resolution

- If two steps want the same write path, the scheduler serializes them.
- If a conflict is detected after work started, the second step is blocked and a plan revision is required.
- The result aggregator never silently merges conflicting writes.

### 7.5 Parallel limits and ordering

- Per-run concurrency cap.
- Per-provider concurrency cap.
- Deterministic result order by step `seq`, then completion time, then result id.
- Event order is authoritative for the UI and trace.

## 8. Verification contracts

### 8.1 No arbitrary model-generated shell

Verification commands are not free-form shell strings from the model. The plan references a verification contract by id.

```json
{
  "id": "tests.unit",
  "kind": "test_runner",
  "runner": "npm_test",
  "scope": "changed_files",
  "timeout_ms": 300000
}
```

Allowed verification kinds:

- `file_exists`
- `file_hash`
- `file_content_matches`
- `json_schema_valid`
- `test_runner` with an allowlisted runner id
- `http_status` with an allowlisted host
- `artifact_exists`
- `judge` for subjective criteria only

### 8.2 Allowlisted test runner

- Runner ids map to fixed commands in code.
- No user or model input is interpolated into a shell.
- The runner records command, args, cwd, exit code, duration, stdout hash, and stderr hash.
- The runner has a timeout and output cap.

### 8.3 Completion authority

Only the verification engine can move a run from `verifying` to `completed`. A model can propose that the work is done; it cannot set the state.

## 9. Mid-run instruction change policy

| Operation in progress | New instruction arrives | Behavior |
|---|---|---|
| Read-only tool | Any | Let it finish; keep the result. |
| Idempotent network read | Any | Let it finish if it has a timeout and no side effect. |
| Write tool, before commit | Any | Stop before commit; mark `superseded` or require a new step. |
| Write tool, after commit | Any | Keep the artifact; mark it `superseded` if the new instruction invalidates it; add a new step. |
| Destructive tool, before execution | Any | Cancel; require a new approval for the new plan. |
| Destructive tool, running | Any | Do not kill blindly; wait for a safe boundary or mark `needs_verification`. |
| External network write | Any | Stop before the write if possible; otherwise verify the external state. |
| Pending approval | Any | Cancel or expire the approval; do not reuse it for the revised plan. |
| Completed artifact | Any | Preserve it; mark `superseded` only if invalidated; never delete silently. |

Rules:

- New steps stop becoming ready at the revision barrier.
- The planner receives completed-step facts and the new instruction.
- The plan revision is a diff, not a reset.
- Renewed approval is required for any new destructive action.

## 10. Phase 0: safety and testing foundation

Phase 0 is not complete when files exist. It is complete only when the following findings have evidence, tests, and a passing exit gate.

| Finding | Evidence | Proposed change | Regression risk | Test |
|---|---|---|---|---|
| Electron sandbox disabled | `src/main/index.ts:423` `sandbox:false` | Evaluate `sandbox:true` with the existing preload; if incompatible, document the exception and compensate with context isolation, no Node integration, CSP, and navigation restrictions | Preload may rely on Node APIs; browser features may break | Launch app; preload loads; all IPC works; no Node in renderer |
| IPC sender not validated | All handlers ignore `_event`, `src/main/index.ts:33-409` | Validate `senderFrame`, main window identity, and payload schema per handler | Legitimate renderer frames may be rejected | Allowed sender passes; unknown frame rejected; payload schema tests |
| Navigation/permission restrictions missing | No `will-navigate`, permission handler, or scheme allowlist | Add navigation allowlist, permission request handler, and scheme allowlist for `shell.openExternal` | External links and browser views may break | Allowed URL opens; denied URL blocked; permission prompt tested |
| Dev API and proxy exposed | `vite.config.ts:64-67`, `:465`; no auth, CORS `*`, LAN host | Bind to loopback by default; require token for state-changing routes; disable or allowlist `/api/proxy`; LAN mode behind explicit env flag | Mobile dev pairing and browser proxy workflows break | Loopback works; LAN mode explicit; unauthenticated state change rejected; proxy blocked |
| Vault fallback key hardcoded | `vault-manager.ts:40` | Remove fallback; use OS keychain; fail closed or require passphrase; migrate legacy ciphertext | Existing vaults may be unreadable | Legacy vault migrates; new vault uses OS key; corrupt vault fails closed |
| Secret redaction unused | `vault-manager.ts:185-194` | Wire redaction into logs, errors, traces, and provider errors | Over-redaction may hide useful diagnostics | Secret fixtures redacted in all sinks |
| Markdown XSS | `markdown.ts:50-53`, `message-bubble.tsx:286` | Add sanitizer and CSP; test event handlers, `javascript:` URLs, SVG, and HTML injection | Rendering may change | XSS fixtures blocked; normal markdown still renders |
| Mobile pairing not validated | `pairing-gate-helper.ts:16-88`; server never validates token | Server-issued short-lived pairing code, device identity, signed token, expiry, revocation; feature flag | Existing pairing flow changes | Pairing success, expiry, replay, revocation, wrong device |
| Tests share real `.data` | `db.ts:12`, `vault-manager.ts:30`, `file-manager.ts:29` | `EMPLOYEE_AGENTS_DATA_DIR` override, per-test temp root, cleanup | Tests may rely on current paths | No test writes real `.data`; parallel tests isolated |
| No fake provider | No test imports `AIGatewayClient` | Local fake OpenAI/Anthropic/Gemini server with scripted responses, tool calls, timeouts, 401/429, corrupt bodies | None | Offline smoke test; no network; deterministic |
| No temp DB/FS fixtures | Tests use `.data/test-*` | Fixture factory for temp DB, vault, workspace, channels, agents, messages | Test rewrite effort | Fixtures seed and clean up; parallel safe |
| No CI | No CI config | Pipeline: install, typecheck, unit, shell, harness smoke, build; no secrets | Build time; pre-existing type errors | CI green; artifacts uploaded |

### 10.1 Phase 0 exit criteria

1. A CI pipeline runs on every change.
2. `npm test` passes, including the shell suite.
3. The new harness smoke test passes offline with no API key.
4. Tests do not write to the production `.data` directory.
5. IPC sender rejection test passes.
6. Markdown XSS fixtures are blocked.
7. Secret redaction tests pass.
8. Vault legacy migration test passes, or the migration plan is documented and tested in a branch.
9. Dev API state-changing routes require auth in LAN mode.
10. The `sandbox:true` experiment is resolved: either enabled with a passing preload test or documented as an accepted exception with compensating controls.
11. The fake provider supports success, tool call, timeout, 401, 429, and corrupt response.
12. A JSON report is written for the harness smoke test.
13. No application behavior regression is accepted without a documented reason.

If the current repository has pre-existing TypeScript errors, Phase 0 must either fix them or establish a reviewed baseline. A typecheck gate that fails on unchanged code is not acceptable.

## 11. Phase 1: minimum Local Agent Service contracts

Phase 1 is intentionally small. It does not plan, execute tools, call models, or serve mobile. It proves that the service can own state safely.

### 11.1 Service lifecycle

- Electron main starts the service as a child process.
- The service receives a data directory, a loopback port, a local token, and a process nonce.
- The service writes a readiness line or health endpoint.
- Electron main restarts the service on unexpected exit with backoff.
- A single-instance lock prevents two services from writing the same database.

### 11.2 Service authentication

- Local token for desktop clients through Electron main.
- No mobile access in Phase 1.
- State-changing routes reject requests without the token.
- The token is never logged.

### 11.3 Minimum contracts

```ts
interface Run {
  id: string;
  goal: string;
  status: RunStatus;
  currentPlanId: string | null;
  cancelRequested: boolean;
  createdAt: number;
  startedAt: number | null;
  completedAt: number | null;
}

interface Plan {
  id: string;
  runId: string;
  version: number;
  status: PlanStatus;
  plan: PlanDocument;
  createdAt: number;
}

interface RunStep {
  id: string;
  runId: string;
  planId: string;
  seq: number;
  title: string;
  kind: StepKind;
  status: StepStatus;
  dependsOn: string[];
  createdAt: number;
}

interface Event {
  id: string;
  runId: string;
  seq: number;
  type: string;
  payload: unknown;
  createdAt: number;
}
```

### 11.4 State machine

- Implement the authoritative transitions in Section 2 for Run, Plan, and Step.
- ToolCall and Approval tables may be created but must remain unused in Phase 1.
- Invalid transitions return a typed error and write a rejected-transition event.

### 11.5 SQLite migrations

- `PRAGMA user_version`.
- Numbered, additive migrations.
- `UNIQUE(run_id, seq)` on `events`.
- Foreign keys enabled for new tables.
- WAL mode.
- A migration fails closed and leaves the old database readable.

### 11.6 Single writer

- Only the service writes the execution database.
- Electron main and the renderer never write execution tables.
- The service uses short transactions and a write queue.
- Reads may use a separate connection.

### 11.7 Client API

Minimum routes:

- `GET /v1/health`
- `POST /v1/runs`
- `GET /v1/runs/:id`
- `GET /v1/runs/:id/events?after=seq`
- `POST /v1/runs/:id/pause`
- `POST /v1/runs/:id/resume`
- `POST /v1/runs/:id/cancel`

WebSocket events: broadcast the persisted domain event itself, for example `run.created`, `run.started`, `plan.created`, `step.started`. Do not emit a separate `state_changed` or `event.appended` duplicate.

### 11.8 Process supervision and crash recovery

- Electron main does not treat a child exit as a successful stop.
- The service writes a heartbeat.
- On restart, the service reads incomplete runs, marks running steps `interrupted`, and emits recovery events.
- Read-only steps may resume; write steps become `needs_verification`.

### 11.9 Phase 1 exit criteria

1. Service starts, health check returns ready, and stop is graceful.
2. Service restart preserves run and event state.
3. A run can be created, paused, resumed, and cancelled.
4. Every state transition writes exactly one event with a unique `(run_id, seq)`.
5. A crash during a run produces `interrupted` state on restart, not a silent success.
6. Legacy chat still works with the feature flag off.
7. No tool execution, model call, planner, or mobile access exists in Phase 1.
8. The API rejects unauthenticated state changes.

## 12. Authoritative implementation roadmap

Each phase has one objective, explicit dependencies, scope, exclusions, deliverables, security requirements, tests, acceptance criteria, and rollback. A phase is not complete because files exist.

### Phase 0: Safety and harness foundation

- **Objective**: establish a safe, isolated, testable baseline.
- **Dependencies**: none.
- **Scope**: security remediation, test isolation, fake provider, temp fixtures, JSON report, CI.
- **Exclusions**: no agent runtime, no planner, no tool execution, no mobile changes.
- **Deliverables**: `tests/harness/`, `scripts/harness/`, `src/main/ipc/validate-sender.ts`, sanitizer, redaction wiring, CI pipeline, security regression tests.
- **Security**: fix the findings in Section 10; no shell tool; no real keys in CI.
- **Tests**: unit, security fixtures, fake provider, temp-state isolation, CI.
- **Acceptance**: Section 10.1 exit criteria.
- **Rollback**: per-commit revert; no destructive schema change.

### Phase 1: Local Agent Service and execution state

- **Objective**: create the execution authority and durable run state.
- **Dependencies**: Phase 0.
- **Scope**: service lifecycle, auth, Run/Plan/RunStep/Event, SQLite migrations, event replay, recovery, health.
- **Exclusions**: no model calls, no tools, no planner, no mobile.
- **Deliverables**: `src/service/main.ts`, `src/service/api/server.ts`, `src/service/db/migrations/`, `src/service/runtime/run-engine.ts`, `src/main/service-supervisor.ts`, `src/shared/contracts/service.ts`.
- **Security**: loopback only, token auth, single writer, redacted errors.
- **Tests**: lifecycle, restart, state machine, event uniqueness, recovery, unauthenticated rejection.
- **Acceptance**: Section 11.9 exit criteria.
- **Rollback**: feature flag off; service stopped; legacy path unchanged.

### Phase 2: Provider abstraction and tool-calling contract

- **Objective**: make model turns support provider-neutral tool calls, streaming, usage, and cancellation.
- **Dependencies**: Phase 1.
- **Provider priority**: OpenRouter is the primary and only active provider for the core-application phase. It is accessed through the existing OpenAI-compatible adapter, so model/vendor choice inside OpenRouter does not require a separate adapter per provider.
- **Deferred providers**: OpenAI direct, Anthropic direct, Gemini, and other provider-specific adapters are deferred until the core application is complete. Existing Anthropic and OpenAI-compatible implementations are preserved, not removed, and not wired into the active runtime.
- **Scope**: `ProviderAdapter`, normalized events, HTTP adapters, `ToolDescriptor` schema, in-memory tool catalog, tool-call parsing, fake provider, OpenRouter profile and model catalog.
- **Exclusions**: no real tool execution, no approval UI, no planner; no new non-OpenRouter adapter integration.
- **Deliverables**: `src/service/providers/`, `src/shared/contracts/tool.ts`, fake provider, provider conformance tests, OpenRouter profile/model catalog.
- **Security**: keys stay in service/vault; provider errors redacted; no tool execution yet.
- **Tests**: text, tool call, streaming, timeout, 429, cancel, schema normalization, OpenRouter model discovery.
- **Acceptance**: scripted tool-call responses parse correctly; no tool executes; legacy chat unaffected; OpenRouter is the only active provider.
- **Rollback**: disable provider adapters; legacy `AIGatewayClient` remains.

### Phase 3: Tool registry, sandbox, consent, and read-only browser

- **Objective**: execute safe tools with policy and approval.
- **Dependencies**: Phase 2.
- **Scope**: full registry, filesystem read/write with workspace boundaries, DB read-only, media deck, read-only browser tools (navigate/extract/screenshot), approval service, path locks, audit.
- **Exclusions**: interactive browser input, computer use, CLI/ACP.
- **Deliverables**: `src/service/tools/`, `src/service/browser/host.ts`, `src/service/tools/approval.ts`, approval UI, native bridge client.
- **Security**: Section 4 and 6; write/network require approval; no shell.
- **Tests**: path traversal, symlink escape, extension blocklist, approval binding/expiry, timeout, needs_verification, read-only browser isolation.
- **Acceptance**: no write outside workspace; no approval bypass; read-only browser works; every tool has schema, risk, timeout, test.
- **Rollback**: disable tool registry; chat unaffected.

### Phase 4: Context engine, intent, and planner

- **Objective**: turn arbitrary instructions into a typed, validated plan.
- **Dependencies**: Phase 1 and Phase 2.
- **Scope**: context budget, pinned state, summaries, retrieval, attachments, intent router, plan schema, validator, revision scaffold.
- **Exclusions**: no execution of planned steps, no multi-agent execution.
- **Deliverables**: `src/service/context/`, `src/service/intent/`, `src/service/planner/`, `src/shared/contracts/plan.ts`.
- **Security**: prompt injection defenses, redaction, untrusted content delimiters.
- **Tests**: chat vs task, ambiguity, plan validation, cycle detection, budget overflow, attachment context.
- **Acceptance**: valid plans; invalid plans rejected; clarification for blocking ambiguity; no model-declared completion.
- **Rollback**: planner off; legacy chat.

### Phase 5: Executor, orchestration, and monitoring

- **Objective**: execute plans with sequential and parallel steps, structured delegation, and events.
- **Dependencies**: Phase 3 and Phase 4.
- **Scope**: run/step state machines, scheduler, concurrency limits, leases, structured assignments, result aggregation, cancellation, pause/resume, timeline events.
- **Exclusions**: verification, replanning, mobile.
- **Deliverables**: `src/service/runtime/executor.ts`, `scheduler.ts`, `state-machine.ts`, `cancellation.ts`, `trace.ts`.
- **Security**: policy re-check before every tool call; per-agent workspace; path locks.
- **Tests**: parallel, sequential, dependency, cancellation, pause/resume, member failure, deterministic ordering.
- **Acceptance**: every transition persisted; cancellation works; no duplicate side effects; leader receives member results.
- **Rollback**: executor off; Task mode off.

### Phase 6: Verification, replanning, and recovery

- **Objective**: prove completion and recover safely.
- **Dependencies**: Phase 5.
- **Scope**: deterministic verification contracts, allowlisted test runner, optional judge, plan revisions, crash recovery, needs_verification.
- **Exclusions**: no arbitrary model shell; no automatic destructive replay.
- **Deliverables**: `src/service/verification/`, `src/service/planner/revision.ts`, `src/service/runtime/recovery.ts`.
- **Security**: allowlisted runners; evidence hashes; no model completion authority.
- **Tests**: pass/fail checks, revision, restart recovery, interrupted steps, no destructive replay, evidence integrity.
- **Acceptance**: no run completes without evidence; recovery marks interrupted steps; unsafe side effects require verification.
- **Rollback**: verification off; runs require manual approval.

### Phase 7: Desktop client integration

- **Objective**: expose runs, plans, approvals, and traces in the desktop UI.
- **Dependencies**: Phase 1-6.
- **Scope**: service client through preload, task mode, plan view, timeline, approval cards, cancel/pause, artifacts, trace.
- **Exclusions**: mobile.
- **Deliverables**: `src/renderer/src/services/agent-service-client.ts`, run store, run components.
- **Security**: renderer never sees the service token; all commands through main; no direct native calls.
- **Tests**: create task, approve/deny, cancel, refresh/resume, trace, feature flag off.
- **Acceptance**: desktop E2E with fake provider; legacy chat unaffected when flag off.
- **Rollback**: flag off.

### Phase 8: Mobile client integration

- **Objective**: make mobile an authenticated thin client.
- **Dependencies**: Phase 1 and Phase 7.
- **Scope**: server-validated pairing, device tokens, HTTP/WS reconnect, run view, approvals, cancel.
- **Exclusions**: no tools, keys, or runtime on device.
- **Deliverables**: `src/service/api/pairing.ts`, device auth, mobile service client, mobile run components.
- **Security**: token expiry, revocation, device identity, no secrets on device.
- **Tests**: pairing success/failure, expired token, reconnect, approval, cancel.
- **Acceptance**: iOS simulator and Android emulator E2E.
- **Rollback**: mobile stays on legacy path.

### Phase 9: CLI and ACP providers

- **Objective**: add provider runtime parity.
- **Dependencies**: Phase 2 and Phase 6.
- **Scope**: CLI runtime manager, ACP transport, session binding, model catalog, conformance tests.
- **Exclusions**: no computer use, no remote/team.
- **Deliverables**: `src/service/providers/cli/`, `src/service/providers/acp/`, `provider_sessions` migrations.
- **Security**: process isolation, env allowlist, signed binaries, no secret leakage.
- **Tests**: fake ACP turn, session resume, model discovery, sign-in required, crash, cancel.
- **Acceptance**: at least one CLI and one ACP adapter pass conformance.
- **Rollback**: adapters off; HTTP providers remain.

### Phase 10: Interactive browser and computer use

- **Objective**: add interactive browser input and optional OS control.
- **Dependencies**: Phase 3 and Phase 9.
- **Scope**: click/type/wait, browser session isolation, computer use helper, consent.
- **Exclusions**: remote/team, accounts, marketplace.
- **Deliverables**: interactive browser tools, computer-use helper, native bridge operations.
- **Security**: per-call consent, profile isolation, screenshot redaction, platform limitations.
- **Tests**: click/type, session isolation, no bridge access, consent, blocked page.
- **Acceptance**: interactive tools stable; computer use disabled by default.
- **Rollback**: disable interactive tools; read-only browser remains.

### Phase 11: Full E2E matrix, CI, and rollout

- **Objective**: make the harness a release gate.
- **Dependencies**: Phase 7 and Phase 8.
- **Scope**: service E2E, desktop E2E, mobile smoke, nightly real-provider eval, CI lanes, artifacts, flake controls.
- **Exclusions**: no real keys in PR CI.
- **Deliverables**: `tests/harness/`, `evals/scenarios/`, CI lanes, report upload.
- **Security**: redacted artifacts; budget caps; no production data.
- **Tests**: full task, failure, recovery, cancellation, pairing, approval, verification.
- **Acceptance**: failing scenario blocks merge; offline suite passes; nightly eval is budgeted.
- **Rollback**: CI lanes independent.

## 13. Parity boundary

- **Now**: OpenRouter through the OpenAI-compatible adapter, run state, planning, tool registry, consent, context, observability, verification, fake-provider E2E, desktop client.
- **Next**: read-only browser tools (Phase 3), mobile client (Phase 8), CLI/ACP (Phase 9), provider sessions.
- **Deferred**: OpenAI direct, Anthropic direct, Gemini, and other provider-specific adapters until core application completion.
- **Later**: interactive browser and computer use (Phase 10), remote/team, accounts, marketplace, hosted servers.

This is full parity for the Universal Agent Harness capabilities, not full parity for the entire OpenBot product.

## 14. Remaining unknowns and decisions

These are documented, not hidden. They do not block Phase 0 or Phase 1 unless stated.

1. **Electron sandbox compatibility**: **Resolved in Phase 0 finalization.** `sandbox:true`, `contextIsolation:true`, and `nodeIntegration:false` run with a CJS preload; the full app and IPC smoke test passed.
2. **OS-level sandbox per platform**: macOS, Windows, and Linux isolation capabilities are **UNKNOWN** until tested. If unavailable, document the limitation and disable high-risk tools.
3. **Approval UX defaults**: exact default scopes and TTLs need product input. Recommendation: `once` for writes and network, short TTL, no `agent` scope by default.
4. **Browser engine**: agent browser host may use Playwright/Chrome CDP; the desktop UI browser remains `WebContentsView`. The final choice is a Phase 3 decision.
5. **Path lock implementation**: SQLite lock rows are recommended; file locks are an alternative. Phase 3 decides.
6. **Data migration mapping**: localStorage-to-SQLite id mapping and duplicate handling need a Phase 7 migration plan.
7. **Provider priority**: OpenRouter is the active priority; OpenAI direct, Anthropic direct, Gemini, and other provider-specific adapters are deferred until core application completion.
8. **Real-provider evaluation budget**: product decision; recommendation is nightly/manual with caps.
9. **Mobile auth transport**: Phase 8 decides HTTPS/WSS vs loopback/private network. Server-side pairing-token validation is not implemented yet. LAN is disabled by default, non-loopback access requires the dev API token, and mobile does not send it; do not treat LAN mobile access as secure.
10. **Computer-use platform support**: unknown; disabled by default.

## 15. Cross-document references

- Repository audit, capability matrix, target architecture, execution flows, risk assessment: [employee-agents-universal-agent-harness.md](./employee-agents-universal-agent-harness.md)
- Engine design for the ten capabilities: [employee-agents-agent-harness-engine-design.md](./employee-agents-agent-harness-engine-design.md)

This document is the authoritative implementation contract. The companions retain context and detail, but where they differ, this document wins.

## 16. Phase 0 finalization record (2026-11-05)

- **Vault**: legacy `ENC:AES:` entries migrate automatically to OS safeStorage on load. Writes are atomic, migration is idempotent, failed entries keep their original ciphertext, and unreadable vault files are preserved as `vault.json.corrupt-*`. The `basic_text` safeStorage backend is rejected. Migration coverage is in `tests/unit/vault-migration.test.ts`.
- **Native module ABI**: `scripts/ensure-native-modules.mjs` prepares `better-sqlite3` for Electron before `desktop:dev`/`desktop:build` and for Node before `npm test`/`test:e2e`. CI jobs are isolated; `desktop-build` validates the Electron ABI lane separately from Node tests.
- **Mobile pairing**: server-side pairing-token validation remains unimplemented and is deferred to Phase 8. LAN is off by default; non-loopback requests require `EMPLOYEE_AGENTS_API_TOKEN`; mobile does not send it. The settings UI explicitly warns that the pairing token is not server-validated and that LAN pairing is deferred.
- **Residual risks**: the GitLab pipeline has not been executed from this machine; real-provider AI chat is not covered by the offline smoke test; the dev-mode Electron CSP warning remains.
- **Scope**: no Phase 1 service, run engine, planner, executor, or tool registry was started during Phase 0 finalization.
