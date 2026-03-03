#!/usr/bin/env bun

import { createHash } from 'node:crypto';
import { existsSync, promises as fs } from 'node:fs';
import path from 'node:path';

const FAILED_STATUSES = new Set(['failed', 'timedOut', 'interrupted']);
const DEFAULT_RESULTS_PATH = 'frontend/playwright-report/results.json';
const DEFAULT_REPORT_PATH = 'frontend/playwright-report/qa-report.md';

const normalizeText = (value) => `${value ?? ''}`.replace(/\r\n/g, '\n').trim();
const truncateText = (value, maxLength) => (value.length <= maxLength ? value : `${value.slice(0, maxLength - 3)}...`);
const toPosix = (value) => value.split(path.sep).join('/');
const parseBoolean = (value, fallback = false) => {
  if (value === undefined || value === null || value === '') {
    return fallback;
  }
  return `${value}`.toLowerCase() === 'true';
};
const toRepoPath = (value) => {
  if (!value) return 'unknown';
  const resolved = path.isAbsolute(value) ? value : path.resolve(value);
  return toPosix(path.relative(process.cwd(), resolved));
};

const isFailedStatus = (status) => FAILED_STATUSES.has(`${status ?? ''}`);

const extractErrorMessage = (result) => {
  const directMessage = normalizeText(result?.error?.message);
  if (directMessage) {
    return directMessage;
  }

  const fromErrors = (result?.errors ?? [])
    .map((entry) => normalizeText(entry?.message ?? entry?.value))
    .filter(Boolean)
    .join('\n\n');

  return fromErrors || 'No error message captured by Playwright.';
};

const classifySeverity = (errorText) => {
  const normalized = errorText.toLowerCase();
  if (/(econnrefused|failed to fetch|internal server error|database|net::err|500\b|503\b|cannot connect)/.test(normalized)) {
    return 'Critical';
  }

  if (/(timeout|timed out|expect\(.*\)\.to(be|have)|locator|strict mode violation)/.test(normalized)) {
    return 'High';
  }

  if (/(detached|retry|flaky|element is not attached)/.test(normalized)) {
    return 'Medium';
  }

  return 'Medium';
};

const sanitizeTitle = (value) => truncateText(value.replace(/\s+/g, ' ').trim(), 180);
const escapeRegex = (value) => value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

const resolveArtifactPath = (artifactPath, resultsPath) => {
  if (!artifactPath) {
    return null;
  }

  if (path.isAbsolute(artifactPath)) {
    return toRepoPath(artifactPath);
  }

  const resolvedFromRoot = path.resolve(artifactPath);
  if (existsSync(resolvedFromRoot)) {
    return toRepoPath(resolvedFromRoot);
  }

  const resolvedFromResultsDir = path.resolve(path.dirname(resultsPath), artifactPath);
  if (existsSync(resolvedFromResultsDir)) {
    return toRepoPath(resolvedFromResultsDir);
  }

  return toRepoPath(resolvedFromRoot);
};

const firstFailedResult = (test) => {
  const results = test?.results ?? [];
  return results.find((entry) => isFailedStatus(entry?.status)) ?? results.at(-1) ?? null;
};

const collectSpecFailures = (spec, titleParts, fileHint, resultsPath) => {
  const tests = spec?.tests ?? [];
  const fullTitle = [...titleParts, spec?.title].filter(Boolean).join(' > ') || 'Untitled test';
  const filePath = toRepoPath(spec?.file ?? fileHint);

  return tests
    .filter((test) => isFailedStatus(test?.status) || (test?.results ?? []).some((entry) => isFailedStatus(entry?.status)))
    .map((test) => {
      const failedResult = firstFailedResult(test);
      const errorMessage = extractErrorMessage(failedResult);
      const location = test?.location ?? {};
      const line = location.line ?? spec?.line ?? 0;
      const column = location.column ?? spec?.column ?? 0;
      const attachments = (failedResult?.attachments ?? [])
        .map((attachment) => resolveArtifactPath(attachment?.path, resultsPath))
        .filter(Boolean);
      const uniqueArtifacts = [...new Set(attachments)];
      const fingerprintInput = [filePath, line, test?.projectName, fullTitle, errorMessage.split('\n')[0]].join('|');
      const fingerprint = createHash('sha1').update(fingerprintInput).digest('hex').slice(0, 12);

      return {
        title: fullTitle,
        projectName: normalizeText(test?.projectName) || 'default',
        filePath,
        line,
        column,
        severity: classifySeverity(errorMessage),
        errorMessage,
        artifacts: uniqueArtifacts,
        fingerprint,
      };
    });
};

