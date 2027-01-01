# Cursor SDK as a Pi model provider

## 0.2.x provider contract

This page defines the current contract. The [README](../README.md) describes configuration and recovery.

| Owner       | Responsibility                                                                                                                               |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Pi          | Authoritative history, steering, compaction, branching, model changes, retries, tool approval and execution.                                 |
| Provider    | Model catalog and routing, authentication integration, translation between Pi messages and SDK requests, streaming events, usage and errors. |
| SDK adapter | Capture tool requests without executing them, manage run cancellation and cleanup, and translate SDK events.                                 |
| Extension   | Host registration compatibility, loop policy, commands and diagnostics.                                                                      |

The extension depends on the provider, not the reverse. Keep `pi-coding-agent` imports, including types, out of the provider and adapter. These are responsibility boundaries, not a requirement to create separate packages.

### Source boundaries

- `src/run-contract.ts` contains types only. The provider, adapter and parked loop share `CompletionRequest`, `CompletionResult` and `CapturedCall` through it. It also declares `CursorRun`, which the parked loop uses, and `ParkClient`, which the adapter uses. The adapter and loop do not import each other, even for types.
- `src/cursor-run.ts` turns one SDK Run into a `CursorRun`: the first reply, `resume` with a batch of results, `stop`, and the first cause that ended the Run. It alone owns that cause, the Run's unreported usage and its abort signal. `ParkClient` connects it to `src/bridge.ts`, `src/summary-watch.ts` and `src/tool-capture.ts`; the parked loop never sees it. Recording a Run's usage and confirming cancellation are independent operations on that interface.
- `src/park-loop.ts` keeps Pi's side: the identity, history and batch that the next request must match, and whether a request has claimed the Run. The provider passes it the function that opens a Run.
- `src/summary-watch.ts` observes the SDK summary stream of one Run. `src/bridge.ts` reads its status and drains it.
- `src/model-catalog.ts` holds the catalog in use and refreshes it. The provider reads it once per request.
- `src/usage.ts` reconciles SDK calls, converts token buckets, and calculates a proposed split without reading a Pi session. The provider accepts an optional `StageUsage` callback. Only `src/context-usage.ts` binds it to the extension API and commits the split. A standalone provider still emits full usage.
- `src/compaction.ts` classifies Pi compaction and branch summaries and builds text-only prompts. It depends on Pi AI, not the coding-agent host. `src/index.ts` binds the lifecycle handlers.
- `src/index.ts` composes the extension. `src/registration.ts`, `src/context-usage.ts`, `src/loop-guard.ts` and `src/trace-sink.ts` stay on the host side. The package still exports only the extension, not a standalone provider.

### Summaries

`src/compaction.ts` recognizes Pi summary requests by the exact `session_before_compact` or `session_before_tree` signal plus `cacheRetention: "none"`, not by searching a user's messages. Each extension tracks compaction signals weakly. Tree navigation has its own weak reference only when Pi requests a summary of a nonempty branch. `session_tree` and `session_shutdown` clear it; compaction success or failure clears only compaction signals. A cancelled or failed navigation may not emit that event, so the next navigation replaces it even without a summary. Other signals never qualify. Both halves of a split turn and Pi retries can share the signal. A recognized request requires the system/user text shape without tools. It skips loop notes, replay JSON, parked tickets, text leases and usage splitting. It still uses the provider's payload hook, SDK deadlines, normal accounting and disposal. Pi owns summary updates, file lists, retry policy and checkpoint persistence.

Separately, the SDK can summarize a running conversation. While Pi owns outstanding results, the Run remains invalidatable, never resumable from that event. After verified callback delivery, a summary locks capture to text only. A start, listing or callback at that boundary blocks delivery. A resumed terminal answer waits at most 100 ms for the stream observer to drain; a summary also requires a non-fallback completion, a finished Run and nonempty final text. Cancellation, observer failure and ambiguous handoffs never grant replay permission. A reported finished Run is counted once even when a late observer failure prevents accepting its reply.

