const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs/promises");
const path = require("node:path");
const os = require("node:os");
describe("Folder Sync independent provider edges", () => {
  let main, directory, config, leases;
  beforeEach(async (t) => {
    for (const method of ["openPath", "openExternal", "openApplication", "showItemInFolder"])
      t.mock.method(lumine.shell, method, async () => {});
    t.mock.method(lumine.application, "openWindow", async () => {});
    main = (await lumine.packages.activatePackage("folder-sync")).mainModule;
    directory = await fs.realpath(
      await fs.mkdtemp(path.join(os.tmpdir(), "folder-sync-owned-edge-")),
    );
    config = path.join(directory, "owned.sync");
    await fs.writeFile(config, JSON.stringify({ target: directory }));
    leases = [];
  });
  afterEach(async () => {
    for (const lease of leases) lease.dispose();
    await lumine.packages.deactivatePackage("folder-sync");
    await lumine.fileWatchClient.settlePendingTeardown();
    if (
      path.dirname(await fs.realpath(directory)) !== (await fs.realpath(os.tmpdir())) ||
      !path.basename(directory).startsWith("folder-sync-owned-edge-")
    )
      throw Error("Unsafe fixture cleanup");
    await fs.rm(directory, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
  });
  for (const name of ["tree-view.selection", "open-external"]) {
    function offer(t) {
      const api =
        name === "tree-view.selection"
          ? {
              selectedPaths: t.mock.fn(() => [config]),
            }
          : { openExternal: t.mock.fn(async () => {}) };
      const lease = lumine.packages.serviceHub.provide(name, "1.0.0", api);
      leases.push(lease);
      return { api, lease };
    }
    for (const withdrawal of ["older", "newer", "none"]) {
      it(`opens the configured target after ${withdrawal} ${name} edge withdraws`, async (t) => {
        const other = name === "tree-view.selection" ? "open-external" : "tree-view.selection";
        leases.push(
          lumine.packages.serviceHub.provide(
            other,
            "1.0.0",
            other === "open-external"
              ? { openExternal: t.mock.fn(async () => {}) }
              : { selectedPaths: () => [config] },
          ),
        );
        const older = offer(t),
          newer = offer(t);
        if (withdrawal !== "none") (withdrawal === "older" ? older : newer).lease.dispose();
        await main.open();
        const expected = withdrawal === "newer" ? older : newer;
        if (name === "tree-view.selection")
          assert.equal(expected.api.selectedPaths.mock.callCount(), 1);
        else
          assert.deepEqual(
            expected.api.openExternal.mock.calls.map((call) => call.arguments),
            [[directory]],
          );
      });
    }
  }
});
