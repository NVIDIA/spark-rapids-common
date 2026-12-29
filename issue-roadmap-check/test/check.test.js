// Copyright (c) 2026, NVIDIA CORPORATION.
//
// Licensed under the Apache License, Version 2.0 (the "License");
// you may not use this file except in compliance with the License.
// You may obtain a copy of the License at
//
//     http://www.apache.org/licenses/LICENSE-2.0
//
// Unless required by applicable law or agreed to in writing, software
// distributed under the License is distributed on an "AS IS" BASIS,
// WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
// See the License for the specific language governing permissions and
// limitations under the License.

'use strict';

const assert = require('node:assert/strict');
const {readFileSync} = require('node:fs');
const {join} = require('node:path');
const {test} = require('node:test');
const {check, optionsFromEnv} = require('../index');

const repo = 'NVIDIA/cudf-spark';
const prUrl = `https://github.com/${repo}/pull/123`;
const head = 'a'.repeat(40);
const base = 'b'.repeat(40);
const tip = 'c'.repeat(40);
const merge = 'd'.repeat(40);
const marker = '<!-- issue-roadmap-reminder:v1 -->';
const bot = 'github-actions[bot]';
const defaultWorkflow = 'Pre-merge issue Roadmap check';
const defaultRunId = 424242;
const defaultRunUrl = `https://github.com/${repo}/actions/runs/${defaultRunId}`;

function issue(number = 7, name = repo) {
  return {id: `I${number}`, number, title: `Fix issue ${number}`,
    state: 'OPEN', stateReason: null, labels: page([]),
    url: `https://github.com/${name}/issues/${number}`, repository: {nameWithOwner: name}};
}

function page(nodes, cursor = null) {
  return {nodes, pageInfo: {hasNextPage: cursor !== null, endCursor: cursor}};
}

function closing(connection, defaultBranch = 'main') {
  return {repository: {defaultBranchRef: {name: defaultBranch}, pullRequest: {closingIssuesReferences: connection}}};
}

function resolved(node) {
  return {repository: {issueOrPullRequest: node ? {__typename: 'Issue', ...node} : null}};
}

function item(name = null, project = 'P') {
  return {project: {id: project}, fieldValueByName: name === null ? null : {name}};
}

function projects(...nodes) {
  const projectV2 = {id: 'P', field: {__typename: 'ProjectV2SingleSelectField'}};
  return {organization: {projectV2}, nodes: nodes.map(([id, projectItems]) => ({id, projectItems}))};
}

function comment(body = marker, login = bot) {
  return {id: 42, body, user: {login}, html_url: prUrl + '#issuecomment-42'};
}

function http(status) {
  return Object.assign(new Error('github-secret'), {status});
}

function versionFile(text = '<project><version>26.12.0-SNAPSHOT</version></project>') {
  return {type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64')};
}

function markMerged(f) {
  Object.assign(f.pr, {state: 'closed', merged: true, merge_commit_sha: merge});
  Object.assign(f.context.payload, {action: 'closed', pull_request: structuredClone(f.pr)});
}

function dispatch(f) {
  f.context.eventName = 'workflow_dispatch';
  f.context.payload = {};
  f.env.PR_NUMBER = '123';
}

function fixture() {
  const pr = {number: 123, state: 'open', merged: false, user: {type: 'User'}, head: {sha: head},
    base: {sha: base, ref: 'main'}, body: '', html_url: prUrl, title: 'Human PR'};
  const context = {
    eventName: 'pull_request_target',
    workflow: defaultWorkflow,
    runId: defaultRunId,
    payload: {number: 123, action: 'opened', pull_request: structuredClone(pr)},
  };
  const env = {GITHUB_REPOSITORY: repo, PROJECT_TOKEN: 'project-secret'};
  const calls = [];
  const requests = name => calls.filter(call => call.name === name).map(call => call.options);
  const waits = [];
  const errors = [];
  const warnings = [];
  const outputs = [];
  const clients = [];
  const core = {
    setOutput: (key, value) => outputs.push([key, value]),
    setFailed: message => errors.push(message),
    warning: message => warnings.push(message),
  };
  const api = {
    get: () => pr,
    listComments: () => [],
    closing: () => closing(page([issue()])),
    resolveIssue: ({variables: {number}}) => resolved(issue(number)),
    projects: () => projects(['I7', page([item()])]),
    getRef: () => ({ref: 'refs/heads/' + pr.base.ref, object: {type: 'commit', sha: tip}}),
    getCommit: () => ({parents: [{sha: tip}]}),
    getContent: () => { throw http(404); },
    createComment: () => comment(),
    updateComment: () => ({}),
    addLabels: () => [],
    removeLabel: () => [],
  };

  // Model Octokit's request hook before response unwrapping, including Link pages.
  function client(project) {
    let wrap;
    function send(name, method, options) {
      const params = {baseUrl: 'https://api.github.com', url: '/repos/test', method, ...options,
        request: {proxy: true, retries: 3, ...options?.request}};
      return wrap(async () => {
        // Octokit's endpoint.merge reapplies request defaults after the hook.
        params.request = {retries: 3, ...params.request};
        calls.push({name, project, options: {...params}});
        return {data: await api[name](params)};
      }, params);
    }
    const rest = (name, method = 'GET') => params => send(name, method, params);
    return {
      hook: {wrap: (name, fn) => { assert.equal(name, 'request'); wrap = fn; }},
      graphql: async (query, variables) => {
        const name = query.includes('closingIssuesReferences') ? 'closing' :
          query.includes('issueOrPullRequest') ? 'resolveIssue' :
          query.includes('query IssueLabels') ? 'labels' : 'projects';
        return (await send(name, 'POST', {url: '/graphql', query, variables})).data;
      },
      rest: {
        pulls: {get: rest('get')},
        git: {getRef: rest('getRef'), getCommit: rest('getCommit')},
        issues: {listComments: rest('listComments'), createComment: rest('createComment', 'POST'),
          updateComment: rest('updateComment', 'PATCH'), addLabels: rest('addLabels', 'POST'),
          removeLabel: rest('removeLabel', 'DELETE')},
        repos: {getContent: rest('getContent')},
      },
      paginate: {
        async *iterator(method, params) {
          for (let page = 1; ; page++) {
            const url = page === 1 ? '/first' : (api.nextUrl ?? 'https://api.github.com/next');
            const {data} = await method({...params, page, url});
            yield {data};
            if (data.length < params.per_page || page >= 3) return;
          }
        },
      },
    };
  }

  async function run(expected) {
    const github = client(false);
    const getOctokit = (token, opts) => { clients.push({token, opts}); return client(true); };
    const result = await check({github, getOctokit, context, core, options: optionsFromEnv(env),
      wait: async ms => waits.push(ms)});
    assert.equal(result, expected, errors.join('\n') || undefined);
    assert.deepEqual(outputs, [['result', expected]]);
    assert.equal(errors.length, ['error', 'invalid_issue', 'missing', 'version_mismatch'].includes(expected) ? 1 : 0);
    if (expected === 'invalid_issue') assert.match(errors[0], /invalid closing issue/i);
    if (expected === 'missing') assert.match(errors[0], /^One or more linked closing issues need a Roadmap\./);
    if (expected === 'version_mismatch') assert.match(errors[0], /do not match the target branch version/);
    assert.ok(requests('get').length <= 2);
    assert.ok(requests('getRef').length + requests('getCommit').length <= 1);
    assert.ok(requests('getContent').length <= 1);
    assert.ok(requests('createComment').length + requests('updateComment').length <= 1);
    assert.doesNotMatch([...errors, ...warnings].join('\n'), /github-secret|project-secret/);
    assert.ok(clients.length <= 1);
    if (clients.length) assert.equal(clients[0].token, 'project-secret');
    for (const {name, options, project} of calls) {
      assert.equal(project, name === 'projects');
      assert.equal(options.request.redirect, 'error');
      assert.ok(options.request.signal instanceof AbortSignal);
      assert.equal(options.request.proxy, true);
      assert.equal(options.request.retries, name === 'createComment' ? 0 : undefined);
      if (name === 'closing' || name === 'resolveIssue') {
        assert.match(options.query, /\.\.\.LinkedIssue/);
        assert.match(options.query, /fragment LinkedIssue on Issue\s*\{[^}]*state stateReason/);
        assert.match(options.query, /\$includeLabels: Boolean!/);
        assert.match(options.query, /labels\(first: 100\) @include\(if: \$includeLabels\)/);
        assert.match(options.query, /nodes \{ name \}\s*pageInfo \{ hasNextPage endCursor \}/);
        assert.equal(options.variables.includeLabels, env.INVALID_ISSUE_LABELS?.trim() !== '');
      }
      if (name === 'projects') {
        assert.match(options.query, /projectV2\(number: \$number\)/);
        assert.match(options.query, /projectItems\(first: 100, includeArchived: true, after: \$cursor\)/);
        assert.match(options.query, /fieldValueByName\(name: "Roadmap"\)/);
        assert.ok(options.variables.ids.length <= 50);
      } else if (name === 'labels') {
        assert.match(options.query, /labels\(first: 100, after: \$cursor\)/);
      } else if (name === 'resolveIssue') {
        const vars = options.variables;
        assert.equal((vars.owner + '/' + vars.repo).toLowerCase(), repo.toLowerCase());
        assert.ok(Number.isSafeInteger(vars.number) && vars.number > 0 && vars.number <= 2147483647);
      } else {
        const vars = options.variables ?? options;
        assert.equal(vars.owner + '/' + vars.repo, repo);
        if (name === 'closing') assert.equal(vars.number, 123);
        if (name === 'get') assert.equal(vars.pull_number, 123);
        if (name === 'getRef') assert.equal(vars.ref, 'heads/' + pr.base.ref);
        if (name === 'getCommit') assert.equal(vars.commit_sha, merge);
        if (['listComments', 'createComment', 'addLabels', 'removeLabel'].includes(name)) {
          assert.equal(vars.issue_number, 123);
        }
        if (name === 'updateComment') assert.equal(vars.comment_id, 42);
        if (name.startsWith('list')) assert.equal(vars.per_page, 100);
      }
    }
  }

  function written(name = 'updateComment') {
    const writes = requests(name);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].body.split(marker).length, 2);
    assert.doesNotMatch(writes[0].body, /last_checked|last_status/);
    return writes[0].body;
  }

  return {env, context, pr, api, calls, requests, waits, errors, warnings, clients, run, written};
}