### Handoff modes

The extension defaults to parking (`PI_CURSOR_SDK_PARK_TOOL=multi`). `PI_CURSOR_SDK_PARK_TOOL=0` selects cancel and replay. Neither path permits SDK callbacks to execute Pi tools. Park requires a session ID, a user turn and active tools. Ineligible new requests use ordinary replay. That fallback does not authorize replay of an invalidated parked handoff.

| Mode              | When Pi gets a call               | How Cursor receives results                      |
| ----------------- | --------------------------------- | ------------------------------------------------ |
| `multi` (default) | While SDK callbacks wait          | The matching Pi completion resumes the same Run. |
| `0` (replay)      | Only after confirmed cancellation | A fresh Agent receives the projected history.    |

`src/index.ts` reads configuration and registers lifecycle handlers. `src/provider.ts` translates Pi streams, `src/tool-capture.ts` collects callbacks, and `src/park-loop.ts` checks the session, request identity, projected history and complete batch before resolving any callback. `src/bridge.ts` drives the Run and reports how it ended. `src/agent-owner.ts` acquires the workspace, Agent and Run, and cancels, disposes and removes them, including values that arrive after an abort. Cross-turn reuse in `src/text-reuse.ts` is separate and excludes tools. A foreign explicit session cannot take over a parked owner. When text reuse alone is busy, a competing text request forgoes reuse and sends the full projection; it does not borrow the active Agent.

On a parked continuation the provider still projects Pi's current history, checks the tool declarations and validates the whole batch. `park-loop.ts` serializes and hashes the projected prefix once per request. A copy closed with `]` verifies the previous snapshot. The original appends the projected assistant and results in Pi order before `onPayload`; the callback order and any loop note are not history. Only the digest survives as verification state. No mutable message or schema is trusted by object identity.

**Shortened results:** The parked loop hashes the projected history before any shortening. `shortenOldResults()` runs only when the provider renders a full replay, because which results count as recent changes with every batch and would otherwise break the digest. It keeps results after the second-to-last assistant message in full, because a call held from an earlier model step reaches Pi as its own batch before the model has read the previous results. If calls are held twice in a row, unread results outside the newest 10 and the newest 64 KiB can still be shortened.

`src/registration.ts` supplies `checkToolLoop` as extension policy. It reads Pi’s original transcript before trimming, payload hooks or SDK delivery. For `multi`, the three-turn reminder goes into a copy of the last result in capture order. Five identical batches stop the Run before any fifth-batch callback resolves. The fifth Pi execution has already happened: this is not a transaction or permission check.

**Batch completeness:** `batch-state.ts` tracks top-level step boundaries, an optional `tool-requests-listed.callCount` and distinct `tool-call-started` markers. Marker IDs and custom-tool IDs need not match. A listing is a consistency check, not a source of calls. The counts are not added. Every declared count must be a nonnegative safe integer. The count used for completeness must match the captured batch. After a step boundary, multiple distinct usage IDs or multiple distinct marker model IDs block handoff.

**When pairing is required:** Once starts are present, require equal counts and a one-to-one pairing (`paired()` in `src/batch-state.ts`), even within ordinary grace. A missing start remains incomplete regardless of arrival time. Callback-only batches remain supported. Only cancel-and-replay tolerates count differences for unrelated, unlisted non-MCP markers. `paired()` checks tool call IDs first without overriding contradictory MCP data. For disjoint IDs, match `custom-user-tools` MCP wire names and arguments one-to-one, accounting for multiplicity. A callback without an ID cannot be paired. A carried batch without a shared, nonempty `modelCallId` still needs a positive listing and exactly that many distinct starts. Pairing never creates, releases or reorders callbacks. Count checks alone are not enough once both channels have a complete set.

