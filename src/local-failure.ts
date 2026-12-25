/** Stands in for a thrown value that says nothing itself. */
class StandInFailure extends Error {}

export function asFailure(cause: unknown, message: string): Error {
  return cause instanceof Error
    ? cause
    : new StandInFailure(message, { cause });
}

/**
 * One Error for everything that failed. A person reads its message, so it is
 * the first real reason; the rest are what went wrong while cleaning up after
 * it, and stay in `errors`.
 */
export function joinedFailure(
  failures: readonly Error[],
  fallback: string,
): Error {
  const [only] = failures;
  if (failures.length === 1 && only !== undefined) return only;
  const worded = failures.filter((failure) => failure.message.trim() !== "");
  const reason =
    worded.find((failure) => !(failure instanceof StandInFailure)) ?? worded[0];
  return new AggregateError(failures, reason?.message ?? fallback, {
    cause: reason,
  });
}
