/**
 * Company fork: conversation relay ("对话接力"), which sends threads and their project files to the
 * machines the admin chose. HTTP routes instead of WebSocket methods keep upstream's contracts as is.
 */
import {
  AuthOrchestrationOperateScope,
  CommandId,
  EnvironmentId,
  EventId,
  isProviderAvailable,
  ModelSelection,
  ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES,
  type ChatAttachment,
  type OrchestrationV2DomainEvent,
  ProjectId,
  type ServerProvider,
  ThreadId,
} from "@t3tools/contracts";
import * as HostProcess from "@t3tools/shared/HostProcess";
import { resolveProjectSettings } from "@t3tools/shared/projectSettings";
import * as Cause from "effect/Cause";
import * as DateTime from "effect/DateTime";
import * as Effect from "effect/Effect";
import * as Exit from "effect/Exit";
import * as Fiber from "effect/Fiber";
import * as FileSystem from "effect/FileSystem";
import * as Option from "effect/Option";
import * as Path from "effect/Path";
import * as Schema from "effect/Schema";
import * as Semaphore from "effect/Semaphore";
import {
  HttpRouter,
  HttpServerRequest,
  HttpServerRespondable,
  HttpServerResponse,
} from "effect/http";

import {
  attachmentFileExtension,
  createAttachmentId,
  resolveAttachmentPath,
} from "../attachmentStore.ts";
import * as EnvironmentAuth from "../auth/EnvironmentAuth.ts";
import {
  failEnvironmentAuthInvalid,
  failEnvironmentInternal,
  failEnvironmentScopeRequired,
} from "../auth/http.ts";
import * as ServerConfig from "../config.ts";
import * as ServerEnvironment from "../environment/ServerEnvironment.ts";
import * as EventSink from "../orchestration-v2/EventSink.ts";
import * as ImportedHistory from "../orchestration-v2/importedHistory.ts";
import * as ThreadImportService from "../orchestration-v2/ThreadImportService.ts";
import * as ThreadManagement from "../orchestration-v2/ThreadManagementService.ts";
import * as ManagedProjectFolders from "../project/ManagedProjectFolders.ts";
import * as ProjectService from "../project/ProjectService.ts";
import * as ProviderRegistry from "../provider/ProviderRegistry.ts";
import * as ServerSettings from "../serverSettings.ts";
import { DEFAULT_COMPANY_SERVER_URL, parseActivation } from "./CompanyUsage.ts";
import * as RelayClient from "./relayClient.ts";
import * as RelayCrypto from "./relayCrypto.ts";
import * as RelayDocs from "./relayDocs.ts";
import * as RelayFiles from "./relayFiles.ts";
import * as RelayPackage from "./relayPackage.ts";

const PREFIX = "/api/company/relay";
/** The prefix ThreadImportService gives the ids of the messages it writes. */
const IMPORT_PREFIX = "thread-import:v1";
const MAX_THREADS = 20;
const MAX_KEPT_JOBS = 20;

class RelayFailure extends Schema.TaggedError<RelayFailure>()("RelayFailure", {
  message: Schema.String,
  cause: Schema.optional(Schema.Defect()),
}) {}

interface Job {
  readonly id: string;
  /** The threads being sent; null for a restore. */
  readonly sends: ReadonlyArray<ThreadId> | null;
  state: "running" | "done" | "failed";
  step: string;
  progress: number | null;
  error: string | null;
  result: unknown;
  fiber: Fiber.Fiber<unknown, RelayFailure> | undefined;
}

const attempt = <A>(run: (signal: AbortSignal) => Promise<A>) =>
  Effect.tryPromise({
    try: run,
    catch: (cause) =>
      new RelayFailure({ message: cause instanceof Error ? cause.message : String(cause), cause }),
  });

const failWith = (message: string) => (cause: unknown) => new RelayFailure({ message, cause });

const ThreadsInput = Schema.Struct({
  threadIds: Schema.Array(ThreadId).check(Schema.isMinLength(1), Schema.isMaxLength(MAX_THREADS)),
});
const SendInput = Schema.Struct({
  ...ThreadsInput.fields,
  includeFiles: Schema.Boolean,
  note: Schema.String.check(Schema.isMaxLength(2_000)),
});
const PackageInput = Schema.Struct({
  packageId: Schema.String.check(Schema.isPattern(/^[0-9a-f]{32}$/)),
});
const JobInput = Schema.Struct({ jobId: Schema.String });

const decodeModelSelection = Schema.decodeUnknownOption(ModelSelection);