**SDK 1.7.0 observations:** These orders are observed, not guaranteed. The local SDK 1.7.0 wraps `model-call-completed` with a synthetic step close. A listing can precede that close and its tool starts can follow it. Carry pending evidence across one adjacent `step-completed` → `step-started` boundary only after observing model completion. Require a tool start in the new step, except for held calls as described below. When the SDK omits the count, a request can still arrive after the batch was handed off.

**Why only `mcp_tool_call` is enabled:** The SDK's `mcp` group also enables Cursor's own helper calls: `get_mcp_tools`, `list_mcp_resources`, `read_mcp_resource` and `mcp_auth`. SDK 1.7.0 drops the start events of all four. A live probe showed that the server counts `get_mcp_tools` in `tool-requests-listed`; the other three were not observed. A step that mixes a helper call with Pi's calls would list more calls than the bridge can see, and the batch could stop with `missing-callbacks` or `listing-conflict`. The bridge therefore enables only `mcp_tool_call`, which covers Pi's tools. The model used `get_mcp_tools` to look up tool parameters, so the replay carries the full definitions instead. The counts below were recorded with the whole group enabled. A helper call alone in a step also produces `step/list:1/usage/end` before the next step, so some of the listings read as generation counts may have been helper calls. That is an inference. The bridge keeps the checks, because any listed count must match before a handoff.

**Calls to unknown tools:** The model writes tool names as free text. The SDK answers a call to a name outside `customTools` itself, without a callback, and Cursor then reports it with `tool-call-completed` and an error result. Two live probes on Grok gave `step/mcp/mcp/list:2/call/done` with such a call beside a valid one, before any usage report. The other rules for pairing in this section are more tolerant than that. A batch with an unknown call must match the observed form exactly:

- Every start, callback, listing and error arrives in one step, before its usage report and its end. The evidence must begin with that step. A separate dispatch after a plan, a step that started while Pi executes, and the rest of a step after the results were returned therefore do not qualify.
- The listing equals the number of starts, and all starts carry the same model-call ID.
- Every callback follows its own start, has its ID and arrives once.
- All starts are MCP starts that name Pi's tool server and the tool, with arguments equal to those of the callback. Missing arguments count as none. No earlier start or completed tool of the Run has the same ID.
- `rejects()` in `src/batch-state.ts` accepts an error only after its start, for a name that the bridge did not offer, and with the provider, name, arguments and model-call ID of the start. Before the handoff, any other completion for a call of the batch excludes it.

Any other batch with an unknown call stops as incomplete, and so does one with an error from a tool that Pi did offer. Pi never sees the unknown call. If all calls of a step were rejected and the step reported usage and its end, the next step starts new evidence. Without the usage report, a further step stops the Run with `step-boundary`; a reply that ends there is accepted. The IDs of rejected calls stay reserved for the whole Run like those of other calls. The wait up to `PI_CURSOR_SDK_MCP_WAIT_MS` applies in both modes. Cancel-and-replay enters it only if the listing equals the starts and only such calls are outstanding, and does not check this again when the step reports usage. It exists because the probes saw the error about 0.5 s after the listing. Two forms are not checked, because no probe showed them: an ID that appeared before only in a partial update, and a step that starts again with the same step ID.

**Final text:** The SDK's final text is only the last uninterrupted text of the whole Run. Thinking, a completed tool and an appended user message end such a text. `reply()` in `src/tool-capture.ts` prepares a nonempty final text for the comparison with the streamed text by putting in front what the current message streamed before its last text. The bridge can miss where that text starts if a stream hook failed, or if the text began in an earlier message and goes on after the tool results. The reply can then fail with `Cursor final text disagreed with streamed text.` If the model writes nothing after the tool results, the final text is usually a text from earlier messages. If they showed all of it, `reply()` drops it, and the message ends without text. Otherwise the message shows it in full, because `pi -p` prints only the last message. A blank final text is still an error in this case, unless the message shows other text. `tests/tool-batches.test.ts` covers the event orders in detail.

