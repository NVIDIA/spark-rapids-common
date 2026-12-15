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

const {posix: {matchesGlob}} = require('node:path');

const validJob = job => typeof job === 'string' && /^[a-zA-Z_][a-zA-Z0-9_-]*$/.test(job);

function selectSuites(files, config) {
  if (!Array.isArray(files) || files.some(file => !file ||
    typeof file.filename !== 'string' || !file.filename ||
    (file.previous_filename !== undefined && typeof file.previous_filename !== 'string'))) {
    throw new Error('Invalid PR file metadata');
  }
  const validPaths = (paths, {globs = false, allFiles = false} = {}) => Array.isArray(paths) &&
    paths.every(path => typeof path === 'string' && path.length > 0 &&
      !path.startsWith('/') && !path.startsWith('!') && !path.includes('..') &&
      !path.includes('\\') && (globs || (allFiles && path === '**') || !/[?*]/.test(path)));
  const sharedPaths = config?.shared_paths === undefined ? [] : config.shared_paths;
  if (!config || !validPaths(sharedPaths) || !config.suites ||
      typeof config.suites !== 'object' || Array.isArray(config.suites) ||
      Object.keys(config.suites).length === 0) {
    throw new Error('Invalid suite catalog');
  }
  const changed = files.flatMap(file => [file.filename, file.previous_filename].filter(Boolean));
  const matches = (file, path) => path.endsWith('/') ? file.startsWith(path) : file === path;
  const shared = changed.some(file => sharedPaths.some(path => matches(file, path)));
  return Object.entries(config.suites).filter(([name, suite]) => {
    if (!/^[a-z][a-z0-9-]*$/.test(name) || !suite ||
        (suite.paths !== undefined &&
          (!validPaths(suite.paths, {allFiles: true}) || suite.paths.length === 0)) ||
        !Array.isArray(suite.jobs) || suite.jobs.length === 0 ||
        !suite.jobs.every(validJob) || new Set(suite.jobs).size !== suite.jobs.length) {
      throw new Error(`Invalid suite: ${name}`);
    }
    if (suite.exclude_paths !== undefined && !validPaths(suite.exclude_paths, {globs: true})) {
      throw new Error(`Suite ${name}: exclude_paths must be an array of relative paths or glob patterns`);
    }
    if (suite.enabled !== undefined && typeof suite.enabled !== 'boolean') {
      throw new Error(`Suite ${name}: enabled must be a boolean`);
    }
    if (suite.comment !== undefined && typeof suite.comment !== 'string') {
      throw new Error(`Suite ${name}: comment must be a string`);
    }
    if (suite.enabled === false && !suite.comment?.trim()) {
      throw new Error(`Suite ${name}: disabling a suite requires a nonempty comment`);
    }
    // Filter each path, not the whole PR; shared changes and either side of a rename still count.
    return suite.enabled !== false && (shared || changed.some(file =>
      (suite.paths === undefined || suite.paths.some(path => path === '**' || matches(file, path))) &&
      !suite.exclude_paths?.some(path => matches(file, path) ||
        matchesGlob(file, path.endsWith('/') ? `${path}**` : path))));
  }).map(([name]) => name);
}

function pullNumber(context) {
  if (context.eventName === 'pull_request') {
    const number = context.payload?.pull_request?.number;
    if (Number.isSafeInteger(number) && number > 0) return number;
    throw new Error('Suite selection requires a valid pull_request number');
  }
  const match = context.eventName === 'push' &&
    /^refs\/heads\/pull-request\/([1-9][0-9]*)$/.exec(context.ref || '');
  if (!match) throw new Error('Suite selection requires pull_request or a push to pull-request/<number>');
  return Number(match[1]);
}

function isClosedEventPr(pr, context) {
  if (pr.state !== 'closed' || !/^[0-9a-f]{40}$/.test(pr.head.sha) ||
      !/^[0-9a-f]{40}$/.test(pr.base.sha)) return false;
  // A PR merged before startup can have the target branch ref instead of the test merge ref.
  const pullRef = `refs/pull/${pr.number}`;
  const refs = [undefined, '', `${pullRef}/merge`, `${pullRef}/head`];
  if (pr.merged === true) refs.push(`refs/heads/${pr.base.ref}`);
  if (!refs.includes(context.ref)) return false;
  const repo = `${context.repo.owner}/${context.repo.repo}`;
  const eventPr = context.payload.pull_request;
  return pr.base.repo?.full_name === repo && eventPr.base?.repo?.full_name === repo &&
    Boolean(pr.head.repo?.full_name) && pr.head.repo.full_name === eventPr.head?.repo?.full_name;
}

