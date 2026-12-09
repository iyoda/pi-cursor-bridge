# Live validation results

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
