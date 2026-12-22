const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const { join } = require('node:path');
const { test } = require('node:test');
const vm = require('node:vm');

function createPullsPage() {
  const common = readFileSync(join(__dirname, '..', 'media', 'webview-common.js'), 'utf8');
  const source = readFileSync(join(__dirname, '..', 'media', 'pulls.js'), 'utf8');
  const posted = [];
  const windowListeners = new Map();
  const appListeners = new Map();
  const app = {
    innerHTML: '',
    addEventListener(type, listener) { appListeners.set(type, [...(appListeners.get(type) ?? []), listener]); },
    querySelector() { return null; }
  };
  const sandbox = {
    acquireVsCodeApi: () => ({ postMessage: message => posted.push(message), getState: () => undefined, setState() {} }),
    document: { getElementById: id => id === 'app' ? app : null, addEventListener() {} },
    window: {
      addEventListener(type, listener) { windowListeners.set(type, [...(windowListeners.get(type) ?? []), listener]); },
      scrollY: 0, scrollTo() {}, innerWidth: 1200, innerHeight: 800
    },
    setTimeout,
    clearTimeout
  };
  vm.createContext(sandbox);
  vm.runInContext(common, sandbox);
  vm.runInContext(source, sandbox);
  return {
    html: () => app.innerHTML,
    posted,
    send(message) { for (const listener of windowListeners.get('message') ?? []) { listener({ data: message }); } },
    click(target) {
      for (const listener of appListeners.get('click') ?? []) {
        listener({ target, stopPropagation() {}, preventDefault() {} });
      }
    }
  };
}

function rowClickTarget(rowDataset, actionDataset) {
  const row = { dataset: rowDataset };
  const target = {
    dataset: actionDataset ?? {},
    closest(selector) {
      if (selector === '[data-action]') { return actionDataset ? target : null; }
      if (selector === '[data-node-id]') { return row; }
      return null;
    }
  };
  return target;
}

function demoPullsState() {
  return {
    message: '',
    rows: [
      { id: 'pulls:C:/repo', kind: 'repo', label: 'demo', description: '1 pull request', depth: 0, expanded: true, icon: 'folder-opened' },
      {
        id: 'pr:1', kind: 'pr', label: '#12 Fix layout', description: '→ main · open', depth: 1,
        expanded: true, icon: 'git-pull-request', url: 'https://github.com/company/demo/pull/12',
        hasGroups: true, groupsExpanded: false, loaded: true
      },
      { id: 'pr:1:wf:10', kind: 'workflow', label: 'Build', depth: 2, expanded: true },
      { id: 'pr:1:wf:10:run:3', kind: 'run', label: '#3', description: '2026-12-22 15:00:00', depth: 3, icon: 'pass', tone: 'green' }
    ]
  };
}

test('should align Pull Requests rows with Local Branches branch, repository, commit and changed-file anchors', () => {
  const page = createPullsPage();
  assert.deepEqual(page.posted.map(message => message.type), ['ready']);
  page.send({ type: 'state', state: demoPullsState() });
  const html = page.html();
  assert.ok(!html.includes('view-message'), 'Populated Pull Requests rows omit the query summary line.');

  const repoStart = html.indexOf('data-node-id="pulls:C:/repo"');
  const repo = html.slice(html.lastIndexOf('<div class="row repo-row', repoStart), html.indexOf('data-node-id="pr:1"'));
  assert.match(repo, /class="row repo-row expanded"/);
  assert.match(repo, /data-kind="repo"/);
  assert.match(repo, /padding-left:2px/, 'Repository chevron starts at the same 2px offset as a Local Branches branch chevron.');
  assert.ok(repo.includes('twisty open') && repo.includes('codicon-chevron-right'), 'Repository rows carry a disclosure chevron.');
  assert.ok(repo.indexOf('class="twisty') < repo.indexOf('class="repo-icon'), 'The repository chevron precedes its folder icon.');
  assert.ok(repo.includes('codicon-folder-opened'), 'Repository rows reuse the native folder icon.');
  assert.ok(!repo.includes('branch-icon'), 'The folder icon itself sits where the Local Branches branch icon sits.');

  const prStart = html.indexOf('data-node-id="pr:1"');
  const pr = html.slice(html.lastIndexOf('<div class="row pr-row', prStart), html.indexOf('data-node-id="pr:1:wf:10"'));
  assert.match(pr, /class="row pr-row expanded"/);
  assert.match(pr, /data-kind="pr"/);
  assert.match(pr, /padding-left:30px/, 'PR icons start where Local Branches repository icons start.');
  assert.ok(pr.includes('codicon-git-pull-request'), 'Pull request rows keep their state Codicon.');
  assert.ok(!pr.includes('tone-green'), 'Pull request icons stay neutral instead of using the open-state green.');
  assert.ok(!pr.includes('twisty') && !pr.includes('chevron-right'), 'PR rows must not render a leading twisty.');
  assert.ok(pr.includes('data-action="togglePullGroups"') && pr.includes('data-expand="true"'));
  assert.ok(pr.includes('title="Expand Workflows"'));
  assert.ok(pr.includes('data-action="openLink"') && pr.includes('title="Open on GitHub"'));
  assert.ok(pr.indexOf('data-action="togglePullGroups"') < pr.indexOf('data-action="openLink"'), 'From right to left the link icon comes before the workflow expand/collapse icon.');
  assert.ok(pr.indexOf('class="row-actions"') > pr.indexOf('class="description"'), 'Actions stay right-aligned in the row.');

  const workflowStart = html.indexOf('data-node-id="pr:1:wf:10"');
  const workflow = html.slice(html.lastIndexOf('<div class="row workflow-row', workflowStart), html.indexOf('data-node-id="pr:1:wf:10:run:3"'));
  assert.match(workflow, /class="row workflow-row expanded"/);
  assert.match(workflow, /data-kind="workflow"/);
  assert.match(workflow, /padding-left:32px/, 'The workflow chevron starts at the timeline edge, centering it on the Local Branches commit dot at x=40px.');
  assert.ok(workflow.includes('twisty open') && workflow.includes('codicon-chevron-right'));
  assert.ok(workflow.includes('>Build<'));
  assert.ok(!/class="[^"]*(pr-icon|run-icon|repo-icon)/.test(workflow), 'Workflow rows display their name without a leading icon.');
  assert.ok(!workflow.includes('class="description"'), 'Workflow rows omit run counts and status wording.');
  assert.ok(!/runs|success|queued|in_progress/.test(workflow), 'Workflow rows show only their name.');

  const runStart = html.indexOf('data-node-id="pr:1:wf:10:run:3"');
  const run = html.slice(html.lastIndexOf('<div class="row run-row', runStart));
  assert.match(run, /class="row run-row tone-green"/);
  assert.match(run, /data-kind="run"/);
  assert.match(run, /padding-left:54px/, 'Run icons start at 32px timeline margin plus 22px tree base, matching changed-file icons.');
  assert.ok(run.includes('codicon-pass'));
  assert.ok(run.includes('<span class="label">#3</span>') && run.includes('<span class="description">2026-12-22 15:00:00</span>'), 'Run rows show only status icon, run id and full timestamp.');
  assert.ok(!/success|failure|push|queued|in_progress/.test(run), 'Run rows do not repeat status text or trigger events.');
});

