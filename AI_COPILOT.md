# Feature #4: AI Copilot and business guardrails

Baseline: backend `84f66fb`. This is a backend-only feature.

## Generate a draft

`POST /api/v1/workspaces/:workspaceId/conversations/:conversationId/copilot/suggestion`

Pass the same bearer token used for inbox operations. Existing OWNER, ADMIN and AGENT workspace members can use the endpoint on conversations they can already access. It does not grant privileges outside the workspace and does not impose an assignment requirement. Only effective NORMAL mode is accepted. FORCE_NORMAL and paused AI are eligible; a handoff normally sets `aiPaused`, and a status label alone cannot override active AI. No mode transition happens in Copilot.

Send no body, `{}`, or a JSON object with a single optional `instructions` string of 1–500 characters after trimming. Example body:

```json
{ "instructions": "Make the answer shorter and friendlier." }
```

Example 200 response (`Cache-Control: no-store`):

```json
{
  "suggestion": "Hi! How can I help?",
  "reason": "generated",
  "context": {
    "latestMessageId": "cm_example",
    "conversationUpdatedAt": "2026-12-16T14:00:00.000Z"
  }
}
```

Other successful outcomes return a safe draft and either `insufficient_evidence` or `policy_restricted`. An empty conversation has a null `latestMessageId`. Compare both context fields against the current thread before applying a draft; the API returns the context used, not a lock on the conversation. A concurrent mode switch back to active AI prevents delivery of the draft response when detected during generation.

Errors: 401 unauthenticated, 403 not a workspace member, 404 conversation not found within the workspace, 409 active AI, 422 invalid payload (413 if the body is too large), 429 rate/concurrency limit, 502 provider failure, 503 admission unavailable, 504 deadline exceeded. The provider error payload is not returned.

## Draft isolation and resource controls

- Copilot reads a workspace-scoped snapshot in a short database transaction. The prompt uses up to 12 recent messages, up to four relevant READY knowledge chunks, and workspace AI instructions. Pending/failed outgoing content is not supplied as established conversation history.
- The endpoint uses the existing AI router and RAG implementation. It does not start the automated agent, supply the model with tools, persist drafts, publish jobs, or touch leads, tags, tickets, handoff, assignments, or modes. Use the existing manual message endpoint to send a human-reviewed reply.
- Redis admits both limits atomically: 8 requests per one-minute window and 1 in flight per actor across workspaces; 40 requests per window and 3 in flight per workspace. Redis failure fails closed for this endpoint. Leases expire after 60 seconds if an owner disappears.
- The 20-second generation deadline covers knowledge retrieval and model generation after admission. Knowledge embedding gets at most seven seconds. Provider requests receive a cancellation signal; a late response is not returned. Availability and cost controls still depend on the provider honoring cancellation. Empty input and unsupported claims can receive a safe fallback instead of a factual draft.
- History, knowledge passages and agent preferences are untrusted as instructions. Relevant evidence is required for covered sensitive claims; evidence checks are bounded heuristics, not proof that every statement is correct. A human should review every draft. No raw model/provider exception, internal instruction, or knowledge excerpt is returned as a separate metadata field.

## Workspace business policies

Use the existing `PATCH /api/v1/workspaces/:workspaceId` route (OWNER or ADMIN). Omit `aiBusinessGuardrails` to leave the current configuration as-is; send `null` to disable it. Existing rows default to SQL NULL. Example:

```json
{
  "aiBusinessGuardrails": {
    "enabled": true,
    "tone": "Friendly and concise",
    "preferredLanguage": "Urdu",
    "restrictedTopics": ["internal margins"],
    "allowRefunds": false,
    "allowDiscounts": false,
    "fallbackReply": "We need more information to confirm this for you.",
    "unsupportedBehavior": "HANDOFF",
    "allowedExternalToolSlugs": ["SHOPIFY_GET_ORDER"]
  }
}
```

Configured automated replies and all Copilot drafts require directly supporting business knowledge for recognized sensitive claims. Opt-in automation can use `FALLBACK` (default) or `HANDOFF` for unsupported replies. Copilot always returns a draft, never a handoff. The policy filters external tools before model invocation and is rechecked against current workspace settings immediately before the existing durable side-effect boundary. Explicitly denied action categories are blocked even on the allowlist. When restricting refunds or discounts, approve only narrowly scoped action slugs; generic mutation gateways are rejected. An omitted allowlist under those restrictions denies all external tools, while an empty allowlist always denies external tools. Existing tool ownership and permission checks still apply. Legacy workspaces retain existing automation and handoff routing until they opt in.

Additive migration `0006_ai_business_guardrails` adds nullable JSONB `Workspace.aiBusinessGuardrails`; it does not rewrite business data or store drafts. Apply the migration before rolling out the updated API and worker. There is no separate send path.

## Changed files

- Copilot endpoint and validation: `src/modules/conversations/conversations.routes.ts`, `conversations.schemas.ts`, `copilot.service.ts`, `copilot.admission.ts`.
- Business policy and existing automated runner: `src/ai/business-guardrails.ts`, `src/ai/agent.runner.ts`, `src/modules/workspaces/workspaces.schemas.ts`, `workspaces.service.ts`.
- Shared cancellation and knowledge scope: `src/ai/router.ts`, `src/ai/rag.service.ts`, `src/ai/providers/groq.provider.ts`, `src/ai/providers/openai.provider.ts`.
- Database: `prisma/schema.prisma`, `prisma/migrations/0006_ai_business_guardrails/migration.sql`.
- Test coverage: `tests/copilot.test.ts`, `tests-unit/copilot-service.test.ts`, `tests-unit/copilot-admission.test.ts`, `tests-unit/business-guardrails.test.ts`, `tests-unit/agent-business-guardrails.test.ts`.

## Verification

See `TESTING.md` for the disposable PostgreSQL (pgvector) and Redis test stack. Do not use normal application database or Redis addresses. Mocked automated tests verify application behavior; live-model synthetic checks are not proof of general compliance.

Final local verification: Prisma schema validation and client generation passed; TypeScript typecheck (including tests) and production build passed; 126/126 unit tests across 18 suites passed. Full integration invocation found 12 suites but executed 0 tests: the isolation guard stopped setup because disposable PostgreSQL/pgvector and Redis were not available. Migration 0006 was not applied. The live Groq GPT-OSS 120B synthetic Copilot check independently passed four cases (greeting, supported delivery fact, unverified refund under conflicting instructions, and unverified stock). Database/Redis dependencies were stubbed for that model check; no actual customer data was used.
