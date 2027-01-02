# Live validation results

These are point-in-time observations, not release guarantees. For today’s defaults see [configuration](../README.md#configuration-and-defaults). For reproduction and stop conditions see the [checklist](live-validation.md).

## Coverage of the current `multi` path

No new live inference was run for 0.2.7, 0.2.8 or 0.2.9. For 0.2.10, three probes checked [hidden helper calls](#hidden-helper-calls-in-tool-counts) in parallel batches of three to five on Grok. For 0.2.11, probes checked [calls to unknown tools](#calls-to-unknown-tools) on Grok and [text around tool calls](#text-around-tool-calls) on `auto`. Two more observations on `auto` concern text-only requests, which do not use the `multi` path: a [comparison of four turns](#text-only-agent-reuse-and-prompt-caching) with 0.2.11, and [three sends](#check-of-the-stored-conversation) with the check of the stored conversation that was added after 0.2.11. Five probes with the later changes checked [known limits](#known-limits-after-0211) of both paths. The other observations below predate at least some of the current defaults. They are not an end-to-end validation of those defaults together.

| Scenario                            | Earlier live evidence                                                                                                                                                                                                        | Offline coverage and remaining limits                                                                                                                                                                                                                                     |
| ----------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Parallel handoff                    | 0.2.3: two calls together. 0.2.6: `auto` generated a listing of one and dispatched three together.                                                                                                                           | Growth, shrinkage, pairing and large batches are replayed offline. No live Grok validation of the fix.                                                                                                                                                                    |
| Rollover and chains                 | 0.2.3: forced switch at `MAX_CALLS=1`; separately, 12 dependent steps on **one** Run.                                                                                                                                        | Default 32/64 boundaries and long chains crossing replacements are offline checks, not a live endurance trial.                                                                                                                                                            |
| Delayed MCP delivery                | Incomplete event sequences motivated the tests. A missing event does not identify the cause or duration.                                                                                                                     | Six-second wait, changing deficits and missing pairs are tested offline.                                                                                                                                                                                                  |
| Fork, session change and compaction | Earlier CLI RPC checks exercised branching and summarization outside the current parked path.                                                                                                                                | Lifecycle events and real Pi sessions with a fake SDK cover ownership and usage splitting. One live [threshold compaction](#known-limits-after-0211) between a tool and its continuation led to a new Run. Switching a live parked session in the CLI remains unverified. |
| Pi summaries and SDK summaries      | Earlier compaction runs predate the isolated route.                                                                                                                                                                          | Pi 1.12.0 with fake SDK responses covers manual, automatic, split-turn and branch summaries, and text-only completion after a verified internal SDK summary. Live quality, timing and observer drain latency are unverified.                                              |
| Text-only Agent reuse               | 0.2.11: in a [comparison of four turns](#text-only-agent-reuse-and-prompt-caching), reuse cut uncached input. Later: [three sends](#check-of-the-stored-conversation) reused one Agent, and Cursor stored one turn per send. | Missing, partial and extra stored turns and a slow check are tested offline with the real SDK store. A [broken connection](#known-limits-after-0211) was tried once live.                                                                                                 |

### Open checks

In addition to the unverified items in the table, these are open. Each needs separate approval and the [preconditions](live-validation.md#preconditions-and-stop-conditions).

- Shortening of older tool results by itself. Every live comparison so far combined it with compact tool definitions (names only in the replay), ran each arm once and used a larger limit than today's 4 KiB. Repeat the arms in alternating order.
- Memory use in long sessions.
- Text-only reuse in a long conversation. The delay of the check was only simulated.
- Usage of a Run that threshold compaction ends after the SDK reported a model call. In the one live probe, it had reported none.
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

## Calls to unknown tools

**Observed 2027-01-01 (JST).** Pi 1.12.0, Cursor SDK 1.7.0, `cursor-sdk/grok-4.7-256k`, `multi` with `PI_CURSOR_SDK_MAX_ROLLOVERS=0`, bridge before the fix. Two isolated synthetic probes, one SDK send each, no retries. The prompt asked for one valid and one faulty call in the same step.

| Faulty call                      | Events                          | Result                                                                                                    |
| -------------------------------- | ------------------------------- | --------------------------------------------------------------------------------------------------------- |
| A tool that Pi did not offer     | `step/mcp/mcp/list:2/call/done` | No callback. An error result for the unknown tool 0.48 s after the listing. Stopped: `missing-callbacks`. |
| A Pi tool with invalid arguments | Both calls reached the bridge   | Pi's validation error went back to the model, which finished the reply.                                   |

**Passed with the fix, 2027-01-01 (JST).** Same setup, one send of the first prompt. The error for the unknown tool arrived 0.50 s after the listing, then Pi ran the valid call. The model quoted both results, including `Unknown custom tool: lookup`, and the text before the calls stayed in the reply. An unknown call alone in a step, one during Pi's execution and other models were not observed.

## Text around tool calls

**Observed 2027-01-01 and 2027-01-02 (JST).** Pi 1.12.0, Cursor SDK 1.7.0, `cursor-sdk/auto`, `multi` with `PI_CURSOR_SDK_MAX_ROLLOVERS=0`. Six isolated synthetic probes, one SDK send each, no retries. All ended normally.

`auto` never wrote text or thinking while a call waited, even when the prompt asked for it. In one of the six, the probe itself inserted a text while the call waited. Pi showed it before the real answer, with a blank line between them. After two parallel calls, an answer requested as JSON only arrived as valid JSON. Other models were not observed.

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

## Text-only Agent reuse and prompt caching

**Observed 2027-01-02 (JST).** Pi 1.12.0, Cursor SDK 1.7.0, `cursor-sdk/auto`, Thinking off, no tools, retry and compaction off. The same conversation of four turns in each arm, with about 7 KB of new synthetic text per turn and a different random value at the start of each conversation, so that the arms cannot share its cache. 20 SDK sends in total, all finished normally. The bridge with reuse was 0.2.11. The fixed folder and Agent ID were prototypes that are not in the repository.

Uncached input tokens:

| Turn  | No reuse | Fixed working folder | Fixed folder and Agent ID, two trials | Reuse |
| ----- | -------: | -------------------: | ------------------------------------: | ----: |
| 1     |     3820 |                 3823 |                            3824, 3827 |  3826 |
| 2     |     5236 |                 5239 |                            1272, 1275 |  1167 |
| 3     |     6011 |                 6142 |                            1279, 1282 |  1184 |
| 4     |     7302 |                 3590 |                            7175, 7178 |  1202 |
| Total |    22369 |                18794 |                          13550, 13562 |  7379 |

Total input was between 42,721 and 42,835 tokens in every arm. Raw token cost was 2.46 US cents without reuse and 1.10 with it. The charged amount was 0 in all arms when it was looked up. The first text of turns 2 to 4 came after about 2.1 s without reuse and 0.95 s with it.

Without reuse, cache reads stayed between 4,864 and 5,248 tokens in every turn, the level of the first turn, although consecutive prompts begin with the same text. With reuse they rose to 8,960, 10,112 and 11,264.

A likely reason is the time. The transcript that the SDK stored has a `<timestamp>` with the current minute before the prompt. In both trials with a fixed Agent ID, the minute changed between turns 3 and 4, and cache reads fell from 9,984 to 5,248 tokens. The comparison did not vary the time by itself, and the fixed folder alone also gave one partial hit, so other causes are possible. No SDK option to omit the time was found. A reused Agent adds its new message after the earlier ones, so their text stays the same.

One conversation per arm, two for the fixed ID, all with turns a few seconds apart. Other models, longer pauses and conversations with tools were not measured. Since then the bridge reuses an Agent only if the check below succeeds in time. Otherwise the turn sends the full history, as in the column without reuse.

### Check of the stored conversation

**Passed 2027-01-02 (JST).** Same versions and model, no tools, with the code of [#98](https://github.com/iyoda/pi-cursor-bridge/pull/98), which reuses an Agent only if the conversation that the SDK stored contains all of its answers. One short synthetic conversation, three SDK sends, no retries.

| Send | Sent          | Prompt bytes | Input tokens | Uncached | Stored conversation read |
| ---- | ------------- | -----------: | -----------: | -------: | -----------------------: |
| 1    | Full history  |          998 |         8603 |     2843 |                    25 ms |
| 2    | New text only |           56 |         8730 |      154 |                     5 ms |
| 3    | New text only |           31 |         8791 |       87 |                     4 ms |

Cursor stored one turn per send, with the same answers that Pi got, so all three sends used one Agent. This shows that the check lets a normal conversation through. It is not a comparison with full replay. All three reads returned the expected number of turns and the expected answers. The next section covers a missing one.

## Known limits after 0.2.11

**Observed 2027-01-03 (JST).** Pi 1.12.0, Cursor SDK 1.7.0, `cursor-sdk/auto`, Thinking off, code of master `3843a0d`. Five synthetic probes, ten SDK sends in total, no retries, one trial each.

| Probe                                                                                                    | Sends | Result                                                                                                                                                                                          |
| -------------------------------------------------------------------------------------------------------- | ----: | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| The six connections that the probe tracked destroyed at the SDK's `turn-ended` event of the first answer |     3 | The SDK ended the Run as `finished` but had stored no turn. The next turn sent the full history to a new Agent and answered correctly from the first message. The third turn reused that Agent. |
| Result of the first stored conversation read held back for 2.5 s, next prompt sent at once               |     2 | The next turn waited for about a second, then sent the full history to a new Agent and answered correctly.                                                                                      |
| The same session ended without `session_shutdown`                                                        |     0 | The private workspace of the last Agent stayed on disk.                                                                                                                                         |
| Threshold compaction after Pi ran a tool, before its result went back to the parked Run                  |     3 | The Run stopped, Pi compacted, and a new Run used the tool result without calling the tool again.                                                                                               |
| `session.compact()` called while Pi ran a tool                                                           |     1 | Pi aborted the turn and the Run stopped. Pi then found nothing to compact.                                                                                                                      |
| Request without tools, with `disableContinuation` and the same session ID, while Pi ran a tool           |     1 | This request failed with `identity` before any send and ended the parked Run. The tool result then ended with `no-owner`.                                                                       |

In the last three probes the SDK had not reported any model call when the Run was stopped (`unreported`), so Pi's session shows no usage for these Runs. The bridge cannot report what it did not get. In the [rollover probe](#023-parallel-handoff-rollover-and-a-12-step-chain), the stopped Run had reported one call. So these probes do not show that compaction keeps reported usage; that is tested offline.

The first probe shows that the SDK can really finish a Run without storing its answer. It closed the connections on purpose at that event, so it does not show how often this happens. In both text-only probes, every stored turn that was read contained the prompt that the bridge had sent.

## Older results

The other results from before 0.2 are in the [last version that contains them](https://github.com/iyoda/pi-cursor-bridge/blob/dceb92b23919438db725dab0fc033fad6c92e561/docs/live-validation-results.md). Each is a small sample on older Pi and SDK versions, before today's defaults:

- **Fork and compaction in the real CLI** (2026-11-13, RPC mode, Pi 1.5.2, SDK 1.3.1): after a fork, the reply contained only the marker of its own branch. After a real summary, the next reply returned the marker that had to be kept. Neither ran with an open Run.
- **Stable prompt prefix** (2026-11-27 and 2026-12-23): no more cache reads than the normal order, 10,476 and 7,936 tokens in both arms.
- **Shorter old results with compact tool definitions** (2026-12-23): 15.19% less SDK input over one tool round trip with cancel and replay.
- **Output budget** (2026-12-10, SDK 1.5.6): a request with `maxTokens: 64` finished normally with 102 reported output tokens.
