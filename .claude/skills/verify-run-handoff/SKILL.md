---
name: verify-run-handoff
description: "Check that tool results continue the work in one place only and that a replacement Cursor Run waits until the old one has stopped, for every order of requests, aborts, session events, compaction and cleanup in a bounded model, and that the real code follows that model. Use before and after changing src/park-loop.ts, src/cursor-run.ts, the failure paths of src/bridge.ts, createRunOwner() in src/agent-owner.ts, respond() in src/provider.ts, resume() in src/tool-capture.ts, or the Pi events wired in src/index.ts."
---

# Verify the Run handoff

While Pi executes tools, the bridge keeps the Cursor Run open ("parked"). This check covers what happens next: the results go back to that Run, or another Run replaces it.

**Promise:** the results of a tool batch continue the work once, in one place, and a replacement starts only after the old Run has stopped.

**Harm if it breaks:** two Runs work on the same conversation, or the model gets the same results twice. That costs usage, and the model can ask Pi to repeat operations.

## Does my change touch this?

| Code                   | What the model takes from it                                                                                                                                                                                                                                             |
| ---------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `src/park-loop.ts`     | `prepare`, `restart`, `continueRun`, `compaction` → `Reserve`; `ticket.run` → `HookPasses`, `Launch`; `clear` → `Clear`; `beforeCompact`, `afterCompact` → `CompactionStarts`, `CompactionEnds`; `takeLoss` → `Lost`; `release`, `beginPrompt` → `Unstopped`, `accepted` |
| `src/cursor-run.ts`    | `openRun`: `stop` → `Stop`; `failPending`, `invalidate` → `RunFails`, `LateCall`; `pause`, `resume` → `RunParks`, `HookPasses`                                                                                                                                           |
| `src/bridge.ts`        | `drive`, `reportFailure`, including which errors Pi can retry and `recordUnstopped` → `RunParks`, `RunFinishes`, `RunFails`, `CleanupEnds`                                                                                                                               |
| `src/agent-owner.ts`   | `createRunOwner`: `cleanup`, `ended`, `unstopped` → `CleanupEnds`                                                                                                                                                                                                        |
| `src/summary-watch.ts` | when an SDK summary or a failed observer calls `invalidate` → `RunFails`, `LateCall`                                                                                                                                                                                     |
| `src/provider.ts`      | `respond`: the order of `prepare`, `onPayload`, `ticket.run`, and the `catch` block → `Ask`, `HookFails`, `AbortRequest`                                                                                                                                                 |
| `src/tool-capture.ts`  | `resume`: every call of the batch gets its own result → `batches[b].delivered`                                                                                                                                                                                           |
| `src/index.ts`         | which Pi events call `clear`, `beginPrompt`, `beforeCompact` and `afterCompact` → `Ask`, `SessionEvent`, `CompactionStarts`, `CompactionEnds`. The replay loads the extension and fires these events.                                                                    |

**Last confirmed against the code at `7d9743a64752af063b4ccf260d094495512fb7f4`.** List later changes with:

```sh
git diff 7d9743a64752af063b4ccf260d094495512fb7f4 -- src/park-loop.ts src/cursor-run.ts src/bridge.ts src/agent-owner.ts src/summary-watch.ts src/provider.ts src/tool-capture.ts src/index.ts
```

Move this commit forward only after you have read that diff, the model describes the new code, and the check and its self-test pass. For an uncommitted change, leave it and say so in your report.

## Run it

```sh
npm ci                                                      # once
node .claude/skills/verify-run-handoff/check.mjs              # about 90 seconds
node .claude/skills/verify-run-handoff/check.mjs --self-test  # about 150 seconds
```

It needs Java 11 or later. Set `JAVA` if it is not found. The first run downloads TLC 1.7.4 and verifies its checksum. Set `TLA2TOOLS` to use your own `tla2tools.jar`. Exit code 0 means that everything is as recorded here.

The check has three parts:

