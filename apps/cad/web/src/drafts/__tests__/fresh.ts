import { IDBFactory, IDBKeyRange, IDBObjectStore } from "fake-indexeddb";

/** An empty browser storage for one test. */
export function freshStorage() {
  Object.assign(globalThis, { indexedDB: new IDBFactory(), IDBKeyRange, IDBObjectStore });
}
