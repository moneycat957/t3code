/**
 * Company fork: what a relayed conversation says. Turns a thread's transcript into the messages
 * the receiver's thread gets, and into two readable files with everything else: the full
 * conversation and what the agent ran and changed.
 *
 * @module relayDocs
 */
import {
  type ChatAttachment,
  OrchestrationMessageContext,
  type OrchestrationV2TurnItem,
} from "@t3tools/contracts";
import * as DateTime from "effect/DateTime";
import * as Option from "effect/Option";
import * as Schema from "effect/Schema";

import type { ProjectScan, RelayGit, SkippedFile } from "./relayFiles.ts";

export const RELAY_FOLDER = "对话接力";
export const CONVERSATION_FILE = "对话全文.md";
export const OPERATIONS_FILE = "操作记录.md";
export const ATTACHMENTS_FOLDER = "附件";

// The same limits upstream puts on a conversation moved between machines.
const MAX_MESSAGES = 2_000;
const MAX_MESSAGE_CHARS = 200_000;
const MAX_MESSAGES_BYTES = 4 * 1024 * 1024;

const MAX_CONVERSATION_CHARS = 20_000_000;
const MAX_OPERATIONS_CHARS = 2_000_000;
const MAX_INPUT_CHARS = 4_000;
const MAX_OUTPUT_CHARS = 4_000;

export interface RelayAttachment {
  /** The file name below the thread's attachments folder. */
  readonly file: string;
  readonly type: "image" | "file";
  readonly name: string;
  readonly mimeType: string;
  readonly sizeBytes: number;
  /** Its id on the sender's machine, which the message's records name. */
  readonly sourceId: string;
}
export interface RelayMessage {
  readonly role: "user" | "assistant";
  readonly text: string;
  readonly createdAt: string;
  readonly attachments: ReadonlyArray<RelayAttachment>;
  /** What the `t3-context:` links in the text stand for: attachments, file mentions, skills. */
  readonly records?: ReadonlyArray<unknown>;
}
export interface RelayThread {
  readonly environmentId: string;
  readonly threadId: string;
  readonly title: string;
  readonly modelSelection: unknown;
  readonly interactionMode: string;
  /** Index into the manifest's folders. */
  readonly folder: number;
  readonly messages: ReadonlyArray<RelayMessage>;
  /** What of this conversation could not be sent. */
  readonly notes: ReadonlyArray<string>;
}
export interface RelayFolder {
  readonly title: string;
  readonly sourcePath: string;
  readonly fileCount: number;
  readonly totalBytes: number;
  readonly skipped: ReadonlyArray<SkippedFile>;
  /** Why the project files stayed behind; null when they came along. */
  readonly missing: string | null;
  readonly git: RelayGit | null;
}
export interface RelayManifest {
  readonly version: 1;
  readonly createdAt: string;
  readonly note: string;
  readonly folders: ReadonlyArray<RelayFolder>;
  readonly threads: ReadonlyArray<RelayThread>;
}
/** The part the receiver sees before downloading. */
export interface RelayHeader {
  readonly version: 1;
  readonly note: string;
  readonly folders: ReadonlyArray<Pick<RelayFolder, "title" | "fileCount" | "missing">>;
  readonly threads: ReadonlyArray<{ readonly title: string; readonly messages: number }>;
}

const timeFormat = new Intl.DateTimeFormat("zh-CN", {
  year: "numeric",
  month: "2-digit",
  day: "2-digit",
  hour: "2-digit",
  minute: "2-digit",
  hourCycle: "h23",
});
export const formatTime = (at: DateTime.Utc) => timeFormat.format(DateTime.toEpochMillis(at));

const clip = (text: string, max: number) =>
  text.length <= max
    ? text
    : `${text.slice(0, Math.ceil(max / 2))}\n……（省略 ${text.length - max} 个字符）……\n${text.slice(-Math.floor(max / 2))}`;

