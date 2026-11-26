import type { SessionObservation } from "../../src/shared/contracts.js";

/** Act only after VS Code reports showing this request's native item. */
export async function actOnDisplayedInline(
  events: readonly SessionObservation[],
  requestId: number,
  action: () => Promise<unknown>,
  timeout = 10000,
  beforeAction: () => Promise<void> = async () => {},
): Promise<void> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const relevant = events.filter((event) => event.requestId === requestId);
    const invalidation = relevant.find((event) => event.stage === "invalidation");
    if (invalidation) throw new Error(`Inline request invalidated: ${invalidation.reason}`);
    if (relevant.some((event) => event.stage === "displayed")) {
      await beforeAction();
      const laterInvalidation = events.find(
        (event) => event.requestId === requestId && event.stage === "invalidation",
      );
      if (laterInvalidation)
        throw new Error(`Inline request invalidated: ${laterInvalidation.reason}`);
      await action();
      return;
    }
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error("Timed out waiting for native inline display");
}
