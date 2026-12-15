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
