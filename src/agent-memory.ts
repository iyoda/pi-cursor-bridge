import { join } from "node:path";
import { Agent, JsonlLocalAgentStore } from "@cursor/sdk";
import type { AgentOwner } from "./run-contract.js";

export const agentStore = (workspace: string) =>
  new JsonlLocalAgentStore(join(workspace, "state"));

type Part = { type?: string; text?: string };
const joined = (texts: (string | undefined)[]) =>
  texts.join("").replace(/\s+/g, "");

export const answerText = (content: unknown) =>
  Array.isArray(content)
    ? joined(
        content.map((part: Part) =>
          part.type === "text" ? part.text : undefined,
        ),
      )
    : "";

function storedAnswer(message: unknown) {
  // The SDK returns protobuf messages; only their JSON form has stable names.
  const turn = JSON.parse(JSON.stringify(message));
  const steps: { assistantMessage?: { text?: string } }[] =
    turn.agentConversationTurn.steps;
  return joined(steps.map(({ assistantMessage }) => assistantMessage?.text));
}

// The SDK finishes a Run even if its final checkpoint was lost, and the next
// send starts from the stored one. So read back what was stored.
export async function remembers(
  { agent, workspace }: AgentOwner,
  answers: string[],
): Promise<boolean> {
  try {
    const turns = await Agent.messages.list(agent.agentId, {
      runtime: "local",
      cwd: workspace,
      store: agentStore(workspace),
    });
    return (
      turns.length === answers.length &&
      turns.every(({ message }, i) => storedAnswer(message) === answers[i])
    );
  } catch {
    return false;
  }
}
