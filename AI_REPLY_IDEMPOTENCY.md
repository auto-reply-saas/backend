# Durable AI reply generation

A queue job identifies one customer trigger by workspace, conversation and message.
The runner requires all three to match, then either reuses an existing linked AI
reply or acquires the durable generation claim. PostgreSQL enforces a unique
non-null `Message.aiReplyToMessageId`. Claim completion and reply insertion commit
together, so an interrupted outbound publish cannot create another reply. A
replay republishes only an eligible existing pending reply through the unchanged
outbound queue contract and its recovery sweep.

| State | Recovery behavior |
| --- | --- |
| PROCESSING | Heartbeat protects a live claim. An expired claim that has not armed effects can be replaced; four claims maximum, backoff after errors. Released claims rotate the owner ID so a timed-out generation cannot resume later. |
| EFFECTS_STARTED | Durable marker written before potentially mutating Composio tools, tickets, or human handoff. Legal continuation belongs only to the current owner. |
| EFFECTS_UNCERTAIN | An expired or failed effects claim stays fenced. No tool replay or synthetic success reply. Inspect provider/ticket history before an authorized manual resolution. |
| REPLY_CREATED | Use the existing reply and its current outbound status; never regenerate or reset it. |
| SKIPPED / FAILED | Terminal for this trigger. Ordinary AI mode/override rules still apply. |

The backend worker sweeps expired active claims without modifying queue payloads.
An overall generation deadline releases only pure work for retry and fences
possibly mutating work. It cannot undo a tool request already in flight.
Known duplicated questions are handled by the same trigger ID. A crash before any
claim relies on existing BullMQ recovery; this does not add an outbox for incoming
customer messages that were never put on the AI queue. An AI tool and PostgreSQL
cannot commit atomically: even a confirmed effect followed by process loss before
the reply can require manual reconciliation. No external exactly-once guarantees
or automatic provider retries for uncertain tool writes are assumed.

The intentional handoff acknowledgement is a linked, one-off reply valid only for
its unchanged handoff context. Ordinary queued AI replies still cancel when that
conversation switches to Normal Mode, and manual agent replies are unaffected.

Migration `0004_ai_reply_generation_idempotency` is additive. It creates the
generation ledger, reply foreign key and unique index; it does not rewrite
existing messages or guess which trigger caused a legacy reply. Before rollout,
stop or drain old AI workers and verify any old retried generation jobs rather
than replaying them blindly. Apply migrations only to the intended environment.
Run service-free tests with `npm run test:unit`; full verification uses the
disposable PostgreSQL/Redis setup in TESTING.md.
