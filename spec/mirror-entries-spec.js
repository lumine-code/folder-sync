const fs = require("fs");
const os = require("os");
const path = require("path");

describe("Folder sync mirror entries", () => {
  let root, source, target, main;

  beforeEach(async () => {
    for (const method of ["openExternal", "openPath", "showItemInFolder", "openApplication"]) {
      spyOn(lumine.shell, method).and.resolveTo();
    }
    spyOn(lumine.application, "openWindow").and.resolveTo();
    ({ mainModule: main } = await lumine.packages.activatePackage("folder-sync"));
    root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), "folder-sync-mirror-")));
    source = path.join(root, "source");
    target = path.join(root, "target");
    fs.mkdirSync(source);
    fs.mkdirSync(target);
    const config = path.join(source, ".sync");
    fs.writeFileSync(config, JSON.stringify({ target, ignoreExts: ["log"] }));
    main.consumeTreeViewSelection({ selectedPaths: () => [config] });
    spyOn(lumine.notifications, "addError");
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

  it("reports only changed paths and groups nested removals with their directory", async () => {
    const success = spyOn(lumine.notifications, "addSuccess");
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

    const [summary, options] = success.calls.mostRecent().args;
    expect(summary).toBe("Folder synced (copied: 2, deleted: 2)");
    expect(options.detailGrammar).toBe("source.diff");
    expect(options.detailCollapsed).toBeTrue();
    expect(options.dismissable).toBeTrue();
    expect(options.detail.split("\n").sort()).toEqual(
      ["+ docs/new.txt", "! updated", "- old/gone.txt", "- old/"].sort(),
    );

    success.calls.reset();
    await main.run();
    expect(success).toHaveBeenCalledOnceWith("Nothing to sync");
  });

  it("shows a single copied path immediately without exposing staging paths", async () => {
    const success = spyOn(lumine.notifications, "addSuccess");
    fs.mkdirSync(path.join(source, "entry"));
    fs.writeFileSync(path.join(source, "entry", "new.txt"), "new child");
    fs.writeFileSync(path.join(target, "entry"), "old file");
    await main.run();
    expect(success).toHaveBeenCalledOnceWith("Folder synced (copied: 1, deleted: 0)", {
      detail: "+ entry/new.txt",
      detailGrammar: "source.diff",
      detailCollapsed: false,
      dismissable: true,
    });
  });

  it("skips desktop.ini at every depth without excluding other ini files", async () => {
    const success = spyOn(lumine.notifications, "addSuccess");
    fs.writeFileSync(path.join(source, "desktop.ini"), "source");
    fs.writeFileSync(path.join(source, "settings.ini"), "settings");
    fs.mkdirSync(path.join(source, "docs"));
    fs.mkdirSync(path.join(target, "docs"));
    fs.writeFileSync(path.join(source, "docs", "Desktop.INI"), "new");
    fs.writeFileSync(path.join(target, "docs", "Desktop.INI"), "local");
    fs.mkdirSync(path.join(target, "old"));
    fs.writeFileSync(path.join(target, "old", "desktop.ini"), "keep");

    await main.run();

    expect(fs.existsSync(path.join(target, "desktop.ini"))).toBeFalse();
    expect(fs.readFileSync(path.join(target, "settings.ini"), "utf8")).toBe("settings");
    expect(fs.readFileSync(path.join(target, "docs", "Desktop.INI"), "utf8")).toBe("local");
    expect(fs.readFileSync(path.join(target, "old", "desktop.ini"), "utf8")).toBe("keep");
    expect(success.calls.mostRecent().args[1].detail).toBe("+ settings.ini");
  });

  it("protects desktop.ini when a source file would replace its parent directory", async () => {
    fs.writeFileSync(path.join(source, "entry"), "new file");
    fs.mkdirSync(path.join(target, "entry"));
    const desktop = path.join(target, "entry", "desktop.ini");
    fs.writeFileSync(desktop, "local");
    await main.run();
    expect(fs.readFileSync(desktop, "utf8")).toBe("local");
    expect(lumine.notifications.addError).toHaveBeenCalled();
  });

  it("preserves ignored descendants when their source directory disappears", async () => {
    fs.mkdirSync(path.join(target, "old", "nested"), { recursive: true });
    fs.writeFileSync(path.join(target, "old", "nested", "keep.log"), "private log");
    fs.writeFileSync(path.join(target, "old", "nested", "stale.txt"), "obsolete");
    await main.run();
    const log = path.join(target, "old", "nested", "keep.log");
    expect(fs.existsSync(log)).toBe(true);
    if (fs.existsSync(log)) expect(fs.readFileSync(log, "utf8")).toBe("private log");
    expect(fs.existsSync(path.join(target, "old", "nested", "stale.txt"))).toBe(false);
    expect(lumine.notifications.addError).not.toHaveBeenCalled();
  });

  it("replaces an obsolete target file with the source directory", async () => {
    fs.mkdirSync(path.join(source, "entry"));
    fs.writeFileSync(path.join(source, "entry", "new.txt"), "new child");
    fs.writeFileSync(path.join(target, "entry"), "old file");
    await main.run();
    const child = path.join(target, "entry", "new.txt");
    expect(fs.existsSync(child)).toBe(true);
    if (fs.existsSync(child)) expect(fs.readFileSync(child, "utf8")).toBe("new child");
    expect(lumine.notifications.addError).not.toHaveBeenCalled();
  });

  it("replaces an obsolete target directory with the source file", async () => {
    fs.writeFileSync(path.join(source, "entry"), "new file");
    fs.mkdirSync(path.join(target, "entry"));
    fs.writeFileSync(path.join(target, "entry", "old.txt"), "old child");
    await main.run();
    const entry = path.join(target, "entry");
    expect(fs.statSync(entry).isFile()).toBe(true);
    if (fs.statSync(entry).isFile()) expect(fs.readFileSync(entry, "utf8")).toBe("new file");
    expect(lumine.notifications.addError).not.toHaveBeenCalled();
  });

  for (const [from, to] of [
    ["file", "directory"],
    ["directory", "file"],
    ["file", "file"],
  ]) {
    it(`preserves the old ${to} if staging a ${from} runs out of space`, async () => {
      const input = path.join(source, "entry");
      const output = path.join(target, "entry");
      if (from === "directory") fs.mkdirSync(input);
      if (to === "directory") fs.mkdirSync(output);
      const newFile = from === "directory" ? path.join(input, "child.txt") : input;
      const onlyCopy = to === "directory" ? path.join(output, "only-copy.txt") : output;
      fs.writeFileSync(newFile, "new contents");
      fs.writeFileSync(onlyCopy, "only copy");
      const copy = fs.promises.copyFile.bind(fs.promises);
      spyOn(fs.promises, "copyFile").and.callFake(async (src, dst, flags) => {
        if (src !== newFile) return copy(src, dst, flags);
        fs.writeFileSync(dst, "partial");
        throw Object.assign(new Error("Disk full"), { code: "ENOSPC" });
      });

      await main.run();

      expect(lumine.notifications.addError).toHaveBeenCalledWith("Sync failed", {
        detail: "Disk full",
      });
      expect(fs.readFileSync(onlyCopy, "utf8")).toBe("only copy");
      expect(fs.readdirSync(target)).toEqual(["entry"]);
    });
  }

  it("rolls a type change back if the staged replacement cannot be installed", async () => {
    const destination = path.join(target, "entry");
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(destination, "only-copy.txt"), "preserve");
    fs.writeFileSync(path.join(source, "entry"), "replacement");
    const rename = fs.promises.rename.bind(fs.promises);
    spyOn(fs.promises, "rename").and.callFake(async (from, to) => {
      if (to === destination && path.basename(from) === "next") throw new Error("Install failed");
      return rename(from, to);
    });
    await main.run();
    expect(lumine.notifications.addError).toHaveBeenCalledWith("Sync failed", {
      detail: "Install failed",
    });
    expect(fs.readFileSync(path.join(destination, "only-copy.txt"), "utf8")).toBe("preserve");
    expect(fs.readdirSync(target)).toEqual(["entry"]);
  });

  it("drains an in-flight swap once and blocks new writes until close is cancelled", async () => {
    const destination = path.join(target, "entry");
    fs.mkdirSync(destination);
    fs.writeFileSync(path.join(destination, "old.txt"), "preserve");
    fs.writeFileSync(path.join(source, "entry"), "replacement");
    const started = Promise.withResolvers();
    const release = Promise.withResolvers();
    const rename = fs.promises.rename.bind(fs.promises);
    spyOn(fs.promises, "rename").and.callFake(async (from, to) => {
      await rename(from, to);
      if (from === destination) {
        started.resolve();
        await release.promise;
      }
    });
    const sync = spyOn(main, "runSync").and.callThrough();
    const running = main.run();
    await started.promise;
    const duplicate = main.run();
    const closing = new AbortController();
    const observe = spyOn(closing.signal, "addEventListener").and.callThrough();
    let drained = false;
    const preparation = main.prepareToUnloadWindow(closing.signal).then(() => {
      drained = true;
    });
    const repeated = main.prepareToUnloadWindow(closing.signal);
    try {
      await main.run();
      expect(drained).toBeFalse();
      expect(sync).toHaveBeenCalledTimes(1);
      expect(observe).toHaveBeenCalledTimes(1);
    } finally {
      release.resolve();
      await Promise.all([running, duplicate, preparation, repeated]);
    }
    try {
      expect(fs.readFileSync(destination, "utf8")).toBe("replacement");
      expect(fs.readdirSync(target)).toEqual(["entry"]);
      await main.run();
      expect(sync).toHaveBeenCalledTimes(1);
    } finally {
      closing.abort();
    }
    await main.run();
    expect(sync).toHaveBeenCalledTimes(2);
    expect(lumine.notifications.addError).not.toHaveBeenCalled();
  });

  it("refuses a second configuration targeting the same active mirror", async () => {
    const second = path.join(root, "other");
    fs.mkdirSync(second);
    const config = path.join(second, ".sync");
    fs.writeFileSync(config, JSON.stringify({ target }));
    const copying = Promise.withResolvers();
    const release = Promise.withResolvers();
    const sync = spyOn(main, "syncDir").and.callFake(async () => {
      if (sync.calls.count() === 1) {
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
      expect(sync).toHaveBeenCalledTimes(1);
      expect(lumine.notifications.addError).toHaveBeenCalledWith("Sync failed", {
        detail: `The sync target is already being updated: ${target}`,
      });
    } finally {
      edge.dispose();
      release.resolve();
      await first;
    }
  });

  it("does not start the next copy or cleanup after the activation retires", async () => {
    fs.writeFileSync(path.join(source, "a.txt"), "A");
    fs.writeFileSync(path.join(source, "b.txt"), "B");
    fs.writeFileSync(path.join(target, "old.txt"), "keep");
    const copying = Promise.withResolvers();
    const release = Promise.withResolvers();
    const copy = fs.promises.copyFile.bind(fs.promises);
    const copies = spyOn(fs.promises, "copyFile").and.callFake(async (...args) => {
      copying.resolve();
      await release.promise;
      await copy(...args);
    });
    const stopped = Promise.withResolvers();
    const deactivate = main.deactivate.bind(main);
    spyOn(main, "deactivate").and.callFake(() => {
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
    expect(copies).toHaveBeenCalledTimes(1);
    expect(fs.readFileSync(path.join(target, "old.txt"), "utf8")).toBe("keep");
    expect(lumine.notifications.addError).not.toHaveBeenCalled();
  });

  it("keeps the backup and a concurrent claimant when rollback would overwrite it", async () => {
    const destination = path.join(target, "entry");
    fs.writeFileSync(destination, "only copy");
    fs.mkdirSync(path.join(source, "entry"));
    const rename = fs.promises.rename.bind(fs.promises);
    let backup;
    spyOn(fs.promises, "rename").and.callFake(async (from, to) => {
      await rename(from, to);
      if (from === destination) {
        backup = to;
        fs.writeFileSync(destination, "concurrent writer");
      }
    });
    await main.run();
    expect(lumine.notifications.addError.calls.mostRecent().args[1].detail).toContain(backup);
    expect(fs.readFileSync(backup, "utf8")).toBe("only copy");
    expect(fs.readFileSync(destination, "utf8")).toBe("concurrent writer");
    await main.run();
    expect(fs.readFileSync(backup, "utf8")).toBe("only copy");
    expect(fs.readFileSync(destination, "utf8")).toBe("concurrent writer");
  });

  it("preserves ignored files that prevent replacing a target directory", async () => {
    fs.writeFileSync(path.join(source, "entry"), "new file");
    fs.mkdirSync(path.join(target, "entry", "nested"), { recursive: true });
    const sibling = path.join(target, "entry", "important.txt");
    fs.writeFileSync(sibling, "unrelated data");
    const log = path.join(target, "entry", "nested", "keep.log");
    fs.writeFileSync(log, "private log");
    await main.run();
    expect(fs.readFileSync(sibling, "utf8")).toBe("unrelated data");
    expect(fs.readFileSync(log, "utf8")).toBe("private log");
    expect(fs.readFileSync(path.join(source, "entry"), "utf8")).toBe("new file");
    expect(lumine.notifications.addError).toHaveBeenCalled();
  });

  it("preserves a file claimed by another writer before the first copy", async () => {
    const destination = path.join(target, "new.txt");
    fs.writeFileSync(path.join(source, "new.txt"), "source");
    const copy = fs.promises.copyFile.bind(fs.promises);
    spyOn(fs.promises, "copyFile").and.callFake((from, to, ...args) => {
      if (to === destination) fs.writeFileSync(to, "concurrent write");
      return copy(from, to, ...args);
    });
    await main.run();
    expect(fs.readFileSync(destination, "utf8")).toBe("concurrent write");
    expect(lumine.notifications.addError).toHaveBeenCalled();
  });

  it("keeps a target edited while its old contents were being compared", async () => {
    const destination = path.join(target, "changed.txt");
    fs.writeFileSync(path.join(source, "changed.txt"), "source");
    fs.writeFileSync(destination, "before");
    const open = fs.promises.open.bind(fs.promises);
    spyOn(fs.promises, "open").and.callFake(async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file === destination) {
        const read = handle.read.bind(handle);
        spyOn(handle, "read").and.callFake(async (...params) => {
          const contents = await read(...params);
          fs.writeFileSync(file, "concurrent write");
          return contents;
        });
      }
      return handle;
    });
    await main.run();
    expect(fs.readFileSync(destination, "utf8")).toBe("concurrent write");
    expect(lumine.notifications.addError).toHaveBeenCalled();
  });

  it("uses two bounded buffers for equal files, including short reads and the last partial block", async () => {
    const input = path.join(source, "large.bin");
    const output = path.join(target, "large.bin");
    const bytes = Buffer.alloc(1024 * 1024 + 57, 91);
    fs.writeFileSync(input, bytes);
    fs.writeFileSync(output, bytes);
    const buffers = new Set();
    let totalRead = 0;
    const open = fs.promises.open.bind(fs.promises);
    spyOn(fs.promises, "open").and.callFake(async (file, ...args) => {
      const handle = await open(file, ...args);
      if (file === input || file === output) {
        const read = handle.read.bind(handle);
        spyOn(handle, "read").and.callFake(async (buffer, offset, length, position) => {
          buffers.add(buffer);
          const result = await read(buffer, offset, Math.min(length, 32769), position);
          totalRead += result.bytesRead;
          return result;
        });
      }
      return handle;
    });
    expect(await main.syncDir(source, target, [])).toBe(0);
    expect(totalRead).toBe(bytes.length * 2);
    expect(buffers.size).toBe(2);
    for (const buffer of buffers) expect(buffer.length).toBeLessThanOrEqual(128 * 1024);
  });

  it("skips comparison reads when file sizes differ", async () => {
    const input = path.join(source, "file.txt");
    const output = path.join(target, "file.txt");
    fs.writeFileSync(input, "longer");
    fs.writeFileSync(output, "old");
    const open = spyOn(fs.promises, "open").and.callThrough();
    expect(await main.syncDir(source, target, [])).toBe(1);
    expect(open.calls.allArgs().some(([file]) => file === input || file === output)).toBeFalse();
    expect(fs.readFileSync(output, "utf8")).toBe("longer");
  });

  it("keeps a directory when the staged source changes during copy", async () => {
    const input = path.join(source, "entry");
    const destination = path.join(target, "entry");
    fs.writeFileSync(input, "first");
    fs.mkdirSync(destination);
    const original = path.join(destination, "only-copy.txt");
    fs.writeFileSync(original, "keep");
    const copy = fs.promises.copyFile.bind(fs.promises);
    spyOn(fs.promises, "copyFile").and.callFake(async (from, ...args) => {
      await copy(from, ...args);
      if (from === input) fs.writeFileSync(input, "updated source");
    });
    await main.run();
    expect(lumine.notifications.addError).toHaveBeenCalled();
    expect(fs.readFileSync(original, "utf8")).toBe("keep");
    expect(fs.readdirSync(target)).toEqual(["entry"]);
  });

  it("never prunes a target when the selected source disappears after copying", async () => {
    const destination = path.join(target, "important.txt");
    fs.writeFileSync(destination, "keep");
    spyOn(main, "syncDir").and.callFake(async () => {
      fs.renameSync(source, path.join(root, "retired-source"));
      return 0;
    });
    await main.run();
    expect(fs.readFileSync(destination, "utf8")).toBe("keep");
    expect(lumine.notifications.addError).toHaveBeenCalled();
  });

  it("stops cleanup if the source disappears after the final configuration read", async () => {
    const destination = path.join(target, "important.txt");
    fs.writeFileSync(destination, "keep");
    const success = spyOn(lumine.notifications, "addSuccess");
    const access = fs.promises.access.bind(fs.promises);
    let disappeared = false;
    spyOn(fs.promises, "access").and.callFake(async (file, ...args) => {
      if (file === path.join(source, "important.txt") && !disappeared) {
        disappeared = true;
        fs.renameSync(source, path.join(root, "retired-source"));
      }
      return access(file, ...args);
    });
    await main.run();
    expect(disappeared).toBeTrue();
    expect(fs.readFileSync(destination, "utf8")).toBe("keep");
    expect(lumine.notifications.addError).toHaveBeenCalled();
    expect(success).not.toHaveBeenCalled();
  });

  it("preserves an ignored target file that conflicts with a source directory", async () => {
    fs.mkdirSync(path.join(source, "entry.log"));
    fs.writeFileSync(path.join(source, "entry.log", "new.txt"), "new child");
    const log = path.join(target, "entry.log");
    fs.writeFileSync(log, "private log");
    await main.run();
    expect(fs.readFileSync(log, "utf8")).toBe("private log");
    expect(lumine.notifications.addError).toHaveBeenCalled();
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
    expect(fs.existsSync(kept)).toBe(true);
    if (fs.existsSync(kept)) expect(fs.readFileSync(kept, "utf8")).toBe("target data");
    expect(lumine.notifications.addError).toHaveBeenCalled();
  });
});
