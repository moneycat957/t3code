// oxlint-disable effecttsgo/node-builtin-import, effecttsgo/extends-native-error -- Plain promise code over many files; CompanyRelay.ts turns its errors into RelayFailure.
/**
 * Company fork: which project files a conversation relay carries, and how they and their Git
 * history land on the receiving machine.
 *
 * @module relayFiles
 */
import * as NodeChildProcess from "node:child_process";
import * as NodeFSP from "node:fs/promises";
import * as NodePath from "node:path";

import * as IgnoreFile from "effect/IgnoreFile";
import * as PathFilter from "effect/PathFilter";

const MB = 1024 * 1024;
export const MAX_PROJECT_FILES = 20_000;
export const MAX_PROJECT_BYTES = 500 * MB;
export const MAX_FILE_BYTES = 64 * MB;
export const MAX_GIT_BUNDLE_BYTES = 50 * MB;
const MAX_LISTED_SKIPS = 200;
const SCAN_TIMEOUT_MS = 30_000;
const GIT_TIMEOUT_MS = 120_000;

/** Folders any machine can make again from the project itself. */
const REGENERATED_FOLDERS = new Set([
  "node_modules",
  ".venv",
  "venv",
  "__pycache__",
  ".pytest_cache",
  ".mypy_cache",
  ".ruff_cache",
  ".next",
  ".nuxt",
  ".turbo",
  ".gradle",
  ".parcel-cache",
  ".svelte-kit",
]);
const SYSTEM_FILES = new Set([".ds_store", "thumbs.db", "desktop.ini"]);

const isSecretFile = (name: string) => {
  const lower = name.toLowerCase();
  if (/^\.env\.(example|sample|template)$/.test(lower)) return false;
  return (
    lower === ".env" ||
    lower.startsWith(".env.") ||
    /\.(pem|pfx|p12|ppk)$/.test(lower) ||
    /^id_(rsa|dsa|ecdsa|ed25519)$/.test(lower)
  );
};

export interface RelayFile {
  /** Forward slashes, relative to the project folder. */
  readonly path: string;
  readonly size: number;
  readonly executable: boolean;
}
export interface SkippedFile {
  readonly path: string;
  readonly reason: string;
}
export interface ProjectScan {
  readonly files: ReadonlyArray<RelayFile>;
  readonly totalBytes: number;
  readonly skipped: ReadonlyArray<SkippedFile>;
  readonly git: boolean;
}
/** The folder cannot travel; the conversation still can. */
export class ProjectFolderError extends Error {
  override readonly name = "ProjectFolderError";
}

const isInside = (child: string, parent: string) => {
  const relative = NodePath.relative(parent, child);
  return relative === "" || (!relative.startsWith("..") && !NodePath.isAbsolute(relative));
};

function runGit(cwd: string, args: ReadonlyArray<string>, signal?: AbortSignal): Promise<string> {
  return new Promise((resolve, reject) => {
    NodeChildProcess.execFile(
      "git",
      // The folder's own configuration must not start programs while it is packed or restored.
      ["-c", "core.fsmonitor=false", "-c", "core.hooksPath=/dev/null", ...args],
      {
        cwd,
        encoding: "utf8",
        maxBuffer: 64 * MB,
        timeout: GIT_TIMEOUT_MS,
        windowsHide: true,
        env: { ...process.env, GIT_TERMINAL_PROMPT: "0", GIT_OPTIONAL_LOCKS: "0" },
        ...(signal === undefined ? {} : { signal }),
      },
      (error, stdout) => (error ? reject(error) : resolve(stdout)),
    );
  });
}

const gitValue = (cwd: string, args: ReadonlyArray<string>, signal?: AbortSignal) =>
  runGit(cwd, args, signal).then(
    (output) => output.trim() || undefined,
    () => undefined,
  );

/**
 * Lists the files to send. A Git checkout follows Git's own list, any other folder is walked
 * with its .gitignore files. Regenerated folders, links and files that look like secrets stay.
 */
