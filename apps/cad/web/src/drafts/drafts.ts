import type { SavedDesign } from "../open/saved-design";

/** A design that is only in this browser, or changes to one in Library that are. */
export interface Draft {
  readonly id: string;
  /** Only this profile is offered it. */
  readonly profile: string;
  readonly name: string;
  /** It began as a file from the device, so it was not made here. */
  readonly isFromDevice?: boolean | undefined;
  /** The revision in Library that was changed. A new design has none. */
  readonly saved?: SavedDesign | undefined;
  /** In milliseconds since 1970. */
  readonly editedAt: number;
  /** The open design that wrote it last. */
  readonly writer: string;
  /** New with every write. */
  readonly stamp: string;
}

/** What to keep. `seen` is the stamp it was opened with. */
export interface Keep extends Draft {
  readonly seen?: string | undefined;
}

const DATABASE = "prism3d-cad";
/** The files are apart, so that a list of designs does not read them. */
const DRAFTS = "drafts";
const FILES = "files";
const CHANGES = "prism3d-cad-drafts";

function settled<T>(request: IDBRequest<T>) {
  return new Promise<T>((resolve, reject) => {
    request.addEventListener("success", () => resolve(request.result));
    request.addEventListener("error", () => reject(request.error));
  });
}

function open() {
  const request = indexedDB.open(DATABASE, 1);
  request.addEventListener("upgradeneeded", () => {
    request.result.createObjectStore(DRAFTS, { keyPath: "id" }).createIndex("profile", "profile");
    request.result.createObjectStore(FILES);
  });
  return settled(request);
}

/** Without this, what it wrote before the fault would stay. */
function undo(transaction: IDBTransaction) {
  try {
    transaction.abort();
  } catch {
    // The browser has already undone it.
  }
}

/** Resolves once the browser has finished the whole transaction, or none of it happened. */
async function transact<T>(mode: IDBTransactionMode, work: (transaction: IDBTransaction) => Promise<T>) {
  const database = await open();
  try {
    const transaction = database.transaction([DRAFTS, FILES], mode);
    const finished = new Promise<void>((resolve, reject) => {
      transaction.addEventListener("complete", () => resolve());
      transaction.addEventListener("abort", () => reject(transaction.error));
    });
    const working = work(transaction).catch((error: unknown) => {
      undo(transaction);
      throw error;
    });
    const [result] = await Promise.all([working, finished]);
    return result;
  } finally {
    database.close();
  }
}

/** No other open design has written that one since it was opened here. */
async function isOurs(drafts: IDBObjectStore, { id, writer, seen }: Pick<Keep, "id" | "writer" | "seen">) {
  const before = await settled<Draft | undefined>(drafts.get(id));
  return !before || before.writer === writer || before.stamp === seen;
}

function tellOthers() {
  const channel = new BroadcastChannel(CHANGES);
  channel.postMessage(null);
  channel.close();
}

/** Calls back when any tab or worker keeps or discards a design. */
export function watchDrafts(listener: () => void) {
  const channel = new BroadcastChannel(CHANGES);
  channel.addEventListener("message", listener);
  return () => channel.close();
}

/** The profile's own, the last edited first. */
export async function listDrafts(profile: string): Promise<readonly Draft[]> {
  const found = await transact("readonly", (transaction) =>
    settled<Draft[]>(transaction.objectStore(DRAFTS).index("profile").getAll(profile)),
  );
  return found.toSorted((one, other) => other.editedAt - one.editedAt);
}

/** The `.cad` file and the entry it belongs to, or undefined when it was discarded. */
export function readDraft(id: string, profile: string) {
  return transact("readonly", async (transaction) => {
    const [draft, bytes] = await Promise.all([
      settled<Draft | undefined>(transaction.objectStore(DRAFTS).get(id)),
      settled<ArrayBuffer | undefined>(transaction.objectStore(FILES).get(id)),
    ]);
    return draft?.profile === profile && bytes ? { draft, file: new Blob([bytes]) } : undefined;
  });
}

/**
 * Keeps the file in place of the one before it. When another tab has changed that design since it was opened here, both
 * are kept and this one goes under `otherwise`. Gives the ID it has now.
 */
export async function keepDraft({ seen, ...draft }: Keep, file: Blob, otherwise: string) {
  const bytes = await file.arrayBuffer();
  const id = await transact("readwrite", async (transaction) => {
    const drafts = transaction.objectStore(DRAFTS);
    const id = (await isOurs(drafts, { ...draft, seen })) ? draft.id : otherwise;
    await settled(drafts.put({ ...draft, id }));
    await settled(transaction.objectStore(FILES).put(bytes, id));
    return id;
  });
  tellOthers();
  return id;
}

const remove = (transaction: IDBTransaction, id: string) =>
  Promise.all([DRAFTS, FILES].map((store) => settled(transaction.objectStore(store).delete(id))));

export async function discardDraft(id: string) {
  await transact("readwrite", (transaction) => remove(transaction, id));
  tellOthers();
}

/** After it is saved. What another tab has made of that design since is not saved, so it stays. */
export async function discardSaved(kept: Pick<Keep, "id" | "writer" | "seen">) {
  await transact("readwrite", async (transaction) => {
    if (await isOurs(transaction.objectStore(DRAFTS), kept)) await remove(transaction, kept.id);
  });
  tellOthers();
}
