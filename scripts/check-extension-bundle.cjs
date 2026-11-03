const assert = require("node:assert/strict");
const Module = require("node:module");
const path = require("node:path");

const originalLoad = Module._load;
let shownMessage;
Module._load = function (request, parent, isMain) {
  if (request === "vscode") {
    return { window: { showInformationMessage: (message) => (shownMessage = message) } };
  }
  return originalLoad.call(this, request, parent, isMain);
};

try {
  const extension = require(path.resolve("dist-fixture/extension.cjs"));
  assert.equal(typeof extension.activate, "function");
  assert.equal(typeof extension.deactivate, "function");
  extension.activate();
  assert.equal(shownMessage, "Extension bundle smoke test");
  extension.deactivate();
} finally {
  Module._load = originalLoad;
}
