/**
 * Voice notes waiting for the server (0.5.1): a take is written to this device before it is sent and removed only
 * once the server has it, so a failed send, a chat switch or a closed page never loses it.
 */
export interface HeldNote { id: string; identity: string; chat: string; name: string; note: Blob }

const STORE = "notes";

function open(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const r = indexedDB.open("tidal.outbox", 1);
    r.onupgradeneeded = () => r.result.createObjectStore(STORE, { keyPath: "id" });
    r.onsuccess = () => resolve(r.result);
    r.onerror = () => reject(r.error ?? new Error("storage is unavailable"));
  });
}

async function run<T>(mode: IDBTransactionMode, act: (s: IDBObjectStore) => IDBRequest<T>): Promise<T> {
  const db = await open();
  try {
    return await new Promise<T>((resolve, reject) => {
      const tx = db.transaction(STORE, mode);
      const r = act(tx.objectStore(STORE));
      tx.oncomplete = () => resolve(r.result);
      tx.onerror = tx.onabort = () => reject(tx.error ?? new Error("storage failed"));
    });
  } finally { db.close(); }
}

export const outbox = {
  put: (n: HeldNote) => run("readwrite", (s) => s.put(n)).then(() => {}),
  remove: (id: string) => run("readwrite", (s) => s.delete(id)).then(() => {}),
  all: () => run<HeldNote[]>("readonly", (s) => s.getAll()),
};
