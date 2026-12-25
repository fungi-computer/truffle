import { Option, Schema } from "effect";

/** One of a subscription's limits, as the provider last reported it. */
export type ProviderAllowanceWindow = Readonly<{
  /** How long the limit runs before it starts again. */
  minutes: number;
  /** Used so far, from 0 to 100. */
  usedPercent: number;
  /** When it starts again, in epoch milliseconds, if the provider said so. */
  resetAt?: number | undefined;
}>;

// An empty text would read as zero, which is a number nobody sent.
const between = (minimum: number, maximum: number) =>
  Schema.NonEmptyString.pipe(Schema.decodeTo(Schema.NumberFromString)).check(
    Schema.isBetween({ minimum, maximum }),
  );
const decodeFraction = Schema.decodeUnknownOption(between(0, 1));
const decodePercent = Schema.decodeUnknownOption(between(0, 100));
// Epoch seconds within the range a Date can hold.
const decodeReset = Schema.decodeUnknownOption(
  between(1, 8_640_000_000_000).check(Schema.isInt()),
);
const decodeMinutes = Schema.decodeUnknownOption(
  between(1, 525_600).check(Schema.isInt()),
);

function window(
  minutes: number,
  usedPercent: number,
  reset: string | null,
): ProviderAllowanceWindow {
  const resetAt = decodeReset(reset);
  return Option.isSome(resetAt)
    ? { minutes, usedPercent, resetAt: resetAt.value * 1000 }
    : { minutes, usedPercent };
}

/**
 * The subscription limits an ordinary model answer carried, or none. Neither
 * supplier documents these headers for other clients, so each is optional: one
 * that is missing or out of range is left out, never guessed.
 *
 * - Claude: `anthropic-ratelimit-unified-5h-*` and `-7d-*`, a fraction used.
 * - ChatGPT's Codex backend: `x-codex-primary-*` and `-secondary-*`, a percent
 *   used with the length of its window (OpenAI's open-source Codex client,
 *   codex-rs/codex-api/src/rate_limits.rs).
 */
export function readProviderAllowance(
  headers: Headers,
): readonly ProviderAllowanceWindow[] {
  const windows: ProviderAllowanceWindow[] = [];
  for (const [name, minutes] of [
    ["5h", 5 * 60],
    ["7d", 7 * 24 * 60],
  ] as const) {
    const prefix = `anthropic-ratelimit-unified-${name}`;
    const used = decodeFraction(headers.get(`${prefix}-utilization`));
    if (Option.isSome(used))
      windows.push(
        window(minutes, used.value * 100, headers.get(`${prefix}-reset`)),
      );
  }
  for (const name of ["primary", "secondary"]) {
    const prefix = `x-codex-${name}`;
    const used = decodePercent(headers.get(`${prefix}-used-percent`));
    const minutes = decodeMinutes(headers.get(`${prefix}-window-minutes`));
    if (Option.isSome(used) && Option.isSome(minutes))
      windows.push(
        window(minutes.value, used.value, headers.get(`${prefix}-reset-at`)),
      );
  }
  return windows;
}
