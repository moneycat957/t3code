// oxlint-disable effecttsgo/node-builtin-import -- exercises the relay's plain Node modules on real files
import * as NodeChildProcess from "node:child_process";
import * as NodeCrypto from "node:crypto";
import * as NodeFS from "node:fs";
import * as NodeOS from "node:os";
import * as NodePath from "node:path";

import { ProviderInstanceId, type OrchestrationV2TurnItem } from "@t3tools/contracts";
import { afterEach, beforeEach, describe, expect, it } from "@effect/vitest";
import * as DateTime from "effect/DateTime";

import { chooseModel } from "./CompanyRelay.ts";
import { blockBytes, MAX_PACKAGE_BYTES } from "./relayPackage.ts";
import { ArchiveTooLargeError, readArchive, writeArchive } from "./relayArchive.ts";
import * as RelayCrypto from "./relayCrypto.ts";
import {
  arrivalMessage,
  collectConversation,
  describeOperation,
  restoreContext,
  safeFileName,
} from "./relayDocs.ts";
import {
  bundleGit,
  isSafeRelativePath,
  ProjectFolderError,
  publicRemoteUrl,
  restoreGit,
  scanProjectFolder,
} from "./relayFiles.ts";

let temp = "";
beforeEach(() => {
  temp = NodeFS.realpathSync(NodeFS.mkdtempSync(NodePath.join(NodeOS.tmpdir(), "relay-test-")));
});
afterEach(() => {
  NodeFS.rmSync(temp, { recursive: true, force: true, maxRetries: 3 });
});

const write = (path: string, text: string) => {
  const file = NodePath.join(temp, path);
  NodeFS.mkdirSync(NodePath.dirname(file), { recursive: true });
  NodeFS.writeFileSync(file, text);
};
const at = DateTime.makeUnsafe("2026-12-24T07:20:00Z");

describe("relayCrypto", () => {
  it("opens a package only with the receiver's key and only for that package", () => {
    const receiver = RelayCrypto.createRelayKeyPair();
    const other = RelayCrypto.createRelayKeyPair();
    const key = RelayCrypto.newContentKey();
    const id = RelayCrypto.newRelayId();
    const wrapped = RelayCrypto.wrapContentKey(key, receiver.publicKey, id);
    expect(RelayCrypto.unwrapContentKey(wrapped, receiver, id)).toEqual(key);
    expect(() => RelayCrypto.unwrapContentKey(wrapped, other, id)).toThrow();
    expect(() =>
      RelayCrypto.unwrapContentKey(wrapped, receiver, RelayCrypto.newRelayId()),
    ).toThrow();
  });

  it("refuses a block moved to another place or changed", () => {
    const key = RelayCrypto.newContentKey();
    const sealed = RelayCrypto.seal(key, RelayCrypto.chunkContext("a", 0, 2), Buffer.from("内容"));
    expect(RelayCrypto.open(key, RelayCrypto.chunkContext("a", 0, 2), sealed).toString()).toBe(
      "内容",
    );
    expect(() => RelayCrypto.open(key, RelayCrypto.chunkContext("a", 1, 2), sealed)).toThrow();
    sealed[14] = sealed[14]! ^ 1;
    expect(() => RelayCrypto.open(key, RelayCrypto.chunkContext("a", 0, 2), sealed)).toThrow();
  });

  it("accepts only this server's answer to this question", () => {
    const pair = NodeCrypto.generateKeyPairSync("ed25519");
    const serverKey = pair.publicKey
      .export({ format: "der", type: "spki" })
      .subarray(-32)
      .toString("base64");
    const payload = JSON.stringify({ kind: "receivers", nonce: "n1", data: { receivers: [] } });
    const signature = NodeCrypto.sign(null, Buffer.from(payload), pair.privateKey).toString(
      "base64",
    );
    const answer = { payload, signature, kind: "receivers", nonce: "n1", serverKey };
    expect(RelayCrypto.verifySignedAnswer(answer)).toEqual({ receivers: [] });
    expect(() => RelayCrypto.verifySignedAnswer({ ...answer, nonce: "n2" })).toThrow("签名");
    expect(() => RelayCrypto.verifySignedAnswer({ ...answer, kind: "inbox" })).toThrow("签名");
    expect(() =>
      RelayCrypto.verifySignedAnswer({ ...answer, payload: payload.replace("[]", "[1]") }),
    ).toThrow("签名");
  });
});

