// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error -- Plain promise code over many files; CompanyRelay.ts turns its errors into RelayFailure.
/**
 * Company fork: builds, uploads, downloads and unpacks relay packages. Plain promise code over
 * files on disk; CompanyRelay.ts reads threads for it and creates the restored ones.
 *
 * @module relayPackage
 */
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import {
  ArchiveTooLargeError,
  readArchive,
  writeArchive,
  type ArchiveEntry,
} from "./relayArchive.ts";
import * as RelayClient from "./relayClient.ts";
import * as RelayCrypto from "./relayCrypto.ts";
import {
  ATTACHMENTS_FOLDER,
  CONVERSATION_FILE,
  OPERATIONS_FILE,
  type RelayFolder,
  type RelayHeader,
  type RelayManifest,
} from "./relayDocs.ts";
import {
  isSafeRelativePath,
  MAX_FILE_BYTES,
  MAX_GIT_BUNDLE_BYTES,
  MAX_PROJECT_BYTES,
  MAX_PROJECT_FILES,
  type RelayFile,
} from "./relayFiles.ts";

const MB = 1024 * 1024;
export const MAX_PACKAGE_BYTES = 100 * MB;
const CHUNK_BYTES = 4 * MB;
const MANIFEST = "manifest.json";

/** An expected refusal; its message is shown as it is. */
export class RelayError extends Error {
  override readonly name = "RelayError";
}

export interface RelayReceiver {
  readonly deviceId: number;
  readonly name: string;
  readonly deviceName: string;
  readonly publicKey: string;
}

/** The step a job is in and how far it got, from 0 to 1 when that is known. */
export type ReportStep = (step: string, progress?: number) => void;

export interface PackedThread {
  readonly conversationMarkdown: string;
  readonly operationsMarkdown: string;
  readonly attachments: ReadonlyArray<{ readonly file: string; readonly path: string }>;
}
export interface PackedFolder {
  readonly root: string;
  readonly files: ReadonlyArray<RelayFile>;
  /** Null when the Git history stays behind. */
  readonly bundlePath: string | null;
}

const text = (value: string) => Buffer.from(value, "utf8");

async function* packageEntries(input: {
  readonly manifest: RelayManifest;
  readonly threads: ReadonlyArray<PackedThread>;
  readonly folders: ReadonlyArray<PackedFolder>;
  readonly report: ReportStep;
}): AsyncGenerator<ArchiveEntry> {
  yield { path: MANIFEST, data: text(JSON.stringify(input.manifest)) };
  for (const [index, thread] of input.threads.entries()) {
    yield {
      path: `threads/${index}/${CONVERSATION_FILE}`,
      data: text(thread.conversationMarkdown),
    };
    yield { path: `threads/${index}/${OPERATIONS_FILE}`, data: text(thread.operationsMarkdown) };
    for (const attachment of thread.attachments) {
      yield {
        path: `threads/${index}/${ATTACHMENTS_FOLDER}/${attachment.file}`,
        data: await NodeFSP.readFile(attachment.path),
      };
    }
  }
  const total = input.folders.reduce((sum, folder) => sum + folder.files.length, 0);
  let done = 0;
  for (const [index, folder] of input.folders.entries()) {
    if (folder.bundlePath !== null) {
      yield {
        path: `folders/${index}/git.bundle`,
        data: await NodeFSP.readFile(folder.bundlePath),
      };
    }
    for (const file of folder.files) {
      // A file deleted since the scan is no longer part of the project.
      const data = await NodeFSP.readFile(NodePath.join(folder.root, file.path)).catch(
        () => undefined,
      );
      if (++done % 50 === 0) input.report("正在打包项目文件", done / total);
      if (data === undefined || data.byteLength > MAX_FILE_BYTES) continue;
      yield { path: `folders/${index}/files/${file.path}`, data, executable: file.executable };
    }
  }
}

export const relayHeader = (manifest: RelayManifest): RelayHeader => ({
  version: 1,
  note: manifest.note,
  folders: manifest.folders.map(({ title, fileCount, missing }) => ({ title, fileCount, missing })),
  threads: manifest.threads.map((thread) => ({
    title: thread.title,
    messages: thread.messages.length,
  })),
});

