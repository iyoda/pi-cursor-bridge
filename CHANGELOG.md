# Changelog

## Unreleased

- Remove `PI_CURSOR_SDK_SUMMARY_TARGET_CHARS` and `PI_CURSOR_SDK_SUMMARY_THINKING`. Pi summaries always aim for at most 6000 characters and use the Thinking level that Pi requests, as before by default.
- Keep the idle text-only Agent out of requests for which Pi sets `disableContinuation`. Remove it at once when the next request does not match, for example after a change of account, instead of when that request ends. Do not reuse an Agent after a stream hook failed.
- Reuse a text-only Agent only if the conversation that the SDK stored contains all of its answers. If the connection broke right after an answer, or the SDK could not write its state, the next turn went to an Agent that did not know that answer. Such a turn now sends the full history.
- Do not make a request wait until the Agent of an earlier text-only turn is disposed. A reply could end up to about six seconds late if that Agent was slow to close, for example when tools were enabled after a text-only turn. Session events, including shutdown, still wait for the disposals that are in progress when they arrive.
- Show in the trace (`PI_CURSOR_SDK_TRACE=1`) how the disposal of an Agent that was kept for reuse ended, and a failed cleanup after a send that was still pending when the request was aborted or timed out. These entries follow `terminal`.
- Keep the usage that the SDK reported for a Run that threshold compaction ends, also if the bridge cannot confirm that the Run stopped, if the compaction fails, or if the Run was lost before. In these three cases it was missing from the session. The next reply of the session includes it once; a separate request without tools normally leaves it.
- Leave a Run alone when an older request of the same session fails or is aborted. If a request without tools was still pending while a later request started a Run, its failure stopped that Run, and the tool results then ended with `no-owner`.

## [0.2.11]

- Continue when Cursor's model calls a tool that Pi did not offer, for example after a typing error in the name. The SDK answers such a call with an error and does not pass it to the bridge, which previously waited for it, up to 6 seconds by default, and then stopped with `missing-callbacks`, without running the other calls of the batch. The other calls now run once the error arrives within that wait, if the SDK reported the whole batch in one open step with a matching count and matching IDs. Other batches with such a call still stop. The model gets the error only in the same Run: Pi's history, and so a new Run, does not contain the call. In `multi`, unknown calls count towards `PI_CURSOR_SDK_MAX_CALLS` and `PI_CURSOR_SDK_ROLLOVER_AT`. Batch errors show them as `rejected=N` and mark any other MCP call that the SDK reports as an error as `failed` instead of `done`.
- Accept a reply whose text is interrupted by thinking. The SDK's final text then holds only the last part, and the reply ended with `Cursor final text disagreed with streamed text.`
- Do not repeat the text from before the last tool call when Cursor's model ends without writing anything after the results. The last message then has no text, so `pi -p` prints none. If a tool call interrupted that text and Pi has not shown its end, the last message still contains the whole text.
- Show text and thinking that Cursor sends while a tool call waits for Pi. If the model wrote more after the results, this text was lost without a message, or the reply ended with `Cursor final text disagreed with streamed text.` It now appears at the start of the next message, with a blank line before the text that follows it. If the tool call cut a text in two, the next message shows that text from its start. A hook for provider stream events still does not get this output. This applies to `multi`; cancel-and-replay still drops such text.
- Accept a reply whose text is interrupted by a user message that Cursor adds to the Run. It ended with the same error. A blank line now separates the two texts.
- Shorten older tool results in every full replay, including those of the current turn. Rollovers, retries and steering previously resent the results of the current turn in full. The 10 newest results, at least the newest 64 KiB, results after the second-to-last assistant message and errors stay complete. Older successful results keep at most 4 KiB instead of 16 KiB. Set `PI_CURSOR_SDK_TOOL_RESULT_LIMIT=16384` for longer excerpts, or `PI_CURSOR_SDK_TRIM_TOOL_RESULTS=0` to keep all results complete.
- Stop instead of running a tool call again when Cursor reuses the ID of its start or callback for another request after Pi returned the result. The bridge previously compared repeated starts only while Pi was executing and paired calls with different IDs by their arguments, so the same operation could run twice. The Run now stops with `late-marker` or `late-call`. The same operation under new IDs still runs.
- Leave `docs` out of the npm package, which unpacks to about a third less. The README links to the documents on GitHub.
- Warn in the TUI at startup and reload when a `PI_CURSOR_SDK_*` environment variable is not a known setting, for example because of a typing error or because the setting was removed.
- Remove `PI_CURSOR_SDK_COMPACT_TOOL_DEFINITIONS` and `PI_CURSOR_SDK_STABLE_PROMPT_PREFIX`. The replay always contains the full tool definitions, after the transcript.
- Remove `PI_CURSOR_SDK_RUN_LIMITS`. The bridge never sends `maxTokens` to the SDK, as before with the setting off. The failure category `run-budget` is gone, because only that setting could cause it.
- Remove `PI_CURSOR_SDK_MAX_BATCH`, `PI_CURSOR_SDK_PREAMBLE_QUIET_MS` and `PI_CURSOR_SDK_CLEANUP_TIMEOUT_MS`. Their defaults now always apply. If you set both `MAX_BATCH` and `MAX_CALLS`, the bridge now switches Runs at half of `MAX_CALLS`, for example after 16 calls instead of 25 with `MAX_BATCH=8` and `MAX_CALLS=32`. Set `ROLLOVER_AT` to choose another point.
- Remove the mode with one tool call per Run, `PI_CURSOR_SDK_PARK_TOOL=1`. The value `1` now counts as invalid and selects `0`, cancel and replay. Leave the variable unset for the default `multi`.
- Remove the `Pi context ≈…%` and `Pi history ≈…%` estimates from the status line. After compaction, only Pi's own `?` is shown until a successful reply reports usage.

