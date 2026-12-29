// Plain words for the /statechart skill. It passes a sequence as an object with
// keys from 1.
type Vars = {
  chain: number;
  run: Record<number, { phase: string; sdk: string }>;
  slot: Record<number, { st: string }>;
  retry: { kind: string };
  last: Record<number, string | number | boolean>;
};

export const title = "What happens to a Cursor Run while Pi executes tools";

const current = (v: Vars) => v.run[v.chain]?.phase ?? "closed";
const leftover = (v: Vars) =>
  Object.values(v.run).some(
    ({ phase, sdk }) => phase === "closed" && sdk === "running",
  );

export function state(v: Vars) {
  const waiting = Object.values(v.slot).some(({ st }) =>
    ["hook", "replacing", "ready"].includes(st),
  );
  const run = {
    working: "Run writes a reply",
    parked: "Run waits while Pi executes tools",
    cleaning: "Run is being stopped",
    closed: "No Run is open",
  }[current(v)];
  const outside = Object.values(v.slot).some(({ st }) => st === "outside");
  return [
    run,
    ...(waiting ? ["a request is waiting"] : []),
    ...(outside ? ["a Run works outside the parked loop"] : []),
    ...(leftover(v) ? ["an earlier Run may still work"] : []),
  ].join(", ");
}

export const group = (v: Vars) =>
  leftover(v) && current(v) !== "closed"
    ? "Two Runs at work"
    : "One Run at most";
export const colors = {
  "Two Runs at work": "orange",
  "One Run at most": "blue",
};

const asks: Record<string, string> = {
  user: "you send an instruction",
  queued: "Pi sends a queued follow-up",
  results: "Pi returns the tool results",
  steer: "Pi returns the tool results with your steering message",
  tools: "Pi returns the tool results with a changed tool list",
};
const cleanups: Record<string, string> = {
  confirmed: "the Run has stopped",
  unconfirmed: "the cleanup ends, but the stop is not confirmed",
  "disposal failed": "the Run has stopped, but its cleanup fails",
};

export function step(_action: string, from: Vars, to: Vars) {
  const { 1: event, 3: detail } = to.last;
  switch (event) {
    case "Ask":
      return asks[String(detail)];
    case "Retry":
      return `${asks[String(detail)]}, as an automatic retry`;
    case "HookPasses":
      return "the request passes the payload hook";
    case "HookFails":
      return "the payload hook times out";
    case "Launch":
      return to.chain === from.chain
        ? "the bridge refuses to start a Run"
        : "the bridge starts a Run";
    case "RunParks":
      return "the Run asks for tools";
    case "RunFinishes":
      return "the Run finishes its answer";
    case "RunFails":
      return detail === "running"
        ? "the connection to the Run breaks"
        : "the Run ends by itself";
    case "LateCall":
      return "the Run repeats a tool request";
    case "CleanupEnds":
      return cleanups[String(detail)];
    case "AbortRequest":
      return "you abort the request";
    case "AbortTools":
      return "you abort while tools run";
    case "SessionEvent":
      return "the session changes";
    case "CompactionStarts":
      return "Pi starts to compact";
    default:
      return "Pi finishes compacting";
  }
}
