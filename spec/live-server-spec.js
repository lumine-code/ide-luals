const fs = require("node:fs");
const path = require("node:path");
const { createGithubFetch } = require("./helpers/github-fetch");
const { LiveLspClient } = require("./helpers/live-lsp-client");
const { createProject, removeProject } = require("./helpers/project");
const exercise = require("./helpers/exercise-server");
const { findOnPath } = require("./helpers/server-resolver");

describe("ide-luals real LuaLS protocol", () => {
  let serverPath, fixture, client, adapter, timeout;
  beforeAll(async () => {
    timeout = jasmine.DEFAULT_TIMEOUT_INTERVAL;
    jasmine.DEFAULT_TIMEOUT_INTERVAL = 60000;
    serverPath = process.env.LUALS_PATH || (await findOnPath("lua-language-server"));
    if (process.env.REQUIRE_LUALS && !serverPath)
      throw new Error("CI requires a real LuaLS executable");
  });
  afterAll(() => {
    jasmine.DEFAULT_TIMEOUT_INTERVAL = timeout;
  });
  beforeEach(async () => {
    if (!serverPath) pending("LuaLS is not available.");
    jasmine.useRealClock();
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
  });
  afterEach(async () => {
    if (!fixture) return;
    await client.stop();
    lumine.config.unset("ide-luals.serverPath");
    lumine.config.unset("ide-luals.runtimeVersion");
    await lumine.packages.deactivatePackage("ide-luals");
    await removeProject(fixture.rootPath);
  });
  const start = async () => {
    const result = await client.start();
    expect(result.serverInfo.version).toBe(process.env.LUALS_VERSION || "3.19.2");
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
    it(description, async () => {
      await start();
      await exercise[check](client, fixture);
    });
  it("preserves the project's Lua version ahead of an editor fallback", async () => {
    lumine.config.set("ide-luals.runtimeVersion", "Lua 5.1");
    await start();
    // LuaLS's custom command expects the same canonical URI it emits in its
    // own actions. Standard document requests accept native drive spellings.
    const declaration = await client.request("textDocument/definition", {
      textDocument: { uri: fixture.uris.main },
      position: require("./helpers/project").position(fixture.texts.main, "greet(", 2),
    });
    expect(
      await client.request("workspace/executeCommand", {
        command: "lua.getConfig",
        arguments: [{ uri: declaration[0].targetUri, key: "Lua.runtime.version" }],
      }),
    ).toBe("Lua 5.4");
  });
  it("analyzes LuaRocks files with diagnostics, formatting and Unicode symbol edits", async () => {
    await start();
    const position = require("./helpers/project").position;
    const params = {
      textDocument: { uri: fixture.uris.rockspec },
      position: position(fixture.texts.rockspec, 'greeting("Ada"', 2),
    };
    expect(JSON.stringify(await client.request("textDocument/hover", params))).toContain(
      "greeting",
    );
    const edits = await client.request("textDocument/rename", { ...params, newName: "welcome" });
    const changes = Object.entries(edits.changes).find(([uri]) =>
      exercise.sameUri(uri, fixture.uris.rockspec),
    )[1];
    expect(changes.length).toBe(2);
    expect(
      changes.some(
        ({ range }) =>
          range.start.line === params.position.line &&
          range.start.character === position(fixture.texts.rockspec, 'greeting("Ada"').character,
      ),
    ).toBe(true);
    expect(
      (
        await client.request("textDocument/formatting", {
          textDocument: params.textDocument,
          options: { tabSize: 4, insertSpaces: true },
        })
      ).length,
    ).toBeGreaterThan(0);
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
  });
  it("installs the checksum-verified full distribution through the hub and runs its managed copy", async () => {
    const packagePath = (await lumine.packages.loadPackage("ide")).path;
    const ManagedServers = require(path.join(packagePath, "lib", "managed-servers"));
    const Manager = require(path.join(packagePath, "lib", "language-server-manager"));
    const manager = new Manager();
    spyOn(manager, "reattachAll").and.resolveTo();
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
      expect(record.version).toBe(process.env.LUALS_VERSION || "3.19.2");
      const installed = managed.installFor(adapter);
      for (const file of ["main.lua", "LICENSE"])
        expect(fs.statSync(path.join(installed.directory, file)).isFile()).toBe(true);
      lumine.config.set("ide-luals.serverPath", "");
      await client.start(installed);
      await exercise.openProject(client, fixture);
      await exercise.intelligence(client, fixture);
      await exercise.symbolsAndFormat(client, fixture);
    } finally {
      await client.stop();
      await manager.deactivate();
    }
  });
});