export async function scanProjectFolder(input: {
  readonly folder: string;
  readonly homeDir: string;
  /** T3 Code's own data, never part of a project. */
  readonly privateDirs: ReadonlyArray<string>;
  readonly signal?: AbortSignal | undefined;
}): Promise<ProjectScan> {
  const folder = NodePath.resolve(input.folder);
  const stat = await NodeFSP.stat(folder).catch(() => undefined);
  if (!stat?.isDirectory()) throw new ProjectFolderError("项目文件夹已经不在了");
  if (
    isInside(input.homeDir, folder) ||
    NodePath.dirname(folder) === folder ||
    input.privateDirs.some((dir) => isInside(dir, folder))
  ) {
    throw new ProjectFolderError("这个对话用的是整个用户目录或磁盘根目录，不能整个打包");
  }
  const deadline = performance.now() + SCAN_TIMEOUT_MS;
  const files: Array<RelayFile> = [];
  const skipped: Array<SkippedFile> = [];
  let totalBytes = 0;
  const skip = (path: string, reason: string) => {
    if (skipped.length < MAX_LISTED_SKIPS) skipped.push({ path, reason });
  };
  const add = async (path: string) => {
    input.signal?.throwIfAborted();
    if (performance.now() > deadline) throw new ProjectFolderError("项目文件夹太大，扫描超时");
    const name = path.slice(path.lastIndexOf("/") + 1);
    if (SYSTEM_FILES.has(name.toLowerCase())) return;
    if (isSecretFile(name)) return skip(path, "可能有密码或密钥");
    // A file Git still lists may be deleted on disk.
    const info = await NodeFSP.lstat(NodePath.join(folder, path)).catch(() => undefined);
    if (info === undefined) return;
    if (info.isDirectory()) return skip(path, "是另一个 Git 仓库");
    if (!info.isFile()) return skip(path, "是链接或特殊文件");
    if (info.size > MAX_FILE_BYTES) return skip(path, `单个文件超过 ${MAX_FILE_BYTES / MB} MB`);
    totalBytes += info.size;
    files.push({ path, size: info.size, executable: (info.mode & 0o100) !== 0 });
    if (files.length > MAX_PROJECT_FILES) {
      throw new ProjectFolderError(`项目文件超过 ${MAX_PROJECT_FILES} 个`);
    }
    if (totalBytes > MAX_PROJECT_BYTES) {
      throw new ProjectFolderError(`项目文件超过 ${MAX_PROJECT_BYTES / MB} MB`);
    }
  };

  const listed = await runGit(
    folder,
    ["ls-files", "-z", "--cached", "--others", "--exclude-standard"],
    input.signal,
  ).catch(() => undefined);
  if (listed !== undefined) {
    for (const path of new Set(listed.split("\0"))) {
      if (path === "") continue;
      const clean = path.replace(/\/$/, "");
      if (clean.split("/").some((segment) => REGENERATED_FOLDERS.has(segment))) continue;
      await add(clean);
    }
    return { files, totalBytes, skipped, git: true };
  }

  const pending = [{ dir: "", rules: PathFilter.empty }];
  while (pending.length > 0) {
    const { dir, rules } = pending.pop()!;
    const entries = await NodeFSP.readdir(NodePath.join(folder, dir), {
      withFileTypes: true,
    }).catch(() => undefined);
    if (entries === undefined) {
      skip(dir, "没有权限读取");
      continue;
    }
    let ignored = rules;
    if (entries.some((entry) => entry.name === ".gitignore" && entry.isFile())) {
      const text = await NodeFSP.readFile(NodePath.join(folder, dir, ".gitignore"), "utf8").catch(
        () => "",
      );
      ignored = PathFilter.concat(rules, IgnoreFile.gitignore(text, { scope: dir }));
    }
    for (const entry of entries) {
      const path = dir === "" ? entry.name : `${dir}/${entry.name}`;
      const directory = entry.isDirectory();
      if (PathFilter.excludes(ignored, path, { directory })) continue;
      if (!directory) await add(path);
      else if (entry.name !== ".git" && !REGENERATED_FOLDERS.has(entry.name)) {
        pending.push({ dir: path, rules: ignored });
      }
    }
  }
  return { files, totalBytes, skipped, git: false };
}

const WINDOWS_RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\.|$)/i;

