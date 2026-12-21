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

This composite action checks only closing issues in the PR's base repository.
It skips cross-repository issues, including issues transferred elsewhere.

- **Default branch** — Use only GitHub's `closingIssuesReferences`.
- **Other base branches** — Combine `closingIssuesReferences` with closing
  keywords in the PR body, such as `Fixes #7`, `Closes owner/repo#8`, or
  `Resolves https://github.com/owner/repo/issues/9`. Repository names are
  matched case-insensitively. Fenced code blocks, inline code, and HTML
  comments are ignored. More than 20 distinct same-repository references
  in the body fail the check.

Each eligible issue needs a nonempty
`Roadmap` single-select value in the configured GitHub Project. Issues outside
the project also count as missing. The action never assigns a Roadmap.

The first missing value posts a sticky PR comment and fails the workflow job so
collaborators can use the native GitHub Actions **Re-run** button after
updating the project. A passing check updates an existing reminder and
otherwise stays silent.

## Inputs

| Input | Default | Purpose |
| --- | --- | --- |
| `github-token` | Required | Use `${{ secrets.GITHUB_TOKEN }}` to read the PR, closing issues and base files, and maintain the PR comment. |
| `project-token` | Required | Use a separate read-only secret such as `PROJECT_READ_TOKEN` with access to the project and eligible issues. |
| `project-url` | `https://github.com/orgs/NVIDIA/projects/4` | GitHub.com organization or user project URL. |
| `suggest-version` | `true` | Set to `false` to omit the optional `Current target branch version` column. |
| `pr-number` | Empty | Required for manual runs. Supply a positive decimal PR number without spaces or leading zeros. |

When enabled, the target branch version comes from the direct project version
in `pom.xml` at `base.sha`. For `NVIDIA/cudf-spark` targeting `gh-pages`, it
comes from the release heading in `docs/download.md`. An unavailable or
ambiguous version omits the column. The target branch `YY.MM` never affects the
result. The action omits the column if the runner lacks `python3` to parse
`pom.xml`.

## Output

| `result` | Workflow job | Meaning |
| --- | --- | --- |
| `passed` | Success | Every eligible closing issue has a Roadmap. |
| `no_issues` | Success | No eligible closing issues were found. The project token was unused. |
| `missing` | Failed | At least one issue needs a Roadmap. Update the project and rerun the workflow. |
| `skipped` | Success | The event is ineligible, the PR is missing or closed, the base branch or body changed before a comment write, or an automatic run found `[bot]` in the title. |
| `error` | Failed | A required check failed, for example because of permissions or incomplete API data. |

## Caller workflow

Use a runner that supports Node.js 24 actions. The action uses the Octokit
clients provided by `actions/github-script@v9`. Pin the action to a reviewed
full commit SHA by replacing `<full-commit-sha>` below. Keep this job free of
PR checkouts and untrusted code. The action only uses GitHub.com APIs and never
reads files at `head.sha`. It resolves PR body references using `github-token`
and creates the read-only project client only when eligible closing issues are
found.

The job grants the repository token PR read and comment write access
(`pull-requests: write`) and issue read access (`issues: read`). Omit
`contents: read` when `suggest-version` is disabled.

```yaml
name: Pre-merge issue Roadmap check

on:
  pull_request_target:
    types: [opened, edited, reopened, ready_for_review]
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
       !contains(github.event.pull_request.title, '[bot]'))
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
