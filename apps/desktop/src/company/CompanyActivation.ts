/**
 * Company fork: before the local backend starts, make sure this machine is activated with a
 * company activation code. The code is exchanged for a device token and stored in
 * `<baseDir>/company/activation.json`; the bundled server reads it to report token usage.
 *
 * Plain Electron/Node code on purpose: no preload or IPC, so upstream merges stay trivial.
 * The window talks to the main process by opening `t3-company-activate://submit?code=...`
 * and `t3-company-activate://done`, which the window-open handler intercepts.
 */
// @effect-diagnostics-next-line nodeBuiltinImport:off - Runs before the Effect services are needed.
import * as NodeCrypto from "node:crypto";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Runs before the Effect services are needed.
import * as NodeFS from "node:fs/promises";
import * as NodeOS from "node:os";
// @effect-diagnostics-next-line nodeBuiltinImport:off - Runs before the Effect services are needed.
import * as NodePath from "node:path";

import * as Electron from "electron";

export const DEFAULT_COMPANY_SERVER_URL = "http://119.28.161.112/t3usage";
const SUBMIT_URL_PREFIX = "t3-company-activate://submit";
const DONE_URL = "t3-company-activate://done";
const STATUS_TIMEOUT_MS = 5_000;
const ACTIVATE_TIMEOUT_MS = 20_000;

interface StoredActivation {
  readonly deviceId: string;
  readonly deviceToken?: string;
  readonly personName?: string;
  readonly serverUrl?: string;
}

export interface CompanyActivationOptions {
  readonly baseDir: string;
  readonly appVersion: string;
  readonly isDevelopment: boolean;
}