const KeyFile = Schema.fromJsonString(
  Schema.Struct({ publicKey: Schema.String, privateKey: Schema.String }),
);
const decodeKeyFile = Schema.decodeEffect(KeyFile);
const encodeKeyFile = Schema.encodeEffect(KeyFile);

const isUsable = (provider: ServerProvider) =>
  provider.enabled &&
  provider.installed &&
  isProviderAvailable(provider) &&
  provider.auth.status !== "unauthenticated";

/** The sender's model when this machine offers it too, else this machine's own default. */
export function chooseModel(input: {
  readonly sent: unknown;
  readonly fallback: ModelSelection | null;
  readonly providers: ReadonlyArray<ServerProvider>;
}): ModelSelection | undefined {
  const sent = Option.getOrUndefined(decodeModelSelection(input.sent));
  const offers = (selection: ModelSelection | undefined | null) =>
    selection !== undefined &&
    selection !== null &&
    input.providers.some(
      (provider) =>
        provider.instanceId === selection.instanceId &&
        isUsable(provider) &&
        provider.models.some((model) => model.slug === selection.model),
    );
  if (sent !== undefined && offers(sent)) return sent;
  if (input.fallback !== null && offers(input.fallback)) return input.fallback;
  // The same AI with another model comes closest to what the sender used.
  const usable = input.providers.filter((entry) => isUsable(entry) && entry.models.length > 0);
  const provider = usable.find((entry) => entry.instanceId === sent?.instanceId) ?? usable[0];
  const model = provider?.models.find((entry) => entry.isDefault) ?? provider?.models[0];
  if (provider !== undefined && model !== undefined) {
    return { instanceId: provider.instanceId, model: model.slug };
  }
  // Nothing is signed in here yet. The thread still opens; the person picks an AI in it.
  return input.fallback ?? sent;
}