describe("relayArchive", () => {
  it("returns what was put in and keeps to its limits", async () => {
    const file = NodePath.join(temp, "package.bin");
    const random = NodeCrypto.randomBytes(300_000);
    const entries = [
      { path: "manifest.json", data: Buffer.from("{}") },
      { path: "空.txt", data: Buffer.alloc(0) },
      { path: "run.sh", data: random, executable: true },
    ];
    await writeArchive({ file, entries, maxBytes: 1_000_000 });
    const read: Array<unknown> = [];
    const limits = { file, maxEntries: 10, maxBytes: 1_000_000 };
    await readArchive({
      ...limits,
      onEntry: async ({ path, data, executable }) => {
        read.push([path, Buffer.compare(data, entries[read.length]!.data), executable]);
      },
    });
    expect(read).toEqual([
      ["manifest.json", 0, false],
      ["空.txt", 0, false],
      ["run.sh", 0, true],
    ]);
    const ignore = async () => {};
    await expect(readArchive({ ...limits, maxBytes: 1_000, onEntry: ignore })).rejects.toThrow(
      "太大",
    );
    await expect(readArchive({ ...limits, maxEntries: 1, onEntry: ignore })).rejects.toThrow(
      "太大",
    );
    await expect(
      writeArchive({ file: `${file}2`, entries, maxBytes: 1_000 }),
    ).rejects.toBeInstanceOf(ArchiveTooLargeError);
    NodeFS.truncateSync(file, 100_000);
    await expect(readArchive({ ...limits, onEntry: ignore })).rejects.toThrow();
  });
});

describe("blockBytes", () => {
  it("keeps blocks small and within what the server takes", () => {
    const kb = 1024;
    expect(blockBytes(1)).toBe(64 * kb);
    expect(blockBytes(5_000_000)).toBe(64 * kb);
    expect(blockBytes(MAX_PACKAGE_BYTES)).toBe(256 * kb);
    for (const size of [1, 26_214_400, 26_214_401, 60_000_000, MAX_PACKAGE_BYTES]) {
      expect(Math.ceil(size / blockBytes(size))).toBeLessThanOrEqual(400);
    }
  });
});

