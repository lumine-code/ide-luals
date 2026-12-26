const { describe, before, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs");
const { Point } = require("lumine");
const { createProject, removeProject, position } = require("../../spec/helpers/project");
const { sameUri } = require("../../spec/helpers/exercise-server");
const { findOnPath } = require("../../spec/helpers/server-resolver");
const until = async (check, label) => {
  const deadline = Date.now() + 30000;
  while (Date.now() < deadline) {
    const result = await check();
    if (result) return result;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  throw new Error(`${label} timed out`);
};

describe("ide-luals actual editor routing", () => {
  let serverPath, fixture, editors, service, paths, published, subscription;
  before(
    async () => {
      serverPath = process.env.LUALS_PATH || (await findOnPath("lua-language-server"));
    },
    { timeout: 60000 },
  );

  beforeEach(
    async () => {
      if (!serverPath) return;

      fixture = createProject();
      editors = {};
      paths = lumine.project.getPaths();
      published = [];
      lumine.config.set("ide-luals.serverPath", serverPath);
      for (const name of ["language-lua", "ide", "ide-luals"])
        await lumine.packages.activatePackage(name);
      service = lumine.packages.getActivePackage("ide").mainModule.provideIde();
      subscription = service.onDidPublishDiagnostics((value) => published.push(value));
      lumine.project.setPaths([fixture.rootPath]);
      for (const name of Object.keys(fixture.texts)) {
        editors[name] = await lumine.workspace.open(fixture.files[name]);
        editors[name].setGrammar(lumine.grammars.grammarForScopeName("source.lua"));
      }
    },
    { timeout: 60000 },
  );
  afterEach(
    async () => {
      if (!fixture) return;
      subscription?.dispose();
      for (const editor of Object.values(editors)) if (!editor.isDestroyed()) editor.destroy();
      for (const editor of lumine.workspace.getTextEditors())
        if (editor.getPath()?.toLowerCase().startsWith(fixture.rootPath.toLowerCase()))
          editor.destroy();
      for (const name of ["ide-luals", "ide", "language-lua"])
        await lumine.packages.deactivatePackage(name);
      lumine.config.unset("ide-luals.serverPath");
      for (const name of Object.keys(
        require("../../package.json").configSchema.features.properties,
      ))
        lumine.config.unset(`ide-luals.features.${name}`);
      lumine.project.setPaths(paths);
      await lumine.fileWatchClient.settlePendingTeardown();
      await removeProject(fixture.rootPath);
    },
    { timeout: 60000 },
  );
  const main = () => lumine.packages.getActivePackage("ide").mainModule;
  const point = (name, fragment, inside = 2) => {
    const value = position(fixture.texts[name], fragment, inside);
    return new Point(value.line, value.character);
  };
  const ready = () =>
    until(async () => {
      const session = (await service.activeSessionsForEditor(editors.main)).find(
        ({ adapter, state }) => adapter.id === "ide-luals" && state === "running",
      );
      if (!session) return false;
      return (
        JSON.stringify(
          await main().provideContextHelp().getHelp(editors.main, point("main", "greet(")),
        ).includes("Build a greeting") && session
      );
    }, "Lua editor module analysis");

  it(
    "routes completion, hover, signatures, definitions, references and symbols through real frontends",
    { timeout: 60000 },
    async (t) => {
      if (!serverPath) return t.skip("LuaLS is not available.");
      await ready();
      const m = main();
      const completion = await m.provideAutocomplete().getSuggestions({
        editor: editors.completion,
        bufferPosition: point("completion", "greeter.gr", 10),
        prefix: "gr",
        activatedManually: true,
      });
      assert.equal(
        completion.some(({ text, snippet, displayText }) =>
          (text || snippet || displayText || "").includes("greet"),
        ),
        true,
      );
      assert.ok(
        JSON.stringify(
          await m.provideContextHelp().getHelp(editors.main, point("main", "greet(")),
        ).includes("Build a greeting"),
      );
      assert.ok(
        (
          await m
            .provideHoverSignature()
            .getSignature(editors.main, point("main", 'greet("Ada"', 8))
        ).signatures[0].label.includes("name: string"),
      );
      const reference = await m
        .provideFindReferences()
        .findReferences(editors.main, point("main", "greet("));
      for (const name of ["main", "greeter"])
        assert.equal(
          reference.references.some(
            ({ path }) => path.toLowerCase() === fixture.files[name].toLowerCase(),
          ),
          true,
        );
      const definitions = await m.provideDefinitionProvider().getDefinitions(editors.main, {
        range: { start: point("main", "greet(") },
      });
      assert.equal(
        definitions.some(({ path }) => path.toLowerCase() === fixture.files.greeter.toLowerCase()),
        true,
      );
      const documentProvider = m.provideDocumentSymbolProvider();
      const source = documentProvider
        .getDocumentSymbolSources(editors.greeter)
        .find(({ id }) => id === "ide:ide-luals");
      assert.equal(source.state, "ready");
      const symbols = await documentProvider.getDocumentSymbols(editors.greeter, {
        sourceId: source.id,
      });
      assert.equal(
        symbols.some(({ name }) => name === "M.greet"),
        true,
      );
      assert.equal(
        (await m.provideWorkspaceSymbolProvider().searchWorkspaceSymbols("greet")).some(
          ({ name }) => name === "greet",
        ),
        true,
      );
    },
  );
  it(
    "keeps UTF-16 rename edits correct and applies them to both an open buffer and closed module",
    { timeout: 60000 },
    async (t) => {
      if (!serverPath) return t.skip("LuaLS is not available.");
      const session = await ready();
      editors.greeter.destroy();
      const prepared = await main()
        .provideRefactor()
        .prepareRename(editors.main, point("main", "greet("));
      assert.equal(
        Point.fromObject(prepared.range.start || prepared.range[0]).column,
        position(fixture.texts.main, "greet(").character,
      );
      const preview = await main()
        .provideRefactor()
        .rename(editors.main, point("main", "greet("), "welcome", { dryRun: true });
      assert.equal(preview.outcome, "edits");
      assert.equal(preview.edits.size, 2);
      const wire = await session.request("textDocument/rename", {
        textDocument: { uri: fixture.uris.main },
        position: position(fixture.texts.main, "greet(", 2),
        newName: "welcome",
      });
      assert.equal(await service.applyWorkspaceEdit(wire, "Rename Lua function", session), true);
      assert.ok(editors.main.getText().includes('"😀"; print(greeter.welcome("Ada"))'));
      const reopened = await lumine.workspace.open(fixture.files.greeter, { activateItem: false });
      assert.ok(reopened.getText().includes("function M.welcome(name)"));
      await reopened.save();
      assert.ok(
        (await fs.promises.readFile(fixture.files.greeter, "utf8")).includes(
          "function M.welcome(name)",
        ),
      );
    },
  );
  it(
    "publishes and clears diagnostics, executes a real code action and returns readonly lenses",
    { timeout: 60000 },
    async (t) => {
      if (!serverPath) return t.skip("LuaLS is not available.");
      await ready();
      await until(
        () =>
          published.some(
            ({ uri, diagnostics }) =>
              sameUri(uri, fixture.uris.broken) &&
              diagnostics.some(({ code }) => code === "undefined-global"),
          ),
        "editor diagnostic",
      );
      const previous = published.length;
      editors.broken.setText("local result = 1\nprint(result)\n");
      await until(
        () =>
          published
            .slice(previous)
            .some(
              ({ uri, diagnostics }) =>
                sameUri(uri, fixture.uris.broken) && diagnostics.length === 0,
            ),
        "editor diagnostic clear",
      );
      await until(
        () =>
          published.some(
            ({ uri, diagnostics }) =>
              sameUri(uri, fixture.uris.actions) &&
              diagnostics.some(({ code }) => code === "trailing-space"),
          ),
        "action diagnostic",
      );
      const intentions = await main()
        .provideIntentionsList()
        .getIntentions({ textEditor: editors.actions, bufferPosition: new Point(0, 19) });
      const clear = intentions.find(({ title }) => title.startsWith("Clear all"));
      assert.ok(clear);
      await clear.selected();
      await until(
        () => !editors.actions.getText().split("\n")[0].endsWith(" "),
        "applied whitespace fix",
      );
      const lenses = await main().provideCodeLens().codeLenses(editors.greeter);
      assert.ok(lenses.length > 0);
      const resolved = await main().provideCodeLens().resolveCodeLens(lenses[0]);
      assert.ok(resolved.title.includes("references"));
      assert.equal(resolved.execute, undefined);
    },
  );
  it(
    "routes hints, semantic classifications and all three formatting modes with valid EOF ranges",
    { timeout: 60000 },
    async (t) => {
      if (!serverPath) return t.skip("LuaLS is not available.");
      await ready();
      const m = main();
      assert.equal(
        (await m.provideInlayHints().inlayHints(editors.main, [0, 10000])).some(({ label }) =>
          label.includes("name:"),
        ),
        true,
      );
      assert.ok((await m.provideSemanticTokens().semanticTokens(editors.main)).length > 0);
      assert.ok(
        (await m.provideSemanticTokens().semanticTokensInRange(editors.main, [0, 10000])).length >
          0,
      );
      const file = await m.provideCodeFormatFile().formatEntireFile(editors.format);
      assert.ok(file[0].newText.includes("one = 1"));
      assert.ok(
        (
          await m.provideCodeFormatRange().formatCode(editors.format, [
            [0, 0],
            [1, 0],
          ])
        ).length > 0,
      );
      const typed = await m
        .provideCodeFormatOnType()
        .formatAtPosition(editors.onType, new Point(1, 0), "\n");
      assert.equal(typed[0].newText, "if true then\n");
    },
  );
  it(
    "honours every advertised feature switch without presenting unsupported hierarchies",
    { timeout: 60000 },
    async (t) => {
      if (!serverPath) return t.skip("LuaLS is not available.");
      const session = await ready();
      const methods = {
        diagnostics: "textDocument/publishDiagnostics",
        autocomplete: "textDocument/completion",
        hover: "textDocument/hover",
        signature: "textDocument/signatureHelp",
        definition: "textDocument/definition",
        references: "textDocument/references",
        symbols: "textDocument/documentSymbol",
        format: "textDocument/formatting",
        rename: "textDocument/rename",
        codeActions: "textDocument/codeAction",
        inlayHints: "textDocument/inlayHint",
        semanticTokens: "textDocument/semanticTokens/full",
        codeLens: "textDocument/codeLens",
      };
      for (const [feature, method] of Object.entries(methods)) {
        lumine.config.set(`ide-luals.features.${feature}`, false);
        assert.equal(session.supports(method, editors.main, feature), false, feature);
        lumine.config.unset(`ide-luals.features.${feature}`);
      }
      assert.equal(session.supports("textDocument/prepareCallHierarchy", editors.main), false);
      assert.equal(session.supports("textDocument/prepareTypeHierarchy", editors.main), false);
      lumine.config.set("ide-luals.features.format", false);
      assert.equal(await main().provideCodeFormatFile().formatEntireFile(editors.format), null);
      lumine.config.set("ide-luals.features.hover", false);
      assert.equal(
        await main().provideContextHelp().getHelp(editors.main, point("main", "greet(")),
        null,
      );
    },
  );
  it(
    "stops its server and reconnects existing editors after a package unload and reload",
    { timeout: 60000 },
    async (t) => {
      if (!serverPath) return t.skip("LuaLS is not available.");
      const old = await ready();
      await lumine.packages.deactivatePackage("ide-luals");
      await until(() => old.processExited || old.process?.exitCode != null, "Lua process exit");
      await lumine.packages.unloadPackage("ide-luals");
      await lumine.packages.activatePackage("ide-luals");
      const fresh = await ready();
      assert.notEqual(fresh, old);
      assert.ok(
        JSON.stringify(
          await main().provideContextHelp().getHelp(editors.main, point("main", "greet(")),
        ).includes("Build a greeting"),
      );
    },
  );
});
