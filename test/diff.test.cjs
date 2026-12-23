const assert = require('node:assert/strict');
const Module = require('node:module');
const { join } = require('node:path');
const { test } = require('node:test');

function loadDiff(vscodeMock) {
  const dist = join(__dirname, '..', 'dist');
  for (const key of Object.keys(require.cache)) {
    if (key.startsWith(dist)) { delete require.cache[key]; }
  }
  const originalLoad = Module._load;
  Module._load = function (request, parent, isMain) {
    if (request === 'vscode') { return vscodeMock; }
    return originalLoad.call(this, request, parent, isMain);
  };
  try {
    return require(join(dist, 'diff.js'));
  } finally {
    Module._load = originalLoad;
  }
}

const left = { toString: () => 'super-cat-git:///a.txt' };
const right = { toString: () => 'file:///repo/a.txt' };

test('should apply the requested layout to the newly opened active native diff tab', async () => {
  const calls = [];
  let activeInput;
  class TabInputTextDiff {
    constructor(original, modified) { this.original = original; this.modified = modified; }
  }
  const vscodeMock = {
    TabInputTextDiff,
    workspace: { openTextDocument: async uri => ({ uri }) },
    window: { tabGroups: { activeTabGroup: { activeTab: { get input() { return activeInput; } } } } },
    commands: {
      executeCommand: async (name, ...args) => {
        calls.push({ name, args });
        if (name === 'vscode.diff') { activeInput = new TabInputTextDiff(left, right); }
      }
    }
  };
  const { openNativeDiff } = loadDiff(vscodeMock);
  await openNativeDiff(left, right, 'Compare', 'inline');
  assert.deepEqual(calls.map(call => call.name), ['vscode.diff', 'diffEditor.setViewMode.inline']);
  assert.deepEqual(calls[0].args, [left, right, 'Compare', { preview: true }]);
  assert.deepEqual(calls[1].args, []);
});

test('should pass the modified side resource when no active diff tab can be confirmed', async () => {
  const calls = [];
  const vscodeMock = {
    workspace: { openTextDocument: async uri => ({ uri }) },
    window: {},
    commands: { executeCommand: async (name, ...args) => { calls.push({ name, args }); } }
  };
  const { openNativeDiff } = loadDiff(vscodeMock);
  await openNativeDiff(left, right, 'Compare', 'sideBySide');
  assert.deepEqual(calls.map(call => call.name), ['vscode.diff', 'diffEditor.setViewMode.sideBySide']);
  assert.deepEqual(calls[1].args, [right]);
});

test('should report a layout command failure instead of silently leaving the wrong view mode', async () => {
  let activeInput;
  class TabInputTextDiff {
    constructor(original, modified) { this.original = original; this.modified = modified; }
  }
  const vscodeMock = {
    TabInputTextDiff,
    workspace: { openTextDocument: async uri => ({ uri }) },
    window: { tabGroups: { activeTabGroup: { activeTab: { get input() { return activeInput; } } } } },
    commands: {
      executeCommand: async name => {
        if (name === 'vscode.diff') { activeInput = new TabInputTextDiff(left, right); }
        else { throw new Error('command unavailable'); }
      }
    }
  };
  const { openNativeDiff } = loadDiff(vscodeMock);
  await assert.rejects(openNativeDiff(left, right, 'Compare', 'inline'), /Could not switch the diff editor to inline view\./);
});
