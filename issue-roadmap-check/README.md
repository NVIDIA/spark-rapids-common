<!--
Copyright (c) 2026, NVIDIA CORPORATION.

Licensed under the Apache License, Version 2.0 (the "License");
you may not use this file except in compliance with the License.
You may obtain a copy of the License at

    http://www.apache.org/licenses/LICENSE-2.0

Unless required by applicable law or agreed to in writing, software
distributed under the License is distributed on an "AS IS" BASIS,
WITHOUT WARRANTIES OR CONDITIONS OF ANY KIND, either express or implied.
See the License for the specific language governing permissions and
limitations under the License.
-->

# Issue Roadmap check

This composite action checks only closing issues in the PR's base repository.
It skips cross-repository issues, including issues transferred elsewhere.

- **Default branch** — Use only GitHub's `closingIssuesReferences`.
- **Other base branches** — Combine `closingIssuesReferences` with closing
  keywords in the PR body, such as `Fixes #7`, `Closes owner/repo#8`, or
  `Resolves https://github.com/owner/repo/issues/9`. Repository names are
  matched case-insensitively. Closing keywords count at the start of a line
  or list item, after `(` or `[`, or after `.`, `;`, `!`, or `?` followed by whitespace.
  At these boundaries, you can prefix the keyword with `This` or `This PR`
  and repeat keywords in a comma-separated list (e.g., `Fixes #7, Closes #8`).
  Fenced code blocks, inline code, HTML comments, and blockquotes are ignored.
  More than 20 distinct same-repository references in the body fail the check.

The same rules apply to every base branch after deduplication.

- A link is invalid if the issue is `CLOSED` with reason `DUPLICATE` or
  `NOT_PLANNED`, or has a label listed in `invalid-issue-labels`. By default,
  these are `duplicate`, `wontfix`, and `invalid`. Matching labels take
  precedence even on `COMPLETED` issues or alongside `? - Needs Triage`.
  Link the canonical issue, remove the closing keyword, or re-triage the issue.
- All other issues need a nonempty `Roadmap` single-select value in the
  configured GitHub Project. By default, this includes issues labeled only
  `? - Needs Triage` and issues closed as `COMPLETED`, including backports to `release/*`.
  Issues outside the project count as missing. The action never assigns a Roadmap.

Invalid links, missing Roadmaps and version mismatches fail the job and appear in one sticky
PR comment. A passing check updates an existing reminder and otherwise stays
silent. The comment shows the last completed check. Label updates run before
comment publication. If a label update fails, the previous comment stays unchanged.

After correcting the links or Roadmaps, use GitHub Actions **Re-run** to
refresh the comment. Both **Re-run** and `workflow_dispatch` require repository
write access. If you lack write access, ask a maintainer to rerun the check.

## Inputs

| Input | Default | Purpose |
| --- | --- | --- |
| `github-token` | Required | Use `${{ secrets.GITHUB_TOKEN }}` to read the PR, closing issues and base files, and maintain the PR comment. |
| `project-token` | Required | Use a separate read-only secret such as `PROJECT_READ_TOKEN` with access to the project and eligible issues. |
| `project-url` | `https://github.com/orgs/NVIDIA/projects/4` | GitHub.com organization or user project URL. |
| `invalid-issue-labels` | `duplicate,wontfix,invalid` | Replace the default list with comma- or newline-separated label names. |
| `missing-roadmap-label` | Empty | Optional PR label for missing or mismatched Roadmaps. |
| `suggest-version` | `true` | Show the target branch version in comments even when version matching is off. |
| `check-version-match` | `false` | Require an exact `YY.MM` match and show the resolved version even if `suggest-version` is `false`. |
| `pr-number` | Empty | Required for manual runs. Supply a positive decimal PR number without spaces or leading zeros. |

Label names can contain spaces and punctuation, but no control characters,
and are limited to 50 characters each. The action trims names, ignores case,
and removes duplicates. The comment shows the first match in configured order.
Set `invalid-issue-labels` to `''` or whitespace to skip label queries.
The action still checks closure reasons.