/** Packs, encrypts and uploads. Nothing is left on the server when it fails or is cancelled. */
export async function sendPackage(input: {
  readonly connection: RelayClient.RelayConnection;
  readonly receivers: ReadonlyArray<RelayReceiver>;
  readonly manifest: RelayManifest;
  readonly threads: ReadonlyArray<PackedThread>;
  readonly folders: ReadonlyArray<PackedFolder>;
  readonly tempDir: string;
  readonly report: ReportStep;
  readonly signal: AbortSignal;
}): Promise<{ readonly packageId: string; readonly sizeBytes: number }> {
  const { connection, report, signal } = input;
  const packageId = RelayCrypto.newRelayId();
  const contentKey = RelayCrypto.newContentKey();
  const file = NodePath.join(input.tempDir, "package.bin");
  report("正在打包");
  const size = await writeArchive({
    file,
    entries: packageEntries(input),
    maxBytes: MAX_PACKAGE_BYTES,
    signal,
  }).catch((error: unknown) => {
    if (!(error instanceof ArchiveTooLargeError)) throw error;
    throw new RelayError(
      `压缩后仍超过 ${MAX_PACKAGE_BYTES / MB} MB，发不了。请去掉「带上项目文件」再发，或一次少选几个对话。`,
      { cause: error },
    );
  });
  const chunkCount = Math.ceil(size / CHUNK_BYTES);
  report("正在加密上传", 0);
  await RelayClient.post(
    connection,
    "/packages",
    {
      id: packageId,
      sealedHeader: RelayCrypto.seal(
        contentKey,
        RelayCrypto.headerContext(packageId),
        text(JSON.stringify(relayHeader(input.manifest))),
      ).toString("base64"),
      keys: input.receivers.map((receiver) => ({
        deviceId: receiver.deviceId,
        wrappedKey: RelayCrypto.wrapContentKey(contentKey, receiver.publicKey, packageId),
      })),
      sizeBytes: size + chunkCount * RelayCrypto.SEAL_OVERHEAD_BYTES,
      chunkCount,
    },
    signal,
  );
  try {
    const handle = await NodeFSP.open(file, "r");
    try {
      for (let index = 0; index < chunkCount; index++) {
        signal.throwIfAborted();
        const plain = Buffer.alloc(Math.min(CHUNK_BYTES, size - index * CHUNK_BYTES));
        await handle.read(plain, 0, plain.byteLength, index * CHUNK_BYTES);
        const sealed = RelayCrypto.seal(
          contentKey,
          RelayCrypto.chunkContext(packageId, index, chunkCount),
          plain,
        );
        await RelayClient.putChunk(connection, packageId, index, new Uint8Array(sealed), signal);
        report("正在加密上传", (index + 1) / chunkCount);
      }
    } finally {
      await handle.close();
    }
    await RelayClient.post(connection, `/packages/${packageId}/complete`, {}, signal);
  } catch (error) {
    // The server also drops unfinished uploads after a day.
    await RelayClient.post(connection, `/packages/${packageId}/abort`, {}).catch(() => undefined);
    throw error;
  }
  return { packageId, sizeBytes: size };
}

export interface InboxPackage {
  readonly id: string;
  readonly sender: string;
  readonly senderDevice: string;
  readonly createdAt: string;
  readonly expiresAt: number;
  readonly sizeBytes: number;
  readonly chunkCount: number;
  readonly sealedHeader: string;
  readonly wrappedKey: string;
  readonly restoredAt: string | null;
}

export function openHeader(entry: InboxPackage, pair: RelayCrypto.RelayKeyPair) {
  const contentKey = RelayCrypto.unwrapContentKey(entry.wrappedKey, pair, entry.id);
  const header = JSON.parse(
    RelayCrypto.open(
      contentKey,
      RelayCrypto.headerContext(entry.id),
      Buffer.from(entry.sealedHeader, "base64"),
    ).toString("utf8"),
  ) as RelayHeader;
  return { contentKey, header };
}

export interface UnpackedPackage {
  readonly manifest: RelayManifest;
  /** Files this machine cannot store under their name, per folder. */
  readonly refused: ReadonlyArray<ReadonlyArray<string>>;
}

export const unpackedThreadDir = (dir: string, index: number) =>
  NodePath.join(dir, "threads", String(index));
export const unpackedFilesDir = (dir: string, index: number) =>
  NodePath.join(dir, "folders", String(index), "files");
