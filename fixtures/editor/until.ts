// The installed-editor checks share a failure deadline and polling cadence.
// The predicate is checked immediately, so a ready editor can proceed at once.
const editorWaitTimeoutMs = 10_000;
const pollIntervalMs = 25;

export async function until(
  predicate: () => boolean | Promise<boolean>,
  description: string,
  timeoutMs = editorWaitTimeoutMs,
): Promise<void> {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (await predicate()) return;
    await new Promise((resolve) => setTimeout(resolve, pollIntervalMs));
  }
  throw new Error(`Timed out waiting for ${description}`);
}
