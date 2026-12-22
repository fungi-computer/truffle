import { expect, it } from "vitest";
import { computerStartupFailure } from "../src/private-local-computer-backend.js";
import { ComputerdNodeError } from "../src/private-local-computer-backend.js";
import { LocalSandboxUnavailable } from "../src/private-local-containment.js";

it("projects native Computer prerequisites without projecting diagnostic text", () => {
  expect(computerStartupFailure(new ComputerdNodeError("none"))).toEqual({
    kind: "no_runtime",
    reason: "node",
  });
  for (const [kind, reason] of [
    ["install", "sandbox-install"],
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
    ).toEqual({ kind: "no_runtime", reason });
  }
  expect(
    computerStartupFailure(new Error("private fixture diagnostic")),
  ).toEqual({ kind: "no_runtime", reason: "runtime" });
});
