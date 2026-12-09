// @effect-diagnostics globalTimers:off -- The new-version check is plain Electron code outside the Effect runtime.
/**
 * Company fork, Mac only. The Mac build is not code-signed, and macOS applies an update only when it
 * carries the same developer signature as the running app, so the built-in updater could download a
 * new version but never install it. On Mac it is switched off, and this module looks at the company
 * repository's latest release instead: when that release is newer and has an installer for this Mac,
 * a dialog offers to download it. Colleagues then replace the app; the activation stays.
 *
 * Plain Electron/Node code, like CompanyActivation.ts, so upstream merges stay trivial.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off - Runs outside the Effect services.
import * as NodeFS from "node:fs/promises";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Runs outside the Effect services.
import * as NodePath from "node:path";

import * as Electron from "electron";

const FIRST_CHECK_DELAY_MS = 30_000;
const CHECK_INTERVAL_MS = 6 * 60 * 60 * 1000;
const REQUEST_TIMEOUT_MS = 15_000;

/**
 * Call when the main bundle loads, next to CompanyPrivacy.disableUpstreamTelemetry and for the same
 * reason: the login-shell discovery writes back an environment copied at startup.
 */
export function disableBuiltInUpdaterOnMac(
  env: NodeJS.ProcessEnv,
  platform: NodeJS.Platform,
): void {
  if (platform === "darwin") env.T3CODE_DISABLE_AUTO_UPDATE = "true";
}

export interface UpdateRepository {
  readonly owner: string;
  readonly repo: string;
}

/** Owner and repository from electron-builder's app-update.yml, when it points at GitHub. */
export function parseUpdateRepository(appUpdateYml: string): UpdateRepository | undefined {
  const field = (name: string) =>
    appUpdateYml.match(new RegExp(`^${name}:\\s*["']?([A-Za-z0-9_.-]+)["']?\\s*$`, "m"))?.[1];
  const owner = field("owner");
  const repo = field("repo");
  return field("provider") === "github" && owner && repo ? { owner, repo } : undefined;
}

export interface MacRelease {
  readonly version: string;
  readonly downloadUrl: string;
}

const VERSION_PATTERN = /^\d+(\.\d+)*$/;

/** A GitHub release's version and its installer for this Mac (`arm64` or `x64`), if it has one. */
export function pickMacRelease(release: unknown, arch: string): MacRelease | undefined {
  if (typeof release !== "object" || release === null) return undefined;
  const { tag_name: tag, assets } = release as Record<string, unknown>;
  const version = typeof tag === "string" ? tag.replace(/^v/, "") : "";
  if (!VERSION_PATTERN.test(version) || !Array.isArray(assets)) return undefined;
  for (const asset of assets) {
    if (typeof asset !== "object" || asset === null) continue;
    const { name, browser_download_url: url } = asset as Record<string, unknown>;
    if (typeof name === "string" && typeof url === "string" && name.endsWith(`-${arch}.dmg`)) {
      return { version, downloadUrl: url };
    }
  }
  return undefined;
}

/** Whether dotted version `candidate` (like 0.1.1501) is newer than `current`. */
export function isNewerVersion(candidate: string, current: string): boolean {
  if (!VERSION_PATTERN.test(candidate) || !VERSION_PATTERN.test(current)) return false;
  const a = candidate.split(".").map(Number);
  const b = current.split(".").map(Number);
  for (let index = 0; index < Math.max(a.length, b.length); index += 1) {
    const difference = (a[index] ?? 0) - (b[index] ?? 0);
    if (difference !== 0) return difference > 0;
  }
  return false;
}

// An Intel build running through Rosetta on Apple silicon should move to the Apple silicon build.
const installerArch = () =>
  process.arch === "x64" && Electron.app.runningUnderARM64Translation ? "arm64" : process.arch;

async function checkOnce(appVersion: string, prompted: Set<string>): Promise<void> {
  const repository = parseUpdateRepository(
    await NodeFS.readFile(NodePath.join(process.resourcesPath, "app-update.yml"), "utf8"),
  );
  if (repository === undefined) return;
  // Electron's network stack, like CompanyActivation.ts: it follows the system proxy settings.
  const response = await Electron.net.fetch(
    `https://api.github.com/repos/${repository.owner}/${repository.repo}/releases/latest`,
    {
      headers: {
        Accept: "application/vnd.github+json",
        "User-Agent": `t3code-company/${appVersion}`,
      },
      signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
    },
  );
  if (!response.ok) return;
  const latest = pickMacRelease(await response.json(), installerArch());
  if (latest === undefined || prompted.has(latest.version)) return;
  if (!isNewerVersion(latest.version, appVersion)) return;
  // Once per version and launch: "Later" means this session, and the next launch asks again.
  prompted.add(latest.version);
  const options: Electron.MessageBoxOptions = {
    type: "info",
    buttons: ["下载新版", "以后再说"],
    defaultId: 0,
    cancelId: 1,
    title: "T3 Code 有新版本",
    message: `T3 Code 公司版有新版本 ${latest.version}`,
    detail:
      `你现在用的是 ${appVersion}。Mac 版不能自动更新：点「下载新版」下载安装包，` +
      "打开后把 T3 Code 拖进「应用程序」替换旧版，不用重新激活。",
  };
  const parent = Electron.BrowserWindow.getFocusedWindow();
  const { response: choice } = parent
    ? await Electron.dialog.showMessageBox(parent, options)
    : await Electron.dialog.showMessageBox(options);
  if (choice === 0) await Electron.shell.openExternal(latest.downloadUrl);
}

/** Starts the Mac new-version check: shortly after startup, then every six hours. */
export function startMacNewVersionCheck(options: {
  readonly appVersion: string;
  readonly isDevelopment: boolean;
}): void {
  if (process.platform !== "darwin" || options.isDevelopment || !Electron.app.isPackaged) return;
  const prompted = new Set<string>();
  // Offline, or GitHub unreachable: the next check tries again.
  const run = () => void checkOnce(options.appVersion, prompted).catch(() => undefined);
  setTimeout(run, FIRST_CHECK_DELAY_MS).unref();
  setInterval(run, CHECK_INTERVAL_MS).unref();
}
