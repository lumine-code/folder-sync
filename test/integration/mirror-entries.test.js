const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { isDeepStrictEqual } = require("node:util");
const fs = require("fs");
const os = require("os");
const path = require("path");

describe("Folder sync mirror entries", () => {
  let root, source, target, main;

  beforeEach(async (t) => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"]) {
      t.mock.method(lumine.shell, method, async () => {});
    }
    t.mock.method(lumine.application, "openWindow", async () => {});
    ({ mainModule: main } = await lumine.packages.activatePackage("folder-sync"));
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "folder-sync-mirror-")));
    source = path.join(root, "source");
    target = path.join(root, "target");
    fs.mkdirSync(source);
    fs.mkdirSync(target);
    const config = path.join(source, ".sync");
    fs.writeFileSync(config, JSON.stringify({ target, ignoreExts: ["log"] }));
    main.consumeTreeViewSelection({ selectedPaths: () => [config] });
    t.mock.method(lumine.notifications, "addError", () => {});
  });

  afterEach(() => {
    if (!root) return;
    const temporary = fs.realpathSync.native(os.tmpdir());
    const relative = path.relative(temporary, fs.realpathSync.native(root));
    if (!relative || relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new Error("Fixture cleanup must remain inside its owned temporary directory.");
    }
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });

  it("reports only changed paths and groups nested removals with their directory", async (t) => {
    const success = t.mock.method(lumine.notifications, "addSuccess", () => {});
    fs.mkdirSync(path.join(source, "docs"));
    fs.writeFileSync(path.join(source, "docs", "new.txt"), "new");
    fs.writeFileSync(path.join(source, "ignored.log"), "skip");
    fs.writeFileSync(path.join(source, "same"), "same");
    fs.writeFileSync(path.join(target, "same"), "same");
    fs.writeFileSync(path.join(source, "updated"), "new");
    fs.writeFileSync(path.join(target, "updated"), "old");
    fs.mkdirSync(path.join(target, "old"));
    fs.writeFileSync(path.join(target, "old", "gone.txt"), "gone");

    await main.run();

    const [summary, options] = success.mock.calls.at(-1).arguments;
    assert.equal(summary, "Folder synced (copied: 2, deleted: 2)");
    assert.equal(options.detailGrammar, "source.diff");
    assert.equal(options.detailCollapsed, true);
    assert.equal(options.dismissable, true);
    assert.deepEqual(
      options.detail.split("\n").sort(),
      ["+ docs/new.txt", "! updated", "- old/gone.txt", "- old/"].sort(),
    );

    success.mock.resetCalls();
    await main.run();
    assert.deepEqual(
      success.mock.calls.map((call) => call.arguments),
      [["Nothing to sync"]],
    );
  });

  it("shows a single copied path immediately without exposing staging paths", async (t) => {
    const success = t.mock.method(lumine.notifications, "addSuccess", () => {});
    fs.mkdirSync(path.join(source, "entry"));
    fs.writeFileSync(path.join(source, "entry", "new.txt"), "new child");
    fs.writeFileSync(path.join(target, "entry"), "old file");
    await main.run();
    assert.deepEqual(
      success.mock.calls.map((call) => call.arguments),
      [
        [
          "Folder synced (copied: 1, deleted: 0)",
          {
            detail: "+ entry/new.txt",
            detailGrammar: "source.diff",
            detailCollapsed: false,
            dismissable: true,
          },
        ],
      ],
    );
  });

  it("skips desktop.ini at every depth without excluding other ini files", async (t) => {
    const success = t.mock.method(lumine.notifications, "addSuccess", () => {});
    fs.writeFileSync(path.join(source, "desktop.ini"), "source");
    fs.writeFileSync(path.join(source, "settings.ini"), "settings");
    fs.mkdirSync(path.join(source, "docs"));
    fs.mkdirSync(path.join(target, "docs"));
    fs.writeFileSync(path.join(source, "docs", "Desktop.INI"), "new");
    fs.writeFileSync(path.join(target, "docs", "Desktop.INI"), "local");
    fs.mkdirSync(path.join(target, "old"));
    fs.writeFileSync(path.join(target, "old", "desktop.ini"), "keep");

    await main.run();

    assert.equal(fs.existsSync(path.join(target, "desktop.ini")), false);
    assert.equal(fs.readFileSync(path.join(target, "settings.ini"), "utf8"), "settings");
    assert.equal(fs.readFileSync(path.join(target, "docs", "Desktop.INI"), "utf8"), "local");
    assert.equal(fs.readFileSync(path.join(target, "old", "desktop.ini"), "utf8"), "keep");
    assert.equal(success.mock.calls.at(-1).arguments[1].detail, "+ settings.ini");
  });

  it("protects desktop.ini when a source file would replace its parent directory", async () => {
    fs.writeFileSync(path.join(source, "entry"), "new file");
    fs.mkdirSync(path.join(target, "entry"));
    const desktop = path.join(target, "entry", "desktop.ini");
    fs.writeFileSync(desktop, "local");
    await main.run();
    assert.equal(fs.readFileSync(desktop, "utf8"), "local");
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("preserves ignored descendants when their source directory disappears", async () => {
    fs.mkdirSync(path.join(target, "old", "nested"), { recursive: true });
    fs.writeFileSync(path.join(target, "old", "nested", "keep.log"), "private log");
    fs.writeFileSync(path.join(target, "old", "nested", "stale.txt"), "obsolete");
    await main.run();
    const log = path.join(target, "old", "nested", "keep.log");
    assert.equal(fs.existsSync(log), true);
    if (fs.existsSync(log)) assert.equal(fs.readFileSync(log, "utf8"), "private log");
    assert.equal(fs.existsSync(path.join(target, "old", "nested", "stale.txt")), false);
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
  });

  it("replaces an obsolete target file with the source directory", async () => {
    fs.mkdirSync(path.join(source, "entry"));
    fs.writeFileSync(path.join(source, "entry", "new.txt"), "new child");
    fs.writeFileSync(path.join(target, "entry"), "old file");
    await main.run();
    const child = path.join(target, "entry", "new.txt");
    assert.equal(fs.existsSync(child), true);
    if (fs.existsSync(child)) assert.equal(fs.readFileSync(child, "utf8"), "new child");
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
  });

  it("replaces an obsolete target directory with the source file", async () => {
    fs.writeFileSync(path.join(source, "entry"), "new file");
    fs.mkdirSync(path.join(target, "entry"));
    fs.writeFileSync(path.join(target, "entry", "old.txt"), "old child");
    await main.run();
    const entry = path.join(target, "entry");
    assert.equal(fs.statSync(entry).isFile(), true);
    if (fs.statSync(entry).isFile()) assert.equal(fs.readFileSync(entry, "utf8"), "new file");
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
  });

  for (const [from, to] of [
    ["file", "directory"],
    ["directory", "file"],
    ["file", "file"],
  ]) {
    it(`preserves the old ${to} if staging a ${from} runs out of space`, async (t) => {
      const input = path.join(source, "entry");
      const output = path.join(target, "entry");
      if (from === "directory") fs.mkdirSync(input);
      if (to === "directory") fs.mkdirSync(output);
      const newFile = from === "directory" ? path.join(input, "child.txt") : input;
      const onlyCopy = to === "directory" ? path.join(output, "only-copy.txt") : output;
      fs.writeFileSync(newFile, "new contents");
      fs.writeFileSync(onlyCopy, "only copy");
      const copy = fs.promises.copyFile.bind(fs.promises);
      t.mock.method(fs.promises, "copyFile", async (src, dst, flags) => {
        if (src !== newFile) return copy(src, dst, flags);
        fs.writeFileSync(dst, "partial");
        throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
      });

      await main.run();

      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          lumine.notifications.addError.mock.calls,
          [
            "Sync failed",
            {
              detail: "Disk full",
            },
          ],
        ),
      );
      assert.equal(fs.readFileSync(onlyCopy, "utf8"), "only copy");
      assert.deepEqual(fs.readdirSync(target), ["entry"]);
    });
  }

  it("rolls a type change back if the staged replacement cannot be installed", async (t) => {
    const destination = path.join(target, "entry");
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(destination, "only-copy.txt"), "preserve");
    fs.writeFileSync(path.join(source, "entry"), "replacement");
    const rename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      if (to === destination && path.basename(from) === "next") throw new Error("Install failed");
      return rename(from, to);
    });
    await main.run();
    assert.ok(
      ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
        lumine.notifications.addError.mock.calls,
        [
          "Sync failed",
          {
            detail: "Install failed",
          },
        ],
      ),
    );
    assert.equal(fs.readFileSync(path.join(destination, "only-copy.txt"), "utf8"), "preserve");
    assert.deepEqual(fs.readdirSync(target), ["entry"]);
  });

  it("drains an in-flight swap once and blocks new writes until close is cancelled", async (t) => {
    const destination = path.join(target, "entry");
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(destination, "old.txt"), "preserve");
    fs.writeFileSync(path.join(source, "entry"), "replacement");
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const rename = fs.promises.rename.bind(fs.promises);
    t.mock.method(fs.promises, "rename", async (from, to) => {
      await rename(from, to);
      if (from === destination) {
        started.resolve();
        await release.promise;
      }
    });
    const sync = t.mock.method(main, "runSync");
    const running = main.run();
    await started.promise;
    const duplicate = main.run();
    const closing = new AbortController();
    const observe = t.mock.method(closing.signal, "addEventListener");
    let drained = false;
    const preparation = main.prepareToUnloadWindow(closing.signal).then(() => {
      drained = true;
    });
    const repeated = main.prepareToUnloadWindow(closing.signal);
    try {
      await main.run();
      assert.equal(drained, false);
      assert.equal(sync.mock.callCount(), 1);
      assert.equal(observe.mock.callCount(), 1);
    } finally {
      release.resolve();
      await Promise.all([running, duplicate, preparation, repeated]);
    }
    try {
      assert.equal(fs.readFileSync(destination, "utf8"), "replacement");
      assert.deepEqual(fs.readdirSync(target), ["entry"]);
      await main.run();
      assert.equal(sync.mock.callCount(), 1);
    } finally {
      closing.abort();
    }
    await main.run();
    assert.equal(sync.mock.callCount(), 2);
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
  });

  it("refuses a second configuration targeting the same active mirror", async (t) => {
    const second = path.join(root, "other");
    fs.mkdirSync(second);
    const config = path.join(second, ".sync");
    fs.writeFileSync(config, JSON.stringify({ target }));
    const copying = Promise.withResolvers();
    const release = Promise.withResolvers();
    let firstCopy = true;
    const sync = t.mock.method(main, "syncDir", async () => {
      if (firstCopy) {
        firstCopy = false;
        copying.resolve();
        await release.promise;
      }
      return 0;
    });
    const first = main.run();
    await copying.promise;
    const edge = main.consumeTreeViewSelection({ selectedPaths: () => [config] });
    try {
      await main.run();
      assert.equal(sync.mock.callCount(), 1);
      assert.ok(
        ((calls, expected) => calls.some((call) => isDeepStrictEqual(call.arguments, expected)))(
          lumine.notifications.addError.mock.calls,
          [
            "Sync failed",
            {
              detail: `The sync target is already being updated: ${target}`,
            },
          ],
        ),
      );
    } finally {
      edge.dispose();
      release.resolve();
      await first;
    }
  });

  it("does not start the next copy or cleanup after the activation retires", async (t) => {
    fs.writeFileSync(path.join(source, "a.txt"), "A");
    fs.writeFileSync(path.join(source, "b.txt"), "B");
    fs.writeFileSync(path.join(target, "old.txt"), "keep");
    const copying = Promise.withResolvers();
    const release = Promise.withResolvers();
    const copy = fs.promises.copyFile.bind(fs.promises);
    const copies = t.mock.method(fs.promises, "copyFile", async (...args) => {
      copying.resolve();
      await release.promise;
      await copy(...args);
    });
    const stopped = Promise.withResolvers();
    const deactivate = main.deactivate.bind(main);
    t.mock.method(main, "deactivate", () => {
      const retirement = deactivate();
      stopped.resolve();
      return retirement;
    });
    const running = main.run();
    await copying.promise;
    const retiring = lumine.packages.deactivatePackage("folder-sync");
    try {
      await stopped.promise;
    } finally {
      release.resolve();
      await Promise.all([running, retiring]);
    }
    assert.equal(copies.mock.callCount(), 1);
    assert.equal(fs.readFileSync(path.join(target, "old.txt"), "utf8"), "keep");
    assert.equal(lumine.notifications.addError.mock.callCount(), 0);
  });

  it("keeps the backup and a concurrent claimant when rollback would overwrite it", async (t) => {
    const destination = path.join(target, "entry");
    fs.writeFileSync(destination, "only copy");
    fs.mkdirSync(path.join(source, "entry"));
    const rename = fs.promises.rename.bind(fs.promises);
    let backup;
    t.mock.method(fs.promises, "rename", async (from, to) => {
      await rename(from, to);
      if (from === destination) {
        backup = to;
        fs.writeFileSync(destination, "concurrent writer");
      }
    });
    await main.run();
    assert.ok(lumine.notifications.addError.mock.calls.at(-1).arguments[1].detail.includes(backup));
    assert.equal(fs.readFileSync(backup, "utf8"), "only copy");
    assert.equal(fs.readFileSync(destination, "utf8"), "concurrent writer");
    await main.run();
    assert.equal(fs.readFileSync(backup, "utf8"), "only copy");
    assert.equal(fs.readFileSync(destination, "utf8"), "concurrent writer");
  });

  it("preserves ignored files that prevent replacing a target directory", async () => {
    fs.writeFileSync(path.join(source, "entry"), "new file");
    fs.mkdirSync(path.join(target, "entry", "nested"), { recursive: true });
    const sibling = path.join(target, "entry", "important.txt");
    fs.writeFileSync(sibling, "unrelated data");
    const log = path.join(target, "entry", "nested", "keep.log");
    fs.writeFileSync(log, "private log");
    await main.run();
    assert.equal(fs.readFileSync(sibling, "utf8"), "unrelated data");
    assert.equal(fs.readFileSync(log, "utf8"), "private log");
    assert.equal(fs.readFileSync(path.join(source, "entry"), "utf8"), "new file");
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("preserves a file claimed by another writer before the first copy", async (t) => {
    const destination = path.join(target, "new.txt");
    fs.writeFileSync(path.join(source, "new.txt"), "source");
    const copy = fs.promises.copyFile.bind(fs.promises);
    t.mock.method(fs.promises, "copyFile", (from, to, ...args) => {
      if (to === destination) fs.writeFileSync(to, "concurrent write");
      return copy(from, to, ...args);
    });
    await main.run();
    assert.equal(fs.readFileSync(destination, "utf8"), "concurrent write");
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("keeps a target edited while its old contents were being compared", async (t) => {
    const destination = path.join(target, "changed.txt");
    fs.writeFileSync(path.join(source, "changed.txt"), "source");
    fs.writeFileSync(destination, "before");
    const open = fs.promises.open.bind(fs.promises);
    t.mock.method(fs.promises, "open", async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file === destination) {
        const read = handle.read.bind(handle);
        t.mock.method(handle, "read", async (...params) => {
          const contents = await read(...params);
          fs.writeFileSync(file, "concurrent write");
          return contents;
        });
      }
      return handle;
    });
    await main.run();
    assert.equal(fs.readFileSync(destination, "utf8"), "concurrent write");
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("uses two bounded buffers for equal files, including short reads and the last partial block", async (t) => {
    const input = path.join(source, "large.bin");
    const output = path.join(target, "large.bin");
    const bytes = Buffer.alloc(1024 * 1024 + 57, 91);
    fs.writeFileSync(input, bytes);
    fs.writeFileSync(output, bytes);
    const buffers = new Set();
    let totalRead = 0;
    const open = fs.promises.open.bind(fs.promises);
    t.mock.method(fs.promises, "open", async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file === input || file === output) {
        const read = handle.read.bind(handle);
        t.mock.method(handle, "read", async (buffer, offset, length, position) => {
          buffers.add(buffer);
          const result = await read(buffer, offset, Math.min(length, 32769), position);
          totalRead += result.bytesRead;
          return result;
        });
      }
      return handle;
    });
    assert.ok((await main.syncDir(source, target, [])) === 0);
    assert.equal(totalRead, bytes.length * 2);
    assert.equal(buffers.size, 2);
    for (const buffer of buffers) assert.ok(buffer.length <= 128 * 1024);
  });

  it("skips comparison reads when file sizes differ", async (t) => {
    const input = path.join(source, "file.txt");
    const output = path.join(target, "file.txt");
    fs.writeFileSync(input, "longer");
    fs.writeFileSync(output, "old");
    const open = t.mock.method(fs.promises, "open");
    assert.equal(await main.syncDir(source, target, []), 1);
    assert.equal(
      open.mock.calls
        .map((call) => call.arguments)
        .some(([file]) => file === input || file === output),
      false,
    );
    assert.equal(fs.readFileSync(output, "utf8"), "longer");
  });

  it("keeps a directory when the staged source changes during copy", async (t) => {
    const input = path.join(source, "entry");
    const destination = path.join(target, "entry");
    fs.writeFileSync(input, "first");
    fs.mkdirSync(destination);
    const original = path.join(destination, "only-copy.txt");
    fs.writeFileSync(original, "keep");
    const copy = fs.promises.copyFile.bind(fs.promises);
    t.mock.method(fs.promises, "copyFile", async (from, ...args) => {
      await copy(from, ...args);
      if (from === input) fs.writeFileSync(input, "updated source");
    });
    await main.run();
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
    assert.equal(fs.readFileSync(original, "utf8"), "keep");
    assert.deepEqual(fs.readdirSync(target), ["entry"]);
  });

  it("never prunes a target when the selected source disappears after copying", async (t) => {
    const destination = path.join(target, "important.txt");
    fs.writeFileSync(destination, "keep");
    t.mock.method(main, "syncDir", async () => {
      fs.renameSync(source, path.join(root, "retired-source"));
      return 0;
    });
    await main.run();
    assert.equal(fs.readFileSync(destination, "utf8"), "keep");
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("stops cleanup if the source disappears after the final configuration read", async (t) => {
    const destination = path.join(target, "important.txt");
    fs.writeFileSync(destination, "keep");
    const success = t.mock.method(lumine.notifications, "addSuccess", () => {});
    const access = fs.promises.access.bind(fs.promises);
    let disappeared = false;
    t.mock.method(fs.promises, "access", async (file, ...args) => {
      if (file === path.join(source, "important.txt") && !disappeared) {
        disappeared = true;
        fs.renameSync(source, path.join(root, "retired-source"));
      }
      return access(file, ...args);
    });
    await main.run();
    assert.equal(disappeared, true);
    assert.equal(fs.readFileSync(destination, "utf8"), "keep");
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
    assert.equal(success.mock.callCount(), 0);
  });

  it("preserves an ignored target file that conflicts with a source directory", async () => {
    fs.mkdirSync(path.join(source, "entry.log"));
    fs.writeFileSync(path.join(source, "entry.log", "new.txt"), "new child");
    const log = path.join(target, "entry.log");
    fs.writeFileSync(log, "private log");
    await main.run();
    assert.equal(fs.readFileSync(log, "utf8"), "private log");
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });

  it("keeps target data when a source symlink points to a directory", async () => {
    const outside = path.join(root, "outside");
    fs.mkdirSync(outside);
    fs.symlinkSync(
      outside,
      path.join(source, "entry"),
      process.platform === "win32" ? "junction" : "dir",
    );
    fs.mkdirSync(path.join(target, "entry"));
    const kept = path.join(target, "entry", "keep.txt");
    fs.writeFileSync(kept, "target data");
    await main.run();
    assert.equal(fs.existsSync(kept), true);
    if (fs.existsSync(kept)) assert.equal(fs.readFileSync(kept, "utf8"), "target data");
    assert.ok(lumine.notifications.addError.mock.callCount() > 0);
  });
});
