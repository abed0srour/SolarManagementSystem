/*
 * Each payment carries an id that is kept until the server confirms it. If the
 * reply is lost and staff press the button again -- even after closing the
 * window or reloading -- the server sees the same id and records it once.
 */

/** Long enough for any retry, short enough that a later identical payment is a new one. */
const KEEP_MS = 30 * 60 * 1000;

// getRandomValues rather than randomUUID, which is missing over plain http on a local network.
const newId = () =>
  '10000000-1000-4000-8000-100000000000'.replace(/[018]/g, (c) =>
    (Number(c) ^ (crypto.getRandomValues(new Uint8Array(1))[0] & (15 >> (Number(c) / 4)))).toString(16),
  );

/** `target` names what the request is for, e.g. `order:<id>`. Also used for receiving goods. */
export async function sendOnce<T>(target: string, send: (requestId: string) => Promise<T>): Promise<T> {
  const key = `sms:pay:${target}`;
  const [savedId, savedAt] = (sessionStorage.getItem(key) ?? '').split('|');
  const requestId = savedId && Date.now() - Number(savedAt) < KEEP_MS ? savedId : newId();
  sessionStorage.setItem(key, `${requestId}|${Date.now()}`);
  try {
    const result = await send(requestId);
    sessionStorage.removeItem(key);
    return result;
  } catch (e) {
    // The server has something else under this id and has said so; the next press is a new payment.
    if ((e as { response?: { status?: number } }).response?.status === 409) sessionStorage.removeItem(key);
    throw e;
  }
}

export const payOnce = sendOnce;
