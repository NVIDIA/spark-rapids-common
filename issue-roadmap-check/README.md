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

# Pre-merge issue Roadmap check

This composite action checks every issue GitHub says an open pull request will
close, including issues in other repositories. An issue needs a nonempty
`Roadmap` single-select value in the configured GitHub Project. Issues outside
the project also count as missing. The action never assigns a Roadmap.

The first missing value triggers a sticky PR comment. The checkbox shows the
last result. Toggle it in either direction to recheck after updating the project.
A passing check updates an existing reminder and otherwise stays silent.

## Inputs

| Input | Default | Purpose |
| --- | --- | --- |
| `github-token` | Required | Use `${{ secrets.GITHUB_TOKEN }}` to read the PR, closing issues and base files, maintain the comment and publish commit statuses. |
| `project-token` | Required | Use a separate read-only secret such as `PROJECT_READ_TOKEN` with access to the project and all linked issues. |
| `project-url` | `https://github.com/orgs/NVIDIA/projects/4` | GitHub.com organization or user project URL. |
| `status-context` | `issue-roadmap-check` | Commit status context on the current PR head. |
| `cooldown-seconds` | `3` | Nonnegative integer. Use `0` to disable the checkbox cooldown. |
| `suggest-version` | `true` | Set to `false` to omit the optional `Suggested (Ref Only)` column. |
| `pr-number` | Empty | Required for manual runs. Supply a positive decimal PR number without spaces or leading zeros. |

When enabled, the suggestion comes from the direct project version in `pom.xml`
at `base.sha`. For `NVIDIA/cudf-spark` targeting `gh-pages`, it comes from the
release heading in `docs/download.md`. An unavailable or ambiguous version omits
the column. The suggested `YY.MM` never affects the result.
The action omits the column if the runner lacks `python3` to parse `pom.xml`.

## Output

| `result` | Commit status | Meaning |
| --- | --- | --- |
| `passed` | `success` | Every linked closing issue has a Roadmap. |
| `no_issues` | `success` | No closing issues were found. The project token was unused. |
| `missing` | `failure` | At least one issue needs a Roadmap. The action exits successfully. |
| `skipped` | Unchanged | The event is ineligible, the PR is absent or closed, or the head changed during the check. |
| `cooldown` | Unchanged | A recent success or failure for this head and context restores the checkbox without querying the project. |
| `error` | `error` when possible | A required check failed, for example because of permissions or incomplete API data. The action exits with code 1. |

## Caller workflow

Use a runner that supports Node.js 24 actions. The action uses the Octokit
clients provided by `actions/github-script@v9`. Pin the action to a reviewed full commit SHA by replacing `<full-commit-sha>` below.
Keep this job free of PR checkouts and untrusted code. The action only uses
GitHub.com APIs and never reads files at `head.sha`. It creates the read-only
project client only when GitHub reports linked closing issues.

The job grants the repository token PR read access, issue read and comment
write access, and commit status write access. Omit `contents: read` when
`suggest-version` is disabled.

```yaml
name: Pre-merge issue Roadmap check

on:
  pull_request_target:
    types: [opened, edited, reopened, ready_for_review, synchronize]
  issue_comment:
    types: [edited]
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
       github.event.pull_request.user.type != 'Bot' &&
       (github.event.action != 'edited' || github.event.changes.body || github.event.changes.base)) ||
      (github.event_name == 'issue_comment' && github.event.issue.pull_request &&
       github.event.issue.state == 'open' &&
       github.event.comment.user.login == 'github-actions[bot]' &&
       contains(github.event.comment.body, '<!-- issue-roadmap-reminder:v1 -->'))
    concurrency:
      group: issue-roadmap-check-${{ github.event.pull_request.number || github.event.issue.number || inputs.pr_number }}
      cancel-in-progress: false
    runs-on: ubuntu-latest
    timeout-minutes: 5
    permissions:
      contents: read
      pull-requests: read
      issues: write
      statuses: write
    steps:
      - uses: NVIDIA/spark-rapids-common/issue-roadmap-check@<full-commit-sha>
        with:
          github-token: ${{ secrets.GITHUB_TOKEN }}
          project-token: ${{ secrets.PROJECT_READ_TOKEN }}
          pr-number: ${{ inputs.pr_number }}
```
