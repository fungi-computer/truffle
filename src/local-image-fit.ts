import { Worker } from "node:worker_threads";
import type {
  Api,
  ImageContent,
  Message,
  Model,
  TextContent,
} from "@earendil-works/pi-ai";
import { shrunkImageText } from "@fungi.computer/knapsack/files-read";
import { imageSize } from "image-size";
import { z } from "zod";

/**
 * Local shrinks every image it reads before it becomes an image part: at most
 * 1024 px on the long edge as a quality-80 JPEG, stepping down to a 256 px
 * floor until the bytes meet the budget. 1024 px is the smallest edge at which
 * small text stayed readable in a game, a web page and a phone screenshot
 * (113 to 181 KB each); at 512 px it did not. Photon (Rust `image` compiled to WebAssembly, inlined
 * in the package) decodes and encodes with no network, no Cloudflare and no
 * per-platform native build.
 *
 * Photon's WebAssembly memory grows to the largest decode and never shrinks,
 * and the Local service is long-running, so each image is decoded in its own
 * worker thread that is terminated afterwards, returning that memory.
 */

/** Largest image file Local reads to shrink; larger files are refused unread. */
export const maximumLocalImageInputBytes = 16 * 1_024 * 1_024;
/**
 * Largest decoded image Local shrinks, checked from the header before any
 * worker starts. 25 megapixels admits 24 MP phone photos (5712 x 4284) and 6K
 * screenshots.
 */
export const maximumLocalImagePixels = 25_000_000;
/** At most this many bytes of one image reach the model. */
export const maximumLocalImageViewBytes = 256 * 1_024;
const viewBound = {
  dimensions: [1_024, 768, 512, 384, 256],
  maxBytes: maximumLocalImageViewBytes,
} as const;
const viewQuality = 80;

/** The long edges one fit tries, largest first, and the bytes it must meet. */
export type LocalImageBound = Readonly<{
  dimensions: readonly number[];
  maxBytes: number;
}>;

/**
 * A picture a person attaches to a message: the web composer's 1568 px long
 * edge, stepping down until it meets the message's share of bytes.
 */
export function localPromptImageBound(maxBytes: number): LocalImageBound {
  return {
    dimensions: [1_568, 1_176, 882, 662, 496, 372, 256],
    maxBytes,
  };
}

const messageTypes = new Map([
  ["png", "image/png"],
  ["jpg", "image/jpeg"],
  ["gif", "image/gif"],
  ["webp", "image/webp"],
]);

/**
 * What the bytes of an attached picture are: one of the types a message may
 * carry, from the header and never the file's name, and its size in pixels.
 * Undefined for anything else.
 */
export function localImageHeader(
  bytes: Uint8Array,
): Readonly<{ mimeType: string; pixels: number }> | undefined {
  try {
    const { type, width, height } = imageSize(bytes);
    const mimeType = messageTypes.get(type ?? "");
    return mimeType === undefined
      ? undefined
      : { mimeType, pixels: width * height };
  } catch (cause) {
    // `image-size` throws for bytes it does not know.
    if (cause instanceof Error) return undefined;
    throw cause;
  }
}

/** Built beside this module; the CLI bundle ships it at the same relative path. */
const workerUrl = new URL(
  "./internal/local-image-fit-worker.mjs",
  import.meta.url,
);

const replySchema = z.discriminatedUnion("kind", [
  z.strictObject({
    kind: z.literal("fitted"),
    bytes: z.instanceof(Uint8Array),
    shown: z.strictObject({ width: z.number(), height: z.number() }),
  }),
  z.strictObject({ kind: z.literal("undecodable") }),
  z.strictObject({ kind: z.literal("over-budget") }),
]);
type Reply = z.output<typeof replySchema>;

/** The bytes for the model and, when they show less than the file, a line saying so. */
export type FittedLocalImage = Readonly<{
  bytes: Uint8Array;
  shrunk: string | undefined;
}>;

const undecodable = (path: string) =>
  new Error(`Image ${path} could not be decoded. Refusing to read it.`);

/** Read the header with `image-size`; a header it cannot parse is refused. */
function header(path: string, bytes: Uint8Array) {
  try {
    return imageSize(bytes);
  } catch {
    throw undecodable(path);
  }
}

