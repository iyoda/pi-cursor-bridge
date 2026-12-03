import { write } from "node:fs";

const MAX_LINES = 64;

/** Best effort, with at most one pending filesystem write per extension. */
export function createTraceSink() {
  const queue: string[] = [];
  let pending = false;

  function drain(): void {
    if (pending || queue.length === 0) return;
    const line = queue[0]!;
    pending = true;
    try {
      // fs.write runs off the main thread, even for a blocking stderr fd.
      write(2, line, null, "utf8", (error) => {
        pending = false;
        queue.shift();
        if (error) queue.length = 0;
        drain();
      });
    } catch {
      pending = false;
      queue.length = 0;
    }
  }

  return (entry: object): void => {
    if (queue.length >= MAX_LINES) return;
    queue.push(`${JSON.stringify({ event: "cursor-sdk-trace", ...entry })}\n`);
    drain();
  };
}
