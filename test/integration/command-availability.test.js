const { describe, beforeEach, afterEach, it } = require("node:test");
const assert = require("node:assert/strict");
const { CompositeDisposable } = require("lumine");
describe("Folder Sync command availability", () => {
  let main, target, leases, snapshot;
  beforeEach(async () => {
    globalThis.attachToDOM(lumine.workspace.getElement());
    main = (await lumine.packages.activatePackage("folder-sync")).mainModule;
    target = document.createElement("div");
    target.className = "tree-view";
    lumine.workspace.getElement().appendChild(target);
    leases = new CompositeDisposable();
    snapshot = { count: 0, entries: [] };
    leases.add(
      main.consumeTreeViewSelection({
        getSelectionSnapshot: () => snapshot,
        selectedPaths: () => {
          throw Error("query materialized tree");
        },
      }),
    );
  });
  afterEach(() => {
    leases.dispose();
    target.remove();
  });
  it("distinguishes selected folders, sync configs and required external service", () => {
    const has = (id) => lumine.commands.canDispatch(target, "folder-sync:" + id);
    assert.equal(has("create"), false);
    assert.equal(has("run"), false);
    snapshot = { count: 1, entries: [{ path: "/project", kind: "directory" }] };
    assert.equal(has("create"), true);
    assert.equal(has("run"), false);
    snapshot = { count: 1, entries: [{ path: "/project/.sync", kind: "file" }] };
    assert.equal(has("run"), true);
    assert.equal(has("open"), false);
    leases.add(main.consumeOpenExternal({ openExternal() {} }));
    assert.equal(has("open"), true);
  });
});