1. **Model.** TLC checks every order of events in `RunHandoff.tla`, within the bounds in `Promises.cfg` (more requests) and `PromisesEvents.cfg` (more aborts, session events and compaction).
2. **Code.** `replay.ts` performs the paths of a smaller model (`Replay.cfg`) on the real extension, with a fake SDK and a fake Pi. This part also runs when a promise fails. After every event it compares started, stopped and closed Runs, returned results, answers, and whether Pi would retry. It stops with an error if no path takes one of the events in the model.
3. **Known findings.** Problems that are recorded but not fixed must still fail. When one stops failing, the check tells you. There are none now.

`--self-test` also removes ten guards from a copy of the code, five of them from the model too, and expects each removal to be noticed. Your files are not changed.

## Read the result

- **"The code and the model differ after these steps"**: your change altered the behaviour. Read the steps as events (table below) and the lines after `->` as what differs.
  - You did not intend it: this is a bug in your change.
  - You intended it: update the model as described below. Only then do the promises judge the new code.
  - The first difference can look harmless. It shows where the behaviour changed, not the worst that can follow.
- **"The model breaks ..."**: the described design breaks a promise. First make sure that the code and the model agree, because otherwise the steps may not exist in the code. Follow the steps in the code. If each can happen, it is a bug, so report it. If one cannot, the model is wrong, so correct that action.
- **Any other error**: the check did not run. That is not a pass.

For any TLC result, use the pstack `/statechart` skill (`/pstack:statechart` in Claude Code) with `RunHandoff.tla`, the matching `.cfg`, and `view.ts` as its view. It tells each broken promise as its shortest path in plain words. It draws the whole chart only for small models; to see a chart, reduce the bounds in a copy. If it cannot find TLC, this check keeps its download at `node_modules/.cache/verify-run-handoff/tla2tools-1.7.4.jar`.

| Event                            | Meaning                                                                                                                                                                                                                                                      |
| -------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `Ask s kind b`, `Retry s kind b` | Pi sends request `s`: a new prompt (`user`), a queued follow-up without a new prompt (`queued`), the `results` of batch `b`, or those results followed by a steering message (`steer`) or by a changed tool list (`tools`). `Retry` is Pi's automatic retry. |
| `HookPasses s`, `HookFails s`    | `onPayload` accepts request `s`, or times out                                                                                                                                                                                                                |
| `Launch s`                       | the end of `newChain().run`: a Run starts or is refused                                                                                                                                                                                                      |
| `RunParks r due`                 | Run `r` hands a batch to Pi; `due` means that the rollover threshold is reached                                                                                                                                                                              |
| `RunFails r sdk`                 | Run `r` ends by itself (`stopped`), or `wait()` rejects while the Run may go on (`running`)                                                                                                                                                                  |
| `LateCall r`                     | a parked Run repeats a tool call, so the bridge stops it                                                                                                                                                                                                     |
| `CleanupEnds r outcome`          | cancellation and disposal of Run `r` end                                                                                                                                                                                                                     |
| `AbortRequest s`, `AbortTools r` | the user aborts a request, or aborts while Pi executes the tools of Run `r`                                                                                                                                                                                  |

## Change the model with the code

1. Change the action in `RunHandoff.tla` that the first table names. Write it from the code, not from the result you want. One action is one outside event with all the promise callbacks it triggers. If your change adds an `await` on something outside (SDK, file system, timer, hook), split the action there.
2. A new kind of event also needs a case in `perform()` in `replay.ts`.
3. Run the check with `--self-test`. If you added a guard, add it to `BREAKS` in `check.mjs` and see its removal noticed. If a self-test no longer matches the code, update its `from` text.
4. Change a promise only if the documented behaviour changed on purpose, and cite the evidence. Never weaken one to make the check pass.
5. If the code treats two states differently, the model needs a variable that tells them apart. The replay takes each different model state once, so it never tries what the model merges.
6. Update the tables, the bounds and the commit in this file.

## Promises

