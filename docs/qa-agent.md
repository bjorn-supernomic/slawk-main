# QA Agent Pipeline

This repo now includes an autonomous QA loop:

- QA workflow: `.github/workflows/qa-agent.yml`
- Developer dispatcher: `.github/scripts/qa-dispatch-developer-agents.mjs`
- Developer workflow: `.github/workflows/developer-agent.yml`
- QA system prompt: `my_prompts/qa_agent_system_prompt.md`

## What It Does

1. Starts from a clean GitHub-hosted VM (`ubuntu-latest`)
2. Boots PostgreSQL service
3. Installs backend/frontend dependencies with Bun
4. Runs backend tests
5. Runs Playwright QA tests and writes JSON results
6. Converts Playwright failures into:
   - `frontend/playwright-report/qa-report.md`
   - one GitHub issue per unique failing scenario
7. Optionally auto-dispatches `developer-agent` runs for queued QA issues

Issues are deduplicated with a fingerprint marker in the issue body so repeat runs comment on existing issues instead of spamming duplicates.

## Trigger Modes

- Manual: `Actions -> qa-agent -> Run workflow`
- Automatic: every 6 hours via cron schedule

## Manual Inputs

- `create_issues`: enable/disable issue creation
- `dispatch_developer_agents`: queue developer-agent runs from QA issues
- `developer_agent_dry_run`: if true, validates orchestration without code changes
- `max_issues_to_dispatch`: cap developer-agent queue per run
- `force_canary_failure`: injects one synthetic QA bug for end-to-end testing

## Labels Created Automatically

- `qa-agent`
- `qa:critical`
- `qa:high`
- `qa:medium`
- `qa:low`
- `dev-agent:queued`
- `dev-agent:in-progress`
- `dev-agent:done`
- `dev-agent:blocked`

## Live Developer-Agent Hook

The `developer-agent` workflow can run a real coding-agent command when dispatched with `dry_run=false`.

- Configure repository secret: `DEV_AGENT_COMMAND`
- The command runs in the checked-out repo and receives issue context via env:
  - `ISSUE_NUMBER`
  - `GITHUB_REPOSITORY`

Example command idea:

```bash
codex exec "Fix issue #$ISSUE_NUMBER, add tests, run full suite, commit and open PR"
```

## Report and Artifact Paths

- Playwright JSON input: `frontend/playwright-report/results.json`
- Generated markdown report: `frontend/playwright-report/qa-report.md`
- QA issue summary JSON: `.github/qa-issue-summary.json`
- Uploaded artifacts:
  - `backend/test-output.log`
  - `frontend/playwright-report`
  - `frontend/test-results`

## Local Dry Run

If you want to test the parser locally without creating issues:

```bash
QA_CREATE_ISSUES=false \
PLAYWRIGHT_RESULTS_PATH=frontend/playwright-report/results.json \
QA_REPORT_PATH=frontend/playwright-report/qa-report.md \
bun .github/scripts/qa-open-issues.mjs
```

## End-to-End Validation Run

Use this to validate autonomous orchestration without code changes:

1. Run `qa-agent` manually with:
   - `create_issues=true`
   - `dispatch_developer_agents=true`
   - `developer_agent_dry_run=true`
   - `force_canary_failure=true`
2. Confirm one `qa-agent` issue is created (synthetic canary failure).
3. Confirm the same issue gets labels:
   - `dev-agent:queued` -> `dev-agent:in-progress` -> `dev-agent:done`
4. Confirm issue comments show dispatcher and developer-agent activity.
5. Optional live test: re-run with `developer_agent_dry_run=false` after setting `DEV_AGENT_COMMAND`.

## CTO Prompt Snippet

Use this for your orchestration agent:

```text
Run the qa-agent workflow.
When issues are opened with label qa-agent, assign one developer agent per issue.
Each developer agent must:
1) write or update a test that reproduces the issue,
2) implement a fix,
3) run full test suites,
4) commit with the issue number in the message.
```