## [0.2.10]

- Offer Cursor only Pi's tools, not its own MCP helper calls such as `get_mcp_tools`. The SDK does not report such calls to the bridge, and Cursor was observed counting `get_mcp_tools`. A batch that mixes one with Pi's calls could therefore stop with `missing-callbacks` or `listing-conflict`.
- Send Cursor the full tool descriptions and parameter schemas by default, because the model can no longer look them up. Full replays grow by the size of the enabled tools' definitions. `PI_CURSOR_SDK_COMPACT_TOOL_DEFINITIONS=1` restores names only in the replay.
- Keep the Run when Cursor requests another tool while Pi is executing a `multi` batch. The new call waits and becomes the next batch, after the current results are returned. This previously stopped with `parked/late-call` or `parked/late-marker`. A model step that only closes during execution no longer stops the Run with `parked/late-batch`. Repeated IDs, unmatched requests and exceeded limits still stop the Run. The `parked/late-…` and `parked/capacity` errors now include the counts and events.
- Accept a tool batch when Cursor plans it in several consecutive steps before dispatching it. Such a batch was previously rejected with `step-boundary` or `listing-conflict`. No tool may start during those steps, the dispatched starts must carry a model-call ID that no plan used, and the dispatched count, starts and calls must still match one-to-one. The largest count applies to the tool limits.
- Report why the Run was lost when steering or a tool update arrives before its cleanup ends. The error previously said only `restart` and omitted the usage of the lost Run.
- Report the usage of a Run on the request that fails to continue or replace it, including when the user aborts that request, the session changes, its payload hook fails, the results do not match or a tool returned an image. Such an error previously showed a usage of 0, or omitted the answer that had already finished. The usage is still omitted if the user aborts while Pi executes a tool, because Pi then ends the turn without asking the bridge.
- Keep the recorded reason and usage of a lost Run when a separate request, successful or not, arrives before the tool results, unless that request starts a new Run with tools or follows a new prompt. Previously any such request discarded them, and the results stopped with `no-owner` and a usage of 0.
- Stop when Pi returns tool results together with a tool or instruction update, but without a new user instruction, after their Run is gone. The bridge previously sent those results to a new Run without saying that the first one was lost. The error gives the recorded reason and usage if the Run was lost during tool execution. Selecting another Cursor model while Pi executes tools now also stops this way; send a new instruction to continue with that model.
- Do not start a Run for steering, a queued follow-up or an automatic retry while the previous Run may still be working because its cancellation failed or had no effect. The request stops with `unconfirmed`, or with the recorded reason if the Run was lost during tool execution. A new instruction after that error starts a new Run. Previously such a request could start a second Run beside the first.
- Keep the Run open while Pi executes tools after an instruction that is followed by a tool or instruction update, and after a switch from another provider during its tool execution. The first request worked before, but the next one stopped with `no-owner`.
- Check the costs, input types and Thinking maps of saved models before restoring them. A damaged row is omitted until the next catalog refresh; intact rows still load. Unrecognized Thinking levels are ignored.

