import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { expect, it } from "vitest";
import { createPrivateCredentialStore } from "../src/private-file-credential-store.js";
import { openLocalTeamApps } from "../src/team-apps.js";

it.each(["/published", null])(
  "opens a selected Team App with public route %s",
  async (stableRoute) => {
    const scratch = fileURLToPath(
      new URL("../../../.botanical/", import.meta.url),
    );
    await mkdir(scratch, { recursive: true });
    const root = await mkdtemp(join(scratch, "local-team-app-"));
    const credentialPath = join(root, "fixture-account.json");
    try {
      await createPrivateCredentialStore(credentialPath).modify("fungi", () =>
        Promise.resolve({
          type: "oauth",
          access: "fixture-access",
          refresh: "fixture-refresh",
          expires: Date.now() + 60_000,
          issuer: "https://hub.fixture",
          clientId: "local-client",
          team: { teamId: "team_one", handle: "one", name: "One" },
        }),
      );
      const apps = await openLocalTeamApps({
        credentialPath,
        fetch: (input) => {
          expect(new URL(String(input)).pathname).toBe(
            "/api/teams/team_one/local/apps",
          );
          return Promise.resolve(
            Response.json({
              // A newer Hub names things this program has never heard of.
              laterField: { any: "shape" },
              actorIsTeamOwner: true,
              roles: {
                shell: { surfaceId: null, chosen: false, laterField: 1 },
              },
              apps: [
                {
                  address: {
                    kind: "installation",
                    installationId: "installation_one",
                    laterField: true,
                  },
                  laterField: [],
                  installationId: "installation_one",
                  surfaceId: "installation_one",
                  appId: "app_one",
                  displayName: "One",
                  icon: null,
                  releaseId: "rel_one",
                  authorityVersion: 2,
                  enforcement: null,
                  handlers: [],
                  roles: [],
                  declaredCapabilities: ["later.capability"],
                  commands: [],
                  gills: [],
                  availability: "available",
                  surface: { stableRoute, laterField: null },
                  surfacePath:
                    "/api/teams/team_one/apps/installation_one/surface",
                  override: null,
                  permission: {
                    declaredOperations: {
                      capabilities: [{ capability: "later.capability" }],
                    },
                  },
                },
              ],
            }),
          );
        },
      });
      const directory = await apps.read();
      expect(JSON.stringify(directory)).not.toContain("laterField");
      expect(directory.apps[0]?.permission).toBeNull();
      const url = await apps.surfaceUrl("installation_one");
      expect(url.origin).toBe("https://hub.fixture");
      expect(url.pathname).toBe(
        "/api/teams/team_one/apps/installation_one/surface",
      );
      expect(url.searchParams.get("surfaceRoute")).toBe(stableRoute);
      expect(url.searchParams.get("releaseId")).toBe("rel_one");
      expect(url.searchParams.get("authorityVersion")).toBe("2");
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  },
);
