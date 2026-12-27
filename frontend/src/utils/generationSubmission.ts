export function newRequestId() {
  const random = crypto.getRandomValues(new Uint8Array(16));
  random[6] = (random[6] & 0x0f) | 0x40;
  random[8] = (random[8] & 0x3f) | 0x80;
  const hex = Array.from(random, byte => byte.toString(16).padStart(2, '0')).join('');
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

// Store only a request ID and a digest, never prompts or reference image bytes.
// Keep an unacknowledged submission across panel closes and page reloads.
type Send<T> = (requestId: string, recovering: boolean) => Promise<T>;

export async function submitGenerationRequest<T>(endpoint: string, payload: unknown, send: Send<T>): Promise<T> {
  return prepareGenerationRequest(endpoint, payload).submit(send);
}

function generationStorageKey(endpoint: string, payload: unknown) {
  const bytes = new TextEncoder().encode(JSON.stringify([endpoint, payload]));
  // FNV-1a is only a local lookup key, not a security check. The server compares
  // SHA-256 payload hashes and rejects collisions. This also works over LAN HTTP,
  // where SubtleCrypto and randomUUID are unavailable.
  // Keep the existing v1 ID across upgrades. Two 32-bit words avoid a
  // BigInt allocation per byte on the UI thread for multi-megabyte uploads.
  let high = 0xcbf29ce4, low = 0x84222325;
  for (let index = 0; index < bytes.length; index++) {
    const word = (low ^ bytes[index]) >>> 0;
    const product = word * 0x1b3; // exact under 2^53
    high = (high * 0x1b3 + (word << 8) + Math.floor(product / 0x100000000)) >>> 0;
    low = product >>> 0;
  }
  const digest = high ? high.toString(16) + low.toString(16).padStart(8, '0') : low.toString(16);
  const fingerprint = `${bytes.length}:${digest}`;
  return `generation-submission-v1:${fingerprint}`;
}

// A confirmation describes one specific action. If a pending request is
// resolved while that dialog is open, a lookup must never turn into a send.
export function prepareGenerationRequest(endpoint: string, payload: unknown) {
  const storageKey = generationStorageKey(endpoint, payload);
  const previous = sessionStorage.getItem(storageKey);
  return {
    recovering: Boolean(previous),
    submit: <T>(send: Send<T>) => submitReceipt(endpoint, storageKey, previous, send),
  };
}

async function submitReceipt<T>(endpoint: string, storageKey: string, previous: string | null, send: Send<T>) {
  if (sessionStorage.getItem(storageKey) !== previous) {
    throw Object.assign(new Error('The pending submission changed. Please check the queue.'), { status: 409 });
  }
  const requestId = previous || newRequestId();
  // If browser storage is unavailable, fail before sending an untrackable POST.
  sessionStorage.setItem(storageKey, requestId);
  let result: T;
  try {
    result = await send(requestId, Boolean(previous));
  } catch (error) {
    // Only a definitive local rejection can release an unsuccessful receipt.
    if ((error as { releaseReceipt?: boolean })?.releaseReceipt && sessionStorage.getItem(storageKey) === requestId) {
      sessionStorage.removeItem(storageKey);
    }
    throw error;
  }
  const record = result as { id?: unknown; generation_group_id?: unknown; jobs?: unknown } | null;
  const isBatch = endpoint.endsWith('/sets');
  const resultId = isBatch ? record?.generation_group_id : record?.id;
  if (typeof resultId !== 'string' || !resultId || (isBatch && !Array.isArray(record?.jobs))) {
    throw new Error('Generation response was incomplete; the original request ID has been retained.');
  }
  if (sessionStorage.getItem(storageKey) === requestId) sessionStorage.removeItem(storageKey);
  return result;
}
