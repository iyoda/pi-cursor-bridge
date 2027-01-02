import { join } from "node:path";
import { Agent, JsonlLocalAgentStore } from "@cursor/sdk";
import { bounded } from "./async.js";
import type { AgentOwner } from "./run-contract.js";

const READ_TIMEOUT_MS = 1000;

export const agentStore = (workspace: string) =>
  new JsonlLocalAgentStore(join(workspace, "state"));

function lastAnswer(message: unknown): string | undefined {
  // The SDK returns protobuf messages; only their JSON form has stable names.
  const turn = JSON.parse(JSON.stringify(message ?? null));
  const steps: unknown = turn?.agentConversationTurn?.steps;
  if (!Array.isArray(steps)) return undefined;
  const text: unknown = steps.findLast((step) => step?.assistantMessage)
    ?.assistantMessage.text;
  return typeof text === "string" ? text.trim() : undefined;
}

// The SDK finishes a Run even if its final checkpoint was lost, and the next
// send starts from the stored one. So read back what was stored.
export async function remembers(
  { agent, workspace, turns }: AgentOwner,
  answer: string,
): Promise<boolean> {
  try {
    const stored = await bounded(
      Agent.messages.list(agent.agentId, {
        runtime: "local",
        cwd: workspace,
        store: agentStore(workspace),
      }),
      READ_TIMEOUT_MS,
    );
    const last = lastAnswer(stored.at(-1)?.message);
    return stored.length === turns && !!last && answer.trimEnd().endsWith(last);
  } catch {
    return false;
  }
}
