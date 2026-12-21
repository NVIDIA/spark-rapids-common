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
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');
const timers = require('node:timers/promises');
const {test} = require('node:test');

const sourceSha = 'a'.repeat(40);
const workflowSha = 'b'.repeat(40);
const workflowBlobSha = 'd'.repeat(40);
const parentJobsPath = '/actions/runs/7/attempts/1/jobs';
const activeParentJob = {id: 71, run_id: 7, run_attempt: 1, head_sha: sourceSha, status: 'in_progress', conclusion: null};
const gpuRunners = [
  {group: 'nv-gpu-amd64-rtxpro6000-1gpu', labels: 'linux-amd64-gpu-rtxpro6000-latest-1'},
  {group: 'nv-gpu-amd64-h100-1gpu', labels: 'linux-amd64-gpu-h100-latest-1'},
  {group: 'nv-gpu-general', labels: 'linux-amd64-gpu-l4-latest-1'},
];
const cpuRunners = [
  {group: 'nv-cpu-general', labels: 'linux-amd64-cpu16'},
  {group: 'nv-cpu-general', labels: 'linux-amd64-cpu32'},
];

function fixture(t, runners = gpuRunners) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'runner-fallback-'));
  const label = runners?.[0]?.labels ?? '';
  const family = label.includes('-cpu') ? 'cpu' : 'gpu';
  const architecture = label.includes('-arm64-') ? 'arm64' : 'amd64';
  const gpuCount = family === 'gpu' ? label.match(/-(\d+)$/)?.[1] : undefined;
  const env = {
    GITHUB_API_URL: 'https://api.example.invalid',
    GITHUB_SERVER_URL: 'https://example.invalid',
    GITHUB_REPOSITORY: 'example/consumer',
    GITHUB_RUN_ID: '7', GITHUB_RUN_ATTEMPT: '1', GITHUB_EVENT_NAME: 'workflow_dispatch',
    GITHUB_OUTPUT: path.join(directory, 'output'),
    GITHUB_STATE: path.join(directory, 'state'),
    GITHUB_STEP_SUMMARY: path.join(directory, 'summary'),
    STATE_active: 'null',
    'INPUT_GITHUB-TOKEN': 'test-token',
    INPUT_WORKFLOW: 'runner-worker.yml', 'INPUT_WORKFLOW-REF': 'main',
    'INPUT_SOURCE-REF': 'refs/pull/1/merge', 'INPUT_SOURCE-SHA': sourceSha,
    'INPUT_SOURCE-POLICY': 'current',
    INPUT_RUNNERS: JSON.stringify(runners),
    'INPUT_QUEUE-POLICY': 'standard',
    'INPUT_RUNNER-TYPE': `${family}-${architecture}${gpuCount && gpuCount !== '1' ? `-${gpuCount}gpu` : ''}`,
    INPUT_WORKLOAD: JSON.stringify({artifactRunId: 42, artifactName: 'build'}),
    'INPUT_QUEUE-TIMEOUT-MINUTES': '1', 'INPUT_EXECUTION-TIMEOUT-MINUTES': '1',
    'INPUT_REQUEST-ID': 'runner-7-1-guard',
    'INPUT_PARENT-RUN-ID': '7', 'INPUT_PARENT-RUN-ATTEMPT': '1',
  };
  const originalEnv = Object.fromEntries(Object.keys(env).map(key => [key, process.env[key]]));
  const originalExitCode = process.exitCode;
  Object.assign(process.env, env);
  process.exitCode = undefined;
  for (const filename of [env.GITHUB_OUTPUT, env.GITHUB_STATE, env.GITHUB_STEP_SUMMARY]) {
    fs.writeFileSync(filename, '');
  }
  const modules = ['../index', '../lib', '../cleanup', '../guard/index'].map(require.resolve);
  for (const filename of modules) delete require.cache[filename];

  const f = {
    now: Date.parse('2026-01-01T00:00:00Z'),
    runs: [], requests: [], events: [], errors: [], logs: [], sleeps: [], unexpected: [],
    parent: {id: 7, status: 'in_progress', run_attempt: 1, conclusion: null, head_sha: sourceSha}, parentJobs: [], source: sourceSha,
    workflowSha, workflowBlobs: {}, dispatchHeadSha: null, compare: null,
    onDispatch() {},
    onCancel(run) { f.finish(run, 'cancelled'); },
    onSleep() {},
    beforeRequest() {},
    finish(run, conclusion) {
      run.status = run.job.status = 'completed';
      run.conclusion = run.job.conclusion = conclusion;
      if (conclusion !== 'cancelled' && conclusion !== 'skipped') f.acquire(run);
      f.events.push(`completed:${run.id}:${conclusion}`);
    },
    acquire(run) {
      run.job.runner_id = 123;
      run.job.runner_name = 'fake-runner';
    },
    state() {
      const lines = fs.readFileSync(env.GITHUB_STATE, 'utf8').trim().split('\n');
      return lines[0] ? JSON.parse(lines.at(-1).slice('active='.length)) : null;
    },
    outputs() {
      return Object.fromEntries(fs.readFileSync(env.GITHUB_OUTPUT, 'utf8').trim().split('\n')
        .filter(Boolean).map(line => {
          const index = line.indexOf('=');
          return [line.slice(0, index), line.slice(index + 1)];
        }));
    },
    async run(entry = '../index') {
      await require(entry)().catch(require('../lib').fail);
      return process.exitCode ?? 0;
    },
  };
  t.after(() => {
    process.exitCode = originalExitCode;
    for (const [key, value] of Object.entries(originalEnv)) {
      if (value === undefined) delete process.env[key];
      else process.env[key] = value;
    }
    for (const filename of modules) delete require.cache[filename];
    fs.rmSync(directory, {recursive: true, force: true});
    assert.deepEqual(f.unexpected, [], 'No unexpected API calls');
  });
  t.mock.method(console, 'log', message => f.logs.push(message));
  t.mock.method(console, 'error', message => f.errors.push(message));
  t.mock.method(Date, 'now', () => f.now);
  // Mock only the imported sleep, leaving node:test's real timeout active.
  t.mock.method(timers, 'setTimeout', async milliseconds => {
    f.sleeps.push(milliseconds);
    f.now += milliseconds;
    await f.onSleep(milliseconds);
  });
  t.mock.method(globalThis, 'fetch', async (url, options) => {
    const parsed = new URL(url);
    const prefix = '/repos/example/consumer';
    const route = parsed.pathname.slice(prefix.length);
    const request = {route, url: parsed, at: f.now, ...options};
    f.requests.push(request);
    if (parsed.origin !== env.GITHUB_API_URL || !parsed.pathname.startsWith(`${prefix}/`)) {
      f.unexpected.push(url);
      throw new Error('Network access is forbidden in these tests');
    }
    const override = f.beforeRequest(request);
    if (override) return override;
    const json = body => new Response(JSON.stringify(body), {status: 200});
    if (options.method === 'GET' && route === '/commits/main') return json({sha: f.workflowSha});
    if (options.method === 'GET' && route === '/contents/.github/workflows/runner-worker.yml') {
      const ref = parsed.searchParams.get('ref');
      return json({type: 'file', sha: f.workflowBlobs[ref] ?? workflowBlobSha});
    }
    const compareMatch = options.method === 'GET' && route.match(/^\/compare\/([a-f0-9]{40})\.\.\.([a-f0-9]{40})$/);
    if (compareMatch) {
      assert.equal(parsed.searchParams.get('per_page'), '1', 'compare requests must bound commit payload size');
      const [, base, head] = compareMatch;
      return f.compare ? f.compare(base, head) : json({status: 'ahead', merge_base_commit: {sha: base}});
    }
    if (options.method === 'GET' && route === `/commits/${encodeURIComponent(process.env['INPUT_SOURCE-REF'])}`) {
      return json({sha: f.source});
    }
    if (options.method === 'GET' && route === '/actions/runs/7') return json(f.parent);
    if (options.method === 'GET' && route === `/actions/runs/7/attempts/${f.parent.run_attempt}/jobs`) {
      if (typeof f.parentJobs === 'function') return f.parentJobs(parsed);
      const offset = (Number(parsed.searchParams.get('page') ?? 1) - 1) * 100;
      return json({total_count: f.parentJobs.length, jobs: f.parentJobs.slice(offset, offset + 100)});
    }
    if (options.method === 'POST' && route === '/actions/workflows/runner-worker.yml/dispatches') {
      // Catch duplicate/overlapping dispatch even if a scenario otherwise ends successfully.
      if (f.runs.some(run => run.status !== 'completed')) {
        f.unexpected.push('dispatch before previous run completed');
      }
      const payload = JSON.parse(options.body);
      const run = {
        id: 100 + f.runs.length, status: 'queued', conclusion: null,
        run_attempt: 1, event: 'workflow_dispatch', head_sha: f.dispatchHeadSha ?? f.workflowSha,
        display_title: payload.inputs['request-id'], payload,
        job: {
          id: 1000 + f.runs.length,
          html_url: `${env.GITHUB_SERVER_URL}/${env.GITHUB_REPOSITORY}/actions/runs/${100 + f.runs.length}/job/${1000 + f.runs.length}`,
          name: 'worker', status: 'queued', conclusion: null,
          runner_id: 0, runner_name: '', steps: [],
          started_at: new Date(f.now).toISOString(),
          labels: [JSON.parse(payload.inputs.runner).labels],
        },
      };
      f.runs.push(run);
      f.events.push(`dispatch:${run.id}`);
      await f.onDispatch(run);
      return json({workflow_run_id: run.id});
    }
    if (options.method === 'GET' && route === '/actions/workflows/runner-worker.yml/runs') {
      return json({total_count: f.runs.length, workflow_runs: f.runs});
    }
    const match = route.match(/^\/actions\/runs\/(\d+)(\/cancel|\/attempts\/1\/jobs)?$/);
    const run = match && f.runs.find(item => item.id === Number(match[1]));
    if (run && options.method === 'GET' && !match[2]) return json(run);
    if (run && options.method === 'GET' && match[2] === '/attempts/1/jobs') {
      return json({total_count: 1, jobs: [run.job]});
    }
    if (run && options.method === 'POST' && match[2] === '/cancel') {
      f.events.push(`cancel:${run.id}`);
      await f.onCancel(run);
      return new Response(null, {status: 202});
    }
    f.unexpected.push(`${options.method} ${route}`);
    throw new Error(`Unexpected API call: ${options.method} ${route}`);
  });
  return f;
}

test('primary success forwards immutable inputs and reports the selected run', {timeout: 5000}, async t => {
  const f = fixture(t);
  f.onDispatch = run => f.finish(run, 'success');
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
  assert.ok(!f.requests.some(request => request.route === parentJobsPath));
  assert.equal(f.runs[0].payload.ref, 'main');
  assert.equal(f.runs[0].payload.inputs['source-sha'], sourceSha);
  assert.equal(f.runs[0].payload.inputs['parent-run-id'], '7');
  assert.equal(f.runs[0].payload.inputs['parent-run-attempt'], '1');
  assert.deepEqual(JSON.parse(f.runs[0].payload.inputs.workload), {artifactRunId: 42, artifactName: 'build'});
  assert.equal(f.outputs()['run-id'], '100');
  assert.equal(f.outputs().attempts, '1');
  assert.deepEqual(JSON.parse(f.outputs().runner), gpuRunners[0]);
  assert.equal(f.state(), null);
  assert.equal(f.errors.length, 0);
  const url = 'https://example.invalid/example/consumer/actions/runs/100';
  assert.equal(f.logs.at(-1), `View worker job logs here: ${url}/job/1000`);
  const summary = fs.readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8');
  assert.ok(summary.includes(`[View worker job logs here](${url}/job/1000)`));
  assert.ok(summary.includes(`[Worker artifacts](${url})`));
});

for (const [family, runners] of [['GPU', gpuRunners], ['CPU', cpuRunners]]) {
  for (const [runConclusion, status, conclusion] of [
    ['success', 'queued', null], ['success', 'in_progress', null],
    ['success', 'completed', null], ['success', 'in_progress', 'success'],
    [null, 'completed', 'success'], [null, 'completed', null],
  ]) {
    test(`${family} reconciles run completed/${runConclusion} with worker ${status}/${conclusion}`, {timeout: 5000}, async t => {
      const f = fixture(t, runners);
      f.onDispatch = run => {
        f.finish(run, 'success');
        run.conclusion = runConclusion;
        Object.assign(run.job, {status, conclusion});
      };
      f.onSleep = milliseconds => {
        if (milliseconds === 5000) {
          f.runs[0].conclusion = 'success';
          Object.assign(f.runs[0].job, {status: 'completed', conclusion: 'success'});
        }
      };
      assert.equal(await f.run(), 0);
      assert.deepEqual(f.sleeps, [15000, 5000]);
      assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
      assert.match(f.logs.join('\n'), /Completion confirmation: child 100;.*next poll in 5s/);
      assert.equal(f.errors.length, 0);
      assert.equal(f.state(), null);
    });
  }
}

for (const [family, runners] of [['GPU', gpuRunners], ['CPU', cpuRunners]]) {
  for (const first of ['run', 'job']) {
    test(`${family} preserves non-overlapping success views: ${first} first`, {timeout: 5000}, async t => {
      const f = fixture(t, runners);
      f.onDispatch = run => {
        f.acquire(run);
        run.status = run.job.status = 'in_progress';
        Object.assign(first === 'run' ? run : run.job, {status: 'completed', conclusion: 'success'});
      };
      f.onSleep = milliseconds => {
        if (milliseconds !== 5000) return;
        const run = f.runs[0];
        Object.assign(first === 'run' ? run : run.job, {status: 'in_progress', conclusion: null});
        Object.assign(first === 'run' ? run.job : run, {status: 'completed', conclusion: 'success'});
      };
      assert.equal(await f.run(), 0);
      assert.deepEqual(f.sleeps, [15000, 5000]);
      assert.deepEqual(f.events, ['dispatch:100']);
      assert.equal(f.errors.length, 0);
      assert.equal(f.state(), null);
    });
  }
}

for (const [change, expected] of [
  ['run failed', /run completed\/failure/],
  ['worker cancelled', /worker completed\/cancelled/],
  ['parent cancelled', /Parent run is no longer active/],
  ['source changed', /Source ref changed/],
  ['attempt changed', /identity mismatch/],
  ['label changed', /selected runner label/],
  ['missing conclusion', /non-success or invalid completion state/],
]) {
  test(`retained success cannot hide ${change}`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onDispatch = run => {
      f.finish(run, 'success');
      (change === 'worker cancelled' ? run : run.job).conclusion = null;
    };
    f.onSleep = milliseconds => {
      if (milliseconds !== 5000) return;
      const run = f.runs[0];
      Object.assign(run, {status: 'in_progress', conclusion: null});
      run.job.conclusion = 'success';
      if (change === 'run failed') Object.assign(run, {status: 'completed', conclusion: 'failure'});
      if (change === 'worker cancelled') {
        Object.assign(run, {status: 'completed', conclusion: 'success'});
        run.job.conclusion = 'cancelled';
      }
      if (change === 'parent cancelled') Object.assign(f.parent, {status: 'completed', conclusion: 'cancelled'});
      if (change === 'source changed') f.source = 'c'.repeat(40);
      if (change === 'attempt changed') run.run_attempt = 2;
      if (change === 'label changed') run.job.labels = ['unapproved'];
      if (change === 'missing conclusion') delete run.conclusion;
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, 1);
    assert.match(f.errors[0], expected);
    assert.match(f.errors[0], /no workload retry/);
  });
}

for (const [minutes, limit] of [[1, 60000], [5, 120000]]) {
  test(`completion visibility expires within ${limit / 1000}s without redispatch`, {timeout: 5000}, async t => {
    const f = fixture(t);
    process.env['INPUT_EXECUTION-TIMEOUT-MINUTES'] = String(minutes);
    f.onDispatch = run => {
      f.finish(run, 'success');
      run.job.conclusion = null;
    };
    const start = f.now;
    assert.equal(await f.run(), 1);
    assert.equal(f.now - start, 15000 + limit);
    assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
    assert.match(f.errors.join('\n'), /run completed\/success; worker completed\/null/);
    assert.match(f.errors.join('\n'), /confirmation timed out.*no workload retry/);
    assert.match(fs.readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8'), /completion confirmation failed/);
    assert.equal(f.state(), null);
  });
}

for (const [status, conclusion] of [
  ['completed', 'failure'], ['completed', 'cancelled'], ['completed', 'skipped'],
  ['in_progress', undefined], ['completed', ''], ['waiting', null],
]) {
  test(`completion rejects worker ${status}/${conclusion} without grace`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onDispatch = run => {
      f.finish(run, 'success');
      Object.assign(run.job, {status, conclusion});
    };
    assert.equal(await f.run(), 1);
    assert.deepEqual(f.sleeps, [15000]);
    assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
    assert.ok(f.errors[0].includes(`worker ${status}/${conclusion}`));
    assert.match(f.errors[0], /non-success or invalid completion state/);
  });
}

