import type { OAuthError } from "@modelcontextprotocol/client";

/** Shared refusal for Fungi login refresh, model calls and MCP connections. */
export class FungiSignInRequiredError extends Error {
  override readonly name = "FungiSignInRequiredError";
  constructor(options?: ErrorOptions) {
    super("Sign in to Fungi again to use models and Computers", options);
  }
}

/** Typed device expiry: each terminal boundary owns its retry command. */
export class FungiDeviceCodeExpired extends Error {
  override readonly name = "FungiDeviceCodeExpired";
  constructor() {
    super(
      "The code expired before it was approved. Run fungi login --device again.",
    );
  }
}

/** A device endpoint refusal preserves the parsed OAuth cause and HTTP status. */
export class FungiDeviceSignInRefused extends Error {
  override readonly name = "FungiDeviceSignInRefused";
  readonly code = "fungi_device_sign_in_refused";
  constructor(
    readonly status: number,
    cause: OAuthError,
    stage: "start" | "approval",
  ) {
    super(
      status === 405
        ? "This address doesn't accept sign-in with a code. Run fungi login to sign in with the browser instead."
        : stage === "start" && status === 429
          ? "Too many device sign-ins from this network. Wait an hour and try again."
          : stage === "approval" && cause.code === "access_denied"
            ? "Device sign-in was denied in the browser."
            : stage === "start"
              ? `Fungi couldn't start device sign-in: ${cause.message}`
              : `Fungi refused device sign-in: ${cause.message}`,
      { cause },
    );
  }
}