**Output while a call waits:** A message takes no more text or thinking once a callback arrives whose ID already has a start, once any start follows the first callback, or, if neither happens, one second after the last update. In `multi`, `tool-capture.ts` holds later output. `showNextHeld()` puts it at the start of the next message, in its order, before the Run gets the tool results. If the tool call cut a text in two, the next message shows that text from its start, because `pi -p` prints only the last message. If only blank text was cut off, the text is repeated only if the model writes nothing more. If the SDK starts a new text right after held text or an appended user message, the bridge inserts a blank line, because Pi joins text blocks without a separator, for example for `/copy`. The stream hook sees this output at that time. If the hook fails or the Run ends meanwhile, the hook gets no more output, the Run stops and the results are not returned. Cancel-and-replay drops such output together with the cancelled Run.

**Generation and dispatch counts:** Both `step/list:3/usage/end/step/mcp/mcp/list:2/call/call` and `step/list:2/usage/end/step/mcp/mcp/mcp/list:3/call/call/call` have been observed. Neither order is an SDK guarantee. The bridge recognizes a separate dispatch listing only when:

1. The closed generation step has a positive listing and a model completion, but no tool starts or callbacks.
2. The adjacent step reports only MCP starts. Generation and marker model-call IDs are nonempty, distinct across channels and consistent within each channel.
3. The dispatch count follows exactly that many distinct starts and precedes every callback. Every start must then pair with a callback.

The dispatch count determines completeness. The larger count remains binding for capacity. A listing before the starts, a callback before the new listing, a shared model-call ID or a non-MCP start cannot replace the earlier count. A changed count in those cases produces `listing-conflict`, even if the eventual callbacks match it. A skipped step, another transition or missing evidence prevents handoff. Before a handoff, nothing resets a pending batch. Afterwards, a verified resume does, and so does a new step as described below. A finished response or cancel-and-replay handoff cannot bypass an outstanding listing.

**Repeated generation steps:** SDK 1.7.0 has also sent `step/list:2/usage/end/step/list:2/usage/end/step/mcp/mcp/mcp/list:3/call/call/call`: a second generation step before the dispatch. A step that follows a closed generation step counts as another one only if it has one positive listing width and one nonempty model-call ID, in either order, and closes without a tool start or callback. Each replaces the previous one. After a repeated generation step, only a dispatch listing that meets the three conditions above permits handoff, and its starts must not carry the ID of any earlier generation. Once a callback arrives without that listing, the batch stops with `step-boundary`. Capacity uses the largest count seen in any of these steps.

**Requests after a handoff:** While Pi executes a `multi` batch, `tool-capture.ts` holds a new start or callback instead of stopping. Pi's results go back first. The held calls then form the next batch in the same Run, under the ordinary waits. The evidence of the step stays in use, so a listing of the whole step must equal the handed-off and held calls together, and every start and callback must still pair. If the handed-off batch had only a generation listing, a wider dispatch must still list its exact count before the held callback. A start or listing that nothing follows gets the same bounded wait after the results are returned, then stops the batch.

**Steps that close during a handoff:** The local SDK closes a step when its model call completes and opens the next one on any later output, including the completion of a tool whose result was just returned. Held calls that already pair, and match any listing, therefore stay ready when the adjacent step starts, and that step starts new evidence. A call held in such a step needs a start. If the closed step only lacks callbacks for starts it already has, they may follow in the adjacent step. A listing there is a `listing-conflict`, because it could count the calls of either step.

The bridge stops at once with `late-call`, `late-marker` or `late-batch` if an ID repeats, a callback has no ID, a start is not a Pi tool, the handed-off callbacks had no starts, or no later event could resolve the evidence. The start and callback IDs of a handed-off batch stay reserved for the rest of the Run, so a repeated call also stops after its result was returned. The exception is a repeated start that the current evidence still holds after the results are back, for example because calls of its step are outstanding: it is counted once. A hard limit counts held calls and stops with `capacity`. An error for a stop during execution carries the counts and events; after the results were returned it names only the reason. Steering, rollover, compaction and abort discard held calls; they never reach Pi. None of this undoes Pi operations.