const collectFailures = (suites, parentTitles, fileHint, resultsPath) =>
  (suites ?? []).flatMap((suite) => {
    const nextTitles = suite?.title ? [...parentTitles, suite.title] : parentTitles;
    const nextFileHint = suite?.file ?? fileHint;
    const suiteFailures = (suite?.specs ?? []).flatMap((spec) => collectSpecFailures(spec, nextTitles, nextFileHint, resultsPath));
    const nestedFailures = collectFailures(suite?.suites ?? [], nextTitles, nextFileHint, resultsPath);
    return [...suiteFailures, ...nestedFailures];
  });

const dedupeFailures = (failures) => [...new Map(failures.map((failure) => [failure.fingerprint, failure])).values()];

const buildReplayCommand = (failure) => {
  const escapedTitle = escapeRegex(failure.title).replaceAll('"', '\\"');
  const filePart = failure.filePath !== 'unknown' ? ` ${failure.filePath}` : '';
  return `cd frontend && bunx playwright test${filePart} --grep "${escapedTitle}"`;
};

const formatArtifacts = (artifacts) => {
  if (!artifacts.length) {
    return '- None captured';
  }

  return artifacts.map((artifact) => `- \`${artifact}\``).join('\n');
};

const formatFailureMarkdown = (failure, index, runUrl) => {
  const locationSuffix = failure.filePath === 'unknown'
    ? 'unknown'
    : `${failure.filePath}:${failure.line || 1}`;

  return [
    `## Bug #${index + 1}: ${sanitizeTitle(failure.title)}`,
    `Severity: ${failure.severity}`,
    `Fingerprint: \`${failure.fingerprint}\``,
    `Location: \`${locationSuffix}\``,
    '',
    'Reproduce:',
    `1. ${buildReplayCommand(failure)}`,
    '',
    'Error snippet:',
    '```text',
    truncateText(failure.errorMessage, 1600),
    '```',
    '',
    'Artifacts:',
    formatArtifacts(failure.artifacts),
    ...(runUrl ? ['', `Run: ${runUrl}`] : []),
    '',
  ].join('\n');
};

const buildReport = ({ failures, stats, generatedAt, runUrl, commitSha, refName }) => {
  const totals = [
    `Generated: ${generatedAt}`,
    `Commit: ${commitSha || 'unknown'}`,
    `Branch: ${refName || 'unknown'}`,
    `Total tests: ${stats?.total ?? 'unknown'}`,
    `Expected passes: ${stats?.expected ?? 'unknown'}`,
    `Unexpected failures: ${stats?.unexpected ?? failures.length}`,
  ];

  return [
    '# QA Report',
    '',
    ...totals.map((entry) => `- ${entry}`),
    ...(runUrl ? [`- Run URL: ${runUrl}`] : []),
    '',
    failures.length
      ? `Detected ${failures.length} unique failing scenario(s).`
      : 'No failing scenarios detected.',
    '',
    ...failures.map((failure, index) => formatFailureMarkdown(failure, index, runUrl)),
  ].join('\n');
};

class GitHubApiError extends Error {
  constructor(message, status, payload) {
    super(message);
    this.name = 'GitHubApiError';
    this.status = status;
    this.payload = payload;
  }
}

const buildSyntheticFailure = ({ title, projectName, severity, errorMessage, artifacts, fingerprintSeed }) => ({
  title,
  projectName,
  filePath: 'unknown',
  line: 0,
  column: 0,
  severity,
  errorMessage,
  artifacts,
  fingerprint: createHash('sha1').update(fingerprintSeed).digest('hex').slice(0, 12),
});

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
        'User-Agent': 'slawk-qa-agent',
        'Content-Type': 'application/json',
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
      const message = payload?.message || `${method} ${endpoint} failed`;
      throw new GitHubApiError(message, response.status, payload);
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
      const query = new URLSearchParams({ state: 'open', labels: 'qa-agent', per_page: '100' });
      const issues = await request('GET', `/repos/${owner}/${repo}/issues?${query.toString()}`);
      return issues.filter((issue) => !issue.pull_request);
    },
    createIssue: (title, body, labels) =>
      request('POST', `/repos/${owner}/${repo}/issues`, { title, body, labels }),
    commentOnIssue: (number, body) =>
      request('POST', `/repos/${owner}/${repo}/issues/${number}/comments`, { body }),
  };
};

