# P2: Offline prompt payload comparison

The historical `oldResultsCap` and `combined` fixtures explicitly use 8 KiB for comparability. The extension now defaults to 4 KiB and keeps the newest results in full. The [live validation results](live-validation-results.md) were measured with the earlier 16 KiB default. The fixture grew from 6 to 13 user turns with that change, so do not compare its numbers with earlier reports.

Run this from the repository after installing its dependencies:

```sh
P2_SAVINGS_REPORT=1 npm test -- --reporter=verbose tests/savings-benchmark.test.ts
```

The `P2_SAVINGS` line contains only aggregate values as JSON. The test does not print it unless `P2_SAVINGS_REPORT` is set to `1`.

The benchmark uses a real Pi session and bridge, replacing only the Cursor SDK Agent with a test double. The fixture has 13 user turns. Each turn makes a predetermined tool call and then responds to its result. The fixture includes 12 long successful results, of which the two oldest can be clipped, one error result, and eight tools with long descriptions and schemas. The history includes Japanese text, emoji, and characters that require JSON escaping. Pi retries and auto-compaction are disabled. The benchmark compares each option independently against the baseline: putting tool definitions before history (`stablePrefix`), clipping old successful results (`oldResultsCap`), and reducing in-prompt tool definitions to names (`compactSchema`).

- `attempts`: calls to the fake Agent's `send()`, matched one-to-one with the bridge's measurement events.
- `promptBytes`: total UTF-8 bytes of prompts passed to `send()`. `historyBytes`, `toolResultsBytes`, and `promptToolsBytes` measure selected parts of the prompts.
- `sdkCustomToolsJsonBytes`: total UTF-8 bytes of the serialized SDK custom tool registrations across attempts. This is measured separately from prompts and is not network traffic.
- `commonPrefixBytes`: total shared leading UTF-8 bytes across consecutive `send()` pairs. It is measured at the bridge, not at the model's cache. The layout candidate preserves the total prompt bytes and registered schemas; it changes only JSON field order.
- `savedPromptBytes` / `savedPromptPercent`: the reduction in prompt bytes and the percentage saved relative to the baseline.

For each send, the test verifies that the current result and error results remain intact, and that other results not eligible for clipping, Pi's original history, and the SDK tool registrations are unchanged. The report contains no prompt or result text, tool arguments, or keys. No live inference is performed; model quality, time to first text, SDK-reported usage, and billing are not measured.
