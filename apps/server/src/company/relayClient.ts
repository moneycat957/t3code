// oxlint-disable effecttsgo/global-fetch, effecttsgo/global-timers, effecttsgo/extends-native-error -- Plain promise code that uploads and downloads large blocks with an AbortSignal.
/**
 * Company fork: talks to the relay endpoints of the company server (company/usage-server).
 *
 * @module relayClient
 */
import { newNonce, verifySignedAnswer } from "./relayCrypto.ts";

const REQUEST_TIMEOUT_MS = 20_000;
/** A 4 MB block on a slow office uplink. */
const CHUNK_TIMEOUT_MS = 180_000;
const CHUNK_ATTEMPTS = 4;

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
        error instanceof RelayServerError && error.status >= 400 && error.status < 500;
      if (lasting || attempt === CHUNK_ATTEMPTS) throw error;
      await new Promise((resolve) => setTimeout(resolve, 1_000 * 2 ** attempt));
    }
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