test('completion wait uses only the remaining execution budget', {timeout: 5000}, async t => {
  const f = fixture(t);
  process.env['INPUT_EXECUTION-TIMEOUT-MINUTES'] = '2';
  f.onDispatch = run => {
    f.acquire(run);
    run.status = run.job.status = 'in_progress';
  };
  f.onSleep = milliseconds => {
    if (milliseconds === 60000) {
      f.finish(f.runs[0], 'success');
      f.runs[0].job.conclusion = null;
    }
  };
  const start = f.now;
  assert.equal(await f.run(), 1);
  assert.equal(f.now - start, 135000);
  assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
  assert.match(f.errors[0], /elapsed 60s\/60s.*confirmation timed out/);
});

test('completion never infers execution from workflow success alone', {timeout: 5000}, async t => {
  const f = fixture(t);
  f.onDispatch = run => { run.status = 'completed'; run.conclusion = 'success'; };
  assert.equal(await f.run(), 1);
  assert.deepEqual(f.events, ['dispatch:100']);
  assert.match(f.errors[0], /worker queued\/null.*confirmation timed out.*no workload retry/);
  assert.ok(f.logs.every(line => !line.includes('runner acquired')));
});

test('even matching successful results require execution evidence', {timeout: 5000}, async t => {
  const f = fixture(t);
  f.onDispatch = run => {
    run.status = run.job.status = 'completed';
    run.conclusion = run.job.conclusion = 'success';
  };
  assert.equal(await f.run(), 1);
  assert.deepEqual(f.sleeps, [15000]);
  assert.deepEqual(f.events, ['dispatch:100']);
  assert.match(f.errors[0], /worker completed\/success; no workload retry/);
});

for (const policy of ['current', 'pinned-after-start']) {
  test(`fast worker reveals execution only during completion reconciliation: ${policy}`, {timeout: 5000}, async t => {
    const f = fixture(t);
    process.env['INPUT_SOURCE-POLICY'] = policy;
    f.onDispatch = run => { run.status = 'completed'; run.conclusion = 'success'; };
    f.onSleep = milliseconds => {
      if (milliseconds !== 5000) return;
      f.finish(f.runs[0], 'success');
      if (policy === 'pinned-after-start') f.source = 'c'.repeat(40);
    };
    assert.equal(await f.run(), 0);
    assert.deepEqual(f.sleeps, [15000, 5000]);
    assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
    assert.equal(f.logs.filter(line => line.includes('runner acquired')).length, 1);
  });
}

test('pre-cancel allocation evidence survives a subsequent stale queued view', {timeout: 5000}, async t => {
  const f = fixture(t);
  process.env['INPUT_EXECUTION-TIMEOUT-MINUTES'] = '5';
  let jobReads = 0;
  f.beforeRequest = request => {
    if (request.route.endsWith('/jobs') && ++jobReads === 3) {
      return Response.json({total_count: 1, jobs: [
        {...f.runs[0].job, status: 'in_progress', runner_id: 123, runner_name: 'fake-runner'},
      ]});
    }
  };
  f.onSleep = milliseconds => {
    if (milliseconds === 60000 && jobReads >= 4) f.finish(f.runs[0], 'success');
  };
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
  assert.equal(f.logs.filter(line => line.includes('runner acquired')).length, 1);
});

for (const conclusion of ['success', null, 'failure', 'cancelled']) {
  test(`pre-cancel completed/${conclusion} is not discarded by a stale queued view`, {timeout: 5000}, async t => {
    const f = fixture(t);
    let runReads = 0;
    f.beforeRequest = request => {
      if (request.route === '/actions/runs/100' && request.method === 'GET' && ++runReads === 3) {
        return Response.json({...f.runs[0], status: 'completed', conclusion});
      }
    };
    f.onDispatch = run => {
      if (run.id !== 100) f.finish(run, 'success');
    };
    f.onSleep = milliseconds => {
      if (milliseconds === 5000) f.finish(f.runs[0], 'success');
    };
    const successful = conclusion === 'success' || conclusion === null;
    assert.equal(await f.run(), successful ? 0 : 1);
    assert.equal(f.runs.length, 1, 'Known completion must never trigger another candidate');
    if (successful) {
      assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
      assert.equal(f.errors.length, 0);
    } else {
      assert.match(f.errors[0], new RegExp(`Worker 100: ${conclusion};.*no workload retry`));
    }
  });
}

for (const conclusion of ['success', null, 'failure', 'cancelled']) {
  test(`pre-cancel worker completed/${conclusion} enters completion handling`, {timeout: 5000}, async t => {
    const f = fixture(t);
    let jobReads = 0;
    f.beforeRequest = request => {
      if (request.route.endsWith('/jobs') && ++jobReads === 3) {
        return Response.json({total_count: 1, jobs: [{...f.runs[0].job, status: 'completed', conclusion}]});
      }
    };
    f.onSleep = milliseconds => {
      if (milliseconds === 5000) f.finish(f.runs[0], 'success');
    };
    const successful = conclusion === 'success' || conclusion === null;
    assert.equal(await f.run(), successful ? 0 : 1);
    assert.equal(f.runs.length, 1);
    if (successful) {
      assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
    } else {
      assert.match(f.errors[0], new RegExp(`worker completed/${conclusion}.*no workload retry`));
    }
  });
}

for (const [change, expected] of [
  ['parent cancelled', /Parent run is no longer active/],
  ['source changed', /Source ref changed/],
  ['attempt changed', /identity mismatch/],
  ['label changed', /selected runner label/],
  ['worker failed', /worker completed\/failure/],
  ['run cancelled', /run completed\/cancelled/],
]) {
  test(`completion wait stops when ${change}`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onDispatch = run => { f.finish(run, 'success'); run.job.conclusion = null; };
    f.onSleep = milliseconds => {
      if (milliseconds !== 5000) return;
      if (change === 'parent cancelled') Object.assign(f.parent, {status: 'completed', conclusion: 'cancelled'});
      if (change === 'source changed') f.source = 'c'.repeat(40);
      if (change === 'attempt changed') f.runs[0].run_attempt = 2;
      if (change === 'label changed') f.runs[0].job.labels = ['unapproved'];
      if (change === 'worker failed') f.runs[0].job.conclusion = 'failure';
      if (change === 'run cancelled') f.runs[0].conclusion = 'cancelled';
    };
    assert.equal(await f.run(), 1);
    assert.deepEqual(f.sleeps, [15000, 5000]);
    assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
    assert.match(f.errors[0], expected);
    assert.match(f.errors[0], /completion confirmation failed.*no workload retry/);
  });
}

test('pinned trusted worker can finish reconciliation after its source advances', {timeout: 5000}, async t => {
  const f = fixture(t, cpuRunners);
  process.env['INPUT_SOURCE-POLICY'] = 'pinned-after-start';
  f.onDispatch = run => { f.finish(run, 'success'); run.job.conclusion = null; };
  f.onSleep = milliseconds => {
    if (milliseconds === 5000) {
      f.source = 'c'.repeat(40);
      f.runs[0].job.conclusion = 'success';
    }
  };
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
});

test('completion observation changes do not renew the deadline', {timeout: 5000}, async t => {
  const f = fixture(t);
  process.env['INPUT_EXECUTION-TIMEOUT-MINUTES'] = '5';
  f.onDispatch = run => { f.finish(run, 'success'); run.job.conclusion = null; };
  let polls = 0;
  f.onSleep = milliseconds => {
    if (milliseconds !== 5000) return;
    Object.assign(f.runs[0], ++polls % 2 ? {status: 'in_progress', conclusion: null} :
      {status: 'completed', conclusion: 'success'});
  };
  const start = f.now;
  assert.equal(await f.run(), 1);
  assert.equal(f.now - start, 135000);
  assert.equal(f.runs.length, 1);
  assert.match(f.errors[0], /confirmation timed out/);
});

for (const route of ['/actions/runs/7', parentJobsPath, '/commits/refs%2Fpull%2F1%2Fmerge',
  '/actions/runs/100', '/actions/runs/100/attempts/1/jobs']) {
  for (const delay of ['retry-after', 'late response']) {
    test(`completion deadline covers ${delay} from ${route}`, {timeout: 5000}, async t => {
      const f = fixture(t);
      process.env['INPUT_EXECUTION-TIMEOUT-MINUTES'] = '5';
      if (route === parentJobsPath) {
        f.parent.status = 'queued';
        f.parentJobs = [activeParentJob];
      }
      const start = f.now + 15000;
      f.onDispatch = run => { f.finish(run, 'success'); run.job.conclusion = null; };
      let delayed = 0;
      f.beforeRequest = request => {
        if (request.route !== route || f.now - start < 115000 || delayed) return;
        delayed++;
        if (delay === 'retry-after') return new Response('{}', {status: 429, headers: {'retry-after': '60'}});
        f.now += 6000;
        if (route === parentJobsPath) return Response.json({total_count: 1, jobs: f.parentJobs});
        return Response.json(route.endsWith('/jobs') ? {total_count: 1, jobs: [f.runs[0].job]} :
          route.includes('/commits/') ? {sha: f.source} : route === '/actions/runs/7' ? f.parent : f.runs[0]);
      };
      assert.equal(await f.run(), 1);
      assert.equal(f.now - start, delay === 'retry-after' ? 115000 : 121000);
      assert.equal(delayed, 1);
      assert.equal(f.runs.length, 1);
      assert.match(f.errors[0], /completion confirmation failed.*request deadline exhausted.*no workload retry/);
    });
  }
}

for (const status of [403, 404, 503]) {
  test(`completion reports HTTP ${status} without redispatch`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onDispatch = run => { f.finish(run, 'success'); run.job.conclusion = null; };
    f.beforeRequest = request => {
      if (request.route.endsWith('/jobs') && f.sleeps.includes(5000)) return new Response('{}', {status});
    };
    assert.equal(await f.run(), 1);
    assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
    assert.match(f.errors[0], new RegExp(`completion confirmation failed.*HTTP ${status}.*no workload retry`));
  });
}

for (const entry of ['../index', '../guard/index']) {
  const caller = entry === '../index' ? 'coordinator' : 'worker guard';
  for (const status of ['queued', 'requested', 'pending', 'waiting']) {
    test(`${caller} accepts parent ${status} with a running job in this attempt`, {timeout: 5000}, async t => {
      const f = fixture(t);
      if (entry === '../guard/index') process.env.GITHUB_RUN_ID = '100';
      f.parent.status = status;
      f.parentJobs = [{...activeParentJob, id: 70, status}, activeParentJob];
      f.onDispatch = run => f.finish(run, 'success');
      assert.equal(await f.run(entry), 0);
      assert.deepEqual(f.sleeps, entry === '../index' ? [15000] : []);
      assert.equal(f.requests.filter(r => r.route === parentJobsPath).length, entry === '../index' ? 3 : 1);
      assert.equal(f.runs.length, entry === '../index' ? 1 : 0);
    });
  }

  for (const status of ['queued', 'requested', 'pending', 'waiting', 'HTTP 404']) {
    test(`${caller} waits for initial parent ${status}`, {timeout: 5000}, async t => {
      const f = fixture(t);
      if (entry === '../guard/index') process.env.GITHUB_RUN_ID = '100';
      const started = f.now;
      let parentReads = 0;
      f.beforeRequest = request => {
        if (request.route !== '/actions/runs/7' || ++parentReads > 2) return;
        return status === 'HTTP 404' ? new Response('', {status: 404}) :
          Response.json({...f.parent, status});
      };
      f.onDispatch = run => {
        assert.equal(parentReads, 3, 'No dispatch before parent confirmation');
        assert.equal(f.now - started, 10000);
        f.finish(run, 'success');
      };
      assert.equal(await f.run(entry), 0);
      assert.equal(f.runs.length, entry === '../index' ? 1 : 0);
      assert.deepEqual(f.sleeps, entry === '../index' ? [5000, 5000, 15000] : [5000, 5000]);
      assert.match(f.logs.join('\n'), /Parent 7: startup visibility 0s\/120s; expected/);
      assert.match(f.logs.join('\n'), /"id":7,"run_attempt":1,"status":"in_progress"/);
      assert.ok(f.logs.some(line => line.includes(status === 'HTTP 404' ? 'HTTP 404' : `"status":"${status}"`)));
      assert.match(f.logs.join('\n'), /active at the expected attempt after 10s/);
      assert.equal(f.errors.length, 0);
    });
  }

  for (const status of ['queued', 'waiting', 'HTTP 404']) {
    test(`${caller} bounds persistent initial parent ${status}`, {timeout: 5000}, async t => {
      const f = fixture(t);
      if (entry === '../guard/index') process.env.GITHUB_RUN_ID = '100';
      const started = f.now;
      f.beforeRequest = request => {
        if (request.route !== '/actions/runs/7') return;
        return status === 'HTTP 404' ? new Response('', {status: 404}) :
          Response.json({...f.parent, status});
      };
      assert.equal(await f.run(entry), 1);
      assert.equal(f.now - started, 120000);
      assert.equal(f.requests.filter(request => request.route === '/actions/runs/7').length, 25);
      assert.ok(f.requests.every(request => request.method === 'GET'));
      assert.equal(f.runs.length, 0);
      assert.match(f.errors.join('\n'), /startup visibility 120s\/120s; expected/);
      assert.match(f.errors.join('\n'), /confirmation timed out; no dispatch or workload allowed/);
      assert.ok(f.errors[0].includes(status === 'HTTP 404' ? 'HTTP 404' : `"status":"${status}"`));
      assert.equal(f.state(), null);
    });
  }

  for (const [name, fields] of [
    ['completed', {status: 'completed', conclusion: 'success'}],
    ['cancelled', {status: 'completed', conclusion: 'cancelled'}],
    ['cancelling', {status: 'in_progress', conclusion: 'cancelled'}],
    ['different run', {id: 8}],
    ['different attempt', {run_attempt: 2}],
    ['missing attempt', {run_attempt: undefined}],
    ['missing run', {id: undefined}],
    ['missing conclusion', {conclusion: undefined}],
    ['waiting on another attempt', {status: 'waiting', run_attempt: 2}],
    ['waiting without a conclusion field', {status: 'waiting', conclusion: undefined}],
    ['pending cancellation', {status: 'pending', conclusion: 'cancelled'}],
    ['unknown status', {status: 'unknown'}],
  ]) {
    test(`${caller} immediately rejects ${name} parent`, {timeout: 5000}, async t => {
      const f = fixture(t);
      if (entry === '../guard/index') process.env.GITHUB_RUN_ID = '100';
      Object.assign(f.parent, fields);
      f.parentJobs = [activeParentJob];
      assert.equal(await f.run(entry), 1);
      assert.deepEqual(f.sleeps, []);
      assert.equal(f.runs.length, 0);
      assert.equal(f.requests.filter(request => request.route === '/actions/runs/7').length, 1);
      assert.ok(!f.requests.some(request => request.route.endsWith('/jobs')));
      assert.match(f.errors.join('\n'), /Parent run is no longer active.*expected .*actual/);
      for (const [field, value] of Object.entries(fields)) {
        const observed = field === 'conclusion' && value === undefined ? '<missing>' : value ?? null;
        assert.ok(f.errors[0].includes(`"${field}":${JSON.stringify(observed)}`));
      }
    });
  }

  test(`${caller} stops if parent is cancelled during startup grace`, {timeout: 5000}, async t => {
    const f = fixture(t);
    if (entry === '../guard/index') process.env.GITHUB_RUN_ID = '100';
    f.parent.status = 'queued';
    f.onSleep = () => { Object.assign(f.parent, {status: 'completed', conclusion: 'cancelled'}); };
    assert.equal(await f.run(entry), 1);
    assert.deepEqual(f.sleeps, [5000]);
    assert.equal(f.runs.length, 0);
    assert.match(f.errors.join('\n'), /"status":"completed","conclusion":"cancelled"/);
  });

  test(`${caller} does not treat HTTP 403 as startup visibility`, {timeout: 5000}, async t => {
    const f = fixture(t);
    if (entry === '../guard/index') process.env.GITHUB_RUN_ID = '100';
    f.beforeRequest = request => {
      if (request.route === '/actions/runs/7') return new Response('', {status: 403});
    };
    assert.equal(await f.run(entry), 1);
    assert.deepEqual(f.sleeps, []);
    assert.equal(f.runs.length, 0);
    assert.match(f.errors.join('\n'), /HTTP 403 after 1 attempt/);
  });
}

