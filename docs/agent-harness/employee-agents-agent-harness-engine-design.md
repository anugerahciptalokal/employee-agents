# Employee Agents: Agent Harness Engine Design

Companion document to [employee-agents-universal-agent-harness.md](./employee-agents-universal-agent-harness.md).
Status: read-only design. No implementation has started.
Date: 2026-11-05
Repository: `/Users/ivannofickadhanugraha/my-work/dev/employee-agents`

> **Reconciliation status (2026-11-05):** The authoritative state machines, event contract, sandbox model, native bridge protocol, approval binding, verification contracts, and phased roadmap are in [employee-agents-agent-harness-implementation-roadmap.md](./employee-agents-agent-harness-implementation-roadmap.md). Where this document and the roadmap differ, the roadmap wins. The diagrams and state lists below are illustrative; the roadmap contains the full transition tables.

## 0. Purpose and scope

This document deepens the engine design for ten capabilities:

1. Dynamic Intent Understanding
2. Dynamic Planning
3. Multi-Agent Orchestration
4. Dynamic Tool Discovery
5. Tool Execution Runtime
6. Persistent Context
7. Long-running Tasks
8. Observability
9. Verification
10. Multi-provider

For each capability this document defines:

- Responsibility.
- Components.
- Relationships to other components.
- Execution flow.
- Database and event needs.
- Technical and security risks.
- Testing approach.
- The boundary between AI judgment and deterministic code.

It also adds:

- A complete architecture diagram.
- A complex-task execution diagram.
- A mid-run instruction change example.
- A failure and recovery example.
- A parallel-agent example.
- The AI versus deterministic boundary.
- An Employee Agents versus OpenBot capability comparison and parity recommendation.

Evidence labels:

- **VERIFIED**: read from the current repository.
- **INFERRED**: follows from current code but was not executed.
- **RECOMMENDATION**: proposed design.
- **UNKNOWN**: not determinable from the repository.

The current repository is a chat workspace with renderer-owned orchestration. It is not yet an agent harness. The main plan documents the evidence. This document assumes the target architecture:

- Local Agent Service is the execution authority.
- Electron main is the supervisor and native capability provider.
- Renderer and mobile are clients.
- SQLite is the source of truth for execution state.
- Migration uses feature flags and additive schema changes.
- Testing is hybrid: unit tests for pure logic, fake-provider E2E, real-app E2E, and separate real-provider evaluation.

# 1. Design principles

## 1.1 One execution authority

The Local Agent Service owns runs, plans, steps, tool calls, approvals, events, provider sessions, context snapshots, and verification records. The renderer and mobile client never own execution state.

Why: the current renderer store loses in-progress work on reload, cannot cancel a provider call, and cannot execute a tool safely. A separate service can survive a window reload and can serve desktop and mobile at the same time.

## 1.2 AI proposes, deterministic code disposes

The model is good at:

- Understanding ambiguous language.
- Proposing a plan.
- Choosing among permitted tools.
- Writing content.
- Judging subjective quality.

Deterministic code must own:

- Permission checks.
- State transitions.
- Scheduling and concurrency.
- Retries and idempotency.
- Persistence and event ordering.
- Stop conditions and budgets.
- Mechanical verification.

This rule prevents the model from granting itself permissions, skipping verification, or declaring a task complete without evidence.

## 1.3 Every action is an event

Every model call, tool call, approval, state change, and verification result is appended to an event log. The event log is the trace, the recovery source, and the evaluation evidence.

## 1.4 Plans are versioned, not rewritten in place

A plan revision is a new version with a diff and a reason. Completed steps are preserved. A revision never silently erases history.

## 1.5 Tools are capabilities, not function calls

A tool has a schema, risk level, policy, timeout, idempotency rule, and audit record. The model may choose a tool only from the set the code permits for that run and agent.

## 1.6 Context is budgeted

The context engine decides what the model sees. It pins the current goal, plan, step, constraints, and latest user instruction. Everything else is summarized, truncated, or retrieved on demand.

## 1.7 Long-running work is a state machine

A run is not a promise chain. It is a persisted state machine with leases, heartbeats, events, and recovery rules.

## 1.8 Multi-provider from day one

The runtime talks to a provider interface, not a specific vendor. HTTP providers come first. CLI and ACP adapters use the same interface later.

# 2. Core runtime model

## 2.1 Entities

| Entity | Purpose | Key fields |
|---|---|---|
| `Run` | One unit of user work | id, goal, status, conversation, agent, plan, budget, timestamps |
| `Plan` | Versioned execution plan | id, run, version, status, plan JSON |
| `PlanRevision` | A change to a plan | id, plan, version, reason, diff |
| `RunStep` | One executable unit | id, run, plan, seq, kind, status, assignee, tool, dependencies |
| `ToolCall` | One tool invocation | id, run, step, tool, args, result, risk, approval, idempotency key |
| `Approval` | Human decision | id, run, step, tool call, status, scope, responder |
| `Event` | Append-only record | id, run, seq, type, payload, created_at |
| `ContextSnapshot` | What the model saw | id, run, step, token count, summary, pinned JSON |
| `ProviderSession` | Native provider session | id, agent, provider, model, native session id, status |
| `Artifact` | Output file | id, run, step, path, mime, size, hash |
| `Verification` | Result check | id, run, step, kind, status, evidence |
| `AgentProfile` | Agent persona and capabilities | existing agent fields plus tools, permissions, limits |
| `RunPolicy` | Budgets and permissions | max steps, max tool calls, max tokens, max cost, concurrency |
| `Lease` | Worker ownership | run, worker, expires_at |

## 2.2 State machines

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

Tool call states:

```text
requested -> policy_check -> waiting_approval -> running -> completed
                           |                 -> failed
                           -> denied
                           -> cancelled
```

Approval states:

```text
pending -> approved
        -> denied
        -> expired
        -> cancelled
```

Plan states:

```text
draft -> validated -> active -> superseded
                  -> rejected
```

The diagrams above are illustrative. The roadmap, Section 2, contains the authoritative transition tables, including `interrupted`, `needs_verification`, `blocked`, and `superseded`.

## 2.3 Event envelope

```json
{
  "event_id": "uuid",
  "run_id": "uuid",
  "seq": 42,
  "type": "step.completed",
  "created_at": 1760000000000,
  "actor": { "kind": "service|agent|user|tool", "id": "..." },
  "payload": {}
}
```

Rules:

- `seq` is monotonic per run.
- Events are immutable.
- Events are written in the same transaction as the state change they describe.
- Clients replay from the last `seq` they saw.
- Event payloads are redacted before persistence.

# 3. Complete architecture