async function assertNoOpenHead(github, repo, sha) {
  const {data, headers} = await github.rest.pulls.list({...repo, state: 'open', per_page: 100, page: 1});
  if (!Array.isArray(data) || data.length >= 100 || !headers || Object.hasOwn(headers, 'link')) {
    throw new Error('Open PR inventory not confirmed in one page; refusing to skip suites');
  }
  if (data.some(pull => !/^[0-9a-f]{40}$/.test(pull?.head?.sha) || pull.head.sha === sha)) {
    throw new Error('Cannot exclude an open PR using this head SHA; refusing to skip suites');
  }
}

async function select({github, context, core, catalog, baseBranch, selectorJob, allowClosedPr = 'false', runAttempt}) {
  if (typeof baseBranch !== 'string' || !baseBranch.trim() || !validJob(selectorJob)) {
    throw new Error('A base-branch and valid selector-job ID are required');
  }
  if (!['true', 'false'].includes(allowClosedPr)) {
    throw new Error('allow-closed-pr must be true or false');
  }
  const params = {...context.repo, pull_number: pullNumber(context)};
  const eventPr = context.eventName === 'pull_request' ? context.payload.pull_request : undefined;
  const canSkipClosed = eventPr && allowClosedPr === 'true' && runAttempt === '1';
  const nonMergeRef = eventPr && context.ref !== `refs/pull/${params.pull_number}/merge`;
  const mergeRefError = 'Suite selection requires an open pull_request merge ref';
  if (nonMergeRef && !canSkipClosed) throw new Error(mergeRefError);

  const {data: pr} = await github.rest.pulls.get(params);
  // Check runs share a head SHA; another target branch must not waive this branch's tests.
  if (pr.base.ref !== baseBranch) throw new Error(`Suite selection only supports PRs targeting ${baseBranch}`);
  // For pull_request runs the event identifies the source head, not the checked-out merge commit.
  const headSha = eventPr ? eventPr.head?.sha : context.sha;
  if (pr.number !== params.pull_number || headSha !== pr.head.sha) {
    throw new Error('Workflow does not match the PR number and head');
  }
  if (eventPr && (eventPr.base?.sha !== pr.base.sha || eventPr.base?.ref !== pr.base.ref)) {
    throw new Error('PR base changed since this event; update the PR branch and run CI again');
  }
  let current = pr;
  let suites;
  if (pr.state === 'open') {
    if (nonMergeRef) throw new Error(mergeRefError);
    const files = await github.paginate(github.rest.pulls.listFiles, {...params, per_page: 100});
    // GitHub caps this endpoint at 3,000 files. Incomplete detection must not skip tests.
    if (files.length !== pr.changed_files) throw new Error('Incomplete PR file list');
    suites = selectSuites(files, catalog);
    current = (await github.rest.pulls.get(params)).data;
    if (current.number !== pr.number || current.head.sha !== pr.head.sha ||
        current.base.sha !== pr.base.sha || current.base.ref !== pr.base.ref) {
      throw new Error('PR changed during suite selection; rerun for the current PR head');
    }
  }
  if (current.state !== 'open') {
    if (!canSkipClosed || !isClosedEventPr(current, context)) {
      throw new Error('Workflow does not match the head of an open PR or an eligible closed PR');
    }
    await assertNoOpenHead(github, context.repo, current.head.sha);
    suites = selectSuites([], catalog);
  }

  for (const [name, suite] of Object.entries(catalog.suites)) {
    if (suite.enabled === false) core.info(`Suite ${name} is disabled: ${suite.comment}`);
  }
  core.setOutput('suites', JSON.stringify(suites));
  core.setOutput('required-jobs', JSON.stringify([
    ...new Set([selectorJob, ...suites.flatMap(name => catalog.suites[name].jobs)]),
  ]));
  await core.summary.addHeading('Test suite selection')
    .addRaw(`PR #${pr.number}, head ${pr.head.sha}: ${current.state === 'closed' ? 'PR closed before selection finished; no work scheduled' :
      suites.join(', ') || 'no enabled suites affected'}`)
    .write();
}

module.exports = {select, selectSuites};
