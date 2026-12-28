export const MAX_TIMEOUT_MS = 2_147_483_647;
export const DEFAULT_COMPLETION_TIMEOUT_MS = 180_000;
export const COMPLETION_TIMEOUT_ERROR = "Cursor completion timed out.";

export function abortAfter(
  ms: number,
  message: string,
  parent?: AbortSignal,
): { signal: AbortSignal; clear: () => void; refresh: () => void } {
  const deadline = new AbortController();
  const fire = () => deadline.abort(new Error(message));
  const signal = parent
    ? AbortSignal.any([parent, deadline.signal])
    : deadline.signal;
  let timer: ReturnType<typeof setTimeout> | undefined = setTimeout(fire, ms);
  const clear = () => {
    clearTimeout(timer);
    timer = undefined;
  };
  return {
    signal,
    clear,
    refresh: () => {
      if (timer === undefined) return;
      if (signal.aborted) return clear();
      clearTimeout(timer);
      timer = setTimeout(fire, ms);
    },
  };
}

export function validateTimeout(ms: number): void {
  if (!Number.isSafeInteger(ms) || ms < 1 || ms > MAX_TIMEOUT_MS) {
    throw new Error(
      `Deadline values must be integers between 1 and ${MAX_TIMEOUT_MS} ms.`,
    );
  }
}

export function untilAborted<T>(
  operation: Promise<T>,
  signal: AbortSignal,
): Promise<T> {
  return new Promise<T>((resolve, reject) => {
    const abort = () => reject(signal.reason);
    operation.then(
      (value) => {
        signal.removeEventListener("abort", abort);
        resolve(value);
      },
      (error) => {
        signal.removeEventListener("abort", abort);
        reject(error);
      },
    );
    if (signal.aborted) abort();
    else signal.addEventListener("abort", abort, { once: true });
  });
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