```mermaid
flowchart TB
  subgraph Clients
    D[Desktop renderer]
    M[Mobile Capacitor client]
  end

  subgraph Electron
    EM[Electron main supervisor]
    NB[Native bridge]
    BW[WebContentsView browser]
  end

  subgraph Service[Local Agent Service]
    API[HTTP API + WebSocket]
    AUTH[Auth and pairing]
    RUN[Run engine]
    INTENT[Intent router]
    PLAN[Planner and plan validator]
    CTX[Context engine]
    EXEC[Executor and scheduler]
    TOOLS[Tool registry and policy]
    APPROVE[Approval service]
    PROVIDERS[Provider registry and adapters]
    VERIFY[Verification engine]
    EVENTS[Event log and trace]
    RECOVERY[Recovery manager]
    SANDBOX[Workspace sandbox]
    BROWSERHOST[Agent browser host]
    NATIVE[Native capability client]
  end

  DB[(SQLite)]
  FS[(Workspace and artifacts)]
  P1[OpenAI-compatible HTTP]
  P2[Anthropic HTTP]
  P3[Gemini HTTP]
  P4[CLI and ACP adapters]

  D -->|preload IPC| EM
  EM -->|proxy| API
  M -->|authenticated HTTP/WS| API
  EM --> NB
  EM --> BW
  API --> AUTH
  API --> RUN
  RUN --> INTENT
  RUN --> PLAN
  RUN --> CTX
  RUN --> EXEC
  EXEC --> TOOLS
  TOOLS --> APPROVE
  TOOLS --> SANDBOX
  TOOLS --> BROWSERHOST
  EXEC --> PROVIDERS
  PROVIDERS --> P1
  PROVIDERS --> P2
  PROVIDERS --> P3
  PROVIDERS --> P4
  RUN --> VERIFY
  RUN --> EVENTS
  RUN --> RECOVERY
  RUN --> DB
  PLAN --> DB
  CTX --> DB
  TOOLS --> DB
  EVENTS --> DB
  VERIFY --> DB
  SANDBOX --> FS
  BROWSERHOST --> NATIVE
  NATIVE -->|typed JSON-RPC| NB
```

Key boundary:

- The renderer never talks to the service directly. Electron main proxies commands to keep the service token out of the renderer.
- Mobile talks to the service directly over authenticated HTTP/WS.
- The service never imports Electron. Native capabilities are requested through a typed bridge that Electron main validates.
- SQLite is written only by the service.

# 4. Capability 1: Dynamic Intent Understanding

## 4.1 Responsibility

Turn arbitrary user input into a typed intent that the runtime can act on. The intent is not the plan. It is the decision about what kind of work the user is asking for.

Intent types:

- `chat`: conversational answer, no tools.
- `task`: multi-step work.
- `clarify`: the request is too ambiguous to act on.
- `modify_plan`: change the current run.
- `approve` or `deny`: respond to an approval request.
- `cancel`, `pause`, `resume`: control a run.
- `status`: ask what is happening.

## 4.2 Components

- `IntentRouter`: the entry point.
- `RuleFastPath`: deterministic handling of explicit commands, approvals, mentions, greetings, and control words.
- `ModelIntentClassifier`: a small structured model call for ambiguous natural language.
- `IntentSchema`: JSON schema and validation.
- `ConversationContext`: recent messages and current run state.
- `ClarificationPolicy`: decides when to ask a question.

## 4.3 Relationships

- Receives normalized input from the API.
- Reads the current run state from the run engine.
- Reads conversation context from the context engine.
- Writes the intent event and either creates a run, revises a plan, or answers a chat.
- Uses the provider registry only when the rule path cannot decide.

## 4.4 Execution flow

1. The client sends `POST /v1/runs` or `POST /v1/runs/:id/instructions`.
2. The service normalizes the message, attachments, reply target, and active run.
3. The rule fast path checks:
   - explicit approve, deny, cancel, pause, resume.
   - slash commands.
   - explicit agent mention.
   - greeting or small talk.
   - a message that is a direct reply to an approval.
4. If the rule path is confident, it returns the intent.
5. Otherwise, the model classifier receives:
   - the user message,
   - the last few turns,
   - the current run status,
   - the list of legal intent types.
6. The classifier returns a typed JSON intent.
7. The service validates the schema and the allowed transition.
8. If the intent is `clarify`, the service returns one focused question and does not create a run.
9. If the intent is `task`, the run engine creates a run in `planning` state.
10. The intent event is persisted.

## 4.5 Database and events

Stored:

- `runs.intent_json`
- `runs.status`
- `events` with `intent.classified` and `clarification.requested`
- Optional `run_instructions` table for every user instruction change.

Recommended `run_instructions` table:

```sql
run_instructions(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  content TEXT NOT NULL,
  intent_json TEXT NOT NULL,
  created_at INTEGER NOT NULL
);
```

Events:

- `intent.classified`
- `intent.rejected`
- `clarification.requested`
- `run.created`
- `run.instruction_received`

## 4.6 Risks

Technical:

- Misclassification of a task as chat, so no tools run.
- Misclassification of a control command as a task, so a run is started accidentally.
- Language variance between Indonesian and English.
- Ambiguous pronouns and references to prior work.
- Attachments change the intent.

Security:

- Prompt injection inside an attachment or a quoted message.
- A malicious message that tries to force `approve`.
- A model that returns an intent outside the schema.
- Risk of bypassing approval through a fake "user said yes" message.

Mitigations:

- Rule path owns approvals and control commands.
- Approval decisions must come from the authenticated user, not from model text.
- Intent schema validation.
- Risk classification is deterministic.
- Treat attachments as untrusted data.

## 4.7 Testing

- Golden utterance set in Indonesian and English.
- Ambiguous requests with expected `clarify`.
- Control commands with expected intent.
- Attachments that change intent.
- Adversarial prompt injection fixtures.
- Fuzz very long and unstructured inputs.
- Regression set from real user messages, redacted.

## 4.8 AI versus deterministic boundary

AI:

- Classify ambiguous natural language.
- Detect missing information.
- Propose a clarification question.

Deterministic:

- Handle explicit commands and approvals.
- Validate intent schema.
- Decide legal state transitions.
- Enforce that approvals come from the user.
- Decide whether a run may start.

## 4.9 Alternatives

- **Pure rules**: fast and deterministic, but brittle for unstructured language.
- **Pure model**: flexible, but slow, costly, and unsafe for control commands.
- **Recommendation**: hybrid. Rules first, model only for ambiguity, code validates everything.

# 5. Capability 2: Dynamic Planning

## 5.1 Responsibility

Turn a goal into a validated, executable plan with steps, dependencies, assignees, tools, acceptance criteria, and budgets. Revise the plan when the user changes the instruction or a step fails.

## 5.2 Components

- `Planner`: model-assisted plan generation.
- `PlanSchema`: versioned JSON schema.
- `PlanValidator`: schema, reference, dependency, cycle, budget, and permission checks.
- `PlanRepository`: persistence and versioning.
- `PlanRevisionEngine`: diff and apply revisions.
- `CapabilityCatalog`: available agents, tools, models, and policies.
- `ContextEngine`: planning context.

## 5.3 Relationships

- Consumes the intent and context.
- Reads agent profiles, tool catalog, and provider models.
- Writes plans and revisions.
- Hands the active plan to the executor.
- Receives failure and instruction-change events from the run engine.

## 5.4 Execution flow

1. Run enters `planning`.
2. Context engine builds a planning context:
   - goal and constraints,
   - recent conversation,
   - available agents and their capabilities,
   - available tools and risk levels,
   - model choices and budgets,
   - workspace state,
   - previous plan if this is a revision.
3. Planner returns a typed plan.
4. Validator checks:
   - schema version,
   - every assignee exists,
   - every tool exists and is allowed,
   - dependency references exist,
   - no cycles,
   - max steps and budget,
   - acceptance criteria are present.