test('parent proof uses the current rerun and stops on the first matching page', async t => {
  const f = fixture(t);
  process.env.GITHUB_RUN_ATTEMPT = '3';
  Object.assign(f.parent, {status: 'queued', run_attempt: 3});
  f.parentJobs = Array.from({length: 201}, (_, id) =>
    ({...activeParentJob, id, run_attempt: 3, status: id === 100 ? 'in_progress' : 'queued'}));
  f.onDispatch = run => {
    f.parent.status = 'in_progress';
    f.finish(run, 'success');
  };
  assert.equal(await f.run(), 0);
  const reads = f.requests.filter(r => r.route.startsWith('/actions/runs/7/attempts/'));
  assert.deepEqual(reads.map(r => [r.route, r.url.searchParams.get('per_page'), r.url.searchParams.get('page')]), [
    ['/actions/runs/7/attempts/3/jobs', '100', null], ['/actions/runs/7/attempts/3/jobs', '100', '2'],
  ]);
  assert.equal(f.runs[0].payload.inputs['parent-run-attempt'], '3');
});

test('guard recovers from parent jobs 404 and empty pages on the last usable startup poll', async t => {
  const f = fixture(t);
  process.env.GITHUB_RUN_ID = '100';
  f.parent.status = 'pending';
  const start = f.now;
  let reads = 0;
  f.beforeRequest = ({route}) => {
    f.now += 100;
    if (route !== parentJobsPath) return;
    if (++reads === 1) return new Response('', {status: 404});
    if (reads === 24) f.parentJobs = [activeParentJob];
  };
  assert.equal(await f.run('../guard/index'), 0);
  assert.equal(reads, 24);
  assert.equal(f.now - start, 119900);
  assert.equal(f.requests.filter(r => r.route.startsWith('/commits/')).length, 1);
  assert.match(f.logs.join('\n'), /attempts\/1\/jobs.*HTTP 404/);
});

test('no other attempt, malformed or inactive parent job can authorize dispatch', async t => {
  const f = fixture(t);
  f.parent.status = 'waiting';
  f.parentJobs = [
    {run_id: 8}, {run_attempt: 2}, {run_attempt: undefined}, {run_id: '7'},
    {conclusion: undefined}, {conclusion: 'cancelled'}, {status: 'unknown'},
    {status: 'queued'}, {status: 'completed', conclusion: 'success'},
  ].map(fields => ({...activeParentJob, ...fields}));
  const start = f.now;
  assert.equal(await f.run(), 1);
  assert.equal(f.now - start, 120000);
  assert.equal(f.runs.length, 0);
  assert.match(f.errors[0], /"status":"waiting".*no in_progress job.*confirmation timed out/);
});

for (const [reason, fault, expected] of [
  ['HTTP 403', new Response(null, {status: 403}), /HTTP 403/],
  ['missing jobs', Response.json({total_count: 1, jobs: null}), /invalid.*jobs/i],
  ['missing count', Response.json({jobs: [activeParentJob]}), /invalid.*jobs/i],
]) {
  test(`parent jobs error (${reason}) stops startup immediately`, async t => {
    const f = fixture(t);
    f.parent.status = 'requested';
    f.beforeRequest = ({route}) => route === parentJobsPath ? fault : undefined;
    assert.equal(await f.run(), 1);
    assert.deepEqual(f.sleeps, []);
    assert.equal(f.runs.length, 0);
    assert.match(f.errors[0], expected);
  });
}

test('later parent jobs pages cannot extend the startup deadline', async t => {
  const f = fixture(t);
  f.parent.status = 'pending';
  f.parentJobs = Array.from({length: 101}, (_, id) =>
    ({...activeParentJob, id, status: id === 100 ? 'in_progress' : 'waiting'}));
  const start = f.now;
  f.beforeRequest = ({route, url}) => {
    if (route !== parentJobsPath) return;
    if (f.now - start < 115000) return new Response('', {status: 404});
    if (url.searchParams.get('page') === '2') f.now += 6000;
  };
  assert.equal(await f.run(), 1);
  assert.equal(f.now - start, 121000);
  assert.equal(f.runs.length, 0);
  assert.match(f.errors[0], /attempts\/1\/jobs.*page=2.*request deadline exhausted/);
});

for (const status of ['queued', 'requested', 'pending', 'waiting']) {
  test(`confirmed parent returns to ${status} while the allocated worker runs`, async t => {
    const f = fixture(t);
    process.env['INPUT_EXECUTION-TIMEOUT-MINUTES'] = '5';
    f.onDispatch = run => { run.status = run.job.status = 'in_progress'; };
    f.onSleep = ms => {
      if (ms !== 60000) return;
      if (f.parent.status === status) f.finish(f.runs[0], 'success');
      f.parent.status = status;
      f.parentJobs = [activeParentJob];
    };
    assert.equal(await f.run(), 0);
    assert.deepEqual(f.sleeps, [15000, 60000, 60000]);
    assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
  });
}

for (const status of ['queued', 'requested', 'pending', 'waiting', 'HTTP 404', 'jobs 404']) {
  test(`confirmed parent ${status} stops without renewed startup grace`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onDispatch = run => { run.status = run.job.status = 'in_progress'; };
    f.onSleep = ms => {
      if (ms !== 60000) return;
      f.parent.status = status.endsWith('404') ? 'waiting' : status;
      f.parentJobs = [{...activeParentJob, status: 'completed', conclusion: 'success'}];
      f.beforeRequest = ({route}) => {
        if ((status === 'HTTP 404' && route === '/actions/runs/7') ||
            (status === 'jobs 404' && route === parentJobsPath)) return new Response('', {status: 404});
      };
    };
    assert.equal(await f.run(), 1);
    assert.deepEqual(f.sleeps, [15000, 60000]);
    assert.match(f.errors[0], status.endsWith('404') ? /HTTP 404/ : /no in_progress job/);
    assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
    assert.ok(f.logs.every(line => !line.includes('startup visibility')));
    assert.equal(f.state(), null);
  });
}

test('fallback candidates do not renew parent startup grace', {timeout: 5000}, async t => {
  const f = fixture(t);
  f.onCancel = run => {
    f.finish(run, 'cancelled');
    f.parent.status = 'queued';
  };
  assert.equal(await f.run(), 1);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
  assert.match(f.errors.join('\n'), /Parent run is no longer active.*"status":"queued"/);
  assert.ok(f.logs.every(line => !line.includes('startup visibility')));
  assert.equal(f.state(), null);
});

for (const delay of ['retry-after', 'late response']) {
  test(`parent startup deadline includes ${delay}`, {timeout: 5000}, async t => {
    const f = fixture(t);
    const started = f.now;
    let delayedReads = 0;
    f.beforeRequest = request => {
      if (request.route !== '/actions/runs/7') return;
      if (f.now - started < 115000) return Response.json({...f.parent, status: 'queued'});
      delayedReads++;
      if (delay === 'retry-after') {
        return new Response('', {status: 429, headers: {'retry-after': '60'}});
      }
      f.now += 6000;
      return Response.json(f.parent);
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.now - started, delay === 'retry-after' ? 115000 : 121000);
    assert.equal(delayedReads, 1);
    assert.equal(f.runs.length, 0);
    assert.match(f.errors.join('\n'), /Parent 7: active check failed.*expected.*last observation/);
    assert.match(f.errors.join('\n'), /GitHub GET .*\/actions\/runs\/7: request deadline exhausted/);
    assert.ok(f.sleeps.every(wait => wait === 5000));
  });
}

for (const entry of ['../index', '../guard/index']) {
  const caller = entry === '../index' ? 'coordinator' : 'worker guard';
  test(`${caller} corroborates pending parent against parent head_sha distinct from source-sha`, {timeout: 5000}, async t => {
    const f = fixture(t);
    if (entry === '../guard/index') process.env.GITHUB_RUN_ID = '100';
    const parentHeadSha = 'e'.repeat(40);
    f.parent.status = 'pending';
    f.parent.head_sha = parentHeadSha;
    f.parentJobs = [
      {...activeParentJob, id: 701, status: 'completed', conclusion: 'success', head_sha: parentHeadSha},
      {...activeParentJob, id: 702, status: 'pending', conclusion: null, head_sha: parentHeadSha},
      {...activeParentJob, id: 703, status: 'in_progress', conclusion: null, head_sha: parentHeadSha},
    ];
    f.onDispatch = run => f.finish(run, 'success');
    assert.equal(await f.run(entry), 0);
    assert.deepEqual(f.sleeps, entry === '../index' ? [15000] : []);
    assert.equal(f.runs.length, entry === '../index' ? 1 : 0);
    assert.ok(f.logs.some(line => line.includes('Parent 7: active via attempt 1 job 703 after 0s')));
    assert.equal(f.errors.length, 0);
  });

  for (const [name, setup] of [
    ['wrong head_sha', f => { f.parentJobs = [{...activeParentJob, head_sha: 'f'.repeat(40)}]; }],
    ['missing parent head_sha', f => { delete f.parent.head_sha; f.parentJobs = [activeParentJob]; }],
    ['completed skipped job', f => { f.parentJobs = [{...activeParentJob, status: 'completed', conclusion: 'skipped'}]; }],
    ['missing job id', f => { const job = {...activeParentJob}; delete job.id; f.parentJobs = [job]; }],
    ['zero job id', f => { f.parentJobs = [{...activeParentJob, id: 0}]; }],
    ['negative job id', f => { f.parentJobs = [{...activeParentJob, id: -7}]; }],
    ['string job id', f => { f.parentJobs = [{...activeParentJob, id: '701'}]; }],
  ]) {
    test(`${caller} rejects pending parent corroboration with ${name}`, {timeout: 5000}, async t => {
      const f = fixture(t);
      if (entry === '../guard/index') process.env.GITHUB_RUN_ID = '100';
      f.parent.status = 'pending';
      setup(f);
      assert.equal(await f.run(entry), 1);
      assert.equal(f.runs.length, 0);
      assert.match(f.errors.join('\n'), /confirmation timed out; no dispatch or workload allowed/);
    });
  }

  test(`${caller} rejects impossible parent jobs total_count smaller than page length`, {timeout: 5000}, async t => {
    const f = fixture(t);
    if (entry === '../guard/index') process.env.GITHUB_RUN_ID = '100';
    f.parent.status = 'pending';
    f.parentJobs = () => Response.json({total_count: 0, jobs: [activeParentJob]});
    assert.equal(await f.run(entry), 1);
    assert.equal(f.runs.length, 0);
    assert.match(f.errors.join('\n'), /invalid attempt 1 jobs payload/);
  });
}

for (const status of ['queued', 'requested', 'pending', 'waiting']) {
  test(`confirmed parent ${status} stays active across polling, fallback and completion when a job is in_progress`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.parentJobs = [activeParentJob];
    let polls = 0;
    f.beforeRequest = request => {
      if (request.route === '/actions/runs/7' && f.runs.length) {
        polls++;
        return Response.json({...f.parent, status});
      }
    };
    f.onDispatch = run => {
      if (f.runs.length === 2) {
        f.finish(run, 'success');
        run.job.conclusion = null;
      }
    };
    f.onSleep = milliseconds => {
      if (milliseconds === 5000 && f.runs.length === 2) {
        f.runs[1].job.conclusion = 'success';
      }
    };
    assert.equal(await f.run(), 0);
    assert.ok(polls >= 3, 'exercised pending parent across steady-state poll, fallback and completion');
    assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled',
      'dispatch:101', 'completed:101:success']);
    assert.ok(f.logs.every(line => !line.includes('startup visibility')));
    assert.equal(f.errors.length, 0);
  });
}

for (const delay of ['retry-after', 'late response']) {
  test(`parent startup deadline includes parent jobs ${delay}`, {timeout: 5000}, async t => {
    const f = fixture(t);
    const started = f.now;
    let delayedReads = 0;
    f.parent.status = 'pending';
    f.parentJobs = () => {
      if (f.now - started < 115000) return Response.json({total_count: 0, jobs: []});
      delayedReads++;
      if (delay === 'retry-after') {
        return new Response('', {status: 429, headers: {'retry-after': '60'}});
      }
      f.now += 6000;
      return Response.json({total_count: 1, jobs: [activeParentJob]});
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.now - started, delay === 'retry-after' ? 115000 : 121000);
    assert.equal(delayedReads, 1);
    assert.equal(f.runs.length, 0);
    assert.match(f.errors.join('\n'), /Parent 7: active check failed.*request deadline exhausted/);
  });
}

test('parentActive sleep respects tighter requestDeadline than startupDeadline', {timeout: 5000}, async t => {
  const f = fixture(t);
  const lib = require('../lib');
  f.parent.status = 'pending';
  f.parentJobs = [];
  const started = f.now;
  const api = lib.client('test-token', 'org/repo');
  await assert.rejects(
    lib.parentActive(api, '7', '1', started + 120000, started + 12000),
    /confirmation timed out; no dispatch or workload allowed/,
  );
  assert.equal(f.now - started, 12000);
  assert.deepEqual(f.sleeps, [5000, 5000, 2000]);
});

test('child startup bounds parent job retry delays to the 120s metadata deadline', {timeout: 5000}, async t => {
  const f = fixture(t);
  let dispatchedAt;
  let parentJobRetries = 0;
  f.onDispatch = () => {
    dispatchedAt = f.now;
    f.parent.status = 'pending';
  };
  f.parentJobs = () => {
    parentJobRetries++;
    return new Response('', {status: 429, headers: {'retry-after': '60'}});
  };
  assert.equal(await f.run(), 1);
  assert.equal(parentJobRetries, 2);
  assert.equal(f.now - dispatchedAt, 75000);
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].conclusion, 'cancelled');
  assert.match(f.errors.join('\n'), /Parent 7: active check failed.*request deadline exhausted/);
  assert.doesNotMatch(f.errors.join('\n'), /Worker metadata did not become valid/);
});

test('child startup bounds pinned-after-start source check retry delays to the 120s metadata deadline', {timeout: 5000}, async t => {
  const f = fixture(t);
  process.env['INPUT_SOURCE-POLICY'] = 'pinned-after-start';
  let dispatchedAt;
  let commitRetries = 0;
  let childReadBeforeSourceRetry = false;
  f.onDispatch = run => {
    dispatchedAt = f.now;
    run.display_title = 'not-visible-yet';
  };
  f.beforeRequest = request => {
    if (dispatchedAt !== undefined && request.route === '/commits/refs%2Fpull%2F1%2Fmerge') {
      if (commitRetries === 0) {
        childReadBeforeSourceRetry = f.requests.some(
          seen => seen.at >= dispatchedAt && seen.route === '/actions/runs/100');
      }
      commitRetries++;
      return new Response('', {status: 429, headers: {'retry-after': '60'}});
    }
  };
  assert.equal(await f.run(), 1);
  assert.equal(childReadBeforeSourceRetry, true);
  assert.equal(commitRetries, 2);
  assert.equal(f.now - dispatchedAt, 75000);
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].conclusion, 'cancelled');
  assert.match(f.errors.join('\n'), /request deadline exhausted/);
});

for (const [label, mutate] of [
  ['queued worker with failure conclusion', run => { run.job.conclusion = 'failure'; }],
  ['queued worker with missing conclusion', run => { delete run.job.conclusion; }],
  ['queued run with cancelled conclusion', run => { run.conclusion = 'cancelled'; }],
  ['queued worker with failure conclusion and runner_id', run => {
    run.job.runner_id = 123;
    run.job.runner_name = 'runner-1';
    run.job.conclusion = 'failure';
  }],
]) {
  test(`queued child rejects ${label} without fallback`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onDispatch = run => mutate(run);
    f.onSleep = milliseconds => {
      if (milliseconds === 60000 && f.runs[0]) f.finish(f.runs[0], 'success');
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, 1);
    assert.match(f.errors.join('\n'), /non-completed state has unexpected conclusion.*no fallback/);
  });
}

for (const [label, mutate] of [
  ['pre-cancel queued worker with failure conclusion', run => { run.job.conclusion = 'failure'; }],
  ['pre-cancel queued run with missing conclusion', run => { delete run.conclusion; }],
  ['pre-cancel queued worker with failure conclusion and runner_id', run => {
    run.job.runner_id = 123;
    run.job.runner_name = 'runner-1';
    run.job.conclusion = 'failure';
  }],
]) {
  test(`pre-cancel snapshot rejects ${label} without fallback`, {timeout: 5000}, async t => {
    const f = fixture(t);
    let snapshots = 0;
    f.beforeRequest = request => {
      if (request.route === '/actions/runs/100' && f.runs.length === 1 && ++snapshots === 3) {
        mutate(f.runs[0]);
      }
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, 1);
    assert.match(f.errors.join('\n'), /non-completed state has unexpected conclusion.*no fallback/);
  });
}

