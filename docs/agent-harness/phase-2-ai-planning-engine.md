# Phase 4 AI Planning Engine: Technical Design (Initial Draft)

Status: moved to Phase 4 as the initial planning design. No implementation, schema change, or shared-contract change has been made.
Date: 2026-11-05
Repository: `/Users/ivannofickadhanugraha/my-work/dev/employee-agents`

> Phase status: this document was originally drafted as a Phase 2 planning design. The authoritative project roadmap places planning in Phase 4. Phase 2 is the provider abstraction documented in [phase-2-provider-abstraction.md](./phase-2-provider-abstraction.md). This document is retained as the initial Phase 4 planning design.

## 0. Document control and phase-contract finding

Authoritative sources:

- `docs/agent-harness/employee-agents-agent-harness-implementation-roadmap.md`
- `docs/agent-harness/employee-agents-agent-harness-engine-design.md`
- Phase 1 implementation in `src/service/`, `src/shared/contracts/service.ts`, and `src/service/db/migrations/001_initial.ts`

Important finding: the authoritative roadmap defines:

- **Phase 2**: provider abstraction and tool-calling contract. No planner, no tool execution.
- **Phase 4**: context engine, intent, and planner.

The requested work is an **AI Planning Engine**, which maps to roadmap Phase 4, not roadmap Phase 2. Planning also needs a typed model transport, which is roadmap Phase 2.

Recommended sequence:

1. Approve the phase mapping.
2. Implement the provider abstraction in roadmap Phase 2.
3. Implement this planning design as roadmap Phase 4, unless Bos explicitly approves a planning-only vertical slice with a fake provider.

Without that decision, implementing "Phase 2 planning" directly would either duplicate the legacy `AIGatewayClient` or violate the "one provider abstraction" architecture.

This document describes the planning slice. It assumes either:

- **Option A, recommended**: roadmap Phase 2 provider abstraction exists first; or
- **Option B**: a planning-only spike uses a scripted fake planner model and no real provider calls.

This document does not authorize Option A or B.

## 1. Goals and non-goals

### Goals

- Turn an authenticated user instruction into a typed intent.
- Ask the model for a structured plan with explicit steps and dependencies.
- Validate the plan deterministically before it can become active.
- Persist valid plans and all transitions through the Run Engine and Event Store.
- Support plan revisions without mutating old plan rows or event history.
- Bound model errors, malformed output, retries, and total planning iterations.
- Keep model authority separate from deterministic runtime authority.
- Keep legacy chat and all Phase 1 behavior unchanged.

### Non-goals

- No tool execution.
- No approval execution.
- No executor or scheduler.
- No multi-agent execution or delegation runtime.
- No mobile work.
- No model key handling changes in the renderer.
- No database schema change in this design task.
- No shared execution-contract change without approval.

## 2. Architecture

```text
HTTP client
  -> POST /v1/runs/:id/plan or /v1/runs/:id/plan/revise
  -> IntentGate (rules first, model only for ambiguity)
  -> PlanningContextBuilder
  -> PlannerModelPort
       -> provider adapter or scripted fake planner
  -> RawPlanParser
  -> PlanValidator
       -> schema, IDs, references, DAG, cycles, budgets, capabilities
  -> one repair attempt when structurally invalid
  -> PlanRepository
       -> plan row + events + run transition in one transaction
  -> Run Engine / Event Store
  -> SQLite and WebSocket event delivery
```

### Components

| Component | Owner | Responsibility |
|---|---|---|
| `IntentGate` | Deterministic runtime plus optional model | Route controls and explicit commands by rules; classify ambiguity |
| `PlanningContextBuilder` | Deterministic service | Build goal, constraints, prior plan, capability and budget context |
| `PlannerModelPort` | Provider boundary | Return raw structured model output; never mutate runtime state |
| `PlannerPromptBuilder` | Planner service | Build untrusted-input-delimited prompts and repair prompts |
| `RawPlanParser` | Deterministic service | Parse JSON and reject non-object or unknown top-level shapes |
| `PlanValidator` | Deterministic service | Schema, references, cycles, budgets, capability and safety checks |
| `PlanRepository` | Service DB layer | Persist plan versions, status, plan JSON, and events atomically |
| `PlanRevisionEngine` | Deterministic service | Create a new plan version and supersede the old one |
| `RunEngine` | Existing Phase 1 runtime | Own run state transitions and CAS |
| `EventStore` | Existing Phase 1 runtime | Append one domain event per persisted transition |

### AI versus deterministic boundary

