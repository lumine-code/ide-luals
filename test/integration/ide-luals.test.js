const { describe, beforeEach, mock, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { resolver, serverContext, installContext } = require("../../spec/helpers/server-resolver");
const fs = require("node:fs");
const path = require("node:path");
const { createProject, removeProject } = require("../../spec/helpers/project");

describe("ide-luals adapter and installation", () => {
  let main, server, adapter, fixture, registration;
  beforeEach(async () => {
    const pkg = await lumine.packages.activatePackage("ide-luals");
    main = pkg.mainModule;
    server = require("../../lib/server");
    fixture = createProject();
    registration = { dispose: mock.fn() };
    main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return registration;
      },
    });
  });
  afterEach(async () => {
    for (const key of ["serverPath", "runtimeVersion", "libraryPaths", "globals"])
      lumine.config.unset(`ide-luals.${key}`);
    await lumine.packages.deactivatePackage("ide-luals");
    await removeProject(fixture.rootPath);
  });

  it("returns the provider edge and identifies the Lua grammar and managed tool", () => {
    assert.equal(
      main.consumeIde({
        registerAdapter() {
          return registration;
        },
      }),
      registration,
    );
    assert.deepEqual(adapter.grammarScopes, ["source.lua"]);
    assert.equal(adapter.languageId, "lua");
    assert.equal(adapter.sessionScope, "project-root");
    assert.equal(typeof adapter.installServer, "function");
    assert.equal(typeof adapter.latestServerVersion, "function");
  });
  it("exposes native settings sections and preserves unset runtime defaults", () => {
    assert.equal(adapter.getSettings().Lua.runtime, undefined);
    assert.deepEqual(adapter.getSettings().Lua.hint, { enable: true });
    assert.deepEqual(adapter.getSettings().files.associations, {
      "*.rockspec": "lua",
    });
    assert.equal(adapter.getWorkspaceConfiguration, undefined);
    lumine.config.set("ide-luals.runtimeVersion", "LuaJIT");
    lumine.config.set("ide-luals.globals", ["application"]);
    lumine.config.set("ide-luals.libraryPaths", [fixture.rootPath]);
    assert.deepEqual(adapter.getSettings().Lua.runtime, { version: "LuaJIT" });
    assert.deepEqual(adapter.getSettings().Lua.diagnostics.globals, ["application"]);
    assert.deepEqual(adapter.getSettings().Lua.workspace.library, [fixture.rootPath]);
  });
  it("keeps logs and generated metadata outside a user-selected distribution", async () => {
    lumine.config.set("ide-luals.serverPath", process.execPath);
    const launch = await adapter.resolveServer(
      serverContext({
        rootPath: fixture.rootPath,
        configDirPath: path.join(fixture.rootPath, "config"),
      }),
    );
    assert.equal(launch.command, process.execPath);
    assert.equal(launch.cwd, fixture.rootPath);
    assert.equal(launch.transport, "stdio");
    for (const argument of launch.args) {
      const directory = argument.slice(argument.indexOf("=") + 1);
      assert.equal(directory.startsWith(path.join(fixture.rootPath, "config")), true);
      assert.equal(fs.statSync(directory).isDirectory(), true);
    }
  });
  it("prefers explicit paths over a managed executable and rejects directories", async () => {
    const context = {
      rootPath: fixture.rootPath,
      configDirPath: fixture.rootPath,
      managedServer: { binaryPath: "ignored", version: "3.19.1" },
    };
    assert.equal(
      (await server.resolveServer(serverContext(context), process.execPath)).command,
      process.execPath,
    );
    await assert.rejects(server.resolveServer(serverContext(context), fixture.rootPath), {
      message: /must name a file/,
    });
  });
  it("reports a missing executable through the shared client", async (t) => {
    t.mock.method(resolver, "select", async () => null);
    const missing = mock.fn();
    main.consumeIde({
      registerAdapter(value) {
        adapter = value;
        return registration;
      },
      reportMissingServer: missing,
    });
    assert.equal(await adapter.resolveServer(serverContext({ rootPath: fixture.rootPath })), null);
    assert.equal(missing.mock.callCount(), 1);
    const [id, details] = missing.mock.calls.at(-1).arguments;
    assert.equal(id, "ide-luals");
    assert.ok(details.description.includes("complete distribution"));
  });
  it("selects only real release targets and refuses invalid version paths", () => {
    for (const [platform, arch] of [
      ["win32", "x64"],
      ["win32", "ia32"],
      ["linux", "x64"],
      ["linux", "arm64"],
      ["darwin", "x64"],
      ["darwin", "arm64"],
    ])
      assert.ok(
        server.assetFor({ platform, arch, version: "3.19.1" }).includes(`${platform}-${arch}`),
      );
    assert.equal(server.assetFor({ platform: "win32", arch: "arm64", version: "3.19.1" }), null);
    assert.equal(server.assetFor({ platform: "linux", arch: "x64", version: "../main" }), null);
  });
  it("requires a published digest before downloading a managed release", async () => {
    const asset = server.assetFor({
      platform: process.platform,
      arch: process.arch,
      version: "3.19.1",
    });
    const api = {
      githubReleaseByTag: async () => ({
        version: "3.19.1",
        assets: [{ name: asset, url: "unused" }],
      }),
      downloadFile: mock.fn(),
    };
    await assert.rejects(
      server.installServer(
        installContext({ storagePath: fixture.rootPath, version: "3.19.1", api }),
      ),
      { message: /SHA256/ },
    );
    assert.equal(api.downloadFile.mock.callCount(), 0);
  });
  it("rejects an incomplete distribution even when its executable was downloaded", async () => {
    const asset = server.assetFor({
      platform: process.platform,
      arch: process.arch,
      version: "3.19.1",
    });
    const api = {
      githubReleaseByTag: async () => ({
        version: "3.19.1",
        assets: [{ name: asset, url: "unused", digest: "sha256:" + "a".repeat(64) }],
      }),
      downloadFile: async () => {},
      setServerInstallationStatus() {},
    };
    await assert.rejects(
      server.installServer(
        installContext({ storagePath: fixture.rootPath, version: "3.19.1", api }),
      ),
    );
  });
  it("publishes one manifest-named background tip", () => {
    const tips = main.provideBackgroundTips();
    assert.equal(tips.packageName, "ide-luals");
    assert.equal(tips.tips.length, 1);
    assert.ok(tips.tips[0].includes(".luarc.json"));
  });
});
