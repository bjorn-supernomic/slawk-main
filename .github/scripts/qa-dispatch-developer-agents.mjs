#!/usr/bin/env bun

const parseBoolean = (value, fallback = false) => {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  return `${value}`.toLowerCase() === 'true';
};

class GitHubApiError extends Error {
  constructor(message, status, payload) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.payload = payload;
  }
}

const createGitHubClient = ({ token, repository }) => {
  const [owner, repo] = repository.split('/');
  if (!owner || !repo) {
    throw new Error(`Invalid GITHUB_REPOSITORY: ${repository}`);
  }

  const request = async (method, endpoint, body) => {
    const response = await fetch(`https://api.github.com${endpoint}`, {
      method,
      headers: {
        Accept: 'application/vnd.github+json',
        Authorization: `Bearer ${token}`,
        'Content-Type': 'application/json',
        'User-Agent': 'slawk-qa-dispatcher',
      },
      body: body ? JSON.stringify(body) : undefined,
    });

    const text = await response.text();
    let payload = null;
    if (text) {
      try {
        payload = JSON.parse(text);
      } catch {
        payload = { raw: text };
      }
    }

    if (!response.ok) {
      throw new GitHubApiError(payload?.message || `${method} ${endpoint} failed`, response.status, payload);
    }

    return payload;
  };

  return {
    ensureLabel: async (name, color, description) => {
      try {
        await request('POST', `/repos/${owner}/${repo}/labels`, { name, color, description });
      } catch (error) {
        if (error instanceof GitHubApiError && error.status === 422) {
          return;
        }
        throw error;
      }
    },
    listOpenQaIssues: async () => {
      const query = new URLSearchParams({
        state: 'open',
        labels: 'qa-agent',
        sort: 'created',
        direction: 'asc',
        per_page: '100',
      });
      const issues = await request('GET', `/repos/${owner}/${repo}/issues?${query.toString()}`);
      return issues.filter((issue) => !issue.pull_request);
    },
    addLabels: (issueNumber, labels) =>
      request('POST', `/repos/${owner}/${repo}/issues/${issueNumber}/labels`, { labels }),
    commentOnIssue: (issueNumber, body) =>
      request('POST', `/repos/${owner}/${repo}/issues/${issueNumber}/comments`, { body }),
    dispatchWorkflow: (workflowFileName, ref, inputs) =>
      request('POST', `/repos/${owner}/${repo}/actions/workflows/${workflowFileName}/dispatches`, {
        ref,
        inputs,
      }),
  };
};

const hasAnyLabel = (issue, labelSet) => {
  const currentLabels = new Set((issue.labels ?? []).map((label) => label?.name).filter(Boolean));
  return [...labelSet].some((entry) => currentLabels.has(entry));
};

const run = async () => {
  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;
  const workflowFileName = process.env.DEV_AGENT_WORKFLOW_FILE || 'developer-agent.yml';
  const workflowRef = process.env.DEV_AGENT_WORKFLOW_REF || process.env.GITHUB_REF_NAME || 'main';
  const maxIssues = Number.parseInt(process.env.MAX_ISSUES_TO_DISPATCH || '3', 10);
  const dryRun = parseBoolean(process.env.DEV_AGENT_DRY_RUN, true);

  if (!token || !repository) {
    console.warn('Skipping developer dispatch because GITHUB_TOKEN or GITHUB_REPOSITORY is missing.');
    return;
  }

  if (Number.isNaN(maxIssues) || maxIssues < 1) {
    console.warn(`Invalid MAX_ISSUES_TO_DISPATCH value: ${process.env.MAX_ISSUES_TO_DISPATCH}`);
    return;
  }

  const client = createGitHubClient({ token, repository });
  await client.ensureLabel('dev-agent:queued', '0366d6', 'Queued for autonomous developer agent');
  await client.ensureLabel('dev-agent:in-progress', 'fbca04', 'Currently being handled by developer agent');
  await client.ensureLabel('dev-agent:done', '0e8a16', 'Developer agent reported completion');
  await client.ensureLabel('dev-agent:blocked', 'b60205', 'Developer agent is blocked and needs human input');

  const queueExclusionLabels = new Set(['dev-agent:queued', 'dev-agent:in-progress', 'dev-agent:done']);
  const candidates = (await client.listOpenQaIssues())
    .filter((issue) => !hasAnyLabel(issue, queueExclusionLabels))
    .slice(0, maxIssues);

  if (!candidates.length) {
    console.log('No new qa-agent issues eligible for developer dispatch.');
    return;
  }

  let dispatched = 0;
  for (const issue of candidates) {
    await client.addLabels(issue.number, ['dev-agent:queued']);
    await client.commentOnIssue(
      issue.number,
      [
        'Autonomous dispatcher queued this issue for a developer-agent run.',
        `Dry run: \`${dryRun}\``,
      ].join('\n'),
    );

    await client.dispatchWorkflow(workflowFileName, workflowRef, {
      issue_number: `${issue.number}`,
      dry_run: `${dryRun}`,
    });
    dispatched += 1;
  }

  console.log(`Developer agent workflows dispatched: ${dispatched}`);
};

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