| AI may propose | Code must decide |
|---|---|
| Intent for ambiguous language | Control commands, approval commands, and legal state transitions |
| Plan steps, dependencies, assumptions, and acceptance drafts | Schema validity, ID uniqueness, references, cycles, budgets, capability allowlist |
| A repaired plan after validation errors | Whether the repaired plan is valid |
| A revised plan after new instructions | Whether revision is allowed and how it is persisted |

The model never sets run status, plan status, step status, approval state, completion state, or persistence order.

## 3. Data flow

### 3.1 Initial planning

1. Client calls `POST /v1/runs` and the run remains `queued`.
2. Client calls `POST /v1/runs/:id/plan` with instructions and optional `expected_version`.
3. Runtime validates the authenticated request, run existence, run state, and version.
4. Run transitions `queued -> planning`; `run.planning_started` is persisted.
5. `PlanningContextBuilder` creates a bounded context:
   - run goal,
   - current instruction,
   - constraints,
   - recent conversation excerpt,
   - previous plan if revising,
   - available step kinds and capabilities,
   - token, step, and time budgets.
6. `PlannerModelPort.complete()` is called with the planning prompt and an AbortSignal.
7. The raw response is parsed. Malformed output enters one repair attempt.
8. `PlanValidator` validates the candidate.
9. If invalid, one repair call is made with machine-readable validation errors.
10. If the repaired candidate is still invalid, the planning attempt becomes terminal.
11. If valid, one DB transaction:
    - insert `plans` row as `draft`,
    - append `plan.created`,
    - transition plan `draft -> validated`,
    - append `plan.validated`,
    - transition plan `validated -> active`,
    - append `plan.activated`,
    - update the run with `currentPlanId`, status `running`, and CAS,
    - append `run.started`.
12. The plan and events are broadcast only after the transaction commits.

Planning itself runs outside a DB transaction because it is an external model call. Persistence is atomic.

### 3.2 Failure flow

- Transport failure before any valid candidate:
  - retry transient failures according to policy,
  - if exhausted, persist `run.failed` with a redacted planning error,
  - no plan row is created.
- Invalid candidate after initial generation and repair:
  - persist a plan row as `draft` then `rejected` for audit,
  - append `plan.rejected`,
  - transition run `planning -> failed`,
  - append `run.failed`.
- Cancellation:
  - abort the model call,
  - no further retry,
  - run transitions to `cancelled`.
- Pause during planning:
  - abort the in-flight model call,
  - run transitions to `paused`,
  - no candidate is persisted,
  - resume re-enters planning and starts a new attempt.

### 3.3 Revision

1. Client calls `POST /v1/runs/:id/plan/revise` with new instructions.
2. Runtime checks run state and version.
3. `PlanningContextBuilder` includes the current active plan.
4. Model proposes a full replacement plan for the next version.
5. Validator validates the new plan as a fresh version.
6. One transaction:
   - old active or validated plan becomes `superseded`,
   - append `plan.revised`,
   - insert new plan row as `draft`,
   - append `plan.created`,
   - validate and activate the new plan,
   - update `runs.current_plan_id`,
   - preserve old plan rows and events.
7. Completed step artifacts are never deleted. In Phase 2 there is no executor, so no steps are running. Full mid-run revision semantics are Phase 6.

## 4. Proposed contracts

These are design proposals. They are not yet written to `src/shared/contracts/` and require approval.

### 4.1 Plan document

```ts
interface PlanDocumentV1 {
  schemaVersion: 1;
  goal: string;
  assumptions: string[];
  constraints: string[];
  steps: PlanStepV1[];
  verificationStepIds: string[];
  budget: PlanBudget;
}

interface PlanStepV1 {
  id: string;
  title: string;
  kind: 'model' | 'human' | 'verify';
  dependsOn: string[];
  input: Record<string, unknown>;
  acceptance: PlanAcceptance[];
  maxAttempts: number;
  timeoutMs: number;
}

type PlanAcceptance =
  | { type: 'text'; description: string }
  | { type: 'schema'; description: string; schema: Record<string, unknown> };

interface PlanBudget {
  maxSteps: number;
  maxModelCalls: number;
  maxTokens: number;
  maxWallTimeMs: number;
}
```

Phase 2 deliberately excludes `tool` and `delegate` step kinds. Tool steps require the Phase 3 tool catalog and approval model. Delegate steps require Phase 5 orchestration.

### 4.2 Planner port

