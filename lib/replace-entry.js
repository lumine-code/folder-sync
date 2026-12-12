const path = require("node:path");
const { promises: fs } = require("node:fs");

const stagingPrefix = ".lumine-folder-sync-";

function assertNotStaging(entryPath) {
  const name = path.basename(entryPath);
  if (name.startsWith(stagingPrefix) && name.length === stagingPrefix.length + 6) {
    // A concurrent mirror or a failed rollback can own the only remaining
    // copy of a target. Never prune it as an ordinary extra.
    throw new Error(`An unfinished sync needs attention: ${entryPath}`);
  }
}

function sameVersion(before, after) {
  return (
    before.dev === after.dev &&
    before.ino === after.ino &&
    before.size === after.size &&
    before.ctimeMs === after.ctimeMs &&
    before.mtimeMs === after.mtimeMs
  );
}

// Regular-file reads may be short. Compare only bytes filled from this block
// and fail closed if either file shrinks while it is being read.
async function readBlock(handle, buffer, length) {
  let offset = 0;
  while (offset < length) {
    const { bytesRead } = await handle.read(buffer, offset, length - offset, null);
    if (!bytesRead) throw new Error("A file changed while comparing its contents.");
    offset += bytesRead;
  }
}

async function sameContents(source, target, size) {
  if (!size) return true;
  const capacity = Math.min(size, 128 * 1024);
  const left = Buffer.allocUnsafe(capacity);
  const right = Buffer.allocUnsafe(capacity);
  const handles = [];
  try {
    handles.push(await fs.open(source, "r"));
    handles.push(await fs.open(target, "r"));
    for (let remaining = size; remaining > 0; remaining -= capacity) {
      const length = Math.min(capacity, remaining);
      await Promise.all([
        readBlock(handles[0], left, length),
        readBlock(handles[1], right, length),
      ]);
      if (left.compare(right, 0, length, 0, length) !== 0) return false;
    }
    return true;
  } finally {
    await Promise.all(handles.map((handle) => handle.close()));
  }
}

async function assertVacant(destination) {
  try {
    await fs.lstat(destination);
  } catch (error) {
    if (error.code === "ENOENT") return;
    throw error;
  }
  throw new Error(`Another writer claimed the sync target: ${destination}`);
}

// Stage on the destination filesystem. A failed copy can leave a partial
// file or subtree, but the original stays in place until staging succeeds.
async function replaceEntry(destination, original, changesType, prepare) {
  const stage = await fs.mkdtemp(path.join(path.dirname(destination), stagingPrefix));
  const next = path.join(stage, "next");
  const backup = path.join(stage, "previous");
  let keepBackup = false;
  try {
    const copied = await prepare(next);
    if (!sameVersion(original, await fs.lstat(destination)))
      throw new Error(`Target changed while staging a replacement: ${destination}`);
    if (!changesType) {
      await fs.rename(next, destination);
      return copied;
    }

    // A rename cannot replace a directory with a file or vice versa.
    await fs.rename(destination, backup);
    keepBackup = true;
    try {
      await assertVacant(destination);
      await fs.rename(next, destination);
    } catch (error) {
      try {
        await assertVacant(destination);
        await fs.rename(backup, destination);
        keepBackup = false;
      } catch (restoreError) {
        throw new AggregateError(
          [error, restoreError],
          `Unable to restore ${destination}. The original is preserved at ${backup}.`,
          { cause: restoreError },
        );
      }
      throw error;
    }
    keepBackup = false;
    return copied;
  } finally {
    if (!keepBackup) await fs.rm(stage, { recursive: true, force: true, maxRetries: 3 });
  }
}

module.exports = { assertNotStaging, replaceEntry, sameContents, sameVersion };