5. If invalid, one repair attempt is allowed.
6. If still invalid, the run fails with a clear planning error or asks the user for a narrower goal.
7. Plan is persisted and emitted.
8. Executor schedules ready steps.
9. On a revision trigger, the revision engine builds a diff, preserves completed steps, and emits `plan.revised`.

## 5.5 Plan schema

```json
{
  "schema_version": 1,
  "goal": "string",
  "assumptions": ["string"],
  "constraints": ["string"],
  "steps": [
    {
      "id": "step-1",
      "title": "string",
      "kind": "model|tool|delegate|verify|human",
      "assignee_agent_id": "string|null",
      "tool_name": "string|null",
      "input": {},
      "depends_on": ["step-0"],
      "acceptance": [
        { "type": "file_exists", "path": "..." },
        { "type": "schema_valid", "schema": "..." },
        { "type": "test_runner", "runner": "npm_test", "scope": "changed_files" }
      ],
      "max_attempts": 2,
      "timeout_ms": 60000
    }
  ],
  "verification": ["step-verify"],
  "budget": {
    "max_steps": 20,
    "max_tool_calls": 40,
    "max_tokens": 200000,
    "max_cost_usd": 2.0
  }
}
```

## 5.6 Database and events

Tables:

- `plans`
- `plan_revisions`
- `run_steps`

Events:

- `plan.created`
- `plan.validated`
- `plan.rejected`
- `plan.revised`
- `plan.step_added`
- `plan.step_removed`
- `plan.step_modified`

## 5.7 Risks

Technical:

- Hallucinated agents or tools.
- Cyclic dependencies.
- Plans that are too large or too vague.
- Plans that ignore the user's constraints.
- Plan drift after revisions.
- Cost and latency of planning.

Security:

- A plan that includes a disallowed tool.
- A plan that hides a destructive step inside a benign title.
- A plan generated from injected content.

Mitigations:

- Validator rejects unknown references.
- Risk is attached to tools, not to plan titles.
- Plan steps are shown to the user before high-risk execution.
- Budgets are code-enforced.
- Completed steps are immutable.

## 5.8 Testing

- Golden plans for common tasks.
- Invalid plan fixtures: unknown agent, unknown tool, cycle, over budget.
- Revision fixtures: new instruction, failed step, tool unavailable.
- Deterministic dry-run of the plan validator.
- Plan quality evaluation with a rubric, separate from CI correctness tests.

## 5.9 AI versus deterministic boundary

AI:

- Propose steps and assignments.
- Propose acceptance criteria.
- Propose alternatives after failure.

Deterministic:

- Validate schema and references.
- Enforce budgets and permissions.
- Detect cycles.
- Decide readiness and completion.
- Apply revisions and preserve completed steps.

## 5.10 Alternatives

- **Reactive tool loop without a plan**: simpler, but hard to monitor, resume, or verify.
- **Static plan**: predictable, but cannot adapt.
- **Recommendation**: versioned plan plus plan revisions. The plan is the contract; revisions are explicit.

# 6. Capability 3: Multi-Agent Orchestration

## 6.1 Responsibility

Select the right agents, form a squad for the run, assign steps, run work in parallel or sequence, collect results, and synthesize the final outcome.

## 6.2 Components

- `AgentCatalog`: existing agents plus capabilities, tools, model, permissions, cost.
- `AgentSelector`: deterministic selection by capability, availability, and policy.
- `SquadBuilder`: forms a run-scoped squad.
- `Scheduler`: dependency-aware execution.
- `AssignmentDispatcher`: sends structured task payloads.
- `ResultAggregator`: collects and orders results.
- `LeaderSynthesizer`: optional model step to combine results.

## 6.3 Relationships

- Planner proposes roles.
- Agent selector resolves roles to real agents.
- Scheduler dispatches steps.
- Executor calls providers.
- Tool registry provides tools.
- Event log records assignments and results.
- Verification checks the aggregate result.

## 6.4 Execution flow

1. Planner proposes role requirements, not concrete agent ids.
2. `AgentSelector` maps each role to agents using:
   - declared capabilities,
   - tool access,
   - model availability,
   - cost and latency,
   - user preference,
   - current load.
3. `SquadBuilder` creates a run-scoped squad if the existing channel does not fit.
4. Scheduler marks independent steps ready.
5. Dispatcher sends each step a structured payload:
   - goal,
   - step title and acceptance,
   - relevant context,
   - allowed tools,
   - output schema.
6. Members execute in parallel or sequence.
7. Results are stored as artifacts/messages.
8. Aggregator orders results and detects conflicts.
9. Leader or a synthesis step produces the final answer.
10. Verification runs.

## 6.5 Database and events

Tables:

- `runs`
- `run_steps.assignee_agent_id`
- `run_squads`
- `run_squad_members`
- `messages` with `run_id` and `step_id`

Recommended:

```sql
run_squads(
  id TEXT PRIMARY KEY,
  run_id TEXT NOT NULL,
  leader_agent_id TEXT,
  created_at INTEGER NOT NULL
);

run_squad_members(
  squad_id TEXT NOT NULL,
  agent_id TEXT NOT NULL,
  role TEXT,
  PRIMARY KEY (squad_id, agent_id)
);
```

Events:

- `squad.formed`
- `agent.assigned`
- `agent.started`
- `agent.completed`
- `agent.failed`
- `agent.result_received`
- `synthesis.started`
- `synthesis.completed`

## 6.6 Risks

Technical:

- Too many agents causing cost and latency.
- Wrong role-to-agent mapping.
- Agents duplicating work.
- Conflicting results.
- Shared context leaking between agents.
- Ordering nondeterminism.

Security:

- An agent with broader permissions than its role.
- A member writing outside its workspace.
- Cross-agent prompt injection.
- Agent identity spoofing in messages.

Mitigations:

- Code caps squad size and concurrency.
- Each step carries an explicit tool allowlist.
- Per-agent workspaces and permissions.
- Structured sender identity, not display names.
- Aggregator resolves conflicts with evidence, not model preference.

## 6.7 Testing

- Deterministic role-to-agent selection with fake agents.
- Parallel and sequential execution.
- Agent unavailable or failing.
- Conflicting results.
- Context isolation.
- Max concurrency and max squad size.
- Agent with denied tool.

## 6.8 AI versus deterministic boundary

AI:

- Propose which roles are needed.
- Do the actual work in each role.
- Synthesize results.

Deterministic:

- Resolve roles to agents.
- Enforce squad size, concurrency, and permissions.
- Schedule steps.
- Order and persist results.
- Detect missing results.

## 6.9 Alternatives

- **User selects every agent manually**: predictable, but not dynamic.
- **Model selects agents freely**: flexible, but nondeterministic and unsafe.
- **Recommendation**: model proposes roles, code resolves agents and enforces limits.

# 7. Capability 4: Dynamic Tool Discovery

## 7.1 Responsibility

Let agents discover the tools they need without hardcoding a tool list per prompt. Discovery must never bypass permissions.

## 7.2 Components

- `ToolRegistry`: canonical descriptors.
- `CapabilityIndex`: search by name, namespace, tags, description.
- `ToolSearch`: returns a shortlist.
- `ToolDescribe`: returns full schemas on demand.
- `ToolPolicy`: filters visibility by run, agent, and permission.
- `ToolCatalogBudget`: limits schema text in context.

## 7.3 Relationships

