// Copyright (c) 2026, NVIDIA CORPORATION & AFFILIATES. All rights reserved.
// SPDX-License-Identifier: Apache-2.0

const assert = require('node:assert/strict');
const test = require('node:test');
const {select} = require('../index');

const repo = {owner: 'acme', repo: 'project'};
const branch = (ref, digit) => ({ref, sha: digit.repeat(40), repo: {full_name: 'acme/project'}});
const open = {number: 17, state: 'open', merged: false, title: 'Update dependencies',
  head: branch('sync', 'a'), base: branch('release/01.02', 'b'),
  changed_files: 1};
const closed = {...open, state: 'closed'};
const catalog = {suites: {unit: {paths: ['src/'], jobs: ['test']}}};

function fixture(reads = [closed], event = 'pull_request') {
  const outputs = {};
  const fetched = [];
  const files = [{filename: 'src/example'}];
  const openPulls = [{number: 18, head: branch('other', 'e')}];
  const context = event === 'pull_request' ?
    {eventName: event, repo, ref: 'refs/pull/17/merge', sha: 'c'.repeat(40),
      payload: {pull_request: structuredClone(open)}} :
    {eventName: event, repo, ref: 'refs/heads/pull-request/17', actor: 'copy-pr-bot[bot]',
      sha: open.head.sha, payload: {deleted: false, after: open.head.sha}};
  const github = {
    rest: {pulls: {get: async params => {
      assert.deepEqual(params, {...repo, pull_number: 17});
      fetched.push('get');
      assert.ok(reads.length, 'unexpected extra PR read');
      return {data: structuredClone(reads.shift())};
    }, listFiles() {}, list: async params => {
      assert.deepEqual(params, {...repo, state: 'open', per_page: 100, page: 1});
      fetched.push('open PRs');
      return {data: openPulls, headers: {}};
    }}},
    paginate: async (method, params) => {
      assert.equal(method, github.rest.pulls.listFiles);
      assert.deepEqual(params, {...repo, pull_number: 17, per_page: 100});
      fetched.push('files');
      return files;
    },
  };
  const core = {setOutput(key, val) { outputs[key] = JSON.parse(val); },
    summary: {addHeading() {return this;}, addRaw(text) {this.text = text; return this;}, write() {}}};
  const args = {context, github, core, catalog, baseBranch: open.base.ref, selectorJob: 'select',
    allowClosedPr: 'true', runAttempt: '1'};
  return {args, fetched, files, openPulls, outputs, run: () => select(args)};
}

for (const [label, reads] of [['already closed without merge', [closed]], ['closed during selection', [open, closed]],
  ['merged automation PR', [{...closed, merged: true, title: 'Automated sync [bot]'}]]]) {
  test(`pull_request: ${label} requires only selector`, async () => {
    const f = fixture([...reads]);
    await f.run();
    assert.deepEqual(f.outputs, {suites: [], 'required-jobs': ['select']});
    assert.match(f.args.core.summary.text, /closed before selection/);
    assert.deepEqual(f.fetched, reads.length === 1 ? ['get', 'open PRs'] : ['get', 'files', 'get', 'open PRs']);
  });
}

for (const event of ['pull_request', 'push']) {
  test(`${event}: open marked PR still selects the affected workload`, async () => {
    const marked = {...open, title: 'Automated sync [bot]'};
    const f = fixture([marked, marked], event);
    await f.run();
    assert.deepEqual(f.outputs, {suites: ['unit'], 'required-jobs': ['select', 'test']});
    assert.deepEqual(f.fetched, ['get', 'files', 'get']);
  });
}

for (const [label, change] of Object.entries({
  'missing state': p => {delete p.state;},
  'unknown state': p => {p.state = 'unknown';},
  'wrong PR number': p => {p.number++;},
  'wrong head SHA': p => {p.head.sha = 'd'.repeat(40);},
  'wrong target branch': p => {p.base.ref = 'main';},
  'changed target SHA': p => {p.base.sha = 'd'.repeat(40);},
  'fork with same head': p => {p.head.repo.full_name = 'other/project';},
  'wrong base repository': p => {p.base.repo.full_name = 'other/project';},
  'deleted repository': p => {p.head.repo = null;},
})) {
  test(`closed exception rejects ${label}, before and after listing`, async () => {
    const bad = structuredClone(closed);
    change(bad);
    for (const reads of [[bad], [open, bad]]) {
      const f = fixture(reads);
      await assert.rejects(f.run());
      assert.deepEqual(f.outputs, {});
    }
  });
}

test('no opt-in, an invalid opt-in, or a rerun cannot waive a closed PR', async () => {
  for (const overrides of [{allowClosedPr: undefined}, {allowClosedPr: 'yes'}, {runAttempt: '2'}]) {
    const f = fixture();
    Object.assign(f.args, overrides);
    await assert.rejects(f.run());
    assert.deepEqual(f.outputs, {});
  }
});