/** Run one throwaway worker over `bytes`; it is terminated however it ends. */
async function shrinkInWorker(
  bytes: Uint8Array,
  orientation: number | undefined,
  bound: LocalImageBound,
  signal: AbortSignal,
): Promise<Reply> {
  signal.throwIfAborted();
  const worker = new Worker(workerUrl, {
    workerData: {
      bytes,
      orientation,
      dimensions: bound.dimensions,
      quality: viewQuality,
      maxBytes: bound.maxBytes,
    },
  });
  // Ends the abort listener with the worker.
  const settled = new AbortController();
  try {
    return await new Promise<Reply>((resolve, reject) => {
      signal.addEventListener(
        "abort",
        () => {
          reject(
            new Error("Local image read was cancelled", {
              cause: signal.reason,
            }),
          );
        },
        { once: true, signal: settled.signal },
      );
      worker.once("message", (message: unknown) => {
        const reply = replySchema.safeParse(message);
        if (reply.success) resolve(reply.data);
        else reject(new Error("Local image worker sent an invalid reply"));
      });
      worker.once("error", reject);
      worker.once("exit", (code) => {
        reject(
          new Error(
            `Local image worker exited (${String(code)}) before replying`,
          ),
        );
      });
    });
  } finally {
    settled.abort();
    await worker.terminate();
  }
}

/**
 * Shrink one whole png, jpeg, gif (first frame) or webp file for the model.
 * Refuses, with the Files read error, an image whose header or pixels cannot
 * be decoded, one above {@link maximumLocalImagePixels}, and one still above
 * the bound's bytes at its smallest edge: {@link maximumLocalImageViewBytes}
 * at 256 px unless the caller names another. Never passes the original bytes
 * through.
 */
export async function fitLocalImage(
  path: string,
  bytes: Uint8Array,
  signal: AbortSignal,
  bound: LocalImageBound = viewBound,
): Promise<FittedLocalImage> {
  const { width, height, orientation } = header(path, bytes);
  if (width * height > maximumLocalImagePixels)
    throw new Error(
      `Image ${path} is ${String(width)} x ${String(height)} pixels; the read limit is ${String(maximumLocalImagePixels)} pixels. Refusing to read it.`,
    );
  const reply = await shrinkInWorker(bytes, orientation, bound, signal);
  if (reply.kind === "fitted")
    return {
      bytes: reply.bytes,
      shrunk: shrunkImageText(reply.shown, { width, height, orientation }),
    };
  if (reply.kind === "undecodable") throw undecodable(path);
  throw new Error(
    `Image ${path} does not fit ${String(bound.maxBytes)} bytes at ${String(bound.dimensions.at(-1))} px. Refusing to read it.`,
  );
}

async function asJpeg(
  part: ImageContent,
  signal: AbortSignal,
): Promise<ImageContent> {
  if (part.mimeType !== "image/webp") return part;
  try {
    const { bytes } = await fitLocalImage(
      "in this chat",
      Buffer.from(part.data, "base64"),
      signal,
    );
    return {
      ...part,
      mimeType: "image/jpeg",
      data: Buffer.from(bytes).toString("base64"),
    };
  } catch (cause) {
    signal.throwIfAborted();
    // Its provider judges an image nobody here can read.
    if (cause instanceof Error) return part;
    throw cause;
  }
}

/**
 * Groq's pages name only JPEG (read 2026-12-24); the other providers name WebP,
 * which the browser's composer writes. The stored chat keeps the WebP.
 */
export async function imagesForProvider(
  model: Pick<Model<Api>, "provider" | "input">,
  messages: readonly Message[],
  signal: AbortSignal,
): Promise<Message[]> {
  if (model.provider !== "groq" || !model.input.includes("image"))
    return [...messages];
  const sent: Message[] = [];
  for (const message of messages) {
    if (
      (message.role !== "user" && message.role !== "toolResult") ||
      !Array.isArray(message.content)
    ) {
      sent.push(message);
      continue;
    }
    const content: (TextContent | ImageContent)[] = [];
    // One at a time: each decode takes its own worker and memory.
    for (const part of message.content)
      content.push(part.type === "image" ? await asJpeg(part, signal) : part);
    sent.push({ ...message, content });
  }
  return sent;
}