- Planner and executor use the registry.
- Policy uses agent permissions and run policy.
- Context engine inserts only the schemas the model needs.
- Tool execution runtime validates the actual call.

## 7.4 Execution flow

1. The model asks for a capability or a tool search.
2. The search runs only over tools visible to the current agent and run.
3. Results are ranked by exact name, tags, description, and usage history.
4. Strong matches include full schemas; weak matches include names and short descriptions.
5. The model calls `tool.describe` if it needs a schema.
6. The model proposes a tool call.
7. The execution runtime re-checks policy and arguments.

## 7.5 Database and events

Tools are code-defined. The database stores only enable/disable and policy overrides.

Recommended table:

```sql
tool_policies(
  id TEXT PRIMARY KEY,
  scope TEXT NOT NULL,
  scope_id TEXT,
  tool_name TEXT NOT NULL,
  policy TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
```

Events:

- `tool.search`
- `tool.describe`
- `tool.visibility_denied`

## 7.6 Risks

Technical:

- Search returns too many results.
- Schema bloat consumes context.
- Name collisions.
- Stale tool descriptions.

Security:

- Discovery reveals dangerous tools.
- Prompt injection selects a destructive tool.
- A tool is visible but not permitted at execution time.

Mitigations:

- Policy filtering before search.
- Schema budget.
- Namespaces.
- Single source of truth for descriptors.
- Execution-time re-check.

## 7.7 Testing

- Search relevance with a catalog of 100+ tools.
- Dangerous tools hidden for low-privilege agents.
- Schema budget.
- Unknown tool rejection.
- Policy changes reflected immediately.
- Adversarial query that names a denied tool.

## 7.8 AI versus deterministic boundary

AI:

- Decide which capability it needs.
- Choose among permitted matches.

Deterministic:

- Filter visibility.
- Rank and budget results.
- Validate tool names and schemas.
- Enforce policy at execution.

## 7.9 Alternatives

- **Hardcoded tool list per agent**: simple, but not dynamic.
- **Full MCP/plugin discovery in the first release**: too broad.
- **Recommendation**: built-in registry first, with a plugin/MCP interface added after the runtime is stable.

# 8. Capability 5: Tool Execution Runtime

## 8.1 Responsibility

Execute tool calls safely, with schema validation, permissions, approvals, timeouts, retries, idempotency, artifacts, and audit.

## 8.2 Components

- `ToolExecutor`: orchestrates one call.
- `PermissionEngine`: resolves policy.
- `ApprovalService`: requests and records human decisions.
- `Sandbox`: workspace boundary, blocked extensions, network policy.
- `NativeBridge`: Electron-only capabilities.
- `ArtifactStore`: output files and hashes.
- `ToolCallRepository`: persistence.
- `IdempotencyStore`: prevents duplicate side effects.
- `ToolErrorMapper`: structured errors.

## 8.3 Relationships

- Called by the executor.
- Uses the registry for schema.
- Uses the permission engine and approval service.
- Uses the sandbox and native bridge.
- Writes tool calls, artifacts, and events.
- Returns a structured result to the run engine.

## 8.4 Execution flow

1. Validate tool name and arguments against the schema.
2. Resolve the effective policy:
   - tool default,
   - agent grant,
   - run policy,
   - workspace boundary.
3. If the policy is `deny`, return a permission error.
4. If the policy is `ask`, create an approval record and emit `tool.approval_required`.
5. Wait for approval, denial, or expiry. Approval binds to the authenticated user, run, tool call, argument hash, scope, expiry, and policy version. Model text never grants approval.
6. Create a tool call record with an idempotency key.
7. Execute in the sandbox with a timeout.
8. Capture stdout, structured output, artifacts, and errors.
9. Mark the call completed or failed.
10. Emit the event and return the result.
11. Retry only if the tool is idempotent and the error is retryable. If a non-idempotent tool times out after a possible side effect, mark `needs_verification`; do not retry automatically.
12. On non-retryable failure, return a structured error to the planner or executor.

## 8.5 Tool contract

```ts
interface ToolDescriptor {
  name: string;
  namespace: string;
  description: string;
  inputSchema: JSONSchema;
  outputSchema?: JSONSchema;
  risk: 'read' | 'write' | 'network' | 'execute' | 'destructive';
  defaultPolicy: 'allow' | 'ask' | 'deny';
  timeoutMs: number;
  idempotent: boolean;
  requiredCapabilities: string[];
}
```

## 8.6 Database and events

Tables:

- `tool_calls`
- `approvals`
- `artifacts`
- `tool_policies`

Events:

- `tool.requested`
- `tool.validated`
- `tool.approval_required`
- `tool.approved`
- `tool.denied`
- `tool.started`
- `tool.completed`
- `tool.failed`
- `tool.retrying`
- `tool.cancelled`

## 8.7 Risks

Technical:

- Hung tools.
- Duplicate writes on retry.
- Partial writes.
- Resource exhaustion.
- Artifact corruption.

Security:

- Path traversal.
- SSRF.
- Command injection.
- XSS from returned HTML.
- Secret leakage in arguments or output.
- Approval bypass.
- Prompt injection that requests a destructive tool.

Mitigations:

- Schema validation.
- Workspace boundary and extension blocklist.
- Network allowlist.
- No shell tool by default.
- Redaction before persistence.
- Approval for writes and network.
- Idempotency keys.
- Timeouts and cancellation.
- Sandboxed native capabilities.

## 8.8 Testing

- Schema validation.
- Path traversal and double extension.
- Timeout and cancellation.
- Approval allow, deny, expire, and scope.
- Duplicate call prevention.
- Artifact hash and retrieval.
- Structured error mapping.
- Fuzz tool arguments.
- Sandbox escape attempts.

## 8.9 AI versus deterministic boundary

AI:

- Propose a tool call and arguments.

Deterministic:

- Validate schema.
- Enforce policy and approval.
- Execute with sandbox and timeout.
- Record the result.
- Decide retry eligibility.
- Prevent duplicate side effects.

## 8.10 Alternatives

- **Execute tools in the renderer**: rejected, unsafe.
- **Execute tools in Electron main**: workable for native-only tools, but couples execution to desktop.
- **Recommendation**: service-owned executor with a narrow native bridge.

# 9. Capability 6: Persistent Context

## 9.1 Responsibility

Keep the goal, plan, current step, prior results, user changes, tool outputs, attachments, and summaries available across steps and restarts, within a token budget.

## 9.2 Components

- `ContextEngine`: assembly.
- `ContextStore`: snapshots and summaries.
- `Summarizer`: compresses old context.
- `Retriever`: history and workspace search.
- `AttachmentExtractor`: text and image metadata.
- `Redactor`: removes secrets.
- `PinnedState`: goal, plan, instructions, constraints.

## 9.3 Relationships

- Planner reads context.
- Executor builds a per-step context.
- Provider adapters receive the assembled context.
- Event log stores context snapshots metadata.
- Verification uses evidence from context and artifacts.

## 9.4 Execution flow

1. Determine the model's token budget.
2. Reserve space for system prompt, tools, and output.
3. Add pinned state:
   - original goal,
   - active plan,
   - current step,
   - latest user instruction,
   - constraints and approvals.
