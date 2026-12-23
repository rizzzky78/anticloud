/** Worker-only: gets the model file, from IndexedDB after the first visit. */
import { BACKGROUND_MODEL } from "@/lib/image-tools/background-model";
import { ImageToolError } from "@/lib/image-tools/formats";

/**
 * IndexedDB, not the HTTP cache or the Cache API: Firefox does not cache files
 * this large, and the Cache API is missing on the plain-HTTP intranet address.
 */
const DATABASE = "anticloud-models";
const STORE = "models";

function openStore(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open(DATABASE, 1);
    request.onupgradeneeded = () => request.result.createObjectStore(STORE);
    request.onsuccess = () => resolve(request.result);
    request.onerror = () => reject(request.error);
  });
}

/** Private windows and full disks refuse storage. The tool then downloads the model each time. */
async function withStore<T>(mode: IDBTransactionMode, work: (store: IDBObjectStore) => IDBRequest<T>) {
  try {
    const database = await openStore();
    try {
      return await new Promise<T>((resolve, reject) => {
        const transaction = database.transaction(STORE, mode);
        const request = work(transaction.objectStore(STORE));
        transaction.oncomplete = () => resolve(request.result);
        transaction.onabort = () => reject(transaction.error);
      });
    } finally {
      database.close();
    }
  } catch {
    return undefined;
  }
}

/** A connection that sends nothing for this long is treated as lost. */
const STALL_MS = 30_000;

async function download(onProgress: (percent: number) => void): Promise<Uint8Array<ArrayBuffer>> {
  const controller = new AbortController();
  let timer = setTimeout(() => controller.abort(), STALL_MS);
  try {
    const response = await fetch(BACKGROUND_MODEL.path, { signal: controller.signal });
    if (response.status === 404) {
      throw new ImageToolError("Background removal is not installed on this server. Tell your administrator.");
    }
    if (!response.ok || !response.body) throw new Error(`HTTP ${response.status}`);
    const bytes = new Uint8Array(BACKGROUND_MODEL.bytes);
    const reader = response.body.getReader();
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      clearTimeout(timer);
      timer = setTimeout(() => controller.abort(), STALL_MS);
      if (received + value.length > bytes.length) throw new Error("The model file is too long");
      bytes.set(value, received);
      received += value.length;
      onProgress(Math.floor((received / bytes.length) * 100));
    }
    if (received !== bytes.length) throw new Error("The model file is incomplete");
    return bytes;
  } catch (error) {
    if (error instanceof ImageToolError) throw error;
    console.error("Model download failed:", error);
    throw new ImageToolError("The background removal model could not be downloaded. Check the connection and try again.");
  } finally {
    clearTimeout(timer);
  }
}

export async function loadModel(onProgress: (percent: number) => void): Promise<Uint8Array<ArrayBuffer>> {
  const stored = await withStore<Uint8Array<ArrayBuffer> | undefined>("readonly", (store) =>
    store.get(BACKGROUND_MODEL.path),
  );
  if (stored?.length === BACKGROUND_MODEL.bytes) return stored;
  const bytes = await download(onProgress);
  /** Clearing first drops the previous model after an update. */
  await withStore("readwrite", (store) => {
    store.clear();
    return store.put(bytes, BACKGROUND_MODEL.path);
  });
  return bytes;
}
