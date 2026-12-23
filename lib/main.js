const { CompositeDisposable, Disposable } = require("lumine");
const path = require("path");
const { promises: fs, constants } = require("fs");
const { assertNotStaging, replaceEntry, sameContents, sameVersion } = require("./replace-entry");

// Resolve existing ancestors too: a new target below a symlink must be checked
// against the real source before mkdir or the first copy changes anything.
async function resolveDirectoryPath(directoryPath) {
  try {
    return await fs.realpath(directoryPath);
  } catch (error) {
    if (error.code !== "ENOENT") throw error;
    const parentPath = path.dirname(directoryPath);
    const basename = path.basename(directoryPath);
    if (parentPath === directoryPath || basename === "..") throw error;
    return path.join(await resolveDirectoryPath(parentPath), basename);
  }
}

function containsDirectory(parentPath, directoryPath) {
  const relativePath = path.relative(parentPath, directoryPath);
  return (
    relativePath === "" ||
    (relativePath !== ".." &&
      !relativePath.startsWith(`..${path.sep}`) &&
      !path.isAbsolute(relativePath))
  );
}

function assertStorageChild(storagePath, targetPath) {
  if (
    !containsDirectory(storagePath, targetPath) ||
    path.relative(storagePath, targetPath) === ""
  ) {
    throw new Error("The sync name must identify a subdirectory inside the storage directory.");
  }
}

function isIgnoredFile(name, ignoreExts) {
  return name.toLowerCase() === "desktop.ini" || ignoreExts.includes(path.extname(name).slice(1));
}