export const unpackedBundle = (dir: string, index: number) =>
  NodePath.join(dir, "folders", String(index), "git.bundle");

/** Downloads, decrypts and unpacks below `dir`, a new folder of its own. */
export async function receivePackage(input: {
  readonly connection: RelayClient.RelayConnection;
  readonly entry: InboxPackage;
  readonly pair: RelayCrypto.RelayKeyPair;
  readonly dir: string;
  readonly platform: NodeJS.Platform;
  readonly report: ReportStep;
  readonly signal: AbortSignal;
}): Promise<UnpackedPackage> {
  const { connection, dir, entry, report, signal } = input;
  const { contentKey } = openHeader(entry, input.pair);
  const file = NodePath.join(dir, "package.bin");
  const handle = await NodeFSP.open(file, "wx", 0o600);
  try {
    for (let index = 0; index < entry.chunkCount; index++) {
      report("正在下载", index / entry.chunkCount);
      const sealed = await RelayClient.getChunk(connection, entry.id, index, signal);
      const context = RelayCrypto.chunkContext(entry.id, index, entry.chunkCount);
      await handle.write(RelayCrypto.open(contentKey, context, sealed));
    }
  } finally {
    await handle.close();
  }
  report("正在解开");
  let manifest: RelayManifest | undefined;
  const refused: Array<Array<string>> = [];
  await readArchive({
    file,
    maxEntries: MAX_PROJECT_FILES + 10_000,
    maxBytes: MAX_PROJECT_BYTES + MAX_GIT_BUNDLE_BYTES + MAX_PACKAGE_BYTES * 2,
    signal,
    onEntry: async ({ path, data, executable }) => {
      if (manifest === undefined) {
        if (path !== MANIFEST) throw new RelayError("接力包格式不对");
        manifest = JSON.parse(data.toString()) as RelayManifest;
        if (manifest.version !== 1) {
          throw new RelayError("这个接力包来自更新的版本，请先更新 T3 Code");
        }
        return;
      }
      const project = /^folders\/(\d+)\/files\/(.+)$/s.exec(path);
      if (!isSafeRelativePath(path, input.platform)) {
        // Mac allows names Windows does not. Anything else unsafe is no honest package.
        if (project === null || !isSafeRelativePath(path, "darwin")) {
          throw new RelayError("接力包里有不安全的文件路径，已停止");
        }
        (refused[Number(project[1])] ??= []).push(project[2]!);
        return;
      }
      const target = NodePath.join(dir, path);
      await NodeFSP.mkdir(NodePath.dirname(target), { recursive: true });
      // "wx": two entries that only differ by case must not overwrite each other.
      try {
        await NodeFSP.writeFile(target, data, { flag: "wx", mode: executable ? 0o755 : 0o644 });
      } catch (error) {
        if (project === null || (error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
        (refused[Number(project[1])] ??= []).push(project[2]!);
      }
    },
  });
  await NodeFSP.rm(file, { force: true });
  if (manifest === undefined) throw new RelayError("接力包是空的");
  return { manifest, refused: Array.from(manifest.folders, (_, index) => refused[index] ?? []) };
}

/** Claims a new folder below `root`; an existing one is never reused. */
export async function claimFolder(root: string, name: string): Promise<string> {
  await NodeFSP.mkdir(root, { recursive: true });
  for (let attempt = 1; ; attempt++) {
    const folder = NodePath.join(root, attempt === 1 ? name : `${name}-${attempt}`);
    try {
      await NodeFSP.mkdir(folder);
      return folder;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST" || attempt > 100) throw error;
    }
  }
}

/** Moves everything in `from` into `to`. Copies when the two are on different drives. */
export async function moveContents(from: string, to: string): Promise<void> {
  const names = await NodeFSP.readdir(from).catch(() => []);
  for (const name of names) {
    const source = NodePath.join(from, name);
    const target = NodePath.join(to, name);
    await NodeFSP.rename(source, target).catch(() =>
      // A virus scanner can also hold a new folder open for a moment, which fails the rename.
      NodeFSP.cp(source, target, { recursive: true, errorOnExist: true, force: false }),
    );
  }
}

export const folderBaseName = (folder: Pick<RelayFolder, "sourcePath" | "title">) =>
  folder.sourcePath.split(/[\\/]/).findLast((segment) => segment !== "") ?? folder.title;