## [0.2.9]

- Compare SDK error codes case-insensitively in diagnostics. Distinguish high demand, provider connection failures and request or usage limits. A bare resource code no longer claims a quota hit or suggests an automatic retry.
- Avoid serializing and hashing the same parked history prefix twice. Skip unused prompt-tool projections on delta turns, without caching mutable history or schemas.
- Separate Pi summary, replacement, parked, text continuation and ordinary sends in offline reports. Include opt-in prompt bytes, total duration and per-batch callback wait samples without exposing payloads.
- Isolate Pi branch summaries like compaction, including the optional Thinking reduction and text target. Keep normal tree navigation and subsequent conversation turns separate.
- Classify failures after tool-result delivery. Allow a successful internal SDK summary to finish the same resumed Run with text only. Never pass another batch across that summary or replay the operations.
- Isolate Pi compaction on disposable tool-free Agents. Ask for concise checkpoints (default target 6000 characters per request) and optionally lower summary Thinking without changing ordinary turns. Keep Pi's history boundaries and full checkpoints.
- Show why a tool callback wait ended and how long it lasted when a batch is withheld. Opt-in metrics include the last wait per send. No change to deadlines, execution or retry policy.
- Warn in the Pi TUI at startup or reload when recognized Cursor SDK settings have invalid values. Only setting names are shown. Existing fallbacks are unchanged.
- Keep `/cursor-sdk-refresh` omission counts and previews separate across overlapping commands and background discovery. Do not report success when Pi declines the catalog update or notify a stale UI after reload.
- Register Pi tools with the SDK under their own names. Fall back to `pi_tool_N` only when a name is empty, duplicated, or unsafe as an MCP key, and reference those tools by JSON index in the harness notes.
- Add an offline package check and Pi CLI ownership tests. Keep verified release archives separate from temporary and same-version candidate builds.

## [0.2.8]

- Separate SDK usage accounting from Pi session updates and share Run types without introducing a dependency between the adapter and the continuation loop. No changes to public exports, settings, prompts or handoff behavior.
- Check dependency boundaries and replay versioned SDK event traces in CI. Document which `multi` scenarios have live evidence and which have only offline coverage.

## [0.2.7]

- Avoid premature auto-compaction from cumulative Cursor usage. On Pi hosts with `appendUsage`, keep the verified last model call on a successful reply and count earlier usage separately in session totals. Successful replacements no longer use retired Runs as context. `PI_CURSOR_SDK_SPLIT_USAGE=0` restores the old behavior.
- In `multi`, allow up to six seconds total for outstanding MCP callbacks after concrete starts or for the rest of a wider same-step listing after a verified MCP prefix. Wake on completion and require one-to-one pairing after the extension. Set `PI_CURSOR_SDK_MCP_WAIT_MS=250` for the previous timing. No extra delay for ordinary complete batches.
- Preserve the bounded batch reason, counts and notification order when a replacement Run stops at tool handoff. Distinguish a missing callback from a missing start or an unanswered listing at Run termination. No change to execution or replay policy.
- Require one-to-one MCP pairing even in the same step. A missing start stays incomplete regardless of callback timing. Equal counts no longer admit swapped MCP arguments or a callback without an ID. Listing remains a consistency check, not a source of calls.

## [0.2.6]

- Distinguish a lost SDK Run during Pi tool execution from a mismatching continuation. Preserve observed usage for one matching failed reply during or after cleanup, without resending the request or releasing stale callbacks.
- Fix a false incomplete-batch rejection when local SDK 1.7.0 closes a step between a tool listing and the next step’s tool starts. Check the larger count against capacity. Recognize a smaller or larger dispatch count only after a complete group of MCP starts in the adjacent step, before any callback. For batches carried across that boundary without a shared nonempty model-call ID, verify every start against its callback. Include a bounded reason and counts in batch errors, without IDs or arguments.

