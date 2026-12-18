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
const marker = '<!-- issue-roadmap-reminder:v1 -->';
const bot = 'github-actions[bot]';
const defaultWorkflow = 'Pre-merge issue Roadmap check';
const defaultRunId = 424242;
const defaultRunUrl = `https://github.com/${repo}/actions/runs/${defaultRunId}`;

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

function http(status) {
  return Object.assign(new Error('github-secret'), {status});
}

function fixture() {
  const pr = {number: 123, state: 'open', user: {type: 'User'}, head: {sha: head}, base: {sha: base, ref: 'main'},
    body: '', html_url: prUrl, title: '[bot] Human PR'};
  const context = {
    eventName: 'pull_request_target',
    workflow: defaultWorkflow,
    runId: defaultRunId,
    payload: {number: 123, action: 'opened', pull_request: pr},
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
    projects: () => projects(['I7', page([item()])]),
    getContent: () => { throw http(404); },
    createComment: () => comment(),
    updateComment: () => ({}),
  };

  // Model Octokit's request hook before response unwrapping, including Link pages.
  function client(project) {
    let wrap;
    function send(name, method, options) {
      const params = {baseUrl: 'https://api.github.com', url: '/repos/test', method, ...options,
        request: {proxy: true, retries: 3, ...options?.request}};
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
    assert.equal(errors.length, expected === 'error' || expected === 'missing' ? 1 : 0);
    if (expected === 'missing') assert.equal(errors[0], 'One or more linked closing issues need a Roadmap.');
    assert.doesNotMatch([...errors, ...warnings].join('\n'), /github-secret|project-secret/);
    assert.ok(clients.length <= 1);
    if (clients.length) assert.equal(clients[0].token, 'project-secret');
    for (const {name, options, project} of calls) {
      assert.equal(project, name === 'projects');
      assert.equal(options.request.redirect, 'error');
      assert.ok(options.request.signal instanceof AbortSignal);
      assert.equal(options.request.proxy, true);
      assert.equal(Object.hasOwn(options.request, 'retries'), name === 'createComment');
      assert.equal(options.request.retries, name === 'createComment' ? 0 : undefined);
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
  assert.match(action, /debug: false/);
  assert.match(action, /retries: 3/);
  assert.match(action, /retry-exempt-status-codes: 400,401,403,404,409,422/);
  assert.match(action, /result-encoding: string/);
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
  await f.run('missing');
  assert.ok(f.written('createComment').includes('[#7]'));
});

test('unrelated events skip before making requests', async () => {
  for (const [eventName, payload] of [
    ['pull_request_target', {action: 'closed'}],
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
    ['SUGGEST_VERSION', 'unknown'], ['PROJECT_TOKEN', ''],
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
  assert.deepEqual(f.written().split('\n'), [
    marker,
    '### 🟢 Issue Roadmap check',
    '',
    'No linked closing issues require a Roadmap.',
    '',
    `**Note: Please rerun the [${defaultWorkflow}](${defaultRunUrl}) workflow below and refresh this page after it finishes to get the latest status.**`,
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

test('paginate closing issues and independently follow each project cursor', async () => {
  const f = fixture();
  f.api.closing = ({variables}) => variables.cursor ?
    closing(page([issue(9, 'NVIDIA/cudf-spark-tools')])) : closing(page([issue()], 'more-issues'));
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
  assert.ok(body.includes('[#7]') && body.includes('[NVIDIA/cudf-spark-tools#9]'));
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
    `**Note: Please rerun the [${defaultWorkflow}](${defaultRunUrl}) workflow below and refresh this page after it finishes to get the latest status.**`);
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
      `**Note: Please rerun the ${expectedRef} workflow below and refresh this page after it finishes to get the latest status.**`);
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

test('revalidate open state and SHA before writing a comment', async () => {
  for (const change of [{head: {sha: 'c'.repeat(40)}}, {state: 'closed'}]) {
    const f = fixture();
    f.api.get = () => f.requests('get').length >= 2 ? {...f.pr, ...change} : f.pr;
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
    null, {repository: null}, {repository: {pullRequest: null}}, closing(null), closing(page([null])),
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
    await f.run('error');
  }
  const f = fixture();
  f.api.closing = () => closing(page([issue(), issue(9)]));
  f.api.projects = () => projects(['I7', page([])], ['I7', page([])]);
  await f.run('error');
});

test('reject empty follow-up pages, repeated cursors, duplicate IDs and a changed project', async () => {
  for (const last of [page([]), page([issue(8)], 'next'), page([issue()])]) {
    const f = fixture();
    f.api.closing = ({variables}) => closing(variables.cursor ? last : page([issue()], 'next'));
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

test('read target branch version only from the trusted base SHA', async () => {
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
    assert.ok(body.includes('| Linked Issue | Current Roadmap | Current target branch version |'));
    assert.match(body, /26\.12/);
  }
});

test('omit disabled or unsafe target branch versions without fetching contents', async () => {
  for (const sha of [head, head.toUpperCase(), '', 'main', base]) {
    const f = fixture();
    f.pr.base.sha = sha;
    if (sha === base) f.env.SUGGEST_VERSION = 'false';
    await f.run('missing');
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