4. Add recent messages.
5. Add summaries of older messages.
6. Add relevant tool results and artifact references.
7. Add attachment extracts.
8. Add retrieval results if the step needs them.
9. Redact secrets.
10. Validate the token count.
11. Persist a context snapshot record.
12. Send to the provider.

## 9.5 Database and events

Tables:

- `context_snapshots`
- `messages`
- `artifacts`
- Optional `context_items` for fine-grained retrieval.

Events:

- `context.assembled`
- `context.compacted`
- `context.retrieved`
- `context.truncated`

## 9.6 Risks

Technical:

- Context overflow.
- Stale summaries.
- Lost user instructions.
- Irrelevant retrieval.
- Cost and latency.
- Inconsistent context between agents.

Security:

- Prompt injection from files, web pages, or attachments.
- Secret leakage into summaries.
- Cross-agent context leakage.

Mitigations:

- Pinned state is never summarized away.
- Redaction before summarization.
- Delimit untrusted content.
- Per-agent context boundaries.
- Token budget enforced in code.
- Context snapshot audit.

## 9.7 Testing

- Token budget limits.
- Instruction survives restart.
- Summarization quality set.
- Retrieval relevance set.
- Redaction tests.
- Attachment extraction.
- Cross-agent isolation.
- Prompt injection fixtures.

## 9.8 AI versus deterministic boundary

AI:

- Summarize content.
- Answer retrieval questions.
- Decide which retrieved evidence is relevant.

Deterministic:

- Enforce token budget.
- Pin critical state.
- Redact secrets.
- Persist snapshots.
- Enforce agent boundaries.

## 9.9 Alternatives

- **Last N messages**: current behavior, insufficient.
- **Full history every turn**: too expensive.
- **Embedding retrieval first**: useful later, but adds complexity.
- **Recommendation**: token budget, pinned state, summaries, explicit history search, and optional embeddings later.

# 10. Capability 7: Long-running Tasks

## 10.1 Responsibility

Run work over many steps and minutes or hours, survive service or app restarts, pause and resume, and handle user changes.

## 10.2 Components

- `RunEngine`: state machine.
- `Scheduler`: step readiness and leases.
- `LeaseManager`: one worker per run.
- `Heartbeat`: detects dead workers.
- `RecoveryManager`: rebuilds state from events.
- `IdempotencyStore`: prevents duplicate side effects.
- `RunBudget`: time, steps, tokens, cost.

## 10.3 Relationships

- Executor owns steps.
- Event log is the recovery source.
- Provider sessions may be resumable.
- Clients subscribe to progress.
- Approval service can pause a run.

## 10.4 Execution flow

1. Run is created and persisted.
2. Scheduler acquires a lease for the run.
3. Steps execute and emit events.
4. Heartbeat updates the lease.
5. On service restart:
   - read incomplete runs,
   - acquire a lease,
   - mark steps that were running as `interrupted`,
   - resume from the last completed step,
   - resume provider sessions if supported,
   - emit `run.recovered`.
6. On pause, stop scheduling new steps.
7. On resume, continue.
8. On cancel, propagate cancellation and mark the run cancelled.

## 10.5 Database and events

Tables:

- `runs`
- `run_steps`
- `events`
- `leases`
- `heartbeats`
- `idempotency_keys`

Events:

- `run.started`
- `run.paused`
- `run.resumed`
- `run.cancelled`
- `run.recovered`
- `step.interrupted`
- `lease.acquired`
- `lease.lost`
- `heartbeat.updated`

## 10.6 Risks

Technical:

- Duplicate execution.
- Lost work.
- Stale leases.
- Event gaps.
- Long transactions.
- Resource leaks.

Security:

- A recovered run resumes with stale permissions.
- A lease is stolen by another worker.
- A recovery replays a destructive tool.

Mitigations:

- Idempotency keys.
- Approval records persisted.
- Re-check policy on resume.
- No automatic replay of destructive tool calls.
- Lease expiry and heartbeat.
- Event replay is deterministic.

## 10.7 Testing

- Kill the service mid-run and restart.
- Duplicate worker test.
- Pause and resume.
- Long-running fake tool.
- Event replay determinism.
- No destructive replay after recovery.

## 10.8 AI versus deterministic boundary

AI:

- Continue the work when resumed.

Deterministic:

- Own run state, leases, recovery, and completion.
- Decide what is safe to replay.

## 10.9 Alternatives

- **In-memory run state**: current behavior, rejected.
- **External queue such as Redis/BullMQ**: optional later.
- **Recommendation**: SQLite-backed queue and lease first. It is enough for a local-first desktop app and keeps deployment simple.

# 11. Capability 8: Observability

## 11.1 Responsibility

Make every run inspectable and reproducible: events, trace, status, metrics, errors, and artifacts.

## 11.2 Components

- `EventLog`: append-only.
- `TraceRecorder`: model and tool metadata.
- `RunTimeline`: client projection.
- `Metrics`: success rate, latency, tokens, cost.
- `LogRedactor`: removes secrets.
- `ExportService`: JSON and Markdown reports.

## 11.3 Relationships

- Every component emits events.
- Clients subscribe through WebSocket.
- Evaluation consumes traces.
- UI displays the timeline.

## 11.4 Execution flow

1. A state change occurs.
2. The service writes the event in the same transaction.
3. The trace recorder adds model and tool metadata.
4. The event is broadcast to subscribers.
5. Clients update their timeline.
6. An export can be requested for debugging or evaluation.

## 11.5 Database and events

Tables:

- `events`
- `run_metrics`
- `artifacts`

Events are the observability source. Metrics can be derived from events.

## 11.6 Risks

Technical:

- Event volume.
- Slow queries.
- Ordering.
- Storage growth.

Security:

- Secrets in event payloads.
- Sensitive file paths.
- PII in traces.

Mitigations:

- Redaction at write time.
- Retention policy.
- Indexes on run and seq.
- Pagination.

## 11.7 Testing

- Monotonic sequence.
- Reconnect and replay.
- Redaction.
- Trace completeness.
- Load test with high event volume.

## 11.8 AI versus deterministic boundary

AI does not emit or decide events. The service does.

## 11.9 Alternatives

- **Plain logs**: insufficient.
- **OpenTelemetry**: useful later; SQLite event log first.

# 12. Capability 9: Verification

## 12.1 Responsibility

Prove that the work is complete. Verification is not the model saying "done". It is evidence.

## 12.2 Components

- `VerificationPlanner`: derives checks from acceptance criteria.
- `DeterministicChecks`: file, schema, exit code, test, URL, hash.
- `Judge`: optional model-based review for subjective criteria.
- `EvidenceStore`: stores outputs and references.
- `ReplanTrigger`: starts a revision on failure.

## 12.3 Relationships

- Plan supplies acceptance criteria.
- Executor supplies artifacts and tool results.
- Verification uses tools such as file read, test runner, and URL fetch.
- Failure goes to the planner for revision.
- Success allows the run to complete.

## 12.4 Execution flow

1. Plan reaches verification.
2. Verification planner selects checks.
3. Deterministic checks run first.
4. If a deterministic check fails, the run does not complete.
5. If checks pass and subjective criteria exist, a judge evaluates with a rubric.
6. Evidence is persisted.
7. Pass: run completes.
8. Fail: revise the plan or ask the user.

Verification commands are not arbitrary model-generated shell. They run through an allowlisted test runner with structured verification contracts. Only the verification engine can mark a run `completed`; the model cannot.

