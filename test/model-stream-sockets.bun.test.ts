import { hangLimitMs } from "../../../tooling/repository/scripts/test-limits.mjs";
import assert from "node:assert/strict";
import { readdirSync } from "node:fs";
import { createServer, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { expect, it } from "bun:test";
import { gc } from "bun";
import { z } from "zod";
import { complete } from "@earendil-works/pi-ai/compat";

/**
 * A model stream that stops being read must release its socket. Pi's own
 * Anthropic and pi-messages readers left a body uncancelled when they stopped
 * early: pi-messages returns at its terminal `done` event and Anthropic throws
 * on a bad event. A server that keeps the stream open then holds the socket
 * forever, one per turn. A Local service that runs all day ratchets up its
 * descriptors that way (spore-v1-07).
 */
const turns = 40;
/** Descriptors Bun keeps for its own pooling; far under one per turn. */
const allowance = 8;

const usage = {
  input: 1,
  output: 1,
  cacheRead: 0,
  cacheWrite: 0,
  totalTokens: 2,
  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
};

/** A gateway that never closes the stream after its last event. */
async function holdingServer(
  write: (path: string, res: ServerResponse) => void,
) {
  const server = createServer((req, res) => {
    req.resume();
    req.on("end", () => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      write(req.url ?? "", res);
    });
  });
  await new Promise<void>((resolve) => {
    server.listen(0, "127.0.0.1", resolve);
  });
  // SAFETY: a server listening on a TCP host and port reports an AddressInfo.
  const { port } = server.address() as AddressInfo;
  return {
    port,
    close: () => {
      server.closeAllConnections();
      server.close();
    },
  };
}

const descriptors = () => readdirSync("/proc/self/fd").length;

async function settled() {
  gc(true);
  await Bun.sleep(200);
  gc(true);
  return descriptors();
}

function model(api: "pi-messages" | "anthropic-messages", port: number) {
  return {
    id: "fixture",
    name: "fixture",
    api,
    provider: api === "pi-messages" ? "radius" : "anthropic",
    baseUrl: `http://127.0.0.1:${String(port)}`,
    input: ["text" as const],
    cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
    reasoning: false,
    contextWindow: 1000,
    maxTokens: 100,
  };
}

const context = {
  messages: [{ role: "user" as const, content: "hello", timestamp: 0 }],
};

it("releases a pi-messages socket the server keeps open after done", async () => {
  const server = await holdingServer((_path, res) => {
    for (const event of [
      { type: "start" },
      { type: "text_start", contentIndex: 0 },
      { type: "text_delta", contentIndex: 0, delta: "hi" },
      { type: "text_end", contentIndex: 0, content: "hi" },
      { type: "done", reason: "stop", usage },
    ])
      res.write(`data: ${JSON.stringify(event)}\n\n`);
  });
  try {
    const before = await settled();
    for (let turn = 0; turn < turns; turn += 1) {
      const message = await complete(
        model("pi-messages", server.port),
        context,
        {
          apiKey: "fixture",
        },
      );
      expect(message.stopReason).toBe("stop");
    }
    expect(await settled()).toBeLessThanOrEqual(before + allowance);
  } finally {
    server.close();
  }
});

it("releases an Anthropic socket after a bad event on a stream the server keeps open", async () => {
  const server = await holdingServer((_path, res) => {
    res.write(
      `event: message_start\ndata: ${JSON.stringify({
        type: "message_start",
        message: {
          id: "fixture",
          type: "message",
          role: "assistant",
          model: "fixture",
          content: [],
          stop_reason: null,
          usage: { input_tokens: 1, output_tokens: 0 },
        },
      })}\n\n`,
    );
    res.write("event: content_block_delta\ndata: {not json\n\n");
  });
  try {
    const before = await settled();
    for (let turn = 0; turn < turns; turn += 1) {
      const message = await complete(
        model("anthropic-messages", server.port),
        context,
        { apiKey: "fixture", maxRetries: 0 },
      );
      expect(message.stopReason).toBe("error");
    }
    expect(await settled()).toBeLessThanOrEqual(before + allowance);
  } finally {
    server.close();
  }
});

/** Start a valid turn, then leave the provider waiting for its next body read. */
function writePartialTurn(
  api: "pi-messages" | "anthropic-messages",
  res: ServerResponse,
) {
  const events =
    api === "pi-messages"
      ? [
          { type: "start" },
          { type: "text_start", contentIndex: 0 },
          { type: "text_delta", contentIndex: 0, delta: "hi" },
        ]
      : [
          {
            type: "message_start",
            message: {
              id: "fixture",
              type: "message",
              role: "assistant",
              model: "fixture",
              content: [],
              stop_reason: null,
              usage: { input_tokens: 1, output_tokens: 0 },
            },
          },
          {
            type: "content_block_start",
            index: 0,
            content_block: { type: "text", text: "" },
          },
          {
            type: "content_block_delta",
            index: 0,
            delta: { type: "text_delta", text: "hi" },
          },
        ];
  for (const event of events)
    res.write(
      `${api === "anthropic-messages" ? `event: ${event.type}\n` : ""}data: ${JSON.stringify(event)}\n\n`,
    );
}