test('github-script uses the repository token, enables built-in retries and returns the raw result', () => {
  const action = readFileSync(join(__dirname, '..', 'action.yml'), 'utf8');
  assert.match(action, /uses: actions\/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3 # v9.0.0/);
  assert.ok(action.includes('github-token: ${{ inputs.github-token }}'));
  assert.match(action,
    /invalid-issue-labels:\s+description: .+\s+required: false\s+default: 'duplicate,wontfix,invalid'/);
  assert.ok(action.includes('INVALID_ISSUE_LABELS: ${{ inputs.invalid-issue-labels }}'));
  assert.match(action, /check-version-match:\s+description: .+\s+required: false\s+default: 'false'/);
  assert.ok(action.includes('CHECK_VERSION_MATCH: ${{ inputs.check-version-match }}'));
  assert.match(action, /debug: false/);
  assert.match(action, /retries: 3/);
  assert.match(action, /retry-exempt-status-codes: 400,401,403,404,409,422/);
  assert.match(action, /result-encoding: string/);
  assert.match(action, /Check outcome .*invalid_issue.*version_mismatch/);
  assert.match(action, /return await check\(\{github, getOctokit, context, core,/);
  assert.doesNotMatch(action, /status-context|cooldown-seconds/);
  assert.doesNotMatch(action.split('script: |')[1], /\$\{\{/);
});

test('eligible events without closing issues never access the project token or files', async () => {
  for (const [action, key] of [['opened'], ['edited', 'body'], ['edited', 'base'], ['edited', 'title'],
    ['reopened'], ['ready_for_review'], ['synchronize']]) {
    const f = fixture();
    Object.assign(f.context.payload, {action, changes: key ? {[key]: {}} : {}});
    Object.defineProperty(f.env, 'PROJECT_TOKEN', {get() { throw new Error('Unexpected credential access'); }});
    f.api.closing = () => closing(page([]));
    await f.run('no_issues');
    assert.deepEqual(f.clients, []);
    assert.deepEqual(f.waits, []);
    assert.deepEqual(f.requests('getContent'), []);
    assert.deepEqual(f.requests('createComment'), []);
  }
});

test('title-only PR edits still fail when a linked issue has no Roadmap', async () => {
  const f = fixture();
  Object.assign(f.context.payload, {action: 'edited', changes: {title: {from: 'Original'}}});
  f.pr.body = 'Fixes #7';
  await f.run('missing');
  assert.deepEqual(f.waits, []);
  assert.equal(f.requests('closing').length, 1);
  assert.ok(f.written('createComment').includes('[#7]'));
});

test('unrelated events skip before making requests', async () => {
  for (const [eventName, payload] of [
    ['pull_request_target', {action: 'closed'}],
    ['pull_request_target', {action: 'closed', number: 123, pull_request: {merged: false}}],
    ['issue_comment', {action: 'edited', issue: {number: 123, pull_request: {url: prUrl}}}],
    ['pull_request', {action: 'opened', number: 123}],
  ]) {
    const f = fixture();
    f.context.eventName = eventName;
    f.context.payload = payload;
    await f.run('skipped');
    assert.deepEqual(f.calls, []);
  }
});

test('skip PRs with [bot] in the live title, closed PRs and missing PRs', async () => {
  for (const change of [{title: '[bot] Update'}, {title: 'Update [BoT]'}, {state: 'closed'}, null]) {
    const f = fixture();
    f.api.get = () => { if (!change) throw http(404); return {...f.pr, ...change}; };
    await f.run('skipped');
    assert.equal(f.calls.length, 1);
  }
});

test('only merged close events and manual runs can check a merged PR', async () => {
  for (const [action, state, merged] of [
    ['closed', 'open', false], ['closed', 'closed', false], ['edited', 'closed', true],
    ['workflow_dispatch', 'closed', false],
  ]) {
    const f = fixture();
    markMerged(f);
    Object.assign(f.pr, {state, merged});
    f.context.payload.action = action;
    if (action === 'workflow_dispatch') dispatch(f);
    await f.run('skipped');
    assert.equal(f.calls.length, 1);
  }

  const f = fixtureWithPullChange({state: 'closed', merged: true});
  dispatch(f);
  f.env.MISSING_ROADMAP_LABEL = 'missing';
  f.pr.labels = [];
  await f.run('skipped');
  assert.deepEqual([...f.requests('addLabels'), ...f.requests('createComment')], []);
});

test('recheck empty default branch links only once after merge when there is a hint or reminder', async () => {
  for (const [body, reminder, indexed, waits] of [
    ['Fixes #7', false, false, [2000]], ['', true, true, [2000]], ['', false, false, []],
  ]) {
    const f = fixture();
    markMerged(f);
    f.pr.body = body;
    if (reminder) f.api.listComments = () => [comment()];
    f.api.closing = () => closing(page(indexed && f.requests('closing').length > 1 ? [issue()] : []));
    await f.run(indexed ? 'missing' : 'no_issues');
    assert.deepEqual(f.waits, waits);
    if (indexed) {
      assert.match(f.written(), /This PR has been merged/);
      assert.doesNotMatch(f.written(), /before merging/);
    }
  }
});

test('check unmarked titles regardless of the PR author', async () => {
  for (const user of [{type: 'Bot'}, {type: 'User', login: 'nvauto'}]) {
    const f = fixture();
    f.pr.user = user;
    f.pr.title = 'Update bot configuration';
    await f.run('missing');
  }
});

test('validate manual and event PR numbers', async () => {
  for (const number of ['', '0', '00123', ' 123', '123 ', '123\n', '+123', '12x', '9007199254740993', '123']) {
    const f = fixture();
    f.context.eventName = 'workflow_dispatch';
    f.pr.title = 'Update [bot]';
    f.env.PR_NUMBER = number;
    await f.run(number === '123' ? 'missing' : 'error');
    if (number !== '123') assert.deepEqual(f.calls, []);
  }
  for (const number of [0, true, '123', 1.5]) {
    const f = fixture();
    f.context.payload.number = number;
    await f.run('error');
    assert.deepEqual(f.calls, []);
  }
});

test('invalid inputs fail before accessing project data', async () => {
  for (const [key, value] of [
    ['GITHUB_API_URL', 'https://api.github.com.evil.example'], ['GITHUB_API_URL', 'http://api.github.com'],
    ['GITHUB_REPOSITORY', 'NVIDIA/..'], ['GITHUB_REPOSITORY', 'NVIDIA/repo/path'],
    ['PROJECT_URL', 'https://github.com@evil.example/orgs/NVIDIA/projects/4'],
    ['PROJECT_URL', 'https://github.com/orgs/NVIDIA/projects/04'],
    ['SUGGEST_VERSION', 'unknown'], ['CHECK_VERSION_MATCH', 'yes'], ['PROJECT_TOKEN', ''],
  ]) {
    const f = fixture();
    f.env[key] = value;
    await f.run('error');
    assert.deepEqual(f.clients, []);
    if (key.startsWith('GITHUB_')) assert.deepEqual(f.calls, []);
  }
  for (const mutate of [pr => { pr.head.sha = 'invalid'; }, pr => { pr.base.ref = ''; }, pr => { pr.merged = 'false'; }]) {
    const f = fixture();
    mutate(f.pr);
    await f.run('error');
    assert.equal(f.calls.length, 1);
  }
});

test('recheck native links on open or body edit when there is a closing hint', async () => {
  for (const body of ['Fixes #123', 'Closes NVIDIA/cudf-spark-jni#7', 'Resolves #7',
    'Fixed https://github.com/NVIDIA/cudf-spark/issues/7']) {
    const f = fixture();
    f.pr.body = body;
    f.api.closing = () => closing(page(f.requests('closing').length === 1 ? [] : [issue()]));
    await f.run('missing');
    assert.deepEqual(f.waits, [2000]);
  }
  const f = fixture();
  Object.assign(f.context.payload, {action: 'edited', changes: {body: {from: 'Fixes #7'}}});
  f.api.listComments = () => [comment()];
  f.api.closing = () => closing(page(f.requests('closing').length === 1 ? [issue()] : []));
  await f.run('no_issues');
  assert.deepEqual(f.waits, [2000]);
  assert.equal(f.requests('closing').length, 2);
  assert.deepEqual(f.written().split('\n'), [
    marker,
    '### 🟢 Issue Roadmap check',
    '',
    'No linked closing issues require a Roadmap.',
    '',
    `**Note: To re-check after updating issue Roadmaps or status, rerun the [${defaultWorkflow}](${defaultRunUrl}) workflow. ` +
      'Once it completes, refresh this page if this comment does not update automatically.**',
  ]);
  assert.deepEqual(f.clients, []);
  for (const action of ['reopened', 'synchronize', 'ready_for_review']) {
    const f = fixture();
    f.pr.body = 'Fixes #7';
    f.context.payload.action = action;
    f.api.closing = () => closing(page([]));
    await f.run('no_issues');
    assert.deepEqual(f.waits, []);
  }
});

test('retargeting to the default branch rechecks native links before clearing a reminder', async () => {
  const f = fixture();
  Object.assign(f.context.payload, {action: 'edited', changes: {base: {ref: {from: 'release/26.12'}}}});
  f.api.listComments = () => [comment(`${marker}\n### 🔴 Issue Roadmap check`)];
  f.api.closing = () => closing(page(f.requests('closing').length === 1 ? [] : [issue()]));
  await f.run('missing');
  assert.deepEqual(f.waits, [2000]);
  assert.equal(f.requests('closing').length, 2);
  assert.match(f.written(), /🔴 Issue Roadmap check/);
});

test('default branch backs off 2/4/8/16s only while a same-repo closing reference stays unindexed', async () => {
  const delayed = fixture();
  Object.assign(delayed.context.payload, {action: 'edited', changes: {base: {ref: {from: 'release/26.12'}}}});
  delayed.pr.body = 'Fixes #7';
  delayed.api.closing = () => closing(page(delayed.requests('closing').length < 4 ? [] : [issue()]));
  await delayed.run('missing');
  assert.deepEqual(delayed.waits, [2000, 4000, 8000]);
  assert.equal(delayed.requests('closing').length, 4);

  for (const body of ['Fixes #7', Array.from({length: 21}, (_, i) => `Fixes #${i + 1}`).join('\n')]) {
    const f = fixture();
    f.pr.body = body;
    f.api.closing = () => closing(page([]));
    await f.run('no_issues');
    assert.deepEqual(f.waits, [2000, 4000, 8000, 16000]);
    assert.equal(f.requests('closing').length, 5);
  }

  for (const body of ['<!-- Fixes #7 -->', 'Does not fix #7', 'Fixes other/repo#7']) {
    const f = fixture();
    f.pr.body = body;
    f.api.closing = () => closing(page([]));
    await f.run('no_issues');
    assert.deepEqual(f.waits, [2000]);
    assert.equal(f.requests('closing').length, 2);
  }
});

test('default branch rechecks partially indexed native links once on open or body edit', async () => {
  for (const [action, name, expected] of [
    ['edited', repo, ['I7', 'I8']],
    ['opened', 'other/repo', ['I8']],
    ['edited', 'other/repo', ['I8']],
  ]) {
    const f = fixture();
    const first = issue(7, name);
    const from = `Fixes ${name}#7`;
    if (action === 'edited') Object.assign(f.context.payload, {action, changes: {body: {from}}});
    f.pr.body = `${from}. Closes #8`;
    f.api.closing = () => closing(page(f.requests('closing').length === 1 ? [first] : [first, issue(8)]));
    f.api.projects = ({variables: {ids}}) => projects(...ids.map(id => [id, page(id === 'I7' ? [item('26.12')] : [])]));
    await f.run('missing');
    assert.deepEqual(f.waits, [2000]);
    assert.equal(f.requests('closing').length, 2);
    assert.deepEqual(f.requests('resolveIssue'), []);
    assert.deepEqual(f.requests('projects')[0].variables.ids, expected);
  }
});

test('invalid closing links fail without reading the project token or suggesting a version', async () => {
  for (const [stateReason, labels, reason] of [
    ['NOT_PLANNED', [], 'closed as not planned'],
    ['NOT_PLANNED', ['wontfix'], 'closed as not planned'],
    ['DUPLICATE', [], 'closed as duplicate'],
    ['COMPLETED', ['? - Needs Triage', 'duplicate'], 'duplicate label'],
    ['COMPLETED', ['invalid'], 'invalid label'],
    [null, ['Duplicate'], 'duplicate label'],
    [null, [' WONTFIX '], 'wontfix label'],
    [null, ['Invalid', '? - Needs Triage'], 'invalid label'],
  ]) {
    const f = fixture();
    Object.defineProperty(f.env, 'PROJECT_TOKEN', {get() { throw new Error('Unexpected credential access'); }});
    f.api.closing = () => closing(page([{...issue(), state: stateReason ? 'CLOSED' : 'OPEN', stateReason,
      labels: page(labels.map(name => ({name})))}]));
    await f.run('invalid_issue');
    assert.deepEqual(f.clients, []);
    assert.deepEqual(f.requests('getContent'), []);
    const body = f.written('createComment');
    assert.match(body, /🔴 Issue Roadmap check/);
    assert.match(body, /canonical issue.*closing keyword.*re-triage/);
    assert.ok(body.includes(`Invalid link (${reason})`));
    assert.doesNotMatch(body, /Not set|Please set|Current target branch version/);
  }
});

test('custom labels replace the defaults and match in configured order across all pages', async () => {
  const f = fixture();
  f.env.INVALID_ISSUE_LABELS = " Won't Fix, status: duplicate\r\nneeds review\n STATUS: DUPLICATE ";
  f.pr.base.ref = 'release/26.12';
  f.pr.body = 'Closes #9';
  f.api.closing = () => closing(page([
    {...issue(), labels: page([{name: 'invalid'}])},
    {...issue(8), labels: page([{name: 'Status: Duplicate'}], 'next')},
  ]));
  f.api.labels = () => ({node: {id: 'I8', labels: page([{name: " WON'T FIX "}])}});
  f.api.resolveIssue = () => resolved({...issue(9), labels: page([{name: 'Needs Review'}])});
  f.api.projects = () => projects(['I7', page([item('26.12')])]);
  await f.run('invalid_issue');
  assert.deepEqual(f.requests('projects')[0].variables.ids, ['I7']);
  const body = f.written('createComment');
  assert.ok(body.includes('Fix issue 8 | Invalid link (won&#x27;t fix label)'));
  assert.ok(body.includes('Fix issue 9 | Invalid link (needs review label)'));
});

test('escape configured labels in the sticky comment table', async () => {
  const f = fixture();
  const name = 'status: *bad* | <tag> @team';
  f.env.INVALID_ISSUE_LABELS = name;
  f.api.closing = () => closing(page([{...issue(), labels: page([{name}])}]));
  await f.run('invalid_issue');
  assert.ok(f.written('createComment').includes('Invalid link (status: \\*bad\\* \\| &lt;tag&gt; @\u200bteam label)'));
});

test('empty label settings skip label reads but still reject negative closure reasons', async () => {
  for (const value of ['', ' \t\r\n ']) {
    const f = fixture();
    f.env.INVALID_ISSUE_LABELS = value;
    f.pr.base.ref = 'release/26.12';
    f.pr.body = 'Closes #9';
    f.api.closing = () => closing(page([
      {...issue(), labels: page([{name: 'invalid'}], 'next')},
      {...issue(8), state: 'CLOSED', stateReason: 'DUPLICATE', labels: null},
    ]));
    f.api.resolveIssue = () => resolved({...issue(9), state: 'CLOSED', stateReason: 'NOT_PLANNED', labels: undefined});
    f.api.projects = () => projects(['I7', page([item('26.12')])]);
    await f.run('invalid_issue');
    assert.deepEqual(f.requests('labels'), []);
    assert.deepEqual(f.requests('projects')[0].variables.ids, ['I7']);
    const body = f.written('createComment');
    assert.ok(body.includes('Invalid link (closed as duplicate)'));
    assert.ok(body.includes('Invalid link (closed as not planned)'));
  }
});

test('reject malformed label settings before reading the project token', async () => {
  for (const value of [42, ', ,', 'bad\x00label', 'bad\tlabel', 'bad\u202elabel', 'x'.repeat(51)]) {
    const f = fixture();
    Object.defineProperty(f.env, 'PROJECT_TOKEN', {get() { throw new Error('Unexpected credential access'); }});
    f.env.INVALID_ISSUE_LABELS = value;
    await f.run('error');
    assert.match(f.errors[0], /invalid-issue-labels/);
    assert.deepEqual(f.requests('closing'), []);
    assert.deepEqual(f.clients, []);
  }
});

test('triage alone and completed backports still require a Roadmap', async () => {
  for (const ref of ['main', 'release/26.12']) {
    const f = fixture();
    f.pr.base.ref = ref;
    f.pr.body = 'Fixes #9';
    const triage = {...issue(), labels: page([{name: '? - Needs Triage'}])};
    const completed = {...issue(9), state: 'CLOSED', stateReason: 'COMPLETED'};
    f.api.closing = () => closing(page(ref === 'main' ? [triage, completed] : [triage]));
    f.api.resolveIssue = () => resolved(completed);
    f.api.projects = () => projects(['I7', page([item('26.12')])], ['I9', page([])]);
    await f.run('missing');
    assert.deepEqual(f.requests('projects')[0].variables.ids, ['I7', 'I9']);
    assert.match(f.written('createComment'), /Fix issue 9 \| Not set/);
  }
});

test('mixed links show both problems and reserve version suggestions for valid issues', async () => {
  for (const roadmap of [null, '26.10']) {
    const f = fixture();
    f.pr.base.ref = 'release/26.12';
    f.pr.body = 'Closes #9';
    f.api.resolveIssue = () => resolved({...issue(9), state: 'CLOSED', stateReason: 'DUPLICATE'});
    f.api.projects = () => projects(['I7', page([item(roadmap)])]);
    const content = Buffer.from('<project><version>26.12</version></project>').toString('base64');
    f.api.getContent = () => ({type: 'file', encoding: 'base64', content});
    await f.run('invalid_issue');
    assert.deepEqual(f.requests('projects')[0].variables.ids, ['I7']);
    const body = f.written('createComment');
    assert.ok(body.includes(`Fix issue 7 | ${roadmap || 'Not set'} | 26.12 |`));
    assert.ok(body.includes('Fix issue 9 | Invalid link (closed as duplicate) | — |'));
    assert.equal(body.includes('Please set'), !roadmap);
    assert.equal(f.errors[0].includes('need a Roadmap'), !roadmap);
  }
});

test('paginate labels independently after merging and deduplicating native and body issues', async () => {
  const f = fixture();
  f.pr.base.ref = 'release/26.12';
  f.pr.body = 'Fixes #7. Closes #9. Resolves #9';
  const first = page([{name: '? - Needs Triage'}], 'next');
  f.api.closing = () => closing(page([{...issue(), labels: first}]));
  f.api.resolveIssue = () => resolved({...issue(9), labels: first});
  f.api.labels = ({variables: {id}}) => ({node: {id, labels: page([{name: id === 'I9' ? 'Invalid' : 'bug'}])}});
  f.api.projects = () => projects(['I7', page([item('26.12')])]);
  f.api.listComments = () => [comment()];
  await f.run('invalid_issue');
  assert.deepEqual(f.requests('labels').map(r => r.variables),
    [{id: 'I7', cursor: 'next'}, {id: 'I9', cursor: 'next'}]);
  assert.deepEqual(f.requests('projects')[0].variables.ids, ['I7']);
  assert.match(f.written(), /Fix issue 9 \| Invalid link \(invalid label\)/);
});

test('fail closed on missing or malformed issue states and label pages', async () => {
  for (const change of [
    {state: undefined}, {state: 'UNKNOWN'}, {stateReason: undefined}, {stateReason: 42},
    {state: 'CLOSED', stateReason: 'UNKNOWN'}, {labels: null}, {labels: {nodes: []}},
    {labels: page([null])}, {labels: page([{}])}, {labels: page([{name: ' '}])}, {labels: page([], 'next')},
  ]) {
    const f = fixture();
    f.api.closing = () => closing(page([{...issue(), ...change}]));
    await f.run('error');
    assert.deepEqual(f.clients, []);
    assert.deepEqual(f.requests('createComment'), []);
  }
});

test('fail closed on broken label pagination even after finding an invalid label', async () => {
  const first = page([{name: 'duplicate'}], 'next');
  for (const response of [
    {node: null}, {node: {id: 'I8', labels: page([{name: 'bug'}])}}, {node: {id: 'I7', labels: first}},
    {node: {id: 'I7', labels: page([])}}, {node: {id: 'I7', labels: page([{name: null}])}},
    {node: {id: 'I7', labels: page([{name: 'bug'}])}, errors: [{message: 'Access denied'}]},
  ]) {
    const f = fixture();
    f.api.closing = () => closing(page([{...issue(), labels: first}]));
    f.api.labels = () => response;
    await f.run('error');
    assert.equal(f.requests('labels').length, 1);
    assert.deepEqual(f.clients, []);
  }
});

test('paginate closing issues and independently follow each project cursor', async () => {
  const f = fixture();
  f.api.closing = ({variables}) => variables.cursor ?
    closing(page([issue(9)])) : closing(page([issue()], 'more-issues'));
  f.api.projects = ({variables: {ids, cursor}}) => {
    if (!cursor) return projects(['I9', page([item('26.02', 'other')], 'more')],
      ['I7', page([item(null, 'other')], 'more')]);
    return projects([ids[0], page([item(ids[0] === 'I7' ? '26.12' : null)])]);
  };
  await f.run('missing');
  assert.equal(f.requests('closing')[1].variables.cursor, 'more-issues');
  assert.deepEqual(f.requests('projects').map(p => [p.variables.ids, p.variables.cursor]),
    [[['I7', 'I9'], null], [['I7'], 'more'], [['I9'], 'more']]);
  const body = f.written('createComment');
  assert.ok(body.includes('[#7]') && body.includes('[#9]'));
  assert.match(body, /26\.12/);
  assert.doesNotMatch(body, /26\.02/);
  assert.equal(body.match(/Not set/g).length, 1);
});

test('batch at most 50 issues, stop at target project and keep original issue order', async () => {
  const f = fixture();
  f.api.closing = ({variables}) => variables.cursor ? closing(page([issue(51)])) :
    closing(page(Array.from({length: 50}, (_, i) => issue(i + 1)), 'next'));
  f.api.projects = ({variables: {ids}}) => projects(...ids.toReversed().map(id =>
    [id, page([item(id === 'I51' ? null : '26.12')], 'unused')]));
  await f.run('missing');
  assert.equal(f.requests('projects').length, 2);
  const body = f.written('createComment');
  assert.equal(body.match(/26\.12/g).length, 50);
  assert.ok(body.indexOf('[#1]') < body.indexOf('[#51]'));
});

test('empty fields and absent items fail the job; passing first check stays silent and updates existing comments', async () => {
  for (const pass of [false, true]) {
    const f = fixture();
    f.api.closing = () => closing(page([issue(), issue(9)]));
    f.api.projects = () => projects(['I7', page([item(pass ? '26.12' : ' ')])],
      ['I9', page(pass ? [item('27.01')] : [])]);
    await f.run(pass ? 'passed' : 'missing');
    if (pass) {
      assert.deepEqual(f.requests('createComment'), []);
      assert.deepEqual(f.requests('getContent'), []);
    } else {
      assert.equal(f.written('createComment').match(/Not set/g).length, 2);
    }
  }
  const rerun = fixture();
  rerun.api.listComments = () => [comment()];
  rerun.api.projects = () => projects(['I7', page([item('26.12')])]);
  await rerun.run('passed');
  const lines = rerun.written('updateComment').split('\n');
  assert.deepEqual(lines.slice(0, 4), [marker, '### 🟢 Issue Roadmap check', '', '| Linked Issue | Current Roadmap |']);
  assert.match(lines[5], /\| \[#7\]\(.*\) Fix issue 7 \| 26\.12 \|/);
  assert.equal(lines.at(-1),
    `**Note: To re-check after updating issue Roadmaps or status, rerun the [${defaultWorkflow}](${defaultRunUrl}) workflow. ` +
      'Once it completes, refresh this page if this comment does not update automatically.**');
});

test('render workflow rerun note with escaped name, optional run URL, and fallback name', async () => {
  for (const [workflow, runId, expectedRef] of [
    [defaultWorkflow, defaultRunId, `[${defaultWorkflow}](${defaultRunUrl})`],
    [defaultWorkflow, undefined, `"${defaultWorkflow}"`],
    [defaultWorkflow, 0, `"${defaultWorkflow}"`],
    ['', undefined, '"Issue Roadmap check"'],
    ['<b>bad</b> [x](https://evil.test)', defaultRunId,
      `[&lt;b&gt;bad&lt;/b&gt; \\[x\\](https\u200b://\u200bevil.test)](${defaultRunUrl})`],
  ]) {
    const f = fixture();
    f.context.workflow = workflow;
    f.context.runId = runId;
    await f.run('missing');
    const lines = f.written('createComment').split('\n');
    assert.deepEqual(lines.slice(0, 6), [
      marker,
      '### 🔴 Issue Roadmap check',
      '',
      'Please set the issue Roadmap before merging this PR.',
      '',
      '| Linked Issue | Current Roadmap |',
    ]);
    assert.equal(lines.at(-1),
      `**Note: To re-check after updating issue Roadmaps or status, rerun the ${expectedRef} workflow. ` +
        'Once it completes, refresh this page if this comment does not update automatically.**');
  }
});

test('support a user project', async () => {
  const f = fixture();
  f.env.PROJECT_URL = 'https://github.com/users/example/projects/5/';
  f.api.projects = () => {
    const {organization, nodes} = projects(['I7', page([])]);
    return {user: organization, nodes};
  };
  await f.run('missing');
  assert.match(f.requests('projects')[0].query, /user\(login: \$login\)/);
  assert.equal(f.requests('projects')[0].variables.login, 'example');
  assert.equal(f.requests('projects')[0].variables.number, 5);
});

test('find sticky comment across pages and leave an identical body unchanged', async () => {
  let body = marker;
  for (const changed of [true, false]) {
    const f = fixture();
    f.api.listComments = ({page}) => page === 1 ?
      Array(50).fill([comment(marker, 'someone'), comment('unrelated')]).flat() : [comment(body)];
    await f.run('missing');
    assert.equal(f.requests('listComments').length, 2);
    assert.deepEqual(f.requests('createComment'), []);
    if (changed) body = f.written();
    else assert.deepEqual(f.requests('updateComment'), []);
  }
});

function fixtureWithPullChange(change) {
  const f = fixture();
  f.api.get = () => {
    if (f.requests('get').length === 1) return f.pr;
    if (change === null) throw http(404);
    return {...f.pr, ...change};
  };
  return f;
}

test('missing-roadmap-label is optional and validated after PR eligibility', async () => {
  const action = readFileSync(join(__dirname, '..', 'action.yml'), 'utf8');
  assert.match(action, /missing-roadmap-label:\s+description: .+\s+required: false\s+default: ''/);
  assert.ok(action.includes('MISSING_ROADMAP_LABEL: ${{ inputs.missing-roadmap-label }}'));
  const unread = {get() { throw new Error('Unexpected label or token access'); }};
  for (const [value, result] of [
    [undefined, 'missing'], ['', 'missing'], [' \r\n ', 'missing'], ['bad\nlabel', 'skipped'],
    [42, 'error'], ['bad\nlabel', 'error'], ['bad\x00label', 'error'], ['bad\u202elabel', 'error'], ['😀'.repeat(51), 'error'],
  ]) {
    const f = fixture();
    f.env.MISSING_ROADMAP_LABEL = value;
    if (result === 'skipped') f.pr.title = '[bot] Update';
    if (result === 'error') Object.defineProperty(f.env, 'PROJECT_TOKEN', unread);
    Object.defineProperty(f.pr, 'labels', unread);
    await f.run(result);
    if (result === 'error') assert.match(f.errors[0], /missing-roadmap-label/);
    assert.deepEqual([...f.requests('addLabels'), ...f.requests('removeLabel')], []);
  }
});

test('sync the PR label only for missing Roadmaps, including mixed failures', async () => {
  const invalid = {...issue(8), labels: page([{name: 'invalid'}])};
  for (const [result, issues, missing] of [
    ['missing', [issue()], true], ['invalid_issue', [issue(), invalid], true],
    ['passed', [issue()], false], ['no_issues', [], false], ['invalid_issue', [invalid], false],
  ]) {
    for (const present of [false, true]) {
      const f = fixture();
      f.env.MISSING_ROADMAP_LABEL = ' Needs Roadmap ';
      f.pr.labels = [{name: present ? 'needs ROADMAP' : 'other'}];
      f.api.closing = () => closing(page(issues));
      f.api.projects = () => projects(['I7', page([item(missing ? null : '26.12')])]);
      await f.run(result);
      assert.deepEqual(f.requests('addLabels').map(r => r.labels), missing && !present ? [['Needs Roadmap']] : []);
      assert.deepEqual(f.requests('removeLabel').map(r => r.name), !missing && present ? ['needs ROADMAP'] : []);
      assert.equal(f.requests('get').length, missing || present || result === 'invalid_issue' ? 2 : 1);
    }
  }
});

test('recheck live PR labels and skip stale writes', async () => {
  for (const [change, result, hasComment] of [
    [{base: {ref: 'release/26.12'}}, 'skipped'], [{body: 'Fixes #8'}, 'skipped'],
    [{labels: undefined}, 'error'], [{labels: [null]}, 'error', true], [{labels: [{name: ' '}]}, 'error'],
    [{labels: [{name: 'Needs-Roadmap'}]}, 'missing'],
  ]) {
    const f = fixtureWithPullChange(change);
    f.env.MISSING_ROADMAP_LABEL = 'needs-roadmap';
    f.pr.labels = [];
    if (hasComment) f.api.listComments = () => [comment()];
    await f.run(result);
    if (result === 'error') {
      assert.deepEqual(f.errors, ['Missing or invalid PR labels.']);
      assert.deepEqual([...f.requests('createComment'), ...f.requests('updateComment')], []);
    }
    assert.deepEqual([...f.requests('addLabels'), ...f.requests('removeLabel')], []);
  }
});

test('stop on earlier failures and ignore only a 404 on label removal', async () => {
  for (const [method, status, result] of [
    ['removeLabel', 404, 'no_issues'], ['removeLabel', 500, 'error'], ['addLabels', 403, 'error'],
    ['addLabels', 404, 'error'], ['projects', 403, 'error'], ['createComment', 403, 'error'],
  ]) {
    const f = fixture();
    f.env.MISSING_ROADMAP_LABEL = 'needs-roadmap';
    f.pr.labels = method === 'removeLabel' ? [{name: 'needs-roadmap'}] : [];
    if (method === 'removeLabel') f.api.closing = () => closing(page([]));
    f.api[method] = () => { throw http(status); };
    await f.run(result);
    assert.equal(f.requests(method).length, 1);
    assert.equal(f.requests('addLabels').length, ['addLabels', 'createComment'].includes(method) ? 1 : 0);
    if (method !== 'createComment') assert.deepEqual(f.requests('createComment'), []);
  }
});

function labelCheck(previous) {
  const f = fixture();
  f.env.MISSING_ROADMAP_LABEL = 'Needs Roadmap';
  f.env.CHECK_VERSION_MATCH = 'true';
  f.pr.labels = [];
  if (previous) f.api.listComments = () => [comment(previous)];
  f.api.getContent = () => versionFile();
  f.api.projects = () => projects(['I7', page([item('26.10')])]);
  return f;
}

test('respect manual removal across edits and merge, but force label sync on manual dispatch', async () => {
  let previous;
  let runId = defaultRunId;
  for (const action of ['opened', 'edited', 'reopened', 'ready_for_review', 'closed', 'workflow_dispatch']) {
    const f = labelCheck(previous);
    f.context.payload.action = action;
    f.context.runId = runId++;
    if (action === 'closed' || action === 'workflow_dispatch') markMerged(f);
    if (action === 'workflow_dispatch') {
      dispatch(f);
      f.pr.title = '[bot] Update';
    }
    f.env.SUGGEST_VERSION = previous ? 'false' : 'true';
    const issues = previous ? [issue(8), {...issue(), title: 'Changed | title'}] : [issue(), issue(8)];
    f.api.closing = () => closing(page(issues));
    f.api.projects = () => projects(['I7', page([item('26.10')])], ['I8', page([item('26.12')])]);
    await f.run('version_mismatch');
    const add = action === 'opened' || action === 'workflow_dispatch';
    assert.equal(f.requests('addLabels').length, add ? 1 : 0);
    previous = f.written(previous ? 'updateComment' : 'createComment');
    assert.match(previous, /<!-- roadmap-label-state:v1:\{.*\} -->/);
  }
});

test('respect manual label removal when only the suggested version changes', async () => {
  let original;
  for (const [suggest, content] of [
    ['true', versionFile()], ['false', versionFile()], ['true', http(503)],
    ['true', versionFile('<project><version>27.02</version></project>')],
  ]) {
    const f = labelCheck(original);
    f.env.CHECK_VERSION_MATCH = 'false';
    f.env.SUGGEST_VERSION = suggest;
    f.api.projects = () => projects(['I7', page([item()])]);
    f.api.getContent = () => content instanceof Error ? Promise.reject(content) : content;
    await f.run('missing');
    assert.equal(f.requests('addLabels').length, original ? 0 : 1);
    original ??= f.written('createComment');
  }
});

test('keep label and Roadmap values inside the JSON comment without losing their original text', async () => {
  const f = labelCheck();
  f.env.MISSING_ROADMAP_LABEL = 'Needs --> <label>';
  const value = '26.10 ---> <b>text</b> <!-- \\u003c';
  f.api.projects = () => projects(['I7', page([item(value)])]);
  await f.run('version_mismatch');
  const [, json] = /<!-- roadmap-label-state:v1:(.*) -->/.exec(f.written('createComment'));
  assert.doesNotMatch(json, /--|[<>]/);
  const state = JSON.parse(json);
  assert.equal(state.label, 'needs --> <label>');
  assert.deepEqual(state.issues, [[7, 'mismatch', value]]);
});

test('restore the label for changed failures, configuration, or an unrecognized marker', async () => {
  const first = labelCheck();
  first.pr.labels = [{name: 'needs ROADMAP'}];
  await first.run('version_mismatch');
  assert.deepEqual(first.requests('addLabels'), []);
  const body = first.written('createComment');
  assert.match(body, /roadmap-label-state/);
  for (const change of [
    f => { f.api.getContent = () => versionFile('<project><version>27.02</version></project>'); },
    f => { f.api.projects = () => projects(['I7', page([item('26.08')])]); },
    f => {
      f.api.closing = () => closing(page([issue(), issue(9)]));
      f.api.projects = () => projects(['I7', page([item('26.10')])], ['I9', page([item('26.08')])]);
    },
    f => { f.env.MISSING_ROADMAP_LABEL = 'New label'; },
    f => { f.api.listComments = () => [comment(marker)]; },
    f => { f.api.listComments = () => [comment(body.replace('v1:', 'broken:'))]; },
  ]) {
    const f = labelCheck(body);
    change(f);
    await f.run('version_mismatch');
    assert.deepEqual(f.requests('addLabels')[0].labels, [f.env.MISSING_ROADMAP_LABEL]);
  }
  const fixed = labelCheck(body);
  fixed.pr.labels = first.pr.labels;
  fixed.api.projects = () => projects(['I7', page([item('26.12')])]);
  await fixed.run('passed');
  assert.equal(fixed.requests('removeLabel')[0].name, 'needs ROADMAP');
  assert.doesNotMatch(fixed.written(), /roadmap-label-state|version mismatch/);
});

test('failed label updates leave the previous comment intact so reruns retry the write', async () => {
  const failed = labelCheck(marker);
  failed.api.addLabels = () => { throw http(500); };
  await failed.run('error');
  assert.deepEqual(failed.requests('updateComment'), []);
  const retry = labelCheck(marker);
  await retry.run('version_mismatch');
  assert.deepEqual(retry.calls.slice(-2).map(call => call.name), ['addLabels', 'updateComment']);
  assert.match(retry.written(), /roadmap-label-state/);
});

test('a head-only push still allows creating and updating the sticky comment', async () => {
  const push = {head: {sha: 'c'.repeat(40)}};
  const missing = fixtureWithPullChange(push);
  await missing.run('missing');
  assert.match(missing.written('createComment'), /🔴/);

  const passing = fixtureWithPullChange(push);
  passing.api.listComments = () => [comment()];
  passing.api.projects = () => projects(['I7', page([item('26.12')])]);
  await passing.run('passed');
  assert.match(passing.written(), /🟢/);
});

test('skip a stale no-issues update when the PR is retargeted', async () => {
  const f = fixtureWithPullChange({base: {sha: base, ref: 'release/26.12'}});
  f.pr.body = 'Fixes #7';
  f.api.listComments = () => [comment()];
  f.api.closing = () => closing(page([]));
  await f.run('skipped');
  assert.deepEqual(f.requests('updateComment'), []);
});

test('ordinary title edits and manual checks on [bot] titles still allow publication', async () => {
  const renamed = fixtureWithPullChange({title: 'Updated title'});
  await renamed.run('missing');
  assert.match(renamed.written('createComment'), /🔴/);

  const manual = fixtureWithPullChange({title: 'Updated [bot]'});
  manual.context.eventName = 'workflow_dispatch';
  manual.env.PR_NUMBER = '123';
  await manual.run('missing');
  assert.match(manual.written('createComment'), /🔴/);
});

test('revalidate the PR body, title eligibility and open state before writing a comment', async () => {
  for (const change of [{body: 'Fixes #8'}, {title: 'Updated [BoT]'}, {state: 'closed'}, null]) {
    const f = fixtureWithPullChange(change);
    await f.run('skipped');
    assert.deepEqual(f.requests('createComment'), []);
    assert.deepEqual(f.requests('updateComment'), []);
  }
  const f = fixture();
  f.api.get = () => ({});
  await f.run('error');
  assert.equal(f.calls.length, 1);
});

test('returned and thrown GraphQL errors expose only messages in the workflow log', async () => {
  const errors = [{message: 'Quota at 100%\r\n::warning::Limited', extensions: {id: 'github-secret'}},
    {message: 'Access denied'}];
  for (const name of ['closing', 'projects']) {
    for (const thrown of [false, true]) {
      const f = fixture();
      const valid = f.api[name]();
      f.api[name] = () => {
        if (!thrown) return {...valid, errors};
        throw Object.assign(new Error('project-secret'), {name: 'GraphqlResponseError', errors, data: valid});
      };
      await f.run('error');
      assert.deepEqual(f.errors, ['GitHub GraphQL request failed: Quota at 100%\r\n::warning::Limited; Access denied']);
      assert.deepEqual(f.waits, []);
      if (name === 'closing') assert.deepEqual(f.clients, []);
    }
  }
});

test('fail closed on missing or invalid closing issue data and unsafe links', async () => {
  for (const response of [
    null, {repository: null}, {repository: {defaultBranchRef: null, pullRequest: {closingIssuesReferences: page([])}}},
    closing(page([]), ''), {repository: {defaultBranchRef: {name: 'main'}, pullRequest: null}},
    closing(null), closing(page([null])),
    closing({nodes: []}), closing(page([issue()], ' ')), closing(page([], 'next')),
    closing(page([issue(), issue()])), closing(page([{...issue(), title: null}])),
    closing(page([issue(7, 'NVIDIA/..')])), closing(page([{...issue(), id: ''}])),
    ...['http://github.com/o/r/issues/7', 'https://github.com.evil.example/o/r/issues/7',
      'https://github.com/o/r/issues/7)[bad](javascript:alert)'].map(url => closing(page([{...issue(), url}]))),
  ]) {
    const f = fixture();
    f.api.closing = () => response;
    await f.run('error');
    assert.deepEqual(f.clients, []);
    assert.deepEqual(f.requests('createComment'), []);
  }
});

test('skip inaccessible project items on either side of the target project', async () => {
  const target = item('26.12');
  for (const items of [[null, target], [target, null], [{project: null}, target]]) {
    const f = fixture();
    f.api.projects = () => projects(['I7', page(items)]);
    await f.run('passed');
  }
});

test('follow an all-null project page and report missing if no target is visible', async () => {
  for (const last of [item('26.12'), null]) {
    const f = fixture();
    f.api.projects = ({variables}) => projects(['I7', variables.cursor ? page([last]) : page([null], 'c1')]);
    await f.run(last ? 'passed' : 'missing');
    assert.deepEqual(f.requests('projects').map(r => r.variables.cursor), [null, 'c1']);
  }
});

test('accept partial GraphQL results only for forbidden null project items or projects', async () => {
  const items = ['nodes', 0, 'projectItems', 'nodes'];
  const data = projects(['I7', page([item('26.12'), null, {project: null}])]);
  const failure = fields => Object.assign(new Error('project-secret'), {name: 'GraphqlResponseError', ...fields});
  for (const path of [[...items, 1], [...items, 1, 'project'], [...items, 2, 'project']]) {
    const errors = [{type: 'FORBIDDEN', path}];
    for (const response of [
      {...data, errors}, {data, errors}, failure({data, errors}),
      failure({response: {data}, errors}), failure({response: {data: {data, errors}}}),
    ]) {
      const f = fixture();
      f.api.projects = () => {
        if (response instanceof Error) throw response;
        return response;
      };
      await f.run('passed');
    }
  }
});

test('reject project query errors outside the exact forbidden null slots', async () => {
  const data = projects(['I7', page([item(), null, {project: null}])]);
  const items = ['nodes', 0, 'projectItems', 'nodes'];
  const forbidden = path => ({type: 'FORBIDDEN', path, message: 'Denied'});
  for (const errors of [
    [forbidden(['organization', 'projectV2'])], [forbidden(['nodes', 0])],
    [forbidden(['nodes', 0, 'projectItems'])], [forbidden([...items, 0, 'fieldValueByName'])],
    [forbidden([...items, 0])], [forbidden([...items, 0, 'project'])],
    [forbidden([...items, 2])],
    [forbidden([...items, 2, 'project', 'id'])], [forbidden([...items, '1'])],
    [forbidden(['nodes', '0', 'projectItems', 'nodes', 1])], [forbidden([...items, 3])],
    [forbidden(['nodes', 1, 'projectItems', 'nodes', 1])], [forbidden(null)],
    [{...forbidden([...items, 1]), type: 'NOT_FOUND'}],
    [forbidden([...items, 1]), forbidden(['organization', 'projectV2'])],
  ]) {
    const f = fixture();
    f.api.projects = () => ({data, errors});
    await f.run('error');
    assert.match(f.errors[0], /GitHub GraphQL request failed: Denied/);
  }
});

test('fail closed on incomplete project data, invalid fields and wrong issue IDs', async () => {
  const valid = projects(['I7', page([item('26.12')])]);
  for (const response of [
    null, {...valid, organization: {projectV2: null}}, {...valid, organization: {projectV2: {id: 'P', field: null}}},
    {...valid, organization: {projectV2: {id: 'P', field: {__typename: 'ProjectV2Field'}}}},
    {...valid, nodes: [null]}, projects(), projects(['I8', page([])]), projects(['I7', null]),
    projects(['I7', page([false])]), projects(['I7', page([[]])]), projects(['I7', page([{}])]),
    projects(['I7', page([item('26.12'), {project: {}}])]), projects(['I7', page([item('26.12', '')])]),
    projects(['I7', page([{project: {id: 'P'}}])]),
  ]) {
    const f = fixture();
    f.api.projects = () => response;
    await f.run('error');
  }
  const f = fixture();
  f.api.closing = () => closing(page([issue(), issue(9)]));
  f.api.projects = () => projects(['I7', page([])], ['I7', page([])]);
  await f.run('error');
});

test('reject empty follow-up pages, repeated cursors, duplicate IDs and a changed project', async () => {
  for (const [last, branch] of [[page([]), 'main'], [page([issue(8)], 'next'), 'main'],
    [page([issue()]), 'main'], [page([issue(8)]), 'other']]) {
    const f = fixture();
    f.api.closing = ({variables}) => closing(variables.cursor ? last : page([issue()], 'next'),
      variables.cursor ? branch : 'main');
    await f.run('error');
    assert.deepEqual(f.clients, []);
  }
  const first = page([item(null, 'other')], 'next');
  for (const last of [page([]), first, page([item('26.12')])]) {
    const f = fixture();
    f.api.projects = ({variables}) => {
      const data = projects(['I7', variables.cursor ? last : first]);
      if (variables.cursor && last.nodes[0]?.fieldValueByName) data.organization.projectV2.id = 'P2';
      return data;
    };
    await f.run('error');
  }
});

test('read the live target branch tip even when the PR base SHA is stale', async () => {
  for (const [ref, path, text] of [
    ['main', 'pom.xml', '<project><version>26.12</version></project>'],
    ['main', 'pom.xml', '<project xmlns="http://maven.apache.org/POM/4.0.0">' +
      '<parent><version>26.10</version></parent><version>26.12.0-SNAPSHOT</version></project>'],
    ['gh-pages', 'docs/download.md', '# Documentation\n## Release v26.12.1\n'],
  ]) {
    const f = fixture();
    f.pr.base.ref = ref;
    f.api.getContent = () => versionFile(text);
    await f.run('missing');
    assert.equal(f.requests('getRef').length, 1);
    assert.deepEqual(f.requests('getContent').map(p => [p.path, p.ref]), [[path, tip]]);
    const body = f.written('createComment');
    assert.ok(body.includes('| Linked Issue | Current Roadmap | Current target branch version |'));
    assert.match(body, /26\.12/);
  }
});

test('use the first merge parent for squash and merge commits and refresh the rerun link', async () => {
  for (const parents of [[{sha: tip}], [{sha: tip}, {sha: head}]]) {
    const f = labelCheck(marker + '\n' + defaultRunUrl);
    markMerged(f);
    f.context.runId++;
    f.api.getCommit = () => ({parents});
    await f.run('version_mismatch');
    assert.deepEqual(f.waits, []);
    assert.deepEqual(f.requests('getRef'), []);
    assert.equal(f.requests('getCommit').length, 1);
    assert.equal(f.requests('getContent')[0].ref, tip);
    const body = f.written();
    assert.match(body, /This PR has been merged/);
    assert.match(body, /26\.10 \(version mismatch\) \| 26\.12/);
    assert.ok(body.includes('/actions/runs/' + f.context.runId) && !body.includes(defaultRunUrl));
    assert.doesNotMatch(body, /before merging/);
  }
});

test('version matching overrides display settings and compares the entire trimmed Roadmap', async () => {
  for (const [check, suggest, value, result] of [
    ['false', 'false', '26.10', 'passed'], ['false', 'true', '26.10', 'passed'],
    ['TRUE', 'false', ' 26.12 ', 'passed'], ['true', 'true', '26.12.1', 'version_mismatch'],
    ['true', 'false', '26.10', 'version_mismatch'], ['true', 'true', 'Future', 'version_mismatch'],
  ]) {
    const f = fixture();
    f.env.CHECK_VERSION_MATCH = check;
    f.env.SUGGEST_VERSION = suggest;
    f.api.projects = () => projects(['I7', page([item(value)])]);
    f.api.getContent = () => versionFile();
    await f.run(result);
    assert.equal(f.requests('getContent').length, check === 'false' ? 0 : 1);
    if (result === 'passed') assert.deepEqual(f.requests('createComment'), []);
    else {
      const body = f.written('createComment');
      assert.match(body, /🔴.*Issue Roadmap check/);
      assert.ok(body.includes(`${value} (version mismatch) | 26.12 |`));
      assert.doesNotMatch(body, /roadmap-label-state/);
    }
  }
});

test('skip version and project reads when there are no valid links, even with matching enabled', async () => {
  for (const issues of [[], [{...issue(), state: 'CLOSED', stateReason: 'DUPLICATE'}]]) {
    const f = fixture();
    f.env.CHECK_VERSION_MATCH = 'true';
    f.api.closing = () => closing(page(issues));
    await f.run(issues.length ? 'invalid_issue' : 'no_issues');
    assert.deepEqual([...f.clients, ...f.requests('getRef'), ...f.requests('getContent')], []);
  }
});

test('report mixed failures in priority order and append the mismatch note after escaping and truncation', async () => {
  const invalid = {...issue(9), state: 'CLOSED', stateReason: 'NOT_PLANNED'};
  for (const includeInvalid of [false, true]) {
    const f = labelCheck();
    f.api.closing = () => closing(page(includeInvalid ? [issue(), issue(8), invalid] : [issue(), issue(8)]));
    f.api.projects = () => projects(['I7', page([])], ['I8', page([item('<x>|' + 'a'.repeat(170))])]);
    await f.run(includeInvalid ? 'invalid_issue' : 'missing');
    const body = f.written('createComment');
    assert.match(f.errors[0], /need a Roadmap.*do not match/);
    assert.match(body, /Not set \| 26\.12/);
    assert.ok(body.includes('&lt;x&gt;\\|' + 'a'.repeat(153) + '... (version mismatch) | 26.12 |'));
    if (includeInvalid) assert.match(body, /Invalid link \(closed as not planned\) \| —/);
    assert.equal(f.requests('addLabels').length, 1);
  }
});

test('omit disabled or unsafe target branch versions without fetching contents', async () => {
  for (const sha of [head, head.toUpperCase(), '', 'main', base]) {
    const f = fixture();
    f.api.getRef = () => ({ref: 'refs/heads/main', object: {type: 'commit', sha}});
    if (sha === base) f.env.SUGGEST_VERSION = 'false';
    await f.run('missing');
    if (sha === base) assert.deepEqual(f.requests('getRef'), []);
    assert.deepEqual(f.requests('getContent'), []);
    assert.ok(!f.written('createComment').includes('Current target branch'));
  }
});

test('missing, invalid and ambiguous target branch versions have no effect on the table or result', async () => {
  for (const text of [null, '<broken', '<project><version>26.13</version></project>',
    '<project><version>26.12</version><version>27.01</version></project>',
    '## Release v26.01.0\n## Release v26.12.0\n', 'bad base64', 'bad utf8']) {
    const f = fixture();
    if (text?.startsWith('##')) f.pr.base.ref = 'gh-pages';
    if (text) {
      const valid = Buffer.from('<project><version>26.12</version></project>');
      const content = text === 'bad base64' ? valid.toString('base64') + '!' :
        text === 'bad utf8' ? Buffer.concat([valid, Buffer.from([255])]).toString('base64') :
          Buffer.from(text).toString('base64');
      f.api.getContent = () => ({type: 'file', encoding: 'base64', content});
    }
    await f.run('missing');
    const body = f.written('createComment');
    assert.ok(body.includes('| Linked Issue | Current Roadmap |'));
    assert.doesNotMatch(body, /Current target branch|Suggested|Open Link/);
  }
});

test('warn and check only for nonempty Roadmaps when the branch or version file is unavailable', async () => {
  for (const [method, response] of [
    ['getRef', http(404)], ['getRef', [{ref: 'refs/heads/main-other'}]], ['getContent', http(404)],
    ['getContent', {type: 'dir'}], ['getContent', versionFile('<broken')],
    ['getContent', versionFile('<project><version>26.12</version><version>27.02</version></project>')],
  ]) {
    const f = labelCheck(marker);
    f.api[method] = () => response instanceof Error ? Promise.reject(response) : response;
    await f.run('passed');
    assert.equal(f.warnings.length, 1);
    assert.doesNotMatch(f.written(), /Current target branch|version mismatch/);
    if (method === 'getRef') assert.deepEqual(f.requests('getContent'), []);
  }
});

test('fail before writes on untrusted SHAs or API errors only when version matching is enabled', async () => {
  const failures = [http(403), http(429), http(503), new TypeError('github-secret'), new Error('timeout')];
  for (const [method, cases] of [
    ['getRef', [...failures, {ref: 'refs/heads/other', object: {type: 'commit', sha: tip}},
      {ref: 'refs/heads/main', object: {type: 'tag', sha: tip}},
      {ref: 'refs/heads/main', object: {type: 'commit', sha: head}}]],
    ['getCommit', [...failures, http(404), null, {parents: []}, {parents: [{sha: 'main'}]}]],
    ['getContent', failures],
    ['merge_commit_sha', [undefined, 'invalid']],
  ]) {
    for (const response of cases) {
      for (const enabled of [true, false]) {
        const f = labelCheck(marker);
        f.pr.labels = [{name: 'Needs Roadmap'}];
        f.env.CHECK_VERSION_MATCH = String(enabled);
        if (method === 'getCommit' || method === 'merge_commit_sha') markMerged(f);
        if (method === 'merge_commit_sha') f.pr.merge_commit_sha = response;
        else f.api[method] = () => response instanceof Error ? Promise.reject(response) : response;
        await f.run(enabled ? 'error' : 'passed');
        if (enabled) assert.deepEqual([...f.requests('updateComment'), ...f.requests('removeLabel')], []);
        else assert.doesNotMatch(f.written(), /Current target branch/);
      }
    }
  }
});

test('escape untrusted titles and values and truncate by Unicode code point', async () => {
  const f = fixture();
  const title = '<img> | [link](x) *bold* _a_ ~b~ `code` \\ @org/team\n\x01\u202ehttps://x www.example.org';
  f.api.closing = () => closing(page([{...issue(), title}, {...issue(8), title: '😀'.repeat(161)}]));
  f.api.projects = () => projects(['I7', page([item('@user | <a>')])], ['I8', page([])]);
  await f.run('missing');
  const body = f.written('createComment');
  const row = body.split('\n').find(line => line.includes('[#7]'));
  for (const unsafe of ['<img>', '[link]', '*bold*', '_a_', '~b~', '`code`', '@org', '\x01', '\u202e',
    'https://x', 'www.example.org', '@user', '<a>']) assert.ok(!row.includes(unsafe), unsafe);
  assert.ok(row.includes('&lt;img&gt;') && row.includes('&lt;a&gt;'));
  assert.equal(row.replaceAll('\\|', '').match(/\|/g).length, 3);
  assert.ok(body.includes('😀'.repeat(157) + '... | Not set |'));
});

test('guard both clients and each page with a fresh 30 second deadline and disable createComment retries', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  const f = fixture();
  f.api.listComments = ({page}) => page === 1 ? Array(100).fill(comment('unrelated')) : [];
  await f.run('missing');
  assert.deepEqual(f.requests('listComments').map(p => p.page), [1, 2]);
  assert.deepEqual(f.waits, []);
  assert.equal(timeout.mock.callCount(), f.calls.length);
  assert.ok(timeout.mock.calls.every(call => call.arguments[0] === 30000));
  assert.equal(new Set(f.calls.map(c => c.options.request.signal)).size, f.calls.length);
  assert.equal(f.requests('createComment')[0].request.retries, 0);
});

test('block off-origin pagination and fail on incomplete REST pages', async () => {
  for (const failure of ['origin', 'conflict', 'response']) {
    const f = fixture();
    f.api.nextUrl = 'https://api.github.com.evil.example/next';
    f.api.listComments = () => {
      if (failure === 'conflict') throw http(409);
      return failure === 'response' ? {} : Array(100).fill(comment('unrelated'));
    };
    await f.run('error');
    assert.equal(f.requests('listComments').length, 1);
    assert.deepEqual(f.clients, []);
  }
});

test('sanitize HTTP and network errors before failing the action', async () => {
  for (const [error, expected] of [
    [http(503), 'GitHub API returned HTTP 503.'],
    [new TypeError('github-secret'), 'Invalid input or GitHub API response.'],
  ]) {
    const f = fixture();
    f.api.projects = () => { throw error; };
    await f.run('error');
    assert.deepEqual(f.errors, [expected]);
  }
});

test('both base branches skip cross-repository issues without issue lookups or project access', async () => {
  for (const ref of ['main', 'branch-26.06']) {
    const f = fixture();
    Object.defineProperty(f.env, 'PROJECT_TOKEN', {get() { throw new Error('Unexpected credential access'); }});
    f.pr.base.ref = ref;
    f.pr.body = 'Fixes NVIDIA/cudf-spark-tools#7. Closes https://github.com/other/cudf-spark/issues/8';
    f.api.closing = () => closing(page([issue(9, 'other/repo')]));
    await f.run('no_issues');
    assert.deepEqual(f.clients, []);
    assert.deepEqual(f.waits, ref === 'main' ? [2000] : []);
    assert.deepEqual(f.requests('resolveIssue'), []);
  }
});

test('default branch checks only native same-repository issues and ignores PR body references', async () => {
  const f = fixture();
  f.pr.body = 'Fixes #8';
  f.api.closing = () => closing(page([issue(7, 'nvidia/CUDF-SPARK'), issue(9, 'NVIDIA/cudf-spark-jni')]));
  await f.run('missing');
  assert.deepEqual(f.requests('resolveIssue'), []);
  assert.deepEqual(f.requests('projects')[0].variables.ids, ['I7']);
  const body = f.written('createComment');
  assert.ok(body.includes('[#7]'));
  assert.doesNotMatch(body, /#8|#9/);
});

test('non-default branch merges same-repository native links and distinct PR body references', async () => {
  const f = fixture();
  f.pr.base.ref = 'branch-26.06';
  f.pr.body = [
    'Fixes #7. Fixes: #8',
    'CLOSES:nvidia/CUDF-SPARK#9',
    'Resolved https://github.com/nvidia/cudf-spark/issues/10/',
    'Fixes https://github.com/NVIDIA/cudf-spark/issues/8.',
    'Closes other/repo#11',
    'Resolves https://github.com/other/repo/issues/12',
  ].join('\n');
  f.api.closing = () => closing(page([issue(7), issue(13, 'other/repo')]));
  f.api.projects = () => projects(
    ['I7', page([item('26.06')])],
    ['I8', page([item('26.06')])],
    ['I9', page([])],
    ['I10', page([item('26.06')])],
  );
  await f.run('missing');
  assert.deepEqual(f.waits, []);
  assert.deepEqual(f.requests('resolveIssue').map(r => r.variables.number), [8, 9, 10]);
  assert.deepEqual(f.requests('projects')[0].variables.ids, ['I7', 'I8', 'I9', 'I10']);
  const body = f.written('createComment');
  assert.deepEqual(body.match(/\[#\d+\]/g), ['[#7]', '[#8]', '[#9]', '[#10]']);
});

test('non-default branch strips Markdown code and comments and ignores non-closing syntax', async () => {
  const f = fixture();
  f.pr.base.ref = 'branch-26.06';
  f.pr.body = [
    '<!-- Template comment: Fixes #1 -->',
    '<!-- Also with stray ` backtick Fixes #2 -->',
    '```markdown',
    '<!-- unclosed comment inside fence',
    'Fixes #3',
    '```',
    '~~~text',
    'Closes #4',
    '~~~',
    'Inline `Fixes #5` and double ``Resolves ` #6``, plus Fixes `something` #7 and Fixes <!-- note --> #8.',
    'hot-fix #9. path/fix #10. Fixes #011. Fixes #12abc. This fixes a bug in #13.',
    'Fixes https://github.com/NVIDIA/cudf-spark/pull/14',
    'Fixes https://github.com/NVIDIA/cudf-spark/issues/15#issuecomment-1',
    'Fixes https://github.com/NVIDIA/cudf-spark/issues/16/timeline',
    'Fixes NVIDIA/..#17. Fixes #2147483648. Fixes http://github.com/NVIDIA/cudf-spark/issues/18.',
    'Paragraph with stray ` backtick.',
    '',
    '`code`. Closes #21 and trailing ` does not hide (fixes #22).',
    '',
    'Later `code` does not swallow earlier paragraphs.',
    '```',
    'Fixes #23 inside unclosed fence',
  ].join('\n');
  f.api.closing = () => closing(page([]), 'main');
  f.api.projects = () => projects(['I21', page([item('26.06')])], ['I22', page([item('26.06')])]);
  await f.run('passed');
  assert.deepEqual(f.requests('resolveIssue').map(r => r.variables.number), [21, 22]);
});

async function assertBodyReferences(body, expected, result = 'passed') {
  const f = fixture();
  f.pr.base.ref = 'release/26.12';
  f.pr.body = body;
  f.api.closing = () => closing(page([]));
  const items = result === 'missing' ? [] : [item('26.12')];
  f.api.projects = ({variables: {ids}}) => projects(...ids.map(id => [id, page(items)]));
  await f.run(expected.length ? result : 'no_issues');
  assert.deepEqual(f.requests('resolveIssue').map(r => r.variables.number), expected);
}

test('inline code and comments cannot join keywords to references or start new clauses', async () => {
  await assertBodyReferences('Literal `<!--` marker.\n\nFixes #7', [7], 'missing');
  await assertBodyReferences('Text <!-- note\nFixes #7 --> and `code\nFixes #9`. Closes #8', [8]);
  await assertBodyReferences('Example <!-- literal\n\n```html\n-->\nFixes #7\n```\n\n<!-- note -->\nFixes #8', [8]);
  await assertBodyReferences('<!-- stray ` Fixes #1 --> Fixes #2\n<!--\n\nFixes #3\n--> Closes #4', [2, 4]);
  await assertBodyReferences('Literal \\` backtick, then `Fixes #99`. `Example. Fixes #100`', []);
  await assertBodyReferences('Fixes `something` #7\nFixes <!-- note --> #8\nThis PR does not `actually` fix #9.', []);
});

test('ignore closed fences in lists, indented blocks and blockquotes', async () => {
  await assertBodyReferences('- ```text\n  Fixes #7\n  ```\n\nFixes #8', [8]);
  for (const [start, indent] of [
    ['- ', '  '], ['* ', '  '], ['+ ', '  '], ['10. ', '    '], ['1) ', '   '],
    ['  ', '  '], ['    ', '    '], ['> ', '> '], ['- > ', '  > '],
    ['> ', '>'], [' >   ', '> '], ['- > ', '  >'],
  ]) {
    for (const fence of ['```', '~~~']) {
      await assertBodyReferences(`${start}${fence}text\n\n${indent}Fixes #7\n${indent}${fence}\n\nFixes #8`, [8]);
    }
  }
  await assertBodyReferences('- ```inline``` Fixes #12\nFixes #13', [13]);
});

test('quoted or over-indented fences cannot close the surrounding code block', async () => {
  for (const fence of ['```', '~~~']) {
    for (const [start, indent] of [['', ''], ['- ', '  '], ['> ', '> ']]) {
      for (const inner of ['> ', '    ']) {
        await assertBodyReferences([
          start + fence + 'md', indent + inner + fence, indent + 'Fixes #7', indent + fence, '', 'Fixes #8',
        ].join('\n'), [8]);
      }
      await assertBodyReferences(`${start}${fence}md\n${indent}   ${fence}\nFixes #8`, [8]);
    }
  }
});

test('accept closing references at clause boundaries on non-default branches', async () => {
  await assertBodyReferences([
    'Fixes #16756.',
    'This PR does not fix #16955, where the same bug occurs.',
    'This stack does not close #15559.',
    'Fixes #17002. Fixes #17003.',
    'Follow-up to #17033 (Fixes #17032).',
    '- Fixes #1',
    '1. Closes #2',
    '  2) * Resolves #3',
    'More [ Fixes #4]. Done! Closes #5; Fixes #6?  Resolves #7',
  ].join('\n'), [16756, 17002, 17003, 17032, 1, 2, 3, 4, 5, 6, 7]);
  await assertBodyReferences([
    'This PR will partially fix #22 and does not yet fully fix #7.',
    'Adding support for bitwise NOT fixes #8.',
    '> Fixes #9. Closes #11 (Fixes #12)',
    'obj.fix #10',
  ].join('\n'), []);
});

test('allow This and This PR only at closing clause boundaries', async () => {
  await assertBodyReferences([
    'This fixes #13929', 'This PR closes #13930', 'Done. This PR resolves #13931', '(This fixes #13932)',
    '- THIS\tpr  fixes #13933',
  ].join('\n'), [13929, 13930, 13931, 13932, 13933]);
  await assertBodyReferences('Whether this fixes #4. Not sure if this PR fixes #5.', []);
});

test('a comma continues only a preceding closing reference on the same line', async () => {
  await assertBodyReferences('Fixes #7, Closes #8, Resolves #9', [7, 8, 9]);
  await assertBodyReferences('Fixes other/repo#7, Closes #8 \t,\tResolves #9', [8, 9]);
  await assertBodyReferences('This PR does not fix #1, close #2. If X fails, close #99', []);
  await assertBodyReferences('Fixes #7 and if needed, close #8\nFixes #9, #10', [7, 9]);
});

test('non-default branch ignores PRs, missing issues and issues transferred to another repository', async () => {
  for (const notFoundMode of ['returned', 'thrown', 'response', 'wrapped']) {
    const f = fixture();
    Object.defineProperty(f.env, 'PROJECT_TOKEN', {get() { throw new Error('Unexpected credential access'); }});
    f.pr.base.ref = 'branch-26.06';
    f.pr.body = 'Fixes #10. Closes #11. Resolves #12. Fixes #13';
    f.api.closing = () => closing(page([]), 'main');
    f.api.resolveIssue = ({variables: {number}}) => {
      if (number === 10) return {repository: {issueOrPullRequest: {__typename: 'PullRequest'}}};
      if (number === 11) return resolved(null);
      if (number === 12) {
        const data = resolved(null);
        const errors = [{type: 'NOT_FOUND', path: ['repository', 'issueOrPullRequest'], message: 'Issue not found'}];
        if (notFoundMode === 'returned') return {data, errors};
        if (notFoundMode === 'response') throw Object.assign(new Error('github-secret'), {response: {data}, errors});
        if (notFoundMode === 'wrapped') throw Object.assign(new Error('github-secret'), {response: {data: {data, errors}}});
        throw Object.assign(new Error('github-secret'), {data, errors});
      }
      return resolved(issue(99, 'other/transferred'));
    };
    await f.run('no_issues');
    assert.deepEqual(f.requests('resolveIssue').map(r => r.variables.number), [10, 11, 12, 13]);
    assert.deepEqual(f.clients, []);
  }
});

test('non-default branch rejects NOT_FOUND errors outside an explicitly null issue lookup', async () => {
  const lookup = ['repository', 'issueOrPullRequest'];
  const notFound = path => ({type: 'NOT_FOUND', path, message: 'Not found'});
  for (const [data, errors] of [
    [{repository: null}, [notFound(['repository'])]],
    [resolved(null), [notFound()]],
    [resolved(null), [notFound([...lookup, 'repository'])]],
    [resolved(null), [notFound([...lookup, 'labels'])]],
    [resolved(null), [notFound(lookup), notFound(['repository'])]],
    [resolved(issue()), [notFound(lookup)]],
    [{repository: null}, [notFound(lookup)]],
    [{repository: {}}, [notFound(lookup)]],
    [undefined, [notFound(lookup)]],
  ]) {
    for (const thrown of [false, true]) {
      const f = fixture();
      f.pr.base.ref = 'release/26.12';
      f.pr.body = 'Fixes #7';
      f.api.closing = () => closing(page([]));
      f.api.resolveIssue = () => {
        if (thrown) throw Object.assign(new Error('github-secret'), {data, errors});
        return {data, errors};
      };
      await f.run('error');
      assert.match(f.errors[0], /GitHub GraphQL request failed: Not found/);
      assert.deepEqual(f.clients, []);
    }
  }
});

test('non-default branch deduplicates resolved issues by native issue ID', async () => {
  const dup = fixture();
  dup.pr.base.ref = 'branch-26.06';
  dup.pr.body = 'Fixes #7. Closes #9';
  dup.api.closing = () => closing(page([issue(9)]));
  dup.api.resolveIssue = () => resolved(issue(9));
  dup.api.projects = () => projects(['I9', page([item('26.06')])]);
  await dup.run('passed');
  assert.equal(dup.requests('resolveIssue').length, 1);
  assert.deepEqual(dup.requests('projects')[0].variables.ids, ['I9']);
});

test('non-default branch fails closed on issue lookup errors, invalid payloads, and too many body refs', async () => {
  for (const response of [
    null, {}, {repository: null}, {repository: {}},
    {repository: {issueOrPullRequest: {__typename: 'Unknown'}}},
    resolved({...issue(7), url: 'https://evil.example/issues/7'}),
    {...resolved({...issue(7), labels: null}),
      errors: [{type: 'NOT_FOUND', path: ['repository', 'issueOrPullRequest', 'labels']}]},
    {repository: null, errors: [{type: 'FORBIDDEN', message: 'Forbidden'}]},
    {repository: null, errors: [{type: 'NOT_FOUND', message: 'Missing'}, {type: 'FORBIDDEN', message: 'Denied'}]},
  ]) {
    const f = fixture();
    f.pr.base.ref = 'branch-26.06';
    f.pr.body = 'Fixes #7';
    f.api.closing = () => closing(page([]), 'main');
    f.api.resolveIssue = () => response;
    await f.run('error');
    assert.deepEqual(f.clients, []);
  }

  for (const error of [
    http(503),
    Object.assign(new Error('github-secret'), {errors: [{type: 'FORBIDDEN', message: 'Denied'}]}),
  ]) {
    const f = fixture();
    f.pr.base.ref = 'branch-26.06';
    f.pr.body = 'Fixes #7';
    f.api.closing = () => closing(page([]), 'main');
    f.api.resolveIssue = () => { throw error; };
    await f.run('error');
    assert.deepEqual(f.clients, []);
  }

  // Cross-repository references and duplicates do not count against the cap.
  const withinCap = fixture();
  withinCap.pr.base.ref = 'branch-26.06';
  withinCap.pr.body = [
    ...Array.from({length: 25}, (_, i) => `Fixes other/repo#${i + 1}`),
    ...Array.from({length: 20}, (_, i) => `Fixes #${i + 1}`),
    'Fixes #1',
  ].join('\n');
  withinCap.api.closing = () => closing(page([]), 'main');
  withinCap.api.projects = () => projects(...Array.from({length: 20}, (_, i) => [`I${i + 1}`, page([item('26.06')])]));
  await withinCap.run('passed');
  assert.equal(withinCap.requests('resolveIssue').length, 20);

  for (const separator of ['\n', ', ']) {
    const overCap = fixture();
    overCap.pr.base.ref = 'branch-26.06';
    overCap.pr.body = Array.from({length: 21}, (_, i) => `Fixes #${i + 1}`).join(separator);
    overCap.api.closing = () => closing(page([]), 'main');
    await overCap.run('error');
    assert.match(overCap.errors[0], /Too many closing issue references/);
    assert.deepEqual(overCap.requests('resolveIssue'), []);
    assert.deepEqual(overCap.clients, []);
  }
});