export const layer = HttpRouter.use((router) =>
  Effect.gen(function* () {
    const config = yield* ServerConfig.ServerConfig;
    const fs = yield* FileSystem.FileSystem;
    const path = yield* Path.Path;
    const threads = yield* ThreadManagement.ThreadManagementService;
    const projects = yield* ProjectService.ProjectService;
    const managedFolders = yield* ManagedProjectFolders.ManagedProjectFolders;
    const imports = yield* ThreadImportService.ThreadImportService;
    const events = yield* EventSink.EventSinkV2;
    const providers = yield* ProviderRegistry.ProviderRegistry;
    const settings = yield* ServerSettings.ServerSettingsService;
    const environment = yield* ServerEnvironment.ServerEnvironment;
    const homeDir = yield* HostProcess.HomeDirectory;
    const platform = yield* HostProcess.Platform;
    const hostEnv = yield* HostProcess.Environment;
    const scope = yield* Effect.scope;

    const companyDir = path.join(config.baseDir, "company");
    const keyPath = path.join(companyDir, "relay-key.json");
    const tempRoot = path.join(companyDir, "relay-tmp");
    /** Next to T3 Code's own folder, so in the person's home: a short path they can find. */
    const restoreRoot = path.join(path.dirname(path.resolve(config.baseDir)), "t3-relay");
    // Tests run against their own company server, which signs with its own key.
    const serverKey =
      hostEnv.T3_COMPANY_RELAY_SERVER_KEY?.trim() || RelayCrypto.COMPANY_RELAY_SERVER_KEY;

    // Packages a crash or a closed app left half-way.
    yield* fs.remove(tempRoot, { recursive: true, force: true }).pipe(Effect.ignore);

    const connection = fs.readFileString(path.join(companyDir, "activation.json")).pipe(
      Effect.map((raw) => parseActivation(raw, DEFAULT_COMPANY_SERVER_URL)),
      Effect.orElseSucceed(() => undefined),
      Effect.flatMap((activation) =>
        activation === undefined
          ? Effect.fail(new RelayFailure({ message: "这台电脑还没有激活公司版，不能用对话接力" }))
          : Effect.succeed({ ...activation, serverKey }),
      ),
    );

    const keyLock = yield* Semaphore.make(1);
    /** This machine's key pair, made the first time it is asked to receive. */
    const keyPair = Effect.gen(function* () {
      const stored = yield* fs.readFileString(keyPath).pipe(Effect.orElseSucceed(() => undefined));
      if (stored !== undefined) {
        return yield* decodeKeyFile(stored).pipe(
          Effect.mapError(failWith("本机的接力密钥文件坏了")),
        );
      }
      const pair = RelayCrypto.createRelayKeyPair();
      yield* fs.makeDirectory(companyDir, { recursive: true });
      const encoded = yield* encodeKeyFile(pair).pipe(Effect.orDie);
      yield* fs.writeFileString(keyPath, encoded, { flag: "wx", mode: 0o600 });
      return pair;
    }).pipe(
      Effect.catchTags({
        PlatformError: (cause) =>
          Effect.fail(new RelayFailure({ message: "本机的接力密钥保存不了", cause })),
      }),
      keyLock.withPermit,
    );

    /** Whether the admin made this machine a receiver, registering its key the first time. */
    const receiverState = Effect.gen(function* () {
      const server = yield* connection;
      const me = yield* attempt((signal) => RelayClient.getSigned(server, "me", signal));
      if (me.receiver !== true) return { server, pair: undefined, waiting: 0 };
      const pair = yield* keyPair;
      if (me.publicKey !== pair.publicKey) {
        yield* attempt((signal) =>
          RelayClient.post(server, "/key", { publicKey: pair.publicKey }, signal),
        );
      }
      return { server, pair, waiting: Number(me.waiting ?? 0) };
    });

    /**
     * For the menus. A receiver whose key no longer matches the registered one still counts, so the
     * inbox button stays and opening it says what is wrong.
     */
    const status = receiverState.pipe(
      Effect.map(({ pair, waiting }) => ({ receiver: pair !== undefined, waiting })),
      Effect.catchIf(
        ({ cause }) =>
          cause instanceof RelayClient.RelayServerError && cause.code === "key_mismatch",
        () => Effect.succeed({ receiver: true, waiting: 0 }),
      ),
    );

    const receivers = Effect.fn("CompanyRelay.receivers")(function* (
      server: RelayClient.RelayConnection,
    ) {
      const answer = yield* attempt((signal) => RelayClient.getSigned(server, "receivers", signal));
      const list = answer.receivers as ReadonlyArray<RelayPackage.RelayReceiver>;
      if (list.length > 0) return list;
      return yield* new RelayFailure({
        message: "现在没有能接收的电脑。请联系管理员在后台打开「接收接力」。",
      });
    });

    const jobs = new Map<string, Job>();
    const startJob = Effect.fn("CompanyRelay.startJob")(function* (
      work: (report: RelayPackage.ReportStep) => Effect.Effect<unknown, RelayFailure>,
      sends: ReadonlyArray<ThreadId> | null = null,
    ) {
      const job: Job = {
        id: RelayCrypto.newRelayId(),
        sends,
        state: "running",
        step: "正在准备",
        progress: null,
        error: null,
        result: null,
        fiber: undefined,
      };
      for (const [id, old] of jobs) {
        if (jobs.size < MAX_KEPT_JOBS) break;
        if (old.state !== "running") jobs.delete(id);
      }
      jobs.set(job.id, job);
      job.fiber = yield* work((step, progress) => {
        job.step = step;
        job.progress = progress ?? null;
      }).pipe(
        // Unlike a catch, this also runs when the person cancels, which interrupts the fiber.
        Effect.onExit((exit) => {
          if (Exit.isSuccess(exit)) {
            job.result = exit.value;
            job.state = "done";
            return Effect.void;
          }
          const { cause } = exit;
          job.state = "failed";
          job.error = Cause.hasInterruptsOnly(cause)
            ? "已取消"
            : Option.match(Cause.findErrorOption(cause), {
                onNone: () => "程序内部出错，请把这条信息告诉管理员",
                onSome: (error) => error.message,
              });
          return Effect.logWarning("company relay: job failed", { step: job.step, cause });
        }),
        Effect.forkIn(scope),
      );
      return { jobId: job.id };
    });

    const runningSend = () =>
      Array.from(jobs.values()).find((job) => job.state === "running" && job.sends !== null);

    const withTempDir = <A>(use: (dir: string) => Effect.Effect<A, RelayFailure>) => {
      const dir = path.join(tempRoot, RelayCrypto.newRelayId());
      return fs
        .makeDirectory(dir, { recursive: true })
        .pipe(
          Effect.mapError(failWith("本机磁盘写不了临时文件")),
          Effect.andThen(use(dir)),
          Effect.ensuring(fs.remove(dir, { recursive: true, force: true }).pipe(Effect.ignore)),
        );
    };

    const attachmentProblem = (attachment: ChatAttachment) => {
      const file = resolveAttachmentPath({ attachmentsDir: config.attachmentsDir, attachment });
      if (file === null) return "文件找不到了";
      return attachment.sizeBytes > RelayFiles.MAX_FILE_BYTES ? "文件太大" : null;
    };

    /** The transcript shows what the person sees, including history a fork inherited. */
    const readThread = Effect.fn("CompanyRelay.readThread")(function* (threadId: ThreadId) {
      const { thread } = yield* threads
        .getThreadRecords(threadId, [])
        .pipe(Effect.mapError(failWith("读不到这个对话，它可能已被删除")));
      const shell = yield* threads.getThreadShell(threadId).pipe(Effect.orElseSucceed(() => null));
      const transcript = yield* threads.getThreadTranscript(threadId).pipe(
        Effect.provideService(ServerEnvironment.ServerEnvironmentIdentity, environment),
        Effect.mapError((cause) =>
          cause._tag === "ThreadTranscriptTooLargeError"
            ? new RelayFailure({ message: `「${thread.title}」的记录太大，发不了`, cause })
            : new RelayFailure({ message: `读不到「${thread.title}」的内容`, cause }),
        ),
      );
      const conversation = RelayDocs.collectConversation({
        title: thread.title,
        items: transcript.items.map((row) => row.item),
        available: attachmentProblem,
      });
      const running = ORCHESTRATION_V2_HANDOFF_BLOCKING_RUN_STATUSES.some(
        (status) => status === shell?.status,
      );
      return { thread, running, conversation };
    });

    type ReadThread = Effect.Success<ReturnType<typeof readThread>>;

    const readThreads = Effect.fn("CompanyRelay.readThreads")(function* (
      threadIds: ReadonlyArray<ThreadId>,
    ) {
      const read = yield* Effect.forEach([...new Set(threadIds)], readThread);
      const roots = new Map<string, { title: string; threads: Array<ReadThread> }>();
      for (const entry of read) {
        const project = yield* projects
          .getById(entry.thread.projectId)
          .pipe(
            Effect.map(Option.getOrUndefined),
            Effect.mapError(failWith("读不到这个对话所在的项目")),
          );
        if (project === undefined) {
          return yield* new RelayFailure({
            message: `「${entry.thread.title}」所在的项目已被删除`,
          });
        }
        const root = path.resolve(entry.thread.worktreePath ?? project.workspaceRoot);
        const scratch = yield* managedFolders.isScratchProject(entry.thread.projectId);
        const folder = roots.get(root) ?? {
          title: scratch ? entry.thread.title : project.title,
          threads: [],
        };
        folder.threads.push(entry);
        roots.set(root, folder);
      }
      return Array.from(roots, ([root, folder]) => ({ root, ...folder }));
    });

    const privateDirs = [config.baseDir, config.stateDir, path.join(config.baseDir, "scratch")];
    const scan = (folder: string) =>
      Effect.tryPromise({
        try: async (signal) => {
          try {
            const scanned = await RelayFiles.scanProjectFolder({
              folder,
              homeDir,
              privateDirs,
              signal,
            });
            return { ...scanned, missing: null as string | null };
          } catch (cause) {
            // The conversation still goes when its folder cannot.
            if (!(cause instanceof RelayFiles.ProjectFolderError)) throw cause;
            return { files: [], totalBytes: 0, skipped: [], git: false, missing: cause.message };
          }
        },
        catch: failWith("读不了项目文件夹"),
      });

    const preview = Effect.fn("CompanyRelay.preview")(function* (
      threadIds: ReadonlyArray<ThreadId>,
    ) {
      const [folders, to] = yield* Effect.all(
        [
          readThreads(threadIds).pipe(
            Effect.flatMap(
              Effect.forEach(
                (folder) =>
                  scan(folder.root).pipe(Effect.map((scanned) => ({ ...folder, scanned }))),
                { concurrency: 2 },
              ),
            ),
          ),
          connection.pipe(Effect.flatMap(receivers)),
        ],
        { concurrency: 2 },
      );
      return {
        receivers: to.map(({ name, deviceName }) => ({ name, deviceName })),
        threads: folders.flatMap((folder) =>
          folder.threads.map(({ thread, running, conversation }) => ({
            title: thread.title,
            running,
            messages: conversation.messages.length,
            operations: conversation.operationCount,
            attachments: conversation.attachments.length,
            notes: conversation.notes,
          })),
        ),
        folders: folders.map(({ root, title, scanned }) => ({
          title,
          path: root,
          files: scanned.files.length,
          bytes: scanned.totalBytes,
          skipped: scanned.skipped,
          missing: scanned.missing,
        })),
      };
    });

    const send = (input: typeof SendInput.Type, report: RelayPackage.ReportStep) =>
      withTempDir((tempDir) =>
        Effect.gen(function* () {
          const server = yield* connection;
          const to = yield* receivers(server);
          report("正在读取对话");
          const roots = yield* readThreads(input.threadIds);
          const environmentId = yield* environment.getEnvironmentId;
          const folders = yield* Effect.forEach(roots, ({ root, title }, index) =>
            Effect.gen(function* () {
              report("正在扫描项目文件");
              const scanned = input.includeFiles
                ? yield* scan(root)
                : { files: [], totalBytes: 0, skipped: [], missing: "发送人没有带上项目文件" };
              const bundlePath = path.join(tempDir, `git-${index}.bundle`);
              const git =
                scanned.missing === null
                  ? yield* attempt((signal) => RelayFiles.bundleGit(root, bundlePath, signal))
                  : null;
              return {
                manifest: {
                  title,
                  sourcePath: root,
                  fileCount: scanned.files.length,
                  totalBytes: scanned.totalBytes,
                  skipped: scanned.skipped,
                  missing: scanned.missing,
                  git,
                } satisfies RelayDocs.RelayFolder,
                packed: {
                  root,
                  files: scanned.files,
                  bundlePath: git !== null && git.missing === null ? bundlePath : null,
                } satisfies RelayPackage.PackedFolder,
              };
            }),
          );
          const read = roots.flatMap((root, folder) =>
            root.threads.map((entry) => ({ ...entry, folder })),
          );
          const manifest: RelayDocs.RelayManifest = {
            version: 1,
            createdAt: DateTime.formatIso(yield* DateTime.now),
            note: input.note.trim(),
            folders: folders.map((folder) => folder.manifest),
            threads: read.map(({ thread, conversation, folder, running }) => ({
              environmentId,
              threadId: thread.id,
              title: thread.title,
              modelSelection: thread.modelSelection,
              interactionMode: thread.interactionMode,
              folder,
              messages: conversation.messages,
              notes: [
                ...conversation.notes,
                ...(running ? ["发送时 AI 还在运行，之后的内容没有带上"] : []),
              ],
            })),
          };
          const sent = yield* attempt((signal) =>
            RelayPackage.sendPackage({
              connection: server,
              receivers: to,
              manifest,
              threads: read.map(({ conversation }) => ({
                conversationMarkdown: conversation.conversationMarkdown,
                operationsMarkdown: conversation.operationsMarkdown,
                attachments: conversation.attachments.map(({ file, source }) => ({
                  file,
                  path: resolveAttachmentPath({
                    attachmentsDir: config.attachmentsDir,
                    attachment: source,
                  })!,
                })),
              })),
              folders: folders.map((folder) => folder.packed),
              tempDir,
              report,
              signal,
            }),
          );
          return { sizeBytes: sent.sizeBytes, receivers: to.map(({ name }) => name) };
        }),
      );

    const receiving = receiverState.pipe(
      Effect.flatMap(({ server, pair }) =>
        pair === undefined
          ? Effect.fail(new RelayFailure({ message: "这台电脑没有开启「接收接力」" }))
          : Effect.succeed({ server, pair }),
      ),
    );

    const listInbox = Effect.fn("CompanyRelay.listInbox")(function* (
      server: RelayClient.RelayConnection,
    ) {
      const answer = yield* attempt((signal) => RelayClient.getSigned(server, "inbox", signal));
      return answer.packages as ReadonlyArray<RelayPackage.InboxPackage>;
    });

    const inbox = Effect.gen(function* () {
      const { server, pair } = yield* receiving;
      const packages = yield* listInbox(server);
      return {
        fingerprint: RelayCrypto.relayFingerprint(pair.publicKey),
        packages: packages.map((entry) => {
          const base = {
            id: entry.id,
            sender: entry.sender,
            senderDevice: entry.senderDevice,
            createdAt: entry.createdAt,
            expiresAt: entry.expiresAt,
            sizeBytes: entry.sizeBytes,
            restoredAt: entry.restoredAt,
          };
          try {
            return { ...base, header: RelayPackage.openHeader(entry, pair).header };
          } catch {
            // Sealed for a key this machine had before.
            return { ...base, header: null };
          }
        }),
      };
    });

    const restoreThread = Effect.fn("CompanyRelay.restoreThread")(function* (input: {
      readonly entry: RelayPackage.InboxPackage;
      readonly restoreId: string;
      readonly manifest: RelayDocs.RelayManifest;
      readonly thread: RelayDocs.RelayThread;
      readonly folder: RelayDocs.RelayFolder;
      readonly folderPath: string;
      readonly projectId: ProjectId;
      /** This thread's documents, relative to the folder. */
      readonly docs: string;
      readonly notes: ReadonlyArray<string>;
    }) {
      const { thread, projectId } = input;
      const resolved = resolveProjectSettings(
        yield* settings.getSettings.pipe(Effect.mapError(failWith("读不了本机设置"))),
        projectId,
      ).settings;
      const modelSelection = chooseModel({
        sent: thread.modelSelection,
        fallback: resolved.defaultModelSelection,
        providers: yield* providers.getProviders,
      });
      if (modelSelection === undefined) {
        return yield* new RelayFailure({
          message: "这台电脑还没有可用的 AI，请先在设置里登录一个",
        });
      }
      const attachmentCount = thread.messages.reduce(
        (sum, message) => sum + message.attachments.length,
        0,
      );
      const messages = [
        ...thread.messages.map(({ role, text, createdAt }) => ({ role, text, createdAt })),
        {
          role: "assistant" as const,
          text: RelayDocs.arrivalMessage({
            sender: input.entry.sender,
            senderDevice: input.entry.senderDevice,
            sentAt: DateTime.makeUnsafe(input.manifest.createdAt),
            note: input.manifest.note,
            folder: input.folder,
            folderPath: input.folderPath,
            docs: input.docs,
            hasAttachments: attachmentCount > 0,
            notes: [...thread.notes, ...input.notes],
          }),
          createdAt: DateTime.formatIso(yield* DateTime.now),
        },
      ];
      const { threadId } = yield* imports
        .importThread({
          source: {
            environmentId: EnvironmentId.make(thread.environmentId),
            threadId: ThreadId.make(thread.threadId),
            handoffId: `${input.entry.id}:${input.restoreId}`,
          },
          projectId,
          title: thread.title,
          modelSelection,
          runtimeMode: resolved.defaultRuntimeMode,
          interactionMode: thread.interactionMode === "plan" ? "plan" : "default",
          linkOrigin: undefined,
          messages,
        })
        .pipe(Effect.mapError(failWith(`「${thread.title}」写入失败`)));

      // The import carries text only. Writing a message again under the same ids adds its files
      // and what its links stand for.
      const completed: Array<OrchestrationV2DomainEvent> = [];
      for (const [index, message] of thread.messages.entries()) {
        const restored = yield* Effect.forEach(message.attachments, (attachment) =>
          Effect.gen(function* () {
            const id = createAttachmentId(
              threadId,
              attachment.type === "file" ? attachmentFileExtension(attachment.name) : undefined,
            );
            if (id === null) return undefined;
            const { type, name, mimeType, sizeBytes } = attachment;
            const stored: ChatAttachment = { type, id, name, mimeType, sizeBytes };
            const target = resolveAttachmentPath({
              attachmentsDir: config.attachmentsDir,
              attachment: stored,
            });
            if (target === null) return undefined;
            yield* fs.makeDirectory(path.dirname(target), { recursive: true });
            yield* fs.copyFile(
              path.join(
                input.folderPath,
                input.docs,
                RelayDocs.ATTACHMENTS_FOLDER,
                path.basename(attachment.file),
              ),
              target,
            );
            return { sourceId: attachment.sourceId, stored };
          }),
        ).pipe(Effect.mapError(failWith(`「${thread.title}」的附件写入失败`)));
        const placed = restored.filter((entry) => entry !== undefined);
        const attachments = placed.map(({ stored }) => stored);
        const context =
          message.records === undefined
            ? undefined
            : RelayDocs.restoreContext(
                message.records,
                new Map(placed.map(({ sourceId, stored }) => [sourceId, stored.id])),
              );
        if (attachments.length === 0 && context === undefined) continue;
        const withContext = context === undefined ? {} : { context };
        for (const event of ImportedHistory.importedMessageEvents({
          prefix: IMPORT_PREFIX,
          threadId,
          index,
          message: messages[index]!,
        })) {
          const id = EventId.make(`${event.id}:relay`);
          if (event.type === "message.updated") {
            completed.push({
              ...event,
              id,
              payload: { ...event.payload, attachments, ...withContext },
            });
          } else if (event.type === "turn-item.updated") {
            if (event.payload.type === "user_message") {
              completed.push({
                ...event,
                id,
                payload: { ...event.payload, attachments, ...withContext },
              });
            } else if (event.payload.type === "assistant_message") {
              completed.push({ ...event, id, payload: { ...event.payload, attachments } });
            }
          }
        }
      }
      if (completed.length > 0) {
        yield* events
          .write({ events: completed })
          .pipe(Effect.mapError(failWith(`「${thread.title}」的附件写入失败`)));
      }
      return { threadId, title: thread.title };
    });

    const restore = (packageId: string, report: RelayPackage.ReportStep) =>
      withTempDir((tempDir) =>
        Effect.gen(function* () {
          const { server, pair } = yield* receiving;
          const entry = (yield* listInbox(server)).find((candidate) => candidate.id === packageId);
          if (entry === undefined) {
            return yield* new RelayFailure({ message: "这个接力已过期或被删除" });
          }
          const { manifest, refused } = yield* attempt((signal) =>
            RelayPackage.receivePackage({
              connection: server,
              entry,
              pair,
              dir: tempDir,
              platform,
              report,
              signal,
            }),
          );
          report("正在恢复对话");
          const restoreId = RelayCrypto.newRelayId().slice(0, 8);
          const sentAt = DateTime.makeUnsafe(manifest.createdAt);
          // Digits only: 12-24 15:20 becomes 1224-1520.
          const stamp = RelayDocs.formatTime(sentAt)
            .replaceAll(/\D/g, "")
            .replace(/^\d{4}(\d{4})(\d{4})$/, "$1-$2");
          const environmentId = yield* environment.getEnvironmentId;
          const restored: Array<{ threadId: ThreadId; title: string; environmentId: string }> = [];
          const places: Array<string> = [];
          for (const [index, folder] of manifest.folders.entries()) {
            const folderPath = yield* attempt(() =>
              RelayPackage.claimFolder(
                restoreRoot,
                `${RelayDocs.safeFileName(folder.title, "relay", 40)}-${stamp}`,
              ),
            );
            const placed = yield* Effect.gen(function* () {
              const notes = refused[index]!.map(
                (file) => `文件名在这台电脑上不能用，没有放入：${file}`,
              );
              yield* attempt(() =>
                RelayPackage.moveContents(
                  RelayPackage.unpackedFilesDir(tempDir, index),
                  folderPath,
                ),
              );
              const threadsHere = manifest.threads.flatMap((thread, at) =>
                thread.folder === index
                  ? [{ thread, at, docs: `${RelayDocs.RELAY_FOLDER}/${stamp}-${at + 1}` }]
                  : [],
              );
              for (const { at, docs } of threadsHere) {
                const target = path.join(folderPath, docs);
                yield* fs.makeDirectory(target, { recursive: true });
                yield* attempt(() =>
                  RelayPackage.moveContents(RelayPackage.unpackedThreadDir(tempDir, at), target),
                );
              }
              let git = folder.git;
              if (git !== null && git.missing === null) {
                const bundle = git;
                const problem = yield* attempt((signal) =>
                  RelayFiles.restoreGit({
                    folder: folderPath,
                    bundlePath: RelayPackage.unpackedBundle(tempDir, index),
                    git: bundle,
                    exclude: `/${RelayDocs.RELAY_FOLDER}/`,
                    signal,
                  }),
                ).pipe(
                  Effect.as(null),
                  Effect.catch((error) => Effect.succeed(error.message)),
                );
                if (problem !== null) git = { ...git, missing: `恢复失败：${problem}` };
              }
              const projectId = ProjectId.make(`company-relay-${entry.id}-${restoreId}-${index}`);
              yield* projects
                .create({
                  commandId: CommandId.make(`command:${projectId}`),
                  projectId,
                  title: `${folder.title}（${entry.sender}）`,
                  workspaceRoot: folderPath,
                })
                .pipe(Effect.mapError(failWith("建不了项目")));
              return { projectId, notes, threadsHere, folder: { ...folder, git } };
            }).pipe(
              Effect.catchTags({
                PlatformError: (cause) =>
                  Effect.fail(new RelayFailure({ message: "新文件夹写不进去", cause })),
              }),
              // No project points at the new folder yet, so nothing of the person's is in it.
              Effect.onError(() =>
                fs.remove(folderPath, { recursive: true, force: true }).pipe(Effect.ignore),
              ),
            );
            places.push(folderPath);
            for (const { thread, docs } of placed.threadsHere) {
              const done = yield* restoreThread({
                entry,
                restoreId,
                manifest,
                thread,
                folder: placed.folder,
                folderPath,
                projectId: placed.projectId,
                docs,
                notes: placed.notes,
              });
              restored.push({ ...done, environmentId });
            }
          }
          yield* attempt((signal) =>
            RelayClient.post(server, `/packages/${packageId}/restored`, {}, signal),
          ).pipe(Effect.ignore);
          return { threads: restored, folders: places };
        }),
      );

    const context = yield* Effect.context<EnvironmentAuth.EnvironmentAuth>();
    const authenticate = Effect.gen(function* () {
      const request = yield* HttpServerRequest.HttpServerRequest;
      const auth = yield* EnvironmentAuth.EnvironmentAuth;
      const session = yield* auth.authenticateHttpRequest(request).pipe(
        Effect.catchIf(EnvironmentAuth.isServerAuthCredentialError, (error) =>
          failEnvironmentAuthInvalid(
            EnvironmentAuth.serverAuthCredentialReason(error),
            EnvironmentAuth.serverAuthDpopFailureReason(error),
            EnvironmentAuth.serverAuthCredentialFailureReason(error),
          ),
        ),
        Effect.catchIf(EnvironmentAuth.isServerAuthInternalError, (error) =>
          failEnvironmentInternal("internal_error", error),
        ),
      );
      if (!session.scopes.includes(AuthOrchestrationOperateScope)) {
        return yield* failEnvironmentScopeRequired(AuthOrchestrationOperateScope);
      }
    });

    const body = <A>(schema: Schema.ConstraintDecoder<A>) =>
      HttpServerRequest.schemaBodyJson(schema).pipe(Effect.mapError(failWith("请求格式不对")));

    const answer = <A, R>(work: Effect.Effect<A, RelayFailure, R>) =>
      authenticate.pipe(
        Effect.andThen(work),
        Effect.map((result) => HttpServerResponse.jsonUnsafe(result)),
        Effect.catchTags({
          RelayFailure: (error) =>
            Effect.logInfo("company relay: refused", { error }).pipe(
              Effect.as(HttpServerResponse.jsonUnsafe({ message: error.message }, { status: 422 })),
            ),
          EnvironmentAuthInvalidError: HttpServerRespondable.toResponse,
          EnvironmentInternalError: HttpServerRespondable.toResponse,
          EnvironmentScopeRequiredError: HttpServerRespondable.toResponse,
        }),
        Effect.provideContext(context),
      );

    yield* router.add("GET", `${PREFIX}/status`, answer(status));
    yield* router.add(
      "POST",
      `${PREFIX}/preview`,
      answer(body(ThreadsInput).pipe(Effect.flatMap((input) => preview(input.threadIds)))),
    );
    yield* router.add(
      "POST",
      `${PREFIX}/send`,
      answer(
        Effect.gen(function* () {
          const input = yield* body(SendInput);
          // Two at once would only share the same uplink.
          if (runningSend() !== undefined) {
            return yield* new RelayFailure({
              message: "上一个接力还在发送，等它发完或停止后再发",
            });
          }
          return yield* startJob((report) => send(input, report), input.threadIds);
        }),
      ),
    );
    yield* router.add(
      "GET",
      `${PREFIX}/sending`,
      answer(
        Effect.sync(() => {
          const job = runningSend();
          return { sending: job === undefined ? null : { jobId: job.id, threadIds: job.sends } };
        }),
      ),
    );
    yield* router.add("GET", `${PREFIX}/inbox`, answer(inbox));
    yield* router.add(
      "POST",
      `${PREFIX}/restore`,
      answer(
        body(PackageInput).pipe(
          Effect.flatMap(({ packageId }) => startJob((report) => restore(packageId, report))),
        ),
      ),
    );
    yield* router.add(
      "POST",
      `${PREFIX}/delete`,
      answer(
        Effect.gen(function* () {
          const { packageId } = yield* body(PackageInput);
          const { server } = yield* receiving;
          yield* attempt((signal) =>
            RelayClient.post(server, `/packages/${packageId}/delete`, {}, signal),
          );
          return {};
        }),
      ),
    );
    yield* router.add(
      "POST",
      `${PREFIX}/job`,
      answer(
        Effect.gen(function* () {
          const job = jobs.get((yield* body(JobInput)).jobId);
          if (job === undefined) return yield* new RelayFailure({ message: "这个任务已经不在了" });
          const { state, step, progress, error, result } = job;
          return { state, step, progress, error, result };
        }),
      ),
    );
    yield* router.add(
      "POST",
      `${PREFIX}/cancel`,
      answer(
        Effect.gen(function* () {
          const job = jobs.get((yield* body(JobInput)).jobId);
          if (job?.fiber !== undefined) yield* Effect.forkIn(Fiber.interrupt(job.fiber), scope);
          return {};
        }),
      ),
    );
  }),
);
