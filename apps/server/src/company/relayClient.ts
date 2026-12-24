// oxlint-disable effecttsgo/global-fetch, effecttsgo/extends-native-error, effecttsgo/node-builtin-import -- Plain promise code that uploads and downloads large blocks with an AbortSignal.
/**
 * Company fork: talks to the relay endpoints of the company server (company/usage-server).
 *
 * @module relayClient
 */
import * as NodeTimersPromises from "node:timers/promises";

import { newNonce, verifySignedAnswer } from "./relayCrypto.ts";

const REQUEST_TIMEOUT_MS = 20_000;
/** One block. Packages from before 0.1.1701 have blocks of 4 MB, newer ones of at most 256 KB. */
const CHUNK_TIMEOUT_MS = 180_000;
const CHUNK_ATTEMPTS = 8;
const MAX_RETRY_DELAY_MS = 15_000;
const MAX_PARALLEL_BLOCKS = 4;
const FAST_BLOCK_MS = 3_000;
const SLOW_BLOCK_MS = 15_000;
/** Answers to a stalled or crowded connection, not to a wrong request. */
const PASSING_STATUSES = new Set([408, 429]);

export interface RelayConnection {
  readonly serverUrl: string;
  readonly deviceToken: string;
  /** Verifies the server's signed answers. */
  readonly serverKey: string;
}

export class RelayServerError extends Error {
  override readonly name = "RelayServerError";
  readonly status: number;
  readonly code: string;
  constructor(status: number, code: string, message: string, options?: ErrorOptions) {
    super(message, options);
    this.status = status;
    this.code = code;
  }
}

async function request(
  connection: RelayConnection,
  path: string,
  init: RequestInit,
  timeoutMs: number,
  signal: AbortSignal | undefined,
): Promise<Response> {
  const timeout = AbortSignal.timeout(timeoutMs);
  let response: Response;
  try {
    response = await fetch(`${connection.serverUrl}/api/v1/relay${path}`, {
      ...init,
      headers: { ...init.headers, authorization: `Bearer ${connection.deviceToken}` },
      signal: signal === undefined ? timeout : AbortSignal.any([signal, timeout]),
      redirect: "error",
    });
  } catch (cause) {
    signal?.throwIfAborted();
    throw new RelayServerError(0, "offline", "连不上公司服务器，请检查网络后重试", { cause });
  }
  if (response.ok) return response;
  const body = (await response.json().catch(() => ({}))) as Record<string, unknown>;
  throw new RelayServerError(
    response.status,
    typeof body.error === "string" ? body.error : "unknown",
    // An older server answers these paths with its generic 404.
    typeof body.message === "string" && body.message !== "没有这个地址"
      ? body.message
      : `公司服务器出错（${response.status}）`,
  );
}

export async function getSigned(
  connection: RelayConnection,
  kind: "me" | "receivers" | "inbox",
  signal?: AbortSignal,
): Promise<Record<string, unknown>> {
  const nonce = newNonce();
  const response = await request(
    connection,
    `/${kind}?nonce=${nonce}`,
    {},
    REQUEST_TIMEOUT_MS,
    signal,
  );
  const body = (await response.json()) as Record<string, unknown>;
  return verifySignedAnswer({
    payload: String(body.payload),
    signature: String(body.signature),
    kind,
    nonce,
    serverKey: connection.serverKey,
  }) as Record<string, unknown>;
}

export async function post(
  connection: RelayConnection,
  path: string,
  body: object,
  signal?: AbortSignal,
): Promise<void> {
  const init = {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify(body),
  };
  await (await request(connection, path, init, REQUEST_TIMEOUT_MS, signal)).arrayBuffer();
}

/** Retries a block when the connection drops or the server is briefly unavailable. */
async function withRetries<A>(signal: AbortSignal | undefined, run: () => Promise<A>): Promise<A> {
  for (let attempt = 1; ; attempt++) {
    try {
      return await run();
    } catch (error) {
      signal?.throwIfAborted();
      const lasting =
        error instanceof RelayServerError &&
        error.status >= 400 &&
        error.status < 500 &&
        !PASSING_STATUSES.has(error.status);
      if (lasting || attempt === CHUNK_ATTEMPTS) throw error;
      const delay = Math.min(1_000 * 2 ** attempt, MAX_RETRY_DELAY_MS);
      await NodeTimersPromises.setTimeout(delay, undefined, { signal });
    }
  }
}

/**
 * Runs `transfer` for every block. One at a time until blocks move quickly, so that a slow uplink is
 * not split between several blocks that then all time out.
 */
export async function eachBlock(input: {
  readonly count: number;
  readonly transfer: (index: number, signal: AbortSignal) => Promise<void>;
  readonly onProgress: (done: number) => void;
  readonly signal: AbortSignal;
}): Promise<void> {
  const stop = new AbortController();
  const signal = AbortSignal.any([input.signal, stop.signal]);
  const running = new Set<Promise<void>>();
  let next = 0;
  let done = 0;
  let parallel = 1;
  const run = async (index: number) => {
    const startedAt = performance.now();
    await input.transfer(index, signal);
    const took = performance.now() - startedAt;
    if (took < FAST_BLOCK_MS) parallel = Math.min(parallel + 1, MAX_PARALLEL_BLOCKS);
    else if (took > SLOW_BLOCK_MS) parallel = 1;
    done += 1;
    input.onProgress(done);
  };
  try {
    while (done < input.count) {
      input.signal.throwIfAborted();
      while (running.size < parallel && next < input.count) {
        const block: Promise<void> = run(next).finally(() => running.delete(block));
        running.add(block);
        next += 1;
      }
      await Promise.race(running);
    }
  } catch (error) {
    stop.abort();
    await Promise.allSettled(running);
    throw error;
  }
}

export const putChunk = (
  connection: RelayConnection,
  packageId: string,
  index: number,
  data: Uint8Array<ArrayBuffer>,
  signal?: AbortSignal,
): Promise<void> =>
  withRetries(signal, async () => {
    const init = {
      method: "POST",
      headers: { "content-type": "application/octet-stream" },
      body: data,
    };
    const path = `/packages/${packageId}/chunks/${index}`;
    await (await request(connection, path, init, CHUNK_TIMEOUT_MS, signal)).arrayBuffer();
  });

/** Repeating this is harmless: the server answers a finished upload the same way again. */
export const completeUpload = (
  connection: RelayConnection,
  packageId: string,
  signal?: AbortSignal,
): Promise<void> =>
  withRetries(signal, () => post(connection, `/packages/${packageId}/complete`, {}, signal));

export const getChunk = (
  connection: RelayConnection,
  packageId: string,
  index: number,
  signal?: AbortSignal,
): Promise<Uint8Array> =>
  withRetries(signal, async () => {
    const path = `/packages/${packageId}/chunks/${index}`;
    const response = await request(connection, path, {}, CHUNK_TIMEOUT_MS, signal);
    return new Uint8Array(await response.arrayBuffer());
  });
