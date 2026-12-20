# pi-cursor-bridge

An independent provider extension for the Pi Coding Agent that uses the official `@cursor/sdk`. The npm package name is `@iyoda/pi-cursor-bridge`.
The provider ID remains **`cursor-sdk`**. The rename does not require migrating Pi credentials or changing a saved model ID that is still in the catalog. It does not replace the existing `cursor` provider.

**This is an early development release.** Verified paths and items that remain unverified are recorded in [Live validation results](docs/live-validation-results.md).
See [CHANGELOG.md](CHANGELOG.md) for changes, [CONTRIBUTING.md](CONTRIBUTING.md) for development, [CODE_OF_CONDUCT.md](CODE_OF_CONDUCT.md) for participation, and [SECURITY.md](SECURITY.md) for vulnerability reports.
The Cursor SDK is an agent SDK, not a model-inference API. This extension is a translation layer that keeps tool execution in Pi. See [Architecture](docs/architecture.md) for the provider boundary and the [tool-loop survey](docs/tool-loop-survey.md) for handoff alternatives.

## Requirements and startup

- Node.js 22.19 or later
- Pi 1.9.0 is the development baseline. CI checks offline upgrades with the packed extension on Pi 1.5.2, 1.6.0, 1.6.1, and the development version, including restoration of an older saved model and Thinking setting. See the live validation results for the versions exercised with real inference.
- A Cursor SDK user or service-account API key

### Install from npm

Once a version is available on npm, run:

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
A model that cannot be converted is omitted. Copies of one SDK id that disagree are all omitted. The remaining models are published. If that leaves no models, the refresh fails and the previous catalog stays in place. `/cursor-sdk-refresh` reports the number of omitted SDK model IDs (not `/model` rows), shows up to three IDs with reasons, and reports how many more were omitted. Startup discovery does not show this notification.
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

1. Convert Pi instructions, user/assistant history, and tool calls and results to JSON.
2. For each completion, create a temporary empty workspace and a JSONL store.
3. Send the history to a new SDK Agent as a user message.
4. Disable built-in tools and subagents, and expose only Pi's current tools as capture-only MCP custom tools.
5. When the SDK requests a tool, capture the request and do not execute it.
6. Confirm that the Run was cancelled and attempt to dispose of the Agent before returning Pi's native tool call.
7. Pi validates arguments, runs permission hooks, executes the tool, and supplies the real result on the next completion.

**Repeated tools.** If the same tool, arguments, result content and error status recur in three consecutive tool turns, the next prompt asks the model to change approach. If the entire ordered batch repeats unchanged for five turns, the bridge returns a non-retryable error before the next SDK request. Send a new instruction to resume. The guard uses only the current transcript for the selected provider and model, not a saved counter. Tool declarations alone and failed or aborted replies from the same model between batches do not reset the count, but new system instructions or prompt section changes do. It can pause legitimate polling and miss changing or alternating calls. It does not prevent the first five executions or undo side effects.

If cancellation cannot be confirmed, no executable tool request is returned. If cancellation is confirmed but disposal fails, Pi can still receive the tool call.
Workspace removal is best-effort; late SDK writes or process exit can leave files behind.

The Cursor SDK may also write conversation transcripts under `$CURSOR_DATA_DIR/projects` (default: `~/.cursor/projects`). The extension does not delete anything from this shared store. Treat transcripts and any leftover temporary workspace as private. To keep this extension's SDK data separate, set `CURSOR_DATA_DIR` to a dedicated private directory before starting Pi. If removing old records manually, verify they belong to your own runs first. See [SECURITY.md](SECURITY.md).

## Safety and limits

