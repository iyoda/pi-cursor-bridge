import { mkdtemp, rm, stat } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { setTimeout as startTimer } from "node:timers";
import {
  setImmediate as nextTurn,
  setTimeout as delay,
} from "node:timers/promises";
import { bounded, untilAborted } from "./async.js";
import type { createAttemptObserver } from "./attempt-observer.js";
import type { AgentOwner, BridgeAgent, BridgeRun } from "./run-contract.js";

export interface WorkspaceRemovalHooks {
  schedule(callback: () => void, ms: number): { unref?: () => void };
  remove(path: string): Promise<void>;
}

function disposeAgent(agent: BridgeAgent, timeoutMs: number) {
  return bounded(
    Promise.resolve().then(() => agent[Symbol.asyncDispose]()),
    timeoutMs,
  );
}

function retainAgent(
  agent: BridgeAgent,
  workspace: string,
  timeoutMs: number,
  removal: WorkspaceRemovalHooks,
  trace: ReturnType<typeof createAttemptObserver>["trace"],
): AgentOwner {
  return {
    agent,
    workspace,
    async dispose() {
      try {
        try {
          await disposeAgent(agent, timeoutMs);
          trace({ phase: "agent-disposed" }, true);
        } finally {
          await removePrivateWorkspace(workspace, removal);
        }
      } catch (error) {
        trace({ phase: "cleanup-failed" }, true);
        throw error;
      }
    },
  };
}

export const defaultWorkspaceRemoval: WorkspaceRemovalHooks = {
  schedule: (callback, ms) => startTimer(callback, ms),
  remove: (path) =>
    rm(path, {
      recursive: true,
      force: true,
      // The SDK store can write state/*.ndjson again while rmdir is in progress.
      maxRetries: 5,
      retryDelay: 20,
    }),
};

const SWEEP_MS = [30, 200, 1_000];

async function removePrivateWorkspace(
  path: string,
  removal: WorkspaceRemovalHooks,
): Promise<void> {
  try {
    await deleteWorkspace(path, removal);
  } finally {
    for (const wait of SWEEP_MS)
      removal
        .schedule(() => void removal.remove(path).catch(() => {}), wait)
        .unref?.();
  }
}

const errorCode = (error: unknown) =>
  (error as { code?: unknown } | null)?.code;

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    if (errorCode(error) === "ENOENT") return false;
    throw error;
  }
}

async function deleteWorkspace(
  path: string,
  removal: WorkspaceRemovalHooks,
): Promise<void> {
  const started = Date.now();
  for (let attempt = 1; ; attempt++) {
    const exhausted = () => attempt > 20 || Date.now() - started >= 1_000;
    try {
      await removal.remove(path);
    } catch (error) {
      const busy = ["ENOTEMPTY", "EBUSY", "EPERM"].includes(
        String(errorCode(error)),
      );
      if (!busy || exhausted()) throw error;
      await delay(Math.min(50 * attempt, 200));
      continue;
    }
    // The JSONL store can rewrite state/*.ndjson as soon as rm returns.
    await nextTurn();
    if (!(await exists(path)) || exhausted()) return;
    await delay(Math.min(50 * attempt, 200));
  }
}

