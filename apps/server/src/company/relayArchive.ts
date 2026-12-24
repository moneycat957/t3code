// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error -- Plain promise code over Node streams; CompanyRelay.ts turns its errors into RelayFailure.
/**
 * Company fork: the file a conversation relay travels in before it is encrypted. A gzip stream
 * of entries, each a 4-byte header length, a JSON header and the entry's bytes.
 *
 * @module relayArchive
 */
import * as NodeFS from "node:fs";
import * as NodeStream from "node:stream";
import * as NodeStreamPromises from "node:stream/promises";
import * as NodeZlib from "node:zlib";

const MAX_HEADER_BYTES = 64 * 1024;
const FORMAT = "t3-company-relay/1";

export interface ArchiveEntry {
  /** Forward slashes, relative to the archive. */
  readonly path: string;
  readonly data: Uint8Array;
  readonly executable?: boolean;
}

export class ArchiveTooLargeError extends Error {
  override readonly name = "ArchiveTooLargeError";
}

const encodeEntry = (header: object, data?: Uint8Array): ReadonlyArray<Uint8Array> => {
  const json = Buffer.from(JSON.stringify(header), "utf8");
  if (json.byteLength > MAX_HEADER_BYTES) throw new Error("文件名太长");
  const length = Buffer.alloc(4);
  length.writeUInt32BE(json.byteLength);
  return data === undefined || data.byteLength === 0 ? [length, json] : [length, json, data];
};

/** Writes the archive and returns its size; stops as soon as it outgrows `maxBytes`. */
export async function writeArchive(input: {
  readonly file: string;
  readonly entries: AsyncIterable<ArchiveEntry> | Iterable<ArchiveEntry>;
  readonly maxBytes: number;
  readonly signal?: AbortSignal | undefined;
}): Promise<number> {
  let written = 0;
  const source = async function* () {
    yield* encodeEntry({ format: FORMAT });
    for await (const entry of input.entries) {
      yield* encodeEntry(
        {
          path: entry.path,
          size: entry.data.byteLength,
          ...(entry.executable ? { executable: true } : {}),
        },
        entry.data,
      );
    }
    yield* encodeEntry({ end: true });
  };
  const limit = new NodeStream.Transform({
    transform(chunk: Buffer, _encoding, callback) {
      written += chunk.byteLength;
      if (written > input.maxBytes) callback(new ArchiveTooLargeError("打包后超过大小上限"));
      else callback(null, chunk);
    },
  });
  await NodeStreamPromises.pipeline(
    source,
    NodeZlib.createGzip(),
    limit,
    NodeFS.createWriteStream(input.file, { flags: "wx", mode: 0o600 }),
    input.signal === undefined ? {} : { signal: input.signal },
  );
  return written;
}

/** Reads entries in order. Limits guard against a small file that unpacks to a huge one. */
export async function readArchive(input: {
  readonly file: string;
  readonly maxEntries: number;
  readonly maxBytes: number;
  readonly onEntry: (entry: ArchiveEntry) => Promise<void>;
  readonly signal?: AbortSignal | undefined;
}): Promise<void> {
  const source = NodeFS.createReadStream(input.file);
  const gunzip = NodeZlib.createGunzip();
  source.on("error", (error) => gunzip.destroy(error));
  source.pipe(gunzip);
  const chunks = gunzip[Symbol.asyncIterator]() as AsyncIterator<Buffer>;
  let buffered: Array<Buffer> = [];
  let available = 0;
  const take = async (size: number): Promise<Buffer> => {
    while (available < size) {
      input.signal?.throwIfAborted();
      const next = await chunks.next();
      if (next.done) throw new Error("接力包不完整");
      buffered.push(next.value);
      available += next.value.byteLength;
    }
    const joined = buffered.length === 1 ? buffered[0]! : Buffer.concat(buffered);
    const rest = joined.subarray(size);
    buffered = rest.byteLength === 0 ? [] : [rest];
    available = rest.byteLength;
    return joined.subarray(0, size);
  };
  const header = async (): Promise<Record<string, unknown>> => {
    const length = (await take(4)).readUInt32BE();
    if (length > MAX_HEADER_BYTES) throw new Error("接力包格式不对");
    return JSON.parse((await take(length)).toString("utf8")) as Record<string, unknown>;
  };
  try {
    if ((await header()).format !== FORMAT) {
      throw new Error("这个接力包来自更新的版本，请先更新 T3 Code");
    }
    let total = 0;
    for (let count = 0; ; count++) {
      const entry = await header();
      if (entry.end === true) return;
      const { path, size } = entry;
      if (typeof path !== "string" || typeof size !== "number" || !(size >= 0)) {
        throw new Error("接力包格式不对");
      }
      total += size;
      if (count >= input.maxEntries || total > input.maxBytes) throw new Error("接力包内容太大");
      await input.onEntry({ path, data: await take(size), executable: entry.executable === true });
    }
  } finally {
    source.destroy();
    gunzip.destroy();
  }
}
