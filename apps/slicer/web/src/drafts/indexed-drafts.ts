import { type Draft, type DraftAccess, type DraftInfo, draftIsCurrent } from "./draft";
import { draftInfo, draftPayload } from "./validate-draft";

const INDEX = "drafts";
const DATA = "payloads";
const DATABASE = "prism3d-slicer";
const MAX_DRAFTS = 8;
const MAX_STORED_BYTES = 256 * 1024 * 1024;

export type DraftWrite = "saved" | "stale" | "full" | "unavailable";

function result<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

function open(factory: IDBFactory | undefined) {
  if (!factory) throw new Error("IndexedDB is unavailable");
  const request = factory.open(DATABASE, 1);
  request.onupgradeneeded = () => {
    request.result.createObjectStore(INDEX, { keyPath: "id" });
    request.result.createObjectStore(DATA);
  };
  return result(request);
}

class AccessChanged extends Error {}

function stop(transaction: IDBTransaction) {
  try {
    transaction.abort();
  } catch {
    // A completed or already-rolled-back transaction cannot be stopped.
  }
}

/** Losing verified access aborts the transaction, including a write queued behind another tab. */
async function transaction<T>(
  factory: IDBFactory | undefined,
  access: DraftAccess,
  work: (index: IDBObjectStore, data: IDBObjectStore) => Promise<T>,
): Promise<T> {
  if (!access.current()) throw new AccessChanged();
  const db = await open(factory);
  try {
    if (!access.current()) throw new AccessChanged();
    const tx = db.transaction([INDEX, DATA], "readwrite");
    const abort = () => stop(tx);
    access.signal.addEventListener("abort", abort, { once: true });
    const done = new Promise<void>((resolve, reject) => {
      tx.oncomplete = () => resolve();
      tx.onabort = () => reject(tx.error ?? new AccessChanged());
    });
    const prepared = work(tx.objectStore(INDEX), tx.objectStore(DATA))
      .then((value) => {
        if (!access.current()) throw new AccessChanged();
        return value;
      })
      .catch((error: unknown) => {
        stop(tx);
        throw error;
      });
    const [value] = await Promise.all([prepared, done]).finally(() =>
      access.signal.removeEventListener("abort", abort),
    );
    if (!access.current()) throw new AccessChanged();
    return value;
  } finally {
    db.close();
  }
}

const remove = (index: IDBObjectStore, data: IDBObjectStore, id: string) =>
  Promise.all([result(index.delete(id)), result(data.delete(id))]);

async function live(index: IDBObjectStore, data: IDBObjectStore, now: number) {
  const rows: unknown[] = await result(index.getAll());
  const existing: DraftInfo[] = [];
  for (const row of rows) {
    if (!draftInfo(row)) continue;
    if (draftIsCurrent(row, now)) existing.push(row);
    else await remove(index, data, row.id);
  }
  return existing;
}

function replaces(info: DraftInfo, before: DraftInfo | undefined, previous: string | undefined) {
  if (!before) return previous === undefined;
  return before.profile === info.profile && before.stamp === previous && before.editedAt <= info.editedAt;
}

function fits(info: DraftInfo, entries: readonly DraftInfo[], before: DraftInfo | undefined) {
  if (!before && entries.length >= MAX_DRAFTS) return false;
  const used = entries.reduce((sum, row) => sum + row.bytes, 0);
  return used - (before?.bytes ?? 0) + info.bytes <= MAX_STORED_BYTES;
}

async function replace(
  index: IDBObjectStore,
  data: IDBObjectStore,
  { info, payload }: Draft,
  previous: string | undefined,
  now: number,
): Promise<DraftWrite> {
  if (!draftIsCurrent(info, now)) return "stale";
  const entries = await live(index, data, now);
  const before = entries.find(({ id }) => id === info.id);
  if (!replaces(info, before, previous)) return "stale";
  if (!fits(info, entries, before)) return "full";
  await result(data.put(payload, info.id));
  await result(index.put(info));
  return "saved";
}

function writeFailure(access: DraftAccess, error: unknown): DraftWrite {
  if (!access.current() || error instanceof AccessChanged) return "stale";
  return error instanceof DOMException && error.name === "QuotaExceededError" ? "full" : "unavailable";
}

/** Index records are read separately from geometry. No browser storage operation makes a network request. */
export class DraftStore {
  constructor(
    private readonly factory: IDBFactory | undefined = globalThis.indexedDB,
    private readonly now = Date.now,
  ) {}

  list(access: DraftAccess) {
    return transaction(this.factory, access, async (index, data) =>
      (await live(index, data, this.now()))
        .filter(({ profile }) => profile === access.profile)
        .toSorted((a, b) => b.editedAt - a.editedAt),
    );
  }

  read(access: DraftAccess, id: string) {
    return transaction(this.factory, access, async (index, data): Promise<Draft | undefined> => {
      const entries = await live(index, data, this.now());
      const info = entries.find((row) => row.id === id && row.profile === access.profile);
      if (!info) return;
      const payload: unknown = await result(data.get(id));
      return draftPayload(payload, info) ? { info, payload } : undefined;
    });
  }

  async put(access: DraftAccess, draft: Draft, previous?: string): Promise<DraftWrite> {
    if (!access.current()) return "stale";
    const { info, payload } = draft;
    if (info.profile !== access.profile || !draftInfo(info) || !draftPayload(payload, info)) return "unavailable";
    try {
      return await transaction(this.factory, access, (index, data) =>
        replace(index, data, draft, previous, this.now()),
      );
    } catch (error) {
      return writeFailure(access, error);
    }
  }

  /** A late save or Discard cannot remove an edit that another tab has already kept. */
  discard(access: DraftAccess, id: string, stamp: string) {
    return transaction(this.factory, access, async (index, data) => {
      const info: unknown = await result(index.get(id));
      if (!draftInfo(info) || info.profile !== access.profile || info.stamp !== stamp) return false;
      await remove(index, data, id);
      return true;
    });
  }
}
