import { expect, it } from "vitest";
import { computerStartupFailure } from "../src/private-local-computer-backend.js";
import { ComputerdNodeError } from "../src/private-local-computer-backend.js";
import {
  LocalSandboxUnavailable,
  sandboxUnavailableReason,
} from "../src/private-local-containment.js";

it("projects native Computer prerequisites with only the sandbox's diagnosis", () => {
  expect(computerStartupFailure(new ComputerdNodeError("none"))).toEqual({
    kind: "no_runtime",
    reason: "node",
  });
  for (const [kind, reason] of [
    ["install", "sandbox-install"],
    ["home-folder", "sandbox-install"],
    ["unsupported", "sandbox-platform"],
    ["folder", "sandbox-folder"],
    ["startup-refused", "sandbox-start"],
  ] as const) {
    expect(
      computerStartupFailure(
        new LocalSandboxUnavailable({
          kind,
          message: "private fixture diagnostic",
        }),
      ),
    ).toEqual({
      kind: "no_runtime",
      reason,
      detail: "private fixture diagnostic",
    });
  }
  expect(
    computerStartupFailure(
      new LocalSandboxUnavailable({
        kind: "startup-refused",
        message: "Use --yolo. the cause",
        diagnosis: "the cause",
      }),
    ),
  ).toMatchObject({ detail: "the cause" });
  expect(
    computerStartupFailure(
      new LocalSandboxUnavailable(
        sandboxUnavailableReason(new Error("private fixture diagnostic")),
      ),
    ),
  ).toMatchObject({ detail: "The sandbox could not be prepared." });
  expect(
    computerStartupFailure(new Error("private fixture diagnostic")),
  ).toEqual({ kind: "no_runtime", reason: "runtime" });
});
