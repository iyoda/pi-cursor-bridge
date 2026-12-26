# Cursor SDK as a Pi model provider

## 0.2.x provider contract

This page defines the current contract. The [README](../README.md) describes configuration and recovery. The [0.1.9 decision](architecture-v0.1.9.md) and [survey](tool-loop-survey.md) are historical, not acceptance criteria for the default mode.

| Owner       | Responsibility                                                                                                                               |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Pi          | Authoritative history, steering, compaction, branching, model changes, retries, tool approval and execution.                                 |
| Provider    | Model catalog and routing, authentication integration, translation between Pi messages and SDK requests, streaming events, usage and errors. |
| SDK adapter | Capture tool requests without executing them, manage run cancellation and cleanup, and translate SDK events.                                 |
| Extension   | Host registration compatibility, loop policy, commands and diagnostics.                                                                      |

The extension depends on the provider, not the reverse. Keep `pi-coding-agent` imports, including types, out of the provider and adapter. These are responsibility boundaries, not a requirement to create separate packages.

### Handoff modes

The extension defaults to parking (`PI_CURSOR_SDK_PARK_TOOL=multi`). `1` limits parking to one call; `PI_CURSOR_SDK_PARK_TOOL=0` selects cancel and replay. Neither path permits SDK callbacks to execute Pi tools. Park requires a session ID, a user turn, active tools and no forwarded output limit. Ineligible new requests use ordinary replay. That fallback does not authorize replay of an invalidated parked handoff.

| Mode                   | When Pi gets a call               | How Cursor receives results                                                 |
| ---------------------- | --------------------------------- | --------------------------------------------------------------------------- |
| `multi` (default), `1` | While SDK callbacks wait          | The matching Pi completion resumes the same Run. `1` permits only one call. |
| `0` (replay)           | Only after confirmed cancellation | A fresh Agent receives the projected history.                               |

`src/index.ts` reads configuration and registers lifecycle handlers. `src/provider.ts` translates Pi streams, `src/tool-capture.ts` collects callbacks, and `src/park-loop.ts` checks the session, request identity, projected history and complete batch before resolving any callback. `src/bridge.ts` owns Run termination and `src/agent-owner.ts` handles workspace cleanup. Cross-turn reuse in `src/text-reuse.ts` is separate and excludes tools.

`src/registration.ts` supplies `checkToolLoop` as extension policy. It reads Pi’s original transcript before trimming, payload hooks or SDK delivery. For `multi`, the three-turn reminder goes into a copy of the last result in capture order. Five identical batches stop the Run before any fifth-batch callback resolves. The fifth Pi execution has already happened: this is not a transaction or permission check.

**Batch completeness:** `batch-state.ts` tracks top-level step boundaries, an optional `tool-requests-listed.callCount` and distinct `tool-call-started` markers. Marker IDs and custom-tool IDs need not match. A listing is a consistency check, not a source of calls. The counts are not added. A declared count must be a nonnegative safe integer and match the captured batch. A conflict, an unresolved declaration at a new step or a missing callback prevents handoff. Only verified resume resets a pending batch. A finished response or cancel-and-replay handoff cannot bypass an outstanding listing.

**Callback timing:** `tool-capture.ts` alone holds callback promises. After the first callback it drains queued work until eight quiet turns or 64 turns in total. A known deficit in a `multi` batch (or a listing in another mode) gets one shared extra deadline of at most 250 ms, bounded by the preamble quiet setting. Completion, conflict, abort or close wakes the wait. Neither the wait nor a notification substitutes for `execute()`. With no count, arrival order is inherently ambiguous: an entirely unannounced late request cannot be ruled out before the first handoff. Invalidating a parked Run does not roll back Pi operations.

**Recovery errors:** `recovery-failure.ts` classifies progress before cleanup. The replacement reason and fixed stage/category labels, not arbitrary SDK text, reach Pi. `park-loop.ts` preserves that diagnosis through a resumed callback. Caller cancellation and lifecycle invalidation remain separate. Pi must not retry a dispatched replacement automatically.

