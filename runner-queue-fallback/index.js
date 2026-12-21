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
const {randomUUID} = require('node:crypto');
const {input, output, save, fail, client, currentSource, parentActive,
  requireCommitSha, workflowBlobSha, compareCommits, verifyFastForward, verifyWorkflowAdvance,
  acquired, snapshot, confirmCompletion, cancel, cleanup, sleep} = require('./lib');

// Linux defaults from enterprise-runner-configuration's runner catalog and Spark grants.
// Keep architectures and GPU counts separate; consumers may have narrower grants.
const defaultRunners = {
  'cpu-amd64': [16, 8, 32].map(size => ({
    group: 'nv-cpu-general', labels: `linux-amd64-cpu${size}`,
  })),
  'cpu-arm64': [16, 8, 32].map(size => ({
    group: 'nv-cpu-general', labels: `linux-arm64-cpu${size}`,
  })),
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
};

// Extended waits are opt-in so existing coordinators retain their timeout budgets.
const finalQueueLabels = {
  'cpu-amd64': 'linux-amd64-cpu32',
  'cpu-arm64': 'linux-arm64-cpu32',
  'gpu-amd64': 'linux-amd64-gpu-rtxpro6000-latest-1',
  'gpu-amd64-2gpu': 'linux-amd64-gpu-rtxpro6000-latest-2',
};

function minutes(name, maximum, defaultValue) {
  const value = Number(process.env['INPUT_' + name.toUpperCase()]?.trim() || defaultValue);
  if (!Number.isInteger(value) || value < 1 || value > maximum) {
    throw new Error(`${name} must be an integer from 1 to ${maximum}`);
  }
  return value * 60000;
}

function childPollDelay(remaining) {
  // Reserve a final round of reads without polling back-to-back near expiry.
  const readBudget = 2000;
  if (remaining <= readBudget) return remaining;
  return Math.min(5000, Math.max(1000, remaining - readBudget));
}

function metadataTimeout(observation, startupDelay) {
  if (startupDelay) {
    return `Worker startup timed out after 120s. This may be a temporary GitHub Actions issue. ` +
      `The run was queued ${startupDelay}. This timeout does not indicate a test failure or runner shortage. ` +
      `Retry later only after both runs finish, cleanup is confirmed and you verify no workload started. ` +
      `Use "Re-run failed jobs" on the parent workflow only; last observation: ${observation}`;
  }
  return `Worker metadata did not become valid within the 120s startup window; last observation: ${observation}`;
}

function candidates() {
  const requestedType = input('runner-type');
  const type = ['cpu', 'gpu'].includes(requestedType) ? `${requestedType}-amd64` : requestedType;
  if (!Object.hasOwn(defaultRunners, type)) {
    throw new Error(`runner-type must be cpu, gpu, or one of: ${Object.keys(defaultRunners).join(', ')}`);
  }
  const configured = process.env.INPUT_RUNNERS?.trim();
  const policy = process.env['INPUT_QUEUE-POLICY']?.trim() || 'standard';
  if (!['standard', 'extended'].includes(policy)) {
    throw new Error('queue-policy must be standard or extended');
  }
  let runners = configured ? JSON.parse(configured) : defaultRunners[type];
  if (!configured && policy === 'extended' && Object.hasOwn(finalQueueLabels, type)) {
    runners = [...runners, {
      ...runners.find(runner => runner.labels === finalQueueLabels[type]),
      'queue-timeout-minutes': 60,
    }];
  }
  if (!Array.isArray(runners) || runners.length < 1 || runners.length > 7) {
    throw new Error('runners must contain one to seven candidates');
  }
  let shape;
  const seen = new Set();
  for (const [index, runner] of runners.entries()) {
    if (!runner || !['group,labels', 'group,labels,queue-timeout-minutes'].includes(Object.keys(runner).sort().join(',')) ||
        typeof runner.group !== 'string' || typeof runner.labels !== 'string') {
      throw new Error('Each candidate must have group and labels strings, with an optional queue-timeout-minutes');
    }
    const queueMinutes = runner['queue-timeout-minutes'];
    if (Object.hasOwn(runner, 'queue-timeout-minutes') &&
        (!Number.isInteger(queueMinutes) || queueMinutes < 1 || queueMinutes > 60)) {
      throw new Error('Candidate queue-timeout-minutes must be an integer from 1 to 60');
    }
    const gpu = runner.labels.match(/^(linux|windows|wsl)-(amd64|arm64)-gpu-[a-z0-9]+-(earliest|latest)-([1-9][0-9]*)$/);
    const cpu = runner.labels.match(/^(linux|windows)-(amd64|arm64)-cpu([1-9][0-9]*)(m?)$/);
    let current;
    if (gpu && /^nv-gpu-[a-z0-9-]+$/.test(runner.group)) {
      current = `${gpu[1]}:${gpu[2]}:gpu:${gpu[4]}`;
    } else if (cpu && runner.group === (cpu[4] ? 'nv-cpu-memory' : 'nv-cpu-general')) {
      // CPU sizes may differ; the caller must choose candidates that meet the workload's needs.
      current = `${cpu[1]}:${cpu[2]}:cpu`;
    } else {
      throw new Error('Use a specific NVIDIA CPU or GPU label with its matching runner group');
    }
    if (shape && shape !== current) {
      throw new Error('Fallback must preserve OS, architecture, CPU/GPU family and GPU count');
    }
    shape = current;
    // Only an explicit final re-wait may repeat a pool; execution is still never retried.
    if (seen.has(runner.labels) && (index !== runners.length - 1 || queueMinutes === undefined ||
        !runners.slice(0, index).some(previous => previous.labels === runner.labels && previous.group === runner.group))) {
      throw new Error('Duplicate runner candidate requires an explicit final queue-timeout-minutes and the same group');
    }
    seen.add(runner.labels);
  }
  const [, architecture, family, count] = shape.split(':');
  const actualType = `${family}-${architecture}${family === 'gpu' && count !== '1' ? `-${count}gpu` : ''}`;
  if (actualType !== type) {
    throw new Error(`runners must match runner-type ${type}: CPU/GPU family, architecture and GPU count`);
  }
  console.log(`Using ${configured ? 'explicit runners' : 'shared defaults'} for ${type}: ${runners.map(runner => runner.labels).join(' -> ')}`);
  return {runners, queueDefault: policy === 'extended' && type.startsWith('gpu-') ? 15 : 10};
}