## 12.5 Database and events

Tables:

- `verifications`
- `artifacts`

Events:

- `verification.started`
- `verification.check_passed`
- `verification.check_failed`
- `verification.judge_requested`
- `verification.passed`
- `verification.failed`

## 12.6 Risks

Technical:

- False positives.
- False negatives.
- Flaky tests.
- Expensive judge calls.
- Evidence mismatch.

Security:

- Verification bypass.
- Forged evidence.
- Judge prompt injection.
- Test command injection.

Mitigations:

- Deterministic checks first.
- Evidence is stored with hashes.
- Judge receives structured evidence, not raw untrusted instructions.
- Verification cannot be skipped by the model.
- Test commands are allowlisted.

## 12.7 Testing

- Known pass and fail fixtures.
- File, schema, and exit-code checks.
- Judge calibration set.
- Failure triggers revision.
- No completion without evidence.
- Evidence hash integrity.

## 12.8 AI versus deterministic boundary

AI:

- Judge subjective quality.
- Propose additional checks.

Deterministic:

- Run mechanical checks.
- Decide pass or fail.
- Decide whether the run may complete.

## 12.9 Alternatives

- **Model self-report**: rejected.
- **All checks via model**: expensive and unreliable.
- **Recommendation**: deterministic first, model judge only when necessary.

# 13. Capability 10: Multi-provider

## 13.1 Responsibility

Work with multiple models and providers without coupling the runtime to one vendor.

## 13.2 Components

- `ProviderRegistry`: available adapters.
- `ProviderAdapter`: normalized interface.
- `ModelCatalog`: capabilities and context windows.
- `ProviderRouter`: chooses a model.
- `FallbackPolicy`: safe fallback.
- `ProviderRuntimeManager`: CLI and ACP processes later.
- `SecretStore`: provider credentials.

## 13.3 Relationships

- Planner and executor request a model.
- Router chooses a model based on capability, cost, availability, and policy.
- Adapter streams events.
- Trace records usage and errors.
- Fallback may switch models.

## 13.4 Execution flow

1. Agent or step requests a model with required capabilities.
2. Router filters by capability, availability, and budget.
3. Adapter starts a turn.
4. Adapter emits normalized events.
5. On failure, code classifies the error.
6. Fallback is allowed only if the step has not performed a side effect.
7. Usage and latency are recorded.
8. The result returns to the executor.

## 13.5 Provider interface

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

## 13.6 Database and events

Tables:

- `provider_sessions`
- `runs.metadata_json`
- `events` for provider selection and errors

Events:

- `provider.selected`
- `provider.turn_started`
- `provider.turn_completed`
- `provider.fallback`
- `provider.error`
- `provider.usage`

## 13.7 Risks

Technical:

- Different tool schemas.
- Different streaming formats.
- Rate limits.
- Model availability.
- Cost surprises.
- Authentication complexity.

Security:

- Secret leakage.
- Provider error echoing keys.
- Prompt injection through provider output.
- Unvetted CLI binaries.

Mitigations:

- Adapter normalization.
- Secret redaction.
- Provider conformance tests.
- Signed binaries where possible.
- Budget caps.
- No real keys in CI.

## 13.8 Testing

- Fake provider for each wire format.
- Tool schema normalization.
- Fallback tests.
- Timeout and cancel tests.
- Usage accounting.
- Provider conformance suite.
- ACP fake agent tests later.

## 13.9 AI versus deterministic boundary

AI:

- Produce content and tool proposals.

Deterministic:

- Choose provider, enforce budget, normalize events, classify errors, decide fallback.

## 13.10 Alternatives

- **One provider only**: current, rejected.
- **CLI/ACP first**: closer to OpenBot but much more complex.
- **Recommendation**: HTTP adapters first behind a stable interface, then CLI/ACP.

# 14. Complex task execution flow

```mermaid
sequenceDiagram
  participant U as User
  participant C as Client
  participant API as Service API
  participant I as Intent Router
  participant P as Planner
  participant R as Run Engine
  participant E as Executor
  participant T as Tool Runtime
  participant A as Agent
  participant V as Verifier

  U->>C: "Prepare a release report and fix failing tests"
  C->>API: POST /v1/runs
  API->>I: classify
  I-->>API: task
  API->>R: create run (planning)
  R->>P: plan(goal, context, capabilities)
  P-->>R: typed plan
  R->>R: validate plan and budget
  R-->>C: plan.created + timeline
  loop ready steps
    R->>E: dispatch step
    E->>A: model turn with allowed tools
    A-->>E: tool call or text
    E->>T: execute tool
    T-->>E: result or approval request
    E->>R: step.completed
    R-->>C: step events
  end
  R->>V: verify acceptance
  V-->>R: evidence
  R-->>C: run.completed
  C-->>U: final report + evidence
```

# 15. Mid-run instruction change example

Scenario: the user asks for a release report from all CSV files. After two files are processed, the user says, "Only use 2025 data."

1. Client calls `POST /v1/runs/:id/instructions`.
2. Intent router classifies `modify_plan` because an active run exists.
3. Run engine records `run.instruction_received` and sets a revision barrier.
4. New steps stop becoming ready. Running steps are allowed to finish unless the user also cancels.
5. Planner receives:
   - original goal,
   - active plan,
   - completed steps and artifacts,
   - the new instruction.
6. Planner returns a plan diff:
   - keep completed steps,
   - add a filter step for 2025,
   - re-run aggregation and verification.
7. Validator checks the diff.
8. Run engine applies the revision, increments the plan version, and emits `plan.revised`.
9. Scheduler resumes with the new steps.
10. Verification reruns for the final report.

Database writes:

- `run_instructions` insert.
- `plans` new version.
- `plan_revisions` diff.
- `events`: `run.instruction_received`, `plan.revised`, `step.added`, `step.superseded`.

Important rule: completed steps are never silently rerun. If the new instruction invalidates a completed artifact, the plan explicitly marks it `superseded` and adds a new step.

## 15.1 Mid-run policy matrix

| Operation in progress | New instruction arrives | Behavior |
|---|---|---|
| Read-only tool | Any | Let it finish; keep the result. |
| Idempotent network read | Any | Let it finish if it has a timeout and no side effect. |
| Write tool, before commit | Any | Stop before commit; mark `superseded` or require a new step. |
| Write tool, after commit | Any | Keep the artifact; mark it `superseded` if invalidated; add a new step. |
| Destructive tool, before execution | Any | Cancel; require a new approval for the new plan. |
| Destructive tool, running | Any | Do not kill blindly; wait for a safe boundary or mark `needs_verification`. |
| External network write | Any | Stop before the write if possible; otherwise verify the external state. |
| Pending approval | Any | Cancel or expire it; never reuse it for the revised plan. |
| Completed artifact | Any | Preserve it; mark `superseded` only if invalidated; never delete silently. |

# 16. Failure and recovery example

Scenario: a browser tool fails because a page times out, then the provider becomes unavailable.

1. `tool_calls` row is created with an idempotency key.
2. Browser tool times out.
3. Tool runtime returns `timeout` with a retryable flag.
4. Executor emits `tool.failed` and `tool.retrying`.
5. Retry runs with a new attempt and the same idempotency key.
6. Second failure is non-retryable.
7. Planner receives the failure evidence and proposes an alternative:
   - use the scraper instead of the browser,
   - or ask the user for a URL.