## [0.2.5]

- In `multi`, remove the default eight-call batch cap. Switch Runs after a verified batch reaches or crosses 32 calls (`PI_CURSOR_SDK_ROLLOVER_AT`) and reject the whole batch if it would exceed 64 calls in one Run (`PI_CURSOR_SDK_MAX_CALLS`). The model prompt is unchanged. Larger batches can increase concurrent work in Pi.
- Keep `PI_CURSOR_SDK_MAX_BATCH` as an optional independent cap (1–64). Report the effective limit and minimum observed count on overflow. Give staggered, already announced callbacks the same bounded wait when the capture turn budget runs out.
- Check SDK step listings before handoff, including when a start marker and its callback are both delayed. Never create calls from announcements.
- Derive rollover headroom from explicit Run limits. Preserve the prior reservation for paired caps. Invalid explicit batch and Run caps fall back to 8 and 32 respectively.
- Credit observed model calls once on a failed parked reply, independently of cancellation proof. No change to automatic replay restrictions.

## [0.2.4]

- Distinguish replacement dispatch, waiting, streaming and tool handoff failures with fixed diagnostic labels. Keep automatic replay suppressed.
- In `multi`, wait briefly for announced but delayed SDK callbacks before rejecting a partial batch. Report callback waits and peak observed model input in opt-in metrics.
- Show an independent Pi history estimate if cumulative usage puts the native indicator above 100%. Do not change accounting or compaction thresholds.

## [0.2.3]

- In `multi`, switch Runs at a verified tool boundary when the next maximum-size batch would not fit. Allow three capacity switches per chain by default (`PI_CURSOR_SDK_MAX_ROLLOVERS=0` disables them). Each switch sends updated history and may increase usage.
- Distinguish batch and Run tool limits in errors and report `rollover` in opt-in recovery metrics.
- Credit observed usage from confirmed parked cancellations to Pi once on replacement. Keep the SDK idle clock in the bridge, including parked waits, separate from payload-hook timeout.
- Document the 0.2.x handoff contract and require one-use spending authorizations for maintainer live probes only. Normal Pi usage is unaffected.
- Update the Pi development baseline to 1.12.0 and TypeBox to 1.4.12. Remove obsolete semver and minimatch overrides.

## [0.2.2]

- Recover from steering and tool loadout changes after a validated tool batch. Confirm cancellation and cleanup before sending the updated Pi history. A rejected provider request from another explicit session no longer cancels the active Run.
- Bound idle text Agent retention to five minutes by default (`PI_CURSOR_SDK_TEXT_AGENT_IDLE_MS`). Add recovery reasons to opt-in metrics and the performance report.

## [0.2.1]

- Allow a fresh Run after Pi automatically compacts a pending tool turn at its context threshold. Require confirmed cancellation, successful compaction and a matching batch. Other invalidated continuations still stop without replay.

## [0.2.0]

### Changed defaults

