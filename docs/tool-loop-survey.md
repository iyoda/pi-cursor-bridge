# Tool-loop survey

**Historical snapshot, 2026-12-21 (JST).** “This repository” below refers to the replay implementation at the time of the survey. The development checkout now parks SDK callbacks by default (`multi`); set `PI_CURSOR_SDK_PARK_TOOL=0` for the replay path described here. See [current architecture](architecture.md) and [validation results](live-validation-results.md).

This note compares how Cursor/SDK host bridges resolve the tool loop, and explains what "park" means. It is a survey of local checkouts and published implementations, not a live inference result.

The Cursor SDK is an agent runtime, not a model-inference API. A custom tool's `execute()` (or an MCP `CallTool`) blocks the same agent run until it returns. When the host (Pi or Hermes) is the real executor, a bridge has two practical options:

1. **Park and continue.** Leave `execute()` / `CallTool` unresolved, hand the call to the host, then resume the same run when the host returns a result.
2. **Capture and disconnect.** Record the call, cancel the run, then replay host history on the next completion.

At the time of this survey the repository used capture-and-disconnect. Same-run implementations let the model see a normal tool result. Disconnect-and-replay needs confirmed cancellation and a re-read of history, and this repository's live validation has recorded one case where the model re-requested the same tool after the result was replayed.

## What "park" means

Park means leaving a Cursor SDK tool call unfinished and waiting until the host returns a result.

When the model calls a custom tool, the SDK invokes `execute()` (or MCP `CallTool`). The same agent run cannot take the next step until that function returns. If Pi or Hermes is the real executor, the bridge does not run the tool itself. It records the call and leaves the Promise unresolved. That wait is the park.

The flow is:

1. The model requests a tool.
2. The bridge's `execute()` is invoked.
3. The bridge hands the call to the host and waits.
4. The host approves and executes, then returns a result.
5. The bridge resolves the Promise with that result.
6. The same Cursor run continues, and the model can answer or request another tool as a normal tool result.

`cursor-to-pi` returns `registerCall()` from custom-tool `execute` and waits until Pi's next request includes a `toolResult`. `CursorProviderHermes` documents that a custom-tool callback parks, then receives the result after Hermes runs the tool. `pi-cursor-sdk` uses a loopback MCP instead of SDK `customTools`, but `CallTool` still waits for Pi's result.

This repository records the first tool batch, cancels the run, and replays history after Pi executes. Park keeps the run alive and returns the result on the same conversation.

## How each implementation cuts the loop

| Implementation                     | Host   | How tools are exposed                        | How the loop is cut                                                                |
| ---------------------------------- | ------ | -------------------------------------------- | ---------------------------------------------------------------------------------- |
| `lukeinx/cursor-to-pi`             | Pi     | SDK `customTools`                            | Park `execute`. Resume the same run on Pi `toolResult`                             |
| `fitchmultz/pi-cursor-sdk`         | Pi     | Loopback MCP (`customTools` not adopted)     | Park MCP `CallTool`. Return Pi results to the same live run                        |
| `bittopaz/pi-provider-cursor`      | Pi     | SDK `customTools`                            | Wait in a `Park` map; `resolvePark` on the result                                  |
| `arnavprabhu/CursorProviderHermes` | Hermes | SDK custom tools                             | Park the callback. Continue the same run after Hermes executes                     |
| `mcpeezy/hermes-cursor-sdk`        | Hermes | SDK `customTools` + hooks                    | Record the call and discard the run. Hermes returns the result on the next request |
| `anpicasso/hermes-cursor-provider` | Hermes | Default `<tool_call>` text; native is opt-in | Extract text, or send an inert ACK and then cut the run                            |
| `atikoro/hermes-cursor-bridge`     | Hermes | SDK tools disabled + `outputSchema`          | Take the tool request as structured JSON; do not let the SDK execute tools         |
| `github/pi-cursor`                 | Pi     | Private-protocol MCP exec                    | Park exec and return Pi results on the same stream                                 |
| **This repository**                | Pi     | Capture-only `customTools`                   | Cancel the run on the first batch; replay history on the next completion           |

## Same-run continuation

### `cursor-to-pi`

One Cursor agent is kept per Pi session. Custom-tool `execute` returns `registerCall()` and waits until Pi's next request includes a `toolResult`. When results are ready they resolve, and the same run continues. Parallel calls wait 50 ms and are handed to Pi together. A waiting run is cancelled only when the tool set changes mid-turn.

```ts
execute: (args, ctx) => s.registerCall(tool.name, args, ctx?.toolCallId);
```

### `pi-cursor-sdk`