test('normal open fork selection works with no opt-in', async () => {
  const human = structuredClone(open);
  human.head.repo.full_name = 'contributor/project';
  const f = fixture([human, human]);
  f.args.context.payload.pull_request = human;
  delete f.args.allowClosedPr;
  await f.run();
  assert.deepEqual(f.outputs, {suites: ['unit'], 'required-jobs': ['select', 'test']});
});

test('an exact matching closed fork PR is recognized', async () => {
  const pr = structuredClone(closed);
  pr.head.repo.full_name = 'contributor/project';
  const f = fixture([pr]);
  f.args.context.payload.pull_request.head.repo.full_name = pr.head.repo.full_name;
  await f.run();
  assert.deepEqual(f.outputs, {suites: [], 'required-jobs': ['select']});
});

test('even an approved copied push cannot waive a closed PR', async () => {
  for (const reads of [[closed], [open, closed]]) {
    const f = fixture(reads, 'push');
    await assert.rejects(f.run());
    assert.deepEqual(f.outputs, {});
    assert.ok(!f.fetched.includes('open PRs'));
  }
});

test('no postmerge main or release push is eligible, even at the same SHA', async () => {
  for (const branch of ['main', 'release/01.02']) {
    const f = fixture([closed], 'push');
    f.args.context.ref = `refs/heads/${branch}`;
    await assert.rejects(f.run());
    assert.deepEqual(f.fetched, []);
    assert.deepEqual(f.outputs, {});
  }
});

test('waiver requires successful enumeration and no open PR sharing the SHA, on any branch', async () => {
  for (const change of [f => {f.openPulls.push({number: 21, head: {...open.head, ref: 'other'}});},
    f => {f.openPulls.push({number: 22, head: null});},
    f => {f.args.github.rest.pulls.list = async () => {throw Error('403');};}]) {
    const f = fixture();
    change(f);
    await assert.rejects(f.run());
    assert.deepEqual(f.outputs, {});
  }
});

test('checks additional open PR pages and refuses to skip when the read budget is exhausted', async () => {
  const fullPage = Array(100).fill({head: branch('other', 'e')});
  for (const [pages, ok] of [[[fullPage, []], true], [[fullPage, [open]], false],
    [[fullPage, fullPage, fullPage], false]]) {
    const f = fixture();
    let count = 0;
    f.args.github.rest.pulls.list = async ({page}) => {
      assert.equal(page, ++count);
      return {data: pages[page - 1], headers: {}};
    };
    if (ok) await f.run();
    else await assert.rejects(f.run(), /refusing to skip suites/);
    assert.equal(count, pages.length);
  }
});

test('a full third page requires explicit terminal pagination and no matching head', async t => {
  const pulls = Array.from({length: 301}, (_, i) => ({head: {sha: i.toString(16).padStart(40, '0')}}));
  const link = (page, rel) => `<https://api.github.com/repos/acme/project/pulls?page=${page}>; rel="${rel}"`;
  const prev = link(2, 'prev'), first = link(1, 'first');
  for (const [name, count, lastLink, outcome] of [
    ['299 open PRs', 299, undefined, 'ok'],
    ['300 with prev', 300, prev, 'ok'],
    ['300 with first', 300, first, 'ok'],
    ['300 with both backwards links', 300, `${prev}, ${first}`, 'ok'],
    ['301 with next', 301, `${prev}, ${link(4, 'next')}`, 'limit'],
    ['missing header', 300, undefined, 'limit'],
    ['malformed additional link', 300, `${prev}, broken`, 'limit'],
    ['collision on last row', 300, prev, 'collision'],
  ]) {
    await t.test(name, async () => {
      const f = fixture();
      let requests = 0;
      f.args.github.rest.pulls.list = async ({page, per_page}) => {
        assert.equal(page, ++requests);
        assert.ok(page <= 3);
        const data = pulls.slice((page - 1) * per_page, Math.min(page * per_page, count));
        if (outcome === 'collision' && page === 3) data[data.length - 1] = open;
        const header = page === 3 ? lastLink : link(page + 1, 'next');
        return {data, headers: header ? {link: header} : {}};
      };
      if (outcome === 'ok') {
        await f.run();
        assert.deepEqual(f.outputs, {suites: [], 'required-jobs': ['select']});
      } else {
        await assert.rejects(f.run(), outcome === 'limit' ? /verification limit/ : /open PR using this head SHA/);
        assert.deepEqual(f.outputs, {});
      }
      assert.equal(requests, 3);
    });
  }
});

test('native event fork or missing base does not qualify even when API says same repository', async () => {
  for (const change of [p => {p.head.repo.full_name = 'other/project';}, p => {delete p.base.sha;}]) {
    const f = fixture();
    change(f.args.context.payload.pull_request);
    await assert.rejects(f.run());
    assert.deepEqual(f.outputs, {});
  }
});

test('closure does not mask a truncated diff, an invalid catalog, or a failed API call', async () => {
  for (const change of [f => {f.files.length = 0;}, f => {f.args.catalog = {};},
    f => {f.args.github.paginate = async () => {throw Error('unavailable');};}]) {
    const f = fixture([open, closed]);
    change(f);
    await assert.rejects(f.run());
    assert.deepEqual(f.outputs, {});
  }
});