```ts
interface PlannerInput {
  runId: string;
  goal: string;
  instructions: string;
  constraints: string[];
  contextMessages: Array<{ role: 'user' | 'assistant' | 'system'; content: string }>;
  previousPlan: PlanDocumentV1 | null;
  attempt: number;
  budget: PlanBudget;
}

interface PlannerModelRequest {
  systemPrompt: string;
  userPrompt: string;
  responseFormat: 'json';
  signal: AbortSignal;
}

interface PlannerModelResult {
  text: string;
  usage: { inputTokens: number; outputTokens: number } | null;
  finishReason: 'stop' | 'length' | 'error';
}

interface PlannerModelPort {
  complete(request: PlannerModelRequest): Promise<PlannerModelResult>;
}
```

### 4.3 Validation and generation result

```ts
type PlanValidationErrorCode =
  | 'SCHEMA_INVALID'
  | 'STEP_ID_INVALID'
  | 'STEP_ID_DUPLICATE'
  | 'DEPENDENCY_UNKNOWN'
  | 'DEPENDENCY_SELF'
  | 'DEPENDENCY_CYCLE'
  | 'STEP_KIND_UNSUPPORTED'
  | 'ACCEPTANCE_MISSING'
  | 'BUDGET_EXCEEDED'
  | 'LIMIT_EXCEEDED';

interface PlanValidationError {
  code: PlanValidationErrorCode;
  path: string;
  message: string;
}

type PlanValidationResult =
  | { ok: true; plan: PlanDocumentV1; topologicalOrder: string[] }
  | { ok: false; errors: PlanValidationError[] };
```

### 4.4 API proposal

```text
POST /v1/runs/:id/plan
  { instructions?: string, expected_version?: number }

POST /v1/runs/:id/plan/revise
  { instructions: string, expected_version?: number }

GET /v1/runs/:id/plan
```

Existing `POST /v1/runs/:id/bootstrap` remains the Phase 1 deterministic empty-plan fallback. The planner must not silently replace it. The two paths must be distinguishable by endpoint and feature flag.

## 5. State transitions required

### Run

| From | To | Guard | Event |
|---|---|---|---|
| queued | planning | Plan request accepted | `run.planning_started` |
| planning | running | Validated plan exists and is activated | `run.started` |
| planning | failed | No valid plan after repair or provider failure | `run.failed` |
| planning | paused | User pauses planning | `run.paused` |
| planning | cancelled | User cancels planning | `run.cancelled` |
| planning | interrupted | Service crash or lease loss | `run.interrupted` |

### Plan

| From | To | Guard | Event |
|---|---|---|---|
| draft | validated | Validator passes | `plan.validated` |
| draft | rejected | Validator fails after one repair | `plan.rejected` |
| validated | active | Run starts | `plan.activated` |
| validated | superseded | New revision before activation | `plan.revised` |
| active | superseded | New revision | `plan.revised` |
| rejected | draft | Explicit planning retry | `plan.retry` |

No plan status is accepted from model output. Status comes only from runtime transitions.

### Steps

Phase 2 should not materialize `run_steps` rows for execution. The plan JSON is the planning source of truth, and `run_steps` remains an execution table for Phase 5. This avoids changing `run_steps.kind` from Phase 1's `read|write|destructive` to Phase 4's `model|human|verify` before the executor exists.

If Bos prefers normalized steps immediately, a Phase 2 migration and a `StepKind` contract extension are required. That is a separate approval.

## 6. Validation strategy

Validation is pure, synchronous, and deterministic. It does not call a model.

### Structural

- `schemaVersion` must be 1.
- `goal` is a non-empty string.
- `steps` is an array with 1 to 20 entries.
- `assumptions` and `constraints` are bounded string arrays.
- `budget` is present and within hard caps.
- Unknown top-level keys are rejected to avoid hidden instructions.

### Step identity and graph

- Step IDs match `^[a-z][a-z0-9-]{0,63}$`.
- Step IDs are unique.
- `dependsOn` references an existing step.
- No self-dependency.
- No cycles; validator computes topological order.
- Verification step IDs reference existing `verify` steps.
- Maximum dependency depth is 8.

### Kind and capability

- Phase 2 allows only `model`, `human`, and `verify`.
- `tool` and `delegate` are rejected with `STEP_KIND_UNSUPPORTED`.
- No step may carry executable commands, shell strings, or native bridge calls.
- If a capability catalog is supplied, every referenced capability must be allowlisted.

### Budget and limits

- `maxSteps` must be at most 20.
- `maxModelCalls` must be at most 2 for a planning attempt.
- `maxTokens` and `maxWallTimeMs` must fit the server configuration.
- The runtime independently enforces attempt count and timeout; model-provided budget cannot raise the hard limit.

