import {
  BlobReader,
  type Entry,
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
}

export class ArchiveError extends Error {
  constructor(
    readonly reason: "too-large" | "damaged",
    /** The path of the entry at fault, or empty for the file as a whole. */
    readonly path = "",
  ) {
    super(`${reason}: ${path}`);
  }
}

/** Anything the library reports is a fault in the file. */
async function orDamaged<T>(path: string, work: () => Promise<T>) {
  try {
    return await work();
  } catch (error) {
    throw error instanceof ArchiveError ? error : new ArchiveError("damaged", path);
  }
}

/**
 * Holds no more than the size the entry gives, which was checked against the limits. An entry that expands further does
 * not fit, so the copy fails and reading stops there.
 */
function collector(size: number) {
  const bytes = new Uint8Array(size);
  let filled = 0;
  const stream = new WritableStream<Uint8Array>({
    write(chunk) {
      bytes.set(chunk, filled);
      filled += chunk.length;
    },
  });
  return { stream, bytes };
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
    const add = (entry: Entry) => {
      if (entry.directory) throw new ArchiveError("damaged", entry.filename);
      left -= entry.uncompressedSize;
      if (left < 0 || entries.size >= limits.entries) throw new ArchiveError("too-large");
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

  /** The bytes of a file, checked against its checksum. */
  async read(path: string, limit = Number.POSITIVE_INFINITY) {
    const entry = this.#entries.get(path);
    if (!entry) throw new ArchiveError("damaged", path);
    if (entry.uncompressedSize > limit) throw new ArchiveError("too-large", path);
    const { stream, bytes } = collector(entry.uncompressedSize);
    await orDamaged(path, () => entry.getData(stream, { checkSignature: true, checkOverlappingEntry: true }));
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