/** A code block whose fence is longer than any inside the text. */
const block = (text: string, max: number, language = "") => {
  const body = clip(text, max);
  const longest = Math.max(2, ...[...body.matchAll(/`+/g)].map((match) => match[0].length));
  const fence = "`".repeat(longest + 1);
  return `${fence}${language}\n${body}\n${fence}`;
};

const asText = (value: unknown) =>
  typeof value === "string" ? value : (JSON.stringify(value, null, 2) ?? "");

const STATUS: Record<string, string> = {
  failed: "失败",
  cancelled: "已取消",
  interrupted: "被中断",
  running: "还在运行",
  pending: "还没开始",
};

/** One operation as Markdown, or undefined for items the conversation file already covers. */
export function describeOperation(item: OrchestrationV2TurnItem): string | undefined {
  const head = (label: string) =>
    `### ${label}${STATUS[item.status] === undefined ? "" : `（${STATUS[item.status]}）`} · ${formatTime(item.startedAt ?? item.updatedAt)}`;
  const join = (...parts: ReadonlyArray<string | undefined | false>) =>
    parts.filter((part) => typeof part === "string" && part !== "").join("\n\n");
  switch (item.type) {
    case "command_execution":
      return join(
        head("执行命令"),
        item.description,
        block(item.input, MAX_INPUT_CHARS),
        item.exitCode !== undefined && `退出码：${item.exitCode}`,
        item.output?.trim() ? `输出：\n\n${block(item.output, MAX_OUTPUT_CHARS)}` : undefined,
      );
    case "file_change": {
      const edit =
        item.diffStr ??
        (item.oldStr === undefined && item.newStr === undefined
          ? undefined
          : [
              ...(item.oldStr ?? "").split("\n").map((line) => `-${line}`),
              ...(item.newStr ?? "").split("\n").map((line) => `+${line}`),
            ].join("\n"));
      return join(
        head("修改文件"),
        item.changes === undefined || item.changes.length === 0
          ? `\`${item.fileName}\``
          : item.changes
              .map(
                (change) =>
                  `- ${change.operation} \`${change.path}\`${change.oldPath === undefined ? "" : `（原来是 \`${change.oldPath}\`）`}`,
              )
              .join("\n"),
        edit === undefined ? undefined : block(edit, MAX_OUTPUT_CHARS, "diff"),
      );
    }
    case "dynamic_tool":
      return join(
        head(`使用工具 ${item.toolName ?? ""}`.trimEnd()),
        block(asText(item.input), MAX_INPUT_CHARS),
        item.output === undefined || item.output === null
          ? undefined
          : `结果：\n\n${block(asText(item.output), MAX_OUTPUT_CHARS)}`,
      );
    case "file_search":
      return join(head("查找文件"), item.pattern && `\`${item.pattern}\``);
    case "web_search":
      return join(
        head("搜索网页"),
        item.patterns?.map((pattern) => `- ${pattern}`).join("\n"),
        item.results
          ?.slice(0, 10)
          .map((result) => `- ${asText(result)}`)
          .join("\n"),
      );
    case "subagent":
      return join(
        head("交给子任务"),
        block(item.prompt, MAX_INPUT_CHARS),
        item.result === null ? undefined : `结果：\n\n${block(item.result, MAX_OUTPUT_CHARS * 2)}`,
      );
    case "proposed_plan":
      return join(head("提出的计划"), item.markdown);
    case "todo_list":
      return join(
        head("待办清单"),
        item.steps
          .map((step) => `- [${step.status === "completed" ? "x" : " "}] ${step.text}`)
          .join("\n"),
      );
    case "user_input_request":
      return join(
        head("向用户提问"),
        item.questions.map((question) => `- ${question.question}`).join("\n"),
        item.questionAnswer === undefined
          ? undefined
          : `回答：\n\n${block(asText(item.questionAnswer), MAX_OUTPUT_CHARS)}`,
      );
    case "compaction":
      return join(head("上下文压缩"), item.summary);
    case "error":
      return join(head("出错"), item.failure.message);
    default:
      return undefined;
  }
}

/** A name that works as a file name on Windows and Mac. */
export function safeFileName(name: string, fallback: string, maxLength = 80): string {
  const cleaned = name.replace(/[<>:"/\\|?*\u0000-\u001f]+/g, "_").replace(/^[. _]+|[. _]+$/g, "");
  if (cleaned === "" || /^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(cleaned)) return fallback;
  const extension = /\.[A-Za-z0-9]{1,10}$/.exec(cleaned)?.[0] ?? "";
  const stem = cleaned.slice(0, cleaned.length - extension.length);
  return `${Array.from(stem).slice(0, maxLength).join("")}${extension}`;
}

export interface CollectedAttachment {
  readonly file: string;
  readonly source: ChatAttachment;
}
export interface CollectedConversation {
  readonly messages: ReadonlyArray<RelayMessage>;
  readonly attachments: ReadonlyArray<CollectedAttachment>;
  readonly conversationMarkdown: string;
  readonly operationsMarkdown: string;
  readonly operationCount: number;
  readonly notes: ReadonlyArray<string>;
}

/** `available` says whether an attachment's file can be sent, or why not. */
export function collectConversation(input: {
  readonly title: string;
  readonly items: ReadonlyArray<OrchestrationV2TurnItem>;
  readonly available: (attachment: ChatAttachment) => string | null;
}): CollectedConversation {
  const notes: Array<string> = [];
  const messages: Array<RelayMessage> = [];
  const attachments: Array<CollectedAttachment> = [];
  const conversation: Array<string> = [`# ${input.title}`];
  const operations: Array<string> = [`# 操作记录：${input.title}`];
  let conversationChars = 0;
  let operationChars = 0;
  let operationCount = 0;
  let operationsDropped = 0;
  const say = (text: string) => {
    conversationChars += text.length;
    if (conversationChars <= MAX_CONVERSATION_CHARS) conversation.push(text);
  };

  for (const item of input.items) {
    if (item.type !== "user_message" && item.type !== "assistant_message") {
      const text = describeOperation(item);
      if (text === undefined) continue;
      operationCount++;
      operationChars += text.length;
      operations.push(text);
      // Recent work matters most to whoever continues.
      while (operationChars > MAX_OPERATIONS_CHARS && operations.length > 2) {
        operationChars -= operations.splice(1, 1)[0]!.length;
        operationsDropped++;
      }
      continue;
    }
    const sent: Array<RelayAttachment> = [];
    const lines: Array<string> = [];
    for (const attachment of item.attachments ?? []) {
      const problem = input.available(attachment);
      if (problem !== null || (attachment.type !== "image" && attachment.type !== "file")) {
        const reason = problem ?? "这个版本不认识的类型";
        notes.push(`附件「${attachment.name}」没有带上：${reason}`);
        lines.push(`- ${attachment.name}（没有带上：${reason}）`);
        continue;
      }
      const file = `${attachments.length + 1}-${safeFileName(attachment.name, "附件")}`;
      attachments.push({ file, source: attachment });
      sent.push({
        file,
        type: attachment.type,
        name: attachment.name,
        mimeType: attachment.mimeType,
        sizeBytes: attachment.sizeBytes,
        sourceId: attachment.id,
      });
      lines.push(`- ${ATTACHMENTS_FOLDER}/${file}`);
    }
    const role = item.type === "user_message" ? ("user" as const) : ("assistant" as const);
    if (item.text.trim() === "" && lines.length === 0) continue;
    const at = item.startedAt ?? item.updatedAt;
    const records = item.type === "user_message" ? (item.context?.records ?? []) : [];
    messages.push({
      role,
      text: item.text.slice(0, MAX_MESSAGE_CHARS),
      createdAt: DateTime.formatIso(at),
      attachments: sent,
      ...(records.length > 0 ? { records } : {}),
    });
    say(`## ${role === "user" ? "用户" : "AI"} · ${formatTime(at)}`);
    if (item.text.trim() !== "") say(item.text);
    if (lines.length > 0) say(`附件：\n${lines.join("\n")}`);
    if (records.length > 0) {
      say(`引用的内容：\n\n${block(asText(records), MAX_OUTPUT_CHARS * 4)}`);
    }
  }

  // Keep the newest messages, as upstream does when it moves a thread.
  let bytes = 0;
  let from = messages.length;
  while (from > 0 && messages.length - from < MAX_MESSAGES - 1) {
    bytes += Buffer.byteLength(JSON.stringify(messages[from - 1]));
    if (bytes > MAX_MESSAGES_BYTES) break;
    from--;
  }
  if (from > 0) {
    notes.push(`对话太长，最早的 ${from} 条消息只在「${CONVERSATION_FILE}」里，没有显示在对话中`);
  }
  if (operationsDropped > 0) {
    operations.splice(1, 0, `（最早的 ${operationsDropped} 条操作太久远，已省略）`);
  }
  if (conversationChars > MAX_CONVERSATION_CHARS)
    notes.push("对话全文太长，后面的部分没有写进文件");
  if (operationCount === 0) operations.push("这个对话没有执行过命令，也没有改过文件。");
  return {
    messages: messages.slice(from),
    attachments,
    conversationMarkdown: `${conversation.join("\n\n")}\n`,
    operationsMarkdown: `${operations.join("\n\n")}\n`,
    operationCount,
    notes,
  };
}

const decodeContext = Schema.decodeUnknownOption(OrchestrationMessageContext);

/** A message's records, naming the attachments by the ids they got on this machine. */
export function restoreContext(
  records: ReadonlyArray<unknown>,
  attachmentIds: ReadonlyMap<string, string>,
): OrchestrationMessageContext | undefined {
  let json = JSON.stringify(records);
  for (const [sourceId, id] of attachmentIds) {
    json = json.replaceAll(JSON.stringify(sourceId), () => JSON.stringify(id));
  }
  return Option.getOrUndefined(decodeContext({ version: 1, records: JSON.parse(json) }));
}

const formatBytes = (bytes: number) =>
  bytes >= 1024 * 1024
    ? `${(bytes / 1024 / 1024).toFixed(1)} MB`
    : `${Math.max(1, Math.round(bytes / 1024))} KB`;

export const describeScan = (scan: Pick<ProjectScan, "files" | "totalBytes">) =>
  `${scan.files.length} 个文件，${formatBytes(scan.totalBytes)}`;

/**
 * The last message of a restored thread. The person reads it first, and so does the AI that
 * continues: it says where the work came from and where the details are.
 */
export function arrivalMessage(input: {
  readonly sender: string;
  readonly senderDevice: string;
  readonly sentAt: DateTime.Utc;
  readonly note: string;
  readonly folder: RelayFolder;
  readonly folderPath: string;
  /** This thread's documents, relative to the folder. */
  readonly docs: string;
  readonly hasAttachments: boolean;
  readonly notes: ReadonlyArray<string>;
}): string {
  const { folder } = input;
  const skipped = folder.skipped.slice(0, 20).map((file) => `  - ${file.path}：${file.reason}`);
  if (folder.skipped.length > 20) skipped.push(`  - 还有 ${folder.skipped.length - 20} 个`);
  const lines = [
    `**对话接力**：这个对话来自${input.sender}（${input.senderDevice || "未命名设备"}），${formatTime(input.sentAt)} 发出。直接发消息就能接着做。`,
    ...(input.note.trim() === ""
      ? []
      : [`${input.sender}的留言：\n\n> ${input.note.trim().replaceAll("\n", "\n> ")}`]),
    [
      `- 现在的文件夹：\`${input.folderPath}\``,
      `- 原来的文件夹：\`${folder.sourcePath}\`（上面对话里的旧路径都换成现在的文件夹）`,
      folder.missing === null
        ? `- 项目文件：${folder.fileCount} 个，已经放好`
        : `- 项目文件：没有带来（${folder.missing}）`,
      ...(folder.git === null
        ? []
        : [
            folder.git.missing === null
              ? `- Git：分支 \`${folder.git.branch ?? "（无分支）"}\`，提交历史已恢复，没提交的改动保持原样`
              : `- Git 历史：没有带来（${folder.git.missing}）`,
          ]),
      `- 完整对话：\`${input.docs}/${CONVERSATION_FILE}\``,
      `- AI 执行过的命令和改动：\`${input.docs}/${OPERATIONS_FILE}\``,
      ...(input.hasAttachments ? [`- 对话里的附件：\`${input.docs}/${ATTACHMENTS_FOLDER}/\``] : []),
      ...input.notes.map((note) => `- ${note}`),
      ...(skipped.length === 0 ? [] : ["- 没有带来的文件：", ...skipped]),
    ].join("\n"),
    "`node_modules` 这类能重新生成的文件夹没有带来，需要时重新安装依赖。接着做之前先看操作记录的最后部分，确认做到哪一步。",
  ];
  return lines.join("\n\n");
}