8. If the provider is also unavailable, the run enters `paused` with a reason.
9. When the provider returns, recovery resumes from the last completed step.
10. Verification checks the evidence before the run can complete.

Database writes:

- `tool_calls` attempts.
- `events`: `tool.failed`, `tool.retrying`, `provider.error`, `run.paused`, `run.resumed`.
- `plan_revisions` if the plan changes.

Recovery rule: a tool with a side effect is never replayed automatically. It is marked `needs_verification` or `blocked`.

# 17. Parallel agents example

Scenario: "Research the issue, implement the fix, and add tests."

Plan:

- Step 1: research (Agent A, read-only tools).
- Step 2: implement (Agent B, write tools, depends on Step 1).
- Step 3: tests (Agent C, write tools, depends on Step 2).
- Step 2 and Step 3 could run in parallel only if Step 3 does not need Step 2's code. The planner must declare dependencies explicitly.

```mermaid
sequenceDiagram
  participant R as Run Engine
  participant A as Research Agent
  participant B as Implementation Agent
  participant C as Test Agent
  participant T as Tools
  R->>A: research issue
  A->>T: read repo, search logs
  T-->>A: evidence
  A-->>R: findings
  par independent work
    R->>B: implement fix
    B->>T: edit files, run tests
    T-->>B: result
    B-->>R: patch + evidence
  and
    R->>C: write regression tests
    C->>T: edit test files
    T-->>C: result
    C-->>R: tests + evidence
  end
  R->>R: aggregate, verify, synthesize
```

If files overlap, the scheduler must serialize the conflicting writes. The tool policy can enforce a per-path lock.

# 18. AI versus deterministic boundary

| Area | AI decides | Deterministic code decides |
|---|---|---|
| Intent | Ambiguous natural language | Explicit commands, approvals, control, schema validation |
| Plan | Proposed steps and roles | Schema, references, cycles, budget, permissions |
| Agent selection | Proposed roles | Actual agent, limits, permissions, availability |
| Tool selection | Choose among permitted tools | Visibility, schema, policy, approval |
| Tool execution | Arguments | Validation, sandbox, timeout, retry, idempotency |
| Scheduling | None | Readiness, concurrency, order, leases |
| Context | Summarize and judge relevance | Budget, pinning, redaction, boundaries |
| Verification | Subjective quality | Mechanical checks, pass/fail decision, evidence |
| Recovery | Continue work | State, leases, replay safety, permissions |
| Completion | None | Evidence and state transition |

# 19. Employee Agents versus OpenBot parity

| Capability | Employee Agents today | Target harness | OpenBot reference | Parity decision |
|---|---|---|---|---|
| HTTP providers | 3 wire formats, text only | Normalized adapters, tools, streaming | Many HTTP and CLI providers | Now |
| CLI providers | None | Adapter interface | Codex, Claude, Grok and more | Later |
| ACP providers | None | ACP adapter | Many ACP agents | Later |
| Persistent sessions | None | Provider session table | Native provider session binding | Later |
| Run state | None | Run, step, event tables | Command log and projections | Now |
| Planning | None | Typed plan and revisions | Agent loop and planning | Now |
| Tool registry | None | Schema, risk, policy | Large tool catalog and discovery | Now |
| Tool consent | None | Approval service | Permissions and approvals | Now |
| Browser host | Partial UI browser | Isolated agent browser tools | Persistent embedded browser | Phase 3 read-only; Phase 10 interactive |
| Computer use | None | Optional helper | Native computer use | Later |
| Context engine | Last 12 messages | Token budget, summaries, retrieval | Context compaction and history tools | Now |
| Observability | None | Event log and trace | Event log, traces, metrics | Now |
| Verification | None | Deterministic checks and judge | Turn completion and tests | Now |
| E2E harness | Node tests only | Fake providers, real app E2E | Extensive scenario suites | Now |
| Mobile | Thin client, client-side pairing | Authenticated thin client | Expo client over Team API | Now, after desktop |
| Remote/team | None | Not in first release | Team API, WebRTC, Signal | Later or out of scope |
| Accounts/marketplace | None | Not in first release | Cloudflare accounts, marketplace | Out of scope |
| Computer use | None | Later | Native driver | Later |
| Hosted multi-tenant | None | Not in first release | Hosted servers | Out of scope |

Parity recommendation:

- **Now**: HTTP providers, run state, planning, tool registry, consent, context, observability, verification, fake-provider E2E, desktop client.
- **Next**: browser tools, mobile client, CLI/ACP adapters, provider sessions.
- **Later**: computer use, remote/team, accounts, marketplace, hosted servers.

This is full parity for the Universal Agent Harness capabilities, not full parity for the entire OpenBot product.

# 20. Testing matrix

| Capability | Unit | Fake provider | Service E2E | Desktop E2E | Mobile E2E | Real provider eval |
|---|---|---|---|---|---|---|
| Intent | Schema and rules | Ambiguous utterances | Create/chat/clarify | Intent flow | Pairing intent | Language set |
| Planning | Validator | Scripted plans | Plan and revise | Plan view | Plan view | Plan quality |
| Orchestration | Selection and scheduling | Fake agents | Parallel and sequential | Timeline | Status view | Multi-agent quality |
| Tool discovery | Search and policy | Fake catalog | Discover and deny | Tool list | Approval view | Tool selection quality |
| Tool runtime | Sandbox and policy | Fake tools | Timeout, retry, approval | Approval flow | Approval flow | N/A |
| Context | Budget and redaction | Scripted context | Restart persistence | Context view | Context view | Summary quality |
| Long-running | State machine | Slow fake tool | Kill and resume | Resume | Reconnect | Long task |
| Observability | Event schema | Event stream | Replay | Timeline | Status | Trace review |
| Verification | Checks | Fake artifacts | Pass/fail/replan | Evidence view | Evidence view | Judge calibration |
| Multi-provider | Adapter conformance | Each wire format | Fallback | Provider switch | Provider switch | Provider matrix |

# 21. Module and file implications

Proposed new areas:

```text
src/service/
  main.ts
  api/
    server.ts
    auth.ts
    pairing.ts
  db/
    migrations/
  runtime/
    run-engine.ts
    executor.ts
    scheduler.ts
    state-machine.ts
    recovery.ts
    trace.ts
    cancellation.ts
  intent/
    router.ts
    rules.ts
    classifier.ts
  planner/
    planner.ts
    plan-schema.ts
    validator.ts
    revision.ts
  context/
    assembler.ts
    token-budget.ts
    summarizer.ts
    retriever.ts
    redaction.ts
  tools/
    registry.ts
    policy.ts
    approval.ts
    fs-tools.ts
    browser-tools.ts
    db-tools.ts
  providers/
    types.ts
    registry.ts
    openai-compatible.ts
    anthropic.ts
    gemini.ts
    cli/
    acp/
  verification/
    checks.ts
    verifier.ts
  browser/
    host.ts
    session.ts

src/shared/contracts/
  service.ts
  run.ts
  plan.ts
  tool.ts
  event.ts
  approval.ts

src/main/
  service-supervisor.ts
  native-bridge/

src/renderer/src/
  services/
    agent-service-client.ts
  components/
    runs/
    approvals/

tests/harness/
  fake-provider.ts
  temp-state.ts
  report.ts
  service/
  desktop/
  mobile/

scripts/harness/
  run.ts
  report.ts
```