describe("relayFiles", () => {
  const scanOptions = { homeDir: NodeOS.homedir(), privateDirs: [] };

  it("leaves out ignored, regenerated and secret files of a plain folder", async () => {
    write("项目/a.txt", "a");
    write("项目/子目录/说明.md", "b");
    write("项目/.gitignore", "*.log\n/out/\n");
    write("项目/x.log", "");
    write("项目/out/x", "");
    write("项目/node_modules/x/index.js", "");
    write("项目/.env", "KEY=1");
    write("项目/.env.example", "KEY=");
    const scan = await scanProjectFolder({ folder: NodePath.join(temp, "项目"), ...scanOptions });
    expect(scan.files.map((file) => file.path).toSorted()).toEqual([
      ".env.example",
      ".gitignore",
      "a.txt",
      "子目录/说明.md",
    ]);
    expect(scan.skipped).toEqual([{ path: ".env", reason: "可能有密码或密钥" }]);
  });

  it("refuses the home folder and T3 Code's own data", async () => {
    await expect(
      scanProjectFolder({ folder: NodeOS.homedir(), ...scanOptions }),
    ).rejects.toBeInstanceOf(ProjectFolderError);
    await expect(
      scanProjectFolder({
        folder: temp,
        homeDir: "/nowhere",
        privateDirs: [NodePath.join(temp, "x")],
      }),
    ).rejects.toBeInstanceOf(ProjectFolderError);
  });

  it("carries a checkout's history and uncommitted work", async () => {
    const repo = NodePath.join(temp, "repo");
    const git = (cwd: string, ...args: ReadonlyArray<string>) =>
      NodeChildProcess.execFileSync("git", args, { cwd, encoding: "utf8" });
    write("repo/kept.txt", "1\n");
    write("repo/gone.txt", "x\n");
    git(repo, "init", "-q", "-b", "功能/一");
    git(repo, "config", "user.name", "t");
    git(repo, "config", "user.email", "t@example.com");
    git(repo, "add", ".");
    git(repo, "commit", "-qm", "first");
    git(repo, "remote", "add", "origin", "https://user:token@example.com/a.git");
    write("repo/kept.txt", "2\n");
    NodeFS.rmSync(NodePath.join(repo, "gone.txt"));
    write("repo/new.txt", "n\n");

    const scan = await scanProjectFolder({ folder: repo, ...scanOptions });
    const bundlePath = NodePath.join(temp, "git.bundle");
    const info = await bundleGit(repo, bundlePath);
    expect(info).toMatchObject({
      branch: "功能/一",
      remoteUrl: "https://example.com/a.git",
      missing: null,
    });
    const folder = NodePath.join(temp, "restored");
    for (const file of scan.files) {
      write(`restored/${file.path}`, NodeFS.readFileSync(NodePath.join(repo, file.path), "utf8"));
    }
    write("restored/对话接力/x.md", "");
    await restoreGit({ folder, bundlePath, git: info!, exclude: "/对话接力/" });
    expect(git(folder, "-c", "core.quotePath=false", "status", "--short", "--branch")).toBe(
      "## 功能/一\n M kept.txt\n D gone.txt\n?? new.txt\n".replace(
        " M kept.txt\n D gone.txt",
        " D gone.txt\n M kept.txt",
      ),
    );
    expect(git(folder, "log", "--format=%s").trim()).toBe("first");
  });

  it("never writes outside the new folder or into .git", () => {
    for (const path of [
      "../a",
      "a/../b",
      "/a",
      "a//b",
      ".git/hooks/x",
      "x/.GIT/config",
      "a\0b",
      "",
    ]) {
      expect(isSafeRelativePath(path, "win32")).toBe(false);
      expect(isSafeRelativePath(path, "darwin")).toBe(false);
    }
    for (const path of ["a:b", "nul.txt", "a\\b", "x. "]) {
      expect(isSafeRelativePath(path, "win32")).toBe(false);
    }
    expect(isSafeRelativePath("子目录/a b.txt", "win32")).toBe(true);
    expect(isSafeRelativePath(".gitignore", "win32")).toBe(true);
  });

  it("strips credentials from remotes and drops local ones", () => {
    expect(publicRemoteUrl("https://u:p@h/x.git?t=1")).toBe("https://h/x.git");
    expect(publicRemoteUrl("git@h:a/b.git")).toBe("git@h:a/b.git");
    expect(publicRemoteUrl("C:\\repo")).toBeNull();
    expect(publicRemoteUrl("ext::sh -c x")).toBeNull();
  });
});

