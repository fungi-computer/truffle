import fs from "node:fs";
import { open, type FileHandle } from "node:fs/promises";

type WriteFileMethod = (
  this: FileHandle,
  data: string,
  encoding: BufferEncoding,
) => Promise<void>;
type WriteMethod = (
  fd: number,
  data: string,
  ...rest: (number | string | (() => void))[]
) => void;

/**
 * Ends the process halfway through the evidence write that contains `text`,
 * which is where the exit deadline lands when the disk is slow. It covers both
 * a FileHandle write and the callback write an atomic writer uses.
 */
export async function cutEvidenceWrite(
  directory: string,
  text: string,
): Promise<void> {
  const cut = (fd: number, content: string): void => {
    if (!content.includes(text)) return;
    fs.writeSync(fd, content.slice(0, Math.floor(content.length / 2)));
    // Proof for the test that the cut really happened.
    fs.writeFileSync(`${directory}/evidence-write.cut`, "");
    process.exit(1);
  };
  const probe = await open(new URL(import.meta.url), "r");
  // SAFETY: the prototype of a FileHandle carries FileHandle's writeFile.
  const prototype = Object.getPrototypeOf(probe) as {
    writeFile: WriteFileMethod;
  };
  await probe.close();
  const writeFile = prototype.writeFile;
  prototype.writeFile = async function (data, encoding) {
    cut(this.fd, data);
    await writeFile.call(this, data, encoding);
  };
  // SAFETY: the atomic writer calls fs.write in exactly this shape.
  const write = fs.write.bind(fs) as WriteMethod;
  const cutting: WriteMethod = (fd, data, ...rest) => {
    cut(fd, data);
    write(fd, data, ...rest);
  };
  Object.assign(fs, { write: cutting });
}