test('should mirror Local Branches chevron and icon spacing for repository rows', () => {
  const treeCss = readFileSync(join(__dirname, '..', 'media', 'tree-view.css'), 'utf8');
  const css = readFileSync(join(__dirname, '..', 'media', 'pulls.css'), 'utf8');
  assert.match(treeCss, /\.repo-row \.twisty\s*\{[^}]*margin-right:\s*0;/);
  const repoIcon = /\.repo-row \.repo-icon\s*\{([^}]*)\}/.exec(css);
  assert.ok(repoIcon, 'Repository rows need a dedicated icon rule.');
  assert.match(repoIcon[1], /margin:\s*0 4px 0 2px;/, 'The 2px left margin places the folder icon at 2 + 16 + 2 = 20px, aligned with the branch icon.');
  assert.match(treeCss, /\.twisty\.open \.codicon\s*\{[^}]*transform:\s*rotate\(90deg\);/);
});

test('should right-align run timestamps and keep pull request icons neutral', () => {
  const css = readFileSync(join(__dirname, '..', 'media', 'pulls.css'), 'utf8');
  const runDescription = /\.run-row \.description\s*\{([^}]*)\}/.exec(css);
  assert.ok(runDescription, 'Run rows need a dedicated timestamp rule.');
  assert.match(runDescription[1], /margin-left:\s*auto;/);
  assert.match(runDescription[1], /text-align:\s*right;/);
  assert.match(runDescription[1], /flex:\s*0 0 auto;/);
  assert.ok(!/\.pr-row\.tone-[^{]*\.pr-icon/.test(css), 'Pull request icons must not be tinted by row tone.');
  assert.match(css, /\.run-row\.tone-green \.run-icon\s*\{[^}]*color:/, 'Run status colours remain available.');
});

test('should send native-style toggle and open messages from Pull Requests rows', () => {
  const page = createPullsPage();
  page.send({ type: 'state', state: demoPullsState() });

  const lastMessage = () => JSON.parse(JSON.stringify(page.posted.at(-1)));

  page.click(rowClickTarget({ nodeId: 'pr:1', kind: 'pr' }));
  assert.deepEqual(lastMessage(), { type: 'activatePull', id: 'pr:1' });

  page.click(rowClickTarget({ nodeId: 'pulls:C:/repo', kind: 'repo' }));
  assert.deepEqual(lastMessage(), { type: 'activateRepo', id: 'pulls:C:/repo' });

  page.click(rowClickTarget({ nodeId: 'pr:1:wf:10', kind: 'workflow' }));
  assert.deepEqual(lastMessage(), { type: 'toggleWorkflow', id: 'pr:1:wf:10' });

  page.click(rowClickTarget({ nodeId: 'pr:1:wf:10:run:3', kind: 'run' }));
  assert.deepEqual(lastMessage(), { type: 'openLink', id: 'pr:1:wf:10:run:3' });

  page.click(rowClickTarget({ nodeId: 'pr:1', kind: 'pr' }, { action: 'togglePullGroups', expand: 'true' }));
  assert.deepEqual(lastMessage(), { type: 'togglePullGroups', id: 'pr:1', expand: true });

  page.click(rowClickTarget({ nodeId: 'pr:1', kind: 'pr' }, { action: 'openLink' }));
  assert.deepEqual(lastMessage(), { type: 'openLink', id: 'pr:1' });
});
