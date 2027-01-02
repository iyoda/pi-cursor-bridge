// Test helper: writes a conversation the way Cursor SDK 1.7.0 stores it after a Run.
import { createHash } from "node:crypto";

/** @param {number} number @param {Uint8Array | string} value */
function field(number, value) {
  const data = Buffer.from(/** @type {string} */ (value));
  const head = [(number << 3) | 2];
  let rest = data.length;
  for (; rest > 127; rest >>>= 7) head.push((rest & 127) | 128);
  return Buffer.concat([Buffer.from([...head, rest]), data]);
}

/**
 * @param {import("@cursor/sdk").AgentOptions} options
 * @param {string} agentId
 * @param {{ prompt: string; answers: string[] }[]} turns
 */
export async function saveCheckpoint({ local }, agentId, turns) {
  const store = local?.store;
  const cwd = local?.cwd;
  if (!store || typeof cwd !== "string") throw new Error("No local store.");
  /** @param {Buffer} data */
  async function put(data) {
    const digest = createHash("sha256").update(data).digest();
    const blob = { agentId, blobId: digest.toString("hex") };
    if (!(await store?.checkpoints.get(blob)))
      await store?.checkpoints.create({ ...blob, data });
    return digest;
  }
  const refs = [];
  for (const { prompt, answers } of turns) {
    const user = field(1, await put(field(1, prompt)));
    const steps = [];
    for (const answer of answers)
      steps.push(field(2, await put(field(1, field(1, answer)))));
    const turn = field(1, Buffer.concat([user, ...steps]));
    refs.push(field(8, await put(turn)));
  }
  const root = await put(Buffer.concat(refs));
  const agent = {
    agentId,
    cwd,
    status: /** @type {const} */ ("idle"),
    createdAt: 1,
    updatedAt: 1,
    latestCheckpoint: {
      schemaVersion: /** @type {const} */ (1),
      rootBlobId: root.toString("hex"),
    },
  };
  if (await store.agents.get({ agentId })) await store.agents.update({ agent });
  else await store.agents.create({ agent });
}