Leave `missing-roadmap-label` empty to disable PR labeling. With the existing
`pull-requests: write` permission, the action adds the label if any valid closing
issue has a missing or mismatched Roadmap, even alongside invalid links, and
removes it otherwise.
With the sample permissions, the label must already exist in the target repository.
Automatic checks respect manual removal while the recorded issues, Roadmaps,
target version and label configuration remain unchanged, even after merge.
Use `workflow_dispatch` to force label synchronization.

The action reads the target branch tip for open PRs and the first parent of
`merge_commit_sha` for merged PRs. For a multi-commit rebase, that parent can
be an earlier commit from the same PR. It extracts `YY.MM` from the top-level
`pom.xml` version using `python3`, or from the release heading in `docs/download.md`
for `NVIDIA/cudf-spark` targeting `gh-pages`. With `check-version-match` enabled,
a missing branch or file, an unreadable version or unavailable `python3` triggers
a warning and only the nonempty check runs. API failures such as 403 or 5xx and
invalid merge history fail the job. With suggestions alone, lookup failures
simply omit the version column.

The trimmed Roadmap must match exactly when checked. For example, `26.12.1`
does not match `26.12`. Backports, forward-ports and follow-ups that reuse an
issue across releases can therefore report an intentional mismatch.

## Output

| `result` | Workflow job | Meaning |
| --- | --- | --- |
| `passed` | Success | All closing issue links are valid and their Roadmaps passed the applicable checks. |
| `invalid_issue` | Failed | At least one closing issue link is invalid. This takes precedence over missing and mismatched Roadmaps. |
| `no_issues` | Success | No eligible closing issues were found. The project token was unused. |
| `missing` | Failed | At least one issue needs a Roadmap. This takes precedence over version mismatches. |
| `version_mismatch` | Failed | At least one Roadmap differs from the target branch version. |
| `skipped` | Success | The event or PR is ineligible, the PR state, base branch or body changed before a write, or an automatic run found `[bot]` in the title. |
| `error` | Failed | A required API call or validation failed. Errors before publication leave the comment unchanged. |

## Caller workflow

Use a runner that supports Node.js 24 actions. The action uses the Octokit
clients provided by `actions/github-script@v9`. Pin the action to a reviewed
full commit SHA by replacing `<full-commit-sha>` below. Keep this job free of
PR checkouts and untrusted code. The action only uses GitHub.com APIs and never
reads files at `head.sha`. It uses `github-token` for PR body references and
issue labels. It creates the read-only project client only when at least one
valid link requires a Roadmap check.

The job grants the repository token PR read and comment write access
(`pull-requests: write`) and issue read access (`issues: read`). Omit
`contents: read` only when both `suggest-version` and `check-version-match` are disabled.

With `check-version-match` enabled, we recommend limiting automatic checks to
PRs targeting `main` or `release/*`. Add
`branches: [main, 'release/*']` under `pull_request_target`. The `release/*`
pattern matches one level below `release/` (e.g., `release/26.12`). The filter
does not apply to manual `workflow_dispatch` runs.

The `closed` event checks merged PRs only. After merge, rerun that check or
use `workflow_dispatch` from `main` with `pr_number`. Manual dispatch also works
after GitHub's 30-day rerun window or after changing linked issues in the PR's
**Development** sidebar. Sidebar edits do not trigger `pull_request_target`.

```yaml
name: Issue Roadmap check

on:
  pull_request_target:
    types: [opened, edited, reopened, ready_for_review, closed]
  workflow_dispatch:
    inputs:
      pr_number:
        description: Pull request number
        type: string
        required: true

jobs:
  issue-roadmap-check:
    if: >-
      github.event_name == 'workflow_dispatch' ||
      (github.event_name == 'pull_request_target' &&
       !contains(github.event.pull_request.title, '[bot]') &&
       ((github.event.action == 'closed' &&
         github.event.pull_request.merged == true) ||
        github.event.pull_request.state == 'open'))
    concurrency:
      group: issue-roadmap-check-${{ github.event.pull_request.number || inputs.pr_number }}
      cancel-in-progress: true
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
      pull-requests: write
      issues: read
    steps:
      - uses: NVIDIA/spark-rapids-common/issue-roadmap-check@<full-commit-sha>
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          project-token: ${{ secrets.PROJECT_READ_TOKEN }}
          pr-number: ${{ inputs.pr_number }}
```
