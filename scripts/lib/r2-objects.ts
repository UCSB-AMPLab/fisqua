/**
 * Scripts — reading the objects of an R2 bucket
 *
 * This module deals with listing and reading an R2 bucket from the
 * operator's machine, with the two variables the storage commands take
 * (`CLOUDFLARE_API_TOKEN`, `CLOUDFLARE_ACCOUNT_ID`) and Cloudflare's own
 * API: `GET .../r2/buckets/{bucket}/objects`, 1,000 keys a page, and
 * `GET .../objects/{key}`, the address wrangler reads an object from. It
 * only reads. The token needs R2 read access.
 *
 * `withRetries` runs a request again after a passing failure: no answer,
 * a 429 or a 5xx. Any other failure is thrown at once, and so is the
 * last one once the waits are used up. Cloudflare allows a fixed number
 * of API requests in five minutes, so the waits here add up to more.
 *
 * @version v0.12.0
 */

export interface R2ObjectInfo {
  key: string;
  /** The object's etag, without quotes; for an object put whole, the MD5 of its bytes. */
  etag: string;
}

export interface R2Objects {
  /** The id of the Cloudflare account read. */
  account: string;
  /** Every object under a prefix; the whole bucket for an empty one. */
  list(bucket: string, prefix: string): Promise<R2ObjectInfo[]>;
  /** An object's bytes in pieces, or null when it does not exist. */
  read(bucket: string, key: string): Promise<AsyncIterable<Uint8Array> | null>;
}

export type Sleep = (ms: number) => Promise<void>;

const R2_WAITS_MS = [2_000, 30_000, 120_000, 180_000];

class HttpError extends Error {
  constructor(message: string, readonly status: number) {
    super(message);
  }
}

/** Runs a request, and again after a passing failure (module header). */
export async function withRetries<T>(run: () => Promise<T>, waits: number[], sleep: Sleep): Promise<T> {
  for (let i = 0; ; i += 1) {
    try {
      return await run();
    } catch (err) {
      const status = (err as { status?: unknown }).status;
      // `fetch` throws a TypeError when it gets no answer.
      const passing = typeof status === "number" ? status === 429 || status >= 500 : err instanceof TypeError;
      if (!passing || i >= waits.length) throw err;
      await sleep(waits[i]);
    }
  }
}

/** The client from the operator's shell, or null without its two variables. */
export function r2ObjectsFromEnv(env: NodeJS.ProcessEnv, fetchImpl: typeof fetch, sleep: Sleep): R2Objects | null {
  const { CLOUDFLARE_API_TOKEN: token, CLOUDFLARE_ACCOUNT_ID: account } = env;
  if (!token || !account) return null;
  const get = (bucket: string, path: string) =>
    withRetries(
      async () => {
        const res = await fetchImpl(`https://api.cloudflare.com/client/v4/accounts/${account}/r2/buckets/${bucket}/objects${path}`, {
          headers: { Authorization: `Bearer ${token}` },
        });
        if (!res.ok && res.status !== 404) throw new HttpError(`Reading the R2 bucket ${bucket} failed with ${res.status}`, res.status);
        return res;
      },
      R2_WAITS_MS,
      sleep,
    );
  return {
    account,
    async list(bucket, prefix) {
      const out: R2ObjectInfo[] = [];
      let cursor: string | null = null;
      do {
        const query = new URLSearchParams({ per_page: "1000", ...(prefix ? { prefix } : {}), ...(cursor ? { cursor } : {}) });
        const res: Response = await get(bucket, `?${query}`);
        if (res.status === 404) throw new Error(`The R2 bucket ${bucket} was not found`);
        const body = (await res.json()) as {
          result?: Array<{ key: string; etag: string }>;
          result_info?: { cursor?: string; is_truncated?: boolean };
        };
        if (!Array.isArray(body.result)) throw new Error(`The listing of the R2 bucket ${bucket} could not be read`);
        out.push(...body.result.map((o) => ({ key: o.key, etag: o.etag })));
        cursor = body.result_info?.cursor || null;
        // A listing cut short must never pass for a whole one; a full page that does not say whether it is the last may be cut short.
        if (!cursor && (body.result_info?.is_truncated ?? body.result.length >= 1000)) throw new Error(`The listing of the R2 bucket ${bucket} is incomplete`);
      } while (cursor);
      return out;
    },
    async read(bucket, key) {
      const res = await get(bucket, `/${key.split("/").map(encodeURIComponent).join("/")}`);
      if (res.status === 404) return null;
      if (!res.body) throw new Error(`The object ${key} came without content`);
      return res.body as unknown as AsyncIterable<Uint8Array>;
    },
  };
}

// @version v0.12.0
