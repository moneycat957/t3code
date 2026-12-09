import { assert, describe, it } from "@effect/vitest";
import * as Effect from "effect/Effect";
import { vi } from "vite-plus/test";

import * as DesktopConfig from "../app/DesktopConfig.ts";
import {
  disableBuiltInUpdaterOnMac,
  isNewerVersion,
  parseUpdateRepository,
  pickMacRelease,
} from "./CompanyMacUpdates.ts";

vi.mock("electron", () => ({}));

const readDisableAutoUpdate = (env: NodeJS.ProcessEnv) =>
  Effect.gen(function* () {
    return (yield* DesktopConfig.DesktopConfig).disableAutoUpdate;
  }).pipe(Effect.provide(DesktopConfig.layerTest(env)));

describe("disableBuiltInUpdaterOnMac", () => {
  // Reads the switch the way the updater does, so an upstream rename makes this fail.
  it.effect("turns the built-in updater off on Mac only", () =>
    Effect.gen(function* () {
      const mac: NodeJS.ProcessEnv = {};
      disableBuiltInUpdaterOnMac(mac, "darwin");
      assert.isTrue(yield* readDisableAutoUpdate(mac));

      const windows: NodeJS.ProcessEnv = {};
      disableBuiltInUpdaterOnMac(windows, "win32");
      assert.isFalse(yield* readDisableAutoUpdate(windows));
    }),
  );
});

describe("parseUpdateRepository", () => {
  it("reads the GitHub owner and repository electron-builder writes", () => {
    const yml = [
      "owner: moneycat957",
      "repo: t3code",
      "provider: github",
      "releaseType: release",
      "updaterCacheDirName: t3code-updater",
    ].join("\n");
    assert.deepStrictEqual(parseUpdateRepository(yml), { owner: "moneycat957", repo: "t3code" });
  });

  it("ignores feeds that are not GitHub", () => {
    assert.isUndefined(parseUpdateRepository("provider: generic\nurl: https://example.com/"));
  });
});

describe("pickMacRelease", () => {
  const release = {
    tag_name: "v0.1.1501",
    assets: [
      { name: "T3-Code-0.1.1501-x64.exe", browser_download_url: "https://example.com/win.exe" },
      { name: "T3-Code-0.1.1501-arm64.dmg", browser_download_url: "https://example.com/arm.dmg" },
      { name: "T3-Code-0.1.1501-x64.dmg", browser_download_url: "https://example.com/intel.dmg" },
    ],
  };

  it("picks the installer for this Mac's chip", () => {
    assert.deepStrictEqual(pickMacRelease(release, "arm64"), {
      version: "0.1.1501",
      downloadUrl: "https://example.com/arm.dmg",
    });
    assert.strictEqual(pickMacRelease(release, "x64")?.downloadUrl, "https://example.com/intel.dmg");
  });

  it("offers nothing when the release has no Mac installer", () => {
    assert.isUndefined(pickMacRelease({ ...release, assets: release.assets.slice(0, 1) }, "arm64"));
    assert.isUndefined(pickMacRelease({ message: "Not Found" }, "arm64"));
  });
});

describe("isNewerVersion", () => {
  it("compares dotted versions number by number", () => {
    assert.isTrue(isNewerVersion("0.1.1501", "0.1.1500"));
    assert.isTrue(isNewerVersion("0.2.0", "0.1.1599"));
    assert.isFalse(isNewerVersion("0.1.1500", "0.1.1500"));
    assert.isFalse(isNewerVersion("0.1.1303", "0.1.1500"));
    assert.isFalse(isNewerVersion("0.1.1501-beta", "0.1.1500"));
  });
});
