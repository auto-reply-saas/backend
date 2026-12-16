# Composio channel lifecycle

The API persists the desired operation and local availability in a short database
transaction. Composio ownership lookup, trigger listing, registration and disable
run outside database transactions. A best-effort immediate attempt keeps legacy
response shapes useful. The existing backend worker also sweeps due or abandoned
records, using stable BullMQ jobs. PostgreSQL, not Redis, retains committed intent.

## Desired state and provider readiness

- **ACTIVATE:** The channel is pending/inactive until remote ownership and
  inbound readiness are confirmed. A confirmed unsupported trigger can remain
  active for outbound-only use; this is not proof of incoming messages.
- **DEACTIVATE:** PostgreSQL immediately sets `isActive=false`, before any remote
  operation. Inbound and new outbound attempts remain blocked even if a trigger
  is still remote-active. Already in-flight requests cannot be cancelled reliably.
- **DISCONNECT:** A Composio DELETE archives the channel locally and hides it
  from the channels API. Conversations, messages, and the account binding remain.
  Reconnecting the same verified account restores the same channel ID.
  Native channel DELETE retains its existing behavior.

Channel responses remain additive. `desiredActive`, `lifecycleStatus`,
`lifecycleVersion`, `disconnectedAt` and `metadata.triggerStatus` let the UI
distinguish requested state and confirmed external readiness. A 2xx response
does not mean remote triggers changed. Pending/partial/failed statuses should
not be displayed as fully ready. Archived records retain their lifecycle
status for operators and the recovery worker.

## Operation fencing and recovery

QUEUED → RUNNING → SUCCEEDED or UNSUPPORTED. RETRY and PARTIAL keep bounded
backoff and visible error counts. FAILED can be retried by a new authorized
request. A single PostgreSQL record tracks the latest version, operation ID
and claimed owner. Database-issued request time prevents an older slow
validation from overriding a later committed intent. Provider mutation calls
also recheck the current operation inside the existing per-account Redis
trigger lease. On DB failure, an expired claim is retried by reading actual
remote trigger state again, not assuming the earlier mutation failed.

If a stale operation already reached the provider, it cannot overwrite
local readiness. The current desired version is reconciled again, including
a delayed verification when an older call may still finish. Timeouts and
delayed provider success are not exactly-once acknowledgements. Repeated
remote failures eventually require operator review and an explicit retry.
An already-disabled account is ownership-checked before disabling its
triggers; revoked/unverifiable ownership does not permit blind remote actions.

The budget is six mutation-capable claims per operation, including abandoned
claims and delayed verification while there is budget left. PostgreSQL compares
the observed attempt count in the same update that acquires the claim. At
exhaustion no scheduled provider checks or mutation retries run; an expired
final claim is finalized without calling Composio. A confirmed late result
can settle only the same operation and attempt, without another provider call.
It cannot override a newer authorized intent. Remote state without confirmation
remains uncertain until a new authorized request establishes a new budget.

Migration `0005_channel_lifecycle_reconciliation` adds the lifecycle table,
due indexes and disconnect timestamp. Existing channels and message histories
are not migrated destructively. No frontend changes are required to run, but
UI readiness and archived status need follow-up presentation work. Run the
isolated stack from TESTING.md for migration/integration verification; APIs
and workers must use the new schema together.
