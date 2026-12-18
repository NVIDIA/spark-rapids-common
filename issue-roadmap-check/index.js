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
    suggestVersion: env.SUGGEST_VERSION ?? 'true',
    prNumber: env.PR_NUMBER,
  };
}

// Pagination rebuilds requests from Link URLs. Guard every page with a bounded
// deadline without replacing Octokit's authentication, retries, or proxy.
function configureRequests(client) {
  client.hook.wrap('request', async (request, options) => {
    ensure(new URL(options.url, options.baseUrl).origin === apiUrl, 'Invalid GitHub API origin.');
    // Keep retry-exempt status codes working despite actions/github-script#732,
    // while preserving explicit request.retries = 0 on non-idempotent writes.
    const {retries, ...rest} = options.request ?? {};
    options.request = {...rest, ...(retries === 0 ? {retries: 0} : {}),
      redirect: 'error', signal: AbortSignal.timeout(30000)};
    try {
      return await request(options);
    } catch (error) {
      // Octokit's paginator otherwise treats a 409 as an empty repository.
      if (error.status === 409) throw new CheckError('GitHub API returned HTTP 409.');
      throw error;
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

function eventNumber({eventName, payload}, options) {
  const {action} = payload;
  if (eventName === 'workflow_dispatch') {
    ensure(/^[1-9]\d*$/.test(options.prNumber) && positive(Number(options.prNumber)), 'Invalid pr-number.');
    return Number(options.prNumber);
  }
  if (eventName !== 'pull_request_target') return null;
  if (!['opened', 'edited', 'reopened', 'ready_for_review', 'synchronize'].includes(action)) return null;
  const number = payload.number ?? payload.pull_request?.number;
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
    // The target branch version never affects the check.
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

function renderComment(repository, issues, roadmaps, version, missing, workflow, runUrl) {
  const lines = [
    marker,
    `### ${missing ? '🔴' : '🟢'} Issue Roadmap check`,
    '',
  ];
  if (missing) lines.push('Please set the issue Roadmap before merging this PR.', '');
  if (!issues.size) {
    lines.push('No linked closing issues require a Roadmap.');
  } else {
    lines.push('| Linked Issue | Current Roadmap |' + (version ? ' Current target branch version |' : ''),
      '| --- | --- |' + (version ? ' --- |' : ''));
    for (const [id, issue] of issues) {
      const name = issue.repository.nameWithOwner;
      const prefix = name.toLowerCase() === repository.toLowerCase() ? '' : name;
      const link = `[${prefix}#${issue.number}](${issue.url})`;
      const value = cell(roadmaps.get(id) || 'Not set');
      lines.push(`| ${link} ${cell(issue.title)} | ${value} |` + (version ? ` ${version} |` : ''));
    }
  }
  const workflowName = cell(nonempty(workflow) ? workflow : 'Issue Roadmap check');
  const workflowRef = runUrl ? `[${workflowName}](${runUrl})` : `"${workflowName}"`;
  lines.push('',
    `**Note: Please rerun the ${workflowRef} workflow below and refresh this page after it finishes to get the latest status.**`);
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

async function stickyComment(github, repo, number) {
  const comment = await findFirst(github, github.rest.issues.listComments, {...repo, issue_number: number},
    row => row.user?.login === bot && row.body?.includes(marker));
  if (comment) ensure(positive(comment.id), 'Invalid comment ID.');
  return comment;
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

async function resolvePull(github, context, options) {
  const {repository, suggestVersion} = options;
  const {eventName, payload} = context;
  const number = eventNumber(context, options);
  if (!number) return null;
  ensure(options.apiUrl === apiUrl || options.apiUrl === apiUrl + '/', 'Invalid GITHUB_API_URL.');
  ensure(nonempty(repository) && repositoryPattern.test(repository), 'Invalid GITHUB_REPOSITORY.');
  const [owner, repoName] = repository.split('/');
  const repo = {owner, repo: repoName};
  configureRequests(github);
  const pull = await openPull(github, repo, number);
  if (!pull || (eventName === 'pull_request_target' && pull.user.type === 'Bot')) return null;

  const sha = pull.head.sha;
  const workflow = nonempty(context.workflow) ? context.workflow : null;
  const runUrl = positive(context.runId) ? `https://github.com/${repository}/actions/runs/${context.runId}` : null;
  return {
    github, repo, repository, number, pull, sha, eventName, payload, suggestVersion, workflow, runUrl,
    stillCurrent: async () => (await openPull(github, repo, number))?.head.sha === sha,
  };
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

async function queryRoadmaps(getOctokit, options, project, issues) {
  if (!issues.size) return new Map();
  const token = options.projectToken;
  ensure(nonempty(token), 'A required GitHub token is missing.');
  const client = getOctokit(token, {baseUrl: apiUrl});
  configureRequests(client);
  return readRoadmaps(client, project, [...issues.keys()]);
}

async function syncStickyComment(pr, comment, {issues, roadmaps, missing}) {
  if (!comment && !missing) return {skipped: false};
  const {github, repo, number, repository, pull, suggestVersion, workflow, runUrl} = pr;
  const version = issues.size && suggestVersion.toLowerCase() === 'true' ?
    await suggestedVersion(github, repo, pull) : null;
  const body = renderComment(repository, issues, roadmaps, version, missing, workflow, runUrl);
  if (body === comment?.body) return {skipped: false};
  if (!await pr.stillCurrent()) return {skipped: true};
  if (comment) {
    await github.rest.issues.updateComment({...repo, comment_id: comment.id, body});
  } else {
    // A timed-out createComment may have succeeded; never retry it into a duplicate comment.
    await github.rest.issues.createComment({...repo, issue_number: number, body, request: {retries: 0}});
  }
  return {skipped: false};
}

async function run({github, getOctokit, context, core, options, wait = sleep}) {
  // 1. Resolve the event to an eligible open PR and pin its head SHA.
  const pr = await resolvePull(github, context, options);
  if (!pr) return 'skipped';

  // 2. Validate check settings and load any existing reminder comment.
  const project = parseProject(options.projectUrl);
  ensure(/^(true|false)$/i.test(pr.suggestVersion), 'Invalid suggest-version.');
  const comment = await stickyComment(github, pr.repo, pr.number);

  // 3. Find closing issues, then read their Roadmaps only if needed.
  const issues = await findClosingIssues(pr, comment, wait);
  const roadmaps = await queryRoadmaps(getOctokit, options, project, issues);
  const missing = [...roadmaps.values()].some(value => !value);
  const result = {issues, roadmaps, missing};

  // 4. Sync the sticky comment and fail the job if any Roadmap is missing.
  const synced = await syncStickyComment(pr, comment, result);
  if (synced.skipped) return 'skipped';
  if (missing) {
    core.setFailed('One or more linked closing issues need a Roadmap.');
    return 'missing';
  }
  return issues.size ? 'passed' : 'no_issues';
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