**Run capacity:** `config.ts` parses explicit settings once. `run-capacity.ts` derives the automatic threshold and evaluates hard limits separately from rollover. In `multi`, `tool-capture.ts` counts unique callback IDs across all batches in one Run. For admission, add the larger of the announced and actual batch widths to the count **before** the batch. Never charge both a notification and its callback. A callback exceeding `maxCalls` (64 by default) or an explicit `maxBatch` invalidates the entire pending batch before handoff. There is no default batch reservation or count instruction in the prompt. Paired explicit caps retain the legacy reservation unless a valid threshold overrides it. At pause, `uniqueCalls >= rolloverAt` (32 by default) signals that the Run should be replaced, not that the batch is invalid. `park-loop.ts` validates all results by ID and name and uses the verified replacement path before waking any callback, never after a failed handoff. A bounded counter follows the owner through replacements and threshold checkpoints. Steering, tool changes and compaction take precedence without spending or resetting the capacity budget. Exhaustion disables capacity switches, not the hard limits. A new user chain starts with a new budget.

**Since 0.2.2:** Steering and tool updates can move a parked Run to a new Run. `park-loop.ts` separates only trailing user messages and explicit tool declarations, then checks the preceding identity, history and complete batch. A reservation blocks concurrent delivery. The replacement starts only after `onPayload`, confirmed cancellation, successful cleanup and a second check of lifecycle generation and abort signals. The prior callbacks are never resolved with results. `text-reuse.ts` releases an idle owner on shutdown or after a bounded idle interval; borrowing an owner disarms its timer.

Since 0.2.1, a successful Pi threshold compaction can authorize one fresh Run, not a callback on the old Run. This requires confirmation that the compaction interruption won the race with SDK termination and cleanup succeeded. The next request must match the original identity and complete pending batch. Ordinary history changes, manual compaction and overflow recovery do not authorize this transition.

### State transitions

`prepare` selects one transition. It must not send, execute, or wake a callback. A ticket runs only after Pi’s payload hook accepts the request.

| Transition   | Condition and effect                                                                                                                                                                                                                           |
| ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `match`      | Same identity, history and complete results. Reserve once, then deliver in capture order.                                                                                                                                                      |
| `restart`    | Verified steering, tool updates or a reached rollover threshold. Reserve the old owner, confirm cancellation and cleanup, then enter `newChain`.                                                                                               |
| `compaction` | `consumeCheckpoint` removes the one-use snapshot on the first request after successful threshold compaction, even on mismatch. Summary requests during compaction cannot consume it. A verified batch enters `newChain` with the saved budget. |
| `newChain`   | New eligible user instruction or verified replacement. Recheck generation, signals and exclusive ownership before dispatch. No active tools means no parked callbacks.                                                                         |

A lost parked callback cannot be reconstructed from a tool result alone. Stop on uncertainty; a new user instruction may start another chain. [User recovery instructions](../README.md#if-continuation-is-interrupted).

### Usage and idle deadlines

Each completed Run contributes its SDK total, not that total plus the model-call events. A failed or cancelled parked Run records observed model calls keyed by ID **within that Run**. `park-loop.ts` gives this snapshot a single consumer: the waiting Pi reply on failure, a validated restart request, or a one-use compaction checkpoint. A prior `toolUse` reply is not mutated. A restart request receives the sum once even if cancellation cannot be confirmed, but only confirmed cancellation and successful cleanup permit a replacement. Recording usage never constitutes cancellation proof. A checkpoint carries numeric usage, never the old callback. There is no estimate for a missing parked report. Attempt metrics stay local to their SDK send; observed calls can be incomplete and are not billed cost.

The provider bounds `onPayload` and clears its timer before dispatch. `runCompletion` owns the SDK idle deadline from acquisition through parked waits, refreshing on forwarded deltas, summaries and resume. The provider waits on the bridge signal for stream hooks, without a second SDK timer. The Run keeps its original timeout while parked. The bridge clears the clock before bounded cleanup. Idle text-Agent retention is a separate timer.

Pi 1.12.0 ignores failed and aborted assistant usage for context estimation, but uses a nonzero successful assistant total as a context anchor. A Run can contain many model calls, so its accounting total may exceed the nominal context window even when each individual call fits. The separate UI hint estimates projected Pi history without rewriting the usage fields or changing Pi’s compaction policy.

### Acceptance tests

- **Default park:** `tests/batch-state.test.ts`, `tests/listed-batch.test.ts`, `tests/continuation-lifecycle.test.ts`, `tests/park-loop.test.ts`, `tests/park-multi.test.ts` and `tests/park-compaction.test.ts` cover live ownership with an offline SDK, reservations, interruption, cleanup, verified replacements and usage.
- **Replay only:** the fresh-provider test in `tests/provider.test.ts` discards the provider between tool request and result. This proves that replay needs neither session ID nor a live Run. It does not test park recovery.
- **External service:** see [bounded probes](live-validation.md#capacity-and-usage-probes) and [recorded observations](live-validation-results.md). Rehearsals do not establish live behavior.
