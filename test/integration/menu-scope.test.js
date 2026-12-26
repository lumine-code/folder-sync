const { describe, it } = require("node:test");
const assert = require("node:assert/strict");
const menu = require("../../menus/main.json");

describe("Folder Sync menu scope", () => {
  it("offers configuration creation only on folder headers and retains sync-file actions", () => {
    const tree = document.createElement("div");
    tree.className = "tree-view";
    tree.innerHTML = `
      <ul class="full-menu">
        <li class="directory">
          <div class="list-item"><span class="name">Folder</span></div>
          <ul>
            <li class="file" data-name=".sync"><span class="name">.sync</span></li>
            <li class="file" data-name="other.txt"><span class="name">other.txt</span></li>
          </ul>
        </li>
      </ul>`;
    globalThis.attachToDOM(tree);
    const registration = lumine.contextMenu.add(menu["context-menu"]);
    const commands = (selector) =>
      lumine.contextMenu
        .templateForElement(tree.querySelector(selector))
        .map((item) => item.command)
        .filter((command) => command?.startsWith("folder-sync:"));
    try {
      assert.deepEqual(commands(".list-item .name"), ["folder-sync:create"]);
      assert.deepEqual(commands('[data-name=".sync"] .name'), [
        "folder-sync:configure",
        "folder-sync:run",
        "folder-sync:open",
      ]);
      assert.deepEqual(commands('[data-name="other.txt"] .name'), []);
    } finally {
      registration.dispose();
      tree.remove();
    }
  });
});
