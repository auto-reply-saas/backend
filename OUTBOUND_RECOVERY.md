# Outbound delivery and recovery

Outbound messages committed by either producer can be recovered even if Redis is
down when the producer attempts to publish. PostgreSQL is the dispatch authority.
Each eligible BullMQ job uses the message ID and the persisted attempt count.
The existing worker process runs indexed, bounded scans every five seconds after
the previous scan finishes. It resumes after restart without needing an API call.
Concurrent scans may see the same work; job IDs and PostgreSQL compare-and-set
claims keep them from starting duplicate provider requests.

## API delivery states

| Status | Meaning |
| --- | --- |
| PENDING | No unresolved provider submission; waiting for dispatch or a proven-safe retry. |
| DISPATCHING | Owned by a short durable claim. The attempt is recorded immediately before calling its adapter. |
| SENT | The provider or local transport accepted the message; customer delivery is not confirmed. |
| DELIVERED | Positive provider delivery evidence. A native WhatsApp delivered/read callback can advance SENT to this state. |
| FAILED | A permanent rejection, bad configuration, or exhausted safe retries. Do not auto-resend existing FAILED rows. |
| UNCERTAIN | Submission may have happened; evidence may reconcile it, but automatic dispatch will not send it again. |
| CANCELLED | Not submitted; a disabled channel or current Normal Mode blocked dispatch. Manual agent replies are permitted in Normal Mode. |

The frontend should display UNCERTAIN as “Delivery unconfirmed,” never as failed
or as a send action. The API stays additive; frontend files are not changed.
An expired owned claim with no recorded submission may be recovered. An expired
submitted claim or legacy DISPATCHING row without evidence is quarantined as
UNCERTAIN. A late positive receipt for the exact same attempt can still settle it.
An in-flight request cannot reliably be cancelled by changing the workspace mode.

## Provider evidence and retries

Provider acceptance with a real message ID is stored atomically with the
delivery status. If that database write fails, a bounded Redis receipt is a
temporary fallback, not the dispatch lock. Redis receipts are checked before
the worker decides whether a stale attempt can be recovered. Absent, corrupt,
stale or mismatched receipts do not authorize a resend. Evidence-only scans
stop after their reconciliation window; later authoritative callbacks may
still update a known provider ID. A positive response arriving after the
worker deadline is persisted for the same attempt while the process is alive.
If acceptance is recovered from Redis, the worker also checks cached WhatsApp
delivery evidence; accepted WhatsApp records with a due time are scanned for
evidence only. Neither path sends a second message.

- Native WhatsApp and Instagram use explicit provider acceptance or known
  rejections. A definitive rate-limit rejection can retry; confirmed auth or
  input rejections do not. Network/unknown failures are uncertain.
- Native WhatsApp reconciles verified delivered/read callbacks by the WAMID and
  business phone number. Set META_APP_SECRET and subscribe to messages webhooks.
  If the callback comes before SQL stores the WAMID, Redis can hold the positive
  callback temporarily. Without an accepted WAMID, a callback cannot safely
  identify an uncertain attempt.
- Composio verifies the connected account before calling its send action.
  Proven preflight unavailability can retry; bridge errors after tool invocation
  are uncertain without authoritative rejection evidence. The adapter requires
  a recognizable upstream receipt. This change does not provision WhatsApp
  accounts or repair unsupported toolkit payloads; verify channel configuration
  and actual sends in an isolated provider sandbox before release.
- The web widget uses a stable local correlation ID; publishing a Socket.IO
  event does not prove the visitor received it.
- No external idempotency guarantee is assumed for these adapters. The stable
  message ID does not make a provider exactly-once. Do not blindly retry unknown
  sends; resolve them with authoritative provider evidence or authorized manual
  investigation. The system does not add a manual-resolution API in this task.

Safe provider retries are bounded to four submissions with exponential delays.
Deploy the additive schema migration before running the new backend and avoid
mixing old and new outbound workers. The migration builds indexes on Message;
plan for write-lock impact on a large database. Never apply it against a shared
or production database as part of testing. Use TESTING.md and the disposable
docker-compose.test.yml stack to run the complete integration suite.

Native WhatsApp status contract:
https://developers.facebook.com/documentation/business-messaging/whatsapp/webhooks/reference/messages