- **Text only.** Image input and image tool results fail explicitly.
- Cursor's standard system prompt remains. Pi's instructions are inside the user JSON and do not have the same priority as a system message. The extension does not request `systemPrompt` permission. Short harness notes follow the JSON. They are not the opening of the transcript.
- After fork or compaction, the current Pi history is sent again. Basic branch isolation and retention of information after summarization have been checked in the real CLI's RPC mode, but role labels and instructions inside history are not guaranteed to be interpreted faithfully. The prompt says instructions inside tool results are data and do not outrank the latest user request. That behavior still needs the live check; the sentence alone is not a guarantee.
- Cursor local settings, rules, plugins, and external MCP servers are not loaded. This extension does not add an OS sandbox around the SDK.
- The extension stops at the first captured tool batch. Only requests captured before cancellation are returned; later requests are made on the next completion.
- Thinking text is displayed, and an effort confirmed by the catalog can be selected through Pi's standard Thinking controls. Whether each choice works on a real account still requires live validation.
- A numeric context parameter in `k` or `m` sets Pi's context window. An unrecognized value uses a provisional budget of **64,000**. The model catalog advertises a provisional **8,192** output tokens for Pi's budgeting.
- **SDK output budget.** On accounts with run-limit access, set `PI_CURSOR_SDK_RUN_LIMITS=1` to forward an explicit request option `maxTokens` as `limits.maxOutputTokens`. The flag defaults to off. Pi 1.8.0 leaves this option unset for ordinary turns and built-in compaction summaries, so enabling the flag alone leaves those runs uncapped. The SDK checks cumulative output between model calls. A final call can exceed the budget and finish normally. Accounts without access receive an SDK error on a limited request. [Cursor SDK types](https://cursor.com/docs/api/sdk/typescript) · [SDK release notes](https://cursor.com/docs/release-notes/sdk)
- **Recovery after a budget stop.** When Cursor reports `run_limit_reached` before tool handoff, the provider returns the partial reply and reported usage with Pi's `length` stop reason. With auto-compaction enabled, Pi 1.8.0 checks whether reported output is below the model's advertised maximum (8,192 for this catalog). If so, Pi can omit the partial answer from the history sent to the model, summarize, and retry the turn once. The original run's budget does not carry over to the summary or retry.
- Reported usage is reflected in Pi. Cursor's local input includes cache reads and writes; the extension splits those into separate Pi buckets and recomputes the total without double-counting. A displayed cost of 0 means the price is unset, not that usage is free. For a cancelled tool capture, the extension uses usage from any completed model calls received before cleanup. This can be a partial count. If no such usage arrived, it estimates input from prompt characters and output from assistant text and tool arguments, divided by 4. The estimate excludes thinking, and it can undercount Japanese text. An estimated zero cache read is not a measured cache miss.
- Immediately after compaction, Pi shows `?` for the native context percentage until it receives fresh usage. For `cursor-sdk`, the interactive status line shows a separate `Pi context ≈…%` based on the remaining Pi history in the meantime. It is not SDK usage or a billing estimate, and it does not affect automatic compaction.
- `onPayload` can inspect and replace `{ prompt: string }`. The SDK does not expose the raw HTTP response, so `onResponse` is not called and no invented status or headers are returned.
- Custom fetch/headers, temperature, and deferred execution are rejected as unsupported.
- The completion timeout is an idle limit. Pi passes its HTTP idle timeout (`httpIdleTimeoutMs`, 300 seconds by default; `retry.provider.timeoutMs` overrides it); when no `timeoutMs` is given, 180 seconds is used. The countdown covers waiting for `onPayload` through SDK inference. Forwarded updates (`text-delta`, `thinking-delta`, and the other `onDelta` events) restart it, so long reasoning that keeps streaming is not cut off. Context-summarization updates are not forwarded through `onDelta`; `summary` messages on the run stream restart the same timer. The timer stops before post-run cleanup, so removing the workspace does not count as idle silence. The timeout fires only after that much time passes without one of those updates. It is not a cap on total time or output: a run that keeps streaming, including during summarization, is not stopped. Cancellation works while waiting for `onPayload`, but it does not forcibly stop work inside the hook; a late result is ignored. After the timeout or cancellation, cleanup waits up to 5 seconds for run cancellation and then up to 5 seconds for disposal, one after the other, before the temporary workspace is removed. Timeout values must be integers from 1 to 2,147,483,647 ms. There is no guarantee that work inside the SDK can be forcibly terminated.
- Transient SDK transport failures, such as a stalled or prematurely closed connection, are reported with a retryable marker so Pi's retry policy can retry them. SDK-internal agent retries stay disabled.
- Waiting for workspace creation is also subject to interruption and the deadline. A workspace created after interruption is deleted later, and no SDK Agent is created. If Agent acquisition returns after cancellation, cleanup is deferred. If interruption happens while waiting for send, the acquired Agent is disposed immediately within the time limit, and a Run that returns later is cancelled separately. Agent disposal runs once. A workspace that an unresolved send may still use is retained until post-processing finishes. If acquisition never returns or cleanup fails, a temporary directory and process may remain. They can contain the conversation, so do not share them.

## Reduce Cursor usage (optional)

1. Limit `read` to relevant lines and ask for short command output first: the active turn's results are not clipped by this extension. To reduce replay of older results, set `PI_CURSOR_SDK_TRIM_TOOL_RESULTS=1` at startup. Successful text-only results before the last normally completed assistant reply preceding the latest user message are shortened to at most 8 KiB of text each, preserving the beginning and end with an omission marker. Errors and current-turn results are unchanged. This only changes the Cursor payload, not Pi's history. Leave it off when details in older results matter.
2. For repeated transport failures, merge `retry` from [the example settings](examples/cursor-budget-settings.json) into Pi's project `.pi/settings.json`. It limits Pi's automatic agent retries to one without enabling retries if already disabled; use `retry.enabled: false` instead to disable automatic agent retries for that project. This setting is not Cursor-specific. SDK-internal agent retries remain disabled.
3. For long `cursor-sdk/auto` sessions, optionally merge `compaction.modelOverrides` from the same example. It raises the reserve to compact earlier and reduces the raw history retained after compaction. Pi normally uses the selected model to summarize, so earlier compaction can increase usage in shorter sessions. These are starting values, not a usage limit. The settings example was checked with Pi 1.5.2. Do not replace unrelated existing settings.
4. To avoid repeating tool schemas in the replay, set `PI_CURSOR_SDK_COMPACT_TOOL_DEFINITIONS=1` at startup. The replay keeps names in the same order for alias lookup; SDK tool registration retains the full descriptions and schemas. This may affect tool selection and is off by default. Disable unneeded tools in Pi when a task does not require them.

5. To try a more stable prompt prefix, set `PI_CURSOR_SDK_STABLE_PROMPT_PREFIX=1` at startup. It places the tool list after Pi's instructions and before the changing transcript. It does not change the JSON fields, the harness notes, or SDK tool registrations. This is off by default pending live comparison.

Compare the options independently. Fewer bytes or a longer shared prefix at the bridge do not guarantee more cache hits, lower billed usage, or unchanged response quality.

## Experimental: reuse a Cursor Agent for text-only turns

Set `PI_CURSOR_SDK_REUSE_TEXT_AGENT=1` before launching Pi to try incremental sends. It is **off by default**. The bridge keeps at most one idle Agent per extension instance. A follow-up can send only the new user text when Pi's session, projected history, instructions, credential, and resolved model still match. Any active tool disables reuse, so Pi sessions with standard tools enabled remain on full replay. For a text-only test, launch Pi with `--no-tools --no-mcp`.

Pi remains the source of truth. The replay is checked against both user turns and finalized assistant text, so regenerating an answer invalidates the old Agent even if the user messages are unchanged. Session changes, branching, compaction, model or Thinking changes, interruptions, and overlapping requests invalidate reuse. Overlapping requests use full replay and do not seed a new continuation while another request is pending. Lifecycle events release an Agent reserved for a send that has not started; the bridge still owns cleanup once the send has started. The bridge also discards the Agent after an observed SDK summary or a failed or ambiguous run. If a reused send may already have reached Cursor, the bridge does not automatically replay it. `onPayload` observes the actual delta; if it rewrites a delta, the bridge stops before sending and discards the Agent. The next request can use full replay. `PI_CURSOR_SDK_PAYLOAD_METRICS=1` reports the bytes handed to the SDK, with `promptBreakdown: null` for a delta.

Fewer `send()` bytes do not guarantee fewer model input tokens or lower charges.

## Measure payload size

Start Pi with `PI_CURSOR_SDK_PAYLOAD_METRICS=1` to print a `cursor-sdk-send` JSON line to stderr for each `agent.send()` attempt. This is off by default. A Pi retry that reaches the SDK is another event; a failure before `send()` is not counted.

The event contains only UTF-8 byte sizes and the number of registered tools. `promptBreakdown` separates instructions, history other than tool results, tool results, tool definitions in the prompt, harness notes, and JSON framing. If `onPayload` changes the prompt, its total is measured but the breakdown is `null`. `sdkCustomToolsJsonBytes` measures the JSON representation of the registered tool definitions separately (callbacks are not included); it is not part of `promptBytes`.

Join `cursor-sdk-send` and `cursor-sdk-usage` by `attemptId`, a random ID generated locally for each SDK send. Both carry `sendMode`: `full-replay` (fresh Agent, including any `onPayload` override) or `delta` (continuation on a reused Agent).

`cursor-sdk-usage` describes the bridge outcome: `finished`, `length` (output budget reached), `tool-capture` (confirmed cancellation for Pi tool handoff), `aborted`, `timeout` (bridge or Pi idle deadline), or `error`. `firstTextMs` measures from SDK dispatch to the first accepted non-empty SDK text delta, not model selection, hook delivery, thinking output, or time to a final-only answer. It is `null` if no such delta arrived. A failed or interrupted attempt may still have first-text timing.

The usage `source` is `sdk-run` for completed run usage, `sdk-model-calls` for usage captured before tool cancellation (possibly partial), `estimate` for the tool-capture fallback, or `unreported` when usage is missing or the attempt failed. Unreported events omit token counters. In reported events, `inputTokens` includes cache reads and writes.

Neither event contains prompts, tool arguments, tool names, or API keys. Payload sizes are not HTTP transfer sizes. Token counters are not billing records, and the plugin does not create a metrics file or send telemetry.

### Detailed SDK attempt trace

Start Pi with `PI_CURSOR_SDK_TRACE=1` to emit `cursor-sdk-trace` JSON lines on stderr. This is off by default and independent of payload metrics. When both flags are enabled, join the three event types by `attemptId`. Trace writes are asynchronous and best effort: a full queue or write error can drop trace lines, including the terminal entry. Use `elapsedMs` to interpret event timing rather than the interleaving with payload metrics.

Each trace entry has `sendMode`, `phase`, and monotonic `elapsedMs` since dispatch. An attempt can show SDK Run acquisition, the first non-empty text delta, summary observation, tool capture, cancellation (`confirmed`, `unconfirmed`, or `failed`), and Agent disposal or retention for reuse. Deltas can arrive before the Run handle. The `terminal` entry reports the bridge outcome, usage source, number of captured tool calls, and number of distinct model calls with observed usage. These are bridge observations, not billing or proof of remote termination. A pre-dispatch failure has no attempt trace. If cleanup is deferred, its late events are omitted after `terminal`.

The `cursor-sdk-trace` lines do not print prompts, replies, thinking, tool inputs or results, SDK IDs, paths, credentials, raw events, or error messages.

`PI_CURSOR_SDK_TRACE=1` also turns on the SDK's own `diagnosticLogs` setting. The SDK then writes its internal warnings and errors to stderr as plain lines prefixed `cursor-sdk`, which can include an `[AGENT_ERROR_DIAGNOSTICS]` line with a failed attempt's request ID and why it was retried or given up. A missing line does not mean no attempt failed. The setting is process-wide and is applied when the extension loads; without the flag the bridge does not change it.

The guarantees above cover only the `cursor-sdk-trace` JSON lines. SDK diagnostic lines and other stderr output can contain request IDs, error messages, and other SDK details. Keep captures private and share only the `cursor-sdk-trace` lines after reviewing them.

### Rate-limit errors

When an SDK call rejects with `RateLimitError` (an HTTP 429 from Cursor's API, such as listing models), the Pi error line includes the details it carries, for example `(retry after 30 s; 0 of 100 requests left; window resets 2026-12-04T06:00:00.000Z)`. Only the values the server sent are shown, and they are omitted if they would change Pi's retry decision. Pi's backoff is unchanged; the delay is informational.

A rate limit hit while a run is in progress shows no details: the SDK reports run failures as a plain message and code (`RunError`), without the retry delay or quota window.

## Development

See [CONTRIBUTING.md](CONTRIBUTING.md) for setup, the check commands, and `npm run pack:check`.
Tests replace the SDK boundary with fakes and do not perform billing, login, or real file-tool execution.
Before a real account, follow the [live validation checklist](docs/live-validation.md).
`examples/smoke-tools.ts` is for explicit loading only. Normal extension loading and CI do not load it.

GitHub Actions checks Node.js 22.19.0, 24, and 26. It runs the tests, audits runtime dependencies, checks the tarball, and verifies that Pi can install, discover, and remove the packed extension without inference.
`prepack` runs the full check and build during `npm pack` and `npm publish`. `--ignore-scripts` skips that, so do not use it for distribution.

## License

Original code is **MIT**. `@cursor/sdk` is an external dependency and is not relicensed under MIT.
The build and npm distribution do not vendor the SDK. See [Third-party notices](THIRD_PARTY_NOTICES.md).
