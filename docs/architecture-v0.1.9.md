# Archived decision: v0.1.9 cancel and replay

**Historical, superseded.** The [0.2.x contract](architecture.md) takes precedence. The fresh-provider criterion below applies only to replay (`PI_CURSOR_SDK_PARK_TOOL=0`), not to parked callbacks.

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
