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
const merged = {...closed, merged: true, title: 'Automated sync [bot]'};
const mergeRef = `refs/pull/${open.number}/merge`;
const baseRef = `refs/heads/${open.base.ref}`;
const catalog = {suites: {unit: {paths: ['src/'], jobs: ['test']}}};

function fixture(reads = [closed], event = 'pull_request') {
  const outputs = {};
  const fetched = [];
  const files = [{filename: 'src/example'}];
  const openPulls = [{number: 18, head: branch('other', 'e')}];
  const context = event === 'pull_request' ?
    {eventName: event, repo, ref: mergeRef, sha: 'c'.repeat(40),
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
  const core = {info() {}, setOutput(key, val) { outputs[key] = JSON.parse(val); },
    summary: {addHeading() {return this;}, addRaw(text) {this.text = text; return this;}, write() {}}};
  const args = {context, github, core, catalog, baseBranch: open.base.ref, selectorJob: 'select',
    allowClosedPr: 'true', runAttempt: '1'};
  return {args, fetched, files, openPulls, outputs, run: () => select(args)};
}

function prWithRef(reads, ref) {
  const f = fixture(reads);
  f.args.context.ref = ref;
  return f;
}

for (const [label, reads, ref] of [
  ['already closed without merge', [closed], mergeRef],
  ['closed during selection', [open, closed], mergeRef],
  ['merged automation PR', [merged], mergeRef],
  ['merged before startup on the base ref', [merged], baseRef],
  ['closed with its PR head ref', [closed], 'refs/pull/17/head'],
  ['closed with an empty ref', [closed], ''],
  ['closed with an unset ref', [closed], undefined],
]) {
  test(`pull_request: ${label} requires only selector`, async () => {
    const f = prWithRef([...reads], ref);
    await f.run();
    assert.deepEqual(f.outputs, {suites: [], 'required-jobs': ['select']});
    assert.match(f.args.core.summary.text, /closed before selection/);
    assert.deepEqual(f.fetched, reads.length === 1 ? ['get', 'open PRs'] : ['get', 'files', 'get', 'open PRs']);
  });
}

test('open PRs require their merge ref before listing files, even with the closed opt-in', async () => {
  for (const ref of [baseRef, 'refs/pull/17/head', '', undefined, 'refs/pull/18/merge']) {
    const f = prWithRef([open, closed], ref);
    await assert.rejects(f.run(), /requires an open pull_request merge ref/);
    assert.deepEqual(f.fetched, ['get']);
    assert.deepEqual(f.outputs, {});
  }
});

test('non-merge refs fail before any API call without a first-attempt opt-in', async () => {
  for (const overrides of [{allowClosedPr: undefined}, {allowClosedPr: 'false'},
    {runAttempt: '2'}, {runAttempt: undefined}]) {
    const f = prWithRef([merged], baseRef);
    Object.assign(f.args, overrides);
    await assert.rejects(f.run(), {message: 'Suite selection requires an open pull_request merge ref'});
    assert.deepEqual(f.fetched, []);
    assert.deepEqual(f.outputs, {});
  }
});

test('only an explicitly merged PR can use its base branch ref', async () => {
  for (const value of [false, undefined, 'true']) {
    const f = prWithRef([{...closed, merged: value}], baseRef);
    await assert.rejects(f.run(), /eligible closed PR/);
    assert.deepEqual(f.fetched, ['get']);
    assert.deepEqual(f.outputs, {});
  }
});

test('a closed PR cannot use an unrelated or malformed ref', async () => {
  for (const ref of ['refs/heads/other', 'refs/pull/18/head', 'refs/pull/18/merge', 'refs/tags/v1',
    'invalid', null, false, 0, []]) {
    const f = prWithRef([merged], ref);
    await assert.rejects(f.run(), /eligible closed PR/);
    assert.deepEqual(f.outputs, {});
  }
});

test('a base ref cannot substitute for a valid event PR number', async () => {
  for (const number of [undefined, '17', 0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1]) {
    const f = prWithRef([merged], baseRef);
    f.args.context.payload.pull_request.number = number;
    await assert.rejects(f.run(), /valid pull_request number/);
    assert.deepEqual(f.fetched, []);
    assert.deepEqual(f.outputs, {});
  }
});

for (const event of ['pull_request', 'push']) {
  test(`${event}: open marked PR still selects the affected workload`, async () => {
    const marked = {...open, title: 'Automated sync [bot]'};
    const f = fixture([marked, marked], event);
    await f.run();
    assert.deepEqual(f.outputs, {suites: ['unit'], 'required-jobs': ['select', 'test']});
    assert.deepEqual(f.fetched, ['get', 'files', 'get']);
  });

  test(`${event}: default selection on ordinary open PR diffs`, async t => {
    for (const [name, file, selected, disabled = false] of [
      ['unrelated file', {filename: 'other/file'}, false],
      ['excluded documentation', {filename: 'src/README.md'}, false],
      ['rename out of suite', {filename: 'other/file', previous_filename: 'src/file', status: 'renamed'}, true],
      ['rename into suite', {filename: 'src/file', previous_filename: 'other/file', status: 'renamed'}, true],
      ['deleted source', {filename: 'src/file', status: 'removed'}, true],
      ['disabled suite', {filename: 'src/file'}, false, true],
    ]) {
      await t.test(name, async () => {
        const f = fixture([open, open], event);
        delete f.args.allowClosedPr;
        f.files[0] = file;
        const unit = {...catalog.suites.unit, exclude_paths: ['**/*.md']};
        if (disabled) Object.assign(unit, {enabled: false, comment: 'Disabled in fixture'});
        f.args.catalog = {suites: {unit}};
        await f.run();
        assert.deepEqual(f.outputs, {suites: selected ? ['unit'] : [],
          'required-jobs': selected ? ['select', 'test'] : ['select']});
        assert.deepEqual(f.fetched, ['get', 'files', 'get']);
      });
    }
  });

  test(`${event}: a changed open PR revision fails without outputs`, async () => {
    for (const key of ['head', 'base']) {
      const changed = {...open, [key]: {...open[key], sha: 'd'.repeat(40)}};
      const f = fixture([open, changed], event);
      delete f.args.allowClosedPr;
      await assert.rejects(f.run(), /PR changed during suite selection/);
      assert.deepEqual(f.outputs, {});
    }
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
    for (const f of [fixture([bad]), fixture([open, bad]), prWithRef([{...bad, merged: true}], baseRef)]) {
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
    for (const f of [fixture(), prWithRef([merged], baseRef)]) {
      change(f);
      await assert.rejects(f.run());
      assert.deepEqual(f.outputs, {});
    }
  }
});

test('requires a single complete page of open PRs', async () => {
  for (const [size, headers, ok] of [
    [0, {}, true], [99, {}, true], [100, {}, false], [99, undefined, false],
    [1, {link: '<https://api.github.com/pulls?page=2>; rel="next"'}, false],
    [0, {link: 'malformed'}, false],
  ]) {
    const f = fixture();
    let calls = 0;
    f.args.github.rest.pulls.list = async params => {
      calls++;
      assert.deepEqual(params, {...repo, state: 'open', per_page: 100, page: 1});
      return {data: Array(size).fill({head: branch('other', 'e')}), headers};
    };
    if (ok) {
      await f.run();
      assert.deepEqual(f.outputs, {suites: [], 'required-jobs': ['select']});
    } else {
      await assert.rejects(f.run(), /refusing to skip suites/);
      assert.deepEqual(f.outputs, {});
    }
    assert.equal(calls, 1);
  }
});

test('a same-head sibling moving from row 101 to row 100 cannot waive tests', async () => {
  const f = fixture();
  const pulls = Array.from({length: 102}, (_, i) => ({number: 200 + i,
    head: {sha: i.toString(16).padStart(40, '0')}}));
  const sibling = pulls[100];
  sibling.head.sha = open.head.sha;
  const pages = [];
  f.args.github.rest.pulls.list = async ({page, per_page}) => {
    pages.push(page);
    const data = pulls.slice((page - 1) * per_page, page * per_page);
    if (page === 1) pulls.shift();
    return {data, headers: page === 1 ? {link: '<https://api.github.com/pulls?page=2>; rel="next"'} : {}};
  };
  await assert.rejects(f.run(), /refusing to skip suites/);
  assert.equal(pulls[99], sibling);
  assert.deepEqual(pages, [1]);
  assert.deepEqual(f.outputs, {});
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