const extractFingerprintFromBody = (body) => {
  const match = body?.match(/qa-fingerprint:\s*([a-f0-9]{12,40})/i);
  return match?.[1] ?? null;
};

const buildIssueBody = (failure, context) => {
  const locationLine = failure.filePath === 'unknown' ? 'unknown' : `${failure.filePath}:${failure.line || 1}`;
  const runLines = [
    `- Commit: \`${context.commitSha || 'unknown'}\``,
    `- Branch: \`${context.refName || 'unknown'}\``,
    ...(context.runUrl ? [`- Run: ${context.runUrl}`] : []),
  ];

  return [
    `Automated QA found a failing scenario in Playwright.`,
    '',
    `Severity: **${failure.severity}**`,
    `Project: \`${failure.projectName}\``,
    `Location: \`${locationLine}\``,
    '',
    'Failing test:',
    `- ${failure.title}`,
    '',
    'Error:',
    '```text',
    truncateText(failure.errorMessage, 2200),
    '```',
    '',
    'Artifacts:',
    formatArtifacts(failure.artifacts),
    '',
    'Reproduce locally:',
    `1. \`${buildReplayCommand(failure)}\``,
    '',
    'Run context:',
    ...runLines,
    '',
    `<!-- qa-fingerprint: ${failure.fingerprint} -->`,
  ].join('\n');
};

