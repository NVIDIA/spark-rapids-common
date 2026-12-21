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

const fs = require('node:fs');
const {setTimeout: sleep} = require('node:timers/promises');

function input(name) {
  const value = process.env[`INPUT_${name.toUpperCase()}`]?.trim();
  if (!value) throw new Error(`Missing input: ${name}`);
  return value;
}

function output(name, value) {
  fs.appendFileSync(process.env.GITHUB_OUTPUT, `${name}=${value}\n`);
}

function save(active) {
  fs.appendFileSync(process.env.GITHUB_STATE, `active=${JSON.stringify(active)}\n`);
}

function fail(error, workerRunUrl) {
  const detail = workerRunUrl ? `${error.message}; worker run: ${workerRunUrl}` : String(error.message);
  const message = detail.replaceAll('%', '%25')
    .replaceAll('\r', '%0D').replaceAll('\n', '%0A');
  console.error(`::error::${message}`);
  process.exitCode = 1;
}

function permitsStorage(headers) {
  return !/\bno-store\b/i.test(headers.get('cache-control') ?? '') &&
    !(headers.get('vary') ?? '').split(',').some(field => field.trim() === '*');
}

function client({conditionalPolling = false} = {}) {
  const token = input('github-token');
  const root = `${process.env.GITHUB_API_URL}/repos/${process.env.GITHUB_REPOSITORY}`;
  const snapshots = new Map();
  return async (path, method = 'GET', body, deadline = Infinity) => {
    const poll = conditionalPolling && method === 'GET' &&
      (path.startsWith('/commits/') || /^\/actions\/runs\/\d+(?:\/attempts\/\d+\/jobs\?[^#]+)?$/.test(path));
    const previous = poll ? snapshots.get(path) : undefined;
    const retrySafe = method === 'GET' || path.endsWith('/cancel');
    const deadlineError = (detail = '') => Object.assign(
      new Error(`GitHub ${method} ${path}: request deadline exhausted; no further API retry${detail}`),
      {code: 'API_DEADLINE'});
    // Do not retry dispatch POSTs: an ambiguous response may already have created a run.
    for (let attempt = 0; ; attempt++) {
      const budgetRemaining = deadline - Date.now();
      if (budgetRemaining < 0) throw deadlineError();
      let response;
      try {
        response = await fetch(`${root}${path}`, {
          method,
          headers: {
            Accept: 'application/vnd.github+json',
            Authorization: `Bearer ${token}`,
            'X-GitHub-Api-Version': '2026-03-10',
            'Content-Type': 'application/json',
            'User-Agent': 'runner-queue-fallback',
            ...(previous && {'If-None-Match': previous.etag}),
          },
          body: body === undefined ? undefined : JSON.stringify(body),
          signal: AbortSignal.timeout(Math.max(1, Math.min(15000, budgetRemaining))),
          redirect: 'error',
        });
        const text = await response.text();
        if (Date.now() > deadline) throw deadlineError();
        const etag = response.headers.get('etag');
        if (response.status === 304 && previous) {
          const matches = etag === null || etag.replace(/^W\//, '') === previous.etag.replace(/^W\//, '');
          if (!matches || !permitsStorage(response.headers)) snapshots.delete(path);
          if (matches) return JSON.parse(previous.text);
        }
        if (response.ok) {
          const result = text.trim() ? JSON.parse(text) : null;
          if (poll) {
            snapshots.delete(path);
            if (response.status === 200 && result !== null && Buffer.byteLength(text) <= 256 * 1024 &&
                /^(?:W\/)?"[\x21\x23-\x7e\x80-\xff]*"$/.test(etag ?? '') &&
                permitsStorage(response.headers)) {
              // Only reuse bytes when GitHub validates them. Do not retain large commits or old workers.
              snapshots.set(path, {etag, text});
              if (snapshots.size > 8) snapshots.delete(snapshots.keys().next().value);
            }
          }
          if (attempt) console.log(`GitHub ${method} ${path}: recovered on attempt ${attempt + 1}`);
          return result;
        }
      } catch (error) {
        if (error.code === 'API_DEADLINE') throw error;
        const cause = String(error.message).replaceAll(token, '***').replace(/[\r\n]/g, ' ').slice(0,300);
        const reason = `${error.cause?.code || error.name}: ${cause}`;
        if (retrySafe && attempt < 2) {
          const wait = (attempt + 1) * 5000;
          if (Date.now() + wait > deadline) throw deadlineError();
          console.log(`GitHub ${method} ${path}: ${reason}; retrying in ${wait / 1000}s`);
          await sleep(wait);
          continue;
        }
        throw new Error(`GitHub ${method} ${path}: request failed after ${attempt + 1} attempt(s)` +
          ` (${reason})`, {cause: error});
      }

      const after = response.headers.get('retry-after');
      const remaining = response.headers.get('x-ratelimit-remaining');
      const reset = response.headers.get('x-ratelimit-reset');
      const rateLimited = response.status === 429 ||
        (response.status === 403 && (remaining === '0' || after !== null));
      const wait = after !== null
        ? (/^\d+$/.test(after) ? Number(after) * 1000 : Date.parse(after) - Date.now())
        : remaining === '0' && reset ? Number(reset) * 1000 - Date.now() + 1000
          : rateLimited ? 30000 : (attempt + 1) * 5000;
      const transient = rateLimited || response.status === 408 || response.status >= 500;
      if (retrySafe && transient && attempt < 2 && Number.isFinite(wait) && wait <= 60000) {
        if (Date.now() + Math.max(1000, wait) > deadline) {
          throw deadlineError(` (HTTP ${response.status}; retry would exceed deadline)`);
        }
        console.log(`GitHub ${method} ${path}: HTTP ${response.status}; retrying in ${Math.max(1, Math.ceil(wait / 1000))}s`);
        await sleep(Math.max(1000, wait));
        continue;
      }
      const error = new Error(`GitHub ${method} ${path}: HTTP ${response.status} after ${attempt + 1} attempt(s)` +
        (rateLimited ? '; API quota unavailable within the bounded backoff window' : '') +
        `; request ID ${response.headers.get('x-github-request-id') || 'unavailable'}`);
      error.status = response.status;
      throw error;
    }
  };
}

async function currentSource(api, ref, sha, deadline = Infinity) {
  if (!/^refs\/(heads|tags|pull)\/.+/.test(ref) || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error('source-ref must be a full ref and source-sha a full lowercase commit SHA');
  }
  const commit = await api(`/commits/${encodeURIComponent(ref)}`, 'GET', undefined, deadline);
  if (commit.sha !== sha) throw new Error('Source ref changed; obtain approval for the new SHA');
}

function requireCommitSha(sha, label) {
  if (typeof sha !== 'string' || !/^[a-f0-9]{40}$/.test(sha)) {
    throw new Error(`Invalid ${label} SHA: ${String(sha)}`);
  }
  return sha;
}

async function workflowBlobSha(api, workflow, commitSha, deadline = Infinity) {
  requireCommitSha(commitSha, 'workflow commit');
  const file = await api(
    `/contents/.github/workflows/${encodeURIComponent(workflow)}?ref=${encodeURIComponent(commitSha)}`,
    'GET', undefined, deadline);
  if (file?.type !== 'file' || typeof file.sha !== 'string' || !/^[a-f0-9]{40}$/.test(file.sha)) {
    throw new Error(`Workflow definition .github/workflows/${workflow} is missing or invalid at ${commitSha}`);
  }
  return file.sha;
}

async function compareCommits(api, baseSha, headSha, deadline = Infinity) {
  requireCommitSha(baseSha, 'base workflow commit');
  requireCommitSha(headSha, 'head workflow commit');
  return api(`/compare/${baseSha}...${headSha}?per_page=1`, 'GET', undefined, deadline);
}

async function verifyFastForward(api, baseSha, headSha, deadline = Infinity) {
  requireCommitSha(baseSha, 'base workflow commit');
  requireCommitSha(headSha, 'head workflow commit');
  if (baseSha === headSha) return;
  const comparison = await compareCommits(api, baseSha, headSha, deadline);
  if (comparison?.status !== 'ahead' || comparison?.merge_base_commit?.sha !== baseSha) {
    throw new Error(`Trusted workflow ref did not fast-forward from ${baseSha} to ${headSha}` +
      ` (status=${String(comparison?.status ?? 'unknown')}, ` +
      `merge_base=${String(comparison?.merge_base_commit?.sha ?? 'unknown')}); restart the coordinator`);
  }
}

async function verifyWorkflowAdvance(api, workflow, previousSha, candidateSha, expectedBlobSha, deadline = Infinity) {
  requireCommitSha(candidateSha, 'workflow ref commit');
  if (candidateSha === previousSha) return previousSha;
  await verifyFastForward(api, previousSha, candidateSha, deadline);
  const blobSha = await workflowBlobSha(api, workflow, candidateSha, deadline);
  if (blobSha !== expectedBlobSha) {
    throw new Error(`Trusted workflow definition .github/workflows/${workflow} changed ` +
      `between ${previousSha} (${expectedBlobSha}) and ${candidateSha} (${blobSha}); restart the coordinator`);
  }
  return candidateSha;
}

const pendingParentStatuses = ['queued', 'requested', 'pending', 'waiting'];
const maxParentJobPages = 10;

function activeParentJob(job, expectedId, expectedAttempt, expectedHeadSha) {
  return Boolean(
    job && typeof job === 'object' &&
    Number.isSafeInteger(job.id) && job.id > 0 &&
    job.run_id === expectedId &&
    job.run_attempt === expectedAttempt &&
    job.head_sha === expectedHeadSha &&
    job.status === 'in_progress' &&
    Object.hasOwn(job, 'conclusion') && job.conclusion === null
  );
}

async function parentHasActiveJob(api, expectedId, expectedAttempt, headSha, deadline) {
  if (typeof headSha !== 'string' || !/^[a-f0-9]{40}$/.test(headSha)) {
    return {active: false, detail: `parent head_sha=${String(headSha ?? null)}`};
  }
  let seen = 0;
  let totalCount = 0;
  for (let page = 1; page <= maxParentJobPages; page++) {
    const path = `/actions/runs/${expectedId}/attempts/${expectedAttempt}/jobs?per_page=100` +
      (page === 1 ? '' : `&page=${page}`);
    const data = await api(path, 'GET', undefined, deadline);
    if (!Array.isArray(data?.jobs) || !Number.isInteger(data?.total_count) ||
        data.total_count < data.jobs.length) {
      throw new Error(`Parent ${expectedId}: invalid attempt ${expectedAttempt} jobs payload`);
    }
    totalCount = data.total_count;
    for (const job of data.jobs) {
      if (activeParentJob(job, expectedId, expectedAttempt, headSha)) {
        return {active: true, jobId: job.id};
      }
    }
    seen += data.jobs.length;
    if (!data.jobs.length || seen >= totalCount) break;
  }
  return {active: false, detail: `no in_progress job in ${seen}/${totalCount} attempt jobs`};
}

async function parentActive(api, id, attempt, startupDeadline = 0, requestDeadline = Infinity) {
  if (!/^\d+$/.test(String(id)) || !/^\d+$/.test(String(attempt))) {
    throw new Error('Invalid parent run identity');
  }
  const expected = {id: Number(id), run_attempt: Number(attempt), status: 'in_progress', conclusion: null};
  const startedAt = Date.now();
  const pollDeadline = Math.min(startupDeadline || Infinity, requestDeadline);
  const budget = Number.isFinite(pollDeadline) ? Math.max(0, pollDeadline - startedAt) : 0;
  let lastObservation = 'no response';
  let waited = false;
  while (true) {
    let parent;
    try {
      parent = await api(`/actions/runs/${id}`, 'GET', undefined, pollDeadline);
    } catch (error) {
      if (error.status !== 404 && error.code !== 'API_DEADLINE') throw error;
      if (!startupDeadline || error.code === 'API_DEADLINE') {
        throw new Error(`Parent ${id}: active check failed ` +
          `(${Math.round((Date.now() - startedAt) / 1000)}s/${budget / 1000}s); ` +
          `expected ${JSON.stringify(expected)}; last observation: ${lastObservation}; ${error.message}`,
          {cause: error});
      }
      lastObservation = error.message;
    }
    if (parent !== undefined) {
      const actual = {
        id: parent?.id ?? null, run_attempt: parent?.run_attempt ?? null,
        status: parent?.status ?? null,
        conclusion: parent?.conclusion === undefined ? '<missing>' : parent.conclusion,
      };
      lastObservation = JSON.stringify(actual);
      const sameIdentity = actual.id === expected.id && actual.run_attempt === expected.run_attempt;
      if (sameIdentity && actual.status === 'in_progress' && actual.conclusion === null) {
        if (waited) {
          console.log(`Parent ${id}: active at the expected attempt after ` +
            `${Math.round((Date.now() - startedAt) / 1000)}s; actual ${lastObservation}`);
        }
        return;
      }
      // Terminal states, identity drift, missing conclusion and unknown statuses fail immediately.
      if (!sameIdentity || actual.conclusion !== null || !pendingParentStatuses.includes(actual.status)) {
        throw new Error('Parent run is no longer active at the expected attempt; ' +
          `expected ${JSON.stringify(expected)}; actual ${lastObservation}`);
      }
      // GitHub can report a queued/pending run status while a sibling job is already running;
      // a live job on the exact parent attempt and head SHA proves this attempt is active.
      let jobCheck;
      try {
        jobCheck = await parentHasActiveJob(api, expected.id, expected.run_attempt, parent.head_sha, pollDeadline);
      } catch (error) {
        if (error.status !== 404 && error.code !== 'API_DEADLINE') throw error;
        if (!startupDeadline || error.code === 'API_DEADLINE') {
          throw new Error(`Parent ${id}: active check failed ` +
            `(${Math.round((Date.now() - startedAt) / 1000)}s/${budget / 1000}s); ` +
            `expected ${JSON.stringify(expected)}; last observation: ${lastObservation}; ${error.message}`,
            {cause: error});
        }
        lastObservation = `${lastObservation}; ${error.message}`;
      }
      if (jobCheck?.active) {
        if (waited || startupDeadline > 0) {
          console.log(`Parent ${id}: active via attempt ${expected.run_attempt} job ${jobCheck.jobId} ` +
            `after ${Math.round((Date.now() - startedAt) / 1000)}s; actual ${lastObservation}`);
        }
        return;
      }
      if (jobCheck) lastObservation = `${lastObservation}; ${jobCheck.detail}`;
      // Grace applies only before confirmation, never to confirmed parent checks.
      if (!startupDeadline) {
        throw new Error('Parent run is no longer active at the expected attempt; ' +
          `expected ${JSON.stringify(expected)}; actual ${lastObservation}`);
      }
    }
    const remaining = pollDeadline - Date.now();
    const progress = `Parent ${id}: startup visibility ` +
      `${Math.round((Date.now() - startedAt) / 1000)}s/${budget / 1000}s; ` +
      `expected ${JSON.stringify(expected)}; last observation: ${lastObservation}`;
    if (remaining <= 0) throw new Error(`${progress}; confirmation timed out; no dispatch or workload allowed`);
    console.log(`${progress}; next poll in ${Math.min(5000, remaining) / 1000}s`);
    waited = true;
    await sleep(Math.min(5000, remaining));
  }
}

function acquired(job) {
  // started_at alone can be populated while queued. Prefer actual allocation/execution evidence.
  return Boolean(job && (job.runner_id || job.runner_name || job.status === 'in_progress' ||
    job.steps?.some(step => step.status === 'in_progress' ||
      (step.status === 'completed' && step.conclusion !== 'skipped'))));
}

async function snapshot(api, active, metadataDeadline = 0, requestDeadline = Infinity) {
  const pending = (message, startupDelay) => {
    if (Date.now() < metadataDeadline) return {metadataPending: message, startupDelay};
    const error = new Error(`Child ${active.id}: ${message}`);
    if (metadataDeadline) Object.assign(error, {code: 'WORKER_METADATA_TIMEOUT', startupDelay});
    throw error;
  };
  let run;
  try {
    run = await api(`/actions/runs/${active.id}`, 'GET', undefined, requestDeadline);
  } catch (error) {
    if (error.status === 404) return pending(error.message);
    throw error;
  }
  const expected = {
    run_attempt: 1, event: 'workflow_dispatch',
    head_sha: active.workflowSha, display_title: active.request,
  };
  const mismatches = Object.entries(expected)
    .filter(([key, value]) => run[key] !== value)
    .map(([field, value]) => ({field, expected: value, actual: run[field] ?? null}));
  const queuedAtStartup = metadataDeadline > 0 && run.id === active.id &&
    run.status === 'queued' && run.conclusion === null;
  if (mismatches.length) {
    const headOnly = mismatches.length === 1 && mismatches[0].field === 'head_sha' &&
      typeof run.head_sha === 'string' && /^[a-f0-9]{40}$/.test(run.head_sha);
    // Allow the caller to verify a dispatch-window fast-forward even on the final startup boundary poll.
    if (headOnly && metadataDeadline > 0) {
      return {
        metadataPending: `identity mismatch: ${JSON.stringify(mismatches)}`,
        observedHeadSha: run.head_sha,
      };
    }
    // Before run-name is populated, GitHub can show the workflow name in both fields.
    const defaultTitle = queuedAtStartup && mismatches.length === 1 && mismatches[0].field === 'display_title' &&
      typeof run.name === 'string' && run.name.trim() && !/^runner-\d+-\d+-/.test(run.name) &&
      run.display_title === run.name;
    return pending(`identity mismatch: ${JSON.stringify(mismatches)}`,
      defaultTitle ? 'with the workflow name instead of the request ID' : undefined);
  }
  let data;
  try {
    data = await api(`/actions/runs/${active.id}/attempts/1/jobs?per_page=100`, 'GET', undefined, requestDeadline);
  } catch (error) {
    if (error.status === 404) return pending(error.message);
    // The run identity has already matched, even if the jobs read is too late.
    if (metadataDeadline && error.code === 'API_DEADLINE') {
      error.childObservation = `run ${run.status}/${String(run.conclusion)}; worker job lookup incomplete`;
    }
    throw error;
  }
  if (!data.jobs.length) {
    const empty = queuedAtStartup && Array.isArray(data.jobs) && data.total_count === 0;
    return pending('worker job is not visible in the GitHub API', empty ? 'with no jobs visible' : undefined);
  }
  if (data.total_count > 1 || data.jobs.some(job => job.name !== 'worker')) {
    throw new Error('Child workflow must contain exactly one job named worker, without a matrix');
  }
  if (data.jobs.some(job => !job.labels?.includes(active.runner.labels))) {
    throw new Error('Child job did not request the selected runner label');
  }
  return {run, job: data.jobs[0]};
}

async function confirmCompletion(api, active, state, executionDeadline, ensureCurrent) {
  const startedAt = Date.now();
  const deadline = Math.min(startedAt + 120000, executionDeadline);
  const successful = {};
  let observation;
  try {
    while (true) {
      const {run, job} = state;
      observation = `run ${run.status}/${String(run.conclusion)}; ` +
        `worker ${job.status}/${String(job.conclusion)}`;
      // Never turn a terminal error or malformed result into a visibility delay.
      // Execution evidence is recorded independently; run success cannot replace it.
      if (![run, job].every(value => ['queued', 'in_progress', 'completed'].includes(value.status) &&
          (value.conclusion === null || value.conclusion === 'success'))) {
        throw new Error('non-success or invalid completion state');
      }
      await ensureCurrent(deadline, job);
      // Preserve each successful terminal view, but only after validating the latest view.
      if (run.status === 'completed' && run.conclusion === 'success') successful.run = run;
      if (job.status === 'completed' && job.conclusion === 'success') successful.job = job;
      if (successful.run && successful.job) return successful;
      const remaining = deadline - Date.now();
      const progress = `Completion confirmation: child ${active.id}; ` +
        `elapsed ${Math.round((Date.now() - startedAt) / 1000)}s/` +
        `${Math.max(0, deadline - startedAt) / 1000}s; ${observation}`;
      if (remaining <= 0) throw new Error(`${progress}; confirmation timed out`);
      console.log(`${progress}; next poll in ${Math.min(5000, remaining) / 1000}s`);
      await sleep(Math.min(5000, remaining));
      state = await snapshot(api, active, 0, deadline);
    }
  } catch (error) {
    throw new Error(`Worker ${active.id}: completion confirmation failed; ${observation}; ` +
      `${error.message}; no workload retry`, {cause: error});
  }
}

async function cancel(api, id, queuedWorker = null, requestDeadline = Infinity) {
  const startedAt = Date.now();
  const deadline = Math.min(startedAt + 120000, requestDeadline);
  const run = await api(`/actions/runs/${id}`, 'GET', undefined, deadline);
  if (queuedWorker && !((run.status === 'queued' && run.conclusion === null) ||
      (run.status === 'completed' && (run.conclusion === null || run.conclusion === 'cancelled')))) {
    throw new Error(`Queue cancellation observed a non-cancelled or invalid result; no fallback; ` +
      `child ${id}; run ${run.status}/${String(run.conclusion)}`);
  }
  if (run.status === 'completed' && !queuedWorker) return;
  if (run.status !== 'completed') {
    try {
      await api(`/actions/runs/${id}/cancel`, 'POST', undefined, deadline);
    } catch (error) {
      // 409 can mean the run finished between GET and POST. Still confirm completion below.
      if (error.status !== 409) throw error;
    }
  }
  let lastObservation = '';
  while (true) {
    let progress;
    if (queuedWorker) {
      // Run and job cancellation metadata can converge at different times.
      let state;
      try {
        state = await snapshot(api, queuedWorker, 0, deadline);
      } catch (error) {
        if (error.code !== 'API_DEADLINE') throw error;
        lastObservation += `; ${error.message}`;
        break;
      }
      const {run, job} = state;
      const execution = acquired(job);
      lastObservation = `run ${run.status}/${run.conclusion ?? 'pending'}; ` +
        `worker ${job.status}/${job.conclusion ?? 'pending'}; runner_id=${job.runner_id ?? 0}; ` +
        `runner_name=${JSON.stringify(job.runner_name ?? '')}; execution_detected=${execution}`;
      progress = `Cancel confirmation: child ${id}; elapsed ${Math.round((Date.now() - startedAt) / 1000)}s/120s; ${lastObservation}`;
      if (execution) {
        throw new Error(`Queue cancellation raced execution; no fallback; ${progress}`);
      }
      if ((run.conclusion !== null && run.conclusion !== 'cancelled') ||
          (job.conclusion !== null && job.conclusion !== 'cancelled')) {
        throw new Error(`Queue cancellation ended with a non-cancelled result; no fallback; ${progress}`);
      }
      if (run.status === 'completed' && run.conclusion === 'cancelled' &&
          job.status === 'completed' && job.conclusion === 'cancelled') {
        console.log(`${progress}; cancellation confirmed; polling finished`);
        return;
      }
    } else {
      try {
        const observed = await api(`/actions/runs/${id}`, 'GET', undefined, deadline);
        if (observed.status === 'completed') return;
        lastObservation = `run ${observed.status}/${String(observed.conclusion)}`;
      } catch (error) {
        if (error.code !== 'API_DEADLINE') throw error;
        lastObservation += `; ${error.message}`;
        break;
      }
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    if (progress) console.log(`${progress}; next poll in ${Math.min(5000, remaining) / 1000}s`);
    await sleep(Math.min(5000, remaining));
  }
  throw new Error(`Cancellation unconfirmed for child ${id} after ${Math.round((Date.now() - startedAt) / 1000)}s` +
    ` (${Math.max(0, deadline - startedAt) / 1000}s confirmation window); do not retry while cleanup is unconfirmed` +
    (lastObservation ? `; last observation: ${lastObservation}` : ''));
}

async function cleanup(api, active) {
  if (!active) return;
  if (active.id) {
    await cancel(api, active.id);
    return;
  }
  // Recover only our unique request if dispatch succeeded but its response was lost.
  const deadline = Date.now() + 120000;
  do {
    const query = new URLSearchParams({
      event: 'workflow_dispatch', created: `>=${active.created}`, per_page: '100',
    });
    for (let page = 1; page <= 10; page++) {
      let data;
      try {
        data = await api(`/actions/workflows/${encodeURIComponent(active.workflow)}/runs?${query}&page=${page}`,
          'GET', undefined, deadline);
      } catch (error) {
        throw new Error(`Dispatch outcome unknown for ${active.request}; ${error.message}`, {cause: error});
      }
      const matches = data.workflow_runs.filter(run => run.display_title === active.request);
      if (matches.length) {
        for (const run of matches) await cancel(api, run.id, null, deadline);
        return;
      }
      if (page * 100 >= data.total_count) break;
      if (page === 10) throw new Error('Cannot enumerate all runs for ambiguous dispatch cleanup');
    }
    const remaining = deadline - Date.now();
    if (remaining <= 0) break;
    await sleep(Math.min(5000, remaining));
  } while (Date.now() < deadline);
  throw new Error(`Dispatch outcome unknown for ${active.request}; check the child workflow manually`);
}

module.exports = {input, output, save, fail, client, currentSource, parentActive,
  requireCommitSha, workflowBlobSha, compareCommits, verifyFastForward, verifyWorkflowAdvance,
  acquired, snapshot, confirmCompletion, cancel, cleanup, sleep};