Reuse:

- `WorkspaceDatabase` migration style, extended with numbered migrations.
- `VaultManager` for secrets, after hardening.
- `FileManager` and `security-guard` for filesystem tools.
- `ElectronBrowserManager`, `HeadlessChromeRemoteManager`, and `scraper` for browser tools.
- Existing React components and i18n.
- `runner.sh` for mobile smoke, after adding non-interactive flags.

# 22. Technical risk summary

| Risk | Impact | Mitigation | Phase |
|---|---|---|---|
| Renderer migration regression | High | Feature flag, legacy path, E2E | 1, 7 |
| Dual source of truth | High | Single writer, import, rollback | 1, 7 |
| Tool escape | Critical | Sandbox, policy, approvals | 3 |
| Prompt injection | Critical | Untrusted delimiters, no permission from content | 3, 4 |
| Secret leakage | High | Redaction at every boundary | 0, 1 |
| Duplicate side effects | High | Idempotency keys, no blind retry | 5, 6 |
| Provider CLI complexity | High | HTTP first, conformance tests | 9 |
| Context overflow | Medium | Token budget, summaries | 4 |
| Event ordering | High | Per-run sequence, replay | 1 |
| Test flakiness | Medium | Fake providers, state waits | 0, 11 |
| License and independence | High | Clean-room, no copied code or docs | All |
| Process lifecycle | Medium | Supervisor, health check, restart | 1 |

# 23. Recommended implementation order

> **Superseded (2026-11-05).** The authoritative order, dependencies, scope, exclusions, acceptance criteria, and rollback are in [employee-agents-agent-harness-implementation-roadmap.md](./employee-agents-agent-harness-implementation-roadmap.md), Section 12. The list below is a summary only.

1. Phase 0: safety, CI, fake provider, temp state.
2. Phase 1: Local Agent Service, SQLite, run and event state.
3. Phase 2: HTTP provider adapters, tool calling, streaming.
4. Phase 3: tool registry, sandbox, consent.
5. Phase 4: context engine, intent, planner.
6. Phase 5: executor, scheduler, orchestration, cancellation.
7. Phase 6: verification, replanning, recovery.
8. Phase 7: desktop client.
9. Phase 8: mobile client.
10. Phase 9: CLI and ACP providers.
11. Phase 10: browser host and computer use.
12. Phase 11: full E2E matrix and CI.

# 24. Decisions documented with recommendations

These are decisions, not questions. Each has a recommendation and a consequence.

1. **Parity boundary**
   - Recommendation: full harness parity, not full OpenBot product parity.
   - Consequence: excludes accounts, marketplace, remote desktop, and Team WebRTC from the first program.

2. **Execution host**
   - Recommendation: separate Local Agent Service process.
   - Consequence: better testability and mobile support, plus process lifecycle work.

3. **Source of truth**
   - Recommendation: SQLite owned by the service; localStorage becomes UI preferences.
   - Consequence: a real migration, but required for persistence and recovery.

4. **Autonomy**
   - Recommendation: approval required for write, network, and destructive tools in the first release.
   - Consequence: less autonomous at first, but safe to ship.

5. **Provider order**
   - Recommendation: HTTP providers first, CLI and ACP later.
   - Consequence: OpenBot CLI parity arrives later, but the runtime stabilizes faster.

6. **Evaluation budget**
   - Recommendation: no real provider keys in pull-request CI; nightly or manual eval with caps.
   - Consequence: slower quality signal, but no accidental cost or leakage.

7. **Rollout order**
   - Recommendation: desktop first, mobile after pairing and WebSocket are stable.
   - Consequence: mobile lags one phase.

# 25. Closing summary

Employee Agents already has useful UI, vault, file, browser, and persistence building blocks. The missing piece is the execution engine. The engine must be a separate Local Agent Service that owns run state, planning, context, tools, providers, verification, events, and recovery. The renderer and mobile client must become clients. The model proposes; deterministic code enforces permissions, scheduling, persistence, and completion.

The fastest safe path is Phase 0 and Phase 1, then provider tool calling and the tool registry. Planning, multi-agent orchestration, and verification only become meaningful after those foundations exist.

# 26. Reconciliation Addendum (2026-11-05)

This addendum resolves the inconsistencies between this engine design and the main architecture document. It preserves the useful detail above and states which parts are authoritative.

## 26.1 Authoritative document

The authoritative source for state transitions, event persistence, sandbox layers, native bridge protocol, approval binding, multi-agent isolation, verification contracts, mid-run policy, Phase 0 and Phase 1 exit criteria, and the final roadmap is:

[employee-agents-agent-harness-implementation-roadmap.md](./employee-agents-agent-harness-implementation-roadmap.md)

Where this document and the roadmap differ, the roadmap wins.

## 26.2 Corrections to this document

- **Section 2.2 State machines**: the diagrams are illustrative. The roadmap contains the full transition tables and defines `interrupted`, `needs_verification`, `blocked`, and `superseded`.
- **Section 3 architecture diagram**: `BrowserHost` no longer connects directly to the Electron native bridge. It calls a typed `NativeCapabilityClient`, and only that client talks to Electron main.
- **Section 8.4 Tool execution**: approval binds to the authenticated user, run, tool call, argument hash, scope, expiry, and policy version. A non-idempotent timeout with a possible side effect becomes `needs_verification` and is not retried automatically.
- **Section 12.4 Verification**: verification commands are not arbitrary model-generated shell. They use an allowlisted test runner and structured contracts. Only the verification engine can mark a run `completed`.
- **Section 15 Mid-run instruction change**: the mid-run policy matrix now defines behavior for running read-only, write, network, and destructive tools, pending approvals, and completed artifacts.
- **Section 19 Parity table**: browser tools are split into Phase 3 read-only and Phase 10 interactive; the roadmap is the authoritative phase mapping.
- **Section 23 Recommended order**: superseded by the roadmap, Section 12.

## 26.3 Authoritative decisions

1. The Local Agent Service is the only execution authority.
2. SQLite is the source of truth for execution state; localStorage becomes UI preferences.
3. Renderer and mobile are clients.
4. AI proposes; deterministic code owns permissions, transitions, scheduling, persistence, verification, and completion.
5. Approvals are explicit, user-bound, argument-bound, scoped, expiring, and policy-versioned.
6. Verification is deterministic first; the model cannot declare completion.
7. Migration is additive and feature-flagged; legacy chat remains until parity.
8. Hybrid testing starts in Phase 0.

## 26.4 Deferred capabilities

- CLI and ACP providers are Phase 9.
- Interactive browser input and computer use are Phase 10.
- Remote/team, accounts, marketplace, and hosted servers are outside the first program.
- Shell tools and unrestricted filesystem access are not in the first release.
- Mobile tool execution and provider keys on device are prohibited.

## 26.5 Remaining unknowns

- Whether `sandbox: true` is compatible with the current preload.
- Which OS-level isolation mechanism is available on each target platform.
- The final browser engine for agent tools.
- The path-lock implementation.
- The localStorage-to-SQLite migration mapping.
- Mobile authentication transport.
- Real-provider evaluation budget.

These unknowns are documented in the roadmap, Section 14.