**Callback timing:** `tool-capture.ts` alone holds callback promises. After the first callback it drains queued work until eight quiet turns or 64 turns in total. A known deficit in a `multi` batch (or a listing in another mode) and a narrowed dispatch share one extra deadline of at most 250 ms. Completion wakes an ordinary deficit wait. A narrower dispatch keeps the grace period even after matching to catch extra late calls. Conflict, abort or close wakes either wait. Neither the wait nor a notification substitutes for `execute()`. With no count, arrival order is inherently ambiguous: an entirely unannounced late request cannot be ruled out before the first handoff. Invalidating a parked Run does not roll back Pi operations.

**Outstanding MCP starts:** The local 1.7.0 client can hold execution for a conversation checkpoint after emitting a tool start. Its five-second fallback depends on continued stream activity, not a guaranteed delivery time. This is distinct from Pi compaction. In `multi`, or while a listed batch only lacks the errors of calls to unknown tools, after ordinary grace expires, a deficit of callbacks against actual MCP starts can extend that same deadline to `PI_CURSOR_SDK_MCP_WAIT_MS` (6000 ms by default). A listing alone, a narrowed but complete group, mixed marker model IDs or a known foreign provider cannot trigger the extension. `250` disables it. No arrival resets the deadline. Completion, conflict, close or abort wakes the wait. The bridge still requires a one-to-one match after extension and never executes an incomplete prefix. `mcp-wait=yes` records entry into the extension, not a confirmed cause. Both phases count as one callback wait.

**Listed MCP prefix:** In an open explicit step the first listing can follow some MCP starts but precede every callback. If the listing is wider and all observed starts and callbacks pair at the ordinary deadline, wait for the rest under that same MCP deadline. For `step/mcp/list:2/call`, `paired=yes` describes the first pair only. This does not establish checkpoint delay. A deficit can change from an outstanding callback to a missing pair without restarting or ending the wait. During this extension either half of a later pair can arrive first; never accept a partial group, lower the count or complete it using another step.

**Why a missing pair stays unresolved:** In the inspected local SDK 1.7.0, `tool-requests-listed` forwards an interaction update's `callCount`. The custom tool executor instead looks up the requested tool on a separate execution path. The checkpoint gate can hold execution messages but does not manufacture a missing start. A trail such as `step/mcp/mcp/mcp/list:4/call/call/call` proves neither four dispatches nor a three-call batch. There is no evidence here that the fourth pair was delayed by the gate. Retain the original count even after the timer fires.

**Wait diagnostics:** Capture records the wake reason, not an inference from wall time. The ordinary and extended timers use one monotonic origin. Freeze the result before cleanup if a terminal Run wins during a wait. Public durations use seconds with two decimal places (capped at `99s+`) to avoid matching retryable HTTP codes; opt-in metrics retain the last measured wait in milliseconds. Neither the clock nor its diagnostic result authorizes a handoff.

**SDK error evidence:** `failures.ts` reads a structured code or a leading bracketed code, normalizing case for comparison without changing the SDK object. Structured codes win conflicts. Match only known service headings near the start of the message. A generic resource code can itself produce a `RateLimitError`; without independent limit evidence, an unidentified resource failure is `resource-exhausted`, not a personal quota diagnosis. The local `high-load` and `provider-connection` labels do not change the cancellation or replay rules.

**Recovery errors:** `failures.ts` classifies progress before cleanup. Pi receives the replacement reason and fixed stage/category labels. Only a rejection from the bridge's own batch check can add `failure.batch`. It snapshots the bounded reason, counts and event trail before cleanup, whether capture or terminal won the race, and whether this batch entered the callback wait. It never copies an SDK error message or payload. The wait flag resets on resume; unlike `performance.callbackWaits` it is not cumulative. `cursor-run.ts` preserves that diagnosis through a resumed callback. Caller cancellation and lifecycle invalidation remain separate. Pi must not retry a dispatched replacement automatically.