for (const runStatus of ['pending', 'waiting', 'requested', 'unknown', null]) {
  test(`child run status ${String(runStatus)} with queued job fails closed without fallback on poll`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onDispatch = run => { run.status = runStatus; };
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, 1);
    assert.equal(f.runs[0].conclusion, 'cancelled');
    assert.match(f.errors.join('\n'), new RegExp(`Child state ${String(runStatus)}/queued is not a runner queue; no fallback`));
  });

  test(`child run status ${String(runStatus)} with queued job fails closed without fallback on pre-cancel snapshot`, {timeout: 5000}, async t => {
    const f = fixture(t);
    let snapshots = 0;
    f.beforeRequest = request => {
      if (request.route === '/actions/runs/100' && request.method === 'GET' && ++snapshots === 3) {
        f.runs[0].status = runStatus;
      }
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, 1);
    assert.equal(f.runs[0].conclusion, 'cancelled');
    assert.match(f.errors.join('\n'), /Child left the runner queue; no fallback/);
  });

  test(`child run status ${String(runStatus)} on cancel fresh GET fails closed without fallback`, {timeout: 5000}, async t => {
    const f = fixture(t);
    let runReads = 0;
    f.beforeRequest = request => {
      if (request.route === '/actions/runs/100' && request.method === 'GET' && ++runReads === 4) {
        return Response.json({...f.runs[0], status: runStatus, conclusion: null});
      }
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, 1);
    assert.equal(f.runs[0].conclusion, 'cancelled');
    assert.match(f.errors.join('\n'), /Queue cancellation observed a non-cancelled or invalid result; no fallback/);
  });
}

for (const transientStatus of ['in_progress', 'pending']) {
  test(`transient child run ${transientStatus}/null with queued job reconciles without cancelling or falling back`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onDispatch = run => { run.status = transientStatus; };
    f.onSleep = milliseconds => {
      if (milliseconds === 5000 && f.runs[0]) f.finish(f.runs[0], 'success');
    };
    assert.equal(await f.run(), 0);
    assert.equal(f.runs.length, 1);
    assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
    assert.ok(f.logs.some(line => line.includes(`run ${transientStatus}; worker queued; waiting for run/job status to align`)));
    assert.equal(f.errors.length, 0);
  });
}

test('pre-cancel snapshot seeing run in_progress/null with queued job reconciles instead of cancelling', {timeout: 5000}, async t => {
  const f = fixture(t);
  let snapshots = 0;
  f.beforeRequest = request => {
    if (request.route === '/actions/runs/100' && request.method === 'GET' && ++snapshots === 3) {
      f.runs[0].status = 'in_progress';
    }
  };
  f.onSleep = milliseconds => {
    if (milliseconds === 5000 && snapshots >= 3) f.finish(f.runs[0], 'success');
  };
  assert.equal(await f.run(), 0);
  assert.equal(f.runs.length, 1);
  assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
  assert.equal(f.errors.length, 0);
});

test('persistent child run in_progress/null with queued job expires after bounded 120s sync without fallback', {timeout: 5000}, async t => {
  const f = fixture(t);
  let dispatchedAt;
  f.onDispatch = run => {
    dispatchedAt = f.now;
    run.status = 'in_progress';
  };
  assert.equal(await f.run(), 1);
  assert.equal(f.now - dispatchedAt, 135000);
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].conclusion, 'cancelled');
  assert.match(f.errors.join('\n'), /Child state in_progress\/queued is not a runner queue; no fallback/);
});

test('late run/job sync poll reports the child state, not an inactive parent', async t => {
  const f = fixture(t);
  const started = f.now;
  f.onDispatch = run => { run.status = 'in_progress'; };
  f.onSleep = () => { if (f.now - started === 135000) f.now += 5; };
  assert.equal(await f.run(), 1);
  assert.match(f.errors[0], /Child 100:.*in_progress\/queued.*no fallback/);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
  assert.equal(f.now - started, 135005);
});

test('stale queued view after observing run in_progress never triggers fallback and expires at the non-renewed 120s sync deadline', {timeout: 5000}, async t => {
  const f = fixture(t);
  process.env['INPUT_QUEUE-TIMEOUT-MINUTES'] = '2';
  let dispatchedAt;
  f.onDispatch = run => {
    if (run.id === 100) dispatchedAt = f.now;
  };
  f.beforeRequest = request => {
    if (request.route === '/actions/runs/100' && request.method === 'GET' &&
        dispatchedAt !== undefined && f.runs[0].status !== 'completed') {
      const elapsed = f.now - dispatchedAt;
      f.runs[0].status = elapsed >= 75000 && elapsed < 165000 ? 'in_progress' : 'queued';
    }
  };
  assert.equal(await f.run(), 1);
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].conclusion, 'cancelled');
  // Sync clock started at t=75s and expired without renewal at t=195s (no fallback dispatch).
  assert.equal(f.now - dispatchedAt, 195000);
  assert.match(f.errors.join('\n'), /Child state queued\/queued is not a runner queue; no fallback/);
});

test('pre-cancel in_progress/queued split bounds parent job retry delays immediately to the 120s sync deadline', {timeout: 5000}, async t => {
  const f = fixture(t);
  let dispatchedAt;
  let snapshots = 0;
  let parentJobRetries = 0;
  f.onDispatch = run => { dispatchedAt = f.now; };
  f.beforeRequest = request => {
    if (request.route === '/actions/runs/100' && request.method === 'GET' && ++snapshots === 3) {
      f.runs[0].status = 'in_progress';
      f.parent.status = 'pending';
    }
  };
  f.parentJobs = () => {
    parentJobRetries++;
    f.now += 1000;
    return new Response('', {status: 429, headers: {'retry-after': '60'}});
  };
  assert.equal(await f.run(), 1);
  assert.equal(parentJobRetries, 2);
  // Pre-cancel split at t=75s -> syncDeadline=195s; retry #1 lands at t=136s, retry #2 (+60s=196s) exceeds 195s.
  assert.equal(f.now - dispatchedAt, 137000);
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].conclusion, 'cancelled');
  assert.match(f.errors.join('\n'), /Parent 7: active check failed.*request deadline exhausted/);
});

test('a pre-cancel split owns the deadline even on the first sync read', async t => {
  const f = fixture(t);
  let snapshots = 0;
  f.beforeRequest = request => {
    if (request.route === '/actions/runs/100' && ++snapshots === 3) f.runs[0].status = 'in_progress';
    if (snapshots === 3 && request.route === '/actions/runs/7') f.now += 120001;
  };
  assert.equal(await f.run(), 1);
  assert.match(f.errors[0], /Child 100:.*sync timed out.*in_progress\/queued.*no fallback/);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
});

for (const [label, mutate] of [
  ['run in_progress/success with job in_progress/null', run => {
    run.status = 'in_progress'; run.conclusion = 'success'; run.job.status = 'in_progress'; run.job.conclusion = null;
  }],
  ['run in_progress/null with job in_progress/success', run => {
    run.status = 'in_progress'; run.conclusion = null; run.job.status = 'in_progress'; run.job.conclusion = 'success';
  }],
]) {
  test(`early success conclusion (${label}) routes through bounded confirmCompletion`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onDispatch = run => {
      f.acquire(run);
      mutate(run);
    };
    f.onSleep = milliseconds => {
      if (milliseconds === 5000 && f.runs[0]) f.finish(f.runs[0], 'success');
    };
    assert.equal(await f.run(), 0);
    assert.equal(f.runs.length, 1);
    assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
    assert.equal(f.errors.length, 0);
  });
}

for (const [label, badConclusion] of [['empty string', ''], ['missing', undefined]]) {
  test(`queue cancellation rejects ${label} conclusion without fallback`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onCancel = run => {
      run.status = 'completed';
      run.conclusion = 'cancelled';
      run.job.status = 'completed';
      run.job.conclusion = badConclusion;
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, 1);
    assert.match(f.errors.join('\n'), /Queue cancellation ended with a non-cancelled result; no fallback/);
  });
}

const expectedDefaults = {
  'gpu-amd64': [
    {group: 'nv-gpu-amd64-rtxpro6000-1gpu', labels: 'linux-amd64-gpu-rtxpro6000-latest-1'},
    {group: 'nv-gpu-amd64-h100-1gpu', labels: 'linux-amd64-gpu-h100-latest-1'},
    {group: 'nv-gpu-amd64-h200-1gpu', labels: 'linux-amd64-gpu-h200-latest-1'},
    {group: 'nv-gpu-amd64-a100-1gpu', labels: 'linux-amd64-gpu-a100-latest-1'},
    {group: 'nv-gpu-amd64-l40g-1gpu', labels: 'linux-amd64-gpu-l40g-latest-1'},
    {group: 'nv-gpu-general', labels: 'linux-amd64-gpu-l4-latest-1'},
  ],
  'gpu-arm64': ['gb300', 'gh200', 'a100', 'l4'].map(gpu => ({
    group: `nv-gpu-arm64-${gpu}-1gpu`, labels: `linux-arm64-gpu-${gpu}-latest-1`,
  })),
  'gpu-amd64-2gpu': ['rtxpro6000', 'h100', 'h200'].map(gpu => ({
    group: `nv-gpu-amd64-${gpu}-2gpu`, labels: `linux-amd64-gpu-${gpu}-latest-2`,
  })),
  'gpu-arm64-2gpu': [
    {group: 'nv-gpu-arm64-l4-2gpu', labels: 'linux-arm64-gpu-l4-latest-2'},
  ],
  'cpu-amd64': [16, 8, 32].map(size => ({group: 'nv-cpu-general', labels: `linux-amd64-cpu${size}`})),
  'cpu-arm64': [16, 8, 32].map(size => ({group: 'nv-cpu-general', labels: `linux-arm64-cpu${size}`})),
};
const expectedExtendedDefaults = structuredClone(expectedDefaults);
for (const [profile, label] of Object.entries({
  'cpu-amd64': 'linux-amd64-cpu32',
  'cpu-arm64': 'linux-arm64-cpu32',
  'gpu-amd64': 'linux-amd64-gpu-rtxpro6000-latest-1',
  'gpu-amd64-2gpu': 'linux-amd64-gpu-rtxpro6000-latest-2',
})) {
  expectedExtendedDefaults[profile].push(expectedDefaults[profile].find(runner => runner.labels === label));
}
for (const [type, runners] of Object.entries(expectedDefaults)) {
  test(`${type} defaults exhaust in order without architecture or GPU-count downgrade`, {timeout: 5000}, async t => {
    const f = fixture(t);
    process.env['INPUT_RUNNER-TYPE'] = type;
    delete process.env.INPUT_RUNNERS;
    assert.equal(await f.run(), 1);
    assert.deepEqual(f.runs.map(run => JSON.parse(run.payload.inputs.runner)), runners);
    assert.ok(f.runs.every(run => run.conclusion === 'cancelled'));
    assert.equal(f.outputs().attempts, String(runners.length));
    assert.match(f.errors.join('\n'), /All runner candidates exhausted/);
    assert.ok(f.logs.some(line => line.startsWith(`Using shared defaults for ${type}:`)));
    assert.equal(f.state(), null);
  });
}

for (const type of ['cpu', 'gpu']) {
  test(`${type} selects the amd64 defaults`, {timeout: 5000}, async t => {
    const f = fixture(t);
    process.env['INPUT_RUNNER-TYPE'] = type;
    delete process.env.INPUT_RUNNERS;
    assert.equal(await f.run(), 1);
    assert.deepEqual(f.runs.map(run => JSON.parse(run.payload.inputs.runner)), expectedDefaults[`${type}-amd64`]);
    assert.equal(f.state(), null);
  });
}

for (const type of [undefined, '', ' \n\t', 'gpu-unknown', 'gpu-amd64-4gpu', 'toString']) {
  for (const override of [false, true]) {
    test(`reject runner-type ${JSON.stringify(type)} with override=${override} before dispatch`, {timeout: 5000}, async t => {
      const f = fixture(t);
      if (type === undefined) delete process.env['INPUT_RUNNER-TYPE'];
      else process.env['INPUT_RUNNER-TYPE'] = type;
      if (!override) delete process.env.INPUT_RUNNERS;
      assert.equal(await f.run(), 1);
      assert.equal(f.requests.length, 0);
      assert.match(f.errors.join('\n'), /runner-type/);
    });
  }
}

for (const type of ['cpu-amd64', 'gpu-arm64', 'gpu-amd64-2gpu']) {
  test(`reject single-GPU amd64 override for ${type}`, {timeout: 5000}, async t => {
    const f = fixture(t);
    process.env['INPUT_RUNNER-TYPE'] = type;
    assert.equal(await f.run(), 1);
    assert.equal(f.requests.length, 0);
    assert.match(f.errors.join('\n'), /runners must match runner-type/);
  });
}

test('explicit two-GPU override retains the requested count and order', {timeout: 5000}, async t => {
  const runners = expectedDefaults['gpu-amd64-2gpu'].slice().reverse();
  const f = fixture(t, runners);
  f.onDispatch = run => { if (run.id === 102) f.finish(run, 'success'); };
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.runs.map(run => JSON.parse(run.payload.inputs.runner)), runners);
  assert.equal(f.state(), null);
});

for (const value of ['', ' \n\t']) {
  test(`blank runners ${JSON.stringify(value)} use the default primary pool`, {timeout: 5000}, async t => {
    const f = fixture(t);
    process.env.INPUT_RUNNERS = value;
    f.onDispatch = run => f.finish(run, 'success');
    assert.equal(await f.run(), 0);
    assert.equal(f.runs.length, 1);
    assert.deepEqual(JSON.parse(f.outputs().runner), gpuRunners[0]);
  });
}

test('explicit GPU runners replace defaults without adding more pools', {timeout: 5000}, async t => {
  const runners = [gpuRunners[2], gpuRunners[1]];
  const f = fixture(t, runners);
  assert.equal(await f.run(), 1);
  assert.deepEqual(f.runs.map(run => JSON.parse(run.payload.inputs.runner)), runners);
  assert.ok(f.runs.every(run => run.conclusion === 'cancelled'));
  assert.ok(!f.logs.some(line => line.startsWith('Using shared defaults')));
  assert.equal(f.state(), null);
});

test('malformed runners do not silently select default pools', {timeout: 5000}, async t => {
  const f = fixture(t);
  process.env.INPUT_RUNNERS = 'invalid-json';
  assert.equal(await f.run(), 1);
  assert.equal(f.requests.length, 0);
});

for (const [kind, runners] of [['GPU', gpuRunners], ['CPU', cpuRunners]]) {
  test(`${kind} child metadata is first read after the initial fifteen-second delay`, {timeout: 5000}, async t => {
    const f = fixture(t, runners);
    const started = f.now;
    f.onDispatch = run => f.finish(run, 'success');
    assert.equal(await f.run(), 0);
    assert.deepEqual(f.sleeps, [15000]);
    const reads = f.requests.filter(request => request.route.startsWith('/actions/runs/100'));
    assert.equal(reads.length, 2);
    assert.ok(reads.every(request => request.at === started + 15000));
    assert.ok(f.logs.includes('Child 100: first metadata poll in 15s (within the 120s startup window)'));
    assert.ok(f.logs.includes('Poll #1: child 100; elapsed 15s; run completed/success; worker success; polling finished'));
    assert.equal(f.runs.length, 1);
    assert.equal(f.state(), null);
  });
}

for (const status of ['queued', 'in_progress']) {
  test(`${status} rounds log progress and poll every sixty seconds`, {timeout: 5000}, async t => {
    const f = fixture(t);
    process.env['INPUT_QUEUE-TIMEOUT-MINUTES'] = '5';
    process.env['INPUT_EXECUTION-TIMEOUT-MINUTES'] = '5';
    const started = f.now;
    f.onDispatch = run => {
      if (status === 'in_progress') {
        f.acquire(run);
        run.status = run.job.status = status;
      }
    };
    let rounds = 0;
    f.onSleep = milliseconds => {
      if (milliseconds === 60000 && ++rounds === 2) f.finish(f.runs[0], 'success');
    };
    assert.equal(await f.run(), 0);
    assert.deepEqual(f.sleeps, [15000, 60000, 60000]);
    assert.deepEqual(f.requests.filter(request => request.route === '/actions/runs/100')
      .map(request => request.at - started), [15000, 75000, 135000]);
    assert.deepEqual(f.logs.filter(message => message.startsWith('Poll #')), [
      `Poll #1: child 100; elapsed 15s; run ${status}; worker ${status}; next poll in 60s (1 minute)`,
      `Poll #2: child 100; elapsed 75s; run ${status}; worker ${status}; next poll in 60s (1 minute)`,
      'Poll #3: child 100; elapsed 135s; run completed/success; worker success; polling finished',
    ]);
    assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
    assert.equal(f.state(), null);
  });
}