async function validateTargetEntries(directoryPath, protectedExtensions) {
  let entries;
  try {
    entries = await fs.readdir(directoryPath, { withFileTypes: true });
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  for (const entry of entries) {
    const entryPath = path.join(directoryPath, entry.name);
    assertNotStaging(entryPath);
    if (entry.isSymbolicLink()) {
      throw new Error(
        `Target contains a symbolic link that could redirect synchronization: ${entryPath}`,
      );
    }
    if (entry.isDirectory()) await validateTargetEntries(entryPath, protectedExtensions);
    else if (protectedExtensions && isIgnoredFile(entry.name, protectedExtensions)) {
      throw new Error(`Cannot replace a target directory containing ignored files: ${entryPath}`);
    }
  }
}

async function assertSourceVersion(filePath, version) {
  if (!sameVersion(version, await fs.stat(filePath)))
    throw new Error(`Source changed while preparing a replacement: ${filePath}`);
}

function assertActive(owner) {
  if (owner.disposed) throw new Error("Folder sync was deactivated.");
}

module.exports = {
  provideBackgroundTips() {
    return {
      packageName: "folder-sync",
      tips: [
        "You can mirror a project folder to another location with {{ 'folder-sync:open' | keystroke }}",
      ],
    };
  },

  activate() {
    if (this.disposables) return;
    this.writes = new Map();
    this.closing = new Map();
    this.activeTargets = new Set();
    this.treeView = null;
    this.openExternal = null;
    this.serviceEdges = new Map();
    this.disposables = new CompositeDisposable(
      lumine.commands.add(".tree-view", {
        "folder-sync:create": {
          isAvailable: () =>
            this.canWrite() &&
            this.treeView?.getSelectionSnapshot?.().entries[0]?.kind === "directory",
          description: "Set up a new folder pair to keep in step.",
          didDispatch: () => this.create(),
        },
        "folder-sync:configure": {
          description: "Edit the destination and ignored extensions of a .sync file.",
          isAvailable: () => this.canWrite() && this.hasSyncSelection(),
          didDispatch: (event) => this.configure(event.context?.window),
        },
        "folder-sync:run": {
          isAvailable: () => this.canWrite() && this.hasSyncSelection(),
          description: "Copy the changed files between the configured folders.",
          didDispatch: () => this.run(),
        },
        "folder-sync:open": {
          isAvailable: () => Boolean(this.openExternal && this.hasSyncSelection()),
          description: "Open the configured synchronization target folder.",
          didDispatch: () => this.open(),
        },
      }),
    );
  },

  deactivate() {
    const writes = this.writes;
    this.writes = null;
    this.activeTargets = null;
    for (const [signal, resume] of this.closing ?? []) signal.removeEventListener("abort", resume);
    this.closing = null;
    this.disposables?.dispose();
    this.disposables = null;
    this.serviceEdges = null;
    if (writes?.size) return Promise.allSettled(writes.values());
  },

  canWrite() {
    return this.closing?.size === 0;
  },

  async prepareToUnloadWindow(signal) {
    signal.throwIfAborted();
    const { closing, writes } = this;
    if (!closing) return;
    if (!closing.has(signal)) {
      const resume = () => {
        closing.delete(signal);
        if (this.closing === closing && !closing.size) lumine.commands.invalidateAvailability();
      };
      closing.set(signal, resume);
      signal.addEventListener("abort", resume, { once: true });
      lumine.commands.invalidateAvailability();
    }
    await Promise.allSettled(writes.values());
    signal.throwIfAborted();
  },

  // Register before the first asynchronous read. The close hook then waits
  // through staging, installation and any rollback of an accepted operation.
  startWrite(filePath, action) {
    if (!this.canWrite()) return;
    const { writes } = this;
    const key = process.platform === "win32" ? filePath.toLowerCase() : filePath;
    if (writes.has(key)) return writes.get(key);
    const operation = Promise.resolve()
      .then(() => (this.writes === writes ? action() : undefined))
      .finally(() => writes.delete(key));
    writes.set(key, operation);
    return operation;
  },

  consumeTreeViewSelection(treeView) {
    return this.consumeService("treeView", treeView);
  },

  consumeOpenExternal(service) {
    return this.consumeService("openExternal", service);
  },

  consumeService(field, service) {
    const owner = this.disposables,
      generation = this.serviceEdges;
    if (!generation || owner.disposed) return new Disposable();
    let edges = generation.get(field);
    if (!edges) generation.set(field, (edges = new Map()));
    const token = {};
    edges.set(token, service);
    this[field] = service;
    lumine.commands.invalidateAvailability();
    const lease = new Disposable(() => {
      owner.remove(lease);
      edges.delete(token);
      if (this.serviceEdges === generation) this[field] = [...edges.values()].at(-1) ?? null;
      lumine.commands.invalidateAvailability();
    });
    owner.add(lease);
    return lease;
  },

  hasSyncSelection() {
    const entry = this.treeView?.getSelectionSnapshot?.().entries[0];
    return Boolean(entry && entry.kind === "file" && path.basename(entry.path) === ".sync");
  },

  // The tree view's first selected path, or null with a reason.
  selectedPath() {
    const selected = this.treeView?.selectedPaths?.()[0];
    if (!selected) {
      lumine.notifications.addWarning("folder-sync: nothing selected", {
        detail: "Select a folder or a .sync file in the tree view first.",
      });
      return null;
    }
    return selected;
  },

  getTargetPath(config) {
    if (!config || typeof config !== "object" || Array.isArray(config)) {
      throw new Error("The .sync configuration must be a JSON object.");
    }
    if (config.target) {
      if (typeof config.target !== "string" || !path.isAbsolute(config.target)) {
        throw new Error("The sync target must be an absolute directory path.");
      }
      return config.target;
    }
    if (config.name) {
      const storagePath = lumine.config.get("folder-sync.storagePath");
      if (storagePath) {
        if (typeof config.name !== "string" || !path.isAbsolute(storagePath)) {
          throw new Error("The storage path must be absolute and the sync name must be a string.");
        }
        const targetPath = path.join(storagePath, config.name);
        assertStorageChild(storagePath, targetPath);
        return targetPath;
      }
    }
    return null;
  },

  async exists(filePath) {
    try {
      await fs.access(filePath);
      return true;
    } catch (error) {
      if (error.code === "ENOENT" || error.code === "ENOTDIR") return false;
      throw error;
    }
  },

  async create() {
    if (!this.canWrite()) return;
    const dPath = this.selectedPath();
    if (!dPath) return;
    return this.startWrite(dPath, () => this.createConfig(dPath));
  },

  async createConfig(dPath) {
    const owner = this.disposables;
    const [pPath] = lumine.project.relativizePath(dPath);
    const selected = await fs.lstat(dPath);
    if (this.disposables !== owner) return;
    if (!selected.isDirectory()) {
      lumine.notifications.addError("Selected item is not directory", {
        detail: dPath,
      });
      return;
    }
    if (!pPath || lumine.project.relativizePath(dPath)[0] !== pPath) return;
    const name = path.basename(pPath);
    const configPath = path.join(dPath, ".sync");
    try {
      await fs.writeFile(configPath, JSON.stringify({ name }, null, 2), { flag: "wx" });
    } catch (error) {
      if (error.code !== "EEXIST") throw error;
      lumine.notifications.addError(".sync already exists", { detail: configPath });
    }
  },

  async configure(window) {
    const file = this.selectedPath();
    if (!file || path.basename(file) !== ".sync" || !this.canWrite()) return;
    const owner = this.disposables;
    try {
      const original = await fs.readFile(file, "utf8");
      const config = JSON.parse(original);
      if (
        !config ||
        typeof config !== "object" ||
        Array.isArray(config) ||
        (config.ignoreExts != null &&
          (!Array.isArray(config.ignoreExts) ||
            !config.ignoreExts.every((value) => typeof value === "string")))
      )
        throw new Error("Expected an object with an optional list of ignored extensions.");
      if (owner.disposed || window?.isDestroyed()) return;
      const host = lumine.workspace.addInputDialog(
        {
          fields: [
            {
              id: "mode",
              type: "select",
              placeholderText: "Destination type",
              items: [
                { value: "target", label: "Absolute directory" },
                { value: "name", label: "Folder inside storage" },
              ],
            },
            {
              id: "destination",
              placeholderText: "Destination",
              infoMessage:
                "Use an absolute directory or a name inside the configured storage folder.",
              validate: (value, values) => {
                if (!value.trim() || /[\r\n\0]/.test(value))
                  return "Enter a destination on one line.";
                try {
                  if (!this.getTargetPath({ [values.mode]: value.trim() }))
                    return "Set a storage directory or choose an absolute path.";
                } catch (error) {
                  return error.message;
                }
              },
            },
            {
              id: "ignore",
              placeholderText: "Ignored extensions",
              infoMessage: "Separate extensions with commas, for example log, tmp.",
            },
          ],
        },
        { window, className: "folder-sync-config" },
      );
      const lease = new Disposable(() => host.destroy());
      owner.add(lease);
      host.onDidDestroy(() => owner.remove(lease));
      host.onDidHide(() => queueMicrotask(() => lease.dispose()));
      host.getModel().onDidConfirm(async ({ dialog, values }) => {
        if (
          !host.isVisible() ||
          owner.disposed ||
          !this.canWrite() ||
          this.writes.has(process.platform === "win32" ? file.toLowerCase() : file)
        )
          return;
        const next = { ...config };
        delete next.name;
        delete next.target;
        next[values.mode] = values.destination.trim();
        next.ignoreExts = [
          ...new Set(
            values.ignore
              .split(",")
              .map((value) => value.trim().replace(/^\./, ""))
              .filter(Boolean),
          ),
        ];
        dialog.setReadOnly(true);
        try {
          await this.startWrite(file, async () => {
            const stat = await fs.lstat(file);
            if (!stat.isFile()) throw new Error("Choose a regular .sync file.");
            const temp = file + "." + require("node:crypto").randomUUID() + ".tmp";
            try {
              await fs.writeFile(temp, JSON.stringify(next, null, 2) + "\n", {
                flag: "wx",
                mode: stat.mode & 0o777,
              });
              if (
                (await fs.readFile(file, "utf8")) !== original ||
                lumine.project
                  .getBuffers()
                  .some((buffer) => buffer.getPath() === file && buffer.isModified())
              )
                throw new Error("The .sync file has changed. Save it and reopen the form.");
              await fs.rename(temp, file);
            } finally {
              await fs.rm(temp, { force: true });
            }
          });
          if (!owner.disposed && host.isVisible()) host.hide();
        } catch (error) {
          if (!owner.disposed && host.isVisible()) {
            dialog.setReadOnly(false);
            dialog.setStatus({ type: "error", message: error.message });
          } else if (!owner.disposed)
            lumine.notifications.addError("Unable to save .sync", { detail: error.message });
        }
      });
      return host.show({
        crumb: "Configure sync",
        values: {
          mode: config.target || !config.name ? "target" : "name",
          destination: config.target || config.name || "",
          ignore: (config.ignoreExts ?? []).join(", "),
        },
      });
    } catch (error) {
      if (!owner.disposed)
        lumine.notifications.addError("Cannot configure .sync", { detail: error.message });
    }
  },

  async run() {
    if (!this.canWrite()) return;
    const configPath = this.selectedPath();
    if (!configPath) return;
    if (path.basename(configPath) !== ".sync") {
      lumine.notifications.addError("File is not valid .sync", {
        detail: configPath,
      });
      return;
    }
    return this.startWrite(configPath, () => this.runSync(configPath));
  },

  async runSync(configPath) {
    const owner = this.disposables;
    let config, contents;
    try {
      contents = await fs.readFile(configPath, "utf8");
      if (this.disposables !== owner) return;
      config = JSON.parse(contents);
    } catch (err) {
      if (this.disposables !== owner) return;
      lumine.notifications.addError("Failed to parse .sync file", {
        detail: err.message,
      });
      return;
    }
    let dstDir;
    try {
      dstDir = this.getTargetPath(config);
    } catch (error) {
      lumine.notifications.addError("Invalid .sync configuration", { detail: error.message });
      return;
    }
    if (!dstDir) {
      lumine.notifications.addError("Missing target or name in config");
      return;
    }
    if (this.disposables !== owner) return;
    const ignoreExts = config.ignoreExts || [];
    const srcDir = path.dirname(configPath);
    const targets = this.activeTargets;
    let claimedTarget;

    try {
      const [sourcePath, targetPath, storagePath, configVersion] = await Promise.all([
        resolveDirectoryPath(srcDir),
        resolveDirectoryPath(dstDir),
        config.target ? null : resolveDirectoryPath(lumine.config.get("folder-sync.storagePath")),
        fs.stat(configPath),
      ]);
      if (this.disposables !== owner) return;
      if (storagePath) assertStorageChild(storagePath, targetPath);
      if (containsDirectory(sourcePath, targetPath) || containsDirectory(targetPath, sourcePath)) {
        throw new Error(
          "Source and target folders must be separate; neither can contain the other.",
        );
      }
      // Separate .sync files can point at the same physical destination.
      if (
        [...targets].some(
          (other) => containsDirectory(other, targetPath) || containsDirectory(targetPath, other),
        )
      )
        throw new Error(`The sync target is already being updated: ${targetPath}`);
      targets.add(targetPath);
      claimedTarget = targetPath;
      await validateTargetEntries(targetPath);
      if (this.disposables !== owner) return;
      lumine.notifications.addHint("Folder sync started...", {
        detail: `src: ${srcDir}\ndst: ${dstDir}`,
      });
      if (this.disposables !== owner) return;
      const changes = [];
      const record = (marker, source, directory = false) => {
        const relative = path.relative(sourcePath, source).split(path.sep).join("/");
        // Keep one operation per line even for filenames containing line breaks.
        const name = /[\r\n]/.test(relative) ? JSON.stringify(relative) : relative;
        changes.push(`${marker} ${name}${directory ? "/" : ""}`);
      };
      const copied = await this.syncDir(sourcePath, targetPath, ignoreExts, record);
      if (this.disposables !== owner) return;
      // Losing the source during copying must never turn a mirror into an
      // empty source and prune the entire target.
      if (
        (await fs.readFile(configPath, "utf8")) !== contents ||
        this.getTargetPath(config) !== dstDir
      )
        throw new Error("The sync configuration changed while copying.");
      if (this.disposables !== owner) return;
      const assertSource = async () => {
        const current = await fs.stat(configPath);
        if (
          this.disposables !== owner ||
          !sameVersion(configVersion, current) ||
          this.getTargetPath(config) !== dstDir
        )
          throw new Error("The sync source or configuration changed during cleanup.");
      };
      const deleted = await this.deleteExtras(
        sourcePath,
        targetPath,
        ignoreExts,
        assertSource,
        record,
      );
      await assertSource();
      if (copied || deleted) {
        lumine.notifications.addSuccess(`Folder synced (copied: ${copied}, deleted: ${deleted})`, {
          detail: changes.join("\n"),
          detailGrammar: "source.diff",
          detailCollapsed: changes.length > 1,
          dismissable: true,
        });
      } else {
        lumine.notifications.addSuccess("Nothing to sync");
      }
    } catch (err) {
      if (this.disposables !== owner) return;
      lumine.notifications.addError("Sync failed", { detail: err.message });
    } finally {
      if (claimedTarget) targets.delete(claimedTarget);
    }
  },

  async syncDir(srcDir, dstDir, ignoreExts, record, staging = false, owner = this.disposables) {
    let copied = 0;
    assertActive(owner);
    await fs.mkdir(dstDir, { recursive: true });
    const items = await fs.readdir(srcDir, { withFileTypes: true });

    for (const item of items) {
      assertActive(owner);
      if (item.name === ".sync") continue;
      const srcPath = path.join(srcDir, item.name);
      const dstPath = path.join(dstDir, item.name);
      assertNotStaging(dstPath);
      if (!item.isDirectory() && isIgnoredFile(item.name, ignoreExts)) continue;
      const target = await fs.lstat(dstPath).catch((error) => {
        if (error.code !== "ENOENT") throw error;
      });
      assertActive(owner);
      if (target && !target.isFile() && !target.isDirectory())
        throw new Error(`Cannot replace a non-file target: ${dstPath}`);
      if (item.isDirectory()) {
        if (target?.isFile()) {
          if (isIgnoredFile(item.name, ignoreExts)) {
            throw new Error(`Cannot replace an ignored target file: ${dstPath}`);
          }
          const source = await fs.stat(srcPath);
          copied += await replaceEntry(dstPath, target, true, async (next) => {
            const count = await this.syncDir(srcPath, next, ignoreExts, record, true, owner);
            await assertSourceVersion(srcPath, source);
            assertActive(owner);
            return count;
          });
        } else {
          copied += await this.syncDir(srcPath, dstPath, ignoreExts, record, staging, owner);
        }
        continue;
      }
      if (!target) {
        const source = staging && (await fs.stat(srcPath));
        assertActive(owner);
        await fs.copyFile(srcPath, dstPath, constants.COPYFILE_EXCL);
        if (staging) await assertSourceVersion(srcPath, source);
        record?.("+", srcPath);
        copied++;
        continue;
      }
      const source = await fs.stat(srcPath);
      if (!source.isFile()) {
        throw new Error(`Cannot copy a source entry that is not a regular file: ${srcPath}`);
      }
      if (
        target.isFile() &&
        source.size === target.size &&
        (await sameContents(srcPath, dstPath, source.size))
      ) {
        await assertSourceVersion(srcPath, source);
        if (!sameVersion(target, await fs.lstat(dstPath)))
          throw new Error(`Target changed while comparing files: ${dstPath}`);
        continue;
      }
      copied += await replaceEntry(dstPath, target, target.isDirectory(), async (next) => {
        assertActive(owner);
        await fs.copyFile(srcPath, next, constants.COPYFILE_EXCL);
        if (target.isDirectory()) await validateTargetEntries(dstPath, ignoreExts);
        await assertSourceVersion(srcPath, source);
        assertActive(owner);
        return 1;
      });
      record?.("!", srcPath);
    }
    return copied;
  },

  async deleteExtras(srcDir, dstDir, ignoreExts, assertSource, record) {
    let deleted = 0;
    const dstItems = await fs.readdir(dstDir, { withFileTypes: true });

    for (const item of dstItems) {
      const srcPath = path.join(srcDir, item.name);
      const dstPath = path.join(dstDir, item.name);
      assertNotStaging(dstPath);

      if (!item.isDirectory() && isIgnoredFile(item.name, ignoreExts)) continue;

      const srcExists = await this.exists(srcPath);

      if (item.isDirectory()) {
        deleted += await this.deleteExtras(srcPath, dstPath, ignoreExts, assertSource, record);
        // An absent source directory can still contain ignored target files.
        // Remove its non-ignored descendants, then only an empty directory.
        if (!srcExists && (await fs.readdir(dstPath)).length === 0) {
          await assertSource();
          await fs.rmdir(dstPath);
          record?.("-", srcPath, true);
          deleted++;
        }
      } else if (!srcExists) {
        await assertSource();
        await fs.rm(dstPath);
        record?.("-", srcPath);
        deleted++;
      }
    }
    return deleted;
  },

  async open() {
    const owner = this.disposables;
    const openExternal = this.openExternal;
    if (!openExternal) return;
    const configPath = this.selectedPath();
    if (!configPath) return;
    let config;
    try {
      config = JSON.parse(await fs.readFile(configPath, "utf8"));
    } catch (err) {
      lumine.notifications.addError("Failed to parse config file", {
        detail: err.message,
      });
      return;
    }
    let targetPath;
    try {
      targetPath = this.getTargetPath(config);
    } catch (error) {
      lumine.notifications.addError("Invalid .sync configuration", { detail: error.message });
      return;
    }
    if (!targetPath) {
      lumine.notifications.addError("Missing target or name in config");
      return;
    }
    if (this.disposables !== owner || owner?.disposed || this.openExternal !== openExternal) return;
    openExternal.openExternal(targetPath);
  },
};
