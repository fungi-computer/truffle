import { PhotonImage } from "@cf-wasm/photon/node";
import { describe, expect, it } from "vitest";

import {
  fitLocalImage,
  localImageHeader,
  localPromptImageBound,
  maximumLocalImageInputBytes,
  maximumLocalImagePixels,
  maximumLocalImageViewBytes,
  imagesForProvider,
} from "../src/local-image-fit.js";

/** A 1 x 1 GIF89a, the smallest real GIF. */
const gif = Buffer.from(
  "R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7",
  "base64",
);

/** Deterministic noisy RGBA pixels, which compress badly in every format. */
function noise(width: number, height: number, alpha = 255): Uint8Array {
  const pixels = new Uint8Array(width * height * 4);
  let seed = 7;
  for (let index = 0; index < pixels.length; index += 4) {
    for (let channel = 0; channel < 3; channel += 1) {
      seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
      pixels[index + channel] = seed % 256;
    }
    pixels[index + 3] = alpha;
  }
  return pixels;
}

function image(width: number, height: number, alpha = 255): PhotonImage {
  return new PhotonImage(noise(width, height, alpha), width, height);
}

function decoded(bytes: Uint8Array) {
  const result = PhotonImage.new_from_byteslice(bytes);
  try {
    return {
      width: result.get_width(),
      height: result.get_height(),
      pixels: result.get_raw_pixels(),
    };
  } finally {
    result.free();
  }
}

const isJpeg = (bytes: Uint8Array) =>
  bytes[0] === 0xff && bytes[1] === 0xd8 && bytes[2] === 0xff;

/** Put one EXIF APP1 segment carrying `orientation` right after the JPEG SOI. */
function withOrientation(jpeg: Uint8Array, orientation: number): Uint8Array {
  // Big-endian TIFF header, one IFD entry (0x0112 Orientation, SHORT), no next IFD.
  const tiff = Buffer.from([
    0x4d,
    0x4d,
    0x00,
    0x2a,
    0x00,
    0x00,
    0x00,
    0x08,
    0x00,
    0x01,
    0x01,
    0x12,
    0x00,
    0x03,
    0x00,
    0x00,
    0x00,
    0x01,
    0x00,
    orientation,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
    0x00,
  ]);
  const payload = Buffer.concat([Buffer.from("Exif\0\0", "latin1"), tiff]);
  const length = Buffer.alloc(2);
  length.writeUInt16BE(payload.byteLength + 2);
  return Buffer.concat([
    jpeg.subarray(0, 2),
    Buffer.from([0xff, 0xe1]),
    length,
    payload,
    jpeg.subarray(2),
  ]);
}

const signal = new AbortController().signal;