for (const conclusion of ['success', 'failure', 'timed_out', 'skipped', undefined, '', null, 'cancelled']) {
  test(`queue cancellation preserves initial result ${String(conclusion)} before a cancelled view`, {timeout: 5000}, async t => {
    const f = fixture(t);
    let runReads = 0;
    f.beforeRequest = request => {
      if (request.route === '/actions/runs/100' && request.method === 'GET' && ++runReads === 4) {
        f.finish(f.runs[0], 'cancelled');
        return Response.json({...f.runs[0], conclusion});
      }
    };
    f.onDispatch = run => { if (run.id === 101) f.finish(run, 'success'); };
    const allowed = conclusion === null || conclusion === 'cancelled';
    assert.equal(await f.run(), allowed ? 0 : 1);
    assert.equal(f.runs.length, allowed ? 2 : 1);
    assert.ok(!f.events.some(event => event.startsWith('cancel:')));
    if (!allowed) {
      assert.match(f.errors[0], /Queue cancellation observed a non-cancelled or invalid result; no fallback/);
      assert.ok(f.errors[0].includes(`run completed/${String(conclusion)}`));
    }
  });
}

test('fallback waits for cancellation completion before dispatching the next pool', {timeout: 5000}, async t => {
  const f = fixture(t);
  let cancelAt;
  f.onDispatch = run => { if (run.id === 101) f.finish(run, 'success'); };
  f.onCancel = () => { cancelAt = f.now; };
  f.onSleep = () => {
    if (cancelAt && f.runs[0].status !== 'completed' && f.now - cancelAt >= 10000) {
      f.finish(f.runs[0], 'cancelled');
    }
  };
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled',
    'dispatch:101', 'completed:101:success']);
  assert.deepEqual(JSON.parse(f.runs[1].payload.inputs.runner), gpuRunners[1]);
  assert.equal(f.outputs().attempts, '2');
  assert.equal(f.state(), null);
});

for (const entity of ['run', 'job']) {
  for (const field of ['status', 'conclusion']) {
    test(`cancellation waits for delayed ${entity} ${field}`, {timeout: 5000}, async t => {
      const f = fixture(t);
      let cancelAt;
      f.onDispatch = run => { if (run.id === 101) f.finish(run, 'success'); };
      f.onCancel = run => {
        cancelAt = f.now;
        run.status = run.job.status = 'completed';
        run.conclusion = run.job.conclusion = 'cancelled';
        (entity === 'run' ? run : run.job)[field] = field === 'status' ? 'queued' : null;
      };
      f.onSleep = () => {
        if (cancelAt && f.now - cancelAt >= 10000 && f.runs.length === 1) {
          f.finish(f.runs[0], 'cancelled');
        }
      };
      assert.equal(await f.run(), 0);
      assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled',
        'dispatch:101', 'completed:101:success']);
      assert.ok(f.requests.find(request => request.method === 'POST' &&
        request.route.endsWith('/dispatches') && request.at > cancelAt).at >= cancelAt + 10000);
      assert.ok(f.logs.some(message => message.includes('Cancel confirmation: child 100') &&
        message.includes('next poll in 5s')));
      assert.ok(f.logs.some(message => message.includes('cancellation confirmed; polling finished')));
      assert.equal(f.state(), null);
    });
  }
}

test('cancellation metadata gets a final observation at the deadline', {timeout: 5000}, async t => {
  const f = fixture(t);
  let cancelAt;
  f.onDispatch = run => { if (run.id === 101) f.finish(run, 'success'); };
  f.onCancel = run => {
    cancelAt = f.now;
    run.status = run.job.status = 'completed';
    run.conclusion = 'cancelled';
    run.job.conclusion = null;
  };
  f.onSleep = () => {
    if (cancelAt && f.runs.length === 1 && f.now - cancelAt >= 120000) {
      f.finish(f.runs[0], 'cancelled');
    }
  };
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled',
    'dispatch:101', 'completed:101:success']);
  assert.ok(f.logs.some(message => message.includes('elapsed 120s/120s') &&
    message.includes('cancellation confirmed; polling finished')));
  assert.equal(f.state(), null);
});

test('cancellation metadata expiry fails with states and never dispatches another worker', {timeout: 5000}, async t => {
  const f = fixture(t);
  let cancelAt;
  f.onCancel = run => {
    cancelAt = f.now;
    run.status = run.job.status = 'completed';
    run.conclusion = 'cancelled';
    run.job.conclusion = null;
  };
  assert.equal(await f.run(), 1);
  assert.equal(f.now - cancelAt, 120000);
  assert.equal(f.runs.length, 1);
  assert.equal(f.events.filter(event => event.startsWith('cancel:')).length, 1);
  assert.match(f.errors.join('\n'), /Cancellation unconfirmed.*run completed\/cancelled.*worker completed\/pending/);
  assert.ok(f.logs.some(message => message.includes('next poll in 5s')));
  assert.equal(f.state(), null);
});

for (const delay of ['retry-after', 'late response']) {
  test(`cancellation deadline includes ${delay}`, {timeout: 5000}, async t => {
    const f = fixture(t);
    let cancelAt;
    let delayedReads = 0;
    f.onCancel = run => {
      cancelAt = f.now;
      run.status = 'completed';
      run.conclusion = 'cancelled';
    };
    f.beforeRequest = request => {
      if (cancelAt && f.now - cancelAt >= 115000 && request.route.endsWith('/jobs')) {
        delayedReads++;
        if (delay === 'retry-after') {
          return new Response('{}', {status: 429, headers: {'retry-after': '60'}});
        }
        f.now += 6000;
        f.finish(f.runs[0], 'cancelled');
        return new Response(JSON.stringify({total_count: 1, jobs: [f.runs[0].job]}), {status: 200});
      }
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.now - cancelAt, delay === 'retry-after' ? 115000 : 121000);
    assert.equal(delayedReads, 1);
    assert.equal(f.runs.length, 1);
    assert.equal(f.events.filter(event => event.startsWith('cancel:')).length, 1);
    assert.match(f.errors.join('\n'), /Cancellation unconfirmed.*run completed\/cancelled.*worker queued\/pending/);
    assert.match(f.errors.join('\n'), /GitHub GET .*\/jobs.*request deadline exhausted/);
    assert.equal(f.state(), null);
  });
}

test('execution detected while waiting for cancellation metadata stops fallback', {timeout: 5000}, async t => {
  const f = fixture(t);
  let cancelAt;
  f.onCancel = run => {
    cancelAt = f.now;
    run.status = 'completed';
    run.conclusion = 'cancelled';
  };
  f.onSleep = () => {
    if (cancelAt) {
      f.acquire(f.runs[0]);
      f.finish(f.runs[0], 'cancelled');
    }
  };
  assert.equal(await f.run(), 1);
  assert.equal(f.now - cancelAt, 5000);
  assert.equal(f.runs.length, 1);
  assert.match(f.errors.join('\n'), /Queue cancellation raced execution.*runner_id=123/);
  assert.equal(f.state(), null);
});

for (const entity of ['run', 'job']) {
  test(`non-cancellation terminal ${entity} result stops fallback immediately`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onCancel = run => {
      run.status = run.job.status = 'completed';
      run.conclusion = run.job.conclusion = 'cancelled';
      (entity === 'run' ? run : run.job).conclusion = 'failure';
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, 1);
    assert.match(f.errors.join('\n'), /Queue cancellation ended with a non-cancelled result.*failure/);
    assert.ok(!f.sleeps.includes(5000));
    assert.equal(f.state(), null);
  });
}

test('identity drift during cancellation confirmation fails without renewed grace', {timeout: 5000}, async t => {
  const f = fixture(t);
  let cancelAt;
  f.onCancel = run => {
    cancelAt = f.now;
    run.status = 'completed';
    run.conclusion = 'cancelled';
  };
  f.onSleep = () => { if (cancelAt) f.runs[0].head_sha = 'c'.repeat(40); };
  assert.equal(await f.run(), 1);
  assert.equal(f.now - cancelAt, 5000);
  assert.equal(f.runs.length, 1);
  assert.match(f.errors.join('\n'), /identity mismatch.*head_sha/);
  assert.equal(f.state(), null);
});

test('queue exhaustion cancels all three attempts and fails', {timeout: 5000}, async t => {
  const f = fixture(t);
  assert.equal(await f.run(), 1);
  assert.equal(f.runs.length, 3);
  assert.ok(f.runs.every(run => run.conclusion === 'cancelled'));
  assert.match(f.errors.join('\n'), /All runner candidates exhausted/);
  assert.equal(f.state(), null);
});

test('acquisition during cancellation stops fallback', {timeout: 5000}, async t => {
  const f = fixture(t);
  f.onCancel = run => {
    f.acquire(run);
    f.finish(run, 'cancelled');
  };
  assert.equal(await f.run(), 1);
  assert.equal(f.runs.length, 1);
  assert.match(f.errors.join('\n'), /cancellation raced execution/);
  assert.equal(f.state(), null);
});

for (const result of ['failure', 'skipped']) {
  test(`workload ${result} cannot pass or trigger fallback`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onDispatch = run => f.finish(run, result);
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, 1);
    assert.equal(f.events.filter(event => event.startsWith('cancel:')).length, 0);
    assert.match(f.errors.join('\n'), /no workload retry/);
    assert.equal(f.logs.at(-1),
      'View worker job logs here: https://example.invalid/example/consumer/actions/runs/100/job/1000');
    assert.match(fs.readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8'),
      /failed: Worker 100:.*\[View worker job logs here\]\(https:\/\/example\.invalid\/example\/consumer\/actions\/runs\/100\/job\/1000\)/);
  });
}

for (const hasJobId of [true, false]) {
  test(`failure without job html_url: ${hasJobId ? 'use job ID' : 'label run fallback'}`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onDispatch = run => {
      delete run.job.html_url;
      if (!hasJobId) delete run.job.id;
      f.finish(run, 'failure');
    };
    assert.equal(await f.run(), 1);
    const url = 'https://example.invalid/example/consumer/actions/runs/100';
    assert.equal(f.logs.at(-1), hasJobId
      ? `View worker job logs here: ${url}/job/1000`
      : `Job link unavailable; view worker run here: ${url}`);
    assert.match(f.errors.join('\n'), /Worker 100: failure; worker completed\/failure; no workload retry/);
    assert.equal(f.runs.length, 1);
    assert.equal(f.state(), null);
  });
}

test('execution timeout cancels the acquired runner without fallback', {timeout: 5000}, async t => {
  const f = fixture(t);
  f.onDispatch = run => {
    f.acquire(run);
    run.status = run.job.status = 'in_progress';
  };
  assert.equal(await f.run(), 1);
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].conclusion, 'cancelled');
  assert.match(f.errors.join('\n'), /execution timeout; no fallback/);
  assert.equal(f.logs.at(-1),
    'View worker job logs here: https://example.invalid/example/consumer/actions/runs/100/job/1000');
});

test('unconfirmed cancellation preserves cleanup state and never dispatches again', {timeout: 5000}, async t => {
  const f = fixture(t);
  f.onCancel = () => {};
  assert.equal(await f.run(), 1);
  assert.equal(f.runs.length, 1);
  assert.equal(f.state().id, 100);
  assert.match(f.errors.join('\n'), /Cancellation unconfirmed/);
  assert.equal(f.logs.at(-1),
    'View worker job logs here: https://example.invalid/example/consumer/actions/runs/100/job/1000');
});

test('lost dispatch response is recovered by request identity, not retried', {timeout: 5000}, async t => {
  const f = fixture(t);
  f.onDispatch = () => { throw new Error('Lost dispatch response'); };
  assert.equal(await f.run(), 1);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
  assert.match(f.errors.join('\n'), /Lost dispatch response/);
  assert.equal(f.state(), null);
});

for (const reason of ['parent cancellation', 'source change']) {
  test(`${reason} stops dispatch and cleans the queued child`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.onSleep = () => {
      if (reason === 'parent cancellation') f.parent.status = 'completed';
      else f.source = 'c'.repeat(40);
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, 1);
    assert.equal(f.runs[0].conclusion, 'cancelled');
    assert.match(f.errors.join('\n'), /Parent run is no longer active|Source ref changed/);
    assert.equal(f.state(), null);
  });
}

function trustedCacheFixture(t) {
  const f = fixture(t, cpuRunners);
  process.env['INPUT_SOURCE-POLICY'] = 'pinned-after-start';
  process.env['INPUT_SOURCE-REF'] = 'refs/heads/main';
  return f;
}

for (const policy of [undefined, '', 'current']) {
  test(`source policy ${policy ?? 'omitted'} still cancels an allocated worker`, {timeout: 5000}, async t => {
    const f = fixture(t);
    if (policy === undefined) delete process.env['INPUT_SOURCE-POLICY'];
    else process.env['INPUT_SOURCE-POLICY'] = policy;
    f.onDispatch = run => {
      f.acquire(run);
      run.status = run.job.status = 'in_progress';
    };
    f.onSleep = () => { f.source = 'c'.repeat(40); };
    assert.equal(await f.run(), 1);
    assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
    assert.match(f.errors.join('\n'), /Source ref changed/);
    assert.equal(f.state(), null);
  });
}

test('invalid source policy fails before any API request', {timeout: 5000}, async t => {
  const f = fixture(t);
  process.env['INPUT_SOURCE-POLICY'] = 'pinned';
  assert.equal(await f.run(), 1);
  assert.match(f.errors.join('\n'), /source-policy must be current or pinned-after-start/);
  assert.equal(f.requests.length, 0);
});

for (const timing of ['before first poll', 'after first poll', 'completed before first poll', 'terminal check']) {
  test(`trusted worker keeps its SHA when source changes ${timing}`, {timeout: 5000}, async t => {
    const f = trustedCacheFixture(t);
    f.onDispatch = run => {
      f.acquire(run);
      run.status = run.job.status = 'in_progress';
      if (timing === 'completed before first poll' || timing === 'terminal check') {
        f.finish(run, 'success');
      }
    };
    let parentReads = 0;
    f.beforeRequest = request => {
      if (request.route === '/actions/runs/7' && ++parentReads === 3 && timing === 'terminal check') {
        f.source = 'c'.repeat(40);
      }
    };
    f.onSleep = milliseconds => {
      if (milliseconds === 15000 && ['before first poll', 'completed before first poll'].includes(timing)) {
        f.source = 'c'.repeat(40);
      }
      if (milliseconds === 60000) {
        f.source = 'c'.repeat(40);
        f.finish(f.runs[0], 'success');
      }
    };
    assert.equal(await f.run(), 0);
    assert.equal(f.source, 'c'.repeat(40));
    assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
    assert.equal(f.runs[0].payload.inputs['source-sha'], sourceSha);
    assert.equal(f.runs[0].payload.inputs['source-policy'], undefined);
    assert.ok(f.logs.some(message => message.includes(`Source pinned to ${sourceSha}`)));
    assert.equal(f.errors.length, 0);
    assert.equal(f.state(), null);
  });
}

test('default policy still rejects a source change during its final check', {timeout: 5000}, async t => {
  const f = fixture(t);
  f.onDispatch = run => f.finish(run, 'success');
  let parentReads = 0;
  f.beforeRequest = request => {
    if (request.route === '/actions/runs/7' && ++parentReads === 3) f.source = 'c'.repeat(40);
  };
  assert.equal(await f.run(), 1);
  assert.match(f.errors.join('\n'), /Source ref changed/);
  assert.equal(f.runs.length, 1);
  assert.equal(f.state(), null);
});

test('workload data cannot opt into the trusted source policy', {timeout: 5000}, async t => {
  const f = fixture(t);
  process.env.INPUT_WORKLOAD = JSON.stringify({'source-policy': 'pinned-after-start'});
  f.onDispatch = run => {
    f.acquire(run);
    run.status = run.job.status = 'in_progress';
  };
  f.onSleep = () => { f.source = 'c'.repeat(40); };
  assert.equal(await f.run(), 1);
  assert.match(f.errors.join('\n'), /Source ref changed/);
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].conclusion, 'cancelled');
});

test('trusted completion still checks parent cancellation', {timeout: 5000}, async t => {
  const f = trustedCacheFixture(t);
  f.onDispatch = run => f.finish(run, 'success');
  let parentReads = 0;
  f.beforeRequest = request => {
    if (request.route === '/actions/runs/7' && ++parentReads === 3) f.parent.status = 'completed';
  };
  assert.equal(await f.run(), 1);
  assert.match(f.errors.join('\n'), /Parent run is no longer active/);
  assert.equal(f.runs.length, 1);
  assert.equal(f.state(), null);
});

test('trusted source must still be current before dispatch', {timeout: 5000}, async t => {
  const f = trustedCacheFixture(t);
  f.source = 'c'.repeat(40);
  assert.equal(await f.run(), 1);
  assert.match(f.errors.join('\n'), /Source ref changed/);
  assert.equal(f.runs.length, 0);
});

for (const pending of [false, true]) {
  test(`trusted source change cancels ${pending ? 'unconfirmed metadata' : 'queued worker'}`, {timeout: 5000}, async t => {
    const f = trustedCacheFixture(t);
    f.onDispatch = run => {
      if (pending) run.display_title = 'not-visible-yet';
    };
    f.onSleep = () => { f.source = 'c'.repeat(40); };
    assert.equal(await f.run(), 1);
    assert.match(f.errors.join('\n'), /Source ref changed/);
    assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
    assert.equal(f.state(), null);
  });
}