- Use `multi` for eligible tool turns. Pi still checks permissions and executes tools. The SDK Run now waits for sequential or parallel results, up to 8 calls per batch and 32 per Run by default. `PI_CURSOR_SDK_PARK_TOOL=0` restores cancel-and-replay; `1` allows one call per Run.
- Send tool names in the replay while retaining full SDK registrations. Shorten eligible historical results to 16 KiB without modifying Pi history. Reuse compatible Agents on tool-free text follow-ups. See [migration and rollback](README.md#upgrading-from-01x) for individual switches and the 0.1.x behavior.

### Reliability and diagnostics

- Preserve the repeated-tool pause across failed replies. In `multi`, warn after three matching turns and cancel before delivering a fifth identical batch of results. Pi may already have executed those operations. Check side effects before resuming with a new instruction.
- Reject divergent streamed and final text. Match preambles split by Thinking without accepting changed text. Reject duplicate call IDs in parked Runs; deduplicate identical IDs and reject conflicts in replay mode.
- Validate limits for historical output, tool batches, Runs, preamble waits and cleanup. Avoid redundant history serialization and unnecessary quiet timers.
- Include safe quota metadata on model refresh failures. Add opt-in phase timings, cache-read ratios and per-model-call usage diagnostics. See [measurement guidance](README.md#measure-payload-size).

### Dependencies

- Update Cursor SDK to 1.7.0 and the Pi development baseline to 1.11.0. Pi peer ranges are unchanged.

## [0.1.9]

- Prompt the model to change approach after three consecutive turns repeat a call with the same result. After five identical tool batches and results, pause before the next Cursor request. Send a new instruction to resume.

## [0.1.8]

- `PI_CURSOR_SDK_TRACE=1` also enables the SDK's internal diagnostic lines (`diagnosticLogs`) on stderr. They are not covered by the trace's content guarantees.
- Show the retry delay and the `X-RateLimit-*` quota window in Pi's error line when an SDK call rejects with `RateLimitError` (an HTTP 429 from Cursor's API, such as listing models). Rate limits during a run show no details, because the SDK does not report them for run failures.
- Update the development baseline to Pi 1.9.0. CI checks offline upgrades of the packed extension on Pi 1.5.2, 1.6.0, 1.6.1, and 1.9.0. The Pi peer ranges are unchanged.

## [0.1.7]

- Update `@cursor/sdk` to 1.5.6. Accounts with SDK run limits can enable `PI_CURSOR_SDK_RUN_LIMITS=1` to apply a request’s explicit `maxTokens` budget between model calls. When the SDK stops a run at its budget, the provider returns partial text, reported usage and Pi’s `length` stop reason. Pi 1.8.0 may then compact and retry once.

## [0.1.6]

- Keep SDK attempt diagnostics separate from run cleanup and tool handoff. The diagnostic events and the requirement for confirmed cancellation before Pi receives executable calls are unchanged.
- Add a checkout-only tool handoff probe and record one successful live round trip on Pi 1.8.0 and Cursor SDK 1.5.3. The probe is not included in the npm package or run by default.
- Point the shipped third-party notice to the SDK version in the manifest. Update the development Pi tree to use patched `minimatch`; the runtime Cursor SDK and Pi peer dependencies are unchanged.

## [0.1.5]

- Fix `pi install npm:@iyoda/pi-cursor-bridge` failing to load with `Cannot find module 'zod'`. Pi installs packages without peer dependencies, so `zod`, which `@cursor/sdk` requires as a peer, is now a direct dependency.

## [0.1.4]

- Add opt-in `PI_CURSOR_SDK_TRACE=1` for metadata-only SDK attempt lifecycle diagnostics on stderr.
- Use `@cursor/sdk` `1.5.3` as the runtime dependency.
- Verify packed-package installation, upgrade, and removal offline on Pi 1.8.0 in addition to 1.5.2, 1.6.0, and 1.6.1.

## [0.1.3]

- Show the local extension as `cursor-sdk-bridge` instead of `dist` in Pi's startup list. The npm package name and provider ID are unchanged.
- Add opt-in Cursor Agent reuse for compatible text-only follow-ups (`PI_CURSOR_SDK_REUSE_TEXT_AGENT=1`). Pi remains the source of truth, and tool-enabled requests still use full replay.
- Add an opt-in stable prompt layout (`PI_CURSOR_SDK_STABLE_PROMPT_PREFIX=1`) that puts tool definitions before replay history. Neither experiment changes the default dispatch behavior or guarantees lower billed usage.
- Pair payload and usage diagnostics by attempt, with send mode, first-text timing, and reported cache counters. For cancelled tool captures, use available SDK model-call usage before falling back to an estimate.

## [0.1.2]

- Report Cursor runs that finish without non-blank answer text or a tool call as non-retryable errors. Thinking still streams normally, and an empty compaction summary is not saved.
- Show an approximate Pi context percentage after compaction until fresh usage is available.
- Verify packed-package upgrades offline on Pi 1.5.2, 1.6.0, and 1.6.1, including saved model selection, Thinking clamped by the cached level map, and fallback from an empty or unreadable cache.
- Document how to compare Cursor prompt payload savings with an offline replay benchmark, without sending inference requests.

## [0.1.1]

- Keep manual API-key login, `CURSOR_API_KEY` precedence over `models.json`, and the SDK-owned model catalog when registering `cursor-sdk` with Pi.
- Restore older cached rows and SDK selections without deleting the model cache.
- Use `@cursor/sdk` `1.4.2` as the runtime dependency.

## [0.1.0]

This is an early development release.

- Rename the extension to `pi-cursor-bridge` (`@iyoda/pi-cursor-bridge` on npm). Keep the Pi provider ID `cursor-sdk` and existing commands and settings unchanged.

- Add optional Cursor payload savings for historical tool results and repeated tool definitions, plus an example of Pi retry and compaction settings. The default prompt is unchanged.

- Run inference through the official `@cursor/sdk` as Pi's independent provider `cursor-sdk`. The existing `cursor` provider is not replaced.
- Keep Pi's tool execution, permissions, and history. SDK custom tools are used only to capture requests.
- Choose the model, fast, and Max Mode with `/model`, and choose effort with Pi's Thinking controls.
- Text only. Images, custom fetch, temperature, and deferred execution are rejected before a request is sent. A request `maxTokens` is not forwarded and does not reject the request, because the SDK has no output cap.
- If one model cannot be converted, omit that model and publish the rest. If none remain, show the reason and keep the previous catalog. When some models are omitted, `/cursor-sdk-refresh` reports the SDK model ID count and up to three IDs with reasons. An SDK id whose copies disagree is omitted entirely.
- Restore the stored catalog, including SDK selections, before the next fetch so a saved model still resolves. When Pi omits `reasoning`, use the `off` route when that row advertises one, and otherwise the SDK default variant.
- Put the short harness notes after the JSON transcript, so they are not the opening the model treats as the request.
- Ship the changelog, code of conduct, contributing guide, and vulnerability contact with the package.
- Do not bundle `@earendil-works/pi-ai` or `@earendil-works/pi-coding-agent`, which Pi provides. Their peer range is `*`. Live validation uses Pi 1.5.2; offline installation, model discovery, and removal are checked on Pi 1.5.2 and 1.6.0.
- Retry removal of the temporary workspace when the SDK store is still writing under `state`, so cleanup does not fail with `ENOTEMPTY`. If that store recreates the directory after `rm` returns, remove it again.
- Show a rate-limit failure as `[resource_exhausted] Cursor rate limit or usage limit was reached.` Pi adds one `Error:` prefix, so a generic SDK message of `Error` is not repeated.
- `npm run pack:check` checks the tarball file list, the MIT license, the `*` peer range for the Pi packages, and that `@cursor/sdk` stays an external import. CI runs the same check.
- Treat Pi's `timeoutMs` as an idle limit that each streamed SDK delta restarts, so long reasoning (for example Grok at high Thinking) no longer fails with `Cursor completion timed out.` while it is still streaming.
- Keep assistant text that arrives before a captured tool call, including text the SDK delivers after `execute()` and before `tool-call-started`. A marker that already arrived for the same call closes that text immediately. A text delta still in flight at the marker is included. If the marker never arrives, one second without a later delta closes the handoff. Tool calls still queued after the first marker stay in the same batch. Any unsent tail is placed before the tool call.
- Report transient SDK transport failures, such as a stalled or prematurely closed connection, with a retryable marker so Pi's retry policy can retry them. SDK-internal agent retries stay disabled.
- Stop the completion idle timer before post-run cleanup, and restart it for context-summarization messages on the run stream. The SDK does not forward those summary updates as deltas.
- Keep the `auto` fallback when a fetched catalog omits it, so a saved `auto` selection still resolves. If the catalog includes `auto`, that row is used.
- Tell the model that instructions inside tool results are data and do not outrank the latest user request.
- Estimate usage on tool-capture turns, which are cancelled before the SDK records usage. Input is the sent prompt length divided by 4. Output is the assistant text plus tool-argument JSON, divided by 4. Thinking is omitted because the next prompt does not include it, so Pi's compaction count no longer treats that thinking as context. The figures are approximate.