### Acceptance

- Every step has at least one acceptance entry.
- Acceptance types are allowlisted.
- No arbitrary shell or executable acceptance type.

### Persistence guards

- The repository must enforce one active plan per run in a transaction.
- Old plans and events are append-only.
- A rejected plan remains queryable but is never executed.

## 7. AI error, retry, and iteration policy

### Error taxonomy

| Error | Retry |
|---|---|
| Provider timeout | Transport retry with backoff |
| Provider 429 | Transport retry with backoff and jitter |
| Provider 5xx | Transport retry with backoff |
| Provider 4xx except 429 | No retry |
| Malformed JSON | One repair call |
| Schema-valid JSON with validation errors | One repair call |
| Validation errors after repair | Terminal failure |
| Budget exceeded | No retry |
| User cancellation | Abort and no retry |
| Service shutdown | Abort and no retry |

### Bounds

- Initial generation: 1 model call.
- Structural repair: at most 1 additional model call.
- Transport retries: at most 2 per call, with 250 ms and 500 ms backoff, capped at 2 s, with jitter.
- Total planning model calls per request: hard cap 4.
- Total planning wall time: hard cap 60 seconds.
- Plan revisions: at most 3 versions per run in Phase 2; further revisions require an explicit new run or an approved higher limit.
- No retry after cancellation, pause, or shutdown.

### Events and errors

- Planning failure before a plan exists: `run.failed` with a redacted payload:
  `{ phase: "planning", code, attempts, providerStatus? }`.
- Plan rejected after a persisted candidate: `plan.rejected` plus `run.failed`.
- Raw model output, prompts, API keys, and provider headers are never persisted.
- Error messages are redacted through the existing vault redaction path.

## 8. Revision strategy

- A revision is a new `plans` row with `version + 1`; old rows are never updated except for status transition to `superseded`.
- Old events are never rewritten or deleted.
- The new plan is validated as a complete replacement, not as a patch.
- `plan.revised` records the old plan ID, new plan ID, reason, and version.
- Completed step history is preserved in old plan rows and events.
- Phase 2 allows revision while the run is `planning` or while it is `running` with no executor steps started. Since Phase 2 has no executor, no step is running.
- Mid-run revision during active tool execution, approval waits, or verification is Phase 6 and is out of scope.
- A revision barrier and instruction-change matrix are required before Phase 5 execution.

## 9. Implementation steps

### Step 0: Phase and contract decisions

Approve:

- whether this is roadmap Phase 4 planning or a planning-only Phase 2 slice,
- plan contract location and version,
- step kind strategy,
- real provider versus fake-only,
- revision scope,
- API endpoints and feature flag.

No code until this is resolved.

### Step 1: Plan schema and validator

Files:

- `src/shared/contracts/plan.ts` if approved,
- `src/service/planner/plan-schema.ts`,
- `src/service/planner/plan-validator.ts`,
- `tests/service/planner/plan-validator.test.ts`.

Scope: pure validation, no model, no DB.

### Step 2: Planner port and fake model

Files:

- `src/service/planner/planner-port.ts`,
- `src/service/planner/fake-planner.ts`,
- `src/service/planner/raw-plan-parser.ts`,
- tests for valid, malformed, timeout, 429, and cancellation.

### Step 3: Planning context and prompt builder

Files:

- `src/service/context/planning-context.ts`,
- `src/service/planner/planning-prompt.ts`,
- tests for bounded context, delimiting untrusted input, redaction.

### Step 4: Run Engine planning integration

Files:

- `src/service/runtime/run-engine.ts`,
- `src/service/planner/plan-repository.ts`,
- `src/service/planner/planning-service.ts`,
- tests for `queued -> planning`, plan persistence, events, CAS, and failure.

### Step 5: Retry and repair policy

Files:

- `src/service/planner/planning-retry.ts`,
- tests for malformed output, validation repair, transport retry, budget exhaustion, cancellation.

### Step 6: Revision scaffold

Files:

- `src/service/planner/plan-revision.ts`,
- tests for new version, supersession, unchanged old events, and revision limit.

### Step 7: API and feature flag

Files:

- `src/service/api/server.ts`,
- `src/main/service-supervisor.ts` if a proxy method is required,
- `src/preload/service-api.ts` if the endpoint is exposed,
- tests for auth, validation, feature-flag off, and duplicate requests.

### Step 8: Regression

- All Phase 1 tests.
- Legacy chat with flag off.
- Service with planner flag off and on.
- No tool execution.
- No schema or shared-contract regression unless approved.

## 10. Test strategy

### Unit