describe("fitLocalImage", () => {
  it("shrinks png, jpeg, gif and webp to a JPEG within 1024 px and the byte budget, and says so", async () => {
    const source = image(1_200, 900);
    const inputs = {
      png: source.get_bytes(),
      jpeg: source.get_bytes_jpeg(95),
      webp: source.get_bytes_webp(),
      gif,
    };
    source.free();
    expect(inputs.png.byteLength).toBeGreaterThan(512 * 1_024);
    for (const [name, bytes] of Object.entries(inputs)) {
      const { bytes: fitted, shrunk } = await fitLocalImage(
        name,
        bytes,
        signal,
      );
      expect(isJpeg(fitted), name).toBe(true);
      expect(fitted.byteLength).toBeLessThanOrEqual(maximumLocalImageViewBytes);
      const { width, height } = decoded(fitted);
      expect([width, height], name).toEqual(
        name === "gif" ? [1, 1] : [512, 384],
      );
      if (name === "gif") expect(shrunk).toBeUndefined();
      else
        expect(shrunk).toBe(
          "Shrunk to 512 x 384 pixels; the original is 1200 x 900. If you need finer detail, crop the original file and read the crop.",
        );
    }
    // Three 1,200 x 900 encodes plus the GIF fixture exceed 5 s at 25% CPU
    // (measured at 5.9 s); retain room for loaded gate runners.
  });

  it("gives up quickly on a file that only starts like a JPEG", async () => {
    // image-size before 2.1.0 needed quadratic time for such a file.
    const hostile = new Uint8Array(maximumLocalImageInputBytes);
    hostile.set([0xff, 0xd8, 0xff, 0xe0]);
    await expect(fitLocalImage("hostile.jpg", hostile, signal)).rejects.toThrow(
      "could not be decoded",
    );
  });

  it("steps down to a smaller edge when 1024 px is still over budget", async () => {
    // Raw noise at 1024 px is over the budget as a quality-80 JPEG, so a smaller step wins.
    const source = image(1_024, 1_024);
    const { bytes: fitted } = await fitLocalImage(
      "noise.png",
      source.get_bytes(),
      signal,
    );
    source.free();
    expect(fitted.byteLength).toBeLessThanOrEqual(maximumLocalImageViewBytes);
    expect(decoded(fitted).width).toBeLessThan(1_024);
  });

  it("fits an attached picture within 1568 px and the share of bytes named", async () => {
    const source = image(2_000, 1_000);
    const png = source.get_bytes();
    source.free();
    expect(localImageHeader(png)).toEqual({
      mimeType: "image/png",
      pixels: 2_000_000,
    });
    expect(localImageHeader(Buffer.from("words"))).toBeUndefined();
    const roomy = await fitLocalImage(
      "shot.png",
      png,
      signal,
      localPromptImageBound(8_000_000),
    );
    expect(decoded(roomy.bytes).width).toBe(1_568);
    const tight = await fitLocalImage(
      "shot.png",
      png,
      signal,
      localPromptImageBound(40_000),
    );
    expect(tight.bytes.byteLength).toBeLessThanOrEqual(40_000);
  });

  it("blends transparency over white", async () => {
    const clear = image(8, 8, 0);
    const { bytes: fitted } = await fitLocalImage(
      "clear.png",
      clear.get_bytes(),
      signal,
    );
    clear.free();
    const { pixels } = decoded(fitted);
    expect(Math.min(...pixels.subarray(0, 3))).toBeGreaterThan(245);
  });

  it("applies the JPEG EXIF orientation", async () => {
    const source = image(4_000, 2_000);
    const jpeg = source.get_bytes_jpeg(90);
    source.free();
    const { bytes: fitted, shrunk } = await fitLocalImage(
      "phone.jpg",
      withOrientation(jpeg, 6),
      signal,
    );
    const { width, height } = decoded(fitted);
    expect(height).toBe(width * 2);
    // Both sizes are the upright ones, so the shape is the same in both.
    expect(shrunk).toContain(
      `Shrunk to ${String(width)} x ${String(height)} pixels; the original is 2000 x 4000.`,
    );
  });

  it("refuses an undecodable image instead of passing it through", async () => {
    const signatureOnly = Buffer.from([
      0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1, 2, 3,
    ]);
    await expect(
      fitLocalImage("broken.png", signatureOnly, signal),
    ).rejects.toThrow(
      "Image broken.png could not be decoded. Refusing to read it.",
    );
    const valid = image(4, 4);
    const truncated = valid.get_bytes().subarray(0, 40);
    valid.free();
    await expect(fitLocalImage("cut.png", truncated, signal)).rejects.toThrow(
      "could not be decoded",
    );
  });

  it("refuses an image above the pixel limit from its header, before decoding", async () => {
    const small = image(4, 4);
    const png = Buffer.from(small.get_bytes());
    small.free();
    // IHDR width and height follow the 8-byte signature and the chunk head.
    png.writeUInt32BE(6_000, 16);
    png.writeUInt32BE(5_000, 20);
    expect(6_000 * 5_000).toBeGreaterThan(maximumLocalImagePixels);
    await expect(fitLocalImage("huge.png", png, signal)).rejects.toThrow(
      `Image huge.png is 6000 x 5000 pixels; the read limit is ${String(maximumLocalImagePixels)} pixels. Refusing to read it.`,
    );
  });

  it("stops before decoding when the read is already cancelled", async () => {
    const source = image(4, 4);
    const png = source.get_bytes();
    source.free();
    const cancelled = new AbortController();
    cancelled.abort(new Error("cancelled"));
    await expect(
      fitLocalImage("late.png", png, cancelled.signal),
    ).rejects.toThrow("cancelled");
  });
});

describe("images for one provider", () => {
  const webp = () =>
    Buffer.from(image(40, 30).get_bytes_webp()).toString("base64");
  const chat = (data: string) => [
    {
      role: "user" as const,
      content: [
        { type: "text" as const, text: "Look" },
        { type: "image" as const, mimeType: "image/webp", data },
      ],
      timestamp: 0,
    },
  ];
  const signal = new AbortController().signal;

  it("sends Groq a WebP picture as JPEG and leaves the chat as it was", async () => {
    const messages = chat(webp());
    const before = structuredClone(messages);
    const [sent] = await imagesForProvider(
      { provider: "groq", input: ["text", "image"] },
      messages,
      signal,
    );
    const part = Array.isArray(sent?.content) ? sent.content[1] : undefined;
    if (part?.type !== "image") throw new Error("The picture is missing");
    expect(part.mimeType).toBe("image/jpeg");
    const bytes = Buffer.from(part.data, "base64");
    expect(isJpeg(bytes)).toBe(true);
    expect(decoded(bytes)).toMatchObject({ width: 40, height: 30 });
    expect(messages).toEqual(before);
  });

  it("sends other providers the WebP picture itself", async () => {
    const messages = chat(webp());
    expect(
      await imagesForProvider(
        { provider: "mistral", input: ["text", "image"] },
        messages,
        signal,
      ),
    ).toEqual(messages);
  });

  it("leaves a picture nobody can read to Groq, and stops when cancelled", async () => {
    const groq = {
      provider: "groq",
      input: ["text" as const, "image" as const],
    };
    const broken = chat("AAAA");
    expect(await imagesForProvider(groq, broken, signal)).toEqual(broken);
    await expect(
      imagesForProvider(groq, chat(webp()), AbortSignal.abort()),
    ).rejects.toThrow();
  });
});