**Run capacity:** `config.ts` parses explicit settings once. `tool-capture.ts` evaluates hard limits separately from rollover. In `multi`, it counts unique callback IDs and rejected calls to unknown tools across all batches in one Run. For admission, add the larger of the announced and actual batch widths to the count **before** the batch. Never charge both a notification and its callback. A callback exceeding `maxCalls` (64 by default) invalidates the entire pending batch before handoff. There is no default batch reservation or count instruction in the prompt. At pause, a count of at least `rolloverAt` (32 by default) signals that the Run should be replaced, not that the batch is invalid. `park-loop.ts` validates all results by ID and name and uses the verified replacement path before waking any callback, never after a failed handoff. A bounded counter follows the owner through replacements and threshold checkpoints. Steering, tool changes and compaction take precedence without spending or resetting the capacity budget. Exhaustion disables capacity switches, not the hard limits. A new user chain starts with a new budget.

**Since 0.2.2:** Steering and tool updates can move a parked Run to a new Run. `park-loop.ts` separates only trailing user messages and explicit tool declarations, then checks the preceding identity, history and complete batch. A reservation blocks concurrent delivery. The replacement starts only after `onPayload`, confirmed cancellation, successful cleanup and a second check of lifecycle generation and abort signals. The prior callbacks are never resolved with results. `text-reuse.ts` releases an idle owner on shutdown or after a bounded idle interval; borrowing an owner disarms its timer.

Since 0.2.1, a successful Pi threshold compaction can authorize one fresh Run, not a callback on the old Run. This requires confirmation that the compaction interruption won the race with SDK termination and cleanup succeeded. The next request must match the original identity and complete pending batch. Ordinary history changes, manual compaction and overflow recovery do not authorize this transition.

### State transitions

The outer boxes show Pi and the inner boxes the Cursor SDK Run, for one session in `multi` mode:

```mermaid
---
title: "Pi and the Cursor SDK Run"
---
stateDiagram-v2
  state "Pi waits for input" as s0 {
    s1: No Run
  }
  state "Pi waits for a reply" as s2 {
    s3: Run writes text
    s4: Run requests tools
  }
  state "Pi shows an error" as s5 {
    s6: Run stopped
  }
  state "Pi executes tools" as s7 {
    s8: Run waits for results
    s9: Run waits, next request held
    s10: Run lost
    [*] --> s8
  }
  [*] --> s1
  s1 --> s3: user sends
  s3 --> s6: Run fails
  s3 --> s1: answer finished
  s3 --> s4: model requests a tool
  s6 --> s3: user sends
  s4 --> s6: Run fails or batch incomplete
  s4 --> s7: hand off [batch complete]
  s8 --> s3: replace the Run or return results
  s8 --> s6: results or replacement rejected
  s8 --> s9: model requests a tool
  s8 --> s10: Run fails
  s9 --> s3: replace the Run
  s9 --> s6: results or replacement rejected
  s9 --> s10: Run fails
  s9 --> s4: return results
  s10 --> s6: return results, or steer before a known stop
  s10 --> s3: steer after cleanup [Run stopped]
```

The chart leaves out user aborts, which lead from every reply or tool state back to waiting for input. A Run is replaced after steering, a tool change, a rollover or a threshold compaction. Pi's automatic retries, the event order within a batch and SDK summaries are not shown.

`prepare` selects one transition. It must not send, execute, or wake a callback. A ticket runs only after Pi’s payload hook accepts the request.

| Transition   | Condition and effect                                                                                                                                                                                                                       |
| ------------ | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `match`      | Same identity, history and complete results. Reserve once, then deliver in capture order.                                                                                                                                                  |
| `restart`    | Verified steering, tool updates or a reached rollover threshold. Reserve the old owner, confirm cancellation and cleanup, then enter `newChain`.                                                                                           |
| `compaction` | `prepare` removes the one-use snapshot on the first request after successful threshold compaction, even on mismatch. Summary requests during compaction cannot consume it. A verified batch enters `newChain` with the saved budget.       |
| `newChain`   | New eligible user instruction, steering after a stopped Run, results of another provider's tools, or verified replacement. Recheck generation, signals and exclusive ownership before dispatch. No active tools means no parked callbacks. |

