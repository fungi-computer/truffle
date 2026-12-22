import type { OAuthAuth, ApiKeyAuth } from "@earendil-works/pi-ai";

// Only the host's validated extension-slot merge can stamp this provenance.
const extensionMethods = new WeakSet<OAuthAuth | ApiKeyAuth>();

export function markExtensionLogin<T extends OAuthAuth | ApiKeyAuth>(
  method: T,
): T {
  extensionMethods.add(method);
  return method;
}

export function isExtensionLogin(method: OAuthAuth | ApiKeyAuth): boolean {
  return extensionMethods.has(method);
}