test('trusted source is checked again before dispatching a fallback candidate', {timeout: 5000}, async t => {
  const f = trustedCacheFixture(t);
  f.onCancel = run => {
    f.finish(run, 'cancelled');
    f.source = 'c'.repeat(40);
  };
  assert.equal(await f.run(), 1);
  assert.match(f.errors.join('\n'), /Source ref changed/);
  assert.equal(f.runs.length, 1);
  assert.equal(f.state(), null);
});

test('trusted policy still checks the workflow definition before fallback', {timeout: 5000}, async t => {
  const f = trustedCacheFixture(t);
  const newSha = 'c'.repeat(40);
  f.workflowBlobs[newSha] = 'e'.repeat(40);
  f.onCancel = run => {
    f.finish(run, 'cancelled');
    f.workflowSha = newSha;
  };
  assert.equal(await f.run(), 1);
  assert.match(f.errors.join('\n'), /Trusted workflow definition \.github\/workflows\/runner-worker\.yml changed/);
  assert.equal(f.runs.length, 1);
  assert.equal(f.state(), null);
});

test('workflow ref fast-forward between startup and first dispatch succeeds when workflow file is unchanged', {timeout: 5000}, async t => {
  const f = trustedCacheFixture(t);
  const newSha = 'c'.repeat(40);
  let mainReads = 0;
  f.beforeRequest = request => {
    if (request.route !== '/commits/main') return;
    mainReads++;
    if (mainReads === 2) f.workflowSha = newSha;
  };
  f.onDispatch = run => f.finish(run, 'success');
  assert.equal(await f.run(), 0);
  assert.equal(f.runs.length, 1);
  assert.equal(f.runs[0].head_sha, newSha);
  assert.match(f.logs.join('\n'), /fast-forwarded to c{40} with unchanged \.github\/workflows\/runner-worker\.yml/);
  assert.equal(f.state(), null);
});

for (const policy of ['current', 'pinned-after-start']) {
  test(`workflow ref fast-forward before fallback succeeds when workflow file is unchanged (${policy})`, {timeout: 5000}, async t => {
    const f = policy === 'pinned-after-start' ? trustedCacheFixture(t) : fixture(t);
    const newSha = 'c'.repeat(40);
    f.onCancel = run => {
      f.finish(run, 'cancelled');
      f.workflowSha = newSha;
    };
    f.onDispatch = run => {
      if (f.runs.length === 2) f.finish(run, 'success');
    };
    assert.equal(await f.run(), 0);
    assert.equal(f.runs.length, 2);
    assert.equal(f.runs[0].head_sha, workflowSha);
    assert.equal(f.runs[1].head_sha, newSha);
    assert.equal(f.state(), null);
  });
}

test('dispatch-window fast-forward with unchanged workflow file succeeds even if ref advances again later', {timeout: 5000}, async t => {
  const f = trustedCacheFixture(t);
  const childSha = 'c'.repeat(40);
  const laterTipSha = 'e'.repeat(40);
  // Even if a later commit on main edits the workflow file, the already-dispatched child at childSha used the unchanged blob.
  f.workflowBlobs[laterTipSha] = 'f'.repeat(40);
  f.onDispatch = run => {
    run.head_sha = childSha;
    f.workflowSha = laterTipSha;
    f.finish(run, 'success');
  };
  assert.equal(await f.run(), 0);
  assert.equal(f.runs.length, 1);
  assert.match(f.logs.join('\n'), /accepted fast-forwarded workflow commit c{40} with unchanged \.github\/workflows\/runner-worker\.yml/);
  assert.equal(f.state(), null);
});

test('dispatch-window fast-forward waits when /commits lags behind the dispatched run', {timeout: 5000}, async t => {
  const f = fixture(t);
  const childSha = 'c'.repeat(40);
  const started = f.now;
  f.onDispatch = run => {
    run.head_sha = childSha;
    f.finish(run, 'success');
  };
  f.onSleep = () => {
    if (f.now - started >= 25000) f.workflowSha = childSha;
  };
  assert.equal(await f.run(), 0);
  assert.equal(f.now - started, 25000);
  assert.deepEqual(f.sleeps, [15000, 5000, 5000]);
  // Workflow blob verification is cached per observedSha across 5s lag polls (startup + once for childSha).
  const contentsCalls = f.requests.filter(r => r.route === '/contents/.github/workflows/runner-worker.yml');
  assert.equal(contentsCalls.length, 2);
  assert.equal(f.state(), null);
});

test('dispatch-window fast-forward tolerates intermediate /commits lag (A -> B -> C)', {timeout: 5000}, async t => {
  const f = fixture(t);
  const midSha = '1'.repeat(40);
  const childSha = 'c'.repeat(40);
  const started = f.now;
  f.compare = (base, head) => {
    if (base === workflowSha && (head === midSha || head === childSha)) {
      return Response.json({status: 'ahead', merge_base_commit: {sha: workflowSha}});
    }
    if (base === childSha && head === midSha) {
      return Response.json({status: 'behind', merge_base_commit: {sha: midSha}});
    }
    return Response.json({status: 'diverged', merge_base_commit: {sha: workflowSha}});
  };
  f.onDispatch = run => {
    run.head_sha = childSha;
    f.workflowSha = midSha;
    f.finish(run, 'success');
  };
  f.onSleep = () => {
    if (f.now - started >= 25000) f.workflowSha = childSha;
  };
  assert.equal(await f.run(), 0);
  assert.equal(f.now - started, 25000);
  assert.deepEqual(f.sleeps, [15000, 5000, 5000]);
  // Intermediate lag tip is verified once and cached across subsequent 5s polls.
  const compareCalls = f.requests.filter(r => r.route.startsWith('/compare/'));
  assert.equal(compareCalls.length, 3); // A..C, C..B, A..B
  assert.equal(f.state(), null);
});

test('dispatch-window lag catches up on the final 120s boundary poll and succeeds', {timeout: 5000}, async t => {
  const f = fixture(t);
  const childSha = 'c'.repeat(40);
  const started = f.now;
  f.onDispatch = run => {
    run.head_sha = childSha;
    f.finish(run, 'success');
  };
  f.onSleep = () => {
    if (f.now - started >= 120000) f.workflowSha = childSha;
  };
  assert.equal(await f.run(), 0);
  assert.equal(f.now - started, 120000);
  assert.equal(f.runs.length, 1);
  assert.equal(f.state(), null);
});

test('dispatch-window lag exhausting the 120s startup window fails closed and cancels child', {timeout: 5000}, async t => {
  const f = fixture(t);
  const childSha = 'c'.repeat(40);
  const started = f.now;
  f.onDispatch = run => { run.head_sha = childSha; };
  assert.equal(await f.run(), 1);
  assert.equal(f.now - started, 120000);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
  assert.match(f.errors.join('\n'), /did not expose dispatched commit c{40}/);
  assert.equal(f.state(), null);
});

test('dispatch-window recovery still rejects a later workflow edit before fallback to candidate 2', {timeout: 5000}, async t => {
  const f = trustedCacheFixture(t);
  const childSha = 'c'.repeat(40);
  const editedTipSha = 'e'.repeat(40);
  f.workflowBlobs[editedTipSha] = 'f'.repeat(40);
  f.onDispatch = run => {
    run.head_sha = childSha;
    f.workflowSha = editedTipSha;
  };
  assert.equal(await f.run(), 1);
  assert.equal(f.runs.length, 1);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
  assert.match(f.errors.join('\n'), /Trusted workflow definition \.github\/workflows\/runner-worker\.yml changed/);
  assert.equal(f.state(), null);
});

test('dispatch-window recovery handles delayed jobs visibility without re-verifying compare', {timeout: 5000}, async t => {
  const f = fixture(t);
  const childSha = 'c'.repeat(40);
  const started = f.now;
  f.onDispatch = run => {
    run.head_sha = childSha;
    f.workflowSha = childSha;
    f.finish(run, 'success');
  };
  f.beforeRequest = request => {
    if (request.route === '/actions/runs/100/attempts/1/jobs' && f.now - started < 20000) {
      return Response.json({total_count: 0, jobs: []});
    }
  };
  assert.equal(await f.run(), 0);
  assert.equal(f.now - started, 20000);
  assert.deepEqual(f.sleeps, [15000, 5000]);
  assert.equal(f.requests.filter(r => r.route.startsWith('/compare/')).length, 1);
  assert.equal(f.state(), null);
});

for (const status of [404, 500]) {
  test(`dispatch-window /compare HTTP ${status} fails closed and cancels child`, {timeout: 5000}, async t => {
    const f = fixture(t);
    const childSha = 'c'.repeat(40);
    f.compare = () => new Response('', {status, headers: {'x-github-request-id': 'req-compare'}});
    f.onDispatch = run => {
      run.head_sha = childSha;
      f.workflowSha = childSha;
    };
    assert.equal(await f.run(), 1);
    assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
    assert.match(f.errors.join('\n'), new RegExp(`HTTP ${status}`));
    assert.equal(f.state(), null);
  });
}

test('dispatch-window advance that modifies the workflow definition fails immediately and cancels child', {timeout: 5000}, async t => {
  const f = trustedCacheFixture(t);
  const childSha = 'c'.repeat(40);
  const started = f.now;
  f.workflowBlobs[childSha] = 'e'.repeat(40);
  f.onDispatch = run => {
    run.head_sha = childSha;
    f.workflowSha = childSha;
  };
  assert.equal(await f.run(), 1);
  assert.equal(f.now - started, 15000);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
  assert.match(f.errors.join('\n'), /Trusted workflow definition \.github\/workflows\/runner-worker\.yml changed/);
  assert.equal(f.state(), null);
});

test('dispatch-window advance not reachable from workflow-ref fails immediately and cancels child', {timeout: 5000}, async t => {
  const f = fixture(t);
  const rogueSha = 'c'.repeat(40);
  const tipSha = 'e'.repeat(40);
  const started = f.now;
  f.compare = (base, head) => {
    if (base === workflowSha && head === rogueSha) {
      return Response.json({status: 'ahead', merge_base_commit: {sha: workflowSha}});
    }
    return Response.json({status: 'diverged', merge_base_commit: {sha: workflowSha}});
  };
  f.onDispatch = run => {
    run.head_sha = rogueSha;
    f.workflowSha = tipSha;
  };
  assert.equal(await f.run(), 1);
  assert.equal(f.now - started, 15000);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
  assert.match(f.errors.join('\n'), /Trusted workflow ref did not fast-forward/);
  assert.equal(f.state(), null);
});

for (const [label, response] of Object.entries({
  behind: {status: 'behind', merge_base_commit: {sha: 'c'.repeat(40)}},
  diverged: {status: 'diverged', merge_base_commit: {sha: '9'.repeat(40)}},
  'wrong merge base': {status: 'ahead', merge_base_commit: {sha: '9'.repeat(40)}},
})) {
  test(`non-fast-forward workflow ref (${label}) fails closed before dispatch even with unchanged blob`, {timeout: 5000}, async t => {
    const f = fixture(t);
    let mainReads = 0;
    f.compare = () => Response.json(response);
    f.beforeRequest = request => {
      if (request.route !== '/commits/main') return;
      mainReads++;
      if (mainReads === 2) f.workflowSha = 'c'.repeat(40);
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, 0);
    assert.match(f.errors.join('\n'), /Trusted workflow ref did not fast-forward/);
    assert.equal(f.state(), null);
  });
}

for (const [label, reply] of Object.entries({
  symlink: () => Response.json({type: 'symlink', sha: workflowBlobSha}),
  missing: () => new Response('', {status: 404}),
})) {
  test(`invalid workflow definition at startup (${label}) fails closed before dispatch`, {timeout: 5000}, async t => {
    const f = fixture(t);
    f.beforeRequest = request => {
      if (request.route === '/contents/.github/workflows/runner-worker.yml') return reply();
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, 0);
    assert.equal(f.state(), null);
  });
}

for (const reason of ['parent cancellation', 'parent attempt', 'identity change', 'execution timeout', 'workload failure', 'API failure']) {
  test(`trusted active worker still stops for ${reason}`, {timeout: 5000}, async t => {
    const f = trustedCacheFixture(t);
    f.onDispatch = run => {
      f.acquire(run);
      run.status = run.job.status = 'in_progress';
    };
    f.onSleep = milliseconds => {
      if (milliseconds !== 60000) return;
      f.source = 'c'.repeat(40);
      if (reason === 'parent cancellation') f.parent.status = 'completed';
      if (reason === 'parent attempt') f.parent.run_attempt = 2;
      if (reason === 'identity change') f.runs[0].display_title = 'different-request';
      if (reason === 'workload failure') f.finish(f.runs[0], 'failure');
    };
    f.beforeRequest = request => {
      if (reason === 'API failure' && f.source !== sourceSha && request.route === '/actions/runs/7') {
        return new Response('', {status: 403});
      }
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, 1);
    assert.equal(f.runs[0].conclusion, reason === 'workload failure' ? 'failure' : 'cancelled');
    const expected = {
      'parent cancellation': /Parent run is no longer active/,
      'parent attempt': /Parent run is no longer active/,
      'identity change': /identity mismatch/,
      'execution timeout': /execution timeout; no fallback/,
      'workload failure': /failure; no workload retry/,
      'API failure': /HTTP 403/,
    };
    assert.match(f.errors.join('\n'), expected[reason]);
    assert.equal(f.state(), null);
  });
}

test('trusted worker startup guard still rejects a stale SHA', {timeout: 5000}, async t => {
  const f = trustedCacheFixture(t);
  process.env.GITHUB_RUN_ID = '100';
  f.source = 'c'.repeat(40);
  assert.equal(await f.run('../guard/index'), 1);
  assert.match(f.errors.join('\n'), /Source ref changed/);
  assert.equal(f.runs.length, 0);
});

test('post entry point cleans its own state without cancelling a parallel worker', {timeout: 5000}, async t => {
  const f = fixture(t);
  const lib = require('../lib');
  const active = {id: 100, request: 'runner-7-1-interrupted'};
  f.runs.push(
    {id: 100, status: 'queued', job: {status: 'queued'}},
    {id: 101, display_title: 'runner-7-1-another-invocation', status: 'in_progress',
      job: {status: 'in_progress', runner_id: 456}},
  );
  lib.save(active);
  process.env.STATE_active = JSON.stringify(f.state());
  assert.equal(await f.run('../cleanup'), 0);
  assert.deepEqual(f.events, ['cancel:100', 'completed:100:cancelled']);
  assert.equal(f.runs[1].status, 'in_progress');
});

test('invocations sharing a parent run have different request identities', {timeout: 5000}, async t => {
  const f = fixture(t);
  f.onDispatch = run => f.finish(run, 'success');
  assert.equal(await f.run(), 0);
  assert.equal(await f.run(), 0);
  assert.equal(f.runs.length, 2);
  const requests = f.runs.map(run => run.payload.inputs['request-id']);
  assert.ok(requests.every(request => request.startsWith('runner-7-1-')));
  assert.notEqual(requests[0], requests[1]);
  assert.ok(!f.events.some(event => event.startsWith('cancel:')));
});

test('post cleanup with unknown run ID cancels only the matching request', {timeout: 5000}, async t => {
  const f = fixture(t);
  const active = {workflow: 'runner-worker.yml', request: 'runner-7-1-lost', created: new Date(f.now).toISOString()};
  f.runs.push(
    {id: 100, display_title: 'runner-7-1-unrelated', status: 'queued', job: {status: 'queued'}},
    {id: 101, display_title: active.request, status: 'queued', job: {status: 'queued'}},
  );
  require('../lib').save(active);
  process.env.STATE_active = JSON.stringify(f.state());
  assert.equal(await f.run('../cleanup'), 0);
  assert.equal(f.runs[0].status, 'queued');
  assert.deepEqual(f.events, ['cancel:101', 'completed:101:cancelled']);
});

