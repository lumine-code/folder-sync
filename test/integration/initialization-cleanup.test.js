const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
describe("folder-sync initialization cleanup", () => {
  let pack;

  beforeEach(async () => {
    if (lumine.packages.isPackageLoaded("folder-sync"))
      await lumine.packages.unloadPackage("folder-sync", { serialize: false });
    pack = lumine.packages.loadPackage("folder-sync");
    pack.initializeForExternalUse("workspace restoration");
  });

  afterEach(async () => {
    if (lumine.packages.isPackageLoaded("folder-sync"))
      await lumine.packages.unloadPackage("folder-sync", { serialize: false });
  });

  it("deactivates before activation and can activate again", async () => {
    const scope = pack.lifecycleContext.subscriptions;
    assert.equal(pack.mainActivationStarted, false);
    await assert.doesNotReject(pack.deactivate());
    assert.equal(scope.disposed, true);
    pack = await lumine.packages.activatePackage("folder-sync");
    assert.equal(pack.mainActivated, true);
    assert.notEqual(pack.lifecycleContext.subscriptions, scope);
  });

  it("unloads before activation starts", async () => {
    assert.equal(pack.mainInitialized, true);
    assert.equal(pack.mainActivationStarted, false);
    await assert.doesNotReject(lumine.packages.unloadPackage("folder-sync", { serialize: false }));
    assert.equal(lumine.packages.isPackageLoaded("folder-sync"), false);
  });
});
