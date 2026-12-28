import { rm, stat } from "node:fs/promises";
import { setTimeout as startTimer } from "node:timers";
import {
  setImmediate as nextTurn,
  setTimeout as delay,
} from "node:timers/promises";
import { bounded } from "./async.js";
import type { AgentOwner, BridgeAgent } from "./run-contract.js";

export interface WorkspaceRemovalHooks {
  schedule(callback: () => void, ms: number): { unref?: () => void };
  remove(path: string): Promise<void>;
}

export function disposeAgent(agent: BridgeAgent, timeoutMs: number) {
  return bounded(
    Promise.resolve().then(() => agent[Symbol.asyncDispose]()),
    timeoutMs,
  );
}

export function retainAgent(
  agent: BridgeAgent,
  workspace: string,
  timeoutMs: number,
  removal: WorkspaceRemovalHooks,
): AgentOwner {
  return {
    agent,
    workspace,
    async dispose() {
      try {
        await disposeAgent(agent, timeoutMs);
      } finally {
        await removePrivateWorkspace(workspace, removal);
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

export async function removePrivateWorkspace(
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
