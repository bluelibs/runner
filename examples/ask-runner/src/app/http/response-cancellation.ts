import type { Response } from "express";

export async function runUntilResponseCloses(
  res: Response,
  run: (signal: AbortSignal) => Promise<void>,
): Promise<void> {
  const controller = new AbortController();
  const onClose = () => controller.abort();
  res.once("close", onClose);
  if (res.destroyed) onClose();
  try {
    controller.signal.throwIfAborted();
    await run(controller.signal);
  } finally {
    res.off("close", onClose);
  }
}

export function writeResponseChunk(
  res: Response,
  chunk: string,
  signal: AbortSignal,
): Promise<void> {
  return new Promise((resolve, reject) => {
    signal.throwIfAborted();
    const onAbort = () => reject(signal.reason);
    signal.addEventListener("abort", onAbort, { once: true });
    res.write(chunk, (error) => {
      signal.removeEventListener("abort", onAbort);
      if (error) {
        reject(error);
        return;
      }
      resolve();
    });
  });
}
