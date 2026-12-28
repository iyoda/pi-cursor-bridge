import type { AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { expect, it } from "vitest";
import { observeWithPi, tokens } from "./kit.js";

const failure = "[unknown] http/2 stream closed [canceled]";
const partial = "incomplete thinking from the broken stream";
const task = "Review the fixture and verify step two.";
const noAnswer = "Cursor finished without an answer or tool call.";
const retrying = {
  attempt: 1,
  error: `${failure} (Cursor network error; retryable)`,
};
const threshold = { reason: "threshold", willRetry: false };

type Outcome = {
  sends: string[];
  replies: string[];
  retries: object[];
  compactions: object[];
  saved: number;
};

it.each<[string, string, Outcome]>([
  [
    "without Pi retry",
    "",
    {
      sends: ["seed", "work"],
      replies: ["stop:text", "error:thinking"],
      retries: [],
      compactions: [],
      saved: 0,
    },
  ],
  [
    "with Pi retry",
    "",
    {
      sends: ["seed", "work", "work", "summary", "summary"],
      replies: ["stop:text", "error:thinking", "stop:text"],
      retries: [retrying, { success: true }],
      compactions: [{ ...threshold, saved: true }],
      saved: 1,
    },
  ],
  [
    "with a retry that only thinks",
    "work",
    {
      sends: ["seed", "work", "work"],
      replies: ["stop:text", "error:thinking", "error:thinking"],
      retries: [retrying, { success: false }],
      compactions: [],
      saved: 0,
    },
  ],
  [
    "with a summary that only thinks",
    "summary",
    {
      sends: ["seed", "work", "work", "summary"],
      replies: ["stop:text", "error:thinking", "stop:text"],
      retries: [retrying, { success: true }],
      compactions: [
        {
          ...threshold,
          saved: false,
          error: expect.stringContaining(noAnswer),
        },
      ],
      saved: 0,
    },
  ],
])("handles a closed SDK stream %s", async (label, thinks, expected) => {
  const sends: string[] = [],
    replies: string[] = [],
    retries: object[] = [],
    compactions: object[] = [];
  function note(event: AgentSessionEvent) {
    if (event.type === "auto_retry_start")
      retries.push({ attempt: event.attempt, error: event.errorMessage });
    if (event.type === "auto_retry_end")
      retries.push({ success: event.success });
    if (event.type === "compaction_end")
      compactions.push({
        reason: event.reason,
        willRetry: event.willRetry,
        saved: !!event.result,
        error: event.errorMessage,
      });
    if (event.type === "message_end" && event.message.role === "assistant") {
      const { stopReason, content } = event.message;
      replies.push(`${stopReason}:${content.map(({ type }) => type)}`);
    }
  }
  await observeWithPi(
    {
      send({ prompt }) {
        sends.push(
          /Create a (structured context|concise) checkpoint/.test(prompt)
            ? "summary"
            : prompt.includes(task)
              ? "work"
              : "seed",
        );
      },
      async wait(turn) {
        const stage = sends.at(-1);
        if (stage === "work" && sends.length === 2) {
          await turn.think(partial);
          return {
            status: "error",
            error: { message: failure, code: "unknown" },
          };
        }
        if (stage === thinks) await turn.think("I still need to verify.");
        return {
          result: stage === thinks ? undefined : `${stage} is complete`,
          usage: tokens(stage === "work" ? 60_000 : 100, 20),
        };
      },
    },
    {
      session: {
        customTools: undefined,
        retry: {
          enabled: label !== "without Pi retry",
          maxRetries: 2,
          baseDelayMs: 1,
        },
        compaction: {
          enabled: true,
          reserveTokens: 10_000,
          keepRecentTokens: 1,
        },
      },
      prepare: (session) => session.subscribe(note),
    },
    async ({ session, manager, sdk }) => {
      await session.prompt(task);
      await session.waitForIdle();
      const saved = manager
        .getBranch()
        .filter(({ type }) => type === "compaction").length;
      expect({ sends, replies, retries, compactions, saved }).toEqual(expected);
      expect(sdk.log).toEqual(sends.flatMap(() => ["send", "dispose"]));
      const [, broken, retried = broken] = sdk.turns;
      expect(retried!.prompt).toBe(broken!.prompt);
      expect(retried!.prompt).not.toContain(partial);
      if (thinks === "work")
        expect(session.messages.at(-1)).toMatchObject({
          errorMessage: noAnswer,
        });
    },
  );
});
