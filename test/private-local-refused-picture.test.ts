import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { Shiitake } from "@fungi.computer/shiitake";
import { waitForAgentSettlement } from "@fungi.computer/shiitake/agent-control";
import { nodeRuntimeHost } from "@fungi.computer/shiitake/node";
import { expect, it, vi } from "vitest";
import { openPrivateModels } from "../src/local-models.js";
import { createPrivateCredentialStore } from "../src/private-file-credential-store.js";
import { createPrivateLocalModelSource } from "../src/private-local-runtime-host.js";
import { createPrivateSqliteOwner } from "../src/private-sqlite-owner.js";
import { openAIAccessToken } from "./openai-fixtures.js";

/** A PNG with a good header, 40 by 40, whose pixels are damaged. */
const damaged = btoa(
  "\u0089PNG\r\n\u001a\n\0\0\0\rIHDR\0\0\0\u0028\0\0\0\u0028\u0008\u0002\0\0\0\0\0\0\0\0\0\0\u0010IDATno pixels",
);
const answer = {
  type: "message",
  id: "msg_test",
  role: "assistant",
  status: "completed",
  content: [{ type: "output_text", text: "Here you go.", annotations: [] }],
};
const answered = () =>
  new Response(
    [
      { type: "response.created", response: { id: "resp_test" } },
      { type: "response.output_item.added", output_index: 0, item: answer },
      { type: "response.output_item.done", output_index: 0, item: answer },
      {
        type: "response.completed",
        response: {
          id: "resp_test",
          status: "completed",
          output: [answer],
          usage: { input_tokens: 1, output_tokens: 1, total_tokens: 2 },
        },
      },
    ]
      .map(
        (event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      )
      .join(""),
    { headers: { "content-type": "text/event-stream" } },
  );

it("goes on in a Local chat without the picture its provider refused", async () => {
  const root = await mkdtemp(join(tmpdir(), "local-refused-picture-"));
  const credentialPath = join(root, "credentials.json");
  await createPrivateCredentialStore(credentialPath).modify("openai", () =>
    Promise.resolve({
      type: "oauth",
      access: openAIAccessToken("fixture-openai-person"),
      refresh: "fixture-openai-refresh",
      expires: Date.now() + 3_600_000,
      clientId: "oaiapp_synthetic",
      scopes: ["chatgpt.tokens.use.direct"],
    }),
  );
  const sent: ("refused" | "answered")[] = [];
  vi.stubGlobal(
    "fetch",
    async (input: string | URL | Request, init?: RequestInit) => {
      const url = input instanceof Request ? input.url : input.toString();
      if (url !== "https://api.openai.com/v1/responses")
        throw new Error("Unexpected offline provider request");
      const body =
        input instanceof Request ? input : new Response(init?.body ?? null);
      const refused = (await body.text()).includes(damaged);
      sent.push(refused ? "refused" : "answered");
      return refused
        ? Response.json(
            {
              error: {
                code: "image_parse_error",
                type: "invalid_request_error",
                message: "private provider words",
              },
            },
            { status: 400 },
          )
        : answered();
    },
  );
  const database = new DatabaseSync(join(root, "agent.sqlite"));
  const host = nodeRuntimeHost(() => undefined);
  const agent = await Shiitake.make({
    store: createPrivateSqliteOwner(database),
    runtime: host.runtime,
    extensions: { roster: [], grants: [] },
    instructions: {
      load: () => Promise.resolve({ revision: "test", text: "Reply." }),
    },
    model: createPrivateLocalModelSource(
      await openPrivateModels(credentialPath),
      "openai",
      "gpt-6-sol",
      "refused-picture",
    ),
  });
  try {
    const session = agent.session("main");
    const outcome = async (accepted: Readonly<{ commandId: string }>) => {
      const { terminal } = await waitForAgentSettlement(
        session,
        accepted.commandId,
        10_000,
        new AbortController().signal,
      );
      return terminal.outcome;
    };
    const first = await session.command({
      requestId: "picture",
      delivery: "followUp",
      type: "prompt",
      text: "What is this?",
      images: [{ type: "image", mimeType: "image/png", data: damaged }],
    });
    expect(await outcome(first)).toBe("completed");
    expect(await outcome(await session.send("Never mind."))).toBe("completed");
    expect(sent).toEqual(["refused", "answered", "answered"]);
    const { messages } = await session.read();
    const failed = messages.find(
      ({ value }) => value.role === "assistant" && value.stopReason === "error",
    )?.value;
    expect(failed).toMatchObject({
      errorMessage:
        "The model provider could not use a picture in this chat, so it was left out. To show it, send it again as another file.",
    });
    expect(failed).not.toHaveProperty("modelFailure");
  } finally {
    await agent.close();
    await host.close();
    database.close();
    vi.unstubAllGlobals();
    await rm(root, { recursive: true, force: true });
  }
});
