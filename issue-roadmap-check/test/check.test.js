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
const now = Date.parse('2026-12-01T00:00:00Z');
const marker = '<!-- issue-roadmap-reminder:v1 -->';
const label = 'All linked closing issues have a Roadmap set in NVIDIA/projects/4';
const unchecked = `- [ ] ${label} (toggle to refresh Roadmap status)`;
const checked = `- [x] ${label}`;
const bot = 'github-actions[bot]';

function issue(number = 7, name = repo) {
  return {id: `I${number}`, number, title: `Fix issue ${number}`,
    url: `https://github.com/${name}/issues/${number}`, repository: {nameWithOwner: name}};
}

function page(nodes, cursor = null) {
  return {nodes, pageInfo: {hasNextPage: cursor !== null, endCursor: cursor}};
}

function closing(connection) {
  return {repository: {pullRequest: {closingIssuesReferences: connection}}};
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

function status(state, age = 1, context = 'issue-roadmap-check') {
  return {state, context, updated_at: new Date(now - age * 1000).toISOString()};
}

function http(status, retryAfter) {
  return Object.assign(new Error('github-secret'), {status, response: {headers: {'retry-after': retryAfter}}});
}

function fixture() {
  const pr = {number: 123, state: 'open', user: {type: 'User'}, head: {sha: head}, base: {sha: base, ref: 'main'},
    body: '', html_url: prUrl, title: '[bot] Human PR'};
  const context = {eventName: 'pull_request_target', payload: {number: 123, action: 'opened', pull_request: pr}};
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
    listCommitStatusesForRef: () => [],
    closing: () => closing(page([issue()])),
    projects: () => projects(['I7', page([item()])]),
    getContent: () => { throw http(404); },
    createComment: () => comment(),
    updateComment: () => ({}),
    createCommitStatus: () => ({}),
  };

  // Model Octokit's request hook before response unwrapping, including Link pages.
  function client(project) {
    let wrap;
    function send(name, method, options) {
      const params = {baseUrl: 'https://api.github.com', url: '/repos/test', method, request: {proxy: true}, ...options};
      return wrap(async () => {
        calls.push({name, project, options: {...params}});
        return {data: await api[name](params)};
      }, params);
    }
    const rest = (name, method = 'GET') => params => send(name, method, params);
    return {
      hook: {wrap: (name, fn) => { assert.equal(name, 'request'); wrap = fn; }},
      graphql: async (query, variables) => {
        const name = query.includes('closingIssuesReferences') ? 'closing' : 'projects';
        return (await send(name, 'POST', {url: '/graphql', query, variables})).data;
      },
      rest: {
        pulls: {get: rest('get')},
        issues: {listComments: rest('listComments'), createComment: rest('createComment', 'POST'),
          updateComment: rest('updateComment', 'PATCH')},
        repos: {getContent: rest('getContent'), listCommitStatusesForRef: rest('listCommitStatusesForRef'),
          createCommitStatus: rest('createCommitStatus', 'POST')},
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

  function edit(before = unchecked, after = checked) {
    const current = comment(`${marker}\n${after}`);
    context.eventName = 'issue_comment';
    context.payload = {action: 'edited', issue: {number: 123, pull_request: {url: prUrl}}, comment: current,
      changes: {body: {from: `${marker}\n${before}`}}};
    api.listComments = () => [current];
  }

  async function run(expected) {
    const github = client(false);
    const getOctokit = (token, opts) => { clients.push({token, opts}); return client(true); };
    const result = await check({github, getOctokit, context, core, options: optionsFromEnv(env),
      wait: async ms => waits.push(ms), now: () => now});
    assert.equal(result, expected, errors.join('\n') || undefined);
    assert.deepEqual(outputs, [['result', expected]]);
    assert.equal(errors.length, expected === 'error' ? 1 : 0);
    assert.doesNotMatch([...errors, ...warnings].join('\n'), /github-secret|project-secret/);
    assert.ok(clients.length <= 1);
    if (clients.length) assert.equal(clients[0].token, 'project-secret');
    for (const {name, options, project} of calls) {
      assert.equal(project, name === 'projects');
      assert.equal(options.request.redirect, 'error');
      assert.ok(options.request.signal instanceof AbortSignal);
      assert.equal(options.request.proxy, true);
      if (name === 'projects') {
        assert.match(options.query, /projectV2\(number: \$number\)/);
        assert.match(options.query, /projectItems\(first: 100, includeArchived: true, after: \$cursor\)/);
        assert.match(options.query, /fieldValueByName\(name: "Roadmap"\)/);
        assert.ok(options.variables.ids.length <= 50);
      } else {
        const vars = options.variables ?? options;
        assert.equal(vars.owner + '/' + vars.repo, repo);
        if (name === 'closing') assert.equal(vars.number, 123);
        if (name === 'get') assert.equal(vars.pull_number, 123);
        if (name === 'listComments' || name === 'createComment') assert.equal(vars.issue_number, 123);
        if (name === 'updateComment') assert.equal(vars.comment_id, 42);
        if (name === 'listCommitStatusesForRef') assert.equal(vars.ref, head);
        if (name.startsWith('list')) assert.equal(vars.per_page, 100);
      }
    }
    const statuses = requests('createCommitStatus');
    assert.ok(statuses.length <= 1);
    if (expected === 'cooldown' || expected === 'skipped') assert.equal(statuses.length, 0);
    if (!['error', 'cooldown', 'skipped'].includes(expected)) {
      assert.equal(statuses[0].state, expected === 'missing' ? 'failure' : 'success');
    }
    for (const status of statuses) {
      assert.equal(status.sha, head);
      assert.equal(status.context, env.STATUS_CONTEXT ?? 'issue-roadmap-check');
      if (status.state === 'error') assert.equal(status.description, 'Unable to check issue Roadmaps.');
    }
    return statuses[0];
  }

  function written(name = 'updateComment') {
    const writes = requests(name);
    assert.equal(writes.length, 1);
    assert.equal(writes[0].body.split(marker).length, 2);
    assert.doesNotMatch(writes[0].body, /last_checked|last_status/);
    return writes[0].body;
  }

  return {env, context, pr, api, calls, requests, waits, errors, warnings, clients, edit, run, written};
}

test('github-script uses the repository token, disables retries and returns the raw result', () => {
  const action = readFileSync(join(__dirname, '..', 'action.yml'), 'utf8');
  assert.match(action, /uses: actions\/github-script@3a2844b7e9c422d3c10d287c895573f7108da1b3 # v9.0.0/);
  assert.ok(action.includes('github-token: ${{ inputs.github-token }}'));
  assert.match(action, /debug: false/);
  assert.match(action, /retries: 0/);
  assert.match(action, /result-encoding: string/);
  assert.match(action, /return await check\(\{github, getOctokit, context, core,/);
  assert.doesNotMatch(action.split('script: |')[1], /\$\{\{/);
});

test('eligible events without closing issues never access the project token or files', async () => {
  for (const [action, key] of [['opened'], ['edited', 'body'], ['edited', 'base'], ['reopened'],
    ['ready_for_review'], ['synchronize']]) {
    const f = fixture();
    Object.assign(f.context.payload, {action, changes: key ? {[key]: {}} : {}});
    Object.defineProperty(f.env, 'PROJECT_TOKEN', {get() { throw new Error('Unexpected credential access'); }});
    f.api.closing = () => closing(page([]));
    assert.equal((await f.run('no_issues')).description, 'No linked closing issues require a Roadmap.');
    assert.deepEqual(f.clients, []);
    assert.deepEqual(f.waits, []);
    assert.deepEqual(f.requests('getContent'), []);
    assert.deepEqual(f.requests('createComment'), []);
  }
});

test('unrelated events skip before making requests', async () => {
  for (const action of ['edited', 'closed']) {
    const f = fixture();
    Object.assign(f.context.payload, {action, changes: {title: {from: 'Original'}}});
    await f.run('skipped');
    assert.deepEqual(f.calls, []);
  }
});

test('skip a live bot PR, a closed PR or a missing PR', async () => {
  for (const change of [{user: {type: 'Bot'}}, {state: 'closed'}, null]) {
    const f = fixture();
    f.api.get = () => { if (!change) throw http(404); return {...f.pr, ...change}; };
    await f.run('skipped');
    assert.equal(f.calls.length, 1);
  }
});

test('validate manual and event PR numbers', async () => {
  for (const number of ['', '0', '00123', ' 123', '123 ', '123\n', '+123', '12x', '9007199254740993', '123']) {
    const f = fixture();
    f.context.eventName = 'workflow_dispatch';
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
    ['COOLDOWN_SECONDS', '-1'], ['COOLDOWN_SECONDS', '3.0'], ['SUGGEST_VERSION', 'unknown'],
    ['STATUS_CONTEXT', ' '], ['STATUS_CONTEXT', 'test\nlog'], ['STATUS_CONTEXT', 'a\u200bb'], ['PROJECT_TOKEN', ''],
  ]) {
    const f = fixture();
    f.env[key] = value;
    await f.run('error');
    assert.deepEqual(f.clients, []);
    if (key.startsWith('GITHUB_')) assert.deepEqual(f.calls, []);
  }
  const f = fixture();
  f.pr.head.sha = 'invalid';
  await f.run('error');
  assert.equal(f.calls.length, 1);
});

test('only opened and edited PRs with a closing hint wait once for references', async () => {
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
  f.api.closing = () => closing(page([]));
  await f.run('no_issues');
  assert.deepEqual(f.waits, [2000]);
  assert.ok(f.written().includes(checked));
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

test('paginate closing issues and independently follow each project cursor', async () => {
  const f = fixture();
  f.api.closing = ({variables}) => variables.cursor ?
    closing(page([issue(9, 'NVIDIA/cudf-spark-tools')])) : closing(page([issue()], 'more-issues'));
  f.api.projects = ({variables: {ids, cursor}}) => {
    if (!cursor) return projects(['I9', page([item('26.02', 'other')], 'more')],
      ['I7', page([item(null, 'other')], 'more')]);
    return projects([ids[0], page([item(ids[0] === 'I7' ? '26.12' : null)])]);
  };
  const status = await f.run('missing');
  assert.equal(status.description, 'One or more linked closing issues need a Roadmap.');
  assert.equal(status.target_url, comment().html_url);
  assert.equal(f.requests('closing')[1].variables.cursor, 'more-issues');
  assert.deepEqual(f.requests('projects').map(p => [p.variables.ids, p.variables.cursor]),
    [[['I7', 'I9'], null], [['I7'], 'more'], [['I9'], 'more']]);
  const body = f.written('createComment');
  assert.ok(body.includes('[#7]') && body.includes('[NVIDIA/cudf-spark-tools#9]'));
  assert.match(body, /26\.12/);
  assert.doesNotMatch(body, /26\.02/);
  assert.equal(body.match(/Not set/g).length, 1);
  assert.ok(body.includes(unchecked));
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

test('empty fields and absent items count as missing, passing first check stays silent', async () => {
  for (const pass of [false, true]) {
    const f = fixture();
    f.api.closing = () => closing(page([issue(), issue(9)]));
    f.api.projects = () => projects(['I7', page([item(pass ? '26.12' : ' ')])],
      ['I9', page(pass ? [item('27.01')] : [])]);
    f.api.createComment = () => ({html_url: 'https://example.com/invalid'});
    const published = await f.run(pass ? 'passed' : 'missing');
    if (pass) {
      assert.deepEqual(f.requests('createComment'), []);
      assert.deepEqual(f.requests('getContent'), []);
      assert.equal(published.description, 'All linked closing issues have a Roadmap.');
    } else {
      assert.equal(f.written('createComment').match(/Not set/g).length, 2);
      assert.equal(published.target_url, prUrl);
    }
  }
});

test('support a user project and validate the fallback PR URL', async () => {
  const f = fixture();
  f.env.PROJECT_URL = 'https://github.com/users/example/projects/5/';
  f.api.projects = () => {
    const {organization, nodes} = projects(['I7', page([])]);
    return {user: organization, nodes};
  };
  await f.run('missing');
  assert.match(f.requests('projects')[0].query, /user\(login: \$login\)/);
  assert.ok(f.written('createComment').includes('example/projects/5'));

  const invalid = fixture();
  invalid.api.createComment = () => ({});
  invalid.pr.html_url = 'https://evil.example';
  assert.equal((await invalid.run('error')).state, 'error');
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

test('revalidate open state and SHA before each write, including after a comment', async () => {
  for (const change of [{head: {sha: 'c'.repeat(40)}}, {state: 'closed'}]) {
    for (const staleAt of [2, 3]) {
      const f = fixture();
      f.api.get = () => f.requests('get').length >= staleAt ? {...f.pr, ...change} : f.pr;
      await f.run('skipped');
      assert.equal(f.requests('createComment').length, staleAt === 3 ? 1 : 0);
      assert.deepEqual(f.requests('updateComment'), []);
    }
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
      const published = await f.run('error');
      assert.equal(published.state, 'error');
      assert.equal(published.description, 'Unable to check issue Roadmaps.');
      assert.deepEqual(f.errors, ['GitHub GraphQL request failed: Quota at 100%\r\n::warning::Limited; Access denied']);
      assert.deepEqual(f.waits, []);
      if (name === 'closing') assert.deepEqual(f.clients, []);
    }
  }
});

test('fail closed on missing or invalid closing issue data and unsafe links', async () => {
  for (const response of [
    null, {repository: null}, {repository: {pullRequest: null}}, closing(null), closing(page([null])),
    closing({nodes: []}), closing(page([issue()], ' ')), closing(page([], 'next')),
    closing(page([issue(), issue()])), closing(page([{...issue(), title: null}])),
    closing(page([issue(7, 'NVIDIA/..')])), closing(page([{...issue(), id: ''}])),
    ...['http://github.com/o/r/issues/7', 'https://github.com.evil.example/o/r/issues/7',
      'https://github.com/o/r/issues/7)[bad](javascript:alert)'].map(url => closing(page([{...issue(), url}]))),
  ]) {
    const f = fixture();
    f.api.closing = () => response;
    assert.equal((await f.run('error')).state, 'error');
    assert.deepEqual(f.clients, []);
    assert.deepEqual(f.requests('createComment'), []);
  }
});

test('fail closed on incomplete project data, invalid fields and wrong issue IDs', async () => {
  const valid = projects(['I7', page([item('26.12')])]);
  for (const response of [
    null, {...valid, organization: {projectV2: null}}, {...valid, organization: {projectV2: {id: 'P', field: null}}},
    {...valid, organization: {projectV2: {id: 'P', field: {__typename: 'ProjectV2Field'}}}},
    {...valid, nodes: [null]}, projects(), projects(['I8', page([])]), projects(['I7', null]),
    projects(['I7', page([null])]), projects(['I7', page([item('26.12', '')])]),
    projects(['I7', page([{project: {id: 'P'}}])]),
  ]) {
    const f = fixture();
    f.api.projects = () => response;
    assert.equal((await f.run('error')).state, 'error');
  }
  const f = fixture();
  f.api.closing = () => closing(page([issue(), issue(9)]));
  f.api.projects = () => projects(['I7', page([])], ['I7', page([])]);
  assert.equal((await f.run('error')).state, 'error');
});

test('reject empty follow-up pages, repeated cursors, duplicate IDs and a changed project', async () => {
  for (const last of [page([]), page([issue(8)], 'next'), page([issue()])]) {
    const f = fixture();
    f.api.closing = ({variables}) => closing(variables.cursor ? last : page([issue()], 'next'));
    assert.equal((await f.run('error')).state, 'error');
    assert.deepEqual(f.clients, []);
  }
  const first = page([item(null, 'other')], 'next');
  for (const last of [page([]), first, page([item('26.12')])]) {
    const f = fixture();
    f.api.projects = ({variables}) => {
      const data = projects(['I7', variables.cursor ? last : first]);
      if (variables.cursor && last !== first && last.nodes.length) data.organization.projectV2.id = 'changed';
      return data;
    };
    assert.equal((await f.run('error')).state, 'error');
  }
});

test('recheck both checkbox directions and reflect the actual result', async () => {
  const previous = `- [ ] ${label} (check to re-verify)`;
  for (const [before, after] of [[unchecked, unchecked.replace('[ ]', '[x]')],
    [previous, previous.replace('[ ]', '[x]')],
    [unchecked, unchecked.replace('[ ]', '[X]')], [checked, checked.replace('[x]', '[ ]')]]) {
    for (const value of [null, '26.12']) {
      const f = fixture();
      f.edit(before, after);
      f.api.projects = () => projects(['I7', page([item(value)])]);
      await f.run(value ? 'passed' : 'missing');
      const body = f.written();
      assert.ok(body.split('\n').includes(value ? checked : unchecked));
      assert.ok(body.includes(
        'Check or uncheck this box to rerun the workflow and fetch the latest Roadmap status for each issue.'));
    }
  }
  const f = fixture();
  f.edit();
  f.api.closing = () => closing(page([]));
  await f.run('no_issues');
  assert.deepEqual(f.waits, []);
});

test('skip unrelated or ambiguous edits without reading the PR', async () => {
  for (const [before, after] of [
    [unchecked, unchecked + '\nExtra text'], [checked, checked.replace('[x]', '[X]')],
    ['- [ ] Other', '- [x] Other'], ['', checked], [unchecked, checked + '\n' + unchecked],
    [unchecked + '\n' + unchecked, checked], ['```\n' + unchecked + '\n```', '```\n' + checked + '\n```'],
    ['~~~md\n' + unchecked + '\n~~~', '~~~md\n' + checked + '\n~~~'], [unchecked, checked + ' extra'],
    ['inline\u2028' + unchecked, 'inline\u2028' + checked], [unchecked, marker + '\n' + checked],
  ]) {
    const f = fixture();
    f.edit(before, after);
    await f.run('skipped');
    assert.deepEqual(f.calls, []);
  }
  for (const change of [{comment: comment(marker + '\n' + checked, 'someone')}, {comment: comment(checked)},
    {issue: {number: 123}}, {action: 'created'}]) {
    const f = fixture();
    f.edit();
    Object.assign(f.context.payload, change);
    await f.run('skipped');
    assert.deepEqual(f.calls, []);
  }
});

test('cooldown uses only the newest matching status across pages and the clicked comment', async () => {
  for (const [state, before, after] of [['failure', unchecked, unchecked.replace('[ ]', '[x]')],
    ['success', checked, checked.replace('[x]', '[ ]')]]) {
    const f = fixture();
    f.env.STATUS_CONTEXT = 'custom';
    f.edit(before, after);
    f.api.listComments = () => [{...comment(), id: 10}, f.context.payload.comment];
    f.api.listCommitStatusesForRef = ({page}) =>
      page === 1 ? Array(100).fill(status('success')) : [status(state, 1, 'custom')];
    await f.run('cooldown');
    assert.ok(f.written().split('\n').includes(before));
    assert.deepEqual(f.requests('closing'), []);
    assert.deepEqual(f.clients, []);
  }
  const f = fixture();
  f.edit();
  f.api.listComments = () => [{...comment(), id: 10}];
  await f.run('skipped');
  assert.deepEqual(f.requests('updateComment'), []);
});

test('cooldown preserves correct state, fenced examples, and line endings', async () => {
  const f = fixture();
  f.edit();
  f.api.listCommitStatusesForRef = () => [status('success', 0), status('failure', 1)];
  await f.run('cooldown');
  assert.deepEqual(f.requests('updateComment'), []);
  const g = fixture();
  const example = `~~~~md\r\n${checked}\r\n~~~\r\n${unchecked}\r\n~~~~\r\n`;
  g.edit(example + unchecked, example + unchecked.replace('[ ]', '[X]'));
  g.api.listCommitStatusesForRef = () => [status('failure')];
  await g.run('cooldown');
  assert.equal(g.written(), marker + '\n' + example + unchecked);
});

test('disabled, expired, future, invalid or pending status does not trigger cooldown', async () => {
  for (const [seconds, record] of [
    ['0', status('success')], ['3', status('success', 3)], ['3', status('failure', 4)],
    ['3', status('success', -1)], ['3', status('error')], ['3', status('pending')],
    ['3', {...status('failure'), updated_at: 'invalid'}], ['3', {...status('success'), updated_at: '2026-12-01'}],
  ]) {
    const f = fixture();
    f.edit();
    f.env.COOLDOWN_SECONDS = seconds;
    f.api.listCommitStatusesForRef = () => [record, status('success', 2)];
    await f.run('missing');
    assert.equal(f.requests('projects').length, 1);
    if (seconds === '0') assert.deepEqual(f.requests('listCommitStatusesForRef'), []);
  }
});

test('failed recheck undoes only the check in the latest comment', async () => {
  const f = fixture();
  f.edit(unchecked, unchecked.replace('[ ]', '[x]'));
  f.api.projects = () => {
    f.api.listComments = () => [comment(f.context.payload.comment.body + '\nNew text')];
    throw http(403);
  };
  assert.equal((await f.run('error')).state, 'error');
  assert.equal(f.written(), marker + '\n' + unchecked + '\nNew text');
});

test('leave unchecked, reverse, or stale edits alone on failure', async () => {
  for (const kind of ['reverse', 'unchecked', 'stale', 'changed after status']) {
    const f = fixture();
    if (kind === 'reverse') f.edit(checked, unchecked);
    else f.edit();
    if (kind === 'unchecked') f.api.listComments = () => [comment(marker + '\n' + unchecked)];
    if (kind === 'stale' || kind === 'changed after status') {
      f.api.get = () => f.requests('get').length >= (kind === 'stale' ? 2 : 3) ?
        {...f.pr, head: {sha: 'c'.repeat(40)}} : f.pr;
    }
    f.api.projects = () => { throw http(403); };
    const published = await f.run('error');
    assert.equal(published?.state, kind === 'stale' ? undefined : 'error');
    assert.deepEqual(f.requests('updateComment'), []);
  }
});

test('secondary failures preserve the original diagnostic', async () => {
  const f = fixture();
  f.edit();
  f.api.projects = () => { throw http(403); };
  f.api.createCommitStatus = f.api.updateComment = () => { throw http(500); };
  await f.run('error');
  assert.deepEqual(f.errors, ['GitHub API returned HTTP 403.']);
  assert.equal(f.warnings.length, 2);
  assert.equal(f.requests('updateComment').length, 1);
  assert.deepEqual(f.waits, []);
});

test('read suggestions only from the trusted base SHA', async () => {
  for (const [ref, path, text] of [
    ['main', 'pom.xml', '<project><version>26.12</version></project>'],
    ['main', 'pom.xml', '<project xmlns="http://maven.apache.org/POM/4.0.0">' +
      '<parent><version>26.10</version></parent><version>26.12.0-SNAPSHOT</version></project>'],
    ['gh-pages', 'docs/download.md', '# Documentation\n## Release v26.12.1\n'],
  ]) {
    const f = fixture();
    f.pr.base.ref = ref;
    f.api.getContent = () => ({type: 'file', encoding: 'base64', content: Buffer.from(text).toString('base64')});
    await f.run('missing');
    assert.deepEqual(f.requests('getContent').map(p => [p.path, p.ref]), [[path, base]]);
    const body = f.written('createComment');
    assert.ok(body.includes('Suggested (Ref Only)'));
    assert.match(body, /26\.12/);
  }
});

test('omit disabled or unsafe suggestions without fetching contents', async () => {
  for (const sha of [head, head.toUpperCase(), '', 'main', base]) {
    const f = fixture();
    f.pr.base.sha = sha;
    if (sha === base) f.env.SUGGEST_VERSION = 'false';
    await f.run('missing');
    assert.deepEqual(f.requests('getContent'), []);
    assert.ok(!f.written('createComment').includes('Suggested (Ref Only)'));
  }
});

test('missing, invalid and ambiguous suggestions have no effect on the table or result', async () => {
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
    assert.doesNotMatch(body, /Suggested|Open Link/);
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

test('guard both clients and each page or retry with a fresh 30 second deadline', async t => {
  const timeout = t.mock.method(AbortSignal, 'timeout', () => new AbortController().signal);
  const f = fixture();
  f.api.listComments = ({page}) => {
    if (page === 1) return Array(100).fill(comment('unrelated'));
    if (f.requests('listComments').length === 2) throw http(503);
    return [];
  };
  await f.run('missing');
  assert.deepEqual(f.requests('listComments').map(p => p.page), [1, 2, 2]);
  assert.deepEqual(f.waits, [1000]);
  assert.equal(timeout.mock.callCount(), f.calls.length);
  assert.ok(timeout.mock.calls.every(call => call.arguments[0] === 30000));
  assert.equal(new Set(f.calls.map(c => c.options.request.signal)).size, f.calls.length);
});

test('block off-origin pagination and fail on incomplete REST pages', async () => {
  for (const failure of ['origin', 'conflict', 'response']) {
    const f = fixture();
    f.api.nextUrl = 'https://api.github.com.evil.example/next';
    f.api.listComments = () => {
      if (failure === 'conflict') throw http(409);
      return failure === 'response' ? {} : Array(100).fill(comment('unrelated'));
    };
    assert.equal((await f.run('error')).state, 'error');
    assert.equal(f.requests('listComments').length, 1);
    assert.deepEqual(f.clients, []);
  }
});

test('retry only transient reads and honor Retry-After seconds and HTTP dates', async () => {
  for (const name of ['get', 'closing', 'projects']) {
    for (const [error, delay] of [
      [http(408), 1000], [http(429, '2'), 2000], [http(503), 1000], [http(403, '60'), 60000],
      [http(403, new Date(now + 5000).toUTCString()), 5000],
      [Object.assign(new Error('reset'), {code: 'ECONNRESET'}), 1000],
    ]) {
      const f = fixture();
      const success = f.api[name];
      f.api[name] = () => { if (f.requests(name).length === 1) throw error; return success(); };
      await f.run('missing');
      assert.deepEqual(f.waits, [delay]);
    }
  }
});

test('non-transient failures and excessive delays stop immediately', async () => {
  for (const error of [http(403), http(422), http(401), http(302), http(429, '61'), http(600),
    Object.assign(new Error('Invalid argument'), {code: 'ERR_INVALID_ARG_TYPE'})]) {
    const f = fixture();
    f.api.projects = () => { throw error; };
    assert.equal((await f.run('error')).state, 'error');
    assert.deepEqual(f.waits, []);
    assert.equal(f.requests('projects').length, 1);
  }
});

test('at most two backoffs on failed reads', async () => {
  const f = fixture();
  const failures = [new TypeError('fetch failed'), http(503), new DOMException('timeout', 'TimeoutError')];
  f.api.get = () => { throw failures.shift(); };
  await f.run('error');
  assert.equal(f.requests('get').length, 3);
  assert.deepEqual(f.waits, [1000, 2000]);
});

test('never automatically retry a comment or status write, even during recovery', async () => {
  for (const name of ['createComment', 'updateComment', 'createCommitStatus', 'restore']) {
    const f = fixture();
    if (name === 'updateComment') f.api.listComments = () => [comment()];
    if (name === 'restore') {
      f.edit();
      f.api.listCommitStatusesForRef = () => [status('failure')];
    }
    const method = name === 'restore' ? 'updateComment' : name;
    f.api[method] = () => { throw http(503); };
    await f.run('error');
    assert.equal(f.requests(method).length, 1);
    assert.deepEqual(f.waits, []);
  }
});
