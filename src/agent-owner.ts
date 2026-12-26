import { rm, stat } from "node:fs/promises";
import { abortAfter, untilAborted } from "./async.js";
import type { AgentOwner, BridgeAgent } from "./run-contract.js";
/** Timer and removal used for a workspace the SDK store recreates after rm. */
export interface WorkspaceRemovalHooks {
  schedule(callback: () => void, ms: number): { unref?: () => void };
  remove(path: string): Promise<void>;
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
        await bounded(
          Promise.resolve().then(() => agent[Symbol.asyncDispose]()),
          timeoutMs,
        );
      } finally {
        await removePrivateWorkspace(workspace, removal);
      }
    },
  };
}

const workspaceRemoval = {
  recursive: true,
  force: true,
  // The SDK store can write state/*.ndjson again while rmdir is in progress.
  maxRetries: 5,
  retryDelay: 20,
} as const;

// A queued store write can recreate the directory after rm has returned.
const WORKSPACE_SWEEP_MS = [30, 200, 1_000] as const;

// Captured at load so replacing global timers cannot leave a retry pending.
const realSetTimeout = setTimeout;
const realSetImmediate = setImmediate;

function delay(ms: number): Promise<void> {
  return new Promise((resolve) => {
    realSetTimeout(resolve, ms);
  });
}

export const defaultWorkspaceRemoval: WorkspaceRemovalHooks = {
  schedule(callback, ms) {
    return realSetTimeout(callback, ms);
  },
  remove(path) {
    return rm(path, { ...workspaceRemoval });
  },
};

export async function removePrivateWorkspace(
  workspace: string,
  removal: WorkspaceRemovalHooks = defaultWorkspaceRemoval,
): Promise<void> {
  // Never derive deletion targets in the shared Cursor project store.
  try {
    await deleteWorkspace(workspace, removal);
  } finally {
    sweepWorkspaceLater(workspace, removal);
  }
}

function sweepWorkspaceLater(
  path: string,
  removal: WorkspaceRemovalHooks,
): void {
  for (const wait of WORKSPACE_SWEEP_MS) {
    const timer = removal.schedule(() => {
      void removal.remove(path).catch(() => {
        // A later sweep retries. The caller already finished.
      });
    }, wait);
    timer.unref?.();
  }
}

async function pathExists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch (error) {
    const code =
      error && typeof error === "object" && "code" in error
        ? String(error.code)
        : "";
    if (code === "ENOENT") return false;
    throw error;
  }
}

async function deleteWorkspace(
  path: string,
  removal: WorkspaceRemovalHooks,
): Promise<void> {
  const started = Date.now();
  let attempt = 0;
  for (;;) {
    try {
      await removal.remove(path);
    } catch (error) {
      const code =
        error && typeof error === "object" && "code" in error
          ? String(error.code)
          : "";
      const retryable =
        code === "ENOTEMPTY" || code === "EBUSY" || code === "EPERM";
      if (!retryable || attempt >= 20 || Date.now() - started >= 1_000) {
        throw error;
      }
      attempt += 1;
      await delay(Math.min(50 * attempt, 200));
      continue;
    }
    // The JSONL store can rewrite state/*.ndjson as soon as rm returns.
    await new Promise<void>((resolve) => {
      realSetImmediate(resolve);
    });
    if (!(await pathExists(path))) return;
    if (attempt >= 20 || Date.now() - started >= 1_000) {
      // The caller schedules the later sweep once. Scheduling it here as well
      // would remove the same path twice.
      return;
    }
    attempt += 1;
    await delay(Math.min(50 * attempt, 200));
  }
}

export async function bounded<T>(
  operation: Promise<T>,
  ms: number,
): Promise<T> {
  const deadline = abortAfter(ms, "SDK cleanup timed out.");
  try {
    return await untilAborted(operation, deadline.signal);
  } finally {
    deadline.clear();
  }
}
