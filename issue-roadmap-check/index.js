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

const childProcess = require('node:child_process');
const path = require('node:path');
const {setTimeout: sleep} = require('node:timers/promises');

const apiUrl = 'https://api.github.com';
const marker = '<!-- issue-roadmap-reminder:v1 -->';
const checkboxHint = ' (toggle to refresh Roadmap status)';
const bot = 'github-actions[bot]';
const repositoryPattern = /^[a-zA-Z0-9-]+\/(?!\.\.?$)[a-zA-Z0-9_.-]+$/;
const shaPattern = /^[0-9a-f]{40}$/i;
const closingKeyword = /\b(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)\b[^\r\n]{0,256}?(?:#[1-9]\d*|github\.com\/[\w.-]+\/[\w.-]+\/issues\/[1-9]\d*)/i;
const positive = value => Number.isSafeInteger(value) && value > 0;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;

class CheckError extends Error {}

function ensure(condition, message) {
  if (!condition) throw new CheckError(message);
}

function optionsFromEnv(env) {
  return {
    apiUrl: env.GITHUB_API_URL ?? apiUrl,
    repository: env.GITHUB_REPOSITORY,
    get projectToken() { return env.PROJECT_TOKEN; },
    projectUrl: env.PROJECT_URL ?? 'https://github.com/orgs/NVIDIA/projects/4',
    statusContext: env.STATUS_CONTEXT ?? 'issue-roadmap-check',
    cooldownSeconds: env.COOLDOWN_SECONDS ?? '3',
    suggestVersion: env.SUGGEST_VERSION ?? 'true',
    prNumber: env.PR_NUMBER,
  };
}

function retryDelay(error, attempt, now) {
  const status = error.status;
  const headers = error.response?.headers;
  const after = headers?.['retry-after'] ?? headers?.['Retry-After'];
  const network = status === undefined && (['AbortError', 'TimeoutError'].includes(error.name) ||
    error.message === 'fetch failed' || ['ECONNRESET', 'ECONNREFUSED', 'ENOTFOUND', 'ETIMEDOUT',
      'EAI_AGAIN', 'EPIPE', 'ENETUNREACH', 'EHOSTUNREACH'].includes(error.cause?.code ?? error.code));
  if (!(network || status === 408 || status === 429 || (status >= 500 && status < 600) ||
      (status === 403 && after != null))) return null;
  if (after != null && /^\d+$/.test(String(after).trim())) return Number(after) * 1000;
  const date = Date.parse(after);
  return Number.isFinite(date) ? Math.max(0, date - now()) : 1000 * 2 ** attempt;
}

// Pagination rebuilds requests from Link URLs. Guard every page and give each
// attempt a fresh deadline without replacing Octokit's authentication or proxy.
function configureRequests(client, wait, now) {
  client.hook.wrap('request', async (request, options) => {
    ensure(new URL(options.url, options.baseUrl).origin === apiUrl, 'Invalid GitHub API origin.');
    const read = options.method === 'GET' ||
      (options.method === 'POST' && /^\s*query\b/.test(options.query));
    for (let attempt = 0; ; attempt++) {
      try {
        // Inner hooks are bound to this options object.
        options.request = {...options.request, redirect: 'error', signal: AbortSignal.timeout(30000)};
        return await request(options);
      } catch (error) {
        // Octokit's paginator otherwise treats a 409 as an empty repository.
        if (error.status === 409) throw new CheckError('GitHub API returned HTTP 409.');
        if (!read || attempt === 2) throw error;
        const delay = retryDelay(error, attempt, now);
        if (delay === null || delay > 60000) throw error;
        await wait(delay);
      }
    }
  });
}

function checkGraphqlErrors(errors) {
  if (!errors || (Array.isArray(errors) && !errors.length)) return;
  const messages = Array.isArray(errors) ? errors.map(e => e?.message).filter(nonempty) : [];
  throw new CheckError('GitHub GraphQL request failed: ' + (messages.join('; ') || 'Unknown error.'));
}

async function graphql(client, query, variables) {
  let data;
  try {
    data = await client.graphql(query, variables);
  } catch (error) {
    checkGraphqlErrors(error.errors ?? error.response?.errors ?? error.response?.data?.errors);
    throw error;
  }
  checkGraphqlErrors(data?.errors);
  return data;
}

function parseProject(url) {
  const match = /^https:\/\/github\.com\/(orgs|users)\/([a-zA-Z0-9-]+)\/projects\/([1-9]\d*)\/?$/.exec(url);
  ensure(match && positive(Number(match[3])), 'Invalid project-url.');
  return {owner: match[1] === 'orgs' ? 'organization' : 'user', login: match[2], number: Number(match[3])};
}

function checkboxLabel(project) {
  return `All linked closing issues have a Roadmap set in ${project.login}/projects/${project.number}`;
}

function checkbox(body, project) {
  if (typeof body !== 'string' || body.split(marker).length !== 2) return null;
  const label = checkboxLabel(project);
  // Keep previously posted reminders clickable until their next refresh.
  const labels = [label, label + checkboxHint, label + ' (check to re-verify)'];
  let found = null;
  let fence = null;
  for (const {0: line, index} of body.matchAll(/[^\r\n]+/g)) {
    if (fence) {
      if (fence.test(line)) fence = null;
      continue;
    }
    const marks = /^ {0,3}(`{3,}|~{3,})/.exec(line)?.[1];
    if (marks) {
      fence = new RegExp(`^ {0,3}${marks[0]}{${marks.length},}[ \\t]*$`);
      continue;
    }
    const task = /^- \[([ xX])\] (.*)$/s.exec(line);
    if (!task || !labels.includes(task[2])) continue;
    if (found) return null;
    found = {index: index + 3, checked: task[1] !== ' '};
  }
  return found;
}

function eventNumber({eventName, payload}, options) {
  const {action, changes, comment, issue} = payload;
  let number;
  if (eventName === 'workflow_dispatch') {
    ensure(/^[1-9]\d*$/.test(options.prNumber) && positive(Number(options.prNumber)), 'Invalid pr-number.');
    return Number(options.prNumber);
  }
  if (eventName === 'pull_request_target') {
    if (!['opened', 'edited', 'reopened', 'ready_for_review', 'synchronize'].includes(action)) return null;
    if (action === 'edited' && !Object.hasOwn(changes ?? {}, 'body') && !Object.hasOwn(changes ?? {}, 'base')) return null;
    number = payload.number ?? payload.pull_request?.number;
  } else if (eventName === 'issue_comment' && action === 'edited') {
    if (!issue?.pull_request || comment?.user?.login !== bot) return null;
    const project = parseProject(options.projectUrl);
    const before = checkbox(changes?.body?.from, project);
    const after = checkbox(comment.body, project);
    if (!before || !after || before.checked === after.checked) return null;
    ensure(positive(comment.id), 'Invalid comment ID.');
    number = issue.number;
  } else {
    return null;
  }
  ensure(positive(number), 'Invalid event PR number.');
  return number;
}

function connection(page, cursor, seen) {
  const nodes = page?.nodes;
  ensure(Array.isArray(nodes) && nodes.every(node => node && typeof node === 'object' && !Array.isArray(node)),
    'Missing or invalid GraphQL nodes.');
  ensure(!cursor || nodes.length, 'An expected GraphQL page was empty.');
  ensure(typeof page.pageInfo?.hasNextPage === 'boolean', 'Invalid GraphQL pageInfo.');
  if (!page.pageInfo.hasNextPage) return {nodes, next: null};
  const next = page.pageInfo.endCursor;
  ensure(nodes.length && nonempty(next) && !seen.has(next), 'Invalid or repeated GraphQL cursor.');
  seen.add(next);
  return {nodes, next};
}

async function closingIssues(github, repo, number) {
  const issues = new Map();
  const seen = new Set();
  let cursor = null;
  do {
    const data = await graphql(github, `
      query ClosingIssues($owner: String!, $repo: String!, $number: Int!, $cursor: String) {
        repository(owner: $owner, name: $repo) {
          pullRequest(number: $number) {
            closingIssuesReferences(first: 50, after: $cursor) {
              nodes { id number title url repository { nameWithOwner } }
              pageInfo { hasNextPage endCursor }
            }
          }
        }
      }`, {...repo, number, cursor});
    const {nodes, next} = connection(data?.repository?.pullRequest?.closingIssuesReferences, cursor, seen);
    for (const issue of nodes) {
      const name = issue.repository?.nameWithOwner;
      ensure(nonempty(issue.id) && !issues.has(issue.id) && nonempty(name) && repositoryPattern.test(name) &&
        positive(issue.number) && typeof issue.title === 'string' &&
        issue.url === `https://github.com/${name}/issues/${issue.number}`, 'Invalid or duplicate linked issue.');
      issues.set(issue.id, issue);
    }
    cursor = next;
  } while (cursor);
  return issues;
}

async function readRoadmaps(client, {owner, login, number}, ids) {
  const query = `
    query Roadmaps($login: String!, $number: Int!, $ids: [ID!]!, $cursor: String) {
      ${owner}(login: $login) {
        projectV2(number: $number) {
          id
          field(name: "Roadmap") { __typename }
        }
      }
      nodes(ids: $ids) {
        id
        ... on Issue {
          projectItems(first: 100, includeArchived: true, after: $cursor) {
            nodes {
              project { id }
              fieldValueByName(name: "Roadmap") {
                ... on ProjectV2ItemFieldSingleSelectValue { name }
              }
            }
            pageInfo { hasNextPage endCursor }
          }
        }
      }
    }`;
  const roadmaps = new Map();
  const pending = [];
  for (let i = 0; i < ids.length; i += 50) pending.push({ids: ids.slice(i, i + 50), cursor: null});
  let projectId;
  while (pending.length) {
    const batch = pending.pop();
    const data = await graphql(client, query, {login, number, ids: batch.ids, cursor: batch.cursor});
    const project = data?.[owner]?.projectV2;
    ensure(nonempty(project?.id) && (!projectId || projectId === project.id) &&
      project.field?.__typename === 'ProjectV2SingleSelectField',
      'Project or single-select Roadmap field is unavailable.');
    projectId = project.id;
    const expected = new Set(batch.ids);
    ensure(Array.isArray(data.nodes) && data.nodes.length === batch.ids.length &&
      data.nodes.every(node => expected.delete(node?.id)), 'Project query did not return all expected issues.');
    for (const node of data.nodes) {
      // Only the first page is batched. Each issue owns its subsequent cursors.
      const seen = batch.seen ?? new Set();
      const {nodes, next} = connection(node.projectItems, batch.cursor, seen);
      const item = nodes.find(item => {
        ensure(nonempty(item.project?.id), 'Missing project ID on a project item.');
        return item.project.id === projectId;
      });
      if (!item && next) {
        pending.push({ids: [node.id], cursor: next, seen});
      } else {
        ensure(!item || Object.hasOwn(item, 'fieldValueByName'), 'Missing Roadmap field data.');
        const value = item?.fieldValueByName?.name;
        roadmaps.set(node.id, typeof value === 'string' ? value.trim() : null);
      }
    }
  }
  return roadmaps;
}

function pomVersion(text) {
  if (typeof text !== 'string' || /<!DOCTYPE|\0/.test(text)) return null;
  try {
    const scriptPath = path.join(__dirname, 'pom_version.py');
    return childProcess.execFileSync('python3', ['-I', scriptPath], {
      input: text, env: process.env.PATH ? {PATH: process.env.PATH} : {},
      timeout: 5000, maxBuffer: 1024, encoding: 'utf8', stdio: ['pipe', 'pipe', 'ignore'],
    }).trim() || null;
  } catch {
    return null;
  }
}

async function suggestedVersion(github, repo, pull) {
  try {
    const {sha, ref} = pull.base;
    if (!shaPattern.test(sha) || sha.toLowerCase() === pull.head.sha.toLowerCase()) return null;
    const pages = repo.owner === 'NVIDIA' && repo.repo === 'cudf-spark' && ref === 'gh-pages';
    const path = pages ? 'docs/download.md' : 'pom.xml';
    const {data} = await github.rest.repos.getContent({...repo, path, ref: sha});
    if (data.type !== 'file' || data.encoding !== 'base64') return null;
    const encoded = data.content.replace(/\s/g, '');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) return null;
    const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    if (!pages) return pomVersion(text);
    const releases = [...text.matchAll(/^## Release v(\d{2}\.(?:0[1-9]|1[0-2]))\.\d+[ \t]*$/gm)];
    return releases.length === 1 ? releases[0][1] : null;
  } catch {
    // The suggestion never affects the check.
    return null;
  }
}

function cell(text) {
  const chars = [...text.replace(/[\p{C}\s]+/gu, ' ').trim()];
  const value = chars.length > 160 ? chars.slice(0, 157).join('') + '...' : chars.join('');
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#x27;').replaceAll('@', '@\u200b')
    .replace(/:\/\/|www\./gi, '\u200b$&\u200b').replace(/[\\|[\]`*_~]/g, '\\$&');
}

function renderComment(repository, project, issues, roadmaps, version, missing) {
  const label = checkboxLabel(project);
  const lines = [
    marker,
    '### Issue Roadmap check',
    '',
    missing ? `- [ ] ${label}${checkboxHint}` : `- [x] ${label}`,
    '',
    'Check or uncheck this box to rerun the workflow and fetch the latest Roadmap status for each issue. ' +
      'The checkbox shows the last result. This action never assigns a Roadmap.',
    '',
  ];
  if (!issues.size) {
    lines.push('No linked closing issues require a Roadmap.');
  } else {
    lines.push('| Linked Issue | Current Roadmap |' + (version ? ' Suggested (Ref Only) |' : ''),
      '| --- | --- |' + (version ? ' --- |' : ''));
    for (const [id, issue] of issues) {
      const name = issue.repository.nameWithOwner;
      const prefix = name.toLowerCase() === repository.toLowerCase() ? '' : name;
      const link = `[${prefix}#${issue.number}](${issue.url})`;
      const value = cell(roadmaps.get(id) || 'Not set');
      lines.push(`| ${link} ${cell(issue.title)} | ${value} |` + (version ? ` ${version} |` : ''));
    }
  }
  return lines.join('\n');
}

async function findFirst(github, method, params, matches) {
  for await (const {data} of github.paginate.iterator(method, {...params, per_page: 100})) {
    ensure(Array.isArray(data), 'Invalid GitHub REST page.');
    const match = data.find(matches);
    if (match) return match;
  }
  return null;
}

async function stickyComment(github, repo, number, commentId) {
  const comment = await findFirst(github, github.rest.issues.listComments, {...repo, issue_number: number},
    row => (!commentId || row.id === commentId) && row.user?.login === bot && row.body?.includes(marker));
  if (comment) ensure(positive(comment.id), 'Invalid comment ID.');
  return comment;
}

async function recentStatus(github, repo, sha, context, seconds, now) {
  // Newest first. An ineligible status must not expose an older result.
  const status = await findFirst(github, github.rest.repos.listCommitStatusesForRef, {...repo, ref: sha},
    row => row.context === context);
  if (!['success', 'failure'].includes(status?.state) || !/(Z|[+-]\d\d:\d\d)$/.test(status.updated_at)) return null;
  const age = now() - Date.parse(status.updated_at);
  return age >= 0 && age < seconds * 1000 ? status.state : null;
}

async function openPull(github, repo, number) {
  let pull;
  try {
    ({data: pull} = await github.rest.pulls.get({...repo, pull_number: number}));
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
  if (pull?.state === 'closed') return null;
  ensure(pull?.state === 'open', 'Invalid PR state.');
  ensure(nonempty(pull.head?.sha) && shaPattern.test(pull.head.sha), 'Invalid PR head SHA.');
  return pull;
}

function statusTarget(repository, number, comment, pull) {
  const root = `https://github.com/${repository}`;
  const target = comment?.html_url;
  if (typeof target === 'string' && target.startsWith(root + '/')) {
    const path = target.slice(root.length);
    if (new RegExp(`^/(pull|issues)/${number}#issuecomment-[0-9]+$`).test(path)) return target;
  }
  ensure(pull.html_url === `${root}/pull/${number}`, 'Invalid PR URL.');
  return pull.html_url;
}

async function resolvePull(github, context, options, wait, now) {
  const {repository, statusContext, cooldownSeconds, suggestVersion} = options;
  const {eventName, payload} = context;
  const number = eventNumber(context, options);
  if (!number) return null;
  ensure(options.apiUrl === apiUrl || options.apiUrl === apiUrl + '/', 'Invalid GITHUB_API_URL.');
  ensure(nonempty(repository) && repositoryPattern.test(repository), 'Invalid GITHUB_REPOSITORY.');
  const [owner, repoName] = repository.split('/');
  const repo = {owner, repo: repoName};
  configureRequests(github, wait, now);
  const pull = await openPull(github, repo, number);
  if (!pull || (eventName === 'pull_request_target' && pull.user.type === 'Bot')) return null;

  const sha = pull.head.sha;
  const commentId = eventName === 'issue_comment' ? payload.comment.id : null;
  const validContext = nonempty(statusContext) && !/[\p{C}\p{Z}]/u.test(statusContext.replaceAll(' ', ''));
  return {
    github, repo, repository, number, pull, sha, eventName, payload, commentId,
    statusContext, validContext, cooldownSeconds, suggestVersion,
    getComment: () => stickyComment(github, repo, number, commentId),
    stillCurrent: async () => (await openPull(github, repo, number))?.head.sha === sha,
  };
}

function validateCheckOptions({validContext, cooldownSeconds, suggestVersion}) {
  ensure(validContext, 'Invalid status-context.');
  ensure(/^\d+$/.test(cooldownSeconds) && Number.isSafeInteger(Number(cooldownSeconds)), 'Invalid cooldown-seconds.');
  ensure(/^(true|false)$/i.test(suggestVersion), 'Invalid suggest-version.');
}

// A failed write may have succeeded. Share the attempt guards with error recovery.
function createPullWriter({github, repo, sha, statusContext, stillCurrent}) {
  let attemptedBody;
  let statusAttempted = false;

  async function update(comment, body) {
    if (body === attemptedBody) return;
    attemptedBody = body;
    await github.rest.issues.updateComment({...repo, comment_id: comment.id, body});
  }

  async function restore(comment, task, checked) {
    if (!await stillCurrent()) return false;
    const {body} = comment;
    await update(comment, body.slice(0, task.index) + (checked ? 'x' : ' ') + body.slice(task.index + 1));
    return true;
  }

  async function publish(state, description, target) {
    if (statusAttempted || !await stillCurrent()) return false;
    statusAttempted = true;
    await github.rest.repos.createCommitStatus({...repo, sha, context: statusContext, state, description,
      ...(target && {target_url: target})});
    return true;
  }

  return {update, restore, publish};
}

async function handleCooldown(pr, writes, project, comment, now) {
  const {github, repo, sha, statusContext, cooldownSeconds} = pr;
  if (!pr.commentId || !Number(cooldownSeconds)) return null;
  const state = await recentStatus(github, repo, sha, statusContext, Number(cooldownSeconds), now);
  if (!state) return null;

  const task = checkbox(comment.body, project);
  const checked = state === 'success';
  if (task && task.checked !== checked && !await writes.restore(comment, task, checked)) return 'skipped';
  return 'cooldown';
}

async function findClosingIssues({github, repo, number, eventName, payload, pull}, comment, wait) {
  const issues = await closingIssues(github, repo, number);
  // GitHub may still be indexing references after the PR is opened or edited.
  if (!issues.size && eventName === 'pull_request_target' && ['opened', 'edited'].includes(payload.action) &&
      (comment || closingKeyword.test(pull.body))) {
    await wait(2000);
    return closingIssues(github, repo, number);
  }
  return issues;
}

async function queryRoadmaps(getOctokit, options, project, issues, wait, now) {
  if (!issues.size) return new Map();
  const token = options.projectToken;
  ensure(nonempty(token), 'A required GitHub token is missing.');
  const client = getOctokit(token, {baseUrl: apiUrl});
  configureRequests(client, wait, now);
  return readRoadmaps(client, project, [...issues.keys()]);
}

async function syncStickyComment(pr, writes, project, comment, {issues, roadmaps, missing}) {
  if (!comment && !missing) return {comment};
  const {github, repo, number, repository, pull, suggestVersion} = pr;
  const version = issues.size && suggestVersion.toLowerCase() === 'true' ?
    await suggestedVersion(github, repo, pull) : null;
  const body = renderComment(repository, project, issues, roadmaps, version, missing);
  if (body === comment?.body) return {comment};
  if (!await pr.stillCurrent()) return {skipped: true};
  if (comment) {
    await writes.update(comment, body);
  } else {
    ({data: comment} = await github.rest.issues.createComment({...repo, issue_number: number, body}));
  }
  return {comment};
}

async function publishResult(pr, writes, comment, {issues, missing}) {
  if (missing) {
    const target = statusTarget(pr.repository, pr.number, comment, pr.pull);
    return await writes.publish('failure', 'One or more linked closing issues need a Roadmap.', target) ?
      'missing' : 'skipped';
  }
  const description = issues.size ? 'All linked closing issues have a Roadmap.' :
    'No linked closing issues require a Roadmap.';
  if (!await writes.publish('success', description)) return 'skipped';
  return issues.size ? 'passed' : 'no_issues';
}

async function recoverFromError(pr, writes, project, core) {
  if (pr.validContext) {
    try {
      await writes.publish('error', 'Unable to check issue Roadmaps.');
    } catch {
      core.warning('Could not publish the error status.');
    }
  }
  if (pr.commentId && project && checkbox(pr.payload.comment.body, project)?.checked) {
    try {
      const comment = await pr.getComment();
      const task = checkbox(comment?.body, project);
      if (task?.checked) await writes.restore(comment, task, false);
    } catch {
      core.warning('Could not restore the Roadmap checkbox.');
    }
  }
}

async function run({github, getOctokit, context, core, options, wait = sleep, now = Date.now}) {
  // 1. Resolve the event to an eligible open PR and pin its head SHA.
  const pr = await resolvePull(github, context, options, wait, now);
  if (!pr) return 'skipped';
  const writes = createPullWriter(pr);

  let project;
  try {
    // 2. Validate the settings and honor the cooldown for checkbox edits.
    project = parseProject(options.projectUrl);
    validateCheckOptions(pr);
    const comment = await pr.getComment();
    if (pr.commentId && !comment) return 'skipped';
    const cooldown = await handleCooldown(pr, writes, project, comment, now);
    if (cooldown) return cooldown;

    // 3. Find closing issues, then read their Roadmaps only if needed.
    const issues = await findClosingIssues(pr, comment, wait);
    const roadmaps = await queryRoadmaps(getOctokit, options, project, issues, wait, now);
    const missing = [...roadmaps.values()].some(value => !value);
    const result = {issues, roadmaps, missing};

    // 4. Sync the sticky comment so a failure status can link to it.
    const synced = await syncStickyComment(pr, writes, project, comment, result);
    if (synced.skipped) return 'skipped';

    // 5. Publish the result only if the PR is still open at the same SHA.
    return await publishResult(pr, writes, synced.comment, result);
  } catch (error) {
    // Report the failure and undo a checked box without masking the original error.
    await recoverFromError(pr, writes, project, core);
    throw error;
  }
}

async function check(args) {
  const {core} = args;
  let result;
  try {
    result = await run(args);
  } catch (error) {
    result = 'error';
    const message = Number.isInteger(error.status) ? `GitHub API returned HTTP ${error.status}.` :
      'Invalid input or GitHub API response.';
    core.setFailed(error instanceof CheckError ? error.message : message);
  }
  core.setOutput('result', result);
  return result;
}

module.exports = {check, optionsFromEnv, pomVersion};