**Loss during Pi execution:** Before cleanup starts, a failed Run with outstanding results records its fixed reason and observed usage. If no request has reserved those results, the parked loop keeps that Run as one failure receipt, with the request, projected history and handoff hashes and the batch width. The next matching Pi tool-result request receives that usage on its error exactly once, even if disposal already finished. Results that Pi returns with a tool or instruction update, but without a new user message, are handled the same way. Steering that arrives before cleanup ends gets the same error instead of a replacement; once cleanup has ended, it starts a new Run, and the usage of the lost Run is not reported. If the SDK may still be working on the lost Run after cleanup, the steering gets the same error too. The parked loop remembers such a Run, even after a lifecycle clear, until Pi's `before_agent_start` announces a new prompt or another Run replaces it. An extension that starts a turn also causes that event. Until then, requests of that session stop, with `unconfirmed` unless the recorded loss or a mismatch is still to be reported. That includes steering, queued follow-ups and automatic retries, but not requests without tools that do not follow tool results. Only the latest Run is remembered. If the request does not match, its error names the mismatch, still reports the usage and uses up the receipt. A lifecycle clear discards the receipt with its usage. A separate request leaves the receipt if it belongs to another session, does not return tool results or returns results of another provider's tools, even if that request fails. If it starts a new Run with tools, that Run replaces the receipt. Pi's `before_agent_start` also discards the receipt of a closed Run. Unlike a compaction checkpoint it cannot start a Run, deliver results or authorize replay. `tests/park-loss.test.ts` exercises the actual Pi loop with synthetic batches of 6, 6, 6 and 1 and an interruption during the final tool.