export function createRunOwner({
  signal,
  observer,
  cleanupMs,
  removal,
  rejectCallbacks,
}: {
  signal: AbortSignal;
  observer: Pick<
    ReturnType<typeof createAttemptObserver>,
    "start" | "stop" | "trace"
  >;
  cleanupMs: number;
  removal: WorkspaceRemovalHooks;
  rejectCallbacks(): void;
}) {
  const { trace } = observer;
  let workspace: string | undefined;
  let agent: BridgeAgent | undefined;
  let run: BridgeRun | undefined;
  let reused = false;
  let sent = false;
  let finished = false;
  let cleanupDeferred = false;
  let cancelFailed = false;
  let disposal: Promise<void> | undefined;

  async function acquire<T>(
    operation: Promise<T>,
    onLate: (value: T) => Promise<void>,
    keep: (value: T) => T = (value) => value,
  ): Promise<T> {
    try {
      return keep(await untilAborted(operation, signal));
    } catch (error) {
      if (signal.aborted) {
        cleanupDeferred = true;
        trace({ phase: "cleanup-deferred" });
        void operation
          .then(onLate, () => cleanup(agent))
          .catch(() => trace({ phase: "cleanup-failed" }, true));
      }
      throw error;
    }
  }

  async function cleanup(
    target?: BridgeAgent,
    activeRun?: BridgeRun,
    removeWorkspace = true,
  ): Promise<void> {
    const errors: unknown[] = [];
    const attempt = async (step: () => Promise<unknown>) => {
      try {
        await step();
        return true;
      } catch (error) {
        errors.push(error);
        return false;
      }
    };
    if (activeRun && !finished) {
      observer.start("cancel");
      trace({ phase: "cancel-requested" });
      cancelFailed = !(await attempt(() => {
        const cancellation = activeRun.cancel();
        rejectCallbacks();
        return bounded(cancellation, cleanupMs);
      }));
      observer.stop("cancel");
      let outcome: "confirmed" | "unconfirmed" | "failed" = "unconfirmed";
      if (cancelFailed) outcome = "failed";
      else
        try {
          if (activeRun.status === "cancelled") outcome = "confirmed";
        } catch {}
      trace({ phase: "cancel-result", outcome });
    }
    rejectCallbacks();
    if (target) {
      const dispose = () => {
        disposal ??= disposeAgent(target, cleanupMs);
        return disposal;
      };
      if (await attempt(dispose)) trace({ phase: "agent-disposed" });
    }
    const path = workspace;
    if (!cancelFailed && removeWorkspace && path)
      await attempt(() => removePrivateWorkspace(path, removal));
    if (errors.length)
      throw new AggregateError(
        errors,
        cancelFailed
          ? "SDK cleanup failed (workspace retained)."
          : "SDK cleanup failed.",
        cancelFailed ? { cause: { retainedWorkspace: workspace } } : undefined,
      );
  }

  return {
    async open<Tools>({
      previous,
      prepare,
      create,
    }: {
      previous?: AgentOwner;
      prepare(): Tools;
      create(workspace: string, tools: Tools): Promise<BridgeAgent>;
    }): Promise<Tools> {
      if (previous) {
        ({ agent, workspace } = previous);
        reused = true;
      } else
        workspace = await acquire(
          mkdtemp(join(tmpdir(), "pi-cursor-sdk-")),
          (lateWorkspace) => removePrivateWorkspace(lateWorkspace, removal),
        );
      signal.throwIfAborted();
      observer.start("schema");
      const tools = prepare();
      observer.stop("schema");
      if (!agent) {
        observer.start("agentCreate");
        agent = await acquire(create(workspace, tools), (lateAgent) =>
          cleanup(lateAgent),
        );
        observer.stop("agentCreate");
      }
      signal.throwIfAborted();
      return tools;
    },
    send(...message: Parameters<BridgeAgent["send"]>) {
      sent = true;
      const target = agent!;
      return acquire(
        target.send(...message),
        (lateRun) => cleanup(target, lateRun),
        (value) => {
          run = value;
          return value;
        },
      );
    },
    ended() {
      finished = true;
    },
    retain: () => retainAgent(agent!, workspace!, cleanupMs, removal, trace),
    release: () => cleanup(agent, run, !cleanupDeferred),
    get awaitingAgent() {
      return cleanupDeferred && !agent;
    },
    get reused() {
      return reused;
    },
    get stage() {
      if (!sent) return undefined;
      return run ? "awaiting-output" : "dispatch";
    },
    get runStatus() {
      return run?.status;
    },
    get cancelled() {
      return !cancelFailed && run?.status === "cancelled";
    },
    get unstopped() {
      if (cancelFailed || (!finished && run?.status === "running"))
        return "run";
      if (cleanupDeferred && agent && !run) return "send";
      return undefined;
    },
  };
}