const providerEvent = z.object({ type: z.string() });

it("releases an Anthropic socket the server keeps open after message_stop", async () => {
  const server = await holdingServer((_path, response) => {
    writePartialTurn("anthropic-messages", response);
    for (const event of [
      { type: "content_block_stop", index: 0 },
      {
        type: "message_delta",
        delta: { stop_reason: "end_turn", stop_sequence: null },
        usage: { output_tokens: 1 },
      },
      { type: "message_stop" },
    ])
      response.write(
        `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`,
      );
  });
  try {
    const before = await settled();
    for (let turn = 0; turn < turns; turn += 1) {
      const abort = new AbortController();
      const deadline = setTimeout(() => {
        abort.abort();
      }, hangLimitMs);
      const responses: Response[] = [];
      try {
        const message = await complete(
          model("anthropic-messages", server.port),
          context,
          {
            apiKey: "fixture",
            maxRetries: 0,
            signal: abort.signal,
            fetch: Object.assign(
              async (
                input: Parameters<typeof fetch>[0],
                init?: Parameters<typeof fetch>[1],
              ) => {
                const response = await fetch(input, init);
                responses.push(response);
                return response;
              },
              { preconnect: fetch.preconnect },
            ),
          },
        );
        expect(abort.signal.aborted).toBe(false);
        expect(message.stopReason).toBe("stop");
        expect(message.content).toMatchObject([{ type: "text", text: "hi" }]);
        expect(message.usage.input).toBe(1);
        expect(message.usage.output).toBe(1);
        expect(responses).toHaveLength(1);
        expect(responses[0]?.body?.locked).toBe(false);
      } finally {
        clearTimeout(deadline);
      }
    }
    expect(await settled()).toBeLessThanOrEqual(before + allowance);
  } finally {
    server.close();
  }
});

for (const api of ["pi-messages", "anthropic-messages"] as const) {
  for (const interruption of ["abort", "disconnect"] as const) {
    it(`unlocks ${api} when ${interruption} makes cancellation reject`, async () => {
      let transport: ServerResponse | undefined;
      const server = await holdingServer((_path, response) => {
        transport = response;
        writePartialTurn(api, response);
      });
      try {
        const before = await settled();
        for (let turn = 0; turn < turns; turn += 1) {
          const abort = new AbortController();
          const responses: Response[] = [];
          let interrupted = false;
          let interrupt: ReturnType<typeof setTimeout> | undefined;
          try {
            const message = await complete(model(api, server.port), context, {
              apiKey: "fixture",
              maxRetries: 0,
              signal: abort.signal,
              fetch: Object.assign(
                async (
                  input: Parameters<typeof fetch>[0],
                  init?: Parameters<typeof fetch>[1],
                ) => {
                  const response = await fetch(input, init);
                  responses.push(response);
                  return response;
                },
                { preconnect: fetch.preconnect },
              ),
              onProviderStreamEvent: (event) => {
                const { type } = providerEvent.parse(event);
                if (
                  interrupted ||
                  (type !== "text_delta" && type !== "content_block_delta")
                )
                  return;
                interrupted = true;
                const connection = transport;
                if (!connection)
                  throw new Error(
                    "The partial turn must have an HTTP response",
                  );
                // The next task runs after the provider drains this event and
                // awaits its next read; the server sends no further bytes.
                interrupt = setTimeout(() => {
                  if (interruption === "abort") abort.abort();
                  else connection.destroy();
                }, 0);
              },
            });
            expect(interrupted).toBe(true);
            expect(message.stopReason).toBe(
              interruption === "abort" ? "aborted" : "error",
            );
            expect(responses).toHaveLength(1);
            const body = responses[0]?.body;
            if (!body)
              throw new Error("The real HTTP response must have a body");
            expect(body.locked).toBe(false);
            // An errored stream retains its error: this proves cancel rejects,
            // rather than merely testing a resolved cancellation after EOF.
            const reader = body.getReader();
            let cancellationRejected = false;
            try {
              await reader.cancel();
            } catch (cause) {
              cancellationRejected = true;
              if (!(cause instanceof Error)) throw cause;
              expect(message.errorMessage).toContain(cause.message);
            } finally {
              reader.releaseLock();
            }
            expect(cancellationRejected).toBe(true);
          } finally {
            clearTimeout(interrupt);
            abort.abort();
          }
        }
        expect(await settled()).toBeLessThanOrEqual(before + allowance);
      } finally {
        server.close();
      }
    });
  }
}

it("classifies a real Bun refused socket without retrying the model provider", async () => {
  const { observeLocalProviderStatus, modelFailureRetryable } =
    await import("../src/private-provider-rejection.js");
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: () => new Response("unused"),
  });
  const url = server.url;
  await server.stop(true);
  let requests = 0;
  const observer = observeLocalProviderStatus({
    fetch: Object.assign((...args: Parameters<typeof fetch>) => {
      requests++;
      return fetch(...args);
    }, fetch),
  });
  await assert.rejects(observer.fetch(url), Error);
  expect(observer.networkFailure()).toBe("refused");
  expect(requests).toBe(1);
  expect(modelFailureRetryable({ network: observer.networkFailure() })).toBe(
    false,
  );
});
