// A project's `onError` hook, the kind that reports to an error tracker: it leaves what it saw
// where the test reads it.
export default async (_req: unknown, _reply: unknown, error: Error) => {
  const seen = globalThis as unknown as { onErrorSaw?: string[] }
  seen.onErrorSaw?.push(error.message)
}
