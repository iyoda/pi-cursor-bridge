# Live validation results

These are point-in-time observations, not release guarantees. For today’s defaults see [configuration](../README.md#configuration-and-defaults). For reproduction and stop conditions see the [checklist](live-validation.md).

## Coverage of the current `multi` path

No new live inference was run for 0.2.7, 0.2.8 or 0.2.9. For 0.2.10, three probes checked [hidden helper calls](#hidden-helper-calls-in-tool-counts) in parallel batches of three to five on Grok. The other observations below predate at least some of the current defaults. They are not an end-to-end validation of those defaults together.

| Scenario                            | Earlier live evidence                                                                                    | Offline coverage and remaining limits                                                                                                                                                                                                          |
| ----------------------------------- | -------------------------------------------------------------------------------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Parallel handoff                    | 0.2.3: two calls together. 0.2.6: `auto` generated a listing of one and dispatched three together.       | Growth, shrinkage, pairing and large batches are replayed offline. No live Grok validation of the fix.                                                                                                                                         |
| Rollover and chains                 | 0.2.3: forced switch at `MAX_CALLS=1`; separately, 12 dependent steps on **one** Run.                    | Default 32/64 boundaries and long chains crossing replacements are offline checks, not a live endurance trial.                                                                                                                                 |
| Delayed MCP delivery                | Incomplete event sequences motivated the tests. A missing event does not identify the cause or duration. | Six-second wait, changing deficits and missing pairs are tested offline.                                                                                                                                                                       |
| Fork, session change and compaction | Earlier CLI RPC checks exercised branching and summarization outside the current parked path.            | Lifecycle events and real Pi sessions with a fake SDK cover ownership and usage splitting. Switching a live parked session in the CLI remains unverified.                                                                                      |
| Pi summaries and SDK summaries      | Earlier compaction runs predate the isolated route.                                                      | Pi 1.12.0 with fake SDK responses covers manual, automatic, split-turn and branch summaries, and text-only completion after a verified internal SDK summary. Live quality, timing, reduced Thinking and observer drain latency are unverified. |

### Open checks

In addition to the unverified items in the table, these are open. Each needs separate approval and the [preconditions](live-validation.md#preconditions-and-stop-conditions).

- Shortening of older tool results by itself. Every live comparison so far combined it with compact tool definitions (names only in the replay), ran each arm once and used a larger limit than today's 4 KiB. Repeat the arms in alternating order.
- Memory use in long sessions.
- Long coding sessions with the current defaults that cross rollovers and use large parallel batches.

## Hidden helper calls in tool counts

**Passed 2026-12-30 (JST).** Pi 1.12.0, Cursor SDK 1.7.0, `cursor-sdk/grok-4.7-256k`, Thinking medium, `multi` with `PI_CURSOR_SDK_MAX_ROLLOVERS=0`. Two isolated synthetic probes with the same prompt, one SDK send each, no retries. A scratch copy of the SDK recorded the kind of every tool start, including the ones that it drops.

| Enabled tools   | Hidden starts                    | Listed counts | Pi calls executed |
| --------------- | -------------------------------- | ------------- | ----------------- |
| `mcp` (before)  | One `get_mcp_tools`, listed as 1 | 1, 3, 4, 5    | 12 of 12          |
| `mcp_tool_call` | None                             | 3, 4, 5       | 12 of 12          |

The SDK reported 43,990 and 40,940 tokens for the two Runs. The helper call was alone in its step, so the first probe did not stop. A step that mixes it with Pi's calls was not observed live. Such a mix could explain three reported diagnostics, each with one call fewer than listed (`4/3`, `3/2` and `5/4`), but those diagnostics could not have shown a helper call.

These two probes do not show that the model knows the tool parameters. The replay listed tool names only, the prompt named the one parameter, and in the second probe the model reported that its schema lookup was unavailable. The replay now carries the full definitions.

A third probe on the same day tested that change with the same versions and model, one SDK send and no retry. The prompt described four parallel calls to two synthetic tools without naming any parameter. One tool takes an array of objects. The model used every parameter name correctly, including the nested ones. It made no hidden call, the server listed 4, and Pi executed 4 of 4 without a validation error. The SDK reported 16,897 tokens.

## Reported rollover prefix (not a live probe)

A user-reported bridge diagnostic during rollover showed `step/mcp/mcp/mcp/list:4/call/call/call`: four requests listed, three MCP starts and three callbacks captured (`4/3/3`). Only that order and those counts are marked `observed` in the [SDK 1.7.0 fixture](../tests/fixtures/cursor-sdk/1.7.0/rollover-prefix.json). The diagnostic did not establish the elapsed wait, why it ended, or whether a fourth pair arrived later.

The [offline regression](live-validation.md#large-rollover-regression-offline) uses a fake SDK, forced rollover and shortened deadlines. Missing, delayed and interrupted handoffs are synthetic scenarios, not additional observations of the incident.

## 0.2.6: generation and MCP dispatch counts

**Passed 2026-12-27 (JST).** Pi 1.12.0, Cursor SDK 1.7.0, `cursor-sdk/auto`, Thinking off, default `multi`. The dispatch fix was tested before the subsequent parked-loss accounting changes. One SDK send, no retry, three observed model calls. The SDK reported `step/list:1/usage/end/step/mcp/mcp/mcp/list:3/call/call/call`. Pi executed all three synthetic requests in one batch, each callback returned once, and the final response matched the expected tokens in order. No extra callback wait or remaining bridge workspace. Elapsed time: 8,927 ms, excluding usage lookup. This was not a live Grok test. Separate offline tests reproduced both 2 → 3 and 3 → 2.

Pi and the SDK usage lookup both reported 22,653 tokens. One lookup after a 5.5-second delay reported 2.187 US cents raw cost and zero charged cents. This separately authorized, isolated probe used a one-send ceiling and a post-run cost check, not a guaranteed dollar cap. The snapshot may lag billing and does not establish the remaining subscription balance. The standard budget gate is unchanged.

## 0.2.3: parallel handoff, rollover and a 12-step chain

**Passed 2026-12-23 (JST).** Pi 1.11.0, Cursor SDK 1.7.0, `cursor-sdk/auto`, Thinking off. Three isolated synthetic probes, four SDK sends, no retries. Each probe returned its exact marker with no remaining bridge workspace. Elapsed time excludes the account usage lookups.

| Probe        | Sends | Pi tool executions | Observed model calls | Pi / reported tokens | Elapsed (ms) | Raw cost (US cents) |
| ------------ | ----: | -----------------: | -------------------: | -------------------: | -----------: | ------------------: |
| `parallel`   |     1 |                  2 |                    3 |      15,208 / 15,208 |        9,541 |              1.4876 |
| `rollover`   |     2 |                  1 |                    2 |        9,995 / 9,995 |       17,177 |              1.6586 |
| `long-multi` |     1 |                 12 |                   14 |      80,281 / 80,281 |       22,722 |              4.9910 |

The parallel calls arrived in one batch. With `MAX_CALLS=1`, the replacement received the prior observation without requesting the tool again. The cancelled Run contributed one observed model-call report; the replacement supplied its own Run total. No send lacked a usage report. The 12 dependent exchanges stayed on one Run. This does not establish behavior after hours of use, with other models, or with missing events.

A separately approved one-off test harness used the same bridge build, a four-send ceiling, and a post-probe raw-cost stop threshold rather than the standard balance-based gate. No change to the normal gate. One lookup per Agent after a ten-second delay reported 8.1372 US cents total undiscounted cost and zero charged cents. These snapshots can lag and do not establish a subscription balance or a hard spending limit.

The subsequent Pi 1.12.0 and TypeBox 1.4.12 development update was validated offline, not with new live requests.

## 0.2.2: steering and tool changes

**Passed 2026-12-23 (JST).** Pi 1.11.0, Cursor SDK 1.7.0, `cursor-sdk/auto`, Thinking off. Each isolated probe used one no-I/O Pi tool and two SDK sends. The first Run was cancelled, and the replacement sent the updated history. Both probes returned the exact expected marker without a second execution, retry or remaining bridge workspace.

- `steer` (12,172 ms): the response used the new prefix requested during execution.
- `tool-change` (28,174 ms): Pi removed the tool and the replacement answered using the prior observation with no active tools.

These are single functional checks, not performance comparisons. No cost lookup was made. Long-running recovery and parallel batches remain offline tests.

## 0.2.0 release candidate: Cursor SDK 1.7.0 and Pi 1.11.0

**Passed 2026-12-23 (JST).** Clean lockfile build on Node 26.15.1, `cursor-sdk/auto`, Thinking off. Three isolated synthetic probes, four SDK sends, no retries. All returned the expected markers exactly and left no bridge workspace. The two tool probes used only an in-memory test tool.

| Probe           | SDK sends | Pi tool executions | Observed model calls | Prompt bytes per send | Elapsed (ms) |
| --------------- | --------: | -----------------: | -------------------: | --------------------: | -----------: |
| `multi`         |         1 |                  2 |                    4 |                  1274 |        10465 |
| `tools-default` |         1 |                  1 |                    3 |                 17795 |        10246 |
| `text-default`  |         2 |                  0 |                    2 |               975, 68 |        10656 |

The dependent calls completed in one Run. The historical fixture produced a 16,509-byte result field including JSON framing and a 23-byte tool list. The second text turn used a delta and recalled the first marker. These are smoke tests, not a speed comparison. Parallel batches and long sessions remain offline-only checks.

## Configuration defaults: 16 KiB history, compact schemas and text reuse

**Live on 2026-12-23 (JST).** Isolated lockfile build on Node 26.15.1, Pi 1.9.0, Cursor SDK 1.5.6, `cursor-sdk/auto`, Thinking off. Compact schemas were the default at that time. Approved saved Pi credential, six SDK sends, one trial per arm in table order, no retries. All four fresh sessions returned the exact expected markers with no leftover bridge workspace. Each tool arm used the default `multi` handoff and one no-I/O tool. Each tool-free arm used two turns, with the second asking for the first marker without repeating it.

| Probe         | Pi time (ms) | Prompt bytes per send | SDK input | Cache read | Uncached input | Output | Raw US cents | Charged US cents |
| ------------- | -----------: | --------------------- | --------: | ---------: | -------------: | -----: | -----------: | ---------------: |
| tools-full    |        11604 | 34378                 |     38674 |      28032 |          10642 |    643 |       3.9158 |                0 |
| tools-default |        11632 | 17538                 |     29620 |      22016 |           7604 |    492 |       2.9168 |                0 |
| text-full     |        12513 | 718, 938              |     10430 |       5376 |           5054 |    807 |       1.7638 |                0 |
| text-default  |        12030 | 718, 68               |     11041 |       7808 |           3233 |    868 |       1.5578 |                0 |

The combined tool defaults reduced prompt bytes by 48.98% and SDK input by 23.41%, with essentially unchanged elapsed time. Historical result JSON fell from 33,243 to 16,509 bytes; the tools field fell from 129 to 23 bytes. This is not a test of choosing among many tools or recalling omitted text. Text reuse sent one delta and reduced follow-up bytes by 92.75%. Text input increased 5.86% while uncached input fell 36.03%. All cache writes were zero. Cost records covered all five Agents; these are server snapshots, not a final invoice. Do not generalize savings from a single fixed-order comparison.

## Phase 5: two dependent calls, model usage and cost

**Live on 2026-12-23 (JST).** One `chain` then one `multi` probe, Node 26.15.1, Pi 1.9.0, Cursor SDK 1.5.6, `cursor-sdk/auto`, Thinking off. With the approved Pi credential, each isolated session called the no-I/O tool with a fixed seed, then with a fresh challenge returned by the first call. Both returned the exact final marker, executed twice in Pi and left no bridge workspace. No retry, compaction or quiet timeout. Four SDK sends total. This tests sequential dependence, not live parallel scheduling.

| Metric                                       | Cancel and replay |     Multi continuation |
| -------------------------------------------- | ----------------: | ---------------------: |
| Pi round trip (ms)                           |             30921 |                  14100 |
| SDK sends / observed model calls             |             3 / 3 |                  1 / 4 |
| Agent creation sum (ms)                      |              4514 |                   2448 |
| First text per send (ms)                     | 3832, 4931, 13080 |                   6250 |
| SDK prompt bytes (excludes callback results) |              4687 |                   1017 |
| Inputs per observed model call               |  6699, 6945, 7220 | 6688, 7530, 7652, 7820 |
| SDK input / cache read / cache write         |  20864 / 7808 / 0 |      29690 / 25600 / 0 |
| Uncached input / output                      |      13056 / 3180 |            4090 / 1155 |
| Agent cost records                           |            3 of 3 |                 1 of 1 |
| Raw token cost (US cents)                    |             5.986 |                  2.791 |
| Charged at lookup (US cents)                 |                 0 |                      0 |

Per-call inputs sum exactly to the reported totals in this pair. One extra model call plus larger later contexts explain the additional 8,826 input tokens; the events do not establish why the SDK made that call. The extra input was offset by more cache reads and fewer output tokens. `multi` spent 10.93 ms parked across two handoffs. Fixed order, cache warmth, model routing and output length confound this single observation. The 53.37% lower raw token cost is not a discount on a bill: both charged amounts were zero in the SDK snapshots. Billing may update later.

Offline `stress` passed: 50 synthetic turns, 150 two-call batches, 300 Pi tool executions, 50 mock SDK sends. This is not a prolonged live coding session. Parallel out-of-order replies, stale history, rejected batches and call limits also have offline regression tests.

## Single-tool round trip: baseline, stable prefix and parked Run

**Live on 2026-12-23 (JST).** Isolated lockfile build, Node 26.15.1, Pi 1.9.0, Cursor SDK 1.5.6, `cursor-sdk/auto`, Thinking off. The bounded `scripts/tool-roundtrip.mjs` probe used the operator-approved saved Pi credential, a private workspace per arm, fresh synthetic markers, one no-I/O tool, no Pi retries or compaction, and no historical filler. Do not compare these totals with the larger historical-output fixture below. Each variant passed offline rehearsal first. All three returned the exact marker with one Pi execution, no repeat and no remaining bridge workspace.

| Variant  | SDK sends | Round trip (ms) | Agent creation sum (ms) | First text per send (ms) | Prompt bytes | SDK input | Cache read | Uncached input | SDK output |
| -------- | --------: | --------------: | ----------------------: | ------------------------ | -----------: | --------: | ---------: | -------------: | ---------: |
| baseline |         2 |           14979 |                    4037 | 3954 / 5369              |         2130 |     13503 |       7936 |           5567 |       1049 |
| prefix   |         2 |           16335 |                    4237 | 3796 / 6257              |         2141 |     13506 |       7936 |           5570 |       1033 |
| park     |         1 |           12963 |                    2493 | 6126                     |          808 |     21328 |      16256 |           5072 |        762 |

Round trip measures `session.prompt()` through the Pi reply, not process launch or delayed workspace sweeps. The first two arms cancelled the capture before handoff and replayed the result. Park returned the result to a pending SDK callback after 8.13 ms and finished without a second dispatch. Its prompt bytes do not include the callback result. All arms reported usage (zero cache writes); cancelled captures use SDK model-call counters, finished runs use SDK run counters. One SDK send can contain multiple model calls. Schema preparation took 0.011–0.046 ms per send. No quiet deadline fired.

One sample per variant, fixed order, shared upstream caches, auto routing and different generated text prevent causal or billing conclusions. Park reduced measured wall time by 13.46% but increased SDK input by 57.95%; uncached input decreased by 8.89%. Keep both alternatives opt-in. After this live probe, small changes to pending-state cleanup, hashing and the probe assertions were verified offline only.

## Pi 1.9.0 / Cursor SDK 1.5.6: historical output trimming and compact tool definitions

**Live comparison passed on 2026-12-23 (JST).** Node 26.15.1, lockfile-pinned Pi 1.9.0 and SDK 1.5.6 in an isolated build, `cursor-sdk/auto`, Thinking off. The operator approved the saved Pi credential. A temporary variant of the bounded round-trip probe added a completed synthetic turn with 16,560 ASCII bytes of old tool output. Both arms used fresh settings, workspaces and agents, metrics on, Pi retry and compaction off. Baseline ran first. Combined enabled `PI_CURSOR_SDK_TRIM_TOOL_RESULTS=1` and `PI_CURSOR_SDK_COMPACT_TOOL_DEFINITIONS=1`. No other savings flags were enabled.

Each arm passed offline rehearsal and made exactly two live bridge sends. Each capture confirmed cancellation before Pi executed the no-I/O tool once. Both replies matched their fresh marker exactly, with no repeats or leftover bridge workspaces. Capture usage came from SDK model-call events and final usage from the SDK run. Cache writes were zero throughout.

| Arm / send         | Prompt bytes | SDK input | SDK output | Cache read | Agent creation (ms) | Dispatch to first text (ms) | Prompt start to first text (ms) |
| ------------------ | -----------: | --------: | ---------: | ---------: | ------------------: | --------------------------: | ------------------------------: |
| Baseline / capture |        17811 |      9649 |        311 |       2688 |                2388 |                        4751 |                            7140 |
| Baseline / answer  |        18392 |      9902 |       1207 |       2688 |                1229 |                        9205 |                           10434 |
| Combined / capture |         9339 |      8170 |        301 |       3968 |                3091 |                        3757 |                            6849 |
| Combined / answer  |         9900 |      8412 |       1060 |       2688 |                1099 |                        6915 |                            8015 |

Capture wait was 0.20 vs 0.52 ms, cancellation 19.07 vs 39.74 ms, and capture cleanup including cancellation 42.54 vs 46.58 ms. Neither quiet timer fired. Answer cleanup took 226.81 vs 226.22 ms. Prompt generation was under 0.2 ms on every send.

Aggregate SDK input fell from 19,551 to 16,582 tokens (15.19%). Weighted cache reads were 27.50% vs 40.14%; uncached input was 14,175 vs 9,926. These are not billed amounts. One pair in a fixed order cannot separate cache warming, model routing, differing generated output or the effects of the two flags. The first-text numbers are per send, not full round-trip durations. Both were opt-in at the time; see the later defaults comparison above.

## Pi 1.8.0 / Cursor SDK 1.5.3 and 1.5.6

**Live comparison passed on 2026-12-10.** Pi resolved its configured `cursor-sdk` credential with the operator's approval. Both SDKs loaded the same bridge bundle on Node 26.14.0 and Pi 1.8.0. Each made four sends to `cursor-sdk/auto`, with Thinking off and fresh private settings and workspaces. The tool round trip also passed offline before the live comparison.

| SDK   | Attempt              | Bridge outcome | First text (ms) | SDK input | SDK output | Cache read | Cache write |
| ----- | -------------------- | -------------- | --------------: | --------: | ---------: | ---------: | ----------: |
| 1.5.3 | Interrupt            | aborted        |           4,786 |         — |          — |          — |           — |
| 1.5.3 | Tool request         | tool-capture   |           5,638 |     5,786 |         92 |      2,304 |           0 |
| 1.5.3 | Reply to tool result | finished       |           5,364 |     6,022 |        525 |      2,304 |           0 |
| 1.5.3 | Short reply          | finished       |           6,968 |     3,876 |        123 |        384 |           0 |
| 1.5.6 | Interrupt            | aborted        |           4,130 |         — |          — |          — |           — |
| 1.5.6 | Tool request         | tool-capture   |           3,646 |     5,777 |         95 |        512 |           0 |
| 1.5.6 | Reply to tool result | finished       |          11,391 |     6,006 |      1,385 |        512 |           0 |
| 1.5.6 | Short reply          | finished       |           3,820 |     3,881 |        102 |      1,024 |           0 |

Both interrupted requests stopped after the first text delta, and the SDK confirmed cancellation. Each tool request also ended in confirmed cancellation before Pi executed the no-I/O tool once. Each follow-up returned its fresh marker exactly. The bridge recorded no usage for interrupted runs (—). Tool-capture counters came from completed model calls and may be partial. The remaining counters came from the finished runs. No retries occurred, and zero bridge workspaces remained after the cleanup sweeps.

Both short requests supplied Pi `maxTokens: 64` and returned the expected word. Only 1.5.6 enabled `PI_CURSOR_SDK_RUN_LIMITS=1`. Its run accepted the budget and finished with 102 reported output tokens, consistent with the SDK checking its budget between model calls. The live cases did not trigger `run_limit_reached`. The conversion to Pi's `length` stop reason is covered by offline tests.

## Pi 1.8.0 / Cursor SDK 1.5.3: tool handoff

**Live: passed on 2026-12-08.** The [bounded probe](live-validation.md#bounded-tool-handoff-probe) ran once on Node 26.14.0, Pi 1.8.0 and Cursor SDK 1.5.3 with `cursor-sdk/auto`, Thinking off. The operator authorized use of an existing SDK credential instead of a dedicated test key. The built extension reported two distinct send/usage pairs: confirmed tool capture, then a finished reply. Pi executed the no-I/O tool exactly once, the final reply matched its fresh synthetic result, and no bridge workspace remained in the private temporary directory after the cleanup sweeps. No retry was attempted. The offline rehearsal also passed. This single round trip does not establish billed cost or validate other models or failure paths.

## Tool replay: explicit handoff-note comparison

The built extension and Cursor SDK 1.4.2 ran one tool round trip per arm on `cursor-sdk/auto` (four SDK sends total). Only the candidate's result-bearing send appended an already-executed handoff note. Both arms used the same no-I/O tool schema, a fresh synthetic return value absent from the initial prompt, and disabled retry, compaction, and Agent reuse. At the SDK send boundary, both follow-ups contained the intact successful result paired with the original call ID and name.

Both arms requested and executed the tool once, reproduced their respective return value exactly, and stopped normally. No repeat was requested. All request-owned workspaces were removed. The first baseline send read no cached tokens; the first candidate send read 3,492. Since the earlier repeat did not reproduce under this fixture even without the note, the comparison does not establish whether the note prevents repeats or improves latency. The production prompt is unchanged.

## Built extension: correlation diagnostics

Two live text-only turns on `cursor-sdk/auto` used one Agent and distinct Runs. Both replies matched the synthetic fixture, and the second send omitted the original marker and returned it exactly. Each `cursor-sdk-send` event joined exactly once to a `cursor-sdk-usage` event by `attemptId`. Send mode, byte counts, first-text timing (to the recorded millisecond), and token counts agreed with independent measurements at the SDK boundary. Both outcomes were `finished` with source `sdk-run`. No tools ran, and shutdown-handler cleanup disposed the Agent and left no request-owned temporary workspace.

| Mode          | `send()` bytes | SDK input | SDK output | Cache reads | Cache writes | First text (ms) |
| ------------- | -------------: | --------: | ---------: | ----------: | -----------: | --------------: |
| `full-replay` |            807 |     2,403 |        369 |           0 |        2,399 |           6,403 |
| `delta`       |            104 |     2,861 |        211 |       2,399 |          458 |           4,078 |

This checks the diagnostic wiring on successful live sends, not a controlled performance comparison, billed cost, or live failure classification.

## Built extension: opt-in text Agent reuse

The built extension (now emitted as `dist/cursor-sdk-bridge/index.js`) was loaded via real Pi `ModelRuntime` registration and a real Pi session, using Cursor SDK 1.4.2 and `cursor-sdk/auto`. Tools, retry, and auto-compaction were disabled. One Agent served two distinct Runs. Turn 1 acknowledged a synthetic marker without echoing it; turn 2 sent only the new question (no marker) and returned the exact marker. Both replies matched. Bridge send/usage diagnostics agreed with the SDK boundary, and the delta had no replay breakdown. The extension's shutdown handler was invoked and the Agent and request-owned workspace were cleaned up.

| Turn | `send()` bytes | SDK input | Cache reads | Cache writes | First text (ms) |
| ---: | -------------: | --------: | ----------: | -----------: | --------------: |
|    1 |            803 |     2,362 |           0 |        2,358 |          12,044 |
|    2 |            104 |     2,795 |       2,358 |          433 |           8,359 |

This verifies continuity in the built opt-in provider path, not a live CLI shutdown, a latency comparison, or billed cost. It does not exercise tool turns or live fork/compaction.

## 2026-11-27 (JST): Prompt layout comparison

- Node 26.13.1, Pi 1.5.2, Cursor SDK 1.4.2, `cursor-sdk/auto`, Thinking off. A dedicated account with a billing limit was used. Retry and compaction were disabled. Each arm had a fresh Pi session and private SDK workspace; SDK Agents were still created per send.
- In a preliminary baseline tool round trip, two cancelled captures each reported 3,492 cache reads via model-call usage events. The second capture was an unexpected repeated tool request after the result was replayed. The guard blocked execution and stopped the comparison; the candidate was not run in that round.
- In the follow-up, each arm sent the same three synthetic text tasks, with distinct equal-length markers and identical registered tool definitions. The candidate ran first. All six responses matched and no tools executed. Each send reported run usage. Each arm had cache reads on its first send, so neither is a verified cold-cache test.

| Metric                                      | Current layout |  Stable prefix |
| ------------------------------------------- | -------------: | -------------: |
| Shared prefix across adjacent sends (bytes) |         41,905 |         42,215 |
| SDK input tokens                            |         37,163 |         37,163 |
| Cache reads                                 |         10,476 |         10,476 |
| Cache writes                                |         26,675 |         26,675 |
| Uncached input tokens                       |             12 |             12 |
| First text, turns 1 / 2 / 3 (seconds)       | 7.57/6.49/4.34 | 7.64/5.33/5.98 |

The longer bridge-level prefix did not increase server cache reads in this fixture. Latencies varied by turn, and the sample does not establish a speed difference. Billing was not measured. Keep the layout opt-in; the result does not evaluate workloads with larger tool schemas or successful tool round trips.

## 2026-11-13: Single tool round trip

- Environment: Node.js 26.13.0 / Pi 1.5.2 / Cursor SDK 1.3.1
- Model selection: `cursor-sdk/auto` / Pi Thinking `off`
  - The concrete model Auto selected internally was not confirmed.
- Method: Connected an in-memory Pi SDK session to the real Cursor SDK.
  Used a temporary build of `src/provider.ts` and `src/bridge.ts`.
- Authentication: Loaded existing saved credentials into memory. No login, key issuance, or auth-file update.
- Working directory: A dedicated empty directory.
- Resources: Disabled discovery of extensions, skills, prompt templates, themes, and context files.
- Tools: Pi built-in tools were disabled. Only an in-memory `smoke_echo` that returns the fixed string `SMOKE_OK` was exposed.
- Limits: At most 2 inferences, 45 seconds per SDK call, and a 100-second overall abort timer.
  Pi retry and compaction were disabled. A second execution of the same tool was denied.

### Result: passed

| Check                        | Result                                                             |
| ---------------------------- | ------------------------------------------------------------------ |
| First SDK completion         | Captured 1 tool call                                               |
| Pi tool execution            | 1                                                                  |
| Second input                 | Confirmed that it contained `toolResult` and the actual `SMOKE_OK` |
| Second SDK completion        | No tool call                                                       |
| Final response               | `SMOKE_OK`                                                         |
| Final stopReason             | `stop`                                                             |
| SDK temporary workspaces     | Both removed                                                       |
| Validation program exit code | 0                                                                  |

Usage for the second SDK completion:

- inputTokens: 5,560
- outputTokens: 161
- cacheReadTokens: 1,792
- cacheWriteTokens: 0
- totalTokens: 5,721
- reasoningTokens: 157

Usage was not returned when the first tool was captured, so the figures above are neither the total for the whole validation nor a billing amount.
Pi Thinking `off` does not guarantee that the model Auto selects internally produces zero reasoning tokens.

### Unverified at the time of this validation

See the next section for the later CLI validation.

- A tool round trip that starts by loading the extension in the real CLI (this run went through the Pi SDK)
- Permission denial, parallel requests, and interrupting inference
- fork, compaction, and handling of instructions inside history
- Individual models selected from the catalog, and each Thinking level
- Live requests on the minimum supported Node.js version

One success does not guarantee these behaviors or compatibility across every model.
Credentials and raw conversation logs are not included in this record. The temporary validation program and logs were deleted after the run.

## 2026-11-13: Real CLI JSON / RPC mode

- Environment: Node.js 26.13.0 / Pi CLI 1.5.2 / Cursor SDK 1.3.1
- Model selection: `cursor-sdk/auto` / Thinking `off`
- Target: Started the real `pi` CLI as a child process.
  Loaded `dist/index.js` and `examples/smoke-tools.ts` with `-e`.
- Validated both a one-shot JSON-mode launch and continued operation in RPC mode.
  This did not call the SDK's `createAgentSession()` directly.
- Used a dedicated empty workspace and a temporary Pi settings directory.
  The existing key was passed to the child process through the environment. The auth file was not copied or updated.
- `--offline` stops catalog fetches and similar work at startup, but the validation inference was a live request.
  Disabled extension discovery, MCP, built-in tools, skills, prompt templates, themes, and context files.
- Pi automatic retry and automatic compaction were disabled.
  A temporary guard extension was set to interrupt the 4th turn, and the RPC driver also limited the total number of turns.
  Waiting for a response had a 65-second deadline, and the one-shot JSON launch had an 85-second deadline.
  The normal cases finished within 3 turns, and the guard did not stop a run.

### Result: all 7 items passed

| Item                                     | Operation and check                                                                                                                                                                         |
| ---------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| CLI JSON tool round trip                 | 2 turns, 1 tool result, no error, final response `SMOKE_OK`, `stop`, exit code 0                                                                                                            |
| CLI RPC permission denial                | Requested the tool after `/smoke-deny`. 1 error tool result and 0 executions. Explained the denial, then `stop`, with no retry                                                              |
| CLI RPC two tool requests                | After `new_session`, requested the tool twice. 2 tool results, 2 executions, no error, final response `TWO_OK`. Finished in 3 turns, one call at a time                                     |
| CLI RPC interrupt inference              | Sent `abort` after receiving the first text or thinking delta. Final stop reason `aborted`, 0 tool results                                                                                  |
| CLI RPC request again after interruption | Requested again in the same session and confirmed `RECOVERY_OK` and `stop`                                                                                                                  |
| CLI RPC fork                             | Forked just before the second user message. The session ID changed, and the other branch's marker was absent from the current history. Returned only the original marker and `stop`         |
| CLI RPC compaction                       | The `compact` command generated a real summary. Confirmed that the compaction entry was recorded, and the following request returned the marker that was supposed to be retained and `stop` |

A temporary setting used `keepRecentTokens: 1` so that compaction would occur even in a small test conversation.
RPC conversation turns totaled 11. That is in addition to the 2 JSON turns and a summarization inference separate from the normal turns.
This is not a billing cap, and it does not guarantee how many times the SDK processes a request internally.

`pi-cursor-sdk-*` directories created after validation started and still present at the end-of-run temporary-area check: 0.
The CLI child process was stopped. Temporary settings, temporary sessions, the driver, and logs were deleted after validation.

### Still unverified

- Real key input in the interactive TUI (Escape, the `/fork` selection screen, the `/compact` display, and similar controls)
- Parallel tool calls in the same batch (this run executed the two requests one at a time)
- Live behavior when interrupting during tool execution, or when cleanup fails
- Evaluation of instructions inside history
- Live requests for individual models other than `auto`, for each Thinking level, and on the minimum supported Node.js

This success confirms the basic path for this environment and model selection. It is not a guarantee for every model or every session.
