import { createReadStream } from "node:fs";
import { createInterface } from "node:readline";

/** Parse a TLA+ value as TLC prints it. */
export function parseValue(text) {
  let at = 0;
  const space = () => {
    while (/\s/.test(text[at] ?? "")) at++;
  };
  const eat = (token) => {
    space();
    if (!text.startsWith(token, at)) return false;
    at += token.length;
    return true;
  };
  function list(end) {
    const items = [];
    while (!eat(end)) {
      items.push(value());
      eat(",");
    }
    return items;
  }
  function value() {
    if (eat("<<")) return list(">>");
    if (eat("{")) return list("}");
    if (eat("[")) {
      const record = {};
      while (!eat("]")) {
        space();
        const [name] = /^\w+/.exec(text.slice(at, at + 64));
        at += name.length;
        eat("|->");
        record[name] = value();
        eat(",");
      }
      return record;
    }
    space();
    const [token] = /^("[^"]*"|\w+)/.exec(text.slice(at, at + 64));
    at += token.length;
    if (token === "TRUE" || token === "FALSE") return token === "TRUE";
    return token.startsWith('"') ? token.slice(1, -1) : Number(token);
  }
  return value();
}

/** Read the state graph that TLC writes with `-dump dot,actionlabels`. */
export async function readGraph(file) {
  const states = new Map();
  const edges = new Map();
  for await (const line of createInterface({ input: createReadStream(file) })) {
    const edge = /^(-?\d+) -> (-?\d+) /.exec(line);
    if (edge) {
      const [, from, to] = edge;
      if (!edges.has(from)) edges.set(from, new Set());
      if (from !== to) edges.get(from).add(to);
      continue;
    }
    const node = /^(-?\d+) \[label="(.*?)"(?:,style = filled)?\];?$/.exec(line);
    if (!node || states.has(node[1])) continue;
    const label = node[2].replaceAll("\\n", "\n").replace(/\\(["\\])/g, "$1");
    const state = {};
    for (const part of label.split(/^\/\\ /m).slice(1)) {
      const split = part.indexOf(" = ");
      state[part.slice(0, split)] = parseValue(part.slice(split + 3));
    }
    states.set(node[1], state);
  }
  return { states, edges };
}

/** What makes two steps the same case for the code: IDs and counters do not. */
function situation(from, to) {
  const { chain, run, slot, ckpt, compacting, retry } = from;
  const name = (r) => (r === 0 ? "none" : r === chain ? "current" : "earlier");
  const current = run[chain - 1];
  const batch = (b) =>
    b === 0 ? "none" : b === current?.batch ? "waiting" : "used";
  return JSON.stringify([
    to.last.map((part, i) => (i && typeof part === "number" ? "id" : part)),
    to.last[0].startsWith("Run") ||
    to.last[0] === "CleanupEnds" ||
    to.last[0] === "AbortTools"
      ? name(to.last[1])
      : 0,
    ["Ask", "Retry"].includes(to.last[0]) ? batch(to.last[3]) : 0,
    current && { ...current, batch: current.batch > 0 },
    slot.map((s) => ({
      ...s,
      b: batch(s.b),
      old: name(s.old),
      run: name(s.run),
    })),
    { ...ckpt, run: name(ckpt.run), b: ckpt.b > 0 },
    { ...compacting, run: name(compacting.run), b: compacting.b > 0 },
    retry.kind,
  ]);
}

/** Paths from the first state that together take every step, or every case. */
export function cover({ states, edges }, everyStep) {
  const [start] = [...states].find(([, state]) => state.last[0] === "Init");
  const parent = new Map([[start, undefined]]);
  const queue = [start];
  for (const id of queue)
    for (const to of edges.get(id) ?? [])
      if (!parent.has(to)) {
        parent.set(to, id);
        queue.push(to);
      }
  const seen = new Set();
  const key = (from, to) =>
    everyStep ? `${from} ${to}` : situation(states.get(from), states.get(to));
  const paths = [];
  // The deepest states first, so that one path covers many steps on its way.
  for (const from of queue.toReversed())
    for (const to of edges.get(from) ?? []) {
      if (seen.has(key(from, to))) continue;
      const path = [to];
      for (let id = from; id !== undefined; id = parent.get(id))
        path.unshift(id);
      for (;;) {
        const last = path.at(-1);
        const next = [...(edges.get(last) ?? [])].find(
          (id) => !seen.has(key(last, id)),
        );
        if (!next || path.length > 40) break;
        path.push(next);
        seen.add(key(last, next));
      }
      for (let i = 1; i < path.length; i++) seen.add(key(path[i - 1], path[i]));
      paths.push(path.map((id) => states.get(id)));
    }
  return { paths, covered: seen.size };
}