const run = async () => {
  const resultsPath = path.resolve(process.env.PLAYWRIGHT_RESULTS_PATH || DEFAULT_RESULTS_PATH);
  const reportPath = path.resolve(process.env.QA_REPORT_PATH || DEFAULT_REPORT_PATH);
  const runUrl = process.env.QA_RUN_URL || '';
  const createIssues = parseBoolean(process.env.QA_CREATE_ISSUES, true);
  const forceSyntheticFailure = parseBoolean(process.env.QA_FORCE_SYNTHETIC_FAILURE, false);
  const summaryPath = path.resolve(process.env.QA_ISSUE_SUMMARY_PATH || '.github/qa-issue-summary.json');
  const commitSha = process.env.GITHUB_SHA || '';
  const refName = process.env.GITHUB_REF_NAME || '';
  const backendStepOutcome = process.env.BACKEND_STEP_OUTCOME || '';
  const playwrightStepOutcome = process.env.PLAYWRIGHT_STEP_OUTCOME || '';

  let parsedResults = null;
  try {
    parsedResults = JSON.parse(await fs.readFile(resultsPath, 'utf8'));
  } catch (error) {
    console.warn(`Could not read Playwright JSON results at ${resultsPath}: ${error.message}`);
  }

  const parsedFailures = parsedResults
    ? dedupeFailures(collectFailures(parsedResults.suites ?? [], [], '', resultsPath))
    : [];

  const syntheticFailures = [];

  if (backendStepOutcome === 'failure') {
    syntheticFailures.push(
      buildSyntheticFailure({
        title: 'Backend test suite failed',
        projectName: 'backend',
        severity: 'Critical',
        errorMessage: 'The backend test step failed before completion. Inspect backend/test-output.log in workflow artifacts.',
        artifacts: ['backend/test-output.log'],
        fingerprintSeed: `backend-failure|${commitSha}|${refName}`,
      }),
    );
  }

  if (playwrightStepOutcome === 'failure' && parsedFailures.length === 0) {
    syntheticFailures.push(
      buildSyntheticFailure({
        title: 'Playwright QA run failed before JSON report',
        projectName: 'playwright',
        severity: 'High',
        errorMessage: 'Playwright failed and no results JSON was generated. Inspect workflow logs and frontend/test-results artifacts.',
        artifacts: ['frontend/test-results', 'frontend/playwright-report'],
        fingerprintSeed: `playwright-failure|${commitSha}|${refName}`,
      }),
    );
  }

  if (forceSyntheticFailure) {
    syntheticFailures.push(
      buildSyntheticFailure({
        title: 'QA canary synthetic failure',
        projectName: 'qa-e2e',
        severity: 'Medium',
        errorMessage: 'Synthetic canary failure used to validate end-to-end issue automation.',
        artifacts: [],
        fingerprintSeed: `qa-canary|${commitSha}|${refName}`,
      }),
    );
  }

  const failures = dedupeFailures([...parsedFailures, ...syntheticFailures]);

  const report = buildReport({
    failures,
    stats: parsedResults?.stats ?? null,
    generatedAt: new Date().toISOString(),
    runUrl,
    commitSha,
    refName,
  });

  await fs.mkdir(path.dirname(reportPath), { recursive: true });
  await fs.writeFile(reportPath, report, 'utf8');
  console.log(`Wrote QA report: ${toRepoPath(reportPath)}`);
  console.log(`Unique failing scenarios: ${failures.length}`);

  const summary = {
    generatedAt: new Date().toISOString(),
    failures: failures.length,
    created: [],
    updated: [],
    skippedIssueCreation: !createIssues,
  };

  if (!failures.length || !createIssues) {
    await fs.mkdir(path.dirname(summaryPath), { recursive: true });
    await fs.writeFile(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
    console.log(`Wrote QA issue summary: ${toRepoPath(summaryPath)}`);
    if (!createIssues) {
      console.log('Issue creation is disabled (QA_CREATE_ISSUES=false).');
    }
    return;
  }

  const token = process.env.GITHUB_TOKEN || process.env.GH_TOKEN;
  const repository = process.env.GITHUB_REPOSITORY;

  if (!token || !repository) {
    console.warn('Skipping GitHub issue creation because GITHUB_TOKEN or GITHUB_REPOSITORY is missing.');
    await fs.mkdir(path.dirname(summaryPath), { recursive: true });
    await fs.writeFile(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
    console.log(`Wrote QA issue summary: ${toRepoPath(summaryPath)}`);
    return;
  }

  const client = createGitHubClient({ token, repository });
  await client.ensureLabel('qa-agent', '1f6feb', 'Auto-generated by QA agent');
  await client.ensureLabel('qa:critical', 'b60205', 'Critical QA issue');
  await client.ensureLabel('qa:high', 'd93f0b', 'High severity QA issue');
  await client.ensureLabel('qa:medium', 'fbca04', 'Medium severity QA issue');
  await client.ensureLabel('qa:low', '0e8a16', 'Low severity QA issue');

  const existingIssues = await client.listOpenQaIssues();
  const existingByFingerprint = new Map(
    existingIssues
      .map((issue) => [extractFingerprintFromBody(issue.body), issue])
      .filter(([fingerprint]) => Boolean(fingerprint)),
  );

  const severityLabel = {
    Critical: 'qa:critical',
    High: 'qa:high',
    Medium: 'qa:medium',
    Low: 'qa:low',
  };

  const counters = { created: 0, updated: 0 };

  for (const failure of failures) {
    const existingIssue = existingByFingerprint.get(failure.fingerprint);
    if (existingIssue) {
      const comment = [
        'Reproduced by automated QA.',
        ...(runUrl ? [`Run: ${runUrl}`] : []),
        `Commit: \`${commitSha || 'unknown'}\``,
      ].join('\n');
      await client.commentOnIssue(existingIssue.number, comment);
      counters.updated += 1;
      summary.updated.push(existingIssue.number);
      continue;
    }

    const issueTitle = sanitizeTitle(`[QA][${failure.severity}] ${failure.title}`);
    const issueBody = buildIssueBody(failure, { runUrl, commitSha, refName });
    const createdIssue = await client.createIssue(issueTitle, issueBody, ['qa-agent', severityLabel[failure.severity]]);
    counters.created += 1;
    if (createdIssue?.number) {
      summary.created.push(createdIssue.number);
    }
  }

  await fs.mkdir(path.dirname(summaryPath), { recursive: true });
  await fs.writeFile(summaryPath, JSON.stringify(summary, null, 2), 'utf8');
  console.log(`Wrote QA issue summary: ${toRepoPath(summaryPath)}`);
  console.log(`QA issues created: ${counters.created}`);
  console.log(`QA issues updated: ${counters.updated}`);
};

run().catch((error) => {
  console.error(error);
  process.exit(1);
});