The Cursor agent loop is kept. Pi tools are bridged over a loopback MCP. Documentation holds `local.customTools` pending SDK cancel/timeout support. MCP `CallTool` waits for Pi's `toolResult` and returns that result to the same live run. The bridge does not call Pi's `execute()` directly. The Pi provider turn closes once on `toolUse`; the next Pi turn drains the pending run. Relevant files include `src/cursor-pi-tool-bridge*.ts` and `src/cursor-provider-live-run-drain.ts`.

### `CursorProviderHermes`

Hermes tools are registered as Cursor custom tools, and `execute` parks. The plugin returns `finish_reason="tool_calls"`. After Hermes approves and executes, the result is passed to the parked callback. Cursor retries the same call ID after about 270 seconds, so duplicate execution is prevented by call ID. The default wait limit is 7200 seconds.

### `pi-provider-cursor`

Unfinished calls sit in `parks` and are resolved by `resolvePark` when Pi returns a `toolResult`. A call missing required arguments is not parked; an error result is returned immediately. See `src/cursor-session.ts`.

### `pi-cursor` (same problem, not the SDK)

Private `agent.v1` delivers MCP exec and the bridge parks. When Pi returns a result, `mcpResult` is written back on the same stream and Cursor's wait is released. Native Read/Shell are rejected; eight consecutive rejections stop with `LOCAL_TOOL_LOOP_ERROR` (`src/stream/local-tool-policy.ts`, `MAX_LOCAL_TOOL_REJECTIONS = 8`).

## Disconnect and continue from host history

### This repository

Pi tools are registered as `pi_tool_N`. `execute()` records the call and does not return a result. After the first batch is recorded, Pi's native tool call is returned only when run cancellation is confirmed. The next completion sends JSON history to a new Agent. Harness notes say tools are capture-only and that host Pi will execute them after this run stops.

```ts
            if (!drainScheduled) {
              drainScheduled = true;
              void captureBatch().catch(() => captured());
            }
            return new Promise<never>((_resolve, reject) => {
              releases.push(() =>
                reject(
                  new Error("Execution delegated to Pi; SDK run cancelled."),
```

The model does not see a tool result inside the same run. Replayed history has to be read as already executed. [Live validation results](live-validation-results.md) record one unexpected repeated tool request after the result was replayed (2026-11-27). A later handoff-note comparison did not reproduce that repeat, even without the note, so the note's effect is not established. The production prompt was unchanged in that experiment.

### `hermes-cursor-sdk`

This also captures and discards the run. `execute` returns an unresolved Promise, and `setImmediate` ends the worker. Project hooks reject native operations. Hermes returns the real result on the next request. The prompt says not to repeat a completed request just because it is in history.

### `hermes-cursor-provider`

The default path does not use SDK custom tools. The model writes a `<tool_call>` block and the bridge extracts it. Opt-in native mode returns a fixed ACK immediately and does not park. The ACK says Hermes will execute after this turn and not to repeat the same call. When Cursor starts a second answer, the run is cancelled and the full transcript is replayed on the next turn.

### `hermes-cursor-bridge`

Built-in tools and MCP are emptied. When tools are present, `outputSchema` accepts only `content` or `tool_calls`. The SDK is not allowed to execute tools, so the loop does not start. The cost is that tool-bearing turns cannot stream, and the approach depends on models that support structured output.

## Difference from this repository

Even with the same Pi + `@cursor/sdk` stack, `cursor-to-pi` and `pi-cursor-sdk` keep the SDK run alive while the host executes, and return the tool result on the model's normal path. This repository prefers stopping the run before handing the call to Pi, then replaying history on the next turn.

If this implementation changes how it resolves the tool loop, other implementations already do one of the following:

- Move toward park-and-continue, and return Pi results to the same run's `execute` / MCP waiter.
- Keep disconnect-and-replay, and make the result-bearing send state that Pi already executed the tool. The handoff-note comparison in this repository has not established that effect.

Park-and-continue favors cache and context continuity. Disconnect-and-replay makes confirmed cancellation and Pi-owned execution easier to enforce, and leaves room for the model to re-request a tool call that is already in history.

## Sources

Local checkouts: this repository (`src/bridge.ts`, `src/provider.ts`), `atikoro/hermes-cursor-bridge`, `github/pi-cursor`, `github/hermes-cursor-provider`, and `~/.hermes/plugins/cursor-provider`.

Published implementations: `lukeinx/cursor-to-pi`, `fitchmultz/pi-cursor-sdk`, `bittopaz/pi-provider-cursor`, `mcpeezy/hermes-cursor-sdk`, `arnavprabhu/CursorProviderHermes`.
