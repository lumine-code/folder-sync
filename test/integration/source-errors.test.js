const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const path = require("node:path");
const os = require("node:os");

describe("Folder Sync source availability safety", () => {
  let main, directory, source, target, config, previousStoragePath;
  const temporaryRoot = fs.realpathSync(os.tmpdir());
  beforeEach(async () => {
    main = (await lumine.packages.activatePackage("folder-sync")).mainModule;
    previousStoragePath = lumine.config.get("folder-sync.storagePath");
    directory = fs.mkdtempSync(path.join(temporaryRoot, "folder-source-control-"));
    source = path.join(directory, "source");
    target = path.join(directory, "target");
    fs.mkdirSync(source);
    fs.mkdirSync(target);
    config = path.join(source, ".sync");
    fs.writeFileSync(config, JSON.stringify({ target }));
    main.consumeTreeViewSelection({ selectedPaths: () => [config] });
  });
  afterEach(async () => {
    await lumine.packages.deactivatePackage("folder-sync");
    if (previousStoragePath === undefined) lumine.config.unset("folder-sync.storagePath");
    else lumine.config.set("folder-sync.storagePath", previousStoragePath);
    const resolved = path.resolve(directory);
    if (
      path.dirname(resolved) !== temporaryRoot ||
      !path.basename(resolved).startsWith("folder-source-control-")
    ) {
      throw new Error("Refuse cleanup outside the owned temporary directory");
    }
    fs.rmSync(resolved, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("keeps real destination data when the source existence check returns EACCES", async (t) => {
    const sourceFile = path.join(source, "keep.txt"),
      targetFile = path.join(target, "keep.txt");
    fs.writeFileSync(sourceFile, "valuable mirrored data");
    fs.writeFileSync(targetFile, "valuable mirrored data");
    const access = fs.promises.access.bind(fs.promises);
    const canonicalSource = await fs.promises.realpath(sourceFile);
    const key = (file) =>
      process.platform === "win32" ? path.resolve(file).toLowerCase() : path.resolve(file);
    let injected = 0;
    const check = t.mock.method(fs.promises, "access", (file, ...args) => {
      if (key(file) === key(canonicalSource)) {
        injected++;
        return Promise.reject(
          Object.assign(new Error("Source permission unavailable"), { code: "EACCES" }),
        );
      }
      return access(file, ...args);
    });
    const error = t.mock.method(lumine.notifications, "addError", () => {});

    await main.run();

    assert.ok(
      check.mock.callCount() > 0,
      JSON.stringify(check.mock.calls.map((call) => call.arguments)),
    );
    assert.ok(
      injected > 0,
      JSON.stringify({ canonicalSource, calls: check.mock.calls.map((call) => call.arguments) }),
    );
    assert.equal(fs.existsSync(targetFile), true);
    if (fs.existsSync(targetFile))
      assert.equal(fs.readFileSync(targetFile, "utf8"), "valuable mirrored data");
    assert.ok(
      error.mock.calls.some((call) =>
        isDeepStrictEqual(call.arguments, [
          "Sync failed",
          { detail: "Source permission unavailable" },
        ]),
      ),
    );
  });

  it("refuses a documented absolute-target violation before any copy or cleanup", async (t) => {
    fs.writeFileSync(config, JSON.stringify({ target: "folder-relative-control-do-not-create" }));
    const copy = t.mock.method(main, "syncDir", async () => 0);
    const cleanup = t.mock.method(main, "deleteExtras", async () => 0);
    const error = t.mock.method(lumine.notifications, "addError", () => {});

    await main.run();

    assert.equal(copy.mock.callCount(), 0);
    assert.equal(cleanup.mock.callCount(), 0);
    assert.ok(error.mock.callCount() > 0);
  });

  for (const mode of ["relative-storage", "escaping-name"]) {
    it(`refuses ${mode} before touching any target`, async (t) => {
      lumine.config.set(
        "folder-sync.storagePath",
        mode === "relative-storage"
          ? "folder-relative-storage-control-do-not-create"
          : path.join(directory, "storage"),
      );
      fs.writeFileSync(
        config,
        JSON.stringify({ name: mode === "escaping-name" ? "../escaped" : "backup" }),
      );
      const copy = t.mock.method(main, "syncDir", async () => 0);
      const cleanup = t.mock.method(main, "deleteExtras", async () => 0);
      const error = t.mock.method(lumine.notifications, "addError", () => {});

      await main.run();

      assert.equal(copy.mock.callCount(), 0);
      assert.equal(cleanup.mock.callCount(), 0);
      assert.ok(error.mock.callCount() > 0);
    });
  }
});
