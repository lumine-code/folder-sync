const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const fs = require("node:fs").promises;
const path = require("node:path");

describe("Folder Sync external opening ownership", () => {
  it("does not use a replacement external opener after reading an old selection", async (t) => {
    const main = (await lumine.packages.activatePackage("folder-sync")).mainModule;
    const originalOpen = t.mock.fn();
    const replacementOpen = t.mock.fn();
    const edge = main.consumeOpenExternal({ openExternal: originalOpen });
    let finishRead;
    const selectedPathResult = path.join(__dirname, "../fixtures", ".sync");
    t.mock.method(main, "selectedPath", () => selectedPathResult);
    const readFileResult = new Promise((resolve) => (finishRead = resolve));
    t.mock.method(fs, "readFile", () => readFileResult);

    const opening = main.open();
    edge.dispose();
    const replacement = main.consumeOpenExternal({ openExternal: replacementOpen });
    finishRead(JSON.stringify({ target: path.join(__dirname, "../fixtures") }));
    await assert.doesNotReject(opening);

    assert.equal(originalOpen.mock.callCount(), 0);
    assert.equal(replacementOpen.mock.callCount(), 0);
    replacement.dispose();
  });
});