async function main() {
  const {runners, queueDefault} = candidates();
  const defaultQueueLimit = minutes('queue-timeout-minutes', 60, queueDefault);
  const executionLimit = minutes('execution-timeout-minutes', 300);
  const workflow = input('workflow');
  if (!/^[A-Za-z0-9_.-]+\.ya?ml$/.test(workflow)) throw new Error('workflow must be a YAML filename');
  const workflowRef = input('workflow-ref');
  if (workflowRef.includes('refs/pull/')) throw new Error('workflow-ref must not be a PR ref');
  const sourceRef = input('source-ref');
  const sourceSha = input('source-sha');
  const sourcePolicy = process.env['INPUT_SOURCE-POLICY']?.trim() || 'current';
  if (!['current', 'pinned-after-start'].includes(sourcePolicy)) {
    throw new Error('source-policy must be current or pinned-after-start');
  }
  const pinAfterStart = sourcePolicy === 'pinned-after-start';
  const workload = JSON.parse(input('workload'));
  if (!workload || Array.isArray(workload) || typeof workload !== 'object') {
    throw new Error('workload must be a JSON object');
  }
  const api = client({conditionalPolling: true});
  const parentId = process.env.GITHUB_RUN_ID;
  const parentAttempt = process.env.GITHUB_RUN_ATTEMPT;
  let workflowSha = requireCommitSha(
    (await api(`/commits/${encodeURIComponent(workflowRef)}`)).sha, 'workflow ref commit');
  const expectedWorkflowBlobSha = await workflowBlobSha(api, workflow, workflowSha);
  let parentConfirmed = false;
  const ensureCurrent = async (sourceMayAdvance = false, deadline = Infinity) => {
    await parentActive(api, parentId, parentAttempt, parentConfirmed ? 0 : Date.now() + 120000, deadline);
    parentConfirmed = true;
    if (!sourceMayAdvance) await currentSource(api, sourceRef, sourceSha, deadline);
  };
  const report = (active, outcome, queuedAt) => {
    const wait = queuedAt ? `; observed queue wait ${Math.round((Date.now() - queuedAt) / 1000)}s` : '';
    const line = `${active.runner.labels}: ${outcome}${wait}; child ${active.id}`;
    const logUrl = active.jobUrl || active.url;
    const logLabel = active.jobUrl ? 'View worker job logs here' : 'Job link unavailable; view worker run here';
    console.log(line);
    console.log(`${logLabel}: ${logUrl}`);
    if (process.env.GITHUB_STEP_SUMMARY) {
      fs.appendFileSync(process.env.GITHUB_STEP_SUMMARY,
        `- ${line} ([${logLabel}](${logUrl}); [Worker artifacts](${active.url}))\n`);
    }
  };

  let active = null;
  try {
    for (let i = 0; i < runners.length; i++) {
      const candidate = runners[i];
      const queueLimit = candidate['queue-timeout-minutes'] === undefined ?
        defaultQueueLimit : candidate['queue-timeout-minutes'] * 60000;
      await ensureCurrent();
      const currentWorkflowSha = requireCommitSha(
        (await api(`/commits/${encodeURIComponent(workflowRef)}`)).sha, 'workflow ref commit');
      if (currentWorkflowSha !== workflowSha) {
        workflowSha = await verifyWorkflowAdvance(
          api, workflow, workflowSha, currentWorkflowSha, expectedWorkflowBlobSha);
        console.log(`Trusted workflow ref ${workflowRef} fast-forwarded to ${workflowSha}` +
          ` with unchanged .github/workflows/${workflow}`);
      }
      active = {
        workflow, workflowSha, runner: {group: candidate.group, labels: candidate.labels},
        request: `runner-${parentId}-${parentAttempt}-${randomUUID()}`,
        // Run timestamps have second precision; allow for rounding and small clock skew.
        created: new Date(Date.now() - 60000).toISOString(),
      };
      save(active);
      const dispatch = await api(`/actions/workflows/${encodeURIComponent(workflow)}/dispatches`, 'POST', {
        ref: workflowRef,
        inputs: {
          'request-id': active.request,
          'parent-run-id': parentId,
          'parent-run-attempt': parentAttempt,
          'source-ref': sourceRef,
          'source-sha': sourceSha,
          runner: JSON.stringify(active.runner),
          workload: JSON.stringify(workload),
        },
      });
      if (!dispatch?.workflow_run_id) throw new Error('Dispatch did not return a run ID');
      active.id = dispatch.workflow_run_id;
      active.url = `${process.env.GITHUB_SERVER_URL}/${process.env.GITHUB_REPOSITORY}/actions/runs/${active.id}`;
      save(active);
      output('run-id', active.id);
      output('run-url', active.url);
      output('runner', JSON.stringify(active.runner));
      output('attempts', i + 1);
      console.log(`Candidate ${i + 1}/${runners.length}: ${active.runner.labels}; ${active.url}`);

      const dispatchedAt = Date.now();
      console.log('Queue deadline for this candidate: ' + queueLimit / 60000 + ' minutes');
      const jobDeadline = dispatchedAt + 120000;
      console.log(`Child ${active.id}: first metadata poll in 15s (within the 120s startup window)`);
      await sleep(15000);
      let identityConfirmed = false;
      const verifiedObserved = new Set();
      const verifiedLagTips = new Set();
      let queuedAt;
      let startedAt;
      let statusSyncDeadline;
      let pendingSyncDeadline = Infinity;
      let pendingObservation;
      let startupDelay;
      let pendingState;
      let pollRound = 0;
      const pollTimeout = () => identityConfirmed
        ? `Child ${active.id}: run/job sync timed out; Child state ${pendingObservation} is not a runner queue; no fallback`
        : metadataTimeout(`Child ${active.id}: ${pendingObservation ?? 'first poll delayed'}`, startupDelay);
      const observeWorker = job => {
        const jobUrl = job?.html_url || (job?.id ? `${active.url}/job/${job.id}` : null);
        if (jobUrl && jobUrl !== active.jobUrl) {
          active.jobUrl = jobUrl;
          save(active);
        }
        if (acquired(job) && !startedAt) {
          startedAt = Date.now();
          report(active, 'runner acquired; fallback disabled', queuedAt);
          if (pinAfterStart) {
            console.log(`Source pinned to ${sourceSha}; later source-ref changes will not stop this worker`);
          }
        }
      };
      while (true) {
        pollRound++;
        const pollRequestDeadline = identityConfirmed ? pendingSyncDeadline : jobDeadline;
        pendingSyncDeadline = Infinity;
        // A late timer is a child timeout, not a failed parent check. Allow the exact boundary poll.
        if (Date.now() > pollRequestDeadline) throw new Error(pollTimeout());
        let state;
        try {
          await ensureCurrent(pinAfterStart, pollRequestDeadline);
          state = pendingState ?? await snapshot(
            api, active, identityConfirmed ? 0 : jobDeadline, pollRequestDeadline);
          pendingState = undefined;
          if (!identityConfirmed && state.observedHeadSha) {
            pendingObservation = state.metadataPending;
            startupDelay = undefined;
            const observedSha = state.observedHeadSha;
            if (!verifiedObserved.has(observedSha)) {
              await verifyWorkflowAdvance(
                api, workflow, active.workflowSha, observedSha, expectedWorkflowBlobSha, jobDeadline);
              verifiedObserved.add(observedSha);
            }
            const tipSha = requireCommitSha(
              (await api(`/commits/${encodeURIComponent(workflowRef)}`, 'GET', undefined, jobDeadline)).sha,
              'workflow ref commit');
            let tipLags = tipSha === active.workflowSha || verifiedLagTips.has(`${observedSha}:${tipSha}`);
            if (!tipLags && tipSha !== observedSha) {
              const comparison = await compareCommits(api, observedSha, tipSha, jobDeadline);
              const tipAhead = comparison?.status === 'ahead' && comparison?.merge_base_commit?.sha === observedSha;
              if (!tipAhead) {
                // Accept intermediate lag strictly along active.workflowSha -> tipSha -> observedSha.
                if (comparison?.status === 'behind' && comparison?.merge_base_commit?.sha === tipSha) {
                  await verifyFastForward(api, active.workflowSha, tipSha, jobDeadline);
                  verifiedLagTips.add(`${observedSha}:${tipSha}`);
                  tipLags = true;
                } else {
                  throw new Error(`Trusted workflow ref did not fast-forward from ${observedSha} to ${tipSha}` +
                    ` (status=${String(comparison?.status ?? 'unknown')}, ` +
                    `merge_base=${String(comparison?.merge_base_commit?.sha ?? 'unknown')}); restart the coordinator`);
                }
              }
            }
            if (tipLags) {
              // Wait for workflow-ref visibility if /commits lags behind the dispatch commit.
              if (Date.now() >= jobDeadline) {
                throw new Error(`Trusted workflow ref ${workflowRef} did not expose dispatched commit ` +
                  `${observedSha} (still at ${tipSha})`);
              }
            } else {
              workflowSha = active.workflowSha = observedSha;
              save(active);
              console.log(`Child ${active.id}: accepted fast-forwarded workflow commit ${observedSha}` +
                ` with unchanged .github/workflows/${workflow}`);
              state = await snapshot(api, active, jobDeadline, jobDeadline);
            }
          }
          // A successful snapshot supersedes the previous poll even if the source check is late.
          pendingObservation = state.metadataPending;
          startupDelay = state.startupDelay;
          // An opted-in worker may have started before this poll sees the new source.
          if (pinAfterStart && !startedAt && (state.metadataPending || !acquired(state.job))) {
            await currentSource(api, sourceRef, sourceSha, pollRequestDeadline);
          }
        } catch (error) {
          const request = error.cause ?? error;
          if (request.childObservation) {
            pendingObservation = request.childObservation;
            startupDelay = undefined;
          }
          if (pendingObservation && request.code === 'API_DEADLINE') {
            const message = Date.now() >= pollRequestDeadline
              ? `${pollTimeout()}; ${request.message}`
              : `${error.message}; last observation: Child ${active.id}: ${pendingObservation}`;
            throw new Error(message, {cause: error});
          }
          if (error.code === 'WORKER_METADATA_TIMEOUT') {
            throw new Error(metadataTimeout(error.message, error.startupDelay), {cause: error});
          }
          throw error;
        }
        let {run, job, metadataPending} = state;
        const progress = `Poll #${pollRound}: child ${active.id}; elapsed ${Math.round((Date.now() - dispatchedAt) / 1000)}s`;
        if (metadataPending) {
          const remaining = jobDeadline - Date.now();
          if (remaining <= 0) throw new Error(pollTimeout());
          const wait = childPollDelay(remaining);
          console.log(`${progress}; metadata pending (120s startup window): ${metadataPending}; next poll in ${wait / 1000}s`);
          await sleep(wait);
          continue;
        }
        identityConfirmed = true;
        observeWorker(job);
        if (run.status === 'completed' || job?.status === 'completed' ||
            (startedAt && (run.conclusion === 'success' || job?.conclusion === 'success'))) {
          if (run.conclusion === 'success' || run.conclusion === null) {
            // Run and job APIs can publish completion at different times.
            ({run, job} = await confirmCompletion(api, active, state, (startedAt ?? Date.now()) + executionLimit,
              async (deadline, observedJob) => {
                observeWorker(observedJob);
                await ensureCurrent(pinAfterStart && Boolean(startedAt), deadline);
              }));
          }
          console.log(`${progress}; run completed/${run.conclusion}; worker ${job?.conclusion}; polling finished`);
          report(active, `completed: ${run.conclusion}`, undefined);
          if (run.conclusion !== 'success' || job?.status !== 'completed' ||
              job?.conclusion !== 'success' || !startedAt) {
            throw new Error(`Worker ${active.id}: ${run.conclusion}; ` +
              `worker ${job?.status}/${job?.conclusion}; no workload retry`);
          }
          active = null;
          save(null);
          return;
        }
        if (run.conclusion !== null || (job && job.conclusion !== null)) {
          throw new Error(`Child ${active.id}: non-completed state has unexpected conclusion ` +
            `(run ${run.status}/${String(run.conclusion)}; worker ${job?.status}/${String(job?.conclusion)}); no fallback`);
        }
        if (startedAt) {
          if (Date.now() - startedAt >= executionLimit) {
            throw new Error(`Worker ${active.id}: execution timeout; no fallback`);
          }
        } else if (statusSyncDeadline === undefined && run.status === 'queued' && job?.status === 'queued') {
          queuedAt ??= Date.now();
          if (Date.now() - queuedAt >= queueLimit) {
            // Re-read immediately before cancellation, then inspect allocation again after it.
            const latest = await snapshot(api, active);
            observeWorker(latest.job);
            if (latest.run.status === 'completed' || latest.job?.status === 'completed' ||
                (startedAt && (latest.run.conclusion === 'success' || latest.job?.conclusion === 'success'))) {
              // Process known completion before another API view can regress to queued.
              pendingState = latest;
              continue;
            }
            if (latest.run.conclusion !== null || (latest.job && latest.job.conclusion !== null)) {
              throw new Error(`Child ${active.id}: non-completed state has unexpected conclusion ` +
                `(run ${latest.run.status}/${String(latest.run.conclusion)}; worker ${latest.job?.status}/${String(latest.job?.conclusion)}); no fallback`);
            }
            if (startedAt) continue;
            if (latest.run.status === 'in_progress' && latest.job?.status === 'queued') {
              // Run transitioned to in_progress ahead of job allocation visibility; reconcile without fallback.
              pendingSyncDeadline = (statusSyncDeadline ??= Date.now() + 120000);
              pendingObservation = `${latest.run.status}/${latest.job.status}`;
              pendingState = latest;
              continue;
            }
            if (latest.run.status !== 'queued' || latest.job?.status !== 'queued') {
              throw new Error('Child left the runner queue; no fallback');
            }
            await cancel(api, active.id, active);
            report(active, 'queue timeout; cancellation confirmed', queuedAt);
            active = null;
            save(null);
            break;
          }
        } else if (job?.status === 'queued' && (run.status === 'in_progress' ||
            (statusSyncDeadline !== undefined && run.status === 'queued') ||
            (statusSyncDeadline === undefined && ['requested', 'pending', 'waiting'].includes(run.status) &&
              Date.now() < jobDeadline))) {
          // Reconcile transient run/job status lag without counting it toward queue fallback.
          // Once run.status=in_progress is observed, never treat a stale queued view as fallback-eligible.
          const syncDeadline = run.status === 'in_progress' || statusSyncDeadline !== undefined
            ? (statusSyncDeadline ??= Date.now() + 120000)
            : jobDeadline;
          pendingObservation = `${run.status}/${job.status}`;
          const remaining = syncDeadline - Date.now();
          if (remaining <= 0) throw new Error(pollTimeout());
          pendingSyncDeadline = syncDeadline;
          const wait = childPollDelay(remaining);
          console.log(`${progress}; run ${run.status}; worker ${job.status}; waiting for run/job status to align; next poll in ${wait / 1000}s`);
          await sleep(wait);
          continue;
        } else if (job) {
          throw new Error(`Child state ${run.status}/${job.status} is not a runner queue; no fallback`);
        }
        console.log(`${progress}; run ${run.status}; worker ${job?.status}; next poll in 60s (1 minute)`);
        await sleep(60000);
      }
    }
    throw new Error('All runner candidates exhausted their queue deadlines');
  } catch (error) {
    // Keep the primary failure visible even if cleanup encounters a separate API error.
    fail(error, active?.jobUrl ? undefined : active?.url);
    if (active?.id) report(active, `failed: ${error.message}`);
  } finally {
    // The post action covers parent cancellation that terminates this process before finally runs.
    try {
      await cleanup(api, active);
      if (active?.id) report(active, 'cleanup confirmed; child is no longer running');
      save(null);
    } catch (error) {
      if (active?.id) report(active, `cleanup unconfirmed: ${error.message}; check the child run`);
      throw error;
    }
  }
}

if (require.main === module) main().catch(fail);

module.exports = main;