function serverUrlFromEnv(): string {
  const configured = process.env.T3CODE_COMPANY_SERVER_URL?.trim();
  return (configured && /^https?:\/\//.test(configured) ? configured : DEFAULT_COMPANY_SERVER_URL)
    .replace(/\/+$/, "");
}

async function readActivation(filePath: string): Promise<StoredActivation | undefined> {
  try {
    const data: unknown = JSON.parse(await NodeFS.readFile(filePath, "utf8"));
    if (typeof data !== "object" || data === null) return undefined;
    const record = data as Record<string, unknown>;
    if (typeof record.deviceId !== "string" || record.deviceId.length === 0) return undefined;
    return {
      deviceId: record.deviceId,
      ...(typeof record.deviceToken === "string" ? { deviceToken: record.deviceToken } : {}),
      ...(typeof record.personName === "string" ? { personName: record.personName } : {}),
      ...(typeof record.serverUrl === "string" ? { serverUrl: record.serverUrl } : {}),
    };
  } catch {
    return undefined;
  }
}

async function writeActivation(filePath: string, activation: StoredActivation): Promise<void> {
  await NodeFS.mkdir(NodePath.dirname(filePath), { recursive: true });
  const tempPath = `${filePath}.tmp`;
  await NodeFS.writeFile(tempPath, `${JSON.stringify(activation, null, 2)}\n`, { mode: 0o600 });
  await NodeFS.rename(tempPath, filePath);
}

async function fetchJson(
  url: string,
  init: { method: "GET" | "POST"; token?: string; body?: unknown },
  timeoutMs: number,
): Promise<{ status: number; data: Record<string, unknown> }> {
  const headers: Record<string, string> = {};
  if (init.token) headers.Authorization = `Bearer ${init.token}`;
  if (init.body !== undefined) headers["Content-Type"] = "application/json";
  const response = await Electron.net.fetch(url, {
    method: init.method,
    headers,
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    signal: AbortSignal.timeout(timeoutMs),
  });
  const data: unknown = await response.json().catch(() => ({}));
  return {
    status: response.status,
    data: typeof data === "object" && data !== null ? (data as Record<string, unknown>) : {},
  };
}

type StatusCheck = "valid" | "revoked" | "unreachable";

async function checkStatus(activation: StoredActivation, serverUrl: string): Promise<StatusCheck> {
  try {
    const result = await fetchJson(
      `${serverUrl}/api/v1/status`,
      { method: "GET", token: activation.deviceToken! },
      STATUS_TIMEOUT_MS,
    );
    if (result.status === 200) return "valid";
    if (result.status === 401) return "revoked";
    return "unreachable";
  } catch {
    return "unreachable";
  }
}

const ACTIVATION_PAGE = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src 'unsafe-inline'; script-src 'unsafe-inline'">
<title>激活 T3 Code</title>
<style>
  :root { color-scheme: light; --bg:#ffffff; --fg:#191919; --muted:#666666; --border:#d9d9d6; --accent:#257de0; --err:#c0392b; --ok:#1e7b34; }
  @media (prefers-color-scheme: dark) { :root { color-scheme: dark; --bg:#191919; --fg:#efefef; --muted:#9c9c9c; --border:#3a3a3a; --accent:#338ced; --err:#eb6263; --ok:#3fbf5f; } }
  * { box-sizing: border-box; }
  body { margin: 0; background: var(--bg); color: var(--fg); font: 14px/1.6 system-ui, "Segoe UI", "PingFang SC", "Microsoft YaHei", sans-serif; }
  main { padding: 28px 28px 20px; }
  h1 { font-size: 18px; margin: 0 0 6px; }
  .lead { margin: 0 0 18px; color: var(--muted); }
  form { display: flex; gap: 8px; }
  input { flex: 1; min-width: 0; font: inherit; font-size: 16px; letter-spacing: 1px; padding: 8px 10px; border: 1px solid var(--border); border-radius: 8px; background: var(--bg); color: var(--fg); text-transform: uppercase; }
  input:focus { outline: 2px solid var(--accent); outline-offset: -1px; }
  button { font: inherit; padding: 8px 18px; border: 0; border-radius: 8px; background: var(--accent); color: #fff; cursor: pointer; }
  button:disabled, input:disabled { opacity: .6; cursor: default; }
  #msg { min-height: 1.6em; margin: 12px 0 0; }
  #msg.error { color: var(--err); }
  #msg.ok { color: var(--ok); }
  .note { margin: 18px 0 0; padding-top: 12px; border-top: 1px solid var(--border); color: var(--muted); font-size: 12px; }
</style>
</head>
<body>
<main>
  <h1>激活 T3 Code（公司版）</h1>
  <p class="lead">请输入管理员发给你的激活码。每台电脑激活一次，以后启动不用再输。</p>
  <form id="form">
    <input id="code" placeholder="T3-XXXX-XXXX-XXXX" autocomplete="off" spellcheck="false" autofocus>
    <button id="submit" type="submit">激活</button>
  </form>
  <p id="msg" role="alert"></p>
  <p class="note">激活后，本机会定期把 T3 Code 的 token 用量（日期、模型名和数量）发到公司服务器，不包含对话内容、代码和文件。</p>
</main>
<script>
  const form = document.getElementById("form");
  const input = document.getElementById("code");
  const button = document.getElementById("submit");
  const msg = document.getElementById("msg");
  function setBusy(busy) { input.disabled = busy; button.disabled = busy; }
  form.addEventListener("submit", (event) => {
    event.preventDefault();
    const code = input.value.trim();
    if (!code) { msg.className = "error"; msg.textContent = "请输入激活码"; input.focus(); return; }
    setBusy(true);
    msg.className = "";
    msg.textContent = "正在激活…";
    window.open("${SUBMIT_URL_PREFIX}?code=" + encodeURIComponent(code));
  });
  window.__t3Fail = (text) => { setBusy(false); msg.className = "error"; msg.textContent = text; input.focus(); input.select(); };
  window.__t3Done = (name) => {
    msg.className = "ok";
    msg.textContent = "激活成功，" + name + "，正在启动 T3 Code…";
    setTimeout(() => window.open("${DONE_URL}"), 900);
  };
  window.__t3Notice = (text) => { msg.className = "error"; msg.textContent = text; };
</script>
</body>
</html>`;

async function activate(
  code: string,
  deviceId: string,
  serverUrl: string,
  appVersion: string,
): Promise<{ ok: true; token: string; personName: string } | { ok: false; message: string }> {
  try {
    const result = await fetchJson(
      `${serverUrl}/api/v1/activate`,
      {
        method: "POST",
        body: {
          code,
          deviceId,
          deviceName: NodeOS.hostname(),
          os: `${process.platform} ${NodeOS.release()}`,
          appVersion,
        },
      },
      ACTIVATE_TIMEOUT_MS,
    );
    const token = result.data.deviceToken;
    const person = result.data.person as Record<string, unknown> | undefined;
    if (result.status === 200 && typeof token === "string") {
      return {
        ok: true,
        token,
        personName: typeof person?.name === "string" ? person.name : "",
      };
    }
    const message = result.data.message;
    return {
      ok: false,
      message: typeof message === "string" ? message : `激活失败（服务器返回 ${result.status}）`,
    };
  } catch {
    return { ok: false, message: "连不上公司服务器，请检查网络后重试" };
  }
}

/**
 * The app quits when its last window closes, and at this point the activation window is the
 * only one. So it stays up ("正在启动…") until another window has been shown, then goes away.
 */
function destroyWhenAnotherWindowShows(activationWindow: Electron.BrowserWindow): void {
  const onCreated = (_event: Electron.Event, window: Electron.BrowserWindow) => {
    if (window === activationWindow) return;
    const done = () => {
      Electron.app.removeListener("browser-window-created", onCreated);
      if (!activationWindow.isDestroyed()) activationWindow.destroy();
    };
    if (window.isVisible()) done();
    else window.once("show", done);
  };
  Electron.app.on("browser-window-created", onCreated);
}

function promptForActivation(input: {
  readonly activationPath: string;
  readonly deviceId: string;
  readonly serverUrl: string;
  readonly appVersion: string;
  readonly notice?: string;
}): Promise<boolean> {
  return new Promise((resolve) => {
    let activated = false;
    let busy = false;
    let handedOver = false;
    const activationWindow = new Electron.BrowserWindow({
      width: 480,
      height: 380,
      resizable: false,
      maximizable: false,
      fullscreenable: false,
      autoHideMenuBar: true,
      title: "激活 T3 Code",
      show: false,
      webPreferences: {
        sandbox: true,
        contextIsolation: true,
        nodeIntegration: false,
      },
    });
    activationWindow.setMenu(null);
    const run = (script: string) => {
      if (!activationWindow.isDestroyed()) void activationWindow.webContents.executeJavaScript(script).catch(() => {});
    };
    const handOver = () => {
      if (handedOver) return;
      handedOver = true;
      destroyWhenAnotherWindowShows(activationWindow);
      resolve(true);
    };

    activationWindow.webContents.on("will-navigate", (event) => event.preventDefault());
    activationWindow.webContents.setWindowOpenHandler(({ url }) => {
      if (url === DONE_URL && activated) {
        handOver();
      } else if (url.startsWith(SUBMIT_URL_PREFIX) && !busy) {
        busy = true;
        const code = new URL(url).searchParams.get("code")?.trim() ?? "";
        void activate(code, input.deviceId, input.serverUrl, input.appVersion).then(
          async (result) => {
            if (!result.ok) {
              busy = false;
              run(`window.__t3Fail(${JSON.stringify(result.message)})`);
              return;
            }
            try {
              await writeActivation(input.activationPath, {
                deviceId: input.deviceId,
                deviceToken: result.token,
                personName: result.personName,
                serverUrl: input.serverUrl,
              });
            } catch {
              busy = false;
              run(`window.__t3Fail(${JSON.stringify("激活成功但保存失败，请检查磁盘权限后重试")})`);
              return;
            }
            activated = true;
            run(`window.__t3Done(${JSON.stringify(result.personName)})`);
          },
        );
      }
      return { action: "deny" };
    });
    activationWindow.once("ready-to-show", () => {
      activationWindow.show();
      if (input.notice) run(`window.__t3Notice(${JSON.stringify(input.notice)})`);
    });
    // Closing it after a successful activation must not quit the app: hide it and carry on.
    // A real quit (tray, shutdown) still closes it.
    let appQuitting = false;
    Electron.app.once("before-quit", () => {
      appQuitting = true;
    });
    activationWindow.on("close", (event) => {
      if (!activated || appQuitting) return;
      event.preventDefault();
      activationWindow.hide();
      handOver();
    });
    activationWindow.on("closed", () => resolve(activated));
    void activationWindow.loadURL(`data:text/html;charset=utf-8,${encodeURIComponent(ACTIVATION_PAGE)}`);
  });
}

export type CompanyActivationResult =
  /** Activated, or the server was unreachable: start normally. */
  | { readonly kind: "ready" }
  /** The colleague closed the activation window without activating: quit. */
  | { readonly kind: "cancelled" }
  /** Something unexpected broke the check: log it and start normally. */
  | { readonly kind: "check-failed"; readonly error: unknown };

export async function ensureCompanyActivation(
  options: CompanyActivationOptions,
): Promise<CompanyActivationResult> {
  if (options.isDevelopment && process.env.T3CODE_COMPANY_ACTIVATION !== "on") {
    return { kind: "ready" };
  }
  try {
    const activationPath = NodePath.join(options.baseDir, "company", "activation.json");
    const stored = await readActivation(activationPath);
    const serverUrl = (stored?.serverUrl ?? serverUrlFromEnv()).replace(/\/+$/, "");
    let notice: string | undefined;

    if (stored?.deviceToken) {
      const status = await checkStatus(stored, serverUrl);
      // Offline starts keep working; usage is uploaded once the server is reachable again.
      if (status !== "revoked") return { kind: "ready" };
      await writeActivation(activationPath, { deviceId: stored.deviceId });
      notice = "这台电脑已被管理员移除，或激活码已停用，请重新输入激活码";
    }

    const activated = await promptForActivation({
      activationPath,
      deviceId: stored?.deviceId ?? NodeCrypto.randomUUID(),
      serverUrl: stored?.deviceToken ? serverUrl : serverUrlFromEnv(),
      appVersion: options.appVersion,
      ...(notice === undefined ? {} : { notice }),
    });
    return activated ? { kind: "ready" } : { kind: "cancelled" };
  } catch (error) {
    return { kind: "check-failed", error };
  }
}
