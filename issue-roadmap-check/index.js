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
// Include "This" or "This PR" in the match so the same clause boundary applies to the prefix.
const closingReferencePattern =
  /(?<![\w/-])(?:this[ \t]+(?:pr[ \t]+)?)?(?:fix(?:es|ed)?|close[sd]?|resolve[sd]?)(?:[ \t]{0,32}:[ \t]{0,32}|[ \t]{1,32})(?:https:\/\/github\.com\/([a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+)\/issues\/([1-9]\d*)\/?(?![\w/#?])|([a-zA-Z0-9-]+\/[a-zA-Z0-9_.-]+)?#([1-9]\d*)(?![\w]))/gi;
const maxBodyClosingRefs = 20;
const maxGraphqlInt = 2147483647;
const positive = value => Number.isSafeInteger(value) && value > 0;
const nonempty = value => typeof value === 'string' && value.trim().length > 0;
const sameRepository = (a, b) => a.toLowerCase() === b.toLowerCase();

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
    invalidIssueLabels: env.INVALID_ISSUE_LABELS ?? 'duplicate,wontfix,invalid',
    missingRoadmapLabel: env.MISSING_ROADMAP_LABEL ?? '',
    suggestVersion: env.SUGGEST_VERSION ?? 'true',
    checkVersionMatch: env.CHECK_VERSION_MATCH ?? 'false',
    prNumber: env.PR_NUMBER,
  };
}

// Pagination rebuilds requests from Link URLs. Guard every page with a bounded
// deadline without replacing Octokit's authentication, retries, or proxy.
function configureRequests(client) {
  client.hook.wrap('request', async (request, options) => {
    ensure(new URL(options.url, options.baseUrl).origin === apiUrl, 'Invalid GitHub API origin.');
    // Explicit undefined prevents endpoint.merge from restoring the default
    // retry count for exempt errors (actions/github-script#732).
    const {retries, ...rest} = options.request ?? {};
    options.request = {...rest, retries: retries === 0 ? 0 : undefined,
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

function graphqlErrors(source) {
  return source?.errors ?? source?.response?.errors ?? source?.response?.data?.errors;
}

function isNotFoundErrors(errors, data) {
  const repository = data?.repository;
  if (!repository || typeof repository !== 'object' || Array.isArray(repository) ||
      repository.issueOrPullRequest !== null) return false;
  return Array.isArray(errors) && errors.length > 0 && errors.every(e =>
    e?.type === 'NOT_FOUND' && Array.isArray(e.path) && e.path.length === 2 &&
    e.path[0] === 'repository' && e.path[1] === 'issueOrPullRequest');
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
    checkGraphqlErrors(graphqlErrors(error));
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

function parseInvalidIssueLabels(value) {
  ensure(typeof value === 'string', 'Expected a string for invalid-issue-labels.');
  if (!value.trim()) return [];
  const names = value.split(/[,\r\n]/).map(name => name.trim()).filter(Boolean);
  ensure(names.length && names.every(name => [...name].length <= 50 && !/[\p{Cc}\p{Bidi_Control}]/u.test(name)),
    'Expected label names of 1 to 50 characters without control characters in invalid-issue-labels.');
  return [...new Set(names.map(name => name.toLowerCase()))];
}

function parseMissingRoadmapLabel(value) {
  ensure(typeof value === 'string', 'Expected a string for missing-roadmap-label.');
  const name = value.trim();
  ensure([...name].length <= 50 && !/[\r\n\p{Cc}\p{Bidi_Control}]/u.test(name),
    'Expected a label name of 1 to 50 characters without control characters in missing-roadmap-label.');
  return name || null;
}

function booleanInput(value, name) {
  ensure(typeof value === 'string' && /^(true|false)$/i.test(value), `Invalid ${name}.`);
  return value.toLowerCase() === 'true';
}

function eventNumber({eventName, payload}, options) {
  const {action} = payload;
  if (eventName === 'workflow_dispatch') {
    ensure(/^[1-9]\d*$/.test(options.prNumber) && positive(Number(options.prNumber)), 'Invalid pr-number.');
    return Number(options.prNumber);
  }
  if (eventName !== 'pull_request_target') return null;
  if (action === 'closed') {
    if (payload.pull_request?.merged !== true) return null;
  } else if (!['opened', 'edited', 'reopened', 'ready_for_review', 'synchronize'].includes(action)) return null;
  const number = payload.number ?? payload.pull_request?.number;
  ensure(positive(number), 'Invalid event PR number.');
  return number;
}

function connection(page, cursor, seen, {allowNullNodes = false} = {}) {
  const nodes = page?.nodes;
  ensure(Array.isArray(nodes) && nodes.every(node =>
    node === null ? allowNullNodes : typeof node === 'object' && !Array.isArray(node)),
    'Missing or invalid GraphQL nodes.');
  ensure(!cursor || nodes.length, 'An expected GraphQL page was empty.');
  ensure(typeof page.pageInfo?.hasNextPage === 'boolean', 'Invalid GraphQL pageInfo.');
  if (!page.pageInfo.hasNextPage) return {nodes, next: null};
  const next = page.pageInfo.endCursor;
  ensure(nodes.length && nonempty(next) && !seen.has(next), 'Invalid or repeated GraphQL cursor.');
  seen.add(next);
  return {nodes, next};
}

function validateIssue(issue) {
  const name = issue?.repository?.nameWithOwner;
  ensure(nonempty(issue?.id) && nonempty(name) && repositoryPattern.test(name) &&
    positive(issue.number) && typeof issue.title === 'string' &&
    issue.url === `https://github.com/${name}/issues/${issue.number}`, 'Invalid or duplicate linked issue.');
}

const issueFragment = `
  fragment LinkedIssue on Issue {
    id number title url state stateReason
    repository { nameWithOwner }
    labels(first: 100) @include(if: $includeLabels) {
      nodes { name }
      pageInfo { hasNextPage endCursor }
    }
  }`;

async function closingIssues({github, repo, number, repository, includeLabels}) {
  const issues = new Map();
  const seenIds = new Set();
  const seen = new Set();
  let defaultBranch = null;
  let cursor = null;
  do {
    const data = await graphql(github, `
      query ClosingIssues($owner: String!, $repo: String!, $number: Int!, $cursor: String, $includeLabels: Boolean!) {
        repository(owner: $owner, name: $repo) {
          defaultBranchRef { name }
          pullRequest(number: $number) {
            closingIssuesReferences(first: 50, after: $cursor) {
              nodes { ...LinkedIssue }
              pageInfo { hasNextPage endCursor }
            }
          }
        }
      }
      ${issueFragment}`, {...repo, number, cursor, includeLabels});
    const branch = data?.repository?.defaultBranchRef?.name;
    ensure(nonempty(branch) && (!defaultBranch || defaultBranch === branch),
      'Missing or inconsistent repository default branch.');
    defaultBranch = branch;
    const {nodes, next} = connection(data?.repository?.pullRequest?.closingIssuesReferences, cursor, seen);
    for (const issue of nodes) {
      validateIssue(issue);
      ensure(!seenIds.has(issue.id), 'Invalid or duplicate linked issue.');
      seenIds.add(issue.id);
      if (sameRepository(issue.repository.nameWithOwner, repository)) issues.set(issue.id, issue);
    }
    cursor = next;
  } while (cursor);
  return {issues, defaultBranch};
}

function stripInline(text) {
  // Index the next closing marker once, even for unmatched backtick runs.
  const markers = [...text.matchAll(/`+|<!--|-->/g)];
  const ticks = new Map();
  let commentEnd;
  for (const marker of markers.toReversed()) {
    const {0: token, index} = marker;
    if (token === '-->') {
      commentEnd = index + 3;
    } else if (token === '<!--') {
      marker.end = commentEnd;
    } else {
      let slashes = 0;
      while (text[index - slashes - 1] === '\\') slashes++;
      // A backslash can escape an opening backtick, but is literal inside code.
      marker.end = ticks.get(token.length - slashes % 2);
      ticks.set(token.length, index + token.length);
    }
  }

  // The first matched span wins. Ignore any markers inside it.
  const parts = [];
  let pos = 0;
  for (const {index, end} of markers) {
    if (!end || index < pos) continue;
    parts.push(text.slice(pos, index));
    pos = end;
  }
  parts.push(text.slice(pos));
  // Keep the text on either side separate without creating a new line.
  return parts.join('\u0000');
}

function stripMarkdown(text) {
  const lines = text.split(/\r\n?|\n/);
  const paragraphs = [];
  const paragraph = [];
  let fence = null;

  function flush() {
    if (paragraph.length) paragraphs.push(stripInline(paragraph.join('\n')));
    paragraph.length = 0;
  }

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i].trimEnd();
    if (fence) {
      if (!line.startsWith(fence.prefix)) continue;
      const close = /^( {0,3}>[ \t]?)? {0,3}(`{3,}|~{3,})$/.exec(line.slice(fence.prefix.length));
      if (close && Boolean(close[1]) === fence.quoted && close[2].startsWith(fence.marks)) fence = null;
      continue;
    }

    const open = /^([ \t]*(?:>[ \t]*|(?:[-*+]|\d{1,9}[.)])[ \t]+)*)(`{3,}|~{3,})(.*)$/s.exec(line);
    const comment = /^[ \t]*<!--/.exec(line);
    if (!line) {
      flush();
    } else if (open && (open[2][0] === '~' || !open[3].includes('`'))) {
      flush();
      // Match the final quote separately because its padding can vary between lines.
      const outer = open[1].replace(/>[ \t]*$/, '');
      // Top-level fences allow up to three spaces. List markers become spaces on continuation lines.
      const prefix = /^ {0,3}$/.test(outer) ? '' : outer.replace(/[^ \t>]/g, ' ');
      fence = {prefix, quoted: outer !== open[1], marks: open[2]};
    } else if (comment) {
      // Only a block comment can span paragraphs.
      flush();
      let rest = line.slice(comment[0].length);
      while (!rest.includes('-->') && i + 1 < lines.length) rest = lines[++i];
      const end = rest.indexOf('-->');
      if (end !== -1) paragraph.push(rest.slice(end + 3));
    } else {
      paragraph.push(line);
    }
  }
  flush();
  return paragraphs.join('\n');
}

function hasClauseBoundary(line, index, contentStart, lastRefEnd) {
  if (index === contentStart) return true;
  let i = index - 1;
  while (line[i] === ' ' || line[i] === '\t') i--;
  if (line[i] === ',' && i < index - 1) {
    while (line[i - 1] === ' ' || line[i - 1] === '\t') i--;
    return i === lastRefEnd;
  }
  return line[i] === '(' || line[i] === '[' || (i < index - 1 && '.;!?'.includes(line[i]));
}

function parseBodyClosingReferences(body, repository) {
  const numbers = new Set();
  if (typeof body !== 'string' || !body) return numbers;
  for (const line of stripMarkdown(body).split('\n')) {
    const contentStart = /^[ \t]*(?:(?:[-*+]|\d{1,9}[.)])[ \t]+)*/.exec(line)[0].length;
    if (line[contentStart] === '>') continue;
    let lastRefEnd = -1;
    for (const match of line.matchAll(closingReferencePattern)) {
      if (!hasClauseBoundary(line, match.index, contentStart, lastRefEnd)) continue;
      lastRefEnd = match.index + match[0].length;
      const nameWithOwner = match[1] ?? match[3];
      if (nameWithOwner && !sameRepository(nameWithOwner, repository)) continue;
      const number = Number(match[2] ?? match[4]);
      if (!positive(number) || number > maxGraphqlInt) continue;
      numbers.add(number);
      ensure(numbers.size <= maxBodyClosingRefs,
        `Too many closing issue references in PR body (maximum ${maxBodyClosingRefs}).`);
    }
  }
  return numbers;
}

function hasBodyClosingReference(body, repository) {
  try {
    return parseBodyClosingReferences(body, repository).size > 0;
  } catch (error) {
    if (error instanceof CheckError) return true;
    throw error;
  }
}

async function resolveIssue(github, repo, number, includeLabels) {
  const query = `
    query ResolveIssue($owner: String!, $repo: String!, $number: Int!, $includeLabels: Boolean!) {
      repository(owner: $owner, name: $repo) {
        issueOrPullRequest(number: $number) {
          __typename
          ...LinkedIssue
        }
      }
    }
    ${issueFragment}`;
  let data;
  let errors;
  try {
    const response = await github.graphql(query, {...repo, number, includeLabels});
    data = response?.data ?? response;
    errors = response?.errors;
  } catch (error) {
    errors = graphqlErrors(error);
    if (!Array.isArray(errors) || !errors.length) throw error;
    data = error.data ?? error.response?.data?.data ?? error.response?.data;
  }
  if (isNotFoundErrors(errors, data)) return null;
  checkGraphqlErrors(errors);
  ensure(data?.repository && typeof data.repository === 'object' &&
    Object.hasOwn(data.repository, 'issueOrPullRequest'), 'Invalid issue lookup response.');
  const node = data.repository.issueOrPullRequest;
  if (node === null || node?.__typename === 'PullRequest') return null;
  ensure(node && typeof node === 'object' && node.__typename === 'Issue', 'Invalid issue lookup response.');
  validateIssue(node);
  return node;
}

async function addBodyClosingIssues({github, repo, repository, pull, includeLabels}, issues) {
  const numbers = parseBodyClosingReferences(pull.body, repository);
  if (!numbers.size) return;
  const existing = new Set([...issues.values()].map(issue => issue.number));
  for (const number of numbers) {
    if (existing.has(number)) continue;
    const issue = await resolveIssue(github, repo, number, includeLabels);
    if (!issue || issues.has(issue.id)) continue;
    // Re-check after resolution in case the issue was transferred to another repository.
    if (!sameRepository(issue.repository.nameWithOwner, repository)) continue;
    issues.set(issue.id, issue);
    existing.add(issue.number);
  }
}

async function findInvalidLabel(github, issue, invalidIssueLabels) {
  if (!invalidIssueLabels.length) return null;
  const labels = new Set();
  const seen = new Set();
  let page = issue.labels;
  let cursor = null;
  for (;;) {
    const {nodes, next} = connection(page, cursor, seen);
    for (const label of nodes) {
      ensure(nonempty(label.name), 'Missing or invalid issue label.');
      labels.add(label.name.trim().toLowerCase());
    }
    if (!next) return invalidIssueLabels.find(name => labels.has(name));

    cursor = next;
    const data = await graphql(github, `
      query IssueLabels($id: ID!, $cursor: String!) {
        node(id: $id) {
          ... on Issue {
            id
            labels(first: 100, after: $cursor) {
              nodes { name }
              pageInfo { hasNextPage endCursor }
            }
          }
        }
      }`, {id: issue.id, cursor});
    ensure(data?.node?.id === issue.id, 'Label query did not return the expected issue.');
    page = data.node.labels;
  }
}

async function classifyIssues({github, invalidIssueLabels}, issues) {
  const invalid = new Map();
  const roadmapIds = [];
  const invalidCloseReasons = ['DUPLICATE', 'NOT_PLANNED'];
  const stateReasons = [null, 'REOPENED', 'COMPLETED', ...invalidCloseReasons];
  for (const [id, issue] of issues) {
    const {state, stateReason} = issue;
    ensure(['OPEN', 'CLOSED'].includes(state) && stateReasons.includes(stateReason),
      'Missing or invalid issue state or state reason.');
    const label = await findInvalidLabel(github, issue, invalidIssueLabels);
    if (state === 'CLOSED' && invalidCloseReasons.includes(stateReason)) {
      invalid.set(id, `closed as ${stateReason.toLowerCase().replace('_', ' ')}`);
    } else if (label) {
      invalid.set(id, `${label} label`);
    } else {
      roadmapIds.push(id);
    }
  }
  return {invalid, roadmapIds};
}

function isInaccessibleProjectItem(error, data) {
  const path = error?.path;
  if (error?.type !== 'FORBIDDEN' || !Array.isArray(path) || path[0] !== 'nodes' ||
      path[2] !== 'projectItems' || path[3] !== 'nodes') return false;

  const inBounds = (list, index) => Array.isArray(list) && Number.isInteger(index) && index >= 0 && index < list.length;
  if (!inBounds(data?.nodes, path[1])) return false;
  const items = data.nodes[path[1]]?.projectItems?.nodes;
  if (!inBounds(items, path[4])) return false;
  const item = items[path[4]];
  if (path.length === 5) return item === null;
  return path.length === 6 && path[5] === 'project' && (item === null || item?.project === null);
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
    let data;
    let errors;
    try {
      const response = await client.graphql(query, {login, number, ids: batch.ids, cursor: batch.cursor});
      data = response?.data ?? response;
      errors = response?.errors;
    } catch (error) {
      // Octokit throws GraphqlResponseError even when GitHub returns partial data.
      errors = graphqlErrors(error);
      if (!Array.isArray(errors) || !errors.length) throw error;
      data = error.data ?? error.response?.data?.data ?? error.response?.data;
    }
    if (!Array.isArray(errors) || !errors.every(error => isInaccessibleProjectItem(error, data))) {
      checkGraphqlErrors(errors);
    }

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
      const {nodes, next} = connection(node.projectItems, batch.cursor, seen, {allowNullNodes: true});
      ensure(nodes.every(item => item === null || item.project === null || nonempty(item.project?.id)),
        'Missing project ID on a project item.');
      const item = nodes.find(item => item?.project?.id === projectId);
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

function absentOn404(error) {
  if (error.status !== 404) throw error;
  return null;
}

// The PR's base.sha can predate a release cut, even after the PR is merged.
async function targetVersionSha({github, repo, pull}) {
  if (pull.merged) {
    const sha = pull.merge_commit_sha;
    ensure(nonempty(sha) && shaPattern.test(sha), 'Invalid merge commit SHA.');
    const {data} = await github.rest.git.getCommit({...repo, commit_sha: sha});
    const parent = data?.parents?.[0]?.sha;
    ensure(Array.isArray(data?.parents) && nonempty(parent) && shaPattern.test(parent),
      'Invalid first parent of the merge commit.');
    return parent;
  }

  const ref = 'heads/' + pull.base.ref;
  const response = await github.rest.git.getRef({...repo, ref}).catch(absentOn404);
  if (!response || Array.isArray(response.data)) return null;
  const {data} = response;
  ensure(data?.ref === 'refs/' + ref && data.object?.type === 'commit' &&
    nonempty(data.object.sha) && shaPattern.test(data.object.sha), 'Invalid target branch reference.');
  return data.object.sha;
}

function parseVersionFile(data, pages) {
  try {
    if (data?.type !== 'file' || data.encoding !== 'base64') return null;
    const encoded = data.content.replace(/\s/g, '');
    const bytes = Buffer.from(encoded, 'base64');
    if (bytes.toString('base64') !== encoded) return null;
    const text = new TextDecoder('utf-8', {fatal: true}).decode(bytes);
    if (!pages) return pomVersion(text);
    const releases = [...text.matchAll(/^## Release v(\d{2}\.(?:0[1-9]|1[0-2]))\.\d+[ \t]*$/gm)];
    return releases.length === 1 ? releases[0][1] : null;
  } catch {
    return null;
  }
}

async function readTargetVersion(pr, core) {
  const {github, repo, pull, checkVersionMatch} = pr;
  try {
    const sha = await targetVersionSha(pr);
    if (sha) {
      ensure(sha.toLowerCase() !== pull.head.sha.toLowerCase(), 'Target version SHA matches the PR head.');
      const pages = repo.owner === 'NVIDIA' && repo.repo === 'cudf-spark' && pull.base.ref === 'gh-pages';
      const path = pages ? 'docs/download.md' : 'pom.xml';
      const file = await github.rest.repos.getContent({...repo, path, ref: sha}).catch(absentOn404);
      const version = parseVersionFile(file?.data, pages);
      if (version) return version;
    }
  } catch (error) {
    if (checkVersionMatch) throw error;
  }
  if (checkVersionMatch) core.warning('Target branch version unavailable. Checking only for nonempty Roadmaps.');
  return null;
}

function cell(text) {
  const chars = [...text.replace(/[\p{C}\s]+/gu, ' ').trim()];
  const value = chars.length > 160 ? chars.slice(0, 157).join('') + '...' : chars.join('');
  return value.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;')
    .replaceAll('"', '&quot;').replaceAll("'", '&#x27;').replaceAll('@', '@\u200b')
    .replace(/:\/\/|www\./gi, '\u200b$&\u200b').replace(/[\\|[\]`*_~]/g, '\\$&');
}

function renderComment({issues, invalid, roadmaps, missing, mismatches, targetVersion: version}, pr, labelState) {
  const {pull, workflow, runUrl} = pr;
  const lines = [
    marker,
    `### ${invalid.size || missing || mismatches.size ? '🔴' : '🟢'} Issue Roadmap check`,
    '',
  ];
  if (invalid.size) {
    lines.push('For invalid links, use the canonical issue, remove the closing keyword, or re-triage the issue.', '');
  }
  if (pull.merged && (missing || mismatches.size)) lines.push('This PR has been merged.', '');
  if (missing) {
    lines.push(pull.merged || invalid.size || mismatches.size ? 'Please set the Roadmap for issues marked "Not set".' :
      'Please set the issue Roadmap before merging this PR.', '');
  }
  if (mismatches.size) lines.push('Please update the Roadmaps marked "version mismatch" to match the target branch version.', '');
  if (!issues.size) {
    lines.push('No linked closing issues require a Roadmap.');
  } else {
    lines.push('| Linked Issue | Current Roadmap |' + (version ? ' Current target branch version |' : ''),
      '| --- | --- |' + (version ? ' --- |' : ''));
    for (const [id, issue] of issues) {
      const link = `[#${issue.number}](${issue.url})`;
      const reason = invalid.get(id);
      let value = cell(reason ? `Invalid link (${reason})` : roadmaps.get(id) || 'Not set');
      if (mismatches.has(id)) value += ' (version mismatch)';
      const targetVersion = reason ? '—' : version;
      lines.push(`| ${link} ${cell(issue.title)} | ${value} |` + (version ? ` ${targetVersion} |` : ''));
    }
  }
  const workflowName = cell(nonempty(workflow) ? workflow : 'Issue Roadmap check');
  const workflowRef = runUrl ? `[${workflowName}](${runUrl})` : `"${workflowName}"`;
  lines.push('',
    `**Note: To re-check after updating issue Roadmaps or status, rerun the ${workflowRef} workflow. ` +
    'Once it completes, refresh this page if this comment does not update automatically.**');
  if (labelState) lines.push('', labelState);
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

async function fetchPull(github, repo, number) {
  let pull;
  try {
    ({data: pull} = await github.rest.pulls.get({...repo, pull_number: number}));
  } catch (error) {
    if (error.status === 404) return null;
    throw error;
  }
  ensure(['open', 'closed'].includes(pull?.state) && typeof pull.merged === 'boolean', 'Invalid PR state.');
  ensure(nonempty(pull.head?.sha) && shaPattern.test(pull.head.sha), 'Invalid PR head SHA.');
  ensure(nonempty(pull.base?.ref), 'Invalid PR base ref.');
  return pull;
}

async function resolvePull(github, context, options) {
  const {repository} = options;
  const {eventName, payload} = context;
  const number = eventNumber(context, options);
  if (!number) return null;
  ensure(options.apiUrl === apiUrl || options.apiUrl === apiUrl + '/', 'Invalid GITHUB_API_URL.');
  ensure(nonempty(repository) && repositoryPattern.test(repository), 'Invalid GITHUB_REPOSITORY.');
  const [owner, repoName] = repository.split('/');
  const repo = {owner, repo: repoName};
  configureRequests(github);
  function isEligible(pr) {
    if (!pr) return false;
    const open = pr.state === 'open' && !pr.merged;
    const merged = pr.state === 'closed' && pr.merged;
    if (eventName === 'workflow_dispatch') return open || merged;
    return !/\[bot\]/i.test(pr.title) && (payload.action === 'closed' ? merged : open);
  }
  const pull = await fetchPull(github, repo, number);
  if (!isEligible(pull)) return null;

  const invalidIssueLabels = parseInvalidIssueLabels(options.invalidIssueLabels);
  const workflow = nonempty(context.workflow) ? context.workflow : null;
  const runUrl = positive(context.runId) ? `https://github.com/${repository}/actions/runs/${context.runId}` : null;
  return {
    github, repo, repository, number, pull, eventName, payload, workflow, runUrl,
    suggestVersion: booleanInput(options.suggestVersion, 'suggest-version'),
    checkVersionMatch: booleanInput(options.checkVersionMatch, 'check-version-match'),
    invalidIssueLabels, includeLabels: invalidIssueLabels.length > 0,
    missingRoadmapLabel: parseMissingRoadmapLabel(options.missingRoadmapLabel),
    async stillCurrent() {
      // The default workflow does not start a replacement run for a push.
      const current = await fetchPull(github, repo, number);
      if (!isEligible(current) || current.state !== pull.state || current.merged !== pull.merged ||
          current.base.ref !== pull.base.ref || current.body !== pull.body) return null;
      return {existingLabel: this.missingRoadmapLabel && findPrLabel(current, this.missingRoadmapLabel)};
    },
  };
}

async function findClosingIssues(pr, comment, wait) {
  const {eventName, payload, pull} = pr;
  let {issues, defaultBranch} = await closingIssues(pr);
  if (pull.base.ref !== defaultBranch) {
    // GitHub does not auto-link closing keywords on non-default base branches.
    await addBodyClosingIssues(pr, issues);
    return issues;
  }
  // Even a nonempty list can be missing new links or still contain removed ones.
  const changes = payload.changes ?? {};
  const justMerged = payload.action === 'closed' && !issues.size;
  const linksMayHaveChanged = justMerged || payload.action === 'opened' ||
    (payload.action === 'edited' && (Object.hasOwn(changes, 'body') || Object.hasOwn(changes, 'base')));
  if (eventName !== 'pull_request_target' || !linksMayHaveChanged ||
      (!comment && !closingKeyword.test(pull.body ?? ''))) {
    return issues;
  }
  // Back off up to 2/4/8/16s while GitHub indexes a same-repository closing keyword.
  for (const [attempt, delay] of [2000, 4000, 8000, 16000].entries()) {
    await wait(delay);
    ({issues} = await closingIssues(pr));
    if (justMerged || issues.size || (attempt === 0 && !hasBodyClosingReference(pull.body, pr.repository))) break;
  }
  return issues;
}

async function queryRoadmaps(getOctokit, options, project, ids) {
  if (!ids.length) return new Map();
  const token = options.projectToken;
  ensure(nonempty(token), 'A required GitHub token is missing.');
  const client = getOctokit(token, {baseUrl: apiUrl});
  configureRequests(client);
  return readRoadmaps(client, project, ids);
}

async function evaluateRoadmaps(pr, core, comment, issues, invalid, roadmaps) {
  const missing = [...roadmaps.values()].some(value => !value);
  const showVersion = pr.suggestVersion && (comment || invalid.size || missing);
  const targetVersion = roadmaps.size && (pr.checkVersionMatch || showVersion) ?
    await readTargetVersion(pr, core) : null;
  const mismatches = new Set();
  if (pr.checkVersionMatch && targetVersion) {
    for (const [id, value] of roadmaps) {
      if (value && value !== targetVersion) mismatches.add(id);
    }
  }
  return {issues, invalid, roadmaps, missing, mismatches, targetVersion};
}

async function syncStickyComment({github, repo, number}, comment, body) {
  if (comment) {
    await github.rest.issues.updateComment({...repo, comment_id: comment.id, body});
  } else {
    // A timed-out createComment may have succeeded; never retry it into a duplicate comment.
    await github.rest.issues.createComment({...repo, issue_number: number, body, request: {retries: 0}});
  }
}

function findPrLabel({labels}, target) {
  ensure(Array.isArray(labels) && labels.every(label => label && typeof label === 'object' && nonempty(label.name)),
    'Missing or invalid PR labels.');
  const name = target.toLowerCase();
  return labels.find(label => label.name.toLowerCase() === name)?.name ?? null;
}

function labelStateMarker({missingRoadmapLabel, checkVersionMatch}, project, result) {
  const {invalid, roadmaps, mismatches, targetVersion} = result;
  const issues = [...result.issues].map(([id, issue]) => {
    const value = roadmaps.get(id) ?? null;
    let status = value ? 'ok' : 'missing';
    if (invalid.has(id)) status = 'invalid';
    else if (mismatches.has(id)) status = 'mismatch';
    return [issue.number, status, value];
  }).sort(([a], [b]) => a - b);
  const state = {project, label: missingRoadmapLabel.toLowerCase(), checkVersionMatch,
    targetVersion: checkVersionMatch ? targetVersion : null, issues};
  // Keep the JSON inside a single HTML comment.
  const json = JSON.stringify(state).replaceAll('--', '\\u002d\\u002d')
    .replaceAll('<', '\\u003c').replaceAll('>', '\\u003e');
  return `<!-- roadmap-label-state:v1:${json} -->`;
}

async function syncMissingRoadmapLabel(pr, existing, comment, labelState) {
  const {github, repo, number, missingRoadmapLabel: label} = pr;
  if (labelState && !existing) {
    // Respect a manual removal until the failure changes or a maintainer dispatches a check.
    if (pr.eventName === 'pull_request_target' && comment?.body.includes(labelState)) return;
    await github.rest.issues.addLabels({...repo, issue_number: number, labels: [label]});
  }
  if (!labelState && existing) {
    try {
      await github.rest.issues.removeLabel({...repo, issue_number: number, name: existing});
    } catch (error) {
      if (error.status !== 404) throw error;
    }
  }
}

async function syncFeedback(pr, project, comment, result) {
  const label = pr.missingRoadmapLabel;
  const existing = label && findPrLabel(pr.pull, label);
  const needsLabel = result.missing || result.mismatches.size > 0;
  const labelState = label && needsLabel ? labelStateMarker(pr, project, result) : null;
  const body = comment || result.invalid.size || needsLabel ? renderComment(result, pr, labelState) : null;
  const writeComment = body && body !== comment?.body;
  if (!writeComment && (!label || Boolean(existing) === needsLabel)) return true;

  const current = await pr.stillCurrent();
  if (!current) return false;
  // Publish the marker only after label synchronization succeeds.
  if (label) await syncMissingRoadmapLabel(pr, current.existingLabel, comment, labelState);
  if (writeComment) await syncStickyComment(pr, comment, body);
  return true;
}

function reportResult(core, {issues, invalid, missing, mismatches}) {
  const failures = [];
  if (invalid.size) failures.push('Invalid closing issue links. See the PR comment for details.');
  if (missing) failures.push('One or more linked closing issues need a Roadmap.');
  if (mismatches.size) failures.push('One or more Roadmaps do not match the target branch version.');
  if (!failures.length) return issues.size ? 'passed' : 'no_issues';
  core.setFailed(failures.join(' '));
  if (invalid.size) return 'invalid_issue';
  return missing ? 'missing' : 'version_mismatch';
}

async function run({github, getOctokit, context, core, options, wait = sleep}) {
  // 1. Resolve the event to an eligible open or merged PR.
  const pr = await resolvePull(github, context, options);
  if (!pr) return 'skipped';

  // 2. Validate check settings and load any existing reminder comment.
  const project = parseProject(options.projectUrl);
  const comment = await stickyComment(github, pr.repo, pr.number);

  // 3. Classify the merged closing issues and check Roadmaps only for valid links.
  const issues = await findClosingIssues(pr, comment, wait);
  const {invalid, roadmapIds} = await classifyIssues(pr, issues);
  const roadmaps = await queryRoadmaps(getOctokit, options, project, roadmapIds);
  const result = await evaluateRoadmaps(pr, core, comment, issues, invalid, roadmaps);

  // 4. Revalidate once before syncing the label and sticky comment.
  if (!await syncFeedback(pr, project, comment, result)) return 'skipped';
  return reportResult(core, result);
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
