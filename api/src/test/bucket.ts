/** An in-memory stand-in for the parts of R2 the API uses. */

interface Stored {
  bytes: Uint8Array;
  httpMetadata?: Record<string, string>;
  customMetadata?: Record<string, string>;
}

/** `pageSize` is small so that callers which ignore list pages fail. */
export function createFakeBucket(pageSize = 2): R2Bucket & { keys(): string[] } {
  const objects = new Map<string, Stored>();
  const keys = () => [...objects.keys()].sort();

  const bucket = {
    keys,
    async put(key: string, value: BodyInit, options: Omit<Stored, "bytes"> = {}) {
      const bytes = new Uint8Array(await new Response(value).arrayBuffer());
      objects.set(key, { ...options, bytes });
      return { key };
    },
    async get(key: string) {
      const found = objects.get(key);
      if (!found) return null;
      return {
        key,
        body: new Response(found.bytes as BodyInit).body,
        arrayBuffer: async () => found.bytes.slice().buffer,
        httpMetadata: found.httpMetadata,
        customMetadata: found.customMetadata,
      };
    },
    async delete(key: string | string[]) {
      for (const k of Array.isArray(key) ? key : [key]) objects.delete(k);
    },
    async list({ prefix = "", cursor }: { prefix?: string; cursor?: string } = {}) {
      // The cursor is the last key returned, so deleting while paging is safe.
      const rest = keys().filter((k) => k.startsWith(prefix) && (!cursor || k > cursor));
      const page = rest.slice(0, pageSize);
      const truncated = rest.length > page.length;
      return {
        objects: page.map((key) => ({ key })),
        truncated,
        ...(truncated ? { cursor: page[page.length - 1] } : {}),
      };
    },
  };
  return bucket as unknown as R2Bucket & { keys(): string[] };
}
