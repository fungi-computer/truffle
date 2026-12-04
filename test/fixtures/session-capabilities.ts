import type { SessionAgent } from "@fungi.computer/session-wire";

export const fixtureCapabilities: SessionAgent["capabilities"] = () =>
  Promise.resolve({
    deleteSession: true,
    branch: true,
    fork: true,
    title: true,
    modelPreference: true,
    extensions: true,
  });