describe("relayDocs", () => {
  const item = (fields: object) =>
    ({
      status: "completed",
      startedAt: at,
      updatedAt: at,
      attachments: [],
      ...fields,
    }) as unknown as OrchestrationV2TurnItem;
  const image = { type: "image", id: "i", name: "图:1.png", mimeType: "image/png", sizeBytes: 3 };

  it("splits a thread into messages, attachments and operations", () => {
    const collected = collectConversation({
      title: "报表",
      items: [
        item({
          type: "user_message",
          text: "看图",
          attachments: [image, { ...image, id: "lost" }],
        }),
        item({ type: "command_execution", input: "dir", output: "``` 输出", exitCode: 0 }),
        item({ type: "reasoning", text: "内部思考" }),
        item({ type: "assistant_message", text: "  " }),
        item({ type: "assistant_message", text: "好了" }),
      ],
      available: (attachment) => (attachment.id === "lost" ? "文件找不到了" : null),
    });
    expect(collected.messages.map(({ role, text }) => [role, text])).toEqual([
      ["user", "看图"],
      ["assistant", "好了"],
    ]);
    expect(collected.messages[0]!.attachments).toEqual([
      {
        file: "1-图_1.png",
        type: "image",
        name: "图:1.png",
        mimeType: "image/png",
        sizeBytes: 3,
        sourceId: "i",
      },
    ]);
    expect(collected.notes).toEqual(["附件「图:1.png」没有带上：文件找不到了"]);
    expect(collected.operationCount).toBe(1);
    expect(collected.operationsMarkdown).toContain("````\n``` 输出\n````");
    expect(collected.conversationMarkdown).not.toContain("内部思考");
  });

  it("carries what a message's links stand for, under the new attachment ids", () => {
    const file = {
      version: 1,
      contextId: "file_1",
      label: "需求.txt",
      kind: "file",
      attachmentId: "old-1",
      name: "需求.txt",
      mimeType: "text/plain",
      sizeBytes: 3,
    };
    const mention = {
      version: 1,
      contextId: "mention_1",
      label: "a.ts",
      kind: "mention",
      path: "src/a.ts",
    };
    const collected = collectConversation({
      title: "引用",
      items: [
        item({
          type: "user_message",
          text: "[需求.txt](t3-context://v1/file/file_1)",
          context: { version: 1, records: [file, mention] },
        }),
        item({ type: "user_message", text: "没有引用", context: { version: 1, records: [] } }),
      ],
      available: () => null,
    });
    expect(collected.messages[1]).not.toHaveProperty("records");
    const sent = JSON.parse(JSON.stringify(collected.messages[0]!.records)) as Array<unknown>;
    expect(restoreContext(sent, new Map([["old-1", "new-1"]]))?.records).toEqual([
      { ...file, attachmentId: "new-1" },
      mention,
    ]);
    // Records from a newer version that this one cannot read must not stop a restore.
    expect(restoreContext([{ nonsense: true }, mention], new Map())?.records).toEqual([mention]);
  });

  it("keeps the newest messages of a very long conversation and says so", () => {
    const collected = collectConversation({
      title: "长",
      items: Array.from({ length: 2_500 }, (_, index) =>
        item({ type: "user_message", text: `第 ${index} 条` }),
      ),
      available: () => null,
    });
    expect(collected.messages).toHaveLength(1_999);
    expect(collected.messages.at(-1)!.text).toBe("第 2499 条");
    expect(collected.notes[0]).toContain("最早的 501 条");
    expect(collected.conversationMarkdown).toContain("第 0 条");
  });

  it("describes a file change with its diff", () => {
    const text = describeOperation(
      item({ type: "file_change", fileName: "a.ts", oldStr: "1", newStr: "2", status: "failed" }),
    );
    expect(text).toContain("修改文件（失败）");
    expect(text).toContain("```diff\n-1\n+2\n```");
  });

  it("makes names usable on Windows", () => {
    expect(safeFileName('a<b>:"c".txt', "x")).toBe("a_b_c_.txt");
    expect(safeFileName("..", "x")).toBe("x");
    expect(safeFileName("CON.txt", "x")).toBe("x");
  });

  it("tells whoever continues where everything is", () => {
    const text = arrivalMessage({
      sender: "张三",
      senderDevice: "PC-1",
      sentAt: at,
      note: "做到第二步",
      folder: {
        title: "报表",
        sourcePath: "D:\\工作\\报表",
        fileCount: 3,
        totalBytes: 10,
        skipped: [{ path: ".env", reason: "可能有密码或密钥" }],
        missing: null,
        git: null,
      },
      folderPath: "C:\\Users\\a\\t3-relay\\报表-1224-1520",
      docs: "对话接力/1224-1520-1",
      hasAttachments: false,
      notes: [],
    });
    for (const part of ["张三（PC-1）", "做到第二步", "D:\\工作\\报表", "操作记录.md", ".env"]) {
      expect(text).toContain(part);
    }
    expect(text).not.toContain("附件/");
  });
});

describe("chooseModel", () => {
  const provider = (instanceId: string, models: ReadonlyArray<string>, fields: object = {}) =>
    ({
      instanceId,
      enabled: true,
      installed: true,
      auth: { status: "authenticated" },
      models: models.map((slug) => ({ slug })),
      ...fields,
    }) as never;
  const sent = { instanceId: "codex", model: "gpt" };
  const fallback = { instanceId: ProviderInstanceId.make("claude"), model: "opus" };

  it("keeps the sender's model when it is usable here, else falls back", () => {
    const codex = provider("codex", ["gpt"]);
    const claude = provider("claude", ["opus"]);
    expect(chooseModel({ sent, fallback, providers: [codex, claude] })).toEqual(sent);
    const signedOut = provider("codex", ["gpt"], { auth: { status: "unauthenticated" } });
    expect(chooseModel({ sent, fallback, providers: [signedOut, claude] })).toEqual(fallback);
    expect(chooseModel({ sent, fallback: null, providers: [provider("codex", ["new"])] })).toEqual({
      instanceId: "codex",
      model: "new",
    });
    expect(chooseModel({ sent: "坏的", fallback: null, providers: [] })).toBeUndefined();
  });
});