| Name in the model               | In plain words                                                                                                                                                                                 |
| ------------------------------- | ---------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ResultsUsedOnce`               | The bridge itself uses the results of a batch once: it returns them to their Run, or starts one replacement with them. A later instruction from the user can still send them again as history. |
| `OneOpenRun`                    | The loop never has two Runs open that can park. A Run counts as closed when the bridge has finished its cleanup, even if the stop is unconfirmed.                                              |
| `OpenRunIsReachable`            | The next request or session event can stop any open Run that can park.                                                                                                                         |
| `NoStuckRequest`                | A request never waits for a Run that has already ended.                                                                                                                                        |
| `ReplacementWaitsForStop`       | Steering, a tool update, a rollover or compaction replaces a Run only after a confirmed stop.                                                                                                  |
| `LostResultsStartNothing`       | Tool results whose Run is gone start nothing, with or without a tool update, unless an instruction from the user follows them.                                                                 |
| `SteeringAfterLossWaitsForStop` | Steering with the results of the last Run does not start a Run while that one may still work, even after its cleanup.                                                                          |
| `RetryWaitsForStop`             | A request that Pi repeats by itself does not start a Run while the Run of the failed attempt may still work.                                                                                   |
| `QueuedWaitsForStop`            | A follow-up that Pi had queued does not start a Run while the last Run may still work.                                                                                                         |
| `ClearedRequestNeverStarts`     | A request that waits while the session changes does not start a Run afterwards.                                                                                                                |

## Known findings

None at the moment.

To record one, write its promise in `RunHandoff.tla` and put it alone in a small `Finding….cfg`. Add that file to `FINDINGS` in `check.mjs`, and describe here how it happens and what it costs. When you fix one, move its promise to `Promises.cfg` and `PromisesEvents.cfg` and to the table above, and remove its `.cfg` file and its entry in `check.mjs`.

## What a pass does not cover

- **Bounds.** 3 Runs, 2 batches, 2 requests in flight and 1 rollover. `Promises.cfg`: 4 requests and 1 other event. `PromisesEvents.cfg`: 3 requests and 4 other events. An abort, a hook failure, a session event, and the start and the end of a compaction each count as one event. Replay: 2 Runs, 3 requests and 2 events; it takes every different situation at least once, not every path.
- **Allowed on purpose.** After an unconfirmed stop, a new prompt from the user or an extension starts a Run, possibly beside the old one. So does a request without tools that does not follow tool results, such as a summary for a bug report. Pi's `before_agent_start` event tells a new prompt from steering and retries. After that prompt the old Run is forgotten, so older steering that arrives still later is not refused. Pi sends one request at a time, so only the user can cause that, by going back in the session tree.
- **Assumption.** Promise callbacks finish before the next outside event. Two events in the same tick are not covered.
- **Left out.** Which events make a tool batch complete (`batch-state.ts`), history, credential and tool comparison, late calls that wait for the next batch, output that arrived while a call waited and is shown when the results are returned (tested in `tests/tool-batches.test.ts`), tool limits, SDK summaries, text Agent reuse, usage accounting, `PARK_TOOL=0`, more than one session, an instruction or steering message that is itself followed by a tool update, a new prompt directly after tool results or after a summary of them, a request without tools that fails after a later request started a Run (all tested in `tests/park-loop.test.ts`), a replacement that has no tools left (it runs outside the loop, like any request without tools), and the cleanup after a normal answer. The model starts a Run in one step. In the code, an abort while the Agent or the send is still pending counts as closed at once, and the late Run is cancelled when it appears, possibly beside the next Run.
- **Only covered by `tests/park-loop.test.ts`.** Results of another provider's tools, tool results in a request that has no tools left, and a tool or instruction update together with steering. The check still passes if you break one of these, so run those tests too.
- **Two failed requests.** While the model holds a retry of one request, the replay does not notice that the error of another request is wrongly retryable, or wrongly not.
- **The Cursor service.** The SDK is fake. Whether a cancelled Run really stops is not checked.
