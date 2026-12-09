// Launch check for the unsigned Mac build, run by company-release.yml on the GitHub Mac runner:
//
//   node company/scripts/mac-launch-check.mjs <app executable> <output dir>
//
// Starts the app with its own T3CODE_HOME, waits for the activation window and screenshots it.
// With TEST_ACTIVATION_CODE set (a throwaway code for a test person, deleted after the run), it also
// activates, waits for the main window, checks that it is in Chinese and screenshots it.
// Exits with 1 when anything fails. HOME stays real: on macOS a fake HOME has no login keychain.
import { spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const [executable, outDir] = process.argv.slice(2);
if (!executable || !outDir) {
  console.error("usage: mac-launch-check.mjs <app executable> <output dir>");
  process.exit(2);
}
const PORT = 9333;
mkdirSync(outDir, { recursive: true });

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const child = spawn(executable, [`--remote-debugging-port=${PORT}`], {
  stdio: ["ignore", "inherit", "inherit"],
  env: { ...process.env, T3CODE_HOME: mkdtempSync(join(tmpdir(), "t3-company-launch-")) },
});
let exited = false;
child.once("exit", (code, signal) => {
  exited = true;
  console.log(`app exited: ${code ?? signal}`);
});

async function pages() {
  try {
    const response = await fetch(`http://127.0.0.1:${PORT}/json/list`);
    return (await response.json()).filter((target) => target.type === "page");
  } catch {
    return [];
  }
}

async function waitForPage(matches, what, timeoutMs) {
  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (exited) throw new Error(`the app exited while waiting for ${what}`);
    const page = (await pages()).find(matches);
    if (page) return page;
    await sleep(1000);
  }
  throw new Error(`no ${what} within ${timeoutMs / 1000} s`);
}

async function connect(page) {
  const ws = new WebSocket(page.webSocketDebuggerUrl);
  await new Promise((resolve, reject) => {
    ws.addEventListener("open", resolve, { once: true });
    ws.addEventListener("error", reject, { once: true });
  });
  let nextId = 1;
  const pending = new Map();
  ws.addEventListener("message", (event) => {
    const message = JSON.parse(String(event.data));
    if (message.id && pending.has(message.id)) {
      pending.get(message.id)(message);
      pending.delete(message.id);
    }
  });
  const send = (method, params = {}) =>
    new Promise((resolve) => {
      const id = nextId++;
      pending.set(id, resolve);
      ws.send(JSON.stringify({ id, method, params }));
    });
  return {
    send,
    evaluate: async (expression) =>
      (await send("Runtime.evaluate", { expression, returnByValue: true, awaitPromise: true }))
        .result?.result?.value,
    screenshot: async (name) => {
      const shot = await send("Page.captureScreenshot", { format: "png" });
      writeFileSync(join(outDir, name), Buffer.from(shot.result.data, "base64"));
    },
    close: () => ws.close(),
  };
}

let failed = false;
try {
  const activationPage = await waitForPage(
    (page) => page.title.includes("激活"),
    "activation window",
    120_000,
  );
  const activation = await connect(activationPage);
  await sleep(1500);
  console.log(`activation window: ${JSON.stringify(await activation.evaluate("document.body.innerText"))}`);
  await activation.screenshot("1-activation.png");

  const code = process.env.TEST_ACTIVATION_CODE?.trim();
  if (code) {
    await activation.evaluate("document.querySelector('input').focus()");
    await activation.send("Input.insertText", { text: code });
    const enter = { key: "Enter", code: "Enter", windowsVirtualKeyCode: 13 };
    await activation.send("Input.dispatchKeyEvent", { type: "keyDown", ...enter, text: "\r" });
    await activation.send("Input.dispatchKeyEvent", { type: "keyUp", ...enter });
    activation.close();

    const mainPage = await waitForPage(
      (page) => page.url.startsWith("t3code://app"),
      "main window after activation",
      180_000,
    );
    const main = await connect(mainPage);
    // The window first shows only the logo. The Intel runner has no GPU and renders in software,
    // so the interface can take far longer to appear there than on a real Mac.
    const readInfo = async () =>
      JSON.parse(
        await main.evaluate(
          "JSON.stringify({ lang: document.documentElement.lang, text: document.body.innerText.slice(0, 300) })",
        ),
      );
    const loadStart = Date.now();
    let info = { lang: "", text: "" };
    while (Date.now() - loadStart < 180_000) {
      info = await readInfo().catch(() => info);
      if (info.text.trim() !== "") break;
      await sleep(2000);
    }
    console.log(`main window showed text after ${Math.round((Date.now() - loadStart) / 1000)} s`);
    await sleep(3000);
    info = await readInfo().catch(() => info);
    console.log(`main window: ${JSON.stringify(info)}`);
    await main.screenshot("2-main.png");
    main.close();
    if (info.text.trim() === "") throw new Error("main window still shows no text after 180 s");
    if (info.lang !== "zh") throw new Error(`main window language is "${info.lang}", not zh`);
  } else {
    activation.close();
  }
  console.log("launch check passed");
} catch (error) {
  failed = true;
  console.error(`launch check failed: ${error instanceof Error ? error.message : String(error)}`);
} finally {
  child.kill("SIGTERM");
  await sleep(3000);
  if (!exited) child.kill("SIGKILL");
}
process.exit(failed ? 1 : 0);