A lost parked callback cannot be reconstructed from a tool result alone. Stop on uncertainty; a new user instruction may start another chain. [User recovery instructions](../README.md#if-continuation-is-interrupted).

### Usage and idle deadlines

Each completed Run contributes its SDK total, not that total plus the model-call events. A failed or cancelled parked Run records observed model calls keyed by ID **within that Run**. `cursor-run.ts` holds this snapshot for a single consumer; once taken, cleanup cannot fill it again. Once a later request has reserved the Run, an earlier reply that is still finishing no longer takes it. A request that replaces the Run takes it before the new Run starts. If a request that reserved or opened the Run fails for any reason, `ticket.stop()` returns what nobody has reported yet, and the provider adds it to the failed reply. A mismatched request of the same session does the same: a checkpoint or receipt that does not match reports its usage directly, and `clearRequest()` returns the usage of the parked Run or checkpoint that it ends. It also returns the usage of a lost Run if its results fail before they are matched, for example because a tool returned an image; the error then names that failure. A request without a session, or of another session, that ends a Run or checkpoint does not get its usage. If the user aborts while Pi executes a tool, Pi ends the turn itself and that usage is not reported. Otherwise a one-use compaction checkpoint takes it, or the matching failed Pi reply via a one-use failure receipt when the Run is lost during tool execution. A prior `toolUse` reply is not mutated. A restart request receives the sum once even if cancellation cannot be confirmed, but only confirmed cancellation and successful cleanup permit a replacement. Recording usage never constitutes cancellation proof. A checkpoint carries numeric usage, never the old callback. There is no estimate for a missing parked report. Attempt metrics stay local to their SDK send; observed calls can be incomplete and are not billed cost.

The provider bounds `onPayload` and clears its timer before dispatch. `runCompletion` owns the SDK idle deadline from acquisition through parked waits, refreshing on forwarded deltas, summaries and resume. The provider waits on the bridge signal for stream hooks, without a second SDK timer. The Run keeps its original timeout while parked. The bridge clears the clock before bounded cleanup. Idle text-Agent retention is a separate timer.

### Session totals and context

Pi 1.12.0 uses a nonzero successful assistant total as a context anchor, plus estimated trailing messages. It also checks input including cache reads for overflow. Giving it the sum of all model calls can trip both checks. The bridge neither cancels compaction nor changes the window, reserve, retention or overflow policy.

- `usage.ts` compares distinct, ordered SDK completions with a finished Run. It requires valid integer counts and exact input, output, cache read, cache write, reasoning and total reconciliation. Duplicate or empty IDs, invalid counts and missing reports cannot establish the last call. Use the last observed call, not the peak, only after verification. It estimates the latest context, not the next request or billing.
- A successful replacement also separates the retired Run's observed usage. If the new Run is parked without a report, leave the assistant at zero and let Pi estimate from history. If the new Run cannot be reconciled, keep all **its** reported usage on the message. Failed and aborted replies keep the old accounting.
- The provider still returns the full usage. The extension (`context-usage.ts`) stages a one-use split in a per-instance weak map keyed by the exact assistant object. Only a matching `message_end` in the originating session can append `cursor-sdk-prior` and return a same-role replacement before Pi persists it. The record is the difference, not another copy of the total. If a synchronous listener throws, check for that exact usage object in the session entries, not just the latest entry. It counts in `/session` and the footer but contributes no model messages. Without `pi.appendUsage`, with `PI_CURSOR_SDK_SPLIT_USAGE=0`, or for standalone requests and summaries without a matching event, no split occurs. This does not migrate old entries.

### Acceptance tests

- **Dependencies:** `tests/architecture.test.ts` uses the project’s TypeScript module resolution to check the source graph, including type-only edges through `.mts` and `.cts` modules, for cycles, host dependencies and coupling between the SDK adapter and parked loop.
- **SDK event order:** `tests/sdk-contract.test.ts` replays normalized event orders from `tests/fixtures/cursor-sdk/<version>/` through `createBatchState()`. The test fixes the event order and outcome for each required scenario independently of the fixture. Replay checks intermediate evidence, final eligibility, capacity width and rejection reason, not elapsed time or actual SDK dispatch. [Upgrade procedure](live-validation.md#comparing-cursor-sdk-versions).
- **Context:** `tests/usage.test.ts`, `tests/context-usage.test.ts` and `tests/rollover-recovery.test.ts` check Pi threshold and overflow decisions, per-bucket conservation, unknown or contradictory data, session ownership and replacement handoffs.
- **Default park:** `tests/batch-state.test.ts`, `tests/tool-batches.test.ts`, `tests/continuation-lifecycle.test.ts`, `tests/park-loop.test.ts`, `tests/park-loss.test.ts` and `tests/park-compaction.test.ts` cover live ownership with an offline SDK, reservations, interruption, cleanup, verified replacements and usage.
- **Failure classification:** `tests/recovery-failure.test.ts` checks code variants, evidence precedence, redaction and Pi retry classification. `tests/park-loss.test.ts` exercises failures before and after result delivery.
- **SDK summaries:** `tests/park-loss.test.ts` verifies text-only completion after tool results, rejects new tool activity and incomplete or fallback summaries, and checks observer failures, usage and replay suppression with a fake SDK.
- **Pi compaction:** `tests/compaction.test.ts` checks manual, threshold, overflow, split-turn and branch summaries, isolation from conversation state and supported Thinking reductions. `tests/index.test.ts` checks disposal and lifecycle wiring. `tests/park-loss.test.ts` checks that a new instruction after loss starts fresh without redelivering results.
- **Replay only:** the fresh-provider test in `tests/provider.test.ts` discards the provider between tool request and result. This proves that replay needs neither session ID nor a live Run. It does not test park recovery.
- **External service:** see [bounded probes](live-validation.md#capacity-and-usage-probes) and [recorded observations](live-validation-results.md). Rehearsals do not establish live behavior.