/** Whether an archived path may be written below a folder here, and its name is usable here. */
export function isSafeRelativePath(path: string, platform: NodeJS.Platform): boolean {
  if (path.length === 0 || path.length > 4_096) return false;
  return path.split("/").every((segment) => {
    if (segment === "" || segment === "." || segment === ".." || segment.includes("\0")) {
      return false;
    }
    // A planted .git could run hooks or programs on the first Git command.
    if (/^(\.git|git~1)[. ]*$/i.test(segment)) return false;
    if (platform !== "win32") return true;
    return (
      !/[<>:"|?*\\\u0000-\u001f]/.test(segment) &&
      !/[. ]$/.test(segment) &&
      !WINDOWS_RESERVED.test(segment)
    );
  });
}

export interface RelayGit {
  readonly branch: string | null;
  readonly head: string;
  readonly remoteUrl: string | null;
  readonly autocrlf: string | null;
  /** Why the history stayed behind; null when the bundle is in the package. */
  readonly missing: string | null;
}

/** An address without the user name, password or token some remotes carry. */
export function publicRemoteUrl(url: string | undefined): string | null {
  if (url === undefined) return null;
  if (/^[^/:@\s]+@[^/:\s]+:/.test(url)) return url;
  if (!URL.canParse(url)) return null;
  const parsed = new URL(url);
  if (!["http:", "https:", "ssh:", "git:"].includes(parsed.protocol)) return null;
  parsed.password = "";
  if (parsed.protocol !== "ssh:") parsed.username = "";
  parsed.search = "";
  parsed.hash = "";
  return parsed.toString();
}

/** Bundles the checked-out branch's history into `bundlePath`, when the folder is a whole checkout. */
export async function bundleGit(
  folder: string,
  bundlePath: string,
  signal?: AbortSignal,
): Promise<RelayGit | null> {
  const [top, head] = await Promise.all([
    gitValue(folder, ["rev-parse", "--show-toplevel"], signal),
    gitValue(folder, ["rev-parse", "--verify", "HEAD^{commit}"], signal),
  ]);
  if (top === undefined || head === undefined) return null;
  const [branch, remote, autocrlf, shallow, objects, realTop, realFolder] = await Promise.all([
    gitValue(folder, ["symbolic-ref", "--short", "-q", "HEAD"], signal),
    gitValue(folder, ["remote", "get-url", "origin"], signal),
    gitValue(folder, ["config", "core.autocrlf"], signal),
    gitValue(folder, ["rev-parse", "--is-shallow-repository"], signal),
    gitValue(folder, ["count-objects", "-v"], signal),
    NodeFSP.realpath(top),
    NodeFSP.realpath(folder),
  ]);
  const git = {
    branch: branch ?? null,
    head,
    remoteUrl: publicRemoteUrl(remote),
    autocrlf: autocrlf ?? null,
  };
  if (NodePath.relative(realTop, realFolder) !== "") {
    return { ...git, missing: "对话用的是仓库里的子文件夹" };
  }
  if (shallow === "true") return { ...git, missing: "这是不完整的浅克隆仓库" };
  const kilobytes = [...(objects ?? "").matchAll(/^size(?:-pack)?: (\d+)$/gm)].reduce(
    (sum, match) => sum + Number(match[1]),
    0,
  );
  const tooLarge = { ...git, missing: `Git 历史超过 ${MAX_GIT_BUNDLE_BYTES / MB} MB` };
  if (kilobytes * 1024 > MAX_GIT_BUNDLE_BYTES) return tooLarge;
  try {
    await runGit(folder, ["bundle", "create", "-q", bundlePath, "HEAD"], signal);
  } catch (error) {
    signal?.throwIfAborted();
    return { ...git, missing: `Git 历史打包失败：${gitErrorLine(error)}` };
  }
  return (await NodeFSP.stat(bundlePath)).size > MAX_GIT_BUNDLE_BYTES
    ? tooLarge
    : { ...git, missing: null };
}

const gitErrorLine = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split("\n").at(-1)?.slice(0, 200) ||
  "未知错误";

/**
 * Turns the restored folder into a checkout of the sender's commit. The working files stay as
 * they came, so uncommitted work shows up as changes, as it did there.
 */
export async function restoreGit(input: {
  readonly folder: string;
  readonly bundlePath: string;
  readonly git: RelayGit;
  /** Kept out of `git status`. */
  readonly exclude: string;
  readonly signal?: AbortSignal | undefined;
}): Promise<void> {
  const { folder, git, signal } = input;
  if (!/^[0-9a-f]{40,64}$/.test(git.head)) throw new Error("提交号格式不对");
  const branch =
    git.branch !== null &&
    (await gitValue(folder, ["check-ref-format", "--branch", git.branch], signal)) === git.branch
      ? git.branch
      : "relay";
  try {
    await runGit(folder, ["init", "-q"], signal);
    if (git.autocrlf !== null && /^(true|false|input)$/.test(git.autocrlf)) {
      await runGit(folder, ["config", "core.autocrlf", git.autocrlf], signal);
    }
    await runGit(folder, ["fetch", "-q", "--no-tags", input.bundlePath, "HEAD"], signal);
    await runGit(folder, ["update-ref", `refs/heads/${branch}`, git.head], signal);
    await runGit(folder, ["symbolic-ref", "HEAD", `refs/heads/${branch}`], signal);
    await runGit(folder, ["reset", "-q", "--mixed"], signal);
    if (git.remoteUrl !== null && !git.remoteUrl.startsWith("-")) {
      await runGit(folder, ["remote", "add", "origin", git.remoteUrl], signal);
    }
    await NodeFSP.appendFile(
      NodePath.join(folder, ".git", "info", "exclude"),
      `\n${input.exclude}\n`,
    );
  } catch (error) {
    // Half a repository is worse than none; the files themselves are complete.
    await NodeFSP.rm(NodePath.join(folder, ".git"), { recursive: true, force: true });
    signal?.throwIfAborted();
    throw new Error(gitErrorLine(error), { cause: error });
  }
}
