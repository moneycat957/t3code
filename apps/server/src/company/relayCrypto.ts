/**
 * Company fork: encryption for conversation relays. The company server is plain HTTP, so a
 * package is sealed on the sender's machine and only the receiving machines can open it.
 *
 * One random AES-256-GCM key per package seals its header and chunks. That key is wrapped once
 * per receiving machine with X25519 + HKDF. The server signs what it answers with Ed25519, so
 * nobody on the way can swap a receiver's public key or plant a package.
 *
 * @module relayCrypto
 */
import * as NodeCrypto from "node:crypto";

/** Checks the company server's signature. Its private half is only in that server's .env. */
export const COMPANY_RELAY_SERVER_KEY = "V4mtl8HXsC29kIsS5qYGjB4F/arFMV7EdLvSzGHpwpQ=";

const CONTEXT = "t3-company-relay/1";
const IV_BYTES = 12;
const TAG_BYTES = 16;
const RAW_KEY_BYTES = 32;
/** What sealing adds to a chunk. */
export const SEAL_OVERHEAD_BYTES = IV_BYTES + TAG_BYTES;

// The fixed DER prefixes of a raw 32-byte public key.
const X25519_SPKI_PREFIX = Buffer.from("302a300506032b656e032100", "hex");
const ED25519_SPKI_PREFIX = Buffer.from("302a300506032b6570032100", "hex");

const publicKeyFromRaw = (prefix: Buffer, raw: Uint8Array) => {
  if (raw.byteLength !== RAW_KEY_BYTES) throw new Error("公钥长度不对");
  return NodeCrypto.createPublicKey({
    key: Buffer.concat([prefix, raw]),
    format: "der",
    type: "spki",
  });
};

const rawPublicKey = (key: NodeCrypto.KeyObject) =>
  key.export({ format: "der", type: "spki" }).subarray(-RAW_KEY_BYTES);

export interface RelayKeyPair {
  readonly publicKey: string;
  readonly privateKey: string;
}

export function createRelayKeyPair(): RelayKeyPair {
  const pair = NodeCrypto.generateKeyPairSync("x25519");
  return {
    publicKey: rawPublicKey(pair.publicKey).toString("base64"),
    privateKey: pair.privateKey.export({ format: "der", type: "pkcs8" }).toString("base64"),
  };
}

/** The same grouping the admin page shows, so the two can be compared by eye. */
export function relayFingerprint(publicKey: string): string {
  const digest = NodeCrypto.createHash("sha256")
    .update(Buffer.from(publicKey, "base64"))
    .digest("hex")
    .slice(0, 16)
    .toUpperCase();
  return digest.match(/.{4}/g)!.join("-");
}

export const newRelayId = () => NodeCrypto.randomBytes(16).toString("hex");
export const newNonce = () => NodeCrypto.randomBytes(18).toString("base64url");
export const newContentKey = (): Buffer => NodeCrypto.randomBytes(32);

const wrappingKey = (
  secret: Buffer,
  ephemeral: Uint8Array,
  receiver: Uint8Array,
  packageId: string,
) =>
  Buffer.from(
    NodeCrypto.hkdfSync(
      "sha256",
      secret,
      Buffer.concat([ephemeral, receiver]),
      `${CONTEXT}\nwrap\n${packageId}`,
      32,
    ),
  );

/** `context` binds the sealed bytes to their place, so pieces cannot be swapped or reordered. */
export function seal(key: Uint8Array, context: string, plain: Uint8Array): Buffer {
  const iv = NodeCrypto.randomBytes(IV_BYTES);
  const cipher = NodeCrypto.createCipheriv("aes-256-gcm", key, iv);
  cipher.setAAD(Buffer.from(`${CONTEXT}\n${context}`));
  const body = Buffer.concat([cipher.update(plain), cipher.final()]);
  return Buffer.concat([iv, body, cipher.getAuthTag()]);
}

export function open(key: Uint8Array, context: string, sealed: Uint8Array): Buffer {
  if (sealed.byteLength < SEAL_OVERHEAD_BYTES) throw new Error("密文不完整");
  const bytes = Buffer.from(sealed.buffer, sealed.byteOffset, sealed.byteLength);
  const decipher = NodeCrypto.createDecipheriv("aes-256-gcm", key, bytes.subarray(0, IV_BYTES), {
    authTagLength: TAG_BYTES,
  });
  decipher.setAAD(Buffer.from(`${CONTEXT}\n${context}`));
  decipher.setAuthTag(bytes.subarray(-TAG_BYTES));
  return Buffer.concat([
    decipher.update(bytes.subarray(IV_BYTES, bytes.byteLength - TAG_BYTES)),
    decipher.final(),
  ]);
}

export const headerContext = (packageId: string) => `${packageId}\nheader`;
export const chunkContext = (packageId: string, index: number, count: number) =>
  `${packageId}\nchunk\n${index}/${count}`;

export function wrapContentKey(
  contentKey: Uint8Array,
  receiverPublicKey: string,
  packageId: string,
): string {
  const receiver = Buffer.from(receiverPublicKey, "base64");
  const ephemeral = NodeCrypto.generateKeyPairSync("x25519");
  const ephemeralRaw = rawPublicKey(ephemeral.publicKey);
  const secret = NodeCrypto.diffieHellman({
    privateKey: ephemeral.privateKey,
    publicKey: publicKeyFromRaw(X25519_SPKI_PREFIX, receiver),
  });
  const key = wrappingKey(secret, ephemeralRaw, receiver, packageId);
  return Buffer.concat([ephemeralRaw, seal(key, `${packageId}\nkey`, contentKey)]).toString(
    "base64",
  );
}

export function unwrapContentKey(wrapped: string, pair: RelayKeyPair, packageId: string): Buffer {
  const bytes = Buffer.from(wrapped, "base64");
  const ephemeralRaw = bytes.subarray(0, RAW_KEY_BYTES);
  const secret = NodeCrypto.diffieHellman({
    privateKey: NodeCrypto.createPrivateKey({
      key: Buffer.from(pair.privateKey, "base64"),
      format: "der",
      type: "pkcs8",
    }),
    publicKey: publicKeyFromRaw(X25519_SPKI_PREFIX, ephemeralRaw),
  });
  const key = wrappingKey(
    secret,
    ephemeralRaw,
    Buffer.from(pair.publicKey, "base64"),
    packageId,
  );
  return open(key, `${packageId}\nkey`, bytes.subarray(RAW_KEY_BYTES));
}

/** The data of a signed answer, or an error when it is not this server's answer to this question. */
export function verifySignedAnswer(input: {
  readonly payload: string;
  readonly signature: string;
  readonly kind: string;
  readonly nonce: string;
  readonly serverKey: string;
}): unknown {
  const valid = NodeCrypto.verify(
    null,
    Buffer.from(input.payload, "utf8"),
    publicKeyFromRaw(ED25519_SPKI_PREFIX, Buffer.from(input.serverKey, "base64")),
    Buffer.from(input.signature, "base64"),
  );
  const answer = valid ? (JSON.parse(input.payload) as Record<string, unknown>) : undefined;
  if (answer?.kind !== input.kind || answer.nonce !== input.nonce) {
    throw new Error("服务器的回答没有通过签名核对，可能被人改过，已停止");
  }
  return answer.data;
}
