import {
  BlobReader,
  type Entry,
  ERR_UNSAFE_FILENAME,
  type FileEntry,
  Uint8ArrayReader,
  Uint8ArrayWriter,
  ZipReader,
  ZipWriter,
} from "@zip.js/zip.js/lib/zip-core-native.js";

export interface Limits {
  readonly entries: number;
  /** For the file, and for everything in it once expanded. */
  readonly bytes: number;
  /** Some 3MF writers include explicit empty folders; CAD packages never do. */
  readonly allowFolders?: boolean;
}

export class ArchiveError extends Error {
  constructor(
    readonly reason: "too-large" | "damaged" | "unsafe" | "unreadable",
    /** The path of the entry at fault, or empty for the file as a whole. */
    readonly path = "",
  ) {
    super(`${reason}: ${path}`);
  }
}

/** A selected file can disappear or change before the browser reads it. Its contents aren't necessarily damaged. */
export function unreadable(error: unknown) {
  return error instanceof DOMException && (error.name === "NotReadableError" || error.name === "NotFoundError");
}

async function orDamaged<T>(path: string, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    // Preserve runtime limits from the ZIP reader, decompressor or streaming consumer.
    if (error instanceof ArchiveError || error instanceof RangeError) throw error;
    if (unreadable(error)) throw new ArchiveError("unreadable", path);
    const unsafe = error instanceof Error && error.message === ERR_UNSAFE_FILENAME;
    throw new ArchiveError(unsafe ? "unsafe" : "damaged", path);
  }
}

/** Never deliver more than the checked size, including when decoding in a stream without a destination buffer. */
function consume(entry: FileEntry, receive: (chunk: Uint8Array, offset: number) => void) {
  let filled = 0;
  const stream = new WritableStream<Uint8Array>({
    write(chunk) {
      if (filled + chunk.length > entry.uncompressedSize) throw new ArchiveError("damaged", entry.filename);
      receive(chunk, filled);
      filled += chunk.length;
    },
    close() {
      if (filled !== entry.uncompressedSize) throw new ArchiveError("damaged", entry.filename);
    },
  });
  return orDamaged(entry.filename, () => entry.getData(stream, { checkSignature: true, checkOverlappingEntry: true }));
}

/** The files in a ZIP package. Nothing is expanded until it is read. */
export class Archive {
  readonly #entries: ReadonlyMap<string, FileEntry>;

  private constructor(entries: ReadonlyMap<string, FileEntry>) {
    this.#entries = entries;
  }

  /**
   * Read the list of files, within the limits. `strict` refuses a package that two programs could read differently: a
   * path listed twice, or a size that is not the same everywhere.
   */
  static async open(file: Blob, limits: Limits) {
    if (file.size > limits.bytes) throw new ArchiveError("too-large");
    const entries = new Map<string, FileEntry>();
    let left = limits.bytes;
    let count = 0;
    const add = (entry: Entry) => {
      left -= entry.uncompressedSize;
      if (left < 0 || ++count > limits.entries) throw new ArchiveError("too-large");
      if (entry.symlink || entry.encrypted) throw new ArchiveError("unsafe", entry.filename);
      if (entry.directory) {
        if (limits.allowFolders && entry.uncompressedSize === 0) return;
        throw new ArchiveError("damaged", entry.filename);
      }
      entries.set(entry.filename, entry);
    };
    await orDamaged("", async () => {
      const zip = new ZipReader(new BlobReader(file), { useWebWorkers: false, strictness: "strict" });
      for await (const entry of zip.getEntriesGenerator()) add(entry);
    });
    return new Archive(entries);
  }

  get paths() {
    return [...this.#entries.keys()];
  }

  has(path: string) {
    return this.#entries.has(path);
  }

  #entry(path: string) {
    const entry = this.#entries.get(path);
    if (!entry) throw new ArchiveError("damaged", path);
    return entry;
  }

  /** A consumer must discard its provisional result if the final size or CRC check fails. */
  async scan(path: string, receive: (chunk: Uint8Array) => void) {
    await consume(this.#entry(path), receive);
  }

  /** The bytes of a file, checked against its checksum. */
  async read(path: string, limit = Number.POSITIVE_INFINITY) {
    const entry = this.#entry(path);
    if (entry.uncompressedSize > limit) throw new ArchiveError("too-large", path);
    const bytes = new Uint8Array(entry.uncompressedSize);
    await consume(entry, (chunk, offset) => bytes.set(chunk, offset));
    return bytes;
  }
}

/** Files are written in the order given. Their times are left out, because the revision has the real one. */
export async function writeArchive(files: ReadonlyMap<string, Uint8Array>) {
  const zip = new ZipWriter(new Uint8ArrayWriter(), {
    useWebWorkers: false,
    extendedTimestamp: false,
    lastModDate: new Date(1980, 0, 1),
  });
  for (const [path, bytes] of files) await zip.add(path, new Uint8ArrayReader(bytes));
  return new Blob([await zip.close()], { type: "application/zip" });
}
