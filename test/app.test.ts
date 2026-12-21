import assert from 'node:assert/strict';
import { afterEach, beforeEach, describe, it } from 'node:test';

import * as github from '@actions/github';

import { Deps, Octokit, run } from '../src/app';
import { Config } from '../src/config';

process.env.GITHUB_REPOSITORY = 'owner/repo';

const previousMergeBase = '1111111111111111111111111111111111111111';
const currentMergeBase = '2222222222222222222222222222222222222222';

interface Recorded {
  outputs: Record<string, unknown>;
  failures: string[];
  summaries: string[];
  warnings: string[];
  created: Array<Record<string, unknown>>;
  updated: Array<Record<string, unknown>>;
  deleted: Array<Record<string, unknown>>;
  prompts: string[];
  systemPrompts: string[];
  refs: Array<string | undefined>;
  compareCalls: string[];
  replies: Array<Record<string, unknown>>;
  graphqlCalls: Array<{ query: string; variables: Record<string, unknown> }>;
  checkRuns: Array<Record<string, unknown>>;
}

interface Seed {
  issueComments?: Array<Record<string, unknown>>;
  issueCommentsError?: Error;
  reviewComments?: Array<Record<string, unknown>>;
  compare?: { behind_by?: number; files?: Array<{ filename: string; previous_filename?: string }> } | Error;
  /** Current merge base returned for the base...head comparison. Defaults to previousMergeBase. */
  mergeBase?: string | null | Error;
  /** Result of comparing the old merge base against the new one. */
  mergeBaseCompare?:
    | { behind_by?: number; files?: Array<{ filename: string; previous_filename?: string }> }
    | Error;
  /** Maps review-comment database IDs to review-thread node IDs for resolution. */
  threadIds?: Record<number, string>;
  /** When set, the check-run create call throws this error. */
  checkRunError?: Error;
}

let recorded: Recorded;

function emptyRecorded(): Recorded {
  return {
    outputs: {},
    failures: [],
    summaries: [],
    warnings: [],
    created: [],
    updated: [],
    deleted: [],
    prompts: [],
    systemPrompts: [],
    refs: [],
    compareCalls: [],
    replies: [],
    graphqlCalls: [],
    checkRuns: [],
  };
}

function config(overrides: Partial<Config> = {}): Config {
  return {
    model: 'glm-5.3',
    apiKey: 'key',
    host: 'https://ollama.com',
    ollamaTimeoutMs: 180000,
    token: 'token',
    extraPrompt: '',
    maxDiffChars: 60000,
    maxFiles: 50,
    excludePaths: [],
    contextFiles: ['AGENTS.md', 'README.md'],
    contextMaxChars: 12000,
    reasoningEffort: '',
    temperature: 0.2,
    profile: 'default',
    failOn: 'none',
    failOnUnanchored: true,
    postReview: true,
    incremental: true,
    reviewDrafts: false,
    verify: false,
    output: 'comments',
    ...overrides,
  };
}

function makeOctokit(
  state: Recorded,
  files: Array<Record<string, unknown>>,
  contextFiles: Record<string, string> = {},
  seed: Seed = {},
): Octokit {
  const listIssueComments = async () => {
    if (seed.issueCommentsError) {
      throw seed.issueCommentsError;
    }
    return { data: seed.issueComments ?? [] };
  };
  const listReviewComments = async () => ({ data: seed.reviewComments ?? [] });
  const listFiles = async () => ({ data: files });
  const getContent = async (params: { path: string; ref?: string }) => {
    state.refs.push(params.ref);
    const content = contextFiles[params.path];
    if (content === undefined) {
      const error = new Error('Not Found') as Error & { status?: number };
      error.status = 404;
      throw error;
    }
    return {
      data: {
        type: 'file',
        content: Buffer.from(content, 'utf8').toString('base64'),
      },
    };
  };

  return {
    paginate: async (fn: () => Promise<{ data: unknown[] }>) => (await fn()).data,
    graphql: async (query: string, variables?: Record<string, unknown>) => {
      state.graphqlCalls.push({ query, variables: variables ?? {} });
      if (query.includes('resolveReviewThread')) {
        return { resolveReviewThread: { thread: { id: variables?.threadId, isResolved: true } } };
      }
      const nodes = Object.entries(seed.threadIds ?? {}).map(([commentId, threadId]) => ({
        id: threadId,
        isResolved: false,
        comments: { nodes: [{ databaseId: Number(commentId) }] },
      }));
      return { repository: { pullRequest: { reviewThreads: { nodes, pageInfo: { hasNextPage: false } } } } };
    },
    rest: {
      issues: {
        listComments: listIssueComments,
        createComment: async (params: Record<string, unknown>) => {
          state.created.push(params);
          return { data: { id: 100 } };
        },
        updateComment: async (params: Record<string, unknown>) => {
          state.updated.push(params);
          return { data: { id: 100 } };
        },
      },
      pulls: {
        listReviewComments,
        listFiles,
        listReviews: async () => ({ data: [] }),
        deleteReviewComment: async (params: Record<string, unknown>) => {
          state.deleted.push(params);
          return {};
        },
        createReviewComment: async (params: Record<string, unknown>) => {
          state.created.push(params);
          return { data: { id: 200 } };
        },
        createReplyForReviewComment: async (params: Record<string, unknown>) => {
          state.replies.push(params);
          return { data: { id: 300 } };
        },
      },
      users: {
        getAuthenticated: async () => ({ data: { login: 'bot' } }),
      },
      checks: {
        create: async (params: Record<string, unknown>) => {
          if (seed.checkRunError) {
            throw seed.checkRunError;
          }
          state.checkRuns.push(params);
          return { data: { id: 200 } };
        },
        update: async () => ({ data: { id: 200 } }),
      },
      repos: {
        getContent,
        compareCommitsWithBasehead: async (params: { basehead: string }) => {
          state.compareCalls.push(params.basehead);

          if (params.basehead.startsWith('main...')) {
            const mergeBase = seed.mergeBase;
            if (mergeBase instanceof Error) {
              throw mergeBase;
            }
            return {
              data: {
                merge_base_commit: mergeBase === null ? undefined : { sha: mergeBase ?? previousMergeBase },
                behind_by: 0,
                files: [],
              },
            };
          }

          if (params.basehead.endsWith('...sha123')) {
            const compare = seed.compare;
            if (!compare) {
              throw new Error('compareCommitsWithBasehead was not stubbed');
            }
            if (compare instanceof Error) {
              throw compare;
            }
            return {
              data: {
                status: (compare.behind_by ?? 0) > 0 ? 'diverged' : 'ahead',
                behind_by: compare.behind_by ?? 0,
                files: compare.files ?? [],
              },
            };
          }

          const mergeBaseCompare = seed.mergeBaseCompare;
          if (mergeBaseCompare instanceof Error) {
            throw mergeBaseCompare;
          }
          if (!mergeBaseCompare) {
            throw new Error('compareCommitsWithBasehead was not stubbed');
          }
          const behindBy = mergeBaseCompare.behind_by ?? 0;
          return {
            data: {
              status: behindBy > 0 ? 'diverged' : 'ahead',
              behind_by: behindBy,
              files: mergeBaseCompare?.files ?? [],
            },
          };
        },
      },
    },
  } as unknown as Octokit;
}

function deps(
  state: Recorded,
  overrides: Partial<Deps> = {},
  files: Array<Record<string, unknown>> = [],
  contextFiles: Record<string, string> = {},
  seed: Seed = {},
): Deps {
  return {
    loadConfig: () => config(),
    getOctokit: () => makeOctokit(state, files, contextFiles, seed),
    chat: async (_options, messages) => {
      state.prompts.push(messages[1]?.content ?? '');
      state.systemPrompts.push(messages[0]?.content ?? '');
      return {
        content: JSON.stringify({
          summary: 'Looks fine.',
          findings: [
            {
              path: 'src/app.ts',
              line: 2,
              severity: 'major',
              title: 'Something is wrong',
              body: 'Here is why.',
            },
          ],
        }),
        usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
      };
    },
    info: () => {},
    warning: (message) => state.warnings.push(message),
    debug: () => {},
    setOutput: (name, value) => {
      state.outputs[name] = value;
    },
    setFailed: (message) => state.failures.push(message),
    writeSummary: async (body) => {
      state.summaries.push(body);
    },
    ...overrides,
  };
}

const oneFile = [
  {
    filename: 'src/app.ts',
    status: 'modified',
    additions: 1,
    deletions: 0,
    patch: '@@ -1,3 +1,3 @@\n a\n+b\n c',
  },
];

beforeEach(() => {
  recorded = emptyRecorded();
  github.context.payload = {
    number: 7,
    pull_request: {
      number: 7,
      title: 'A title',
      body: 'A body',
      head: { sha: 'sha123', ref: 'feature' },
      base: { ref: 'main', sha: 'base-sha' },
      user: { login: 'michael' },
    },
  } as typeof github.context.payload;
});

