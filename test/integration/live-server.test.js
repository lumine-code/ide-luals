const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const path = require("node:path");
const { createGithubFetch } = require("../../spec/helpers/github-fetch");
const { LiveLspClient } = require("../../spec/helpers/live-lsp-client");
const { createProject, removeProject } = require("../../spec/helpers/project");
const exercise = require("../../spec/helpers/exercise-server");
const { findOnPath } = require("../../spec/helpers/server-resolver");

describe("ide-luals real LuaLS protocol", () => {
  let serverPath, fixture, client, adapter;
  before(
    async () => {
      serverPath = process.env.LUALS_PATH || (await findOnPath("lua-language-server"));
      if (process.env.REQUIRE_LUALS && !serverPath)
        throw new Error("CI requires a real LuaLS executable");
    },
    { timeout: 60000 },
  );

  beforeEach(
    async () => {
      if (!serverPath) return;

      fixture = createProject();
      lumine.config.set("ide-luals.serverPath", serverPath);
      const main = (await lumine.packages.activatePackage("ide-luals")).mainModule;
      main.consumeIde({
        registerAdapter(value) {
          adapter = value;
          client = new LiveLspClient(value, fixture.rootPath);
          return { dispose() {} };
        },
      });
    },
    { timeout: 60000 },
  );
  afterEach(
    async () => {
      if (!fixture) return;
      await client.stop();
      lumine.config.unset("ide-luals.serverPath");
      lumine.config.unset("ide-luals.runtimeVersion");
      await lumine.packages.deactivatePackage("ide-luals");
      await removeProject(fixture.rootPath);
    },
    { timeout: 60000 },
  );
  const start = async () => {
    const result = await client.start();
    assert.equal(result.serverInfo.version, process.env.LUALS_VERSION || "3.19.2");
    await exercise.openProject(client, fixture);
  };
  for (const [description, check] of [
    [
      "completes and resolves documented modules with UTF-16 hover and signature help",
      "intelligence",
    ],
    ["navigates definitions and types and renames both modules after emoji", "navigationAndRename"],
    ["publishes and clears real diagnostics after a document change", "diagnostics"],
    [
      "serves document and project symbols plus file, range and typed formatting",
      "symbolsAndFormat",
    ],
    ["executes real fixes and returns hints and semantic tokens", "actionsHintsAndTokens"],
    [
      "provides useful reference-count labels and folding without unsupported hierarchies",
      "lensesAndFolding",
    ],
  ])
    it(description, { timeout: 60000 }, async (t) => {
      if (!serverPath) return t.skip("LuaLS is not available.");
      await start();
      await exercise[check](client, fixture);
    });
  it(
    "preserves the project's Lua version ahead of an editor fallback",
    { timeout: 60000 },
    async (t) => {
      if (!serverPath) return t.skip("LuaLS is not available.");
      lumine.config.set("ide-luals.runtimeVersion", "Lua 5.1");
      await start();
      // LuaLS's custom command expects the same canonical URI it emits in its
      // own actions. Standard document requests accept native drive spellings.
      const declaration = await client.request("textDocument/definition", {
        textDocument: { uri: fixture.uris.main },
        position: require("../../spec/helpers/project").position(fixture.texts.main, "greet(", 2),
      });
      assert.equal(
        await client.request("workspace/executeCommand", {
          command: "lua.getConfig",
          arguments: [{ uri: declaration[0].targetUri, key: "Lua.runtime.version" }],
        }),
        "Lua 5.4",
      );
    },
  );
  it(
    "analyzes LuaRocks files with diagnostics, formatting and Unicode symbol edits",
    { timeout: 60000 },
    async (t) => {
      if (!serverPath) return t.skip("LuaLS is not available.");
      await start();
      const position = require("../../spec/helpers/project").position;
      const params = {
        textDocument: { uri: fixture.uris.rockspec },
        position: position(fixture.texts.rockspec, 'greeting("Ada"', 2),
      };
      assert.ok(
        JSON.stringify(await client.request("textDocument/hover", params)).includes("greeting"),
      );
      const edits = await client.request("textDocument/rename", { ...params, newName: "welcome" });
      const changes = Object.entries(edits.changes).find(([uri]) =>
        exercise.sameUri(uri, fixture.uris.rockspec),
      )[1];
      assert.equal(changes.length, 2);
      assert.equal(
        changes.some(
          ({ range }) =>
            range.start.line === params.position.line &&
            range.start.character === position(fixture.texts.rockspec, 'greeting("Ada"').character,
        ),
        true,
      );
      assert.ok(
        (
          await client.request("textDocument/formatting", {
            textDocument: params.textDocument,
            options: { tabSize: 4, insertSpaces: true },
          })
        ).length > 0,
      );
      await client.waitFor(
        () =>
          client
            .messages("textDocument/publishDiagnostics")
            .some(
              ({ params }) =>
                exercise.sameUri(params.uri, fixture.uris.rockspec) &&
                params.diagnostics.some(({ code }) => code === "undefined-global"),
            ),
        "LuaRocks diagnostics",
      );
    },
  );
  it(
    "installs the checksum-verified full distribution through the hub and runs its managed copy",
    {
      timeout: 60000,
      skip:
        !process.env.CI &&
        !process.env.REQUIRE_LUALS &&
        process.env.LUMINE_TEST_MANAGED_INSTALL !== "1" &&
        "Set LUMINE_TEST_MANAGED_INSTALL=1 to download and install the LuaLS archive.",
    },
    async (t) => {
      if (!serverPath) return t.skip("LuaLS is not available.");
      const packagePath = (await lumine.packages.loadPackage("ide")).path;
      const ManagedServers = require(path.join(packagePath, "lib", "managed-servers"));
      const Manager = require(path.join(packagePath, "lib", "language-server-manager"));
      const manager = new Manager();
      t.mock.method(manager, "reattachAll", async () => {});
      const managed = new ManagedServers(manager, {
        storageRoot: path.join(fixture.directory, "managed"),
        fetchUrl: createGithubFetch({ token: process.env.LUMINE_TEST_GITHUB_TOKEN }),
        githubToken: process.env.LUMINE_TEST_GITHUB_TOKEN,
      });
      manager.setManagedServers(managed);
      manager.registerAdapter(adapter);
      try {
        const record = await managed.install(adapter.id, {
          version: process.env.LUALS_VERSION || "3.19.2",
        });
        assert.equal(record.version, process.env.LUALS_VERSION || "3.19.2");
        const installed = managed.installFor(adapter);
        for (const file of ["main.lua", "LICENSE"])
          assert.equal(fs.statSync(path.join(installed.directory, file)).isFile(), true);
        lumine.config.set("ide-luals.serverPath", "");
        await client.start(installed);
        await exercise.openProject(client, fixture);
        await exercise.intelligence(client, fixture);
        await exercise.symbolsAndFormat(client, fixture);
      } finally {
        await client.stop();
        await manager.deactivate();
      }
    },
  );
});