for (const stage of ['unknown-run lookup', 'initial run lookup', 'cancel request', 'cancellation polling']) {
  test(`post cleanup bounds retry delays during ${stage}`, {timeout: 5000}, async t => {
    const f = fixture(t);
    const active = {workflow: 'runner-worker.yml', request: 'runner-7-1-lost', created: new Date(f.now).toISOString()};
    if (stage !== 'unknown-run lookup') active.id = 100;
    f.runs.push({id: 100, display_title: active.request, status: 'queued', job: {status: 'queued'}});
    f.onCancel = () => {};
    let delayed = 0;
    f.beforeRequest = request => {
      const target = stage === 'unknown-run lookup' ? request.route.endsWith('/runs') :
        stage === 'cancel request' ? request.route.endsWith('/cancel') :
          request.route === '/actions/runs/100' &&
          (stage === 'initial run lookup' || f.events.includes('cancel:100'));
      if (!target) return;
      delayed++;
      f.now += 5000;
      return new Response('{}', {status: 429, headers: {'retry-after': '60'}});
    };
    process.env.STATE_active = JSON.stringify(active);
    const start = f.now;
    assert.equal(await f.run('../cleanup'), 1);
    assert.equal(f.now - start, 70000);
    assert.equal(delayed, 2);
    assert.match(f.errors[0], /request deadline exhausted/);
    assert.ok(f.events.every(event => !event.startsWith('dispatch:')));
    if (stage === 'unknown-run lookup') assert.match(f.errors[0], /Dispatch outcome unknown for runner-7-1-lost/);
  });
}

test('unknown-run discovery and cancellation share one cleanup deadline', {timeout: 5000}, async t => {
  const f = fixture(t);
  const active = {workflow: 'runner-worker.yml', request: 'runner-7-1-lost', created: new Date(f.now).toISOString()};
  f.runs.push({id: 100, display_title: active.request, status: 'queued', conclusion: null, job: {status: 'queued'}});
  f.onCancel = () => {};
  f.beforeRequest = request => {
    if (request.route === '/actions/workflows/runner-worker.yml/runs') f.now += 115000;
    if (request.route === '/actions/runs/100' && f.events.includes('cancel:100')) f.now += 6000;
  };
  process.env.STATE_active = JSON.stringify(active);
  const start = f.now;
  assert.equal(await f.run('../cleanup'), 1);
  assert.equal(f.now - start, 121000);
  assert.deepEqual(f.events, ['cancel:100']);
  assert.match(f.errors[0], /Cancellation unconfirmed.*5s confirmation window.*request deadline exhausted/);
});

test('GET rate limiting backs off while keeping dispatch single-shot', {timeout: 5000}, async t => {
  const f = fixture(t);
  let limited = false;
  const started = f.now;
  f.beforeRequest = request => {
    if (request.route === '/actions/runs/7' && !limited) {
      limited = true;
      return new Response('', {status: 429, headers: {'retry-after': '1'}});
    }
  };
  f.onDispatch = run => f.finish(run, 'success');
  assert.equal(await f.run(), 0);
  assert.equal(f.now - started, 1000 + 15000);
  assert.equal(f.runs.length, 1);
});

const validator = request => new Headers(request.headers).get('if-none-match');

test('conditional polls return fresh data after each revalidation', async t => {
  const f = fixture(t);
  const api = require('../lib').client({conditionalPolling: true});
  const path = '/actions/runs/7/attempts/1/jobs?per_page=100';
  const tagged = (name, etag) => Response.json({jobs: [{name}]}, {headers: {etag}});
  const responses = [
    tagged('queued', 'W/"first"'), new Response(null, {status: 304}), new Response(null, {status: 304}),
    tagged('running', '"second"'), new Response(null, {status: 304, headers: {etag: 'W/"second"'}}),
    new Response(null, {status: 304, headers: {etag: '"different"'}}),
  ];
  f.beforeRequest = () => responses.shift();
  (await api(path)).jobs[0].name = 'caller mutation';
  const second = await api(path);
  assert.equal(second.jobs[0].name, 'queued');
  second.jobs.pop();
  assert.deepEqual((await api(path)).jobs, [{name: 'queued'}]);
  assert.deepEqual((await api(path)).jobs, [{name: 'running'}]);
  assert.deepEqual((await api(path)).jobs, [{name: 'running'}]);
  await assert.rejects(api(path), {status: 304});
  assert.deepEqual(f.requests.map(validator), [null, 'W/"first"', 'W/"first"', 'W/"first"', '"second"', '"second"']);
});

test('conditional polls isolate response validators by query, client and method', async t => {
  const f = fixture(t);
  const {client} = require('../lib');
  const path = '/actions/runs/7/attempts/1/jobs?per_page=100&page=1';
  const api = client({conditionalPolling: true});
  f.beforeRequest = () => Response.json({jobs: []}, {headers: {etag: '"jobs"'}});
  await api(path);
  const unconditional = client();
  await unconditional(path);

  f.beforeRequest = () => new Response(null, {status: 304});
  await assert.rejects(api(path.replace('&page=1', '&page=2')), {status: 304});
  await assert.rejects(unconditional(path), {status: 304});
  process.env['INPUT_GITHUB-TOKEN'] = 'another-test-token';
  await assert.rejects(client({conditionalPolling: true})(path), {status: 304});
  f.beforeRequest = () => new Response(null, {status: 403});
  await assert.rejects(api(path), {status: 403});
  f.beforeRequest = () => new Response(null, {status: 304});
  await assert.rejects(api(path, 'POST', {}), {status: 304});
  assert.deepEqual(f.requests.map(validator), [null, null, null, null, null, '"jobs"', null]);
});

test('a response that cannot be cached retires the previous validator', async t => {
  const f = fixture(t);
  const api = require('../lib').client({conditionalPolling: true});
  const path = '/actions/runs/7';
  for (const response of [
    Response.json(f.parent),
    Response.json(f.parent, {headers: {etag: 'invalid'}}),
    Response.json(f.parent, {headers: {etag: '"private"', 'cache-control': 'private, no-store'}}),
    Response.json(f.parent, {headers: {etag: '"varying"', vary: '*'}}),
    Response.json({large: '\u20ac'.repeat(100 * 1024)}, {headers: {etag: '"large"'}}),
    new Response(null, {status: 304, headers: {'cache-control': 'no-store'}}),
    new Response(null, {status: 304, headers: {vary: '*'}}),
  ]) {
    const start = f.requests.length;
    f.beforeRequest = () => Response.json(f.parent, {headers: {etag: '"old"'}});
    await api(path);
    f.beforeRequest = () => response;
    await api(path);
    f.beforeRequest = () => new Response(null, {status: 304});
    await assert.rejects(api(path), {status: 304});
    assert.deepEqual(f.requests.slice(start).map(validator), [null, '"old"', null]);
  }
});

test('coordinator observes parent cancellation after an unchanged poll', async t => {
  const f = fixture(t);
  const parentPath = '/actions/runs/7';
  let reads = 0;
  f.beforeRequest = request => {
    if (request.route !== parentPath) return;
    reads++;
    if (reads === 1) return Response.json(f.parent, {headers: {etag: '"active"'}});
    if (reads === 2) return new Response(null, {status: 304});
    return Response.json({...f.parent, status: 'completed', conclusion: 'cancelled'}, {headers: {etag: '"done"'}});
  };
  assert.equal(await f.run(), 1);
  assert.match(f.errors.join('\n'), /Parent run is no longer active/);
  assert.deepEqual(f.requests.filter(r => r.route === parentPath).map(validator), [null, '"active"', '"active"']);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
});

for (const delay of ['identity', 'run 404', 'jobs 404', 'empty jobs']) {
  test(`startup metadata recovers: ${delay}`, {timeout: 5000}, async t => {
    const f = fixture(t);
    const started = f.now;
    f.onDispatch = run => f.finish(run, 'success');
    f.beforeRequest = request => {
      if (f.now - started >= 20000) return;
      if (request.route === '/actions/runs/100') {
        if (delay === 'run 404') return new Response('', {status: 404});
        if (delay === 'identity') {
          return Response.json({...f.runs[0], display_title: ''});
        }
      }
      if (request.route === '/actions/runs/100/attempts/1/jobs') {
        if (delay === 'jobs 404') return new Response('', {status: 404});
        if (delay === 'empty jobs') return Response.json({total_count: 0, jobs: []});
      }
    };
    assert.equal(await f.run(), 0);
    assert.equal(f.now - started, 20000);
    assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
    const pending = f.logs.filter(message => message.includes('metadata pending'));
    assert.equal(pending.length, 1);
    assert.match(pending[0], /^Poll #1: child 100; elapsed 15s; metadata pending/);
    assert.match(pending[0], /next poll in 5s$/);
    assert.deepEqual(f.sleeps, [15000, 5000]);
    assert.equal(f.errors.length, 0);
    assert.equal(f.state(), null);
  });
}

test('a worker visible just before startup expiry has time for the final verification reads', async t => {
  const f = fixture(t);
  const started = f.now;
  f.beforeRequest = request => {
    if (f.now - started >= 117000) f.now += 150;
    if (request.route === '/actions/runs/100' && f.now - started < 117000) {
      return Response.json({...f.runs[0], display_title: 'GPU CI worker'});
    }
  };
  f.onSleep = () => {
    if (f.now - started >= 117000 && !f.runs[0].conclusion) f.finish(f.runs[0], 'success');
  };
  assert.equal(await f.run(), 0);
  assert.ok(f.now - started < 120000);
  assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
});

function assertStartupGuidance(f, reason) {
  const summary = fs.readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8');
  assert.match(f.errors[0], /^::error::Worker startup timed out/);
  assert.doesNotMatch(f.errors[0], /%0A|%0D/);
  assert.doesNotMatch(summary, /\/job\//);
  for (const text of [f.errors[0], summary]) {
    assert.match(text, /Worker startup timed out after 120s.*may be a temporary GitHub Actions issue/);
    assert.match(text, reason);
    assert.match(text, /does not indicate a test failure or runner shortage/);
    assert.ok(text.includes(f.outputs()['run-url']));
    assert.match(text, /Retry later only after both runs finish.*cleanup is confirmed.*no workload started/);
    assert.match(text, /Re-run failed jobs.*parent workflow only/);
  }
  assert.ok(f.logs.every(line => !line.includes('metadata pending') || !line.includes('Re-run failed jobs')));
}

test('late startup wakeup preserves the worker identity mismatch even when cleanup times out', async t => {
  const f = fixture(t);
  const started = f.now;
  f.onDispatch = run => { run.name = run.display_title = 'GPU CI worker'; };
  f.onSleep = () => { if (f.now - started === 120000) f.now += 5; };
  f.onCancel = () => {};
  assert.equal(await f.run(), 1);
  assertStartupGuidance(f, /workflow name instead of the request ID/);
  assert.match(f.errors[0], /last observation: Child 100:.*display_title.*GPU CI worker/);
  assert.doesNotMatch(f.errors[0], /no jobs/);
  assert.ok(!f.requests.some(r => r.route.endsWith('/jobs')));
  assert.match(f.errors[1], /Cancellation unconfirmed for child 100.*do not retry/);
  const summary = fs.readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8');
  assert.match(summary, /failed: .*GPU CI worker.*actions\/runs\/100/);
  assert.match(summary, /cleanup unconfirmed.*do not retry/);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100']);
  assert.equal(f.state().id, 100);
  assert.equal(f.now - started, 240005);

  // The post action can still finish cleanup, but must not dispatch another worker.
  process.env.STATE_active = JSON.stringify(f.state());
  process.exitCode = undefined;
  f.onCancel = run => f.finish(run, 'cancelled');
  assert.equal(await f.run('../cleanup'), 0);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'cancel:100', 'completed:100:cancelled']);
  assert.equal(f.errors.length, 2);
});

for (const route of ['/actions/runs/7', '/commits/refs%2Fheads%2Fmain']) {
  test(`late ${route} response preserves the missing worker job at startup expiry`, async t => {
    const f = trustedCacheFixture(t);
    const started = f.now;
    f.beforeRequest = request => {
      if (request.route === '/actions/runs/100/attempts/1/jobs') return Response.json({total_count: 0, jobs: []});
      if (request.route === route && f.now - started >= 117000) f.now += 3100;
    };
    assert.equal(await f.run(), 1);
    assertStartupGuidance(f, /no jobs/);
    assert.match(f.errors[0], /last observation: Child 100: worker job is not visible/);
    const summary = fs.readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8');
    assert.ok(summary.includes(`GitHub GET ${route}: request deadline exhausted`));
    assert.doesNotMatch(f.errors[0], /active check failed/);
    if (route.startsWith('/commits/')) {
      const lastReads = f.requests.filter(r => r.at - started >= 117000 && r.at - started < 120000);
      assert.deepEqual(lastReads.map(r => r.route), [
        '/actions/runs/7', '/actions/runs/100', '/actions/runs/100/attempts/1/jobs', route,
      ]);
    }
    assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
  });
}

for (const route of ['/actions/runs/100/attempts/1/jobs', '/commits/refs%2Fheads%2Fmain']) {
  test(`late ${route} does not blame an already recovered worker identity`, async t => {
    const f = trustedCacheFixture(t);
    const started = f.now;
    f.beforeRequest = request => {
      if (request.route === '/actions/runs/100' && f.now - started < 117000) {
        return Response.json({...f.runs[0], name: 'GPU CI worker', display_title: 'GPU CI worker'});
      }
      if (request.route === route && f.now - started >= 117000) f.now += 3100;
    };
    assert.equal(await f.run(), 1);
    assert.match(f.errors[0], /request deadline exhausted/);
    const summary = fs.readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8');
    assert.ok(summary.includes(`GitHub GET ${route}`));
    assert.doesNotMatch(f.errors[0], /identity mismatch|temporary GitHub Actions issue|Re-run failed jobs/);
    assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
  });
}

for (const status of [403, 503]) {
  test(`parent HTTP ${status} on the last usable poll keeps the actual cause`, async t => {
    const f = fixture(t);
    const started = f.now;
    f.onDispatch = run => { run.name = run.display_title = 'GPU CI worker'; };
    f.beforeRequest = request => {
      if (request.route === '/actions/runs/7' && f.now - started >= 117000) return new Response('', {status});
    };
    assert.equal(await f.run(), 1);
    assert.match(f.errors[0], new RegExp(`GitHub GET /actions/runs/7:.*HTTP ${status}`));
    assert.doesNotMatch(f.errors[0], /0s\/0s|Worker metadata did not become valid|Re-run failed jobs/);
    if (status === 503) assert.match(f.errors[0], /Child 100:.*GPU CI worker/);
    assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
  });
}

for (const missing of ['identity', 'jobs']) {
  test(`startup deadline cleans up without fallback: ${missing}`, {timeout: 5000}, async t => {
    const f = fixture(t);
    const started = f.now;
    if (missing === 'identity') f.onDispatch = run => { run.display_title = 'not-ready'; };
    else f.beforeRequest = request => {
      if (request.route === '/actions/runs/100/attempts/1/jobs') {
        return Response.json({total_count: 0, jobs: []});
      }
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.now - started, 120000);
    assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
    const summary = fs.readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8');
    assert.match(summary, /cleanup confirmed; child is no longer running/);
    assert.match(summary, /actions\/runs\/100/);
    if (missing === 'identity') {
      assert.match(f.errors[0], /120s startup window; last observation:/);
      assert.match(summary, /failed: Worker metadata/);
      assert.doesNotMatch(summary, /Re-run failed jobs/);
      assert.match(summary, /"field":"display_title"/);
      assert.ok(summary.includes(`"expected":"${f.runs[0].payload.inputs['request-id']}"`));
      assert.match(summary, /"actual":"not-ready"/);
    } else {
      assertStartupGuidance(f, /no jobs/);
      assert.match(summary, /worker job is not visible/);
    }
    assert.equal(f.state(), null);
  });
}

test('a denied child read at the startup deadline reports the permission error, not a delay', async t => {
  const f = fixture(t);
  const started = f.now;
  f.onDispatch = run => { run.name = run.display_title = 'GPU CI worker'; };
  let denied = false;
  f.beforeRequest = request => {
    if (!denied && request.route === '/actions/runs/100' && f.now - started === 120000) {
      denied = true;
      return new Response('', {status: 403});
    }
  };
  assert.equal(await f.run(), 1);
  assert.match(f.errors[0], /^::error::GitHub GET \/actions\/runs\/100: HTTP 403/);
  assert.doesNotMatch(fs.readFileSync(process.env.GITHUB_STEP_SUMMARY, 'utf8'), /Re-run failed jobs/);
  assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
});

for (const [reason, fields] of [
  ['different attempt', {run_attempt: 2}],
  ['another request', {name: 'runner-7-1-other', display_title: 'runner-7-1-other'}],
  ['active run', {status: 'in_progress'}],
  ['missing conclusion', {conclusion: undefined}],
]) {
  test(`startup does not suggest a rerun for ${reason}`, async t => {
    const f = fixture(t);
    f.onDispatch = run => Object.assign(run, {name: 'GPU CI worker', display_title: 'GPU CI worker'}, fields);
    assert.equal(await f.run(), 1);
    assert.match(f.errors[0], /identity mismatch/);
    assert.doesNotMatch(f.errors[0], /temporary GitHub Actions issue|Re-run failed jobs/);
    assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
  });
}

