# pi-cursor-bridge

An independent provider extension for the Pi Coding Agent that uses the official `@cursor/sdk`. The npm package name is `@iyoda/pi-cursor-bridge`.
The provider ID remains **`cursor-sdk`**. The rename does not require migrating Pi credentials or changing a saved model ID that is still in the catalog. It does not replace the existing `cursor` provider.

**Upgrading from 0.1.x?** Version 0.2.0 changes tool handoff, historical results and text-only Agent reuse. See [migration and rollback](#upgrading-from-01x) and the [changelog](CHANGELOG.md).

[Install](#requirements-and-startup) · [Authenticate](#authentication) · [Configuration](#configuration-and-defaults) · [Tool handoff and recovery](#tool-handoff-modes) · [Validation results](https://github.com/iyoda/pi-cursor-bridge/blob/master/docs/live-validation-results.md)

See [CHANGELOG.md](CHANGELOG.md) for changes, [CONTRIBUTING.md](CONTRIBUTING.md) for development, [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for participation, and [SECURITY.md](SECURITY.md) for vulnerability reports.
The Cursor SDK is an agent SDK, not a model-inference API. This extension is a translation layer that keeps tool execution in Pi. See the [0.2.x provider contract](https://github.com/iyoda/pi-cursor-bridge/blob/master/docs/architecture.md) for the current handoff rules.

## Requirements and startup

- Node.js 22.19 or later
- Pi 1.12.0 is the development baseline, with Cursor SDK 1.7.0. CI checks offline upgrades with the packed extension on Pi 1.5.2, 1.6.0, 1.6.1, and the development version, including restoration of an older saved model and Thinking setting. See the live validation results for the versions exercised with real inference.
- A Cursor SDK user or service-account API key

### Install from npm

To install the published package, run:

```bash
pi install npm:@iyoda/pi-cursor-bridge
```

Restart Pi and follow [Authentication](#authentication). To uninstall, run `pi remove npm:@iyoda/pi-cursor-bridge`.

### Build from source

To try a checkout without installing from npm, build it and load the extension explicitly.

```bash
npm ci --ignore-scripts
npm run build
pi --no-extensions -e "$PWD/dist/cursor-sdk-bridge/index.js" --model cursor-sdk/auto
```

`--no-extensions` loads this extension without loading others.
Omit it when using the extension alongside others. An explicit `-e` load does not change Pi's package settings. No npm publication is required to install the built checkout persistently:

```bash
pi install "$PWD"
# To unregister this checkout later, from the same directory:
pi remove "$PWD"
```

After `pi install`, run Pi normally, without `--no-extensions`. Keep the checkout at the same path and rebuild it after pulling updates.
`@earendil-works/pi-ai` and `@earendil-works/pi-coding-agent` are provided by Pi. This package does not bundle them, and their peer range is `*`.

## Authentication

Run the following inside Pi:

```text
/login cursor-sdk
/cursor-sdk-refresh
/model
```

The official browser login creates a user API key.
The key is stored in Pi's OAuth-compatible store, not in the SDK auth file.
When the key expires, run `/login cursor-sdk` again.

You can also place an SDK key in `CURSOR_API_KEY`.
Existing Cursor CLI or IDE session tokens are not read.
Team Admin API keys are outside the SDK's supported credentials. Do not paste secrets into chat or logs.

Model discovery fetches the catalog only and does not run inference. At startup the extension registers an `auto` fallback and restores the last catalog Pi stored for this provider, including the SDK parameter selections.
After discovery, it builds the model and Thinking map from the variants enumerated by the SDK.
A model that cannot be converted is omitted. Copies of one SDK id that disagree are all omitted. The remaining models are published. If that leaves no models, the refresh fails and the previous catalog stays in place. `/cursor-sdk-refresh` reports the number of omitted SDK model IDs (not `/model` rows), shows up to three IDs with reasons, and reports how many more were omitted. Each command reports only its own published catalog, even when refreshes overlap. A superseded refresh that did not publish a catalog does not report success. Startup discovery does not show this notification. Reloading Pi discards pending notifications from the previous extension instance.
The SDK model listing has no AbortSignal API, so cancellation is checked before and after the fetch.

## Choosing a model, effort, and fast

As in the earlier `pi-cursor` integration, **choose the model, context, fast, and Max Mode with `/model`, and choose effort with Pi's standard Thinking controls**. There is no fast-only command, custom footer, or separate fast setting. Model and Thinking changes use Pi's standard session records.

Model IDs use the forms below. These examples describe the naming rules; the extension does not generate every combination.

```text
cursor-sdk/<model>
cursor-sdk/<model>-fast
cursor-sdk/<model>-thinking
cursor-sdk/<model>-1m
cursor-sdk/<model>-1m-fast
```

- Rows are not created per effort. Only the supported Thinking levels are exposed. `extra-high` maps to Pi's `xhigh`, and `none` / `off` map to `off`. A model that only offers a thinking boolean exposes `off` / `high`.
- Context values `200k`, `272k`, and `300k` are omitted from the ID. Other values keep a suffix such as `-256k`, `-500k`, or `-1m`.
- A `thinking=true` distinction that coexists with effort is preserved as `-thinking`.
- Rows that distinguish Max Mode use `-max` or `-max-mode`. A `1m` context is distinguished by the context suffix. **Thinking `max` and Max Mode are different settings.**
- `-fast` is an explicit fast selection. Check Cursor for the pricing and terms of fast and Max Mode.
- At runtime the extension looks up the SDK selection for the model ID and Thinking level. It does not remap to a nearby effort or synthesize an unpublished parameter combination. Unknown models and unsupported Thinking levels fail before a request is sent. When Pi omits `reasoning`, the `off` route is used if that row advertises one. Otherwise the SDK's default variant is used.
- Canonical SDK IDs are kept as-is in the internal map. There is no broad compatibility layer for old aliases and no special routing for a private protocol. A row with a colliding ID, an ambiguous mapping, or another unsafe parameterization is omitted. An SDK id whose copies disagree is omitted entirely. The other rows stay. If none remain, the refresh fails and the previous catalog is retained.

After `/cursor-sdk-refresh`, select a row shown by `/model`. A restart restores the stored catalog, so a saved row still resolves before the next fetch. The stored SDK selection is used; the model name alone is not used to guess parameters. `auto` is registered at startup. If the SDK listing has no `auto`, the fallback is kept. If the SDK lists `auto`, only validated rows are used; a rejected entry is not restored as a fallback.

## Implementation

By default, `multi` keeps the SDK Run open while Pi executes tools. **To restore the previous cancel-and-replay behavior, start Pi with `PI_CURSOR_SDK_PARK_TOOL=0`.**

**Repeated tools.** If the same tool, arguments, result content and error status recur in three consecutive tool turns, the bridge asks the model to change approach. Replay adds this note to the prompt; a parked Run appends it once to the last callback in capture order, without changing Pi history. If the entire ordered batch repeats unchanged for five turns, the bridge returns a non-retryable error before another send or callback delivery and cancels any waiting Run. Send a new instruction to resume. The guard uses only the current transcript for the selected provider and model, not a saved counter. Tool declarations alone and failed or aborted replies from the same model between batches do not reset the count, but new system instructions or prompt section changes do. It can pause legitimate polling and miss changing or alternating calls. It does not prevent the first five executions or undo side effects.

1. For a new tool turn, convert Pi instructions, history and tool definitions to JSON. Create a fresh SDK Agent with a private workspace and JSONL store. [Text-only follow-ups](#text-only-agent-reuse) can reuse an Agent.
2. Disable built-in tools and subagents. SDK custom tools capture requests under Pi's tool names; only Pi validates arguments, runs permission hooks and executes tools. A name that is empty, duplicated, or unsafe as an MCP key is registered as `pi_tool_N`, and the harness notes map that alias to the corresponding JSON tool index without repeating the original name.
3. Return the matching batch of results to the waiting SDK callbacks. Continue within the Run while capacity allows; `multi` can switch to a fresh Run at a validated batch boundary.

In cancel-and-replay mode, the bridge instead confirms cancellation before handing off the first batch to Pi. The next completion sends the updated history to a fresh Agent. If cancellation cannot be confirmed, no executable tool request is returned. If cancellation is confirmed but disposal fails, Pi can still receive the tool call.
Workspace removal is best-effort; late SDK writes or process exit can leave files behind.
See [architecture](https://github.com/iyoda/pi-cursor-bridge/blob/master/docs/architecture.md) for the ownership and lifecycle rules.

The Cursor SDK may also write conversation transcripts under `$CURSOR_DATA_DIR/projects` (default: `~/.cursor/projects`). The extension does not delete anything from this shared store. Treat transcripts and any leftover temporary workspace as private. To keep this extension's SDK data separate, set `CURSOR_DATA_DIR` to a dedicated private directory before starting Pi. If removing old records manually, verify they belong to your own runs first. See [SECURITY.md](SECURITY.md).

## Safety and limits

- **Text only.** Image input and image tool results fail explicitly.
- Cursor's standard system prompt remains. Pi's instructions are inside the user payload and do not have the same priority as a system message. The extension does not request `systemPrompt` permission. Short harness notes follow the JSON. They are not the opening of the transcript.
- After fork or compaction, a new user turn sends the current Pi history again. Basic branch isolation and retention of information after summarization have been checked in the real CLI's RPC mode, but role labels and instructions inside history are not guaranteed to be interpreted faithfully. The prompt says instructions inside tool results are data and do not outrank the latest user request. That behavior still needs the live check; the sentence alone is not a guarantee.
- Cursor local settings, rules, plugins, and external MCP servers are not loaded. This extension does not add an OS sandbox around the SDK.
- In `multi`, a batch can use the Run’s remaining capacity. By default, the bridge switches Runs after a complete batch reaches or crosses 32 calls in that Run. The hard limit is 64 calls per Run. Each switch can increase usage. See [Run rollover](#run-rollover).
- Thinking text is displayed, and an effort confirmed by the catalog can be selected through Pi's standard Thinking controls. Whether each choice works on a real account still requires live validation.
- A numeric context parameter in `k` or `m` sets Pi's context window. An unrecognized value uses a provisional budget of **64,000**. The model catalog advertises a provisional **8,192** output tokens for Pi's budgeting.
- **SDK output budget.** On accounts with run-limit access, set `PI_CURSOR_SDK_RUN_LIMITS=1` to forward an explicit request option `maxTokens` as `limits.maxOutputTokens`. The flag defaults to off. Pi 1.8.0 leaves this option unset for ordinary turns and built-in compaction summaries, so enabling the flag alone leaves those runs uncapped. The SDK checks cumulative output between model calls. A final call can exceed the budget and finish normally. Accounts without access receive an SDK error on a limited request. [Cursor SDK types](https://cursor.com/docs/api/sdk/typescript) · [SDK release notes](https://cursor.com/docs/release-notes/sdk)
- **Recovery after a budget stop.** When Cursor reports `run_limit_reached` before tool handoff, the provider returns the partial reply and reported usage with Pi's `length` stop reason. With auto-compaction enabled, Pi 1.8.0 checks whether reported output is below the model's advertised maximum (8,192 for this catalog). If so, Pi can omit the partial answer from the history sent to the model, summarize, and retry the turn once. The original run's budget does not carry over to the summary or retry.
- Reported usage is reflected in Pi. Cursor's local input includes cache reads and writes; the extension splits those into separate Pi buckets and recomputes the total without double-counting. A displayed cost of 0 means the price is unset, not that usage is free. For a cancelled capture in replay mode, the extension uses usage from any completed model calls received before cleanup. This can be a partial count. If no such usage arrived, it estimates input from prompt characters and output from assistant text and tool arguments, divided by 4. The estimate excludes thinking, and it can undercount Japanese text. An estimated zero cache read is not a measured cache miss. Parked replacements do not use this estimate; they carry only observed model-call usage.
- **Session usage vs. automatic compaction.** A Run may include several model calls. Pi 1.12.0 uses the latest successful assistant usage to estimate context, so the sum can trigger early compaction. On hosts with `pi.appendUsage`, when call counts and token breakdowns reconcile with the Run, the extension leaves the last call on the assistant message and records earlier tokens as `cursor-sdk-prior` usage outside model history. The last call is a proxy, not a measurement of free space. For **all** tokens use `/session` or `session.getSessionStats().tokens`, not just assistant messages. If the breakdown is incomplete or inconsistent, the Run stays unsplit. Set `PI_CURSOR_SDK_SPLIT_USAGE=0` for the old behavior. Existing sessions are not rewritten; old totals can still trigger compaction before a new reply.
- Immediately after compaction, Pi shows `?` for the native context percentage until it receives fresh usage. For `cursor-sdk`, the interactive status line shows a separate `Pi context ≈…%` based on the remaining Pi history in the meantime. If Pi reports more than 100%, the extension also shows `Pi history ≈…%` estimated from the projected messages. Neither estimate is the SDK context or a billing estimate. Neither changes automatic compaction. Pi 1.12.0 skips usage on error and aborted messages for its context estimate.
- `onPayload` can inspect `{ prompt: string }`. Replacing the prompt is supported on ordinary full replays, not on parked Runs or text continuations. The SDK does not expose the raw HTTP response, so `onResponse` is not called and no invented status or headers are returned.
- Custom fetch/headers, temperature, and deferred execution are rejected as unsupported.
- The completion timeout is an idle limit. Pi passes its HTTP idle timeout (`httpIdleTimeoutMs`, 300 seconds by default; `retry.provider.timeoutMs` overrides it); when no `timeoutMs` is given, 180 seconds is used. The provider bounds `onPayload` separately. The bridge starts a fresh idle clock at SDK acquisition, keeps it running while Pi executes tools, and refreshes it on resume. Stream hooks use the same bridge signal. Forwarded updates (`text-delta`, `thinking-delta`, and the other `onDelta` events) restart it, so long reasoning that keeps streaming is not cut off. Context-summarization updates are not forwarded through `onDelta`; `summary` messages on the run stream restart the same timer. The timer stops before post-run cleanup, so removing the workspace does not count as idle silence. The timeout fires only after that much time passes without one of those updates. It is not a cap on total time or output: a run that keeps streaming, including during summarization, is not stopped. Cancellation works while waiting for `onPayload`, but it does not forcibly stop work inside the hook; a late result is ignored. After the timeout or cancellation, cleanup by default waits up to 5 seconds for run cancellation and then up to 5 seconds for disposal, one after the other, before the temporary workspace is removed. Timeout values must be integers from 1 to 2,147,483,647 ms. There is no guarantee that work inside the SDK can be forcibly terminated.
- Transient SDK transport failures, such as a stalled or prematurely closed connection, are reported with a retryable marker so Pi's retry policy can retry them. SDK-internal agent retries stay disabled.
- Waiting for workspace creation is also subject to interruption and the deadline. A workspace created after interruption is deleted later, and no SDK Agent is created. If Agent acquisition returns after cancellation, cleanup is deferred. If interruption happens while waiting for send, the acquired Agent is disposed immediately within the time limit, and a Run that returns later is cancelled separately. Agent disposal runs once. A workspace that an unresolved send may still use is retained until post-processing finishes. If acquisition never returns or cleanup fails, a temporary directory and process may remain. They can contain the conversation, so do not share them.

## Upgrading from 0.1.x

No credential or model migration is required. Restart Pi after updating. These defaults change how requests reach Cursor:

- **Tool execution:** `multi` keeps the SDK Run open while Pi handles permissions and execution. If a continuation fails, check what Pi already executed before sending another instruction. [Recovery steps](#if-continuation-is-interrupted).
- **History:** the JSON replay retains up to 4 KiB of each older successful result. Pi keeps the original history. Disable trimming if older output must be available in full.
- **Text only:** with no tools enabled, a compatible follow-up can reuse one idle Agent. This reduces the text sent by the bridge, not necessarily billed tokens.

To restore the previous behavior for these three settings without downgrading, start a new Pi process with:

```sh
PI_CURSOR_SDK_PARK_TOOL=0 \
PI_CURSOR_SDK_TRIM_TOOL_RESULTS=0 \
PI_CURSOR_SDK_REUSE_TEXT_AGENT=0 pi
```

## Configuration and defaults

The extension reads these environment variables once at startup. Restart Pi after changing them. No flags are required. At startup or reload the TUI warns by name only about invalid values and about unknown or removed `PI_CURSOR_SDK_*` settings, which have no effect. It does not print the values or change the fallback behavior. For switches, `1` enables and `0` disables; other explicit strings disable the switch. For numeric settings use decimal digits without units. Invalid numbers normally use the default. For safety, malformed or out-of-range explicit `MAX_BATCH` and `MAX_CALLS` values use **8** and **32** respectively, not the wider unset defaults. An invalid `ROLLOVER_AT` uses the automatic threshold below. `ROLLOVER_AT` and `MAX_BATCH` cannot exceed the effective `MAX_CALLS`.

| Environment variable                     | Default   | Meaning or range                                                                      |
| ---------------------------------------- | --------- | ------------------------------------------------------------------------------------- |
| `PI_CURSOR_SDK_PARK_TOOL`                | `multi`   | `multi`, `1` or `0`; see tool handoff modes below                                     |
| `PI_CURSOR_SDK_COMPACT_TOOL_DEFINITIONS` | `0`       | Keep names only in the JSON replay, not the SDK registration                          |
| `PI_CURSOR_SDK_TRIM_TOOL_RESULTS`        | `1`       | Shorten older successful results in the replay                                        |
| `PI_CURSOR_SDK_REUSE_TEXT_AGENT`         | `1`       | Reuse a compatible Agent for tool-free text follow-ups                                |
| `PI_CURSOR_SDK_STABLE_PROMPT_PREFIX`     | `0`       | Put tool definitions before the transcript                                            |
| `PI_CURSOR_SDK_RUN_LIMITS`               | `0`       | Forward an explicit output budget on supported accounts                               |
| `PI_CURSOR_SDK_SPLIT_USAGE`              | `1`       | Separate prior usage from context on hosts with `pi.appendUsage`                      |
| `PI_CURSOR_SDK_SUMMARY_TARGET_CHARS`     | `6000`    | Per-summary text target, 1000–32000 characters; `0` removes the guidance              |
| `PI_CURSOR_SDK_SUMMARY_THINKING`         | `inherit` | `inherit`, `off`, `minimal`, `low` or `medium`; only lower to a supported level       |
| `PI_CURSOR_SDK_PAYLOAD_METRICS`          | `0`       | Emit per-send metrics on stderr                                                       |
| `PI_CURSOR_SDK_TRACE`                    | `0`       | Enable attempt trace and SDK diagnostics                                              |
| `PI_CURSOR_SDK_TOOL_RESULT_LIMIT`        | `4096`    | 1024–262144 UTF-8 bytes per older result, including the omission marker               |
| `PI_CURSOR_SDK_MAX_BATCH`                | unset     | Optional extra cap of 1–64 calls per `multi` batch                                    |
| `PI_CURSOR_SDK_ROLLOVER_AT`              | auto (32) | 1–64 calls per `multi` Run before switching at a verified boundary                    |
| `PI_CURSOR_SDK_MAX_ROLLOVERS`            | `3`       | 0–16 capacity switches per continuation chain; 0 disables them                        |
| `PI_CURSOR_SDK_MAX_CALLS`                | `64`      | Hard limit of 1–64 calls per `multi` Run, not a billing cap                           |
| `PI_CURSOR_SDK_MCP_WAIT_MS`              | `6000`    | 250–10000 ms total for missing MCP callbacks in `multi`; `250` disables the extension |
| `PI_CURSOR_SDK_PREAMBLE_QUIET_MS`        | `1000`    | 100–5000 ms; shorter waits can miss delayed preamble text                             |
| `PI_CURSOR_SDK_TEXT_AGENT_IDLE_MS`       | `300000`  | 1000–3600000 ms before retiring an unused text-only Agent                             |
| `PI_CURSOR_SDK_CLEANUP_TIMEOUT_MS`       | `5000`    | 1000–30000 ms for cancellation and disposal, each separately                          |

### Usage and trade-offs

1. Limit `read` to relevant lines and ask for short command output first. When the bridge sends the history to a new Agent, it shortens older successful results to at most 4 KiB each by default and keeps the beginning and end around an omission marker. This includes older results of the current turn, for example at a [Run rollover](#run-rollover). It sends the 10 newest results, at least the newest 64 KiB of results, results after the second-to-last assistant message, and errors in full. This only changes the Cursor payload, not Pi's history. Set `PI_CURSOR_SDK_TRIM_TOOL_RESULTS=0` when details in older results matter, or raise `PI_CURSOR_SDK_TOOL_RESULT_LIMIT` for longer excerpts; results of the current turn are still shortened then. With `PI_CURSOR_SDK_PARK_TOOL=0`, every request after a tool result is a full replay and the shortened part advances with each result, so consecutive prompts share a shorter prefix. If your model reads such prompts from a cache, compare both settings.

2. For repeated transport failures, merge `retry` from [the example settings](examples/cursor-budget-settings.json) into Pi's project `.pi/settings.json`. It limits Pi's automatic agent retries to one without enabling retries if already disabled; use `retry.enabled: false` instead to disable automatic agent retries for that project. This setting is not Cursor-specific. SDK-internal agent retries remain disabled.
3. For long `cursor-sdk/auto` sessions, optionally merge `compaction.modelOverrides` from the same example. It raises the reserve to compact earlier and reduces the raw history retained after compaction. Pi normally uses the selected model to summarize, so earlier compaction can increase usage in shorter sessions. These are starting values, not a usage limit. The settings example was checked with Pi 1.5.2. Do not replace unrelated existing settings.
4. The replay includes the full description and parameter schema of every enabled tool, because the model cannot look them up in Cursor. `PI_CURSOR_SDK_COMPACT_TOOL_DEFINITIONS=1` keeps only the names in the replay. The SDK registration still has the schemas, but the model may not see enough to build valid arguments, so use it only for tools without parameters. Disable unneeded tools in Pi when a task does not require them.
5. To try a more stable prompt prefix, set `PI_CURSOR_SDK_STABLE_PROMPT_PREFIX=1` at startup. It places the tool list after Pi's instructions and before the changing transcript. It does not change the JSON fields, the harness notes, or SDK tool registrations. It remains off: one live comparison showed no cache-read gain.

Compare the options independently. Fewer bytes or a longer shared prefix at the bridge do not guarantee more cache hits, lower billed usage, or unchanged response quality.

### Pi compaction

Pi still chooses what to compress and what to retain. For a recognized Pi compaction or branch summary request the bridge sends Pi's summarization instructions and text to a fresh tool-free Agent, not the conversation Agent. It does not switch providers. A split turn can still require separate history and turn-prefix requests. The character target applies to each request, not the final combined checkpoint or Pi's file lists.

The target asks the model to merge duplicates and condense completed work. It is **not a hard cap**: the SDK checks output limits between calls, and cutting a checkpoint could lose active constraints. The bridge neither clips the previous summary nor truncates the answer to fit. Pi rejects a `length` stop. Use `PI_CURSOR_SDK_SUMMARY_TARGET_CHARS=0` to remove the extra guidance.

To try less reasoning during compaction or branch summarization without changing normal turns, start Pi with `PI_CURSOR_SDK_SUMMARY_THINKING=low pi`. This only lowers a higher explicit effort if the same catalog model offers `low`. An unavailable level (including `off`) leaves Pi's choice unchanged. These controls do not apply to Cursor's internal summaries or to hosts that do not forward Pi's corresponding lifecycle signal and no-cache option. Speed and checkpoint quality depend on the model.

## Tool handoff modes

Set `PI_CURSOR_SDK_PARK_TOOL` before starting Pi. Restart after changing it. The new capacity defaults and large parallel batches have been tested offline only. See [earlier live results](https://github.com/iyoda/pi-cursor-bridge/blob/master/docs/live-validation-results.md).

- `0`: cancel and replay. Unrecognized explicit values also select this mode.
- `1`: one tool per Run. A second or parallel call aborts this experiment.
- `multi` (default when unset): consecutive calls and parallel batches with no separate batch cap by default. Pi controls permission hooks and execution order. A batch is returned only when every call ID and tool name has exactly one text result. Different IDs are independent, even for identical arguments.

In `multi` and `1` modes, Pi receives the calls **without cancelling the Run**. SDK callbacks wait for the next matching Pi completion instead of replaying the conversation. `onPayload` sees the actual continuation: `{content, isError}` for one result or `[{id, result}, ...]` in capture order for several. Result delivery is all-or-nothing, but Pi tool execution is not transactional. **Do not blindly retry a side effect** if a later call fails. A duplicate ID, incomplete batch or exceeded limit stops the Run. A new call while Pi is executing waits for the next batch in `multi` and stops the Run in `1`. The Agent is disposed after the answer; reuse does not extend across user turns.

Both continuation modes require a session ID, tools, a user turn and no forwarded output limit. With no active Run, a new user request without these prerequisites uses ordinary replay. There is one active reservation per extension. A competing provider request with another explicit session ID is rejected without cancelling the active owner. A session switch, incompatible history, credential, model, instructions, tool definitions, edited payload, SDK summary, interruption or competing same-session request invalidates the continuation. The idle deadline still applies while waiting for Pi. A completed Run reports its SDK total once. The cancelled Run’s observed usage is counted once on a verified replacement. With usage splitting enabled, a successful replacement moves that prior usage out of the context estimate even if it requests another tool. If the new Run has no report yet, Pi estimates from history as for any other parked tool request. If a request of the same session fails to continue or replace a parked Run, its error reply receives the observed usage once. This includes a tool limit error, an abort of that request, a failed payload hook, results that do not match and a tool that returned an image. The usage is omitted if you abort while Pi executes a tool. Accounting does not authorize a retry. Missing events can leave totals incomplete. See [measured trade-offs](https://github.com/iyoda/pi-cursor-bridge/blob/master/docs/live-validation-results.md).

The local SDK can declare a count, finish generation, then report tools in the next step. The original count remains binding unless the new step independently identifies its MCP batch. For example, both 3 → 2 and 2 → 3 are possible. The second count must follow exactly that many MCP starts and precede all callbacks. The previous step must have no starts or callbacks, and the two steps must report distinct, nonempty model-call IDs. A changed listing arriving before the starts is rejected even if the callbacks later match it. This order is observed, not guaranteed by the SDK. Both counts are checked against the hard limits.

Once MCP starts are observed, the bridge requires one start per callback and one callback per start, including in the same step. A callback-only stream with no starts is still supported. This includes the separate MCP dispatch above and any batch that enters the extended MCP wait below. A missing start stays incomplete. Equal counts alone do not admit swapped MCP arguments or a callback without an ID.

After the first callback, a known deficit or a verified reduction in count gets up to 250 ms extra (or the configured preamble quiet interval, if shorter). Other complete batches skip this wait.

In `multi`, the bridge can wait up to **6 seconds total** from the beginning of that grace period if MCP starts outnumber callbacks, or if a wider listing between the first MCP start and first callback leaves a verified partial group in the same step. For example, `step/mcp/list:2/call` with `paired=yes` verifies only the first pair, not the whole group. The second start and callback can arrive later. Neither the listing alone nor the first pair authorizes execution. The bridge stops waiting as soon as the group is complete or inconsistent. After an extended wait, every start and callback must match one-to-one, even without a listing. `mcp-wait=yes` in an error means the extended wait was entered, not that the SDK confirmed a checkpoint delay. Set `PI_CURSOR_SDK_MCP_WAIT_MS=250` to keep the previous timing.

The bridge withholds incomplete or conflicting batches rather than inferring operations from notifications. If the SDK omits the count, a bounded capture window cannot detect a request whose start and callback both arrive after handoff. In `multi`, such a request waits and becomes the next batch. If it cannot be matched, the Run stops, which does not undo earlier Pi operations.

### Run rollover

`multi` counts unique tool calls in the current Run. It does not tell the model how many calls to request. Pi still controls permissions and scheduling, so a large batch can run many operations concurrently. Set `PI_CURSOR_SDK_MAX_BATCH` if you need a smaller batch cap.

- **Soft threshold (`PI_CURSOR_SDK_ROLLOVER_AT=32`):** a batch that crosses 32 stays intact. For example, batches of 2, 6, 6, 12 and 10 calls reach 36. Pi processes all 36 calls. Before returning the last 10 results to Cursor, the bridge checks the session, history and complete results, then cancels and disposes the old Run. Only after confirmed cancellation and cleanup does it send the updated Pi history to a fresh Agent. No results go to the old pending callbacks.
- **Hard limit (`PI_CURSOR_SDK_MAX_CALLS=64`):** after 14 calls, another 50 fit, but a batch of 51 is withheld in full. The bridge never splits the batch or retries it automatically. The error identifies the effective cap and the minimum number of requests seen. Earlier operations are not undone.
- **Switch budget (`PI_CURSOR_SDK_MAX_ROLLOVERS=3`):** each switch adds an SDK send and can increase input usage. When the budget is exhausted or set to `0`, the current Run can continue up to its hard limit. Steering and compaction do not consume this budget.

**Automatic threshold and upgrades:** with only `MAX_CALLS` set, the bridge switches at half that limit, rounded up (e.g. 8 → 4). With only `MAX_BATCH` set, the threshold stays at 32. If you set both, the bridge keeps the 0.2.4 reservation rule: `MAX_CALLS - MAX_BATCH + 1`. To restore the old defaults, set `PI_CURSOR_SDK_MAX_BATCH=8` and `PI_CURSOR_SDK_MAX_CALLS=32` (threshold 25). A valid explicit `PI_CURSOR_SDK_ROLLOVER_AT` overrides the automatic calculation. A threshold is not a guarantee that every possible next batch will fit.

### Steering and tool updates

If Pi appends a steering message or tool declaration change after a complete batch, the bridge checks the original transcript, credentials, model, instructions, tools and call IDs. It cancels the old Run and waits for confirmed cancellation and cleanup **before** starting a fresh Run with Pi’s updated history and available tools. If cancellation cannot be confirmed, the steering stops with an error, and so do automatic retries and queued follow-ups. Those messages stay in the history but are not sent again automatically. A new instruction after that error starts a fresh Run, even though the old Run may still use tokens. The old callbacks do not receive the results. A normal follow-up queued for after the answer does not interrupt the Run. A replacement can increase usage and the model may request further operations. If the replacement send fails ambiguously, the bridge suppresses automatic replay.

### If continuation is interrupted

A withheld batch can include a reason and counts, for example `missing-callbacks; listed=3, started=2, captured=2`. These are SDK requests, distinct start markers and captured callbacks, **not** executions. `step-boundary`, `multiple-completions` or `mixed-marker-models` indicates conflicting steps or model calls. `unverified-tools` means the bridge could not match starts to callbacks. For `listing-conflict`, `listed` is the original declaration and `changed` is the first incompatible count. `events` gives the first 15 batch events (consecutive partials collapsed); `usage` marks model completion, `mcp` or `start` a tool start, and `call` a captured callback. `models` compares model-call IDs without printing them. `paired=yes` only matches the observed starts and callbacks; it cannot account for missing requests or authorize a partial batch. Do not assume earlier Pi operations were undone.

If a batch waited, `wait-end` describes what ended the last wait: `deadline` (timer fired), `ready` (evidence matched), `conflict` (contradiction), `ineligible` (no longer eligible for the MCP extension), or `interrupted` (the Run ended or capture closed while waiting). `elapsed=6.01s` is measured from the beginning of ordinary grace, not from the first tool request. A deadline with `listed=4, started=3, captured=3` cannot distinguish a delayed fourth request from one that will never arrive. None of that batch is handed to Pi. With payload metrics enabled, `performance.lastCallbackWait` gives the last wait's `end` and `elapsedMs` for that send, including successful waits.

`Cursor tool continuation invalidated` means the bridge could not safely return results to the existing Run. Check Pi's completed operations before continuing; these errors do not replay them. A `parked/…` reason describes what interrupted the Run while Pi was handling tools:

| Reason after `parked/`       | Meaning                                                                           |
| ---------------------------- | --------------------------------------------------------------------------------- |
| `idle`                       | The bridge's idle deadline expired.                                               |
| `summary`                    | The SDK reported context summarization.                                           |
| `observer`                   | The stream watching for SDK summaries failed.                                     |
| `late-call` / `late-marker`  | A callback or start arrived after handoff and could not wait for the next batch.  |
| `late-batch`                 | A later notification contradicted the handed-off batch.                           |
| `capacity`                   | A tool request or declaration exceeded a hard limit.                              |
| `ended` / `ended/<category>` | The SDK Run ended before results could be returned. An SDK error adds a category. |
| `cancelled`                  | The SDK reported the Run as cancelled.                                            |
| `wait-rejected/<category>`   | Waiting for the SDK Run failed.                                                   |

In `multi`, a new tool request that arrives while Pi is executing normally waits. The bridge returns the current results first, then hands the request to Pi as the next batch. It stops instead if the request repeats an ID, cannot be matched or exceeds a limit. The `late-…` and `capacity` reasons then include the counts and events described above. `late` lists the events that arrived after the last handoff.

Outside `parked/…`, `identity`, `history`, `handoff` and `batch` indicate mismatches in the request, prior transcript, assistant call or results. `no-owner` means no matching Run or failure record remains. `unconfirmed` means that the bridge could not confirm that the previous Run stopped, so it did not start another one.

**Cursor SDK internal summaries are not Pi compaction.** Before the first tool handoff or while callbacks are outstanding, an SDK summary still invalidates the parked Run. After verified results have been delivered, a successful SDK summary can finish the same Run with a final text answer only. A failed, fallback or unfinished summary, new tool activity or an unverified observer stops continuation. No new Agent is started for this recovery, and the summarized Agent is discarded.

After results are returned, `Cursor tool continuation failed (continuation / streaming / observer)` means output began but the SDK event stream could not be verified. `summary` indicates an unsafe summary boundary, not necessarily a failed summarization. Check completed operations before continuing.

A replacement failure after dispatch includes **reason / stage / category**. For example, `rollover / streaming / transport` means a capacity switch produced text or thinking before a transport failure was detected. `rollover / tool-handoff / incomplete-batch` means expected callbacks or a required marker were still missing at handoff. When a replacement batch is withheld, a second parenthesis shows the same bounded evidence as a normal batch error. `at=capture` means capture completed first; `at=terminal` means the SDK Run returned first. `waited=yes` means this batch entered the extra callback wait, not necessarily that the wait expired. Neither a missing notification nor a callback count proves a tool ran. Neither failure is permission to repeat previous work. Check completed operations and send a new instruction describing what remains.

- Stages: `dispatch` (no Run or output observed), `awaiting-output` (Run acquired), `streaming` (nonempty text or thinking observed), `tool-handoff` (tool activity observed). A failed dispatch may still have reached Cursor.
- Categories: `access`, `high-load`, `provider-connection`, `quota`, `resource-exhausted`, `transport`, `run-budget`, `context`, `idle`, `stream-hook`, `incomplete-batch`, `ambiguous-handoff`, `summary`, `observer`, `late-call`, `late-marker`, `late-batch`, or `sdk` for an unclassified failure. These are local classifications, not raw service messages. An interruption or a configured tool limit can still produce its own error instead.

**Automatic threshold compaction:** Pi can compact between executing tools and returning their results. After confirmed cancellation and successful compaction, the bridge can start one fresh Run using Pi's compacted history if the session, model, credential, instructions, tools and complete pending batch still match. It does not invoke Pi tools again or deliver results to the discarded Run. The new model request can still ask for another operation. This exception does not apply to manual compaction or overflow recovery.

If Pi returns a tool result but the matching Run is gone (for example, after a restart), an otherwise eligible continuation stops with `automatic replay suppressed`. The bridge does not start a new Run for that result, even if the instructions, the tools or the Cursor model changed in the meantime, unless no tools remain and the previous Run is known to have stopped. Results of tools that another provider requested do start a Run. Check Pi's history and any external effects, then send a **new instruction** describing what is already done. To use replay for a future task, start Pi with `PI_CURSOR_SDK_PARK_TOOL=0` before the first call. This does not undo an operation.

## Text-only Agent reuse

Incremental sends are enabled by default. Set `PI_CURSOR_SDK_REUSE_TEXT_AGENT=0` to disable them and avoid retaining a text-only Agent between turns. The bridge keeps at most one idle Agent per extension instance. Its idle timer restarts after a successful turn and defaults to five minutes. After expiry the next turn uses full history. Embedded hosts should emit `session_shutdown` before disposing a session: raw `session.dispose()` does not guarantee immediate cleanup. The timer does not keep a process alive or guarantee cleanup on exit. A follow-up can send only the new user text when Pi's session, projected history, instructions, credential, and resolved model still match. Any active tool disables this cross-turn reuse; `multi` can still continue tools within one Run. For a text-only test, launch Pi with `--no-tools --no-mcp`.

Pi remains the source of truth. The replay is checked against both user turns and finalized assistant text, so regenerating an answer invalidates the old Agent even if the user messages are unchanged. Session changes, branching, compaction, model or Thinking changes, interruptions, and overlapping requests invalidate reuse. Overlapping requests use full replay and do not seed a new continuation while another request is pending. Lifecycle events release an Agent reserved for a send that has not started; the bridge still owns cleanup once the send has started. The bridge also discards the Agent after an observed SDK summary or a failed or ambiguous run. If a reused send may already have reached Cursor, the bridge does not automatically replay it. `onPayload` observes the actual delta; if it rewrites a delta, the bridge stops before sending and discards the Agent. The next request can use full replay. `PI_CURSOR_SDK_PAYLOAD_METRICS=1` reports the bytes handed to the SDK, with `promptBreakdown: null` for a delta.

Fewer `send()` bytes do not guarantee fewer model input tokens or lower charges.

## Measure payload size

Start Pi with `PI_CURSOR_SDK_PAYLOAD_METRICS=1` to print a `cursor-sdk-send` JSON line to stderr for each `agent.send()` attempt. This is off by default. A Pi retry that reaches the SDK is another event; a failure before `send()` is not counted.

Alongside the attempt ID and mode, this event reports UTF-8 byte sizes and the registered tool count. `promptBreakdown` separates instructions, history other than tool results, tool results, tool definitions in the prompt, harness notes, and JSON framing. If `onPayload` changes the prompt, its total is measured but the breakdown is `null`. `sdkCustomToolsJsonBytes` measures the JSON representation of the registered tool definitions separately (callbacks are not included); it is not part of `promptBytes`.

Join `cursor-sdk-send` and `cursor-sdk-usage` by `attemptId`, a random ID generated locally for each SDK send. Both carry `sendMode`: `full-replay` (fresh Agent, including any `onPayload` override) or `delta` (continuation on a reused Agent).

Pi summary sends have `summary: true`, `summaryKind` (`compaction` or `branch`) and no JSON prompt breakdown. A replacement send includes `recovery` (`steer`, `tool-change`, `compaction` or `rollover`). The performance report counts these dispatches under `recoveries`, not as additional tool executions or proof of a successful answer.

`cursor-sdk-usage` describes the bridge outcome: `finished`, `length` (output budget reached), `tool-capture` (confirmed cancellation for Pi tool handoff), `aborted`, `timeout` (bridge or Pi idle deadline), or `error`. `firstTextMs` measures from SDK dispatch to the first accepted non-empty SDK text delta, not model selection, hook delivery, thinking output, or time to a final-only answer. It is `null` if no such delta arrived. A failed or interrupted attempt may still have first-text timing.

The usage `source` is `sdk-run` for completed run usage, `sdk-model-calls` for observed calls on cancellation or failure (possibly partial), `estimate` for the tool-capture fallback, or `unreported` when there is no usable report. A confirmed parked cancellation can have status `aborted` and source `sdk-model-calls`; those tokens stay on the original attempt in these metrics. A tool capacity rejection is `error`, not a user abort. Unreported events omit token counters. In reported events, `inputTokens` includes cache reads and writes.

For a diagnosed continuation or replacement failure, `cursor-sdk-usage` and the terminal trace carry `failure.stage` and `failure.category`, plus `failure.batch` when a batch check rejected the handoff. `performance.callbackWaits` counts batches that needed extra time for announced callbacks. `performance.peakModelCallInput` is the largest input reported by a single observed model call, or `null` when none was observed. It is not the cumulative usage, remaining context, or a billing cap.

`performance.batches` counts captured groups and `toolCalls` counts unique captured calls, not confirmed Pi executions. `parkMs` and `toolWaitMs` sum completed waits. `observedModelCalls` counts distinct SDK model-call usage events; `modelCallInputs` lists the first 64 input counts in observation order, without IDs. Events may be missing. Do not add these numbers to Run usage. One SDK send can trigger multiple model calls.

`node scripts/performance-report.mjs < metrics.jsonl` reads usage events only. Each dispatched attempt with a usage record appears once: Pi `compaction-summary` / `branch-summary` (older `summary` records remain separate), a replacement by reason, text `delta`, `park`, or ordinary `full-replay`. A replacement that parks stays in its replacement group. `compaction` means a conversation restart, not a summary. `agentCreations` counts measured creations on these attempts. `performance.promptBytes` copies the send measurement; `byteSamples` counts available sizes. Missing sizes or timings are not zero. SDK token sums exclude estimates and can be partial.

`performance.totalMs` runs from prompt preparation to bridge accounting, including payload hooks, completed park waits and synchronous cleanup, not deferred sweeps. Sums across overlapping attempts are **not** wall-clock session time. The report includes p50/p95 and sample counts. `parks` counts entries into park, including interrupted ones. `callbackWaitMs` holds up to 64 measured batch waits per attempt, one sample across grace and extension, not one per timer. An internal SDK summary is not a separate Pi send.

The other `performance` fields are listed here. `null` means that the step did not run or was not measured, not that it took no time.

| Field                 | Meaning                                                                                                                                                                               |
| --------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `promptMs`            | Building the prompt. Payload hooks are not included.                                                                                                                                  |
| `schemaMs`            | Preparing the tool definitions that are registered with the SDK.                                                                                                                      |
| `agentCreateMs`       | Creating the SDK Agent.                                                                                                                                                               |
| `promptToFirstTextMs` | From the start of prompt preparation to the first accepted non-empty SDK text delta. Rendering is not included.                                                                       |
| `quietTimeout`        | Whether a quiet timer ended a wait for text that precedes a tool call.                                                                                                                |
| `cancelMs`            | From the cancellation request to the end of the wait for it. This does not show that the cancellation succeeded.                                                                      |
| `cleanupMs`           | Cleanup before the result is reported, including the cancellation. Do not add `cancelMs` to it. Later cleanup is not included.                                                        |
| `cacheReadRatio`      | `cacheReadTokens / inputTokens` from SDK reports. It is `null` for an estimate, a missing report or zero input. To combine attempts, divide the sums instead of averaging the ratios. |

`toolWaitMs` covers collecting the calls of a batch, not their execution by Pi. `parkMs` covers the wait for Pi's results, including approval prompts.

Neither event contains prompts, tool arguments, tool names, or API keys. Payload sizes are not HTTP transfer sizes. Token counters are not billing records, and the plugin does not create a metrics file or send telemetry.

### Detailed SDK attempt trace

Start Pi with `PI_CURSOR_SDK_TRACE=1` to emit `cursor-sdk-trace` JSON lines on stderr. This is off by default and independent of payload metrics. When both flags are enabled, join the three event types by `attemptId`. Trace writes are asynchronous and best effort: a full queue or write error can drop trace lines, including the terminal entry. Use `elapsedMs` to interpret event timing rather than the interleaving with payload metrics.

Each trace entry has `sendMode`, `phase`, and monotonic `elapsedMs` since dispatch. An attempt can show SDK Run acquisition, the first non-empty text delta, summary observation, tool capture, cancellation (`confirmed`, `unconfirmed`, or `failed`), and Agent disposal or retention for reuse. Deltas can arrive before the Run handle. The `terminal` entry reports the bridge outcome, usage source, number of captured tool calls, and number of distinct model calls with observed usage. These are bridge observations, not billing or proof of remote termination. A pre-dispatch failure has no attempt trace. If cleanup is deferred, its late events are omitted after `terminal`.

The `cursor-sdk-trace` lines do not print prompts, replies, thinking, tool inputs or results, SDK IDs, paths, credentials, raw events, or error messages.

`PI_CURSOR_SDK_TRACE=1` also turns on the SDK's own `diagnosticLogs` setting. The SDK then writes its internal warnings and errors to stderr as plain lines prefixed `cursor-sdk`, which can include an `[AGENT_ERROR_DIAGNOSTICS]` line with a failed attempt's request ID and why it was retried or given up. A missing line does not mean no attempt failed. The setting is process-wide and is applied when the extension loads; without the flag the bridge does not change it.

The guarantees above cover only the `cursor-sdk-trace` JSON lines. SDK diagnostic lines and other stderr output can contain request IDs, error messages, and other SDK details. Keep captures private and share only the `cursor-sdk-trace` lines after reviewing them.

### Rate-limit errors

`RESOURCE_EXHAUSTED` alone does not establish that you ran out of credits. The bridge compares SDK codes case-insensitively, including a leading bracketed code. Normal resource errors use fixed text. After tool delivery, look for a category such as `continuation / awaiting-output / high-load`:

| Category              | Evidence                                                                          | What to do                                                                       |
| --------------------- | --------------------------------------------------------------------------------- | -------------------------------------------------------------------------------- |
| `high-load`           | Provider reports high demand.                                                     | Wait for capacity to recover or use a model known to be unaffected.              |
| `provider-connection` | Cursor reports difficulty reaching the model provider.                            | Check service status. This does not identify a fault in the local connection.    |
| `quota`               | A request or usage limit, e.g. a specific limit code, HTTP 429 or a quota window. | Check any supplied reset time and account limits. This is not a balance reading. |
| `resource-exhausted`  | Broad resource code without enough evidence to distinguish causes.                | Check service status and usage; do not assume either cause.                      |
| `transport`           | SDK network error or a recognized transport signature.                            | Check connectivity.                                                              |

These diagnoses never authorize automatic replay of an interrupted handoff. Check completed operations before continuing. Explicit throttling on ordinary sends can still be retried by Pi; a bare resource code no longer adds retry-triggering rate-limit wording.

When an SDK call rejects with `RateLimitError`, the Pi error line includes the safe details it carries, for example `(retry after 30 s; 0 of 100 requests left; window resets 2026-12-04T06:00:00.000Z)`. Only the values the server sent are shown, and they are omitted if they would change Pi's retry decision. Pi's backoff is unchanged; the delay is informational.

A rate limit hit while a run is in progress shows no details: the SDK reports run failures as a plain message and code (`RunError`), without the retry delay or quota window.

## Development

Run `npm run check` to build and validate a temporary tarball offline. Follow with `npm run rehearse` to exercise the built extension with Pi. See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, the full offline suite and `npm run pack:check` to retain the archive.
Tests replace the SDK boundary with fakes and do not perform billing, login, or real file-tool execution.
Before using a real account, follow the [live validation checklist](https://github.com/iyoda/pi-cursor-bridge/blob/master/docs/live-validation.md).
`examples/smoke-tools.ts` is for explicit loading only. Normal extension loading and CI do not load it.

GitHub Actions checks Node.js 22.19.0, 24, and 26. Each job runs the test suite, exercises tool ownership through Pi CLI RPC with a fake SDK, checks the tarball, audits dependencies, and verifies that Pi can install, discover, and remove the packed extension without inference. Node 26 also runs all 15 offline rehearsals, including stress (`npm run rehearse -- --all`).
`prepack` runs the full check and build during `npm pack` and `npm publish`. `--ignore-scripts` skips that, so do not use it for distribution.

## License

Original code is **MIT**. `@cursor/sdk` is an external dependency and is not relicensed under MIT.
The build and npm distribution do not vendor the SDK. See [Third-party notices](THIRD_PARTY_NOTICES.md).