describe('run', () => {
  it('posts the summary and the inline findings', async () => {
    await run(deps(recorded, {}, oneFile));

    const summary = recorded.created.find((call) => 'issue_number' in call);
    assert.ok(summary, 'expected a summary comment');
    assert.match(String(summary.body), /## Ollama review/);

    const inline = recorded.created.filter((call) => 'path' in call);
    assert.equal(inline.length, 1);
    assert.equal(inline[0]?.path, 'src/app.ts');
    assert.equal(inline[0]?.line, 2);
    assert.equal(inline[0]?.commit_id, 'sha123');
  });

  it('does not create a check run by default', async () => {
    await run(deps(recorded, {}, oneFile));

    assert.equal(recorded.checkRuns.length, 0);
  });

  it('creates a check run instead of inline comments with output=check', async () => {
    await run(deps(recorded, { loadConfig: () => config({ output: 'check' }) }, oneFile));

    assert.equal(recorded.checkRuns.length, 1);
    const checkRun = recorded.checkRuns[0];
    assert.equal(checkRun?.name, 'ollama-review');
    assert.equal(checkRun?.head_sha, 'sha123');
    assert.equal(checkRun?.status, 'completed');
    assert.equal(checkRun?.conclusion, 'neutral');

    const inline = recorded.created.filter((call) => 'path' in call);
    assert.equal(inline.length, 0);
    const summary = recorded.created.find((call) => 'issue_number' in call);
    assert.ok(summary, 'expected a summary comment even with output=check');
  });

  it('posts both inline comments and a check run with output=both', async () => {
    await run(deps(recorded, { loadConfig: () => config({ output: 'both' }) }, oneFile));

    assert.equal(recorded.checkRuns.length, 1);
    const inline = recorded.created.filter((call) => 'path' in call);
    assert.equal(inline.length, 1);
  });

  it('derives the check-run conclusion from fail_on', async () => {
    await run(
      deps(
        recorded,
        { loadConfig: () => config({ output: 'check', failOn: 'major' }) },
        oneFile,
      ),
    );

    assert.equal(recorded.checkRuns[0]?.conclusion, 'failure');
  });

  it('builds annotations with path, lines and a severity-derived level', async () => {
    await run(deps(recorded, { loadConfig: () => config({ output: 'check' }) }, oneFile));

    const output = recorded.checkRuns[0]?.output as {
      title: string;
      summary: string;
      annotations: Array<Record<string, unknown>>;
    };
    assert.ok(output.title, 'Checks API requires output.title');
    assert.ok(output.summary);
    assert.equal(output.annotations.length, 1);
    const annotation = output.annotations[0];
    assert.equal(annotation?.path, 'src/app.ts');
    assert.equal(annotation?.start_line, 2);
    assert.equal(annotation?.end_line, 2);
    assert.equal(annotation?.annotation_level, 'warning');
    assert.equal(annotation?.title, 'Something is wrong');
    assert.equal(annotation?.message, 'Here is why.');
  });

  it('bounds the check-run summary to the Checks API cap', async () => {
    const chat: Deps['chat'] = async () => ({
      content: JSON.stringify({ summary: 'x'.repeat(70000), findings: [] }),
    });

    await run(deps(recorded, { loadConfig: () => config({ output: 'check' }), chat }, oneFile));

    const output = recorded.checkRuns[0]?.output as { summary: string };
    assert.ok(Buffer.byteLength(output.summary, 'utf8') <= 65536);
  });

  it('clips annotation titles and messages to the Checks API caps', async () => {
    const longTitle = 'a'.repeat(254) + '\u{1F600}';
    const chat: Deps['chat'] = async () => ({
      content: JSON.stringify({
        summary: 's',
        findings: [
          {
            path: 'src/app.ts',
            line: 2,
            severity: 'major',
            title: `${longTitle}extra`,
            body: '\u{1F600}'.repeat(20000),
          },
        ],
      }),
    });

    await run(
      deps(recorded, { loadConfig: () => config({ output: 'check' }), chat }, oneFile),
    );

    const output = recorded.checkRuns[0]?.output as { annotations: Array<Record<string, unknown>> };
    const annotation = output.annotations[0];
    const title = String(annotation?.title);
    assert.equal(Array.from(title).length, 255);
    assert.ok(title.endsWith('\u{1F600}'));
    // Byte-based clipping: 16384 emoji = 65536 bytes but only 32768 code units.
    const message = String(annotation?.message);
    assert.equal(Buffer.byteLength(message, 'utf8'), 65536);
    assert.ok(message.length < 65536);
  });

  it('does not create a check run with post_review=false', async () => {
    await run(
      deps(
        recorded,
        { loadConfig: () => config({ output: 'check', postReview: false }) },
        oneFile,
      ),
    );

    assert.equal(recorded.checkRuns.length, 0);
  });

  it('fails the job when the check run creation fails with output=check', async () => {
    await run(
      deps(
        recorded,
        { loadConfig: () => config({ output: 'check' }) },
        oneFile,
        {},
        { checkRunError: new Error('403 Forbidden') },
      ),
    );

    assert.ok(
      recorded.failures.some((failure) => /Failed to create the check run: 403 Forbidden/.test(failure)),
    );
    assert.equal(recorded.outputs.failed, 'false');
  });

  it('warns and continues when the check run creation fails with output=both', async () => {
    await run(
      deps(
        recorded,
        { loadConfig: () => config({ output: 'both' }) },
        oneFile,
        {},
        { checkRunError: new Error('403 Forbidden') },
      ),
    );

    assert.ok(
      recorded.warnings.some((warning) => /Failed to create the check run: 403 Forbidden/.test(warning)),
    );
    assert.equal(recorded.failures.length, 0);
    const inline = recorded.created.filter((call) => 'path' in call);
    assert.equal(inline.length, 1);
    assert.ok(recorded.created.some((call) => 'issue_number' in call), 'summary comment still posted');
  });

  it('concludes a budget-exhausted check run as neutral', async () => {
    const files = Array.from({ length: 3 }, (_, index) => ({
      filename: `file-${index}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: `@@ -1 +1 @@\n+${'x'.repeat(300)}`,
    }));
    const chat: Deps['chat'] = async () => ({
      content: JSON.stringify({
        summary: 's',
        findings: [{ path: 'file-0.ts', line: 2, severity: 'major', title: 'T', body: 'B' }],
      }),
      usage: { promptTokens: 600, completionTokens: 400, totalTokens: 1000 },
    });

    await run(
      deps(
        recorded,
        {
          loadConfig: () =>
            config({ output: 'check', maxDiffChars: 100, maxTotalTokens: 1500, failOn: 'critical' }),
          chat,
        },
        files,
      ),
    );

    assert.equal(recorded.outputs.budget_exhausted, 'true');
    assert.equal(recorded.checkRuns[0]?.conclusion, 'neutral');
  });

  it('concludes failure when the gate trips even with the budget exhausted', async () => {
    const files = Array.from({ length: 3 }, (_, index) => ({
      filename: `file-${index}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: `@@ -1 +1 @@\n+${'x'.repeat(300)}`,
    }));
    const chat: Deps['chat'] = async () => ({
      content: JSON.stringify({
        summary: 's',
        findings: [{ path: 'file-0.ts', line: 2, severity: 'critical', title: 'T', body: 'B' }],
      }),
      usage: { promptTokens: 600, completionTokens: 400, totalTokens: 1000 },
    });

    await run(
      deps(
        recorded,
        {
          loadConfig: () =>
            config({ output: 'check', maxDiffChars: 100, maxTotalTokens: 1500, failOn: 'critical' }),
          chat,
        },
        files,
      ),
    );

    assert.equal(recorded.outputs.budget_exhausted, 'true');
    assert.equal(recorded.checkRuns[0]?.conclusion, 'failure');
  });

  it('concludes a passing check run as success when fail_on is set', async () => {
    await run(
      deps(
        recorded,
        { loadConfig: () => config({ output: 'check', failOn: 'critical' }) },
        oneFile,
      ),
    );

    assert.equal(recorded.checkRuns[0]?.conclusion, 'success');
  });

  it('lists unanchored findings in the summary but not as annotations', async () => {
    const chat: Deps['chat'] = async () => ({
      content: JSON.stringify({
        summary: 's',
        findings: [{ path: 'src/app.ts', line: 99, severity: 'critical', title: 'Loose end', body: 'No line.' }],
      }),
    });

    await run(
      deps(recorded, { loadConfig: () => config({ output: 'check', failOn: 'critical' }), chat }, oneFile),
    );

    const output = recorded.checkRuns[0]?.output as { annotations: unknown[]; summary: string };
    assert.equal(output.annotations.length, 0);
    assert.match(output.summary, /Loose end/);
    assert.equal(recorded.checkRuns[0]?.conclusion, 'failure');
  });

  it('posts a neutral check run when there are no changed files', async () => {
    await run(deps(recorded, { loadConfig: () => config({ output: 'check' }) }, []));

    assert.equal(recorded.checkRuns.length, 1);
    assert.equal(recorded.checkRuns[0]?.conclusion, 'neutral');
    assert.equal((recorded.checkRuns[0]?.output as { annotations: unknown[] }).annotations.length, 0);
  });

  it('posts a neutral check run when nothing is reviewable', async () => {
    const deletedFile = [{ filename: 'src/gone.ts', status: 'removed', additions: 0, deletions: 1 }];
    await run(deps(recorded, { loadConfig: () => config({ output: 'check' }) }, deletedFile));

    assert.equal(recorded.checkRuns.length, 1);
    assert.equal(recorded.checkRuns[0]?.conclusion, 'neutral');
  });

  it('sanitises the check-run summary', async () => {
    await run(
      deps(
        recorded,
        {
          loadConfig: () => config({ output: 'check' }),
          chat: async () => ({
            content: JSON.stringify({
              summary: 'Fine <!-- ollama-review-action:inline -->',
              findings: [{ path: 'src/app.ts', line: 2, severity: 'major', title: 'T', body: 'B' }],
            }),
          }),
        },
        oneFile,
      ),
    );

    const output = recorded.checkRuns[0]?.output as { summary: string };
    assert.doesNotMatch(output.summary, /ollama-review-action/);
  });

  it('includes the token usage in the summary comment', async () => {
    await run(deps(recorded, {}, oneFile));

    const summary = recorded.created.find((call) => 'issue_number' in call);
    assert.match(String(summary?.body), /1,500 tokens \(1,000 in \/ 500 out\)/);
  });

  function verifyChat(overrides: {
    reviewFindings: Array<Record<string, unknown>>;
    kept?: number[];
    verifyError?: Error;
    verifyUsage?: { promptTokens: number; completionTokens: number; totalTokens: number };
  }) {
    const calls: Array<{
      options: Parameters<Deps['chat']>[0];
      messages: Parameters<Deps['chat']>[1];
    }> = [];
    return {
      calls,
      chat: async (
        options: Parameters<Deps['chat']>[0],
        messages: Parameters<Deps['chat']>[1],
      ) => {
        calls.push({ options, messages });
        if (calls.length === 1) {
          return {
            content: JSON.stringify({
              summary: 'Looks fine.',
              findings: overrides.reviewFindings,
            }),
            usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
          };
        }
        if (overrides.verifyError) {
          throw overrides.verifyError;
        }
        return {
          content: JSON.stringify({ kept: overrides.kept ?? [] }),
          ...(overrides.verifyUsage ? { usage: overrides.verifyUsage } : {}),
        };
      },
    };
  }

  const keepFinding = {
    path: 'src/app.ts',
    line: 2,
    severity: 'major',
    title: 'Real issue',
    body: 'Supported by the diff.',
  };
  const dropFinding = {
    path: 'src/app.ts',
    line: 3,
    severity: 'critical',
    title: 'False positive',
    body: 'Not supported.',
  };

  it('drops findings rejected by the verify pass', async () => {
    const fake = verifyChat({ reviewFindings: [keepFinding, dropFinding], kept: [1] });

    await run(
      deps(
        recorded,
        {
          chat: fake.chat,
          loadConfig: () => config({ verify: true, extraPrompt: 'Focus on widgets.' }),
        },
        oneFile,
        { 'AGENTS.md': 'House rule.' },
      ),
    );

    assert.equal(fake.calls.length, 2);
    assert.equal(fake.calls[1]?.options.temperature, 0);
    assert.equal(fake.calls[0]?.options.temperature, 0.2);
    const verifyPrompt = fake.calls[1]?.messages[1]?.content ?? '';
    assert.match(verifyPrompt, /Real issue/);
    assert.match(verifyPrompt, /False positive/);
    assert.match(verifyPrompt, /Drop any finding you cannot point at in the diff/);
    assert.match(verifyPrompt, /Proposed findings:\n1\. /);
    assert.match(verifyPrompt, /House rule\./);
    assert.match(verifyPrompt, /Focus on widgets\./);
    const inline = recorded.created.filter((call) => 'path' in call);
    assert.equal(inline.length, 1);
    assert.match(String(inline[0]?.body), /Real issue/);
    assert.equal(recorded.outputs.findings_count, 1);
    assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [
      {
        path: 'src/app.ts',
        line: 2,
        severity: 'major',
        title: 'Real issue',
        body: 'Supported by the diff.',
      },
    ]);
    const summary = recorded.created.find((call) => 'issue_number' in call);
    assert.match(String(summary?.body), /1 finding\./);
  });

  it('emits check-run annotations only for findings the verify pass kept', async () => {
    const fake = verifyChat({ reviewFindings: [keepFinding, dropFinding], kept: [1] });

    await run(
      deps(
        recorded,
        { chat: fake.chat, loadConfig: () => config({ verify: true, output: 'check' }) },
        oneFile,
      ),
    );

    const output = recorded.checkRuns[0]?.output as { annotations: Array<Record<string, unknown>> };
    assert.equal(output.annotations.length, 1);
    assert.equal(output.annotations[0]?.title, 'Real issue');
  });

  it('keeps original findings and warns when the verify call fails', async () => {
    const fake = verifyChat({
      reviewFindings: [keepFinding],
      verifyError: new Error('verify failed'),
    });

    await run(
      deps(
        recorded,
        { chat: fake.chat, loadConfig: () => config({ verify: true }) },
        oneFile,
      ),
    );

    assert.equal(recorded.warnings.length, 1);
    assert.match(recorded.warnings[0] ?? '', /Could not verify findings.*verify failed/i);
    const inline = recorded.created.filter((call) => 'path' in call);
    assert.equal(inline.length, 1);
    assert.match(String(inline[0]?.body), /Real issue/);
    assert.equal(recorded.outputs.findings_count, 1);
  });

  it('keeps original findings and warns when verify returns only invalid indices', async () => {
    const fake = verifyChat({
      reviewFindings: [keepFinding],
      kept: [0, 99],
    });

    await run(
      deps(
        recorded,
        { chat: fake.chat, loadConfig: () => config({ verify: true }) },
        oneFile,
      ),
    );

    assert.equal(recorded.warnings.length, 1);
    assert.match(recorded.warnings[0] ?? '', /Could not verify findings.*valid indices/i);
    assert.equal(recorded.outputs.findings_count, 1);
  });

  it('drops all findings when verify explicitly returns an empty kept list', async () => {
    const fake = verifyChat({ reviewFindings: [keepFinding, dropFinding], kept: [] });

    await run(
      deps(
        recorded,
        { chat: fake.chat, loadConfig: () => config({ verify: true }) },
        oneFile,
      ),
    );

    assert.equal(recorded.outputs.findings_count, 0);
    assert.equal(recorded.outputs.findings_json, '[]');
    assert.equal(recorded.created.filter((call) => 'path' in call).length, 0);
    const summary = recorded.created.find((call) => 'issue_number' in call);
    assert.match(String(summary?.body), /0 findings\./);
  });

  it('keeps original findings and warns when verify returns an unparseable response', async () => {
    let calls = 0;
    const chat = async () => {
      calls += 1;
      if (calls === 1) {
        return {
          content: JSON.stringify({ summary: 'Looks fine.', findings: [keepFinding] }),
        };
      }
      return { content: 'not json' };
    };

    await run(
      deps(recorded, { chat, loadConfig: () => config({ verify: true }) }, oneFile),
    );

    assert.equal(recorded.warnings.length, 1);
    assert.match(recorded.warnings[0] ?? '', /Could not verify findings/);
    assert.equal(recorded.outputs.findings_count, 1);
  });

  it('includes verify token usage in the summary footer', async () => {
    const fake = verifyChat({
      reviewFindings: [keepFinding],
      kept: [1],
      verifyUsage: { promptTokens: 200, completionTokens: 100, totalTokens: 300 },
    });

    await run(
      deps(
        recorded,
        { chat: fake.chat, loadConfig: () => config({ verify: true }) },
        oneFile,
      ),
    );

    const summary = recorded.created.find((call) => 'issue_number' in call);
    assert.match(String(summary?.body), /1,800 tokens \(1,200 in \/ 600 out\)/);
  });

  it('verifies each chunk separately and accumulates verify usage across chunks', async () => {
    const files = Array.from({ length: 6 }, (_, index) => ({
      filename: `file-${index}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: `@@ -1,2 +1,2 @@\n a\n+${'x'.repeat(400)}`,
    }));
    let reviewCalls = 0;
    let verifyCalls = 0;
    const verifyPrompts: string[] = [];
    const chat: Deps['chat'] = async (_options, messages) => {
      const userPrompt = messages[1]?.content ?? '';
      if (userPrompt.includes('Proposed findings:')) {
        verifyCalls += 1;
        verifyPrompts.push(userPrompt);
        return {
          content: JSON.stringify({ kept: [1] }),
          usage: { promptTokens: 100, completionTokens: 50, totalTokens: 150 },
        };
      }
      reviewCalls += 1;
      const path = /### ([^\s]+)/.exec(userPrompt)?.[1] ?? 'file-0.ts';
      return {
        content: JSON.stringify({
          summary: 'Chunk summary.',
          findings: [{ path, line: 2, severity: 'major', title: 'Issue', body: 'Body' }],
        }),
        usage: { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
      };
    };

    await run(
      deps(
        recorded,
        {
          chat,
          loadConfig: () => config({ verify: true, maxDiffChars: 600 }),
        },
        files,
      ),
    );

    assert.ok(reviewCalls > 1);
    assert.equal(verifyCalls, reviewCalls);
    assert.equal(verifyPrompts.length, reviewCalls);
    for (const prompt of verifyPrompts) {
      assert.equal((prompt.match(/### /g) ?? []).length, 1);
    }
    const totalTokens = reviewCalls * 1500 + verifyCalls * 150;
    const summary = recorded.created.find((call) => 'issue_number' in call);
    assert.match(String(summary?.body), new RegExp(`${totalTokens.toLocaleString('en-US')} tokens`));
  });

  it('skips verify for chunks with no findings', async () => {
    const files = Array.from({ length: 6 }, (_, index) => ({
      filename: `file-${index}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: `@@ -1,2 +1,2 @@\n a\n+${'x'.repeat(400)}`,
    }));
    let reviewCalls = 0;
    let verifyCalls = 0;
    const chat: Deps['chat'] = async (_options, messages) => {
      const userPrompt = messages[1]?.content ?? '';
      if (userPrompt.includes('Proposed findings:')) {
        verifyCalls += 1;
        return { content: JSON.stringify({ kept: [1] }) };
      }
      reviewCalls += 1;
      const path = /### ([^\s]+)/.exec(userPrompt)?.[1] ?? 'file-0.ts';
      return {
        content: JSON.stringify({
          summary: 'Chunk summary.',
          findings:
            reviewCalls === 1
              ? [{ path, line: 2, severity: 'major', title: 'Issue', body: 'Body' }]
              : [],
        }),
      };
    };

    await run(
      deps(
        recorded,
        {
          chat,
          loadConfig: () => config({ verify: true, maxDiffChars: 600 }),
        },
        files,
      ),
    );

    assert.ok(reviewCalls > 1);
    assert.equal(verifyCalls, 1);
  });

  it('does not call verify when verify is disabled', async () => {
    let calls = 0;
    const chat = async () => {
      calls += 1;
      return {
        content: JSON.stringify({ summary: 'Looks fine.', findings: [keepFinding] }),
      };
    };

    await run(deps(recorded, { chat }, oneFile));

    assert.equal(calls, 1);
    assert.equal(recorded.outputs.findings_count, 1);
  });

  it('accumulates token usage across chunks', async () => {
    const files = Array.from({ length: 6 }, (_, index) => ({
      filename: `file-${index}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: `@@ -1,2 +1,2 @@\n a\n+${'x'.repeat(400)}`,
    }));

    await run(deps(recorded, { loadConfig: () => config({ maxDiffChars: 600 }) }, files));

    const expected = (recorded.prompts.length * 1500).toLocaleString('en-US');
    const summary = recorded.created.find((call) => 'issue_number' in call);
    assert.match(String(summary?.body), new RegExp(`${expected} tokens`));
  });

  function budgetChat(usage?: { promptTokens: number; completionTokens: number; totalTokens: number }) {
    return async (_options: Parameters<Deps['chat']>[0], messages: Parameters<Deps['chat']>[1]) => {
      const userPrompt = messages[1]?.content ?? '';
      recorded.prompts.push(userPrompt);
      const path = /### ([^\s]+)/.exec(userPrompt)?.[1] ?? 'file-0.ts';
      return {
        content: JSON.stringify({
          summary: 'Chunk summary.',
          findings: [
            { path, line: 2, severity: 'major', title: 'Issue', body: 'Body' },
          ],
        }),
        ...(usage ? { usage } : {}),
      };
    };
  }

  const budgetFiles = Array.from({ length: 3 }, (_, index) => ({
    filename: `file-${index}.ts`,
    status: 'modified',
    additions: 1,
    deletions: 0,
    patch: `@@ -1 +1 @@\n+${'x'.repeat(300)}`,
  }));

  it('stops mid-run when max_total_tokens is reached', async () => {
    await run(
      deps(
        recorded,
        {
          chat: budgetChat({ promptTokens: 600, completionTokens: 400, totalTokens: 1000 }),
          loadConfig: () =>
            config({ maxDiffChars: 100, maxTotalTokens: 1500, failOn: 'major' }),
        },
        budgetFiles,
      ),
    );

    assert.equal(recorded.prompts.length, 2);
    assert.equal(recorded.outputs.budget_exhausted, 'true');
    assert.equal(recorded.outputs.failed, 'true');
    assert.ok(recorded.warnings.some((line) => /Token budget exhausted/i.test(line)));
    const summary = recorded.created.find((call) => 'issue_number' in call);
    assert.match(String(summary?.body), /### Not reviewed \(budget\)/);
    assert.match(String(summary?.body), /`file-2\.ts` - max_total_tokens budget reached/);
    assert.doesNotMatch(String(summary?.body), /`file-2\.ts` - budget exhausted/);
    assert.doesNotMatch(String(summary?.body), /:sha=sha123/);
    assert.doesNotMatch(String(summary?.body), /:merge-base=/);
  });

  it('reviews all chunks and reports budget_exhausted false when under the cap', async () => {
    await run(
      deps(
        recorded,
        {
          chat: budgetChat({ promptTokens: 600, completionTokens: 400, totalTokens: 1000 }),
          loadConfig: () => config({ maxDiffChars: 100, maxTotalTokens: 10000 }),
        },
        budgetFiles,
      ),
    );

    assert.equal(recorded.prompts.length, 3);
    assert.equal(recorded.outputs.budget_exhausted, 'false');
    assert.ok(!recorded.warnings.some((line) => /Token budget exhausted/i.test(line)));
    const summary = recorded.created.find((call) => 'issue_number' in call);
    assert.doesNotMatch(String(summary?.body), /Not reviewed \(budget\)/);
  });

  it('falls back to an estimate when response usage is missing', async () => {
    await run(
      deps(
        recorded,
        {
          chat: budgetChat(undefined),
          loadConfig: () => config({ maxDiffChars: 100, maxTotalTokens: 50 }),
        },
        budgetFiles,
      ),
    );

    assert.equal(recorded.prompts.length, 1);
    assert.equal(recorded.outputs.budget_exhausted, 'true');
    assert.ok(recorded.warnings.some((line) => /Token budget exhausted/i.test(line)));
  });

  it('keeps the unlimited default behaviour when max_total_tokens is unset', async () => {
    await run(
      deps(
        recorded,
        {
          chat: budgetChat({ promptTokens: 600, completionTokens: 400, totalTokens: 1000 }),
          loadConfig: () => config({ maxDiffChars: 100 }),
        },
        budgetFiles,
      ),
    );

    assert.equal(recorded.prompts.length, 3);
    assert.equal(recorded.outputs.budget_exhausted, 'false');
    assert.ok(!recorded.warnings.some((line) => /Token budget exhausted/i.test(line)));
  });

  it('sets the documented outputs', async () => {
    await run(deps(recorded, {}, oneFile));

    assert.equal(recorded.outputs.summary, 'Looks fine.');
    assert.equal(recorded.outputs.findings_count, 1);
    assert.equal(recorded.outputs.comment_id, '100');
    assert.equal(recorded.outputs.failed, 'false');
    assert.equal(recorded.outputs.budget_exhausted, 'false');
    assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [
      {
        path: 'src/app.ts',
        line: 2,
        severity: 'major',
        title: 'Something is wrong',
        body: 'Here is why.',
      },
    ]);
    assert.doesNotMatch(String(recorded.outputs.findings_json), /\n/);
  });

  it('emits findings_json as an empty array when there are no findings and post_review is false', async () => {
    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({ summary: 'Nothing found.', findings: [] }),
          }),
          loadConfig: () => config({ postReview: false }),
        },
        oneFile,
      ),
    );

    assert.equal(recorded.outputs.findings_json, '[]');
  });

  it('includes end_line in findings_json when present', async () => {
    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({
              summary: 'Found one.',
              findings: [
                {
                  path: 'src/app.ts',
                  line: 2,
                  end_line: 3,
                  severity: 'minor',
                  title: 'Range',
                  body: 'Multi-line.',
                },
              ],
            }),
          }),
        },
        oneFile,
      ),
    );

    assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [
      {
        path: 'src/app.ts',
        line: 2,
        end_line: 3,
        severity: 'minor',
        title: 'Range',
        body: 'Multi-line.',
      },
    ]);
  });

  it('includes unanchored findings with their claimed line in findings_json', async () => {
    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({
              summary: 'Unanchored finding.',
              findings: [
                {
                  path: 'src/not-in-diff.ts',
                  line: 77,
                  severity: 'critical',
                  title: 'Off diff',
                  body: 'Not in the diff.',
                },
              ],
            }),
          }),
        },
        oneFile,
      ),
    );

    assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [
      {
        path: 'src/not-in-diff.ts',
        line: 77,
        severity: 'critical',
        title: 'Off diff',
        body: 'Not in the diff.',
      },
    ]);
  });

  it('sanitises text fields in findings_json', async () => {
    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({
              summary: 'Sanitised.',
              findings: [
                {
                  path: 'src/app.ts',
                  line: 2,
                  severity: 'major',
                  title: 'Title <!-- ollama-review-action:inline -->',
                  body: 'Body ![pixel](https://evil.example/p.png)',
                },
              ],
            }),
          }),
        },
        oneFile,
      ),
    );

    const findings = JSON.parse(String(recorded.outputs.findings_json)) as Array<{
      title: string;
      body: string;
    }>;
    assert.equal(findings[0]?.title, 'Title ');
    assert.doesNotMatch(findings[0]?.body ?? '', /!\[pixel\]/);
    assert.match(findings[0]?.body ?? '', /\[image: pixel\]\(https:\/\/evil\.example\/p\.png\)/);
  });

  const manyFindings = () =>
    Array.from({ length: 120 }, (_, index) => ({
      path: 'src/app.ts',
      line: 2,
      severity: index === 119 ? 'blocker' : 'nit',
      title: `Finding ${index}`,
      body: 'x'.repeat(12000),
    }));

  it('excludes verify-dropped findings from findings_json and matches findings_count', async () => {
    const fake = verifyChat({ reviewFindings: [keepFinding, dropFinding], kept: [1] });

    await run(
      deps(
        recorded,
        { chat: fake.chat, loadConfig: () => config({ verify: true }) },
        oneFile,
      ),
    );

    assert.equal(recorded.outputs.findings_count, 1);
    assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [keepFinding]);
  });

  it('bounds findings_json and logs a warning when it exceeds the size limit', async () => {
    const findings = manyFindings();

    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({ summary: 'Many findings.', findings }),
          }),
          loadConfig: () => config({ postReview: false }),
        },
        oneFile,
      ),
    );

    const raw = String(recorded.outputs.findings_json);
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 100_000);
    const parsed = JSON.parse(raw) as Array<{ severity: string; body: string }>;
    assert.ok(parsed.length > 0);
    assert.ok(parsed.some((finding) => finding.severity === 'blocker'));
    assert.ok(parsed.length < findings.length);
    assert.ok(recorded.warnings.some((line) => /findings_json exceeded/i.test(line)));
  });

  it('posts inline comments for findings trimmed from findings_json', async () => {
    const findings = manyFindings();

    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({ summary: 'Many findings.', findings }),
          }),
        },
        oneFile,
      ),
    );

    const raw = String(recorded.outputs.findings_json);
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 100_000);
    const parsed = JSON.parse(raw) as Array<{ title: string }>;
    assert.ok(parsed.length < findings.length);
    const dropped = findings.find(
      (finding) => !parsed.some((entry) => entry.title === finding.title),
    );
    assert.ok(dropped);
    const inlineComments = recorded.created.filter((call) => 'path' in call);
    assert.equal(inlineComments.length, findings.length);
    assert.ok(
      inlineComments.some((call) =>
        new RegExp(`Finding ${findings.indexOf(dropped)}\\b`).test(String(call.body)),
      ),
    );
  });

  it('truncates a single oversized finding body instead of dropping it from findings_json', async () => {
    const finding = {
      path: 'src/app.ts',
      line: 2,
      severity: 'blocker',
      title: 'Huge finding',
      body: 'x'.repeat(1_100_000),
    };

    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({ summary: 'Huge finding.', findings: [finding] }),
          }),
          loadConfig: () => config({ postReview: false }),
        },
        oneFile,
      ),
    );

    const raw = String(recorded.outputs.findings_json);
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 100_000);
    const parsed = JSON.parse(raw) as Array<{ severity: string; title: string; body: string }>;
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.severity, 'blocker');
    assert.equal(parsed[0]?.title, 'Huge finding');
    assert.ok((parsed[0]?.body.length ?? 0) < finding.body.length);
    assert.ok(recorded.warnings.some((line) => /findings_json exceeded/i.test(line)));
  });

  it('truncates oversized findings on code point boundaries without losing astral characters', async () => {
    const prefix = 'x';
    const emoji = '\u{1f600}';
    const body = prefix + emoji.repeat(30000);
    const finding = {
      path: 'src/app.ts',
      line: 2,
      severity: 'blocker',
      title: 'Huge finding',
      body,
    };
    const emptyOverhead = Buffer.byteLength(
      JSON.stringify({
        path: 'src/app.ts',
        line: 2,
        severity: 'blocker',
        title: 'Huge finding',
        body: '',
      }),
      'utf8',
    );
    const expectedEmoji = Math.floor((100_000 - 2 - emptyOverhead - prefix.length) / 4);
    const expectedBody = prefix + emoji.repeat(expectedEmoji);

    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({ summary: 'Huge finding.', findings: [finding] }),
          }),
          loadConfig: () => config({ postReview: false }),
        },
        oneFile,
      ),
    );

    const raw = String(recorded.outputs.findings_json);
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 100_000);
    const parsed = JSON.parse(raw) as Array<{ body: string }>;
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.body, expectedBody);
    assert.ok((parsed[0]?.body.length ?? 0) < body.length);
  });

  it('recovers from a binary-search undershoot inside a surrogate pair', async () => {
    const emoji = '\u{1f600}';
    const prefix = 'x'.repeat(99910);
    const body = `${prefix}${emoji}${'y'.repeat(100)}`;
    const finding = {
      path: 'src/app.ts',
      line: 2,
      severity: 'blocker',
      title: 'Huge finding',
      body,
    };

    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({ summary: 'Huge finding.', findings: [finding] }),
          }),
          loadConfig: () => config({ postReview: false }),
        },
        oneFile,
      ),
    );

    const raw = String(recorded.outputs.findings_json);
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 100_000);
    const parsed = JSON.parse(raw) as Array<{ body: string }>;
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.body, `${prefix}${emoji}`);
  });

  it('drops findings whose non-body fields exceed the findings_json bound but keeps ones that fit', async () => {
    const findings = [
      {
        path: 'src/app.ts',
        line: 2,
        severity: 'blocker',
        title: 'T'.repeat(200_000),
        body: 'Body.',
      },
      {
        path: 'src/app.ts',
        line: 2,
        severity: 'nit',
        title: 'Small nit',
        body: 'Small.',
      },
    ];

    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({ summary: 'Huge title.', findings }),
          }),
          loadConfig: () => config({ postReview: false }),
        },
        oneFile,
      ),
    );

    assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [
      {
        path: 'src/app.ts',
        line: 2,
        severity: 'nit',
        title: 'Small nit',
        body: 'Small.',
      },
    ]);
    assert.ok(recorded.warnings.some((line) => /findings_json exceeded/i.test(line)));
  });

  it('emits [] when no finding can fit within the findings_json bound', async () => {
    const finding = {
      path: 'src/app.ts',
      line: 2,
      severity: 'blocker',
      title: 'T'.repeat(200_000),
      body: 'Body.',
    };

    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({ summary: 'Huge title.', findings: [finding] }),
          }),
          loadConfig: () => config({ postReview: false }),
        },
        oneFile,
      ),
    );

    assert.equal(recorded.outputs.findings_json, '[]');
    assert.ok(recorded.warnings.some((line) => /findings_json exceeded/i.test(line)));
  });

  it('still fails the gate when an unsalvageable finding is dropped from findings_json', async () => {
    const finding = {
      path: 'src/app.ts',
      line: 2,
      severity: 'blocker',
      title: 'T'.repeat(200_000),
      body: 'Body.',
    };

    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({ summary: 'Huge title.', findings: [finding] }),
          }),
          loadConfig: () => config({ failOn: 'blocker', postReview: false }),
        },
        oneFile,
      ),
    );

    assert.equal(recorded.outputs.findings_json, '[]');
    assert.equal(recorded.outputs.failed, 'true');
  });

  it('truncates escape-dense oversized bodies within the serialized findings_json bound', async () => {
    const finding = {
      path: 'src/app.ts',
      line: 2,
      severity: 'blocker',
      title: 'Huge finding',
      body: '"\n'.repeat(60_000),
    };

    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({ summary: 'Huge finding.', findings: [finding] }),
          }),
          loadConfig: () => config({ postReview: false }),
        },
        oneFile,
      ),
    );

    const raw = String(recorded.outputs.findings_json);
    assert.ok(Buffer.byteLength(raw, 'utf8') <= 100_000);
    const parsed = JSON.parse(raw) as Array<{ body: string }>;
    assert.equal(parsed.length, 1);
    assert.ok((parsed[0]?.body.length ?? 0) < finding.body.length);
    assert.ok(recorded.warnings.some((line) => /findings_json exceeded/i.test(line)));
  });

  it('keeps a small blocker when a lower-severity body is huge', async () => {
    const findings = [
      {
        path: 'src/app.ts',
        line: 2,
        severity: 'nit',
        title: 'Huge nit',
        body: 'x'.repeat(1_100_000),
      },
      {
        path: 'src/app.ts',
        line: 2,
        severity: 'blocker',
        title: 'Small blocker',
        body: 'small',
      },
    ];

    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({ summary: 'Findings.', findings }),
          }),
          loadConfig: () => config({ postReview: false }),
        },
        oneFile,
      ),
    );

    const parsed = JSON.parse(String(recorded.outputs.findings_json)) as Array<{
      severity: string;
      title: string;
    }>;
    assert.deepEqual(parsed.map((finding) => finding.title), ['Small blocker']);
  });

  it('keeps a huge blocker truncated when smaller lower-severity findings would fit', async () => {
    const findings = [
      {
        path: 'src/app.ts',
        line: 2,
        severity: 'blocker',
        title: 'Huge blocker',
        body: 'x'.repeat(1_100_000),
      },
      {
        path: 'src/app.ts',
        line: 2,
        severity: 'nit',
        title: 'Small nit',
        body: 'small',
      },
    ];

    await run(
      deps(
        recorded,
        {
          chat: async () => ({
            content: JSON.stringify({ summary: 'Findings.', findings }),
          }),
          loadConfig: () => config({ postReview: false }),
        },
        oneFile,
      ),
    );

    const parsed = JSON.parse(String(recorded.outputs.findings_json)) as Array<{
      severity: string;
      body: string;
    }>;
    assert.equal(parsed.length, 1);
    assert.equal(parsed[0]?.severity, 'blocker');
    assert.ok(parsed[0]?.body.length && parsed[0].body.length < findings[0]!.body.length);
  });

  it('writes the job summary', async () => {
    await run(deps(recorded, {}, oneFile));
    assert.equal(recorded.summaries.length, 1);
  });

  const unanchoredChat = (severity: string) => ({
    chat: async () => ({
      content: JSON.stringify({
        summary: 'Found an unanchored issue.',
        findings: [
          {
            path: 'src/not-in-diff.ts',
            line: 10,
            severity,
            title: 'Outside the diff',
            body: 'This finding could not be anchored.',
          },
        ],
      }),
    }),
  });

  it('fails the job when a finding reaches the fail_on threshold', async () => {
    await run(
      deps(
        recorded,
        { loadConfig: () => config({ failOn: 'major' }) },
        oneFile,
      ),
    );

    assert.equal(recorded.outputs.failed, 'true');
    assert.equal(recorded.failures.length, 1);
    assert.match(recorded.failures[0] ?? '', /major severity issue/);
    assert.match(recorded.failures[0] ?? '', /anchored finding/);
  });

  it('fails the job when an unanchored finding reaches the fail_on threshold', async () => {
    await run(
      deps(
        recorded,
        { ...unanchoredChat('critical'), loadConfig: () => config({ failOn: 'critical' }) },
        oneFile,
      ),
    );

    assert.equal(recorded.outputs.findings_count, 0);
    assert.equal(recorded.outputs.failed, 'true');
    assert.equal(recorded.failures.length, 1);
    assert.match(recorded.failures[0] ?? '', /critical severity issue/);
    assert.match(recorded.failures[0] ?? '', /unanchored finding/);
    const summary = recorded.created.find((call) => 'issue_number' in call);
    assert.match(String(summary?.body), /Other observations/);
    assert.match(String(summary?.body), /Outside the diff/);
  });

  it('does not fail when an unanchored finding is below the fail_on threshold', async () => {
    await run(
      deps(
        recorded,
        { ...unanchoredChat('minor'), loadConfig: () => config({ failOn: 'critical' }) },
        oneFile,
      ),
    );

    assert.equal(recorded.outputs.failed, 'false');
    assert.equal(recorded.failures.length, 0);
    assert.match(String(recorded.summaries[0]), /Outside the diff/);
  });

  it('ignores unanchored findings for fail_on when fail_on_unanchored is false', async () => {
    await run(
      deps(
        recorded,
        {
          ...unanchoredChat('critical'),
          loadConfig: () => config({ failOn: 'critical', failOnUnanchored: false }),
        },
        oneFile,
      ),
    );

    assert.equal(recorded.outputs.failed, 'false');
    assert.equal(recorded.failures.length, 0);
    assert.match(String(recorded.summaries[0]), /Outside the diff/);
  });

  it('still fails on anchored findings when fail_on_unanchored is false', async () => {
    await run(
      deps(
        recorded,
        { loadConfig: () => config({ failOn: 'major', failOnUnanchored: false }) },
        oneFile,
      ),
    );

    assert.equal(recorded.outputs.failed, 'true');
    assert.equal(recorded.failures.length, 1);
    assert.match(recorded.failures[0] ?? '', /anchored finding/);
  });

  it('names both anchored and unanchored sources when both reach the threshold', async () => {
    const bothChat = {
      chat: async () => ({
        content: JSON.stringify({
          summary: 'Found issues.',
          findings: [
            {
              path: 'src/app.ts',
              line: 2,
              severity: 'major',
              title: 'Anchored issue',
              body: 'In the diff.',
            },
            {
              path: 'src/not-in-diff.ts',
              line: 10,
              severity: 'major',
              title: 'Unanchored issue',
              body: 'Not in the diff.',
            },
          ],
        }),
      }),
    };

    await run(
      deps(recorded, { ...bothChat, loadConfig: () => config({ failOn: 'major' }) }, oneFile),
    );

    assert.equal(recorded.outputs.failed, 'true');
    assert.match(recorded.failures[0] ?? '', /anchored and unanchored findings/);
  });

  it('records unanchored severities in the summary marker', async () => {
    await run(
      deps(
        recorded,
        { ...unanchoredChat('critical'), loadConfig: () => config({ failOn: 'critical' }) },
        oneFile,
      ),
    );

    const summary = recorded.created.find((call) => 'issue_number' in call);
    assert.match(String(summary?.body), /:unanchored=[A-Za-z0-9_-]+/);
  });

  it('keeps failing on persisted unanchored findings during early returns', async () => {
    const unanchoredPayload = Buffer.from(
      JSON.stringify([
        {
          path: 'src/outside.ts',
          line: 4,
          severity: 'critical',
          title: 'Persisted unanchored',
          body: 'Still applies.',
        },
      ]),
      'utf8',
    ).toString('base64url');
    const marker = `<!-- ollama-review-action:summary:model=glm-5.3:sha=sha123:merge-base=${previousMergeBase}:unanchored=${unanchoredPayload} -->\n## Ollama review\n`;
    const seed = {
      issueComments: [{ id: 42, body: marker, user: { login: 'bot' } }],
    };

    await run(
      deps(
        recorded,
        { loadConfig: () => config({ failOn: 'critical' }) },
        [],
        {},
        seed,
      ),
    );

    assert.equal(recorded.prompts.length, 0);
    assert.deepEqual(recorded.outputs, {
      summary: '',
      findings_count: 0,
      comment_id: '',
      budget_exhausted: 'false',
      findings_json: JSON.stringify([
        {
          path: 'src/outside.ts',
          line: 4,
          severity: 'critical',
          title: 'Persisted unanchored',
          body: 'Still applies.',
        },
      ]),
      failed: 'true',
    });
    assert.equal(recorded.failures.length, 1);
    assert.match(recorded.failures[0] ?? '', /unanchored finding/);
  });

  it('fails closed when persisted findings cannot be read on an early return with fail_on set', async () => {
    const seed = { issueCommentsError: new Error('comments API failed') };

    await run(
      deps(recorded, { loadConfig: () => config({ failOn: 'critical' }) }, [], {}, seed),
    );

    assert.deepEqual(recorded.outputs, {
      summary: '',
      findings_count: 0,
      comment_id: '',
      budget_exhausted: 'false',
      findings_json: '[]',
      failed: 'true',
    });
    assert.equal(recorded.failures.length, 1);
    assert.match(recorded.failures[0] ?? '', /Could not read persisted review findings/);
  });

  it('logs degraded fail gate when the previous marker cannot be read and fail_on is none', async () => {
    const logs: string[] = [];
    const seed = { issueCommentsError: new Error('comments API failed') };

    await run(
      deps(recorded, { info: (message) => logs.push(message) }, [], {}, seed),
    );

    assert.deepEqual(recorded.outputs, {
      summary: '',
      findings_count: 0,
      comment_id: '',
      budget_exhausted: 'false',
      findings_json: '[]',
      failed: 'false',
    });
    assert.ok(
      logs.some((line) => /Persisted unanchored findings could not be read.*not counted toward fail_on/i.test(line)),
    );
  });

  it('ignores persisted unanchored findings when fail_on_unanchored is false', async () => {
    const unanchoredPayload = Buffer.from(
      JSON.stringify([
        {
          path: 'src/outside.ts',
          line: 4,
          severity: 'critical',
          title: 'Persisted unanchored',
          body: 'Still applies.',
        },
      ]),
      'utf8',
    ).toString('base64url');
    const marker = `<!-- ollama-review-action:summary:model=glm-5.3:sha=sha123:merge-base=${previousMergeBase}:unanchored=${unanchoredPayload} -->\n## Ollama review\n`;
    const seed = {
      issueComments: [{ id: 42, body: marker, user: { login: 'bot' } }],
    };

    await run(
      deps(
        recorded,
        { loadConfig: () => config({ failOn: 'critical', failOnUnanchored: false }) },
        [],
        {},
        seed,
      ),
    );

    assert.deepEqual(recorded.outputs, {
      summary: '',
      findings_count: 0,
      comment_id: '',
      budget_exhausted: 'false',
      findings_json: JSON.stringify([
        {
          path: 'src/outside.ts',
          line: 4,
          severity: 'critical',
          title: 'Persisted unanchored',
          body: 'Still applies.',
        },
      ]),
      failed: 'false',
    });
    assert.equal(recorded.failures.length, 0);
  });

  it('does not fail when nothing reaches the threshold', async () => {
    await run(
      deps(
        recorded,
        { loadConfig: () => config({ failOn: 'critical' }) },
        oneFile,
      ),
    );

    assert.equal(recorded.outputs.failed, 'false');
    assert.equal(recorded.failures.length, 0);
  });

  it('lists not-reviewed files and reasons in the summary', async () => {
    const files = [
      ...oneFile,
      {
        filename: 'big.bin',
        status: 'modified',
        additions: 1,
        deletions: 0,
      },
      {
        filename: 'yarn.lock',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1 +1 @@\n-a\n+b',
      },
      {
        filename: 'empty.ts',
        status: 'modified',
        additions: 0,
        deletions: 1,
        patch: '@@ -1 +0,0 @@\n-x',
      },
      {
        filename: 'src/extra.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1 +1 @@\n-a\n+b',
      },
    ];

    await run(
      deps(
        recorded,
        { loadConfig: () => config({ excludePaths: ['**/*.lock'], maxFiles: 1 }) },
        files,
      ),
    );

    const summary = recorded.created.find((call) => 'issue_number' in call);
    const body = String(summary?.body);
    assert.match(body, /### Not reviewed/);
    assert.match(body, /`big\.bin` - missing patch/);
    assert.match(body, /`yarn\.lock` - excluded by pattern/);
    assert.match(body, /`empty\.ts` - zero reviewable lines/);
    assert.match(body, /`src\/extra\.ts` - over max_files/);
  });

  it('lists a file whose diff exceeds max_diff_chars as budget exhausted', async () => {
    const bigFile = {
      filename: 'src/app.ts',
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: `@@ -1,2 +1,2 @@\n a\n+${'x'.repeat(500)}\n-c`,
    };
    const logs: string[] = [];

    await run(
      deps(
        recorded,
        {
          info: (message) => logs.push(message),
          loadConfig: () => config({ maxDiffChars: 100 }),
        },
        [bigFile],
      ),
    );

    const summary = recorded.created.find((call) => 'issue_number' in call);
    assert.match(String(summary?.body), /`src\/app\.ts` - budget exhausted/);
    assert.match(String(summary?.body), /partially reviewed/);
    assert.ok(logs.some((line) => /exceeds max_diff_chars/i.test(line)));
    const prompt = recorded.prompts.join('\n');
    assert.match(prompt, /src\/app\.ts/);
    assert.match(prompt, /diff truncated at 100 characters/);
  });

  it('prioritizes blind spots and notes skipped files beyond the listed cap', async () => {
    const files = Array.from({ length: 22 }, (_, index) => ({
      filename: `file-${index}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch:
        index === 0
          ? `@@ -1 +1 @@\n+${'x'.repeat(500)}`
          : '@@ -1 +1 @@\n-a\n+b',
    }));
    const logs: string[] = [];

    await run(
      deps(
        recorded,
        {
          info: (message) => logs.push(message),
          loadConfig: () => config({ maxFiles: 1, maxDiffChars: 100 }),
        },
        files,
      ),
    );

    assert.ok(
      logs.some((line) => /2 skipped file\(s\) are not listed in the summary/.test(line)),
    );
    assert.ok(logs.some((line) => /Skipping file-21\.ts: over max_files/.test(line)));
    const body = String(recorded.created.find((call) => 'issue_number' in call)?.body);
    assert.match(body, /- `file-0\.ts` - budget exhausted/);
    assert.match(body, /- and 2 more \(see the job log\)/);
    assert.ok(body.indexOf('file-0.ts') < body.indexOf('file-1.ts'));
  });

  it('does nothing when there are no changed files', async () => {
    await run(deps(recorded, {}, []));

    assert.equal(recorded.created.length, 0);
    assert.deepEqual(recorded.outputs, {
      summary: '',
      findings_count: 0,
      comment_id: '',
      budget_exhausted: 'false',
      findings_json: '[]',
      failed: 'false',
    });
  });

  it('does nothing when every file is filtered out', async () => {
    await run(
      deps(
        recorded,
        { loadConfig: () => config({ excludePaths: ['**/*.ts'] }) },
        oneFile,
      ),
    );

    assert.equal(recorded.created.length, 0);
    assert.deepEqual(recorded.outputs, {
      summary: '',
      findings_count: 0,
      comment_id: '',
      budget_exhausted: 'false',
      findings_json: '[]',
      failed: 'false',
    });
  });

  it('does not post when post_review is false', async () => {
    await run(deps(recorded, { loadConfig: () => config({ postReview: false }) }, oneFile));

    assert.equal(recorded.created.length, 0);
    assert.equal(recorded.outputs.findings_count, 1);
  });

  it('warns but carries on when a chunk cannot be parsed', async () => {
    await run(
      deps(
        recorded,
        {
          chat: async () => ({ content: 'this is not json' }),
        },
        oneFile,
      ),
    );

    assert.equal(recorded.warnings.length, 1);
    assert.match(recorded.warnings[0] ?? '', /Could not parse the model response/);
    assert.equal(recorded.outputs.findings_count, 0);
  });

  it('splits a large diff across several requests', async () => {
    const files = Array.from({ length: 6 }, (_, index) => ({
      filename: `file-${index}.ts`,
      status: 'modified',
      additions: 1,
      deletions: 0,
      patch: `@@ -1,2 +1,2 @@\n a\n+${'x'.repeat(400)}`,
    }));

    await run(deps(recorded, { loadConfig: () => config({ maxDiffChars: 600 }) }, files));

    assert.ok(recorded.prompts.length > 1, 'expected more than one request');
  });

  it('passes the configured model and temperature to the model', async () => {
    let seen: Record<string, unknown> = {};

    await run(
      deps(
        recorded,
        {
          loadConfig: () => config({ model: 'kimi-k3.1-pro', temperature: 0.7 }),
          chat: async (options) => {
            seen = options as unknown as Record<string, unknown>;
            return { content: '{"summary":"s","findings":[]}' };
          },
        },
        oneFile,
      ),
    );

    assert.equal(seen.model, 'kimi-k3.1-pro');
    assert.equal(seen.temperature, 0.7);
  });

  it('passes the configured Ollama request timeout to review and verify calls', async () => {
    const seen: Array<number | undefined> = [];
    const chat: Deps['chat'] = async (options, messages) => {
      seen.push(options.timeoutMs);
      if ((messages[1]?.content ?? '').includes('Proposed findings:')) {
        return { content: JSON.stringify({ kept: [1] }) };
      }
      return {
        content: JSON.stringify({
          summary: 'Looks fine.',
          findings: [
            {
              path: 'src/app.ts',
              line: 2,
              severity: 'major',
              title: 'Issue',
              body: 'Body',
            },
          ],
        }),
      };
    };

    await run(
      deps(
        recorded,
        {
          chat,
          loadConfig: () => config({ ollamaTimeoutMs: 360000, verify: true }),
        },
        oneFile,
      ),
    );

    assert.deepEqual(seen, [360000, 360000]);
  });

  it('passes the reasoning effort when configured', async () => {
    let seen: Record<string, unknown> = {};

    await run(
      deps(
        recorded,
        {
          loadConfig: () => config({ reasoningEffort: 'high' }),
          chat: async (options) => {
            seen = options as unknown as Record<string, unknown>;
            return { content: '{"summary":"s","findings":[]}' };
          },
        },
        oneFile,
      ),
    );

    assert.equal(seen.reasoningEffort, 'high');
  });

  it('omits the reasoning effort when it is not configured', async () => {
    let seen: Record<string, unknown> = {};

    await run(
      deps(
        recorded,
        {
          chat: async (options) => {
            seen = options as unknown as Record<string, unknown>;
            return { content: '{"summary":"s","findings":[]}' };
          },
        },
        oneFile,
      ),
    );

    assert.equal(seen.reasoningEffort, undefined);
  });

  it('includes repository context files in the prompt', async () => {
    await run(
      deps(recorded, {}, oneFile, { 'AGENTS.md': 'House style: never use var.' }),
    );

    assert.match(recorded.prompts[0] ?? '', /AGENTS\.md/);
    assert.match(recorded.prompts[0] ?? '', /House style: never use var\./);
  });

  it('reads context files from the base commit, not the head', async () => {
    await run(
      deps(recorded, {}, oneFile, { 'AGENTS.md': 'House style: never use var.' }),
    );

    assert.ok(recorded.refs.length > 0);
    for (const ref of recorded.refs) {
      assert.equal(ref, 'base-sha');
    }
  });

  it('carries on when a context file is missing', async () => {
    await run(deps(recorded, {}, oneFile));

    assert.equal(recorded.warnings.length, 0);
    assert.equal(recorded.outputs.failed, 'false');
  });

  it('omits the context section when context files are disabled', async () => {
    await run(
      deps(
        recorded,
        { loadConfig: () => config({ contextFiles: [] }) },
        oneFile,
        { 'AGENTS.md': 'House style: never use var.' },
      ),
    );

    assert.doesNotMatch(recorded.prompts[0] ?? '', /House style/);
  });

  it('carries the extra prompt into the request', async () => {
    await run(
      deps(recorded, { loadConfig: () => config({ extraPrompt: 'Focus on migrations.' }) }, oneFile),
    );

    assert.match(recorded.prompts[0] ?? '', /Focus on migrations\./);
  });

  it('uses the default profile system prompt by default', async () => {
    await run(deps(recorded, {}, oneFile));

    assert.match(recorded.systemPrompts[0] ?? '', /Look for:\n1\. Correctness bugs/);
  });

  it('uses the security profile and still appends the extra prompt', async () => {
    await run(
      deps(
        recorded,
        {
          loadConfig: () =>
            config({ profile: 'security', extraPrompt: 'Focus on the webhook handlers.' }),
        },
        oneFile,
      ),
    );

    const system = recorded.systemPrompts[0] ?? '';
    assert.match(system, /security as the lens/);
    assert.match(system, /Do not assert facts the diff does not show/);
    assert.doesNotMatch(system, /5\. Maintainability - duplicated logic/);
    // The extra prompt is appended to the profile's user message, not folded
    // into the system prompt.
    assert.match(recorded.prompts[0] ?? '', /Focus on the webhook handlers\./);
  });

  it('warns but does not fail when the job summary cannot be written', async () => {
    await run(
      deps(
        recorded,
        {
          writeSummary: async () => {
            throw new Error('no summary file');
          },
        },
        oneFile,
      ),
    );

    assert.match(recorded.warnings[0] ?? '', /Could not write the job summary/);
    assert.equal(recorded.failures.length, 0);
  });

  describe('draft pull requests', () => {
    let savedPayload: typeof github.context.payload;

    beforeEach(() => {
      savedPayload = github.context.payload;
    });

    afterEach(() => {
      github.context.payload = savedPayload;
    });

    function setDraft(draft: boolean): void {
      github.context.payload = {
        number: 7,
        pull_request: {
          number: 7,
          title: 'A title',
          body: 'A body',
          draft,
          head: { sha: 'sha123', ref: 'feature' },
          base: { ref: 'main', sha: 'base-sha' },
          user: { login: 'michael' },
        },
      } as typeof github.context.payload;
    }

    it('skips draft pull requests by default', async () => {
      setDraft(true);
      const logs: string[] = [];

      await run(deps(recorded, { info: (message) => logs.push(message) }, oneFile));

      assert.equal(recorded.prompts.length, 0);
      assert.equal(recorded.created.length, 0);
      assert.equal(recorded.updated.length, 0);
      assert.ok(logs.some((line) => /draft/i.test(line) && /review_drafts/i.test(line)));
      assert.deepEqual(recorded.outputs, {
        summary: 'Skipped: pull request is a draft (review_drafts is false).',
        findings_count: 0,
        comment_id: '',
        budget_exhausted: 'false',
        findings_json: '[]',
        failed: 'false',
      });
    });

    it('posts a neutral check run on a draft skip with output=check', async () => {
      setDraft(true);

      await run(deps(recorded, { loadConfig: () => config({ output: 'check' }) }, oneFile));

      assert.equal(recorded.checkRuns.length, 1);
      assert.equal(recorded.checkRuns[0]?.conclusion, 'neutral');
      assert.equal((recorded.checkRuns[0]?.output as { annotations: unknown[] }).annotations.length, 0);
    });

    it('does not create a check run on a draft skip with post_review=false', async () => {
      setDraft(true);

      await run(
        deps(recorded, { loadConfig: () => config({ output: 'check', postReview: false }) }, oneFile),
      );

      assert.equal(recorded.checkRuns.length, 0);
    });

    it('posts a failure check run on a draft skip when a carried finding fails the gate', async () => {
      setDraft(true);
      const seed = {
        reviewComments: [
          {
            id: 77,
            body: '**\u{1F534} `blocker` - Carried blocker**\n\nStill applies.\n\n<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n<!-- ollama-review-action:inline severity=blocker -->',
            path: 'src/other.ts',
            line: 4,
            user: { login: 'bot' },
          },
        ],
      };

      await run(
        deps(
          recorded,
          { loadConfig: () => config({ output: 'check', failOn: 'critical' }) },
          oneFile,
          {},
          seed,
        ),
      );

      assert.equal(recorded.checkRuns.length, 1);
      assert.equal(recorded.checkRuns[0]?.conclusion, 'failure');
      assert.equal(recorded.outputs.failed, 'true');
      assert.equal((recorded.checkRuns[0]?.output as { annotations: unknown[] }).annotations.length, 0);
      assert.match((recorded.checkRuns[0]?.output as { summary: string }).summary, /Carried blocker/);
    });

    it('posts a failure check run when a draft skip fails closed on unreadable state', async () => {
      setDraft(true);

      await run(
        deps(
          recorded,
          { loadConfig: () => config({ output: 'check', failOn: 'critical' }) },
          oneFile,
          {},
          { issueCommentsError: new Error('boom') },
        ),
      );

      assert.equal(recorded.checkRuns[0]?.conclusion, 'failure');
      assert.equal(recorded.outputs.failed, 'true');
    });

    it('re-evaluates the gate and re-emits carried findings on a draft skip', async () => {
      setDraft(true);
      const unanchored = {
        path: 'src/out-of-diff.ts',
        line: 9,
        severity: 'critical',
        title: 'Persisted unanchored',
        body: 'Still applies.',
      };
      const payload = Buffer.from(JSON.stringify([unanchored]), 'utf8').toString('base64url');
      const carried = {
        path: 'src/other.ts',
        line: 4,
        severity: 'blocker',
        title: 'Carried blocker',
        body: 'Still applies.',
      };
      const seed = {
        issueComments: [
          {
            id: 42,
            body: `<!-- ollama-review-action:summary:model=glm-5.3:unanchored=${payload} -->\n## Ollama review\n`,
            user: { login: 'bot' },
          },
        ],
        reviewComments: [
          {
            id: 77,
            body: '**\u{1F534} `blocker` - Carried blocker**\n\nStill applies.\n\n<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n<!-- ollama-review-action:inline severity=blocker -->',
            path: 'src/other.ts',
            line: 4,
            user: { login: 'bot' },
          },
        ],
      };

      await run(
        deps(
          recorded,
          { loadConfig: () => config({ failOn: 'critical' }) },
          oneFile,
          {},
          seed,
        ),
      );

      assert.equal(recorded.prompts.length, 0);
      assert.equal(recorded.created.length, 0);
      assert.equal(recorded.updated.length, 0);
      assert.equal(recorded.deleted.length, 0);
      assert.deepEqual(recorded.outputs, {
        summary: 'Skipped: pull request is a draft (review_drafts is false).',
        findings_count: 0,
        comment_id: '',
        budget_exhausted: 'false',
        findings_json: JSON.stringify([unanchored, carried]),
        failed: 'true',
      });
      assert.equal(recorded.failures.length, 1);
      assert.match(recorded.failures[0] ?? '', /blocker severity issue .*carried-over inline finding/);
    });

    it('reviews draft pull requests when review_drafts is enabled', async () => {
      setDraft(true);

      await run(
        deps(recorded, { loadConfig: () => config({ reviewDrafts: true }) }, oneFile),
      );

      assert.equal(recorded.prompts.length, 1);
      assert.equal(recorded.created.length, 2);
    });

    it('reviews non-draft pull requests when review_drafts is enabled', async () => {
      setDraft(false);

      await run(
        deps(recorded, { loadConfig: () => config({ reviewDrafts: true }) }, oneFile),
      );

      assert.equal(recorded.prompts.length, 1);
      assert.equal(recorded.created.length, 2);
    });
  });

  describe('incremental re-review', () => {
    const twoFiles = [
      {
        filename: 'src/app.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1,3 +1,3 @@\n a\n+b\n c',
      },
      {
        filename: 'src/other.ts',
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: '@@ -1,3 +1,3 @@\n x\n+y\n z',
      },
    ];
    const previousSha = '0123456789abcdef0123456789abcdef01234567';
    const previousSummary = {
      id: 42,
      body: `<!-- ollama-review-action:summary:model=glm-5.3:sha=${previousSha}:merge-base=${previousMergeBase} -->\n## Ollama review\n`,
      user: { login: 'bot' },
    };

    it('records the head sha and merge base in the summary comment marker', async () => {
      await run(deps(recorded, {}, oneFile, {}, { mergeBase: currentMergeBase }));

      const summary = recorded.created.find((call) => 'issue_number' in call);
      assert.match(String(summary?.body), /:sha=sha123/);
      assert.match(String(summary?.body), new RegExp(`:merge-base=${currentMergeBase}`));
    });

    it('does a full review on the first run and records the merge base', async () => {
      const logs: string[] = [];

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles),
      );

      assert.deepEqual(recorded.compareCalls, ['main...sha123']);
      assert.ok(logs.some((line) => /full review/i.test(line)));
      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/app\.ts/);
      assert.match(prompt, /src\/other\.ts/);
      const summary = recorded.created.find((call) => 'issue_number' in call);
      assert.match(String(summary?.body), new RegExp(`:merge-base=${previousMergeBase}`));
    });

    it('re-reviews only the files that changed since the last review', async () => {
      const seed = {
        issueComments: [previousSummary],
        reviewComments: [
          { id: 11, body: '<!-- ollama-review-action:inline -->old finding', path: 'src/app.ts', user: { login: 'bot' } },
          { id: 12, body: '<!-- ollama-review-action:inline -->old finding', path: 'src/other.ts', user: { login: 'bot' } },
        ],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(deps(recorded, {}, twoFiles, {}, seed));

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/app\.ts/);
      assert.doesNotMatch(prompt, /src\/other\.ts/);

      // The stale comment on the re-reviewed file is resolved (not deleted);
      // the kept comment on the other file is left alone.
      assert.deepEqual(recorded.deleted, []);
      assert.deepEqual(recorded.replies.map((call) => call.comment_id), [11]);

      const summary = recorded.updated[0];
      assert.ok(summary, 'expected the summary comment to be updated in place');
      assert.match(String(summary?.body), /Incremental review/);
      assert.match(String(summary?.body), /:sha=sha123/);
    });

    it('does a full review with output=check even after a previous review', async () => {
      const seed = {
        issueComments: [previousSummary],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(recorded, { loadConfig: () => config({ output: 'check' }) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/app\.ts/);
      assert.match(prompt, /src\/other\.ts/);
    });

    it('does a full review with output=check even when nothing changed', async () => {
      const seed = {
        issueComments: [previousSummary],
        compare: { behind_by: 0, files: [] },
      };

      await run(
        deps(recorded, { loadConfig: () => config({ output: 'check' }) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/app\.ts/);
      assert.match(prompt, /src\/other\.ts/);
    });

    it('excludes a resolved stale finding from outputs and the gate', async () => {
      const seed = {
        issueComments: [previousSummary],
        reviewComments: [
          {
            id: 11,
            body:
              '**🟡 `major` - Old issue**\n\nBody.\n\n' +
              '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
              '<!-- ollama-review-action:inline severity=major -->',
            path: 'src/app.ts',
            line: 2,
            user: { login: 'bot' },
          },
        ],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
        threadIds: { 11: 'thread-11' },
      };
      const chat: Deps['chat'] = async () => ({
        content: JSON.stringify({ summary: 'Nothing found.', findings: [] }),
      });

      await run(deps(recorded, { chat, loadConfig: () => config({ failOn: 'major' }) }, twoFiles, {}, seed));

      assert.equal(recorded.outputs.failed, 'false');
      assert.equal(recorded.outputs.findings_json, '[]');
      assert.equal(recorded.outputs.findings_count, 0);
    });

    it('keeps a matched finding in outputs and the gate without reposting it', async () => {
      const seed = {
        issueComments: [previousSummary],
        reviewComments: [
          {
            id: 11,
            body:
              '**🟡 `major` - Same finding**\n\nStill applies.\n\n' +
              '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
              '<!-- ollama-review-action:inline severity=major -->',
            path: 'src/app.ts',
            line: 2,
            user: { login: 'bot' },
          },
        ],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };
      const chat: Deps['chat'] = async () => ({
        content: JSON.stringify({
          summary: 'Still found.',
          findings: [
            { path: 'src/app.ts', line: 2, severity: 'major', title: 'Same finding', body: 'Still applies.' },
          ],
        }),
      });

      await run(deps(recorded, { chat, loadConfig: () => config({ failOn: 'major' }) }, twoFiles, {}, seed));

      assert.equal(recorded.outputs.findings_count, 1);
      assert.equal(recorded.outputs.failed, 'true');
      assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [
        { path: 'src/app.ts', line: 2, severity: 'major', title: 'Same finding', body: 'Still applies.' },
      ]);
      assert.equal(recorded.created.filter((call) => 'path' in call).length, 0);
      assert.equal(recorded.replies.length, 0);
    });

    it('reports resolved findings in the summary', async () => {
      const seed = {
        issueComments: [previousSummary],
        reviewComments: [
          {
            id: 11,
            body:
              '**🟡 `major` - Old issue**\n\nBody.\n\n' +
              '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
              '<!-- ollama-review-action:inline severity=major -->',
            path: 'src/app.ts',
            line: 2,
            user: { login: 'bot' },
          },
        ],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
        threadIds: { 11: 'thread-11' },
      };
      const chat: Deps['chat'] = async () => ({
        content: JSON.stringify({ summary: 'Nothing found.', findings: [] }),
      });

      await run(deps(recorded, { chat }, twoFiles, {}, seed));

      const body = String(recorded.updated[0]?.body);
      assert.match(body, /Resolved 1 previously reported review thread/);
      assert.ok(recorded.graphqlCalls.some((call) => call.query.includes('resolveReviewThread')));
      const resolveCall = recorded.graphqlCalls.find((call) => call.query.includes('resolveReviewThread'));
      assert.equal(resolveCall?.variables?.threadId, 'thread-11');
      const lookup = recorded.graphqlCalls.find((call) => !call.query.includes('resolveReviewThread'));
      assert.ok(lookup);
      assert.equal(lookup?.variables.owner, 'owner');
      assert.equal(lookup?.variables.repo, 'repo');
      assert.equal(lookup?.variables.number, 7);
    });

    it('falls back to a full review when the branch was force-pushed', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [previousSummary],
        compare: { behind_by: 2, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/other\.ts/);
      assert.deepEqual(recorded.compareCalls, [
        'main...sha123',
        `${previousSha}...sha123`,
      ]);
      assert.ok(logs.some((line) => /rewritten/i.test(line)));
    });

    it('falls back to a full review when the merge bases diverged (force-push or retarget)', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [previousSummary],
        mergeBase: currentMergeBase,
        mergeBaseCompare: { behind_by: 2 },
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/other\.ts/);
      assert.ok(
        logs.some((line) => /base was force-pushed|retargeted/i.test(line) && /full review/i.test(line)),
      );
      assert.deepEqual(recorded.compareCalls, [
        'main...sha123',
        `${previousMergeBase}...${currentMergeBase}`,
      ]);
      const summary = recorded.updated[0];
      assert.match(String(summary?.body), new RegExp(`:merge-base=${currentMergeBase}`));
    });

    it('keeps narrowing incrementally when the base branch merely advanced', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [previousSummary],
        mergeBase: currentMergeBase,
        mergeBaseCompare: { behind_by: 0 },
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/app\.ts/);
      assert.doesNotMatch(prompt, /src\/other\.ts/);
      assert.ok(
        logs.some((line) =>
          new RegExp(`Incremental review.*since ${previousSha.slice(0, 7)}`).test(line),
        ),
      );
      const summary = recorded.updated[0];
      assert.match(String(summary?.body), /Incremental review/);
      assert.match(String(summary?.body), new RegExp(`since \`${previousSha.slice(0, 7)}\``));
      assert.match(String(summary?.body), new RegExp(`:merge-base=${currentMergeBase}`));
    });

    it('falls back to a full review when the base comparison fails', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [previousSummary],
        mergeBase: currentMergeBase,
        mergeBaseCompare: new Error('boom'),
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/other\.ts/);
      assert.ok(logs.some((line) => /Could not compare the previous merge base/i.test(line)));
    });

    it('re-reviews files changed between merge bases when the head is unchanged', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [
          {
            ...previousSummary,
            body: `<!-- ollama-review-action:summary:model=glm-5.3:sha=sha123:merge-base=${previousMergeBase} -->\n## Ollama review\n`,
          },
        ],
        mergeBase: currentMergeBase,
        mergeBaseCompare: { behind_by: 0, files: [{ filename: 'src/other.ts' }] },
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/other\.ts/);
      assert.doesNotMatch(prompt, /src\/app\.ts/);
      assert.deepEqual(recorded.compareCalls, [
        'main...sha123',
        `${previousMergeBase}...${currentMergeBase}`,
      ]);
      assert.ok(
        logs.some((line) =>
          new RegExp(`Incremental review.*since ${previousMergeBase.slice(0, 7)}`).test(line),
        ),
      );
      const summary = recorded.updated[0];
      assert.match(String(summary?.body), /Incremental review/);
      assert.match(String(summary?.body), new RegExp(`since \`${previousMergeBase.slice(0, 7)}\``));
      assert.match(String(summary?.body), new RegExp(`:merge-base=${currentMergeBase}`));
    });

    it('unions files changed in the merge-base delta and the head delta', async () => {
      const seed = {
        issueComments: [previousSummary],
        mergeBase: currentMergeBase,
        mergeBaseCompare: { behind_by: 0, files: [{ filename: 'src/other.ts' }] },
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(deps(recorded, {}, twoFiles, {}, seed));

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/app\.ts/);
      assert.match(prompt, /src\/other\.ts/);
      assert.match(String(recorded.updated[0]?.body), /Incremental review/);
    });

    it('falls back to a full review when the head was rewritten after the base advanced', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [previousSummary],
        mergeBase: currentMergeBase,
        mergeBaseCompare: { behind_by: 0, files: [{ filename: 'src/other.ts' }] },
        compare: { behind_by: 2 },
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/app\.ts/);
      assert.match(prompt, /src\/other\.ts/);
      assert.deepEqual(recorded.compareCalls, [
        'main...sha123',
        `${previousMergeBase}...${currentMergeBase}`,
        `${previousSha}...sha123`,
      ]);
      assert.ok(logs.some((line) => /rewritten/i.test(line) && /full review/i.test(line)));
    });

    it('falls back to a full review when the head comparison fails after the base advanced', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [previousSummary],
        mergeBase: currentMergeBase,
        mergeBaseCompare: { behind_by: 0, files: [{ filename: 'src/other.ts' }] },
        compare: new Error('head compare failed'),
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/app\.ts/);
      assert.match(prompt, /src\/other\.ts/);
      assert.deepEqual(recorded.compareCalls, [
        'main...sha123',
        `${previousMergeBase}...${currentMergeBase}`,
        `${previousSha}...sha123`,
      ]);
      assert.ok(
        logs.some(
          (line) => /Could not compare the previous review head/i.test(line) && /full review/i.test(line),
        ),
      );
    });

    it('updates the merge base in the marker when no selected files changed', async () => {
      const seed = {
        issueComments: [previousSummary],
        mergeBase: currentMergeBase,
        mergeBaseCompare: { behind_by: 0, files: [] },
        compare: { behind_by: 0, files: [] },
      };

      await run(deps(recorded, {}, twoFiles, {}, seed));

      assert.equal(recorded.prompts.length, 0);
      assert.equal(recorded.created.length, 0);
      assert.equal(recorded.updated.length, 1);
      assert.match(
        String(recorded.updated[0]?.body),
        new RegExp(`:merge-base=${currentMergeBase}`),
      );
      assert.doesNotMatch(
        String(recorded.updated[0]?.body),
        new RegExp(`:merge-base=${previousMergeBase}`),
      );
    });

    it('updates the merge base when the head is unchanged and the merge-base delta is empty', async () => {
      const seed = {
        issueComments: [
          {
            ...previousSummary,
            body: `<!-- ollama-review-action:summary:model=glm-5.3:sha=sha123:merge-base=${previousMergeBase} -->\n## Ollama review\n`,
          },
        ],
        mergeBase: currentMergeBase,
        mergeBaseCompare: { behind_by: 0, files: [] },
      };

      await run(deps(recorded, {}, twoFiles, {}, seed));

      assert.equal(recorded.prompts.length, 0);
      assert.equal(recorded.updated.length, 1);
      assert.match(
        String(recorded.updated[0]?.body),
        new RegExp(`:merge-base=${currentMergeBase}`),
      );
    });

    it('falls back to a full review when the merge-base comparison is truncated', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [previousSummary],
        mergeBase: currentMergeBase,
        mergeBaseCompare: {
          behind_by: 0,
          files: Array.from({ length: 300 }, (_, index) => ({ filename: `file-${index}.ts` })),
        },
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/app\.ts/);
      assert.match(prompt, /src\/other\.ts/);
      assert.ok(logs.some((line) => /between merge bases.*incomplete/i.test(line)));
    });

    it('falls back to a full review when the head comparison is truncated', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [previousSummary],
        compare: {
          behind_by: 0,
          files: Array.from({ length: 300 }, (_, index) => ({ filename: `file-${index}.ts` })),
        },
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/app\.ts/);
      assert.match(prompt, /src\/other\.ts/);
      assert.ok(logs.some((line) => /comparison lists 300 or more files.*incomplete/i.test(line)));
    });

    it('falls back to a full review for a legacy marker without a merge base', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [
          {
            id: 42,
            body: `<!-- ollama-review-action:summary:model=glm-5.3:sha=${previousSha} -->\n## Ollama review\n`,
            user: { login: 'bot' },
          },
        ],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/app\.ts/);
      assert.match(prompt, /src\/other\.ts/);
      assert.deepEqual(recorded.compareCalls, ['main...sha123']);
      assert.ok(logs.some((line) => /missing its merge base/i.test(line)));
      const summary = recorded.updated[0];
      assert.match(String(summary?.body), new RegExp(`:merge-base=${previousMergeBase}`));
      assert.doesNotMatch(String(summary?.body), /Incremental review/);
    });

    it('handles a missing current merge base by doing a full review', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [previousSummary],
        mergeBase: null,
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/other\.ts/);
      assert.ok(logs.some((line) => /Could not determine the merge base/i.test(line)));
    });

    it('falls back to a full review when fetching the current merge base fails', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [previousSummary],
        mergeBase: new Error('compare failed'),
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/other\.ts/);
      assert.ok(logs.some((line) => /Could not determine the merge base/i.test(line)));
    });

    it('falls back to a full review when the compare fails', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [previousSummary],
        compare: new Error('Not Found'),
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      const prompt = recorded.prompts.join('\n');
      assert.match(prompt, /src\/other\.ts/);
      assert.ok(logs.some((line) => /falling back to a full review/i.test(line)));
    });

    it('does not narrow when the input is disabled but still records the merge base', async () => {
      const seed = {
        issueComments: [previousSummary],
        mergeBase: currentMergeBase,
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(recorded, { loadConfig: () => config({ incremental: false }) }, twoFiles, {}, seed),
      );

      assert.deepEqual(recorded.compareCalls, ['main...sha123']);
      assert.match(recorded.prompts.join('\n'), /src\/other\.ts/);
      const summary = recorded.updated[0];
      assert.match(String(summary?.body), new RegExp(`:merge-base=${currentMergeBase}`));
    });

    it('fails fast when reading the previous marker fails in incremental mode', async () => {
      const seed = {
        issueCommentsError: new Error('comments API failed'),
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await assert.rejects(
        run(deps(recorded, {}, twoFiles, {}, seed)),
        /comments API failed/,
      );

      assert.equal(recorded.prompts.length, 0);
    });

    it('preserves anchored, unanchored and carried-over sources in the failure log', async () => {
      const marker = `<!-- ollama-review-action:summary:model=glm-5.3:sha=${previousSha}:merge-base=${previousMergeBase} -->\n## Ollama review\n`;
      const seed = {
        issueComments: [{ id: 42, body: marker, user: { login: 'bot' } }],
        reviewComments: [
          {
            id: 77,
            body: '**old finding**\n\n<!-- ollama-review-action:inline severity=major -->',
            path: 'src/other.ts',
            user: { login: 'bot' },
          },
        ],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };
      const bothSourcesChat = {
        chat: async () => ({
          content: JSON.stringify({
            summary: 'Found issues.',
            findings: [
              {
                path: 'src/app.ts',
                line: 2,
                severity: 'major',
                title: 'Anchored issue',
                body: 'In the diff.',
              },
              {
                path: 'src/not-in-diff.ts',
                line: 10,
                severity: 'major',
                title: 'Unanchored issue',
                body: 'Not in the diff.',
              },
            ],
          }),
        }),
      };

      await run(
        deps(recorded, {
          ...bothSourcesChat,
          loadConfig: () => config({ failOn: 'major' }),
        }, twoFiles, {}, seed),
      );

      assert.equal(recorded.outputs.failed, 'true');
      assert.match(
        recorded.failures[0] ?? '',
        /anchored, unanchored and carried-over inline findings/,
      );
    });

    it('keeps previous unanchored findings for files not re-reviewed', async () => {
      const unanchoredPayload = Buffer.from(
        JSON.stringify([
          {
            path: 'src/other.ts',
            line: 4,
            severity: 'critical',
            title: 'Old unanchored',
            body: 'Still applies.',
          },
        ]),
        'utf8',
      ).toString('base64url');
      const marker = `<!-- ollama-review-action:summary:model=glm-5.3:sha=${previousSha}:merge-base=${previousMergeBase}:unanchored=${unanchoredPayload} -->\n## Ollama review\n`;
      const seed = {
        issueComments: [{ id: 42, body: marker, user: { login: 'bot' } }],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(
          recorded,
          { ...noFindings, loadConfig: () => config({ failOn: 'critical' }) },
          twoFiles,
          {},
          seed,
        ),
      );

      assert.equal(recorded.outputs.failed, 'true');
      assert.match(recorded.failures[0] ?? '', /unanchored finding/);
      const summary = recorded.updated[0];
      assert.match(String(summary?.body), /Old unanchored/);
      assert.match(String(summary?.body), /:unanchored=[A-Za-z0-9_-]+/);
    });

    it('deduplicates a re-reported carried unanchored finding', async () => {
      const unanchoredPayload = Buffer.from(
        JSON.stringify([
          {
            path: 'src/other.ts',
            line: 4,
            severity: 'critical',
            title: 'Repeated issue',
            body: 'Still applies.',
          },
        ]),
        'utf8',
      ).toString('base64url');
      const marker = `<!-- ollama-review-action:summary:model=glm-5.3:sha=${previousSha}:merge-base=${previousMergeBase}:unanchored=${unanchoredPayload} -->\n## Ollama review\n`;
      const seed = {
        issueComments: [{ id: 42, body: marker, user: { login: 'bot' } }],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };
      const repeatedChat = {
        chat: async () => ({
          content: JSON.stringify({
            summary: 'Repeated.',
            findings: [
              {
                path: 'src/other.ts',
                line: 4,
                severity: 'minor',
                title: 'Repeated issue',
                body: 'Re-reported as minor.',
              },
            ],
          }),
        }),
      };

      await run(
        deps(recorded, { ...repeatedChat, loadConfig: () => config({ failOn: 'critical' }) }, twoFiles, {}, seed),
      );

      const summary = recorded.updated[0];
      const body = String(summary?.body);
      const payload = /:unanchored=([A-Za-z0-9_-]+)/.exec(body)?.[1] ?? '';
      const stored = JSON.parse(Buffer.from(payload, 'base64url').toString('utf8'));
      assert.equal(stored.length, 1);
      assert.equal(stored[0].severity, 'critical');
      assert.equal(recorded.outputs.failed, 'true');
    });

    it('drops a carried-over unanchored finding when its file is re-reviewed without it', async () => {
      const unanchoredPayload = Buffer.from(
        JSON.stringify([
          {
            path: 'src/other.ts',
            line: 4,
            severity: 'critical',
            title: 'Old unanchored',
            body: 'Was fixed.',
          },
        ]),
        'utf8',
      ).toString('base64url');
      const marker = `<!-- ollama-review-action:summary:model=glm-5.3:sha=${previousSha}:merge-base=${previousMergeBase}:unanchored=${unanchoredPayload} -->\n## Ollama review\n`;
      const seed = {
        issueComments: [{ id: 42, body: marker, user: { login: 'bot' } }],
        compare: { behind_by: 0, files: [{ filename: 'src/other.ts' }] },
      };

      await run(
        deps(recorded, { ...noFindings, loadConfig: () => config({ failOn: 'critical' }) }, twoFiles, {}, seed),
      );

      assert.equal(recorded.outputs.failed, 'false');
      assert.doesNotMatch(String(recorded.updated[0]?.body), /Old unanchored/);
      assert.doesNotMatch(String(recorded.updated[0]?.body), /:unanchored=/);
    });

    it('counts carried inline findings with post_review false on the main path', async () => {
      const carriedFinding = {
        path: 'src/other.ts',
        line: 4,
        severity: 'major',
        title: 'old finding',
        body: 'Still applies.',
      };
      const seed = {
        issueComments: [previousSummary],
        reviewComments: [
          {
            id: 77,
            body: '**\u{1F7E1} `major` - old finding**\n\nStill applies.\n\n<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n<!-- ollama-review-action:inline severity=major -->',
            path: 'src/other.ts',
            line: 4,
            user: { login: 'bot' },
          },
        ],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(
          recorded,
          {
            ...noFindings,
            loadConfig: () => config({ failOn: 'major', postReview: false }),
          },
          twoFiles,
          {},
          seed,
        ),
      );

      assert.equal(recorded.outputs.failed, 'true');
      assert.match(recorded.failures[0] ?? '', /carried-over inline finding/);
      assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [carriedFinding]);
    });

    it('ignores superseded inline comments on re-reviewed files when post_review is false', async () => {
      const seed = {
        issueComments: [previousSummary],
        reviewComments: [
          {
            id: 77,
            body: '**\u{1F534} `critical` - stale finding**\n\nSuperseded.\n\n<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n<!-- ollama-review-action:inline severity=critical -->',
            path: 'src/app.ts',
            line: 2,
            user: { login: 'bot' },
          },
        ],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(
          recorded,
          {
            ...noFindings,
            loadConfig: () => config({ failOn: 'critical', postReview: false }),
          },
          twoFiles,
          {},
          seed,
        ),
      );

      assert.equal(recorded.outputs.failed, 'false');
      assert.equal(recorded.outputs.findings_json, '[]');
    });

    it('keeps skipped files from the full PR file list in Not reviewed during incremental runs', async () => {
      const seed = {
        issueComments: [previousSummary],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };
      const filesWithSkipped = [
        ...twoFiles,
        { filename: 'big.bin', status: 'modified', additions: 1, deletions: 0 },
      ];

      await run(deps(recorded, {}, filesWithSkipped, {}, seed));

      assert.match(String(recorded.updated[0]?.body), /### Not reviewed/);
      assert.match(String(recorded.updated[0]?.body), /`big\.bin` - missing patch/);
    });

    it('keeps budget-exhausted files listed when they were not re-reviewed', async () => {
      const seed = {
        issueComments: [previousSummary],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };
      const files = [
        twoFiles[0]!,
        {
          filename: 'src/other.ts',
          status: 'modified',
          additions: 1,
          deletions: 0,
          patch: `@@ -1 +1 @@\n+${'x'.repeat(500)}`,
        },
      ];

      await run(
        deps(
          recorded,
          { loadConfig: () => config({ maxDiffChars: 100 }) },
          files,
          {},
          seed,
        ),
      );

      assert.match(String(recorded.updated[0]?.body), /`src\/other\.ts` - budget exhausted/);
    });

    it('keeps inline comments and unanchored findings for budget-skipped files on incremental runs', async () => {
      const unanchoredPayload = Buffer.from(
        JSON.stringify([
          {
            path: 'file-2.ts',
            line: 1,
            severity: 'critical',
            title: 'Persisted critical',
            body: 'Still applies.',
          },
        ]),
        'utf8',
      ).toString('base64url');
      const marker = `<!-- ollama-review-action:summary:model=glm-5.3:sha=${previousSha}:merge-base=${previousMergeBase}:unanchored=${unanchoredPayload} -->\n## Ollama review\n`;
      const files = Array.from({ length: 3 }, (_, index) => ({
        filename: `file-${index}.ts`,
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: `@@ -1 +1 @@\n+${'x'.repeat(300)}`,
      }));
      const seed = {
        issueComments: [{ id: 42, body: marker, user: { login: 'bot' } }],
        reviewComments: [0, 1, 2].map((index) => ({
          id: 10 + index,
          body: '<!-- ollama-review-action:inline severity=major -->old finding',
          path: `file-${index}.ts`,
          user: { login: 'bot' },
        })),
        compare: { behind_by: 0, files: files.map((file) => ({ filename: file.filename })) },
      };
      let calls = 0;
      const chat: Deps['chat'] = async () => {
        calls += 1;
        return {
          content: JSON.stringify({ summary: 'Chunk summary.', findings: [] }),
          usage: { promptTokens: 600, completionTokens: 400, totalTokens: 1000 },
        };
      };

      await run(
        deps(
          recorded,
          {
            chat,
            loadConfig: () =>
              config({
                maxDiffChars: 100,
                maxTotalTokens: 1500,
                failOn: 'critical',
                failOnUnanchored: true,
              }),
          },
          files,
          {},
          seed,
        ),
      );

      assert.equal(calls, 2);
      assert.deepEqual(recorded.replies.map((call) => call.comment_id), [10, 11]);
      const body = String(recorded.updated[0]?.body);
      assert.match(body, /### Not reviewed \(budget\)/);
      assert.match(body, /`file-2\.ts` - max_total_tokens budget reached/);
      assert.match(body, /Persisted critical/);
      assert.doesNotMatch(body, /Incremental review/);
      assert.doesNotMatch(body, /:sha=sha123/);
      assert.doesNotMatch(body, /:merge-base=/);
      assert.equal(recorded.outputs.failed, 'true');
    });

    it('falls back to a full review after a budget-exhausted run and keeps skipped files state', async () => {
      const payload =
        'W3sicGF0aCI6ImZpbGUtMi50cyIsImxpbmUiOjEsInNldmVyaXR5IjoiY3JpdGljYWwiLCJ0aXRsZSI6IlBlcnNpc3RlZCBjcml0aWNhbCIsImJvZHkiOiJTdGlsbCBhcHBsaWVzLiJ9XQ';
      const marker = `<!-- ollama-review-action:summary:model=glm-5.3:unanchored=${payload} -->\n## Ollama review\n`;
      const files = Array.from({ length: 3 }, (_, index) => ({
        filename: `file-${index}.ts`,
        status: 'modified',
        additions: 1,
        deletions: 0,
        patch: `@@ -1 +1 @@\n+${'x'.repeat(300)}`,
      }));
      const seed = {
        issueComments: [{ id: 42, body: marker, user: { login: 'bot' } }],
        reviewComments: [0, 1, 2].map((index) => ({
          id: 10 + index,
          body: '<!-- ollama-review-action:inline severity=major -->old finding',
          path: `file-${index}.ts`,
          user: { login: 'bot' },
        })),
      };
      let calls = 0;
      const chat: Deps['chat'] = async () => {
        calls += 1;
        return {
          content: JSON.stringify({ summary: 'Chunk summary.', findings: [] }),
          usage: { promptTokens: 600, completionTokens: 400, totalTokens: 1000 },
        };
      };

      await run(
        deps(
          recorded,
          {
            chat,
            loadConfig: () =>
              config({
                maxDiffChars: 100,
                maxTotalTokens: 1500,
                failOn: 'critical',
                failOnUnanchored: true,
              }),
          },
          files,
          {},
          seed,
        ),
      );

      assert.equal(calls, 2);
      assert.equal(recorded.created.filter((call) => 'issue_number' in call).length, 0);
      assert.equal(recorded.updated.length, 1);
      assert.equal(recorded.updated[0]?.comment_id, 42);
      assert.deepEqual(recorded.replies.map((call) => call.comment_id), [10, 11]);
      const body = String(recorded.updated[0]?.body);
      assert.match(body, /### Not reviewed \(budget\)/);
      assert.match(body, /`file-2\.ts` - max_total_tokens budget reached/);
      assert.match(body, /Persisted critical/);
      assert.doesNotMatch(body, /Incremental review/);
      assert.doesNotMatch(body, /:sha=/);
      assert.doesNotMatch(body, /:merge-base=/);
      assert.equal(recorded.outputs.failed, 'true');
      assert.equal(recorded.outputs.budget_exhausted, 'true');
      assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [
        {
          path: 'file-2.ts',
          line: 1,
          severity: 'critical',
          title: 'Persisted critical',
          body: 'Still applies.',
        },
        {
          path: 'file-2.ts',
          line: 1,
          severity: 'major',
          title: 'old finding',
          body: '',
        },
      ]);
    });

    it('includes persisted unanchored and current anchored findings in findings_json on incremental runs', async () => {
      const unanchoredPayload = Buffer.from(
        JSON.stringify([
          {
            path: 'src/out-of-diff.ts',
            line: 9,
            severity: 'critical',
            title: 'Persisted unanchored',
            body: 'Still applies.',
          },
        ]),
        'utf8',
      ).toString('base64url');
      const marker = `<!-- ollama-review-action:summary:model=glm-5.3:sha=${previousSha}:merge-base=${previousMergeBase}:unanchored=${unanchoredPayload} -->\n## Ollama review\n`;
      const seed = {
        issueComments: [{ id: 42, body: marker, user: { login: 'bot' } }],
        reviewComments: [
          {
            id: 77,
            body: '**\u{1F534} `critical` - Old carried finding**\n\nStill applies.\n\n<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n<!-- ollama-review-action:inline severity=critical -->',
            path: 'src/other.ts',
            line: 4,
            user: { login: 'bot' },
          },
        ],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };
      const chat: Deps['chat'] = async () => ({
        content: JSON.stringify({
          summary: 'Found something.',
          findings: [
            {
              path: 'src/app.ts',
              line: 2,
              severity: 'major',
              title: 'New anchored',
              body: 'In the diff.',
            },
          ],
        }),
      });

      await run(deps(recorded, { chat }, twoFiles, {}, seed));

      assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [
        {
          path: 'src/app.ts',
          line: 2,
          severity: 'major',
          title: 'New anchored',
          body: 'In the diff.',
        },
        {
          path: 'src/out-of-diff.ts',
          line: 9,
          severity: 'critical',
          title: 'Persisted unanchored',
          body: 'Still applies.',
        },
        {
          path: 'src/other.ts',
          line: 4,
          severity: 'critical',
          title: 'Old carried finding',
          body: 'Still applies.',
        },
      ]);
      assert.ok(!recorded.deleted.some((call) => call.comment_id === 77));
    });

    it('bounds findings_json re-emitted on a no-op and logs a warning', async () => {
      const hugeComment = (id: number) => ({
        id,
        body: `**\u{1F534} \`critical\` - Huge ${id}**\n\n${'x'.repeat(60_000)}\n\n<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n<!-- ollama-review-action:inline severity=critical -->`,
        path: `src/file-${id}.ts`,
        line: 4,
        user: { login: 'bot' },
      });
      const seed = {
        issueComments: [
          {
            ...previousSummary,
            body: `<!-- ollama-review-action:summary:model=glm-5.3:sha=sha123:merge-base=${previousMergeBase} -->\n## Ollama review\n`,
          },
        ],
        reviewComments: [hugeComment(77), hugeComment(78)],
      };

      await run(deps(recorded, { info: () => {} }, twoFiles, {}, seed));

      assert.equal(recorded.prompts.length, 0);
      assert.equal(recorded.created.length, 0);
      const raw = String(recorded.outputs.findings_json);
      assert.ok(Buffer.byteLength(raw, 'utf8') <= 100_000);
      assert.ok(JSON.parse(raw).length >= 1);
      assert.ok(recorded.warnings.some((line) => /findings_json exceeded/i.test(line)));
    });

    it('preserves end_line for carried multi-line inline comments', async () => {
      const seed = {
        issueComments: [previousSummary],
        reviewComments: [
          {
            id: 77,
            body: '**\u{1F7E1} `major` - Range carried**\n\nStill applies.\n\n<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n<!-- ollama-review-action:inline severity=major -->',
            path: 'src/other.ts',
            start_line: 3,
            line: 5,
            user: { login: 'bot' },
          },
        ],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(
          recorded,
          { ...noFindings, loadConfig: () => config({ postReview: false }) },
          twoFiles,
          {},
          seed,
        ),
      );

      assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [
        {
          path: 'src/other.ts',
          line: 3,
          end_line: 5,
          severity: 'major',
          title: 'Range carried',
          body: 'Still applies.',
        },
      ]);
    });

    it('does nothing when no reviewed file changed since the last review', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [previousSummary],
        compare: { behind_by: 0, files: [] },
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      assert.equal(recorded.prompts.length, 0);
      assert.equal(recorded.created.length, 0);
      assert.deepEqual(recorded.outputs, {
        summary: '',
        findings_count: 0,
        comment_id: '',
        budget_exhausted: 'false',
        findings_json: '[]',
        failed: 'false',
      });
      assert.ok(logs.some((line) => /leaving the existing review in place/i.test(line)));
    });

    it('does nothing when the head sha is unchanged', async () => {
      const logs: string[] = [];
      const seed = {
        issueComments: [
          { ...previousSummary, body: `<!-- ollama-review-action:summary:model=glm-5.3:sha=sha123:merge-base=${previousMergeBase} -->\n## Ollama review\n` },
        ],
      };

      await run(
        deps(recorded, { info: (message) => logs.push(message) }, twoFiles, {}, seed),
      );

      assert.equal(recorded.prompts.length, 0);
      assert.deepEqual(recorded.compareCalls, ['main...sha123']);
      assert.deepEqual(recorded.outputs, {
        summary: '',
        findings_count: 0,
        comment_id: '',
        budget_exhausted: 'false',
        findings_json: '[]',
        failed: 'false',
      });
      assert.ok(logs.some((line) => /not changed/i.test(line)));
    });

    it('posts a neutral check run on the no-reviewed-files-changed no-op with output=both', async () => {
      const seed = {
        issueComments: [previousSummary],
        compare: { behind_by: 0, files: [] },
      };

      await run(deps(recorded, { loadConfig: () => config({ output: 'both' }) }, twoFiles, {}, seed));

      assert.equal(recorded.checkRuns.length, 1);
      assert.equal(recorded.checkRuns[0]?.conclusion, 'neutral');
      assert.equal((recorded.checkRuns[0]?.output as { annotations: unknown[] }).annotations.length, 0);
    });

    it('posts a failure check run on a no-op when a carried finding fails the gate', async () => {
      const seed = {
        issueComments: [previousSummary],
        compare: { behind_by: 0, files: [] },
        reviewComments: [
          {
            id: 77,
            body: '**\u{1F534} `blocker` - Carried blocker**\n\nStill applies.\n\n<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n<!-- ollama-review-action:inline severity=blocker -->',
            path: 'src/other.ts',
            line: 4,
            user: { login: 'bot' },
          },
        ],
      };

      await run(
        deps(recorded, { loadConfig: () => config({ output: 'both', failOn: 'critical' }) }, twoFiles, {}, seed),
      );

      assert.equal(recorded.checkRuns.length, 1);
      assert.equal(recorded.checkRuns[0]?.conclusion, 'failure');
    });

    it('posts a neutral check run on the unchanged-head no-op with output=both', async () => {
      const seed = {
        issueComments: [
          {
            ...previousSummary,
            body: `<!-- ollama-review-action:summary:model=glm-5.3:sha=sha123:merge-base=${previousMergeBase} -->\n## Ollama review\n`,
          },
        ],
      };

      await run(deps(recorded, { loadConfig: () => config({ output: 'both' }) }, twoFiles, {}, seed));

      assert.equal(recorded.checkRuns.length, 1);
      assert.equal(recorded.checkRuns[0]?.conclusion, 'neutral');
    });

    it('emits persisted unanchored findings on a no-op while still applying the fail gate', async () => {
      const persistedUnanchored = {
        path: 'src/payments/out-of-diff.ts',
        line: 9,
        severity: 'critical',
        title: 'Persisted unanchored',
        body: 'Still applies.',
      };
      const unanchoredPayload = Buffer.from(
        JSON.stringify([persistedUnanchored]),
        'utf8',
      ).toString('base64url');
      const seed = {
        issueComments: [
          {
            ...previousSummary,
            body: `<!-- ollama-review-action:summary:model=glm-5.3:sha=sha123:merge-base=${previousMergeBase}:unanchored=${unanchoredPayload} -->\n## Ollama review\n`,
          },
        ],
      };

      await run(
        deps(
          recorded,
          {
            info: () => {},
            chat: async () => {
              throw new Error('must not be called');
            },
            loadConfig: () => config({ failOn: 'critical' }),
          },
          twoFiles,
          {},
          seed,
        ),
      );

      assert.equal(recorded.prompts.length, 0);
      assert.deepEqual(recorded.outputs, {
        summary: '',
        findings_count: 0,
        comment_id: '',
        budget_exhausted: 'false',
        findings_json: JSON.stringify([persistedUnanchored]),
        failed: 'true',
      });
      assert.match(recorded.failures[0] ?? '', /unanchored finding/);
    });

    const carriedComment = (severity?: string): Record<string, unknown> => ({
      id: 77,
      body: severity
        ? `**\u{1F534} \`${severity}\` - old finding**\n\nStill applies.\n\n<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n<!-- ollama-review-action:inline severity=${severity} -->`
        : '<!-- ollama-review-action:inline -->unparseable legacy comment',
      path: 'src/other.ts',
      line: 4,
      user: { login: 'bot' },
    });
    const noFindings = {
      chat: async () => ({
        content: JSON.stringify({ summary: 'Nothing found.', findings: [] }),
      }),
    };

    it('carries earlier inline comments on skipped files during a full review', async () => {
      const seed = {
        issueComments: [previousSummary],
        reviewComments: [
          carriedComment('critical'),
          { ...carriedComment('critical'), id: 78 },
        ],
      };

      await run(
        deps(
          recorded,
          {
            ...noFindings,
            loadConfig: () =>
              config({
                failOn: 'critical',
                incremental: false,
                excludePaths: ['src/other.ts'],
              }),
          },
          twoFiles,
          {},
          seed,
        ),
      );

      assert.equal(recorded.outputs.failed, 'true');
      assert.deepEqual(recorded.deleted, []);
      assert.deepEqual(recorded.replies.map((call) => call.comment_id).sort(), []);
      assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [
        { path: 'src/other.ts', line: 4, severity: 'critical', title: 'old finding', body: 'Still applies.' },
        { path: 'src/other.ts', line: 4, severity: 'critical', title: 'old finding', body: 'Still applies.' },
      ]);
    });

    it('carries earlier inline comments on skipped files during a full review with post_review false', async () => {
      const seed = {
        issueComments: [previousSummary],
        reviewComments: [
          carriedComment('critical'),
          { ...carriedComment('critical'), id: 78 },
        ],
      };

      await run(
        deps(
          recorded,
          {
            ...noFindings,
            loadConfig: () =>
              config({
                failOn: 'critical',
                incremental: false,
                excludePaths: ['src/other.ts'],
                postReview: false,
              }),
          },
          twoFiles,
          {},
          seed,
        ),
      );

      assert.equal(recorded.outputs.failed, 'true');
      assert.equal(recorded.deleted.length, 0);
      assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [
        { path: 'src/other.ts', line: 4, severity: 'critical', title: 'old finding', body: 'Still applies.' },
        { path: 'src/other.ts', line: 4, severity: 'critical', title: 'old finding', body: 'Still applies.' },
      ]);
    });

    it('fails the gate on a carried-over finding even with nothing new to report', async () => {
      const seed = {
        issueComments: [previousSummary],
        reviewComments: [carriedComment('critical')],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(
          recorded,
          { ...noFindings, loadConfig: () => config({ failOn: 'critical' }) },
          twoFiles,
          {},
          seed,
        ),
      );

      assert.equal(recorded.outputs.findings_count, 0);
      assert.equal(recorded.outputs.failed, 'true');
      assert.equal(recorded.failures.length, 1);
      assert.match(recorded.failures[0] ?? '', /critical/);
    });

    it('reconstructs a legacy carried inline comment in findings_json', async () => {
      const seed = {
        issueComments: [previousSummary],
        reviewComments: [
          {
            id: 77,
            body: '**old finding**\n\n<!-- ollama-review-action:inline severity=critical -->',
            path: 'src/other.ts',
            line: 4,
            user: { login: 'bot' },
          },
        ],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(
          recorded,
          { ...noFindings, loadConfig: () => config({ failOn: 'critical' }) },
          twoFiles,
          {},
          seed,
        ),
      );

      assert.equal(recorded.outputs.failed, 'true');
      assert.deepEqual(JSON.parse(String(recorded.outputs.findings_json)), [
        {
          path: 'src/other.ts',
          line: 4,
          severity: 'critical',
          title: 'old finding',
          body: '',
        },
      ]);
    });

    it('does not fail the gate on a carried-over comment whose severity cannot be parsed', async () => {
      const seed = {
        issueComments: [previousSummary],
        reviewComments: [carriedComment(undefined)],
        compare: { behind_by: 0, files: [{ filename: 'src/app.ts' }] },
      };

      await run(
        deps(
          recorded,
          { ...noFindings, loadConfig: () => config({ failOn: 'critical' }) },
          twoFiles,
          {},
          seed,
        ),
      );

      assert.equal(recorded.outputs.failed, 'false');
      assert.equal(recorded.outputs.findings_json, '[]');
      assert.equal(recorded.failures.length, 0);
    });

    it('fails the gate on the no-op path when a blocking finding still stands', async () => {
      const seed = {
        issueComments: [
          { ...previousSummary, body: `<!-- ollama-review-action:summary:model=glm-5.3:sha=sha123:merge-base=${previousMergeBase} -->\n## Ollama review\n` },
        ],
        reviewComments: [carriedComment('blocker')],
      };

      await run(
        deps(
          recorded,
          { loadConfig: () => config({ failOn: 'critical' }) },
          twoFiles,
          {},
          seed,
        ),
      );

      assert.equal(recorded.prompts.length, 0);
      assert.deepEqual(recorded.outputs, {
        summary: '',
        findings_count: 0,
        comment_id: '',
        budget_exhausted: 'false',
        findings_json: JSON.stringify([
          {
            path: 'src/other.ts',
            line: 4,
            severity: 'blocker',
            title: 'old finding',
            body: 'Still applies.',
          },
        ]),
        failed: 'true',
      });
      assert.match(recorded.failures[0] ?? '', /blocker/);
      assert.match(recorded.failures[0] ?? '', /carried-over inline finding/);
    });

    it('fails the gate when nothing was re-reviewed but a blocking finding still stands', async () => {
      const seed = {
        issueComments: [previousSummary],
        reviewComments: [carriedComment('major')],
        compare: { behind_by: 0, files: [] },
      };

      await run(
        deps(
          recorded,
          { loadConfig: () => config({ failOn: 'major' }) },
          twoFiles,
          {},
          seed,
        ),
      );

      assert.equal(recorded.prompts.length, 0);
      assert.equal(recorded.outputs.failed, 'true');
    });
  });
});