for (const [reason, fields, total] of [
  ['inconsistent job count', {}, 1],
  ['terminal run without jobs', {status: 'completed', conclusion: 'startup_failure'}, 0],
]) {
  test(`startup does not suggest a rerun for ${reason}`, async t => {
    const f = fixture(t);
    f.onDispatch = run => Object.assign(run, fields);
    f.beforeRequest = request => {
      if (request.route.endsWith('/jobs')) return Response.json({total_count: total, jobs: []});
    };
    assert.equal(await f.run(), 1);
    assert.match(f.errors[0], /worker job is not visible/);
    assert.doesNotMatch(f.errors[0], /temporary GitHub Actions issue|Re-run failed jobs/);
    assert.deepEqual(f.events, fields.status === 'completed'
      ? ['dispatch:100'] : ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
  });
}

for (const [field, value] of Object.entries({
  run_attempt: 2, event: 'push', head_sha: 'c'.repeat(40), display_title: 'changed',
})) {
  test(`confirmed identity changes fail immediately: ${field}`, {timeout: 5000}, async t => {
    const f = fixture(t);
    const started = f.now;
    f.onSleep = milliseconds => {
      if (milliseconds === 60000) f.runs[0][field] = value;
    };
    assert.equal(await f.run(), 1);
    assert.equal(f.now - started, 15000 + 60000);
    assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled']);
    assert.match(f.errors.join('\n'), /identity mismatch/);
    assert.ok(f.errors.some(message => message.includes(`"field":"${field}"`)));
    assert.ok(f.logs.every(message => !message.includes('metadata pending')));
    assert.equal(f.state(), null);
  });
}

for (const method of ['GET', 'POST']) {
  for (const failure of ['network', 'HTTP 503', 'malformed JSON']) {
    for (const recover of [true, false]) {
      test(`${method === 'GET' ? 'read' : 'cancel'} ${failure}: ${recover ? 'recovers' : 'exhausts retries'}`,
        {timeout: 5000}, async t => {
          const f = fixture(t);
          const started = f.now;
          const route = method === 'GET' ? '/actions/runs/7' : '/actions/runs/100/cancel';
          if (method === 'POST') f.runs.push({id: 100, status: 'queued', job: {status: 'queued'}});
          let calls = 0;
          f.beforeRequest = request => {
            if (request.route !== route || request.method !== method) return;
            calls++;
            if (recover && calls === 3) return;
            if (failure === 'network') throw new TypeError('temporary connection failure');
            if (failure === 'malformed JSON') return new Response('{', {status: 200});
            return new Response('', {status: 503, headers: {'x-github-request-id': 'request-123'}});
          };
          const api = require('../lib').client();
          if (recover) {
            const result = await api(route, method);
            assert.deepEqual(result, method === 'GET' ? f.parent : null);
            assert.ok(f.logs.some(message => message.includes('recovered on attempt 3')));
            if (method === 'POST') assert.equal(f.runs[0].status, 'completed');
          } else {
            await assert.rejects(api(route, method), error => {
              assert.ok(error.message.includes(`GitHub ${method} ${route}:`));
              assert.match(error.message, /after 3 attempt\(s\)/);
              if (failure === 'HTTP 503') assert.match(error.message, /HTTP 503.*request ID request-123/);
              else assert.match(error.message, failure === 'network' ? /temporary connection failure/ : /SyntaxError/);
              return true;
            });
            if (method === 'POST') assert.equal(f.runs[0].status, 'queued');
          }
          assert.equal(calls, 3);
          assert.equal(f.now - started, 15000);
          assert.ok(f.events.every(event => !event.startsWith('dispatch:')));
        });
    }
  }
}

test('HTTP 408 reads recover after bounded backoff', {timeout: 5000}, async t => {
  const f = fixture(t);
  const started = f.now;
  let calls = 0;
  f.beforeRequest = request => {
    if (request.route === '/actions/runs/7' && ++calls < 3) {
      return new Response('', {status: 408});
    }
  };
  assert.deepEqual(await require('../lib').client()('/actions/runs/7'), f.parent);
  assert.equal(calls, 3);
  assert.equal(f.now - started, 15000);
});

test('HTTP 503 dispatch is never retried', {timeout: 5000}, async t => {
  const f = fixture(t);
  const started = f.now;
  const route = '/actions/workflows/runner-worker.yml/dispatches';
  f.beforeRequest = request => {
    if (request.route === route) return new Response('', {status: 503});
  };
  await assert.rejects(require('../lib').client()(route, 'POST', {}), /HTTP 503 after 1 attempt\(s\)/);
  assert.equal(f.requests.length, 1);
  assert.equal(f.now, started);
  assert.equal(f.runs.length, 0);
});

for (const condition of ['active', 'completed parent', 'stale source', 'rerun']) {
  test(`child guard: ${condition}`, {timeout: 5000}, async t => {
    const f = fixture(t);
    process.env.GITHUB_RUN_ID = '100';
    if (condition === 'completed parent') f.parent.status = 'completed';
    if (condition === 'stale source') f.source = 'c'.repeat(40);
    if (condition === 'rerun') process.env.GITHUB_RUN_ATTEMPT = '2';
    assert.equal(await f.run('../guard/index'), condition === 'active' ? 0 : 1);
    assert.equal(f.runs.length, 0);
    assert.ok(f.requests.every(request => request.method === 'GET'));
  });
}

test('CPU primary success uses the same coordinator contract', {timeout: 5000}, async t => {
  const f = fixture(t, cpuRunners);
  f.onDispatch = run => f.finish(run, 'success');
  assert.equal(await f.run(), 0);
  assert.deepEqual(f.events, ['dispatch:100', 'completed:100:success']);
  assert.deepEqual(JSON.parse(f.outputs().runner), cpuRunners[0]);
  assert.equal(f.state(), null);
});

const cpuProfiles = [
  ['linux amd64', cpuRunners],
  ['linux arm64', cpuRunners.map(runner => ({...runner, labels: runner.labels.replace('amd64', 'arm64')}))],
  ['windows amd64', cpuRunners.map(runner => ({...runner, labels: runner.labels.replace('linux', 'windows')}))],
  ['memory optimized', cpuRunners.map(runner => ({group: 'nv-cpu-memory', labels: `${runner.labels}m`}))],
  ['general to memory optimized', [cpuRunners[0], {group: 'nv-cpu-memory', labels: 'linux-amd64-cpu32m'}]],
  ['explicit smaller fallback', [...cpuRunners].reverse()],
];
for (const [profile, runners] of cpuProfiles) {
  test(`CPU fallback between different sizes: ${profile}`, {timeout: 5000}, async t => {
    const f = fixture(t, runners);
    f.onDispatch = run => { if (run.id === 101) f.finish(run, 'success'); };
    assert.equal(await f.run(), 0);
    assert.deepEqual(f.events, ['dispatch:100', 'cancel:100', 'completed:100:cancelled',
      'dispatch:101', 'completed:101:success']);
    assert.deepEqual(f.runs.map(run => JSON.parse(run.payload.inputs.runner)), runners);
    assert.deepEqual(JSON.parse(f.outputs().runner), runners[1]);
    assert.equal(f.state(), null);
  });
}

test('CPU queue exhaustion is bounded by the supplied labels', {timeout: 5000}, async t => {
  const f = fixture(t, cpuRunners);
  assert.equal(await f.run(), 1);
  assert.equal(f.runs.length, 2);
  assert.ok(f.runs.every(run => run.conclusion === 'cancelled'));
  assert.match(f.errors.join('\n'), /All runner candidates exhausted/);
  assert.equal(f.state(), null);
});

test('default x86 CPU sizes use ten-minute queues and cancel before each switch', {timeout: 5000}, async t => {
  const runners = [16, 8, 32].map(size => ({
    group: 'nv-cpu-general', labels: `linux-amd64-cpu${size}`,
  }));
  const f = fixture(t, runners);
  delete process.env.INPUT_RUNNERS;
  process.env['INPUT_QUEUE-TIMEOUT-MINUTES'] = '10';
  const started = f.now;
  f.onDispatch = run => { if (run.id === 102) f.finish(run, 'success'); };
  assert.equal(await f.run(), 0);
  assert.equal(f.now - started, 2 * 10 * 60000 + 3 * 15000);
  assert.deepEqual(f.runs.map(run => JSON.parse(run.payload.inputs.runner)), runners);
  assert.deepEqual(f.events, [
    'dispatch:100', 'cancel:100', 'completed:100:cancelled',
    'dispatch:101', 'cancel:101', 'completed:101:cancelled',
    'dispatch:102', 'completed:102:success',
  ]);
  assert.equal(f.outputs().attempts, '3');
  assert.equal(f.state(), null);
});

test('CPU workload failure does not retry on a larger CPU label', {timeout: 5000}, async t => {
  const f = fixture(t, cpuRunners);
  f.onDispatch = run => f.finish(run, 'failure');
  assert.equal(await f.run(), 1);
  assert.equal(f.runs.length, 1);
  assert.match(f.errors.join('\n'), /no workload retry/);
});

test('explicit final re-wait honors its budget and strips policy from runs-on', {timeout: 5000}, async t => {
  const runners = [...cpuRunners, {...cpuRunners[1], 'queue-timeout-minutes': 60}];
  const f = fixture(t, runners);
  const started = f.now;
  assert.equal(await f.run(), 1);
  assert.equal(f.now - started, (1 + 1 + 60) * 60000 + 3 * 15000);
  assert.deepEqual(f.runs.map(run => JSON.parse(run.payload.inputs.runner)),
    [...cpuRunners, cpuRunners[1]]);
  assert.deepEqual(JSON.parse(f.outputs().runner), cpuRunners[1]);
  assert.ok(f.logs.includes('Queue deadline for this candidate: 60 minutes'));
  assert.deepEqual(f.events, [
    'dispatch:100', 'cancel:100', 'completed:100:cancelled',
    'dispatch:101', 'cancel:101', 'completed:101:cancelled',
    'dispatch:102', 'cancel:102', 'completed:102:cancelled',
  ]);
});

for (const [family, runners, duration] of [['cpu', cpuRunners, 10], ['gpu', gpuRunners, 15]]) {
  test(family + ' extended omitted queue deadline uses its family default', {timeout: 5000}, async t => {
    const f = fixture(t, [runners[0]]);
    process.env['INPUT_QUEUE-POLICY'] = 'extended';
    delete process.env['INPUT_QUEUE-TIMEOUT-MINUTES'];
    const started = f.now;
    assert.equal(await f.run(), 1);
    assert.equal(f.now - started, duration * 60000 + 15000);
  });
}

test('terminal re-wait never repeats an acquired failing worker', {timeout: 5000}, async t => {
  const f = fixture(t, [cpuRunners[0], {...cpuRunners[0], 'queue-timeout-minutes': 60}]);
  f.onDispatch = run => f.finish(run, 'failure');
  assert.equal(await f.run(), 1);
  assert.equal(f.runs.length, 1);
  assert.match(f.errors.join('\n'), /no workload retry/);
});

test('terminal re-wait stops if queue cancellation races allocation', {timeout: 5000}, async t => {
  const f = fixture(t, [cpuRunners[0], {...cpuRunners[0], 'queue-timeout-minutes': 60}]);
  f.onCancel = run => { f.acquire(run); f.finish(run, 'cancelled'); };
  assert.equal(await f.run(), 1);
  assert.equal(f.runs.length, 1);
  assert.match(f.errors.join('\n'), /raced execution|ambiguous outcome/);
});

for (const [type, regular, count] of [['cpu-amd64', 10, 3], ['cpu-arm64', 10, 3],
  ['gpu-amd64', 15, 6], ['gpu-amd64-2gpu', 15, 3]]) {
  test(type + ' defaults include the full final sixty-minute re-wait', {timeout: 5000}, async t => {
    const f = fixture(t);
    process.env['INPUT_RUNNER-TYPE'] = type;
    process.env['INPUT_QUEUE-POLICY'] = 'extended';
    delete process.env.INPUT_RUNNERS;
    delete process.env['INPUT_QUEUE-TIMEOUT-MINUTES'];
    const started = f.now;
    assert.equal(await f.run(), 1);
    assert.equal(f.runs.length, count + 1);
    assert.equal(f.now - started, (regular * count + 60) * 60000 + (count + 1) * 15000);
    assert.deepEqual(f.runs.map(run => JSON.parse(run.payload.inputs.runner)), expectedExtendedDefaults[type]);
    assert.ok(f.runs.every(run => run.conclusion === 'cancelled'));
  });
}

test('existing examples-style caller retains six fifteen-minute GPU queues', {timeout: 5000}, async t => {
  const f = fixture(t);
  delete process.env.INPUT_RUNNERS;
  delete process.env['INPUT_QUEUE-POLICY'];
  process.env['INPUT_QUEUE-TIMEOUT-MINUTES'] = '15';
  const started = f.now;
  assert.equal(await f.run(), 1);
  assert.equal(f.now - started, 6 * 15 * 60000 + 6 * 15000);
  assert.deepEqual(f.runs.map(run => JSON.parse(run.payload.inputs.runner)), expectedDefaults['gpu-amd64']);
});

for (const type of ['cpu-amd64', 'gpu-amd64']) {
  test(type + ' existing callers keep ten-minute omitted deadlines', {timeout: 5000}, async t => {
    const f = fixture(t);
    process.env['INPUT_RUNNER-TYPE'] = type;
    delete process.env.INPUT_RUNNERS;
    delete process.env['INPUT_QUEUE-POLICY'];
    delete process.env['INPUT_QUEUE-TIMEOUT-MINUTES'];
    const started = f.now;
    assert.equal(await f.run(), 1);
    const count = expectedDefaults[type].length;
    assert.equal(f.now - started, count * (10 * 60000 + 15000));
    assert.equal(f.runs.length, count);
  });
}

test('extended policy does not append pools to explicit runner lists', {timeout: 5000}, async t => {
  const f = fixture(t, cpuRunners);
  process.env['INPUT_QUEUE-POLICY'] = 'extended';
  assert.equal(await f.run(), 1);
  assert.deepEqual(f.runs.map(run => JSON.parse(run.payload.inputs.runner)), cpuRunners);
});

test('unknown queue policy fails before dispatch', {timeout: 5000}, async t => {
  const f = fixture(t);
  process.env['INPUT_QUEUE-POLICY'] = 'unknown';
  assert.equal(await f.run(), 1);
  assert.equal(f.requests.length, 0);
  assert.match(f.errors.join('\n'), /queue-policy/);
});

const invalidRunners = [
  ['empty list', [], /one to seven candidates/],
  ['null list', null, /one to seven candidates/],
  ['more than seven candidates', [...cpuRunners, ...gpuRunners, ...gpuRunners], /one to seven candidates/],
  ['mixed CPU/GPU', [cpuRunners[0], gpuRunners[0]], /CPU\/GPU family/],
  ['mixed architectures', [cpuRunners[0], {group: 'nv-cpu-general', labels: 'linux-arm64-cpu32'}], /architecture/],
  ['mixed operating systems', [cpuRunners[0], {group: 'nv-cpu-general', labels: 'windows-amd64-cpu32'}], /OS/],
  ['wrong CPU group', [{group: 'nv-cpu-memory', labels: 'linux-amd64-cpu16'}], /matching runner group/],
  ['memory label in general pool', [{group: 'nv-cpu-general', labels: 'linux-amd64-cpu16m'}], /matching runner group/],
  ['CPU label in GPU pool', [{group: 'nv-gpu-general', labels: 'linux-amd64-cpu16'}], /matching runner group/],
  ['different GPU counts', [gpuRunners[0], {group: 'nv-gpu-amd64-h100-2gpu', labels: 'linux-amd64-gpu-h100-latest-2'}], /GPU count/],
  ['duplicate labels', [cpuRunners[0], cpuRunners[0]], /Duplicate runner candidate/],
  ['nonterminal repeat', [cpuRunners[0], {...cpuRunners[0], 'queue-timeout-minutes': 60}, cpuRunners[1]], /Duplicate runner candidate/],
  ['zero candidate deadline', [{...cpuRunners[0], 'queue-timeout-minutes': 0}], /integer from 1 to 60/],
  ['oversized candidate deadline', [{...cpuRunners[0], 'queue-timeout-minutes': 61}], /integer from 1 to 60/],
  ['string candidate deadline', [{...cpuRunners[0], 'queue-timeout-minutes': '60'}], /integer from 1 to 60/],
  ['fractional candidate deadline', [{...cpuRunners[0], 'queue-timeout-minutes': 1.5}], /integer from 1 to 60/],
  ['broad CPU label', [{group: 'nv-cpu-general', labels: 'linux-amd64'}], /specific NVIDIA CPU or GPU label/],
];
for (const [name, runners, expectedError] of invalidRunners) {
  test(`reject ${name} before any API request`, {timeout: 5000}, async t => {
    const f = fixture(t, runners);
    assert.equal(await f.run(), 1);
    assert.equal(f.requests.length, 0);
    assert.equal(f.runs.length, 0);
    assert.match(f.errors.join('\n'), expectedError);
  });
}
