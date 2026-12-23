# Cursor SDK as a Pi model provider

## 0.2.x: tool lifetime

Version 0.2.0 implements two handoff strategies. The original decision below describes the replay contract, **not the 0.2.0 default**. Same-Run continuation changes the stop-before-handoff guarantee. Neither mode grants the SDK permission to execute a Pi tool.

| Mode                   | When Pi gets a call               | How Cursor receives results                                                 |
| ---------------------- | --------------------------------- | --------------------------------------------------------------------------- |
| `multi` (default), `1` | While SDK callbacks wait          | The matching Pi completion resumes the same Run. `1` permits only one call. |
| `0` (replay)           | Only after confirmed cancellation | A fresh Agent receives the projected history.                               |

`src/index.ts` reads configuration and registers lifecycle handlers. `src/provider.ts` translates Pi streams, `src/tool-capture.ts` collects callbacks, and `src/park-loop.ts` checks the session, request identity, projected history and complete batch before resolving any callback. `src/bridge.ts` owns Run termination and `src/agent-owner.ts` handles workspace cleanup. Cross-turn reuse in `src/text-reuse.ts` is separate and excludes tools.

`src/registration.ts` supplies `checkToolLoop` as extension policy. It reads Pi’s original transcript before trimming, payload hooks or SDK delivery. For `multi`, the three-turn reminder goes into a copy of the last result in capture order. Five identical batches stop the Run before any fifth-batch callback resolves. The fifth Pi execution has already happened: this is not a transaction or permission check.

**Since 0.2.2:** Steering and tool updates can move a parked Run to a new Run. `park-loop.ts` separates only trailing user messages and explicit tool declarations, then checks the preceding identity, history and complete batch. A reservation blocks concurrent delivery. The replacement starts only after `onPayload`, confirmed cancellation, successful cleanup and a second check of lifecycle generation and abort signals. The prior callbacks are never resolved with results. `text-reuse.ts` releases an idle owner on shutdown or after a bounded idle interval; borrowing an owner disarms its timer.

Since 0.2.1, a successful Pi threshold compaction can authorize one fresh Run, not a callback on the old Run. This requires confirmation that the compaction interruption won the race with SDK termination and cleanup succeeded. The next request must match the original identity and complete pending batch. Ordinary history changes, manual compaction and overflow recovery do not authorize this transition.

An interrupted parked handoff does **not** satisfy the fresh-provider test below: a result alone cannot recover a lost callback. A new user instruction can start a fresh Run from Pi history. [Recovery](../README.md#tool-handoff-modes) · [Measured trade-offs](live-validation-results.md) · [Alternative designs](tool-loop-survey.md)

## Original decision record (v0.1.9 baseline)

**Status at the time: Accepted.** This is the project's design decision, not an upstream commitment. The implementation baseline is v0.1.9. The extension now registers the provider through `src/registration.ts`, which supplies the loop guard. `src/provider.ts` does not import the extension or its policy.

### Decision

Build a `pi-ai` provider that can run without `pi-coding-agent`. Ship it through the extension today and keep the same implementation suitable for a future proposal to Pi's `packages/ai`. Do not require a Cursor-specific agent loop or a new Pi lifecycle hook.

The test for this design is simple: **after a tool call, the caller may discard the provider and never call it again.** A fresh provider must be able to continue from the context Pi supplies, without a session ID, a live SDK run or a private transcript.

| Owner       | Responsibility                                                                                                                               |
| ----------- | -------------------------------------------------------------------------------------------------------------------------------------------- |
| Pi          | Authoritative history, steering, compaction, branching, model changes, retries, tool approval and execution.                                 |
| Provider    | Model catalog and routing, authentication integration, translation between Pi messages and SDK requests, streaming events, usage and errors. |
| SDK adapter | Capture tool requests without executing them, manage run cancellation and cleanup, and translate SDK events.                                 |
| Extension   | Host registration compatibility, loop policy, commands and diagnostics.                                                                      |

The extension depends on the provider, not the reverse. Keep `pi-coding-agent` imports, including types, out of the provider and adapter. These are responsibility boundaries, not a requirement to create separate packages.

### Tool handoff: cancel and replay

`@cursor/sdk` runs an agent, but Pi must remain the only tool executor. Capture the first tool batch, confirm the SDK run has stopped, then return the requests to Pi. If termination is uncertain, fail rather than hand off tools or automatically repeat a potentially active request. On the next call, translate Pi's current history, including tool results, errors and intervening instructions. Replay is context, not permission to execute past calls.

This makes restart, branching and model changes independent of the SDK run. The trade-off is that replayed results do not arrive through the original SDK callback. A model can request an operation again. Neither replay wording nor a suspended run has been shown to eliminate that failure.

**Do not require park and resume.** Keeping a callback open across calls would change the stop-before-handoff guarantee. Reconsider it only in a separate decision with a measured benefit over replay (completion rate, repeated calls and latency), bounded cleanup when no next call arrives, and tests for abort, divergence and duplicate execution. Losing cached state must never prevent continuation from Pi history. See the [tool-loop survey](tool-loop-survey.md) for the alternatives.

### Migration and acceptance criteria

1. **Separate registration and policy without changing behavior.** In v0.1.9, `src/provider.ts` contains both `createCursorSdkRegistration` and `createCursorSdkProvider` and invokes `checkToolLoop`. Move host compatibility and policy outside the core. Preserve `cursor-sdk`, saved credentials, authentication precedence, model routing and Thinking selection. Keep the extension's warning after three consecutive turns with a matching operation and result, and its pre-send stop after five identical ordered batches and results. Apply the guard once.
2. **Prove the provider contract.** Exercise a tool round trip using `pi-ai` alone, with a fresh provider for the result and no session ID. Cover streaming, multiple calls, denial, errors, uncertain cancellation, abort, provider switches and compacted history. Use an injected SDK boundary for offline checks; report live inference separately.
3. **Evaluate improvements independently.** Compare replay changes against the baseline before changing run lifetime. Fix translation defects in the adapter, not by tightening loop limits.
4. **Propose only the provider upstream.** Discuss fit with Pi maintainers early. Resolve SDK distribution terms, installation cost, platform support, local transcript writes and usage reporting before proposing inclusion. Lazy loading alone does not address installation or distribution. Keep extension policy out of the initial proposal. If Pi prefers an external provider, retain the same core.

Reference: [Pi's provider integration guide](https://github.com/earendil-works/pi/blob/1b06f48a5821c0d992828319322386cddc673032/packages/ai/README.md#L2025-L2075).
