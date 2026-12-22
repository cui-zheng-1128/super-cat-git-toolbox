const { mkdir, mkdtemp, rm } = require('node:fs/promises');
const { tmpdir } = require('node:os');
const { join, resolve } = require('node:path');
const { runTests } = require('@vscode/test-electron');

const suites = [
  { name: 'extension host', entry: 'extension-host.cjs' },
  { name: 'conflict panel', entry: 'conflict-host.cjs' }
];

async function main() {
  const extensionDevelopmentPath = resolve(__dirname, '..');
  const executable = process.env.VSCODE_EXECUTABLE_PATH?.trim();
  for (const suite of suites) {
    const workspace = await mkdtemp(join(tmpdir(), 'super-cat-host-workspace-'));
    const profile = await mkdtemp(join(tmpdir(), 'super-cat-host-profile-'));
    const userDataDir = join(profile, 'user-data');
    const extensionsDir = join(profile, 'extensions');
    await mkdir(userDataDir);
    await mkdir(extensionsDir);
    console.log(`Running ${suite.name} smoke test...`);
    try {
      await runTests({
        extensionDevelopmentPath,
        extensionTestsPath: resolve(__dirname, suite.entry),
        launchArgs: [workspace, '--disable-extensions', `--user-data-dir=${userDataDir}`, `--extensions-dir=${extensionsDir}`],
        ...(executable ? { vscodeExecutablePath: executable } : {})
      });
    } finally {
      await rm(workspace, { recursive: true, force: true });
      await rm(profile, { recursive: true, force: true });
    }
  }
}

main().catch(error => {
  console.error(error);
  process.exitCode = 1;
});