- Golden valid plans.
- Missing required fields.
- Unknown top-level keys.
- Duplicate IDs.
- Missing dependencies.
- Self-dependencies.
- Cycles.
- Unsupported step kinds.
- Missing acceptance.
- Over-budget plans.
- Topological ordering.
- Revision versioning and supersession.

### Integration

- Fake planner success.
- Malformed JSON followed by repair.
- Validation error followed by repair.
- Repair failure.
- Provider timeout.
- 429 retry.
- Cancellation during planning.
- Pause during planning.
- Plan persistence and event order.
- Revision preserves old plan and event rows.
- One active plan per run.

### Security

- Prompt injection in instruction or attachment context does not create tool/native steps.
- Plan cannot include disallowed step kinds.
- Raw provider output is not stored.
- API keys and tokens never appear in events.
- Unauthenticated planning calls are rejected.

## 11. Risks

| Risk | Impact | Mitigation |
|---|---|---|
| Phase numbering conflict | Implementation starts on the wrong prerequisite | Resolve before Step 1 |
| Plan contract change | Affects Phase 1 consumers | Version the plan document; approval required |
| Step kind mismatch | `run_steps` cannot represent model/human/verify | Do not materialize steps in Phase 2 |
| No provider abstraction | Duplicates legacy AI client | Implement roadmap Phase 2 provider first |
| No context engine | Planning quality is poor | Start with bounded goal/instructions; defer retrieval |
| Model JSON instability | Frequent repair/failure | Strict schema, one repair, fake-provider tests |
| Prompt injection | Disallowed steps or hidden instructions | Reject unknown fields/kinds; no execution |
| Duplicate planning requests | Multiple active plans | CAS, one-active-plan transaction guard, idempotency |
| Revision semantics | Mid-run changes unsafe | Limit to pre-execution; full revision Phase 6 |
| Budget cost | Planning can be expensive | Hard call/token/time limits |
| Model overreach | Model sets status or completion | Status only from runtime |

## 12. Decisions requiring approval

1. **Phase mapping**: treat this as roadmap Phase 4 (recommended), or approve a planning-only Phase 2 slice with a fake provider.
2. **Plan contract**: approve `PlanDocumentV1` and a new `src/shared/contracts/plan.ts`, or constrain the planner to the existing narrow `PlanDocument`.
3. **Step representation**: keep rich plan steps only in `plans.plan_json` for Phase 2, or add a migration and extend `StepKind`.
4. **Provider scope**: require roadmap Phase 2 provider abstraction first, or use a fake planner for this slice.
5. **Revision scope**: pre-execution revision only, or allow active-plan revision before Phase 5.
6. **API surface**: approve `/v1/runs/:id/plan` and `/plan/revise`, or reuse an existing endpoint.
7. **Feature flag**: propose `EMPLOYEE_AGENTS_AI_PLANNER=1`, default off.
8. **Budgets**: approve 20 steps, 2 planning calls per attempt, 4 total calls, 60-second wall time, 3 plan versions.
9. **Event names**: use existing `plan.*`/`run.*` events, or add planning-specific events.
10. **Context scope**: goal and instructions only in this slice, with full context engine deferred to roadmap Phase 4.

## 13. File impact proposal

New, subject to approval:

```text
src/shared/contracts/plan.ts
src/service/planner/plan-schema.ts
src/service/planner/plan-validator.ts
src/service/planner/planner-port.ts
src/service/planner/fake-planner.ts
src/service/planner/raw-plan-parser.ts
src/service/planner/planning-prompt.ts
src/service/planner/plan-repository.ts
src/service/planner/planning-service.ts
src/service/planner/planning-retry.ts
src/service/planner/plan-revision.ts
src/service/context/planning-context.ts
tests/service/planner/*
```

Modified, subject to approval:

```text
src/service/runtime/run-engine.ts
src/service/api/server.ts
src/service/main.ts or service runtime composition
src/main/service-supervisor.ts and preload only if the API is exposed
```

Must remain unchanged in this design:

```text
src/shared/contracts/service.ts unless Option B is approved
src/service/db/migrations/*
src/main/db.ts
vite.config.ts
src/renderer legacy chat
src/main/agents/ai-gateway-client.ts legacy path
```

## 14. Document placement

Plan mode requires this document to live in `~/.commandcode/plans/phase-2-ai-planning-engine-design.md`.

After Bos approves the design, the canonical repository copy should be placed at:

```text
docs/agent-harness/phase-2-ai-planning-engine.md
```

No implementation should begin until that canonical copy and the open decisions are approved.
