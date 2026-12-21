import assert from 'node:assert/strict';
import { beforeEach, describe, it } from 'node:test';

import * as github from '@actions/github';

import { anchorFindings, compareCommitsSince, createCheckRun, fetchChangedFiles, fetchContextFiles, fetchMergeBase, fetchPreviousReviewMarker, getPullRequestContext, replaceInlineComments, upsertSummaryComment } from '../src/github';
import { buildFileDiff } from '../src/diff';
import { Finding } from '../src/types';

process.env.GITHUB_REPOSITORY = 'owner/repo';

interface FakeState {
  issueComments: Array<Record<string, unknown>>;
  reviewComments: Array<Record<string, unknown>>;
  files: Array<Record<string, unknown>>;
  created: Array<Record<string, unknown>>;
  updated: Array<Record<string, unknown>>;
  deleted: Array<Record<string, unknown>>;
  replies: Array<Record<string, unknown>>;
  graphqlCalls: Array<{ query: string; variables: Record<string, unknown> }>;
}

function createOctokit(state: FakeState): ReturnType<typeof github.getOctokit> {
  const listIssueComments = async () => ({ data: state.issueComments });
  const listReviewComments = async () => ({ data: state.reviewComments });
  const listFiles = async () => ({ data: state.files });

  return {
    paginate: async (fn: () => Promise<{ data: unknown[] }>) => {
      const result = await fn();
      return result.data;
    },
    graphql: async (query: string, variables?: Record<string, unknown>) => {
      state.graphqlCalls.push({ query, variables: variables ?? {} });
      if (query.includes('resolveReviewThread')) {
        return { resolveReviewThread: { thread: { id: variables?.threadId, isResolved: true } } };
      }
      return { repository: { pullRequest: { reviewThreads: { nodes: [] } } } };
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
          return { data: { id: params.comment_id } };
        },
      },
      pulls: {
        listReviewComments,
        listFiles,
        listReviews: async () => ({ data: [] }),
        get: async () => ({
          data: {
            head: { sha: 'sha-from-api', ref: 'feature' },
            base: { ref: 'main', sha: 'base-sha-from-api' },
            title: 'From the API',
            body: 'Body',
            user: { login: 'michael' },
          },
        }),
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
    },
  } as unknown as ReturnType<typeof github.getOctokit>;
}

function emptyState(): FakeState {
  return { issueComments: [], reviewComments: [], files: [], created: [], updated: [], deleted: [], replies: [], graphqlCalls: [] };
}

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    path: 'src/app.ts',
    line: 2,
    severity: 'major',
    title: 't',
    body: 'b',
    ...overrides,
  };
}

const diff = buildFileDiff({
  filename: 'src/app.ts',
  status: 'modified',
  additions: 1,
  deletions: 0,
  patch: '@@ -1,3 +1,3 @@\n a\n+b\n c',
});

function octokitWithContent(files: Record<string, string>, failWith?: number): ReturnType<typeof github.getOctokit> {
  return {
    rest: {
      repos: {
        getContent: async (params: { path: string }) => {
          if (failWith !== undefined) {
            const error = new Error('request failed') as Error & { status?: number };
            error.status = failWith;
            throw error;
          }
          const content = files[params.path];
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
        },
      },
    },
  } as unknown as ReturnType<typeof github.getOctokit>;
}

function octokitWithCompare(
  response: unknown,
  calls: Array<Record<string, unknown>> = [],
): ReturnType<typeof github.getOctokit> {
  return {
    rest: {
      repos: {
        compareCommitsWithBasehead: async (params: Record<string, unknown>) => {
          calls.push(params);
          return { data: response };
        },
      },
    },
  } as unknown as ReturnType<typeof github.getOctokit>;
}

describe('fetchContextFiles', () => {
  it('returns the decoded content of each requested file', async () => {
    const octokit = octokitWithContent({ 'AGENTS.md': 'house rules', 'README.md': 'readme body' });

    const files = await fetchContextFiles(octokit, ['AGENTS.md', 'README.md'], 'sha123', 12_000);

    assert.deepEqual(files, [
      { path: 'AGENTS.md', content: 'house rules' },
      { path: 'README.md', content: 'readme body' },
    ]);
  });

  it('skips files that do not exist', async () => {
    const octokit = octokitWithContent({ 'AGENTS.md': 'house rules' });

    const files = await fetchContextFiles(octokit, ['AGENTS.md', 'CONTRIBUTING.md'], 'sha123', 12_000);

    assert.deepEqual(
      files.map((file) => file.path),
      ['AGENTS.md'],
    );
  });

  it('truncates very large files', async () => {
    const octokit = octokitWithContent({ 'README.md': 'x'.repeat(20_000) });

    const files = await fetchContextFiles(octokit, ['README.md'], 'sha123', 12_000);

    assert.equal(files.length, 1);
    assert.ok(files[0]?.content.endsWith('[truncated]'));
    assert.ok((files[0]?.content.length ?? 0) < 20_000);
  });

  it('truncates to the maxChars argument when provided', async () => {
    const octokit = octokitWithContent({ 'README.md': 'x'.repeat(5000) });

    const files = await fetchContextFiles(octokit, ['README.md'], 'sha123', 100);

    assert.equal(files.length, 1);
    assert.ok(files[0]?.content.startsWith('x'.repeat(100)));
    assert.ok(files[0]?.content.endsWith('[truncated]'));
  });

  it('carries on when the API fails instead of 404ing', async () => {
    const octokit = octokitWithContent({ 'AGENTS.md': 'house rules' }, 500);

    const files = await fetchContextFiles(octokit, ['AGENTS.md'], 'sha123', 12_000);

    assert.deepEqual(files, []);
  });
});

describe('anchorFindings', () => {
  it('anchors a finding on a line that is in the diff', () => {
    const { anchored, unanchored } = anchorFindings([finding({ line: 2 })], [diff]);

    assert.equal(anchored.length, 1);
    assert.equal(unanchored.length, 0);
    assert.equal(anchored[0]?.path, 'src/app.ts');
  });

  it('accepts a path with an a/ or b/ prefix', () => {
    const { anchored } = anchorFindings([finding({ path: 'b/src/app.ts' })], [diff]);
    assert.equal(anchored.length, 1);
    assert.equal(anchored[0]?.path, 'src/app.ts');
  });

  it('leaves a finding for an unknown file unanchored', () => {
    const { anchored, unanchored } = anchorFindings([finding({ path: 'src/other.ts' })], [diff]);

    assert.equal(anchored.length, 0);
    assert.equal(unanchored.length, 1);
  });

  it('snaps a line just outside the diff to the nearest one', () => {
    const { anchored } = anchorFindings([finding({ line: 4 })], [diff]);

    assert.equal(anchored.length, 1);
    assert.equal(anchored[0]?.line, 3);
  });

  it('leaves a line far outside the diff unanchored', () => {
    const { anchored, unanchored } = anchorFindings([finding({ line: 500 })], [diff]);

    assert.equal(anchored.length, 0);
    assert.equal(unanchored.length, 1);
  });

  it('drops the end line when the finding is snapped', () => {
    const { anchored } = anchorFindings([finding({ line: 4, end_line: 6 })], [diff]);
    assert.equal(anchored[0]?.end_line, undefined);
  });
});

describe('fetchChangedFiles', () => {
  it('maps the API response into file diffs', async () => {
    const state = emptyState();
    state.files = [
      {
        filename: 'src/app.ts',
        status: 'modified',
        additions: 2,
        deletions: 1,
        patch: '@@ -1,2 +1,3 @@\n a\n+b\n+c',
      },
    ];

    const files = await fetchChangedFiles(createOctokit(state), 1);

    assert.equal(files.length, 1);
    assert.equal(files[0]?.path, 'src/app.ts');
    assert.equal(files[0]?.status, 'modified');
    assert.deepEqual(files[0]?.commentableLines, [1, 2, 3]);
  });

  it('records the previous path of a renamed file', async () => {
    const state = emptyState();
    state.files = [
      {
        filename: 'src/new.ts',
        previous_filename: 'src/old.ts',
        status: 'renamed',
        additions: 1,
        deletions: 0,
        patch: '@@ -1 +1 @@\n+a',
      },
    ];

    const files = await fetchChangedFiles(createOctokit(state), 1);
    assert.equal(files[0]?.previousPath, 'src/old.ts');
  });

  it('marks a file without a patch as truncated', async () => {
    const state = emptyState();
    state.files = [
      { filename: 'big.bin', status: 'modified', additions: 1, deletions: 0 },
    ];

    const files = await fetchChangedFiles(createOctokit(state), 1);
    assert.equal(files[0]?.truncated, true);
  });
});

describe('fetchPreviousReviewMarker', () => {
  const sha = '0123456789abcdef0123456789abcdef01234567';
  const mergeBase = 'fedcba9876543210fedcba9876543210fedcba98';
  const marker = '<!-- ollama-review-action:summary';

  it('returns the head sha and merge base recorded in the summary comment marker', async () => {
    const state = emptyState();
    state.issueComments = [
      {
        id: 55,
        body: `<!-- ollama-review-action:summary:model=glm-5.3:sha=${sha}:merge-base=${mergeBase} -->\nbody`,
        user: { login: 'bot' },
      },
    ];

    const result = await fetchPreviousReviewMarker(createOctokit(state), 1, marker);

    assert.deepEqual(result, {
      headSha: sha,
      mergeBaseSha: mergeBase,
      body: state.issueComments[0]?.body,
    });
  });

  it('returns the head sha when the marker is a legacy marker without a merge base', async () => {
    const state = emptyState();
    state.issueComments = [
      {
        id: 55,
        body: `<!-- ollama-review-action:summary:model=glm-5.3:sha=${sha} -->\nbody`,
        user: { login: 'bot' },
      },
    ];

    const result = await fetchPreviousReviewMarker(createOctokit(state), 1, marker);

    assert.deepEqual(result, { headSha: sha, body: state.issueComments[0]?.body });
  });

  it('returns undefined when there is no summary comment', async () => {
    const state = emptyState();

    const result = await fetchPreviousReviewMarker(createOctokit(state), 1, marker);

    assert.equal(result, undefined);
  });

  it('returns an empty marker object for an older summary without sha', async () => {
    const state = emptyState();
    state.issueComments = [
      { id: 55, body: '<!-- ollama-review-action:summary:model=glm-5.3 -->\nbody', user: { login: 'bot' } },
    ];

    const result = await fetchPreviousReviewMarker(createOctokit(state), 1, marker);

    assert.deepEqual(result, { body: state.issueComments[0]?.body });
  });

  it('ignores a summary comment written by somebody else', async () => {
    const state = emptyState();
    state.issueComments = [
      { id: 55, body: `<!-- ollama-review-action:summary:model=glm-5.3:sha=${sha}:merge-base=${mergeBase} -->`, user: { login: 'someone-else' } },
    ];

    const result = await fetchPreviousReviewMarker(createOctokit(state), 1, marker);

    assert.equal(result, undefined);
  });
});

describe('fetchMergeBase', () => {
  it('returns the merge base commit sha from the compare response', async () => {
    const sha = '0123456789abcdef0123456789abcdef01234567';
    const calls: Array<Record<string, unknown>> = [];
    const octokit = octokitWithCompare({ merge_base_commit: { sha } }, calls);

    const result = await fetchMergeBase(octokit, 'base-sha', 'head-sha');

    assert.equal(result, sha);
    assert.deepEqual(calls, [
      { owner: 'owner', repo: 'repo', basehead: 'base-sha...head-sha' },
    ]);
  });

  it('returns undefined when the compare response has no merge base', async () => {
    const octokit = octokitWithCompare({});

    const result = await fetchMergeBase(octokit, 'base-sha', 'head-sha');

    assert.equal(result, undefined);
  });

  it('propagates compare failures for the caller to log and fall back', async () => {
    const octokit = {
      rest: {
        repos: {
          compareCommitsWithBasehead: async () => {
            throw new Error('No common ancestor between the base and head commits');
          },
        },
      },
    } as unknown as ReturnType<typeof github.getOctokit>;

    await assert.rejects(
      fetchMergeBase(octokit, 'base-sha', 'head-sha'),
      /No common ancestor/,
    );
  });
});

describe('compareCommitsSince', () => {
  it('reports incremental as safe when the head contains the base commit', async () => {
    const octokit = octokitWithCompare({
      status: 'ahead',
      behind_by: 0,
      files: [
        { filename: 'src/app.ts', status: 'modified' },
        { filename: 'src/new.ts', previous_filename: 'src/old.ts', status: 'renamed' },
      ],
    });

    const result = await compareCommitsSince(octokit, 'base-sha', 'head-sha');

    assert.equal(result.canIncrement, true);
    assert.deepEqual(result.files, [
      { filename: 'src/app.ts', previous_filename: undefined },
      { filename: 'src/new.ts', previous_filename: 'src/old.ts' },
    ]);
  });

  it('reports incremental as unsafe when the history was rewritten', async () => {
    const octokit = octokitWithCompare({
      status: 'diverged',
      behind_by: 2,
      files: [{ filename: 'src/app.ts', status: 'modified' }],
    });

    const result = await compareCommitsSince(octokit, 'base-sha', 'head-sha');

    assert.equal(result.canIncrement, false);
    assert.equal(result.reason, 'rewritten');
  });

  it('treats a full page of compare files as unreliable', async () => {
    const files = Array.from({ length: 300 }, (_, index) => ({
      filename: `file-${index}.ts`,
      status: 'modified',
    }));
    const octokit = octokitWithCompare({ status: 'ahead', behind_by: 0, files });

    const result = await compareCommitsSince(octokit, 'base-sha', 'head-sha');

    assert.equal(result.canIncrement, false);
    assert.equal(result.reason, 'truncated');
  });

  it('treats a missing behind_by as unsafe', async () => {
    const octokit = octokitWithCompare({ status: 'ahead', files: [] });

    const result = await compareCommitsSince(octokit, 'base-sha', 'head-sha');

    assert.equal(result.canIncrement, false);
  });
});

describe('upsertSummaryComment', () => {
  it('creates the comment when there is none', async () => {
    const state = emptyState();
    const id = await upsertSummaryComment(createOctokit(state), 1, 'body', '<!-- marker');

    assert.equal(id, 100);
    assert.equal(state.created.length, 1);
    assert.equal(state.updated.length, 0);
  });

  it('updates the existing comment instead of creating a second one', async () => {
    const state = emptyState();
    state.issueComments = [
      { id: 55, body: '<!-- marker -->old', user: { login: 'bot' } },
    ];

    const id = await upsertSummaryComment(createOctokit(state), 1, 'new body', '<!-- marker');

    assert.equal(id, 55);
    assert.equal(state.created.length, 0);
    assert.equal(state.updated.length, 1);
    assert.equal(state.updated[0]?.comment_id, 55);
  });

  it('ignores a comment written by somebody else', async () => {
    const state = emptyState();
    state.issueComments = [{ id: 55, body: '<!-- marker -->', user: { login: 'someone-else' } }];

    await upsertSummaryComment(createOctokit(state), 1, 'body', '<!-- marker');

    assert.equal(state.created.length, 1);
    assert.equal(state.updated.length, 0);
  });

  it('ignores a comment without the marker', async () => {
    const state = emptyState();
    state.issueComments = [{ id: 55, body: 'some other comment', user: { login: 'bot' } }];

    await upsertSummaryComment(createOctokit(state), 1, 'body', '<!-- marker');

    assert.equal(state.created.length, 1);
  });
});

describe('replaceInlineComments', () => {
  it('posts the new comments with the commit id and side', async () => {
    const state = emptyState();

    const result = await replaceInlineComments(
      createOctokit(state),
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: 'a finding' }],
      '<!-- inline -->',
      'sha123',
    );

    assert.equal(result.posted, 1);
    assert.deepEqual(result.carriedFindings, []);
    assert.equal(state.created.length, 1);
    assert.equal(state.created[0]?.commit_id, 'sha123');
    assert.equal(state.created[0]?.path, 'src/app.ts');
    assert.equal(state.created[0]?.line, 2);
    assert.equal(state.created[0]?.side, 'RIGHT');
  });

  it('passes start_line and start_side for a multi-line comment', async () => {
    const state = emptyState();

    await replaceInlineComments(
      createOctokit(state),
      1,
      [{ path: 'src/app.ts', line: 5, start_line: 3, side: 'RIGHT', start_side: 'RIGHT', body: 'b' }],
      '<!-- inline -->',
      'sha123',
    );

    assert.equal(state.created[0]?.start_line, 3);
    assert.equal(state.created[0]?.start_side, 'RIGHT');
  });

  it('omits start_line for a single-line comment', async () => {
    const state = emptyState();

    await replaceInlineComments(
      createOctokit(state),
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: 'b' }],
      '<!-- inline -->',
      'sha123',
    );

    assert.equal(state.created[0]?.start_line, undefined);
  });

  it('replies appears-fixed when no thread is found for a stale comment', async () => {
    const state = emptyState();
    state.reviewComments = [
      { id: 11, body: '<!-- inline -->old finding', path: 'src/other.ts', user: { login: 'bot' } },
      { id: 12, body: '<!-- inline -->another', path: 'src/other.ts', user: { login: 'bot' } },
    ];

    const result = await replaceInlineComments(
      createOctokit(state),
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: 'new' }],
      '<!-- inline -->',
      'sha123',
    );

    assert.equal(state.deleted.length, 0);
    assert.deepEqual(state.replies.map((call) => call.comment_id), [11, 12]);
    assert.equal(result.resolvedCount, 0);
    assert.equal(state.created.length, 1);
    assert.ok(state.replies.every((call) => String(call.body).includes('<!-- ollama-review-action:appears-fixed -->')));
  });

  it('leaves comments from other authors alone', async () => {
    const state = emptyState();
    state.reviewComments = [{ id: 11, body: '<!-- inline -->', user: { login: 'human' } }];

    await replaceInlineComments(
      createOctokit(state),
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: 'new' }],
      '<!-- inline -->',
      'sha123',
    );

    assert.equal(state.deleted.length, 0);
  });

  it('only replaces comments on the given paths, keeping the rest', async () => {
    const state = emptyState();
    state.reviewComments = [
      { id: 11, body: '<!-- inline -->stale finding', path: 'src/keep.ts', user: { login: 'bot' } },
      { id: 12, body: '<!-- inline -->stale finding', path: 'src/changed.ts', user: { login: 'bot' } },
    ];

    await replaceInlineComments(
      createOctokit(state),
      1,
      [{ path: 'src/changed.ts', line: 2, side: 'RIGHT', body: 'new' }],
      '<!-- inline -->',
      'sha123',
      new Set(['src/changed.ts']),
    );

    assert.deepEqual(state.deleted, []);
    assert.deepEqual(state.replies.map((call) => call.comment_id), [12]);
    assert.equal(state.created.length, 1);
  });

  it('reports the severities of the kept comments', async () => {
    const state = emptyState();
    state.reviewComments = [
      { id: 11, body: '**old** <!-- ollama-review-action:inline severity=critical -->', path: 'src/keep.ts', user: { login: 'bot' } },
      { id: 12, body: '**\u{1F534} `blocker` - old finding**\n\ntext\n\n<!-- ollama-review-action:inline severity=blocker -->', path: 'src/keep2.ts', user: { login: 'bot' } },
      { id: 13, body: '<!-- ollama-review-action:inline -->no severity here', path: 'src/keep3.ts', user: { login: 'bot' } },
      { id: 14, body: '<!-- ollama-review-action:inline severity=major -->', path: 'src/changed.ts', user: { login: 'bot' } },
    ];

    const result = await replaceInlineComments(
      createOctokit(state),
      1,
      [{ path: 'src/changed.ts', line: 2, side: 'RIGHT', body: 'new' }],
      '<!-- ollama-review-action:inline',
      'sha123',
      new Set(['src/changed.ts']),
    );

    assert.deepEqual(
      result.carriedFindings.map((finding) => finding.severity),
      ['critical', 'blocker'],
    );
    assert.equal(result.carriedFindings[1]?.title, 'old finding');
    assert.equal(result.carriedFindings[1]?.body, 'text');
  });

  it('keeps a matched previous finding without posting a duplicate', async () => {
    const state = emptyState();
    const body =
      '**🟡 `major` - Same finding**\n\nStill applies.\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    state.reviewComments = [
      { id: 11, body, path: 'src/app.ts', line: 2, user: { login: 'bot' } },
    ];

    const result = await replaceInlineComments(
      createOctokit(state),
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.equal(result.posted, 0);
    assert.equal(result.resolvedCount, 0);
    assert.equal(state.created.length, 0);
    assert.equal(state.replies.length, 0);
  });

  it('keeps a matched finding at a nearby line with a similar title', async () => {
    const state = emptyState();
    const previousBody =
      '**🟡 `major` - Same finding**\n\nOld body.\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    const nextBody =
      '**🟡 `major` - Same finding**\n\nNew body.\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    state.reviewComments = [
      { id: 11, body: previousBody, path: 'src/app.ts', line: 2, user: { login: 'bot' } },
    ];

    const result = await replaceInlineComments(
      createOctokit(state),
      1,
      [{ path: 'src/app.ts', line: 5, side: 'RIGHT', body: nextBody }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.equal(result.posted, 0);
    assert.equal(state.replies.length, 0);
  });

  it('marks a same-file finding outside the line window as fixed', async () => {
    const state = emptyState();
    const previousBody =
      '**🟡 `major` - Same finding**\n\nOld body.\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    const nextBody =
      '**🟡 `major` - Same finding**\n\nNew body.\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    state.reviewComments = [
      { id: 11, body: previousBody, path: 'src/app.ts', line: 2, user: { login: 'bot' } },
    ];

    const result = await replaceInlineComments(
      createOctokit(state),
      1,
      [{ path: 'src/app.ts', line: 40, side: 'RIGHT', body: nextBody }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.deepEqual(state.replies.map((call) => call.comment_id), [11]);
    assert.equal(result.posted, 1);
  });

  it('marks a same-line finding with a dissimilar title as fixed', async () => {
    const state = emptyState();
    const previousBody =
      '**🟡 `major` - Old title**\n\nBody.\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    const nextBody =
      '**🟡 `major` - Completely different title**\n\nBody.\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    state.reviewComments = [
      { id: 11, body: previousBody, path: 'src/app.ts', line: 2, user: { login: 'bot' } },
    ];

    const result = await replaceInlineComments(
      createOctokit(state),
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: nextBody }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.deepEqual(state.replies.map((call) => call.comment_id), [11]);
    assert.equal(result.posted, 1);
  });

  it('marks a severity change as unmatched so the old thread is fixed', async () => {
    const state = emptyState();
    const previousBody =
      '**🟡 `major` - Same finding**\n\nBody.\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    const nextBody =
      '**🔴 `critical` - Same finding**\n\nBody.\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=critical -->';
    state.reviewComments = [
      { id: 11, body: previousBody, path: 'src/app.ts', line: 2, user: { login: 'bot' } },
    ];

    const result = await replaceInlineComments(
      createOctokit(state),
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: nextBody }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.deepEqual(state.replies.map((call) => call.comment_id), [11]);
    assert.equal(result.posted, 1);
  });

  it('falls back to a reply when the thread lookup itself fails', async () => {
    const state = emptyState();
    state.reviewComments = [
      { id: 11, body: '<!-- ollama-review-action:inline -->old finding', path: 'src/other.ts', line: 2, user: { login: 'bot' } },
    ];
    const octokit = {
      paginate: async (fn: () => Promise<{ data: unknown[] }>) => (await fn()).data,
      graphql: async () => {
        throw new Error('lookup failed');
      },
      rest: {
        pulls: {
          listReviewComments: async () => ({ data: state.reviewComments }),
          createReviewComment: async (params: Record<string, unknown>) => {
            state.created.push(params);
            return { data: { id: 200 } };
          },
          createReplyForReviewComment: async (params: Record<string, unknown>) => {
            state.replies.push(params);
            return { data: { id: 300 } };
          },
        },
        users: { getAuthenticated: async () => ({ data: { login: 'bot' } }) },
      },
    };

    const result = await replaceInlineComments(
      octokit as unknown as ReturnType<typeof github.getOctokit>,
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: 'new' }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.deepEqual(state.replies.map((call) => call.comment_id), [11]);
    assert.equal(result.posted, 1);
    assert.equal(state.created.length, 1);
  });

  it('paginates review threads to find a stale comment on a later page', async () => {
    const state = emptyState();
    state.reviewComments = [
      { id: 11, body: '<!-- ollama-review-action:inline -->old finding', path: 'src/other.ts', line: 2, user: { login: 'bot' } },
    ];
    const afters: Array<string | null | undefined> = [];
    const octokit = {
      paginate: async (fn: () => Promise<{ data: unknown[] }>) => (await fn()).data,
      graphql: async (query: string, variables?: Record<string, unknown>) => {
        if (query.includes('resolveReviewThread')) {
          return { resolveReviewThread: { thread: { id: variables?.threadId, isResolved: true } } };
        }
        afters.push(variables?.after as string | null | undefined);
        if (variables?.after === 'c1') {
          return {
            repository: {
              pullRequest: {
                reviewThreads: {
                  nodes: [{ id: 'thread-11', isResolved: false, comments: { nodes: [{ databaseId: 11 }] } }],
                  pageInfo: { hasNextPage: false },
                },
              },
            },
          };
        }
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{ id: 'thread-99', isResolved: false, comments: { nodes: [{ databaseId: 99 }] } }],
                pageInfo: { hasNextPage: true, endCursor: 'c1' },
              },
            },
          },
        };
      },
      rest: {
        pulls: {
          listReviewComments: async () => ({ data: state.reviewComments }),
          createReviewComment: async (params: Record<string, unknown>) => {
            state.created.push(params);
            return { data: { id: 200 } };
          },
          createReplyForReviewComment: async (params: Record<string, unknown>) => {
            state.replies.push(params);
            return { data: { id: 300 } };
          },
        },
        users: { getAuthenticated: async () => ({ data: { login: 'bot' } }) },
      },
    };

    const result = await replaceInlineComments(
      octokit as unknown as ReturnType<typeof github.getOctokit>,
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: 'new' }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.deepEqual(afters, [null, 'c1']);
    assert.equal(result.resolvedCount, 1);
  });

  it('resolves the review thread when the previous finding no longer reproduces', async () => {
    const state = emptyState();
    state.reviewComments = [
      { id: 11, body: '<!-- ollama-review-action:inline -->old finding', path: 'src/other.ts', line: 2, user: { login: 'bot' } },
    ];
    const resolved: string[] = [];
    const octokit = {
      paginate: async (fn: () => Promise<{ data: unknown[] }>) => (await fn()).data,
      graphql: async (query: string, variables?: Record<string, unknown>) => {
        if (query.includes('resolveReviewThread')) {
          resolved.push(String(variables?.threadId));
          return { resolveReviewThread: { thread: { id: variables?.threadId, isResolved: true } } };
        }
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{ id: 'thread-11', comments: { nodes: [{ databaseId: 11 }] } }],
              },
            },
          },
        };
      },
      rest: {
        pulls: {
          listReviewComments: async () => ({ data: state.reviewComments }),
          createReviewComment: async (params: Record<string, unknown>) => {
            state.created.push(params);
            return { data: { id: 200 } };
          },
          createReplyForReviewComment: async (params: Record<string, unknown>) => {
            state.replies.push(params);
            return { data: { id: 300 } };
          },
        },
        users: { getAuthenticated: async () => ({ data: { login: 'bot' } }) },
      },
    };

    const result = await replaceInlineComments(
      octokit as unknown as ReturnType<typeof github.getOctokit>,
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: 'new' }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.deepEqual(resolved, ['thread-11']);
    assert.equal(result.resolvedCount, 1);
    assert.equal(result.repliedCount, 0);
    assert.equal(state.replies.length, 1);
    assert.ok(String(state.replies[0]?.body).includes('<!-- ollama-review-action:appears-fixed -->'));
    assert.equal(state.created.length, 1);
  });

  it('falls back to a reply when resolving the thread fails', async () => {
    const state = emptyState();
    state.reviewComments = [
      { id: 11, body: '<!-- ollama-review-action:inline -->old finding', path: 'src/other.ts', line: 2, user: { login: 'bot' } },
    ];
    const octokit = {
      paginate: async (fn: () => Promise<{ data: unknown[] }>) => (await fn()).data,
      graphql: async (query: string) => {
        if (query.includes('resolveReviewThread')) {
          throw new Error('not permitted');
        }
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{ id: 'thread-11', comments: { nodes: [{ databaseId: 11 }] } }],
              },
            },
          },
        };
      },
      rest: {
        pulls: {
          listReviewComments: async () => ({ data: state.reviewComments }),
          createReviewComment: async (params: Record<string, unknown>) => {
            state.created.push(params);
            return { data: { id: 200 } };
          },
          createReplyForReviewComment: async (params: Record<string, unknown>) => {
            state.replies.push(params);
            return { data: { id: 300 } };
          },
        },
        users: { getAuthenticated: async () => ({ data: { login: 'bot' } }) },
      },
    };

    const result = await replaceInlineComments(
      octokit as unknown as ReturnType<typeof github.getOctokit>,
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: 'new' }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.equal(result.resolvedCount, 0);
    assert.equal(result.repliedCount, 1);
    assert.deepEqual(state.replies.map((call) => call.comment_id), [11]);
    assert.ok(String(state.replies[0]?.body).includes('<!-- ollama-review-action:appears-fixed -->'));
  });

  it('skips a comment whose thread is already resolved', async () => {
    const state = emptyState();
    state.reviewComments = [
      { id: 11, body: '<!-- ollama-review-action:inline -->old finding', path: 'src/other.ts', line: 2, user: { login: 'bot' } },
    ];
    const octokit = {
      paginate: async (fn: () => Promise<{ data: unknown[] }>) => (await fn()).data,
      graphql: async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: 'thread-11',
                  isResolved: true,
                  comments: { nodes: [{ databaseId: 11 }] },
                },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      }),
      rest: {
        pulls: {
          listReviewComments: async () => ({ data: state.reviewComments }),
          createReviewComment: async (params: Record<string, unknown>) => {
            state.created.push(params);
            return { data: { id: 200 } };
          },
          createReplyForReviewComment: async (params: Record<string, unknown>) => {
            state.replies.push(params);
            return { data: { id: 300 } };
          },
        },
        users: { getAuthenticated: async () => ({ data: { login: 'bot' } }) },
      },
    };

    const result = await replaceInlineComments(
      octokit as unknown as ReturnType<typeof github.getOctokit>,
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: 'new' }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.equal(result.resolvedCount, 0);
    assert.equal(state.replies.length, 0);
    assert.equal(state.created.length, 1);
  });

  it('does not re-reply to a thread already marked as fixed', async () => {
    const state = emptyState();
    state.reviewComments = [
      { id: 11, body: '<!-- ollama-review-action:inline -->old finding', path: 'src/other.ts', line: 2, user: { login: 'bot' } },
    ];
    const octokit = {
      paginate: async (fn: () => Promise<{ data: unknown[] }>) => (await fn()).data,
      graphql: async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: 'thread-11',
                  isResolved: false,
                  comments: {
                    nodes: [
                      { databaseId: 11, body: 'old' },
                      {
                        databaseId: 12,
                        body: 'This finding was not re-reported by the latest review — it appears to have been fixed or superseded.\n\n<!-- ollama-review-action:appears-fixed -->',
                        author: { login: 'bot' },
                      },
                    ],
                  },
                },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      }),
      rest: {
        pulls: {
          listReviewComments: async () => ({ data: state.reviewComments }),
          createReviewComment: async (params: Record<string, unknown>) => {
            state.created.push(params);
            return { data: { id: 200 } };
          },
          createReplyForReviewComment: async (params: Record<string, unknown>) => {
            state.replies.push(params);
            return { data: { id: 300 } };
          },
        },
        users: { getAuthenticated: async () => ({ data: { login: 'bot' } }) },
      },
    };

    const result = await replaceInlineComments(
      octokit as unknown as ReturnType<typeof github.getOctokit>,
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: 'new' }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.equal(result.resolvedCount, 0);
    assert.equal(state.replies.length, 0);
  });

  it('counts nothing when both resolution and reply fail', async () => {
    const state = emptyState();
    state.reviewComments = [
      { id: 11, body: '<!-- ollama-review-action:inline -->old finding', path: 'src/other.ts', line: 2, user: { login: 'bot' } },
    ];
    const octokit = {
      paginate: async (fn: () => Promise<{ data: unknown[] }>) => (await fn()).data,
      graphql: async (query: string) => {
        if (query.includes('resolveReviewThread')) {
          throw new Error('not permitted');
        }
        return {
          repository: {
            pullRequest: {
              reviewThreads: {
                nodes: [{ id: 'thread-11', isResolved: false, comments: { nodes: [{ databaseId: 11 }] } }],
                pageInfo: { hasNextPage: false },
              },
            },
          },
        };
      },
      rest: {
        pulls: {
          listReviewComments: async () => ({ data: state.reviewComments }),
          createReviewComment: async (params: Record<string, unknown>) => {
            state.created.push(params);
            return { data: { id: 200 } };
          },
          createReplyForReviewComment: async () => {
            throw new Error('reply failed');
          },
        },
        users: { getAuthenticated: async () => ({ data: { login: 'bot' } }) },
      },
    };

    const result = await replaceInlineComments(
      octokit as unknown as ReturnType<typeof github.getOctokit>,
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body: 'new' }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.equal(result.resolvedCount, 0);
    assert.equal(state.created.length, 1);
  });

  it('reuses a later candidate when an earlier match sits in a replied thread', async () => {
    const state = emptyState();
    const body =
      '**🟡 `major` - Same finding**\n\nStill applies.\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    state.reviewComments = [
      { id: 11, body, path: 'src/app.ts', line: 2, user: { login: 'bot' } },
      { id: 200, body, path: 'src/app.ts', line: 2, user: { login: 'bot' } },
    ];
    const octokit = {
      paginate: async (fn: () => Promise<{ data: unknown[] }>) => (await fn()).data,
      graphql: async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: 'thread-11',
                  isResolved: false,
                  comments: {
                    nodes: [
                      { databaseId: 11, body, author: { login: 'bot' } },
                      { databaseId: 12, body: 'This finding was not re-reported by the latest review — it appears to have been fixed or superseded.\n\n<!-- ollama-review-action:appears-fixed -->', author: { login: 'bot' } },
                    ],
                  },
                },
                { id: 'thread-200', isResolved: false, comments: { nodes: [{ databaseId: 200, body, author: { login: 'bot' } }] } },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      }),
      rest: {
        pulls: {
          listReviewComments: async () => ({ data: state.reviewComments }),
          createReviewComment: async (params: Record<string, unknown>) => {
            state.created.push(params);
            return { data: { id: 300 } };
          },
          createReplyForReviewComment: async (params: Record<string, unknown>) => {
            state.replies.push(params);
            return { data: { id: 400 } };
          },
        },
        users: { getAuthenticated: async () => ({ data: { login: 'bot' } }) },
      },
    };

    const result = await replaceInlineComments(
      octokit as unknown as ReturnType<typeof github.getOctokit>,
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.equal(result.posted, 0);
    assert.equal(state.created.length, 0);
    assert.equal(state.replies.length, 0);
  });

  it('posts a fresh comment when a matched finding sits in a replied thread', async () => {
    const state = emptyState();
    const body =
      '**🟡 `major` - Same finding**\n\nStill applies.\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    state.reviewComments = [
      { id: 11, body, path: 'src/app.ts', line: 2, user: { login: 'bot' } },
    ];
    const octokit = {
      paginate: async (fn: () => Promise<{ data: unknown[] }>) => (await fn()).data,
      graphql: async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                {
                  id: 'thread-11',
                  isResolved: false,
                  comments: {
                    nodes: [
                      { databaseId: 11, body, author: { login: 'bot' } },
                      { databaseId: 12, body: 'This finding was not re-reported by the latest review — it appears to have been fixed or superseded.\n\n<!-- ollama-review-action:appears-fixed -->', author: { login: 'bot' } },
                    ],
                  },
                },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      }),
      rest: {
        pulls: {
          listReviewComments: async () => ({ data: state.reviewComments }),
          createReviewComment: async (params: Record<string, unknown>) => {
            state.created.push(params);
            return { data: { id: 200 } };
          },
          createReplyForReviewComment: async (params: Record<string, unknown>) => {
            state.replies.push(params);
            return { data: { id: 300 } };
          },
        },
        users: { getAuthenticated: async () => ({ data: { login: 'bot' } }) },
      },
    };

    const result = await replaceInlineComments(
      octokit as unknown as ReturnType<typeof github.getOctokit>,
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.equal(result.posted, 1);
    assert.equal(state.created.length, 1);
    assert.deepEqual(state.deleted, []);
    assert.equal(state.replies.length, 0);
  });

  it('posts a fresh comment when a matched finding sits in a resolved thread', async () => {
    const state = emptyState();
    const body =
      '**🟡 `major` - Same finding**\n\nStill applies.\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    state.reviewComments = [
      { id: 11, body, path: 'src/app.ts', line: 2, user: { login: 'bot' } },
    ];
    const octokit = {
      paginate: async (fn: () => Promise<{ data: unknown[] }>) => (await fn()).data,
      graphql: async () => ({
        repository: {
          pullRequest: {
            reviewThreads: {
              nodes: [
                { id: 'thread-11', isResolved: true, comments: { nodes: [{ databaseId: 11 }] } },
              ],
              pageInfo: { hasNextPage: false },
            },
          },
        },
      }),
      rest: {
        pulls: {
          listReviewComments: async () => ({ data: state.reviewComments }),
          createReviewComment: async (params: Record<string, unknown>) => {
            state.created.push(params);
            return { data: { id: 200 } };
          },
          createReplyForReviewComment: async (params: Record<string, unknown>) => {
            state.replies.push(params);
            return { data: { id: 300 } };
          },
        },
        users: { getAuthenticated: async () => ({ data: { login: 'bot' } }) },
      },
    };

    const result = await replaceInlineComments(
      octokit as unknown as ReturnType<typeof github.getOctokit>,
      1,
      [{ path: 'src/app.ts', line: 2, side: 'RIGHT', body }],
      '<!-- ollama-review-action:inline',
      'sha123',
    );

    assert.equal(result.posted, 1);
    assert.equal(state.created.length, 1);
    assert.equal(state.replies.length, 0);
  });
});

describe('createCheckRun', () => {
  function annotation(index: number): {
    path: string;
    start_line: number;
    end_line: number;
    annotation_level: 'notice' | 'warning' | 'failure';
    title: string;
    message: string;
  } {
    return {
      path: `src/file-${index}.ts`,
      start_line: index + 1,
      end_line: index + 1,
      annotation_level: 'warning',
      title: `Finding ${index}`,
      message: `Body ${index}`,
    };
  }

  function octokit(created: unknown[], updated: unknown[]): unknown {
    return {
      rest: {
        checks: {
          create: async (params: unknown) => {
            created.push(params);
            return { data: { id: 42 } };
          },
          update: async (params: unknown) => {
            updated.push(params);
            return { data: { id: 42 } };
          },
        },
      },
    };
  }

  it('creates a completed check run with the first annotations', async () => {
    const created: unknown[] = [];
    const updated: unknown[] = [];
    const annotations = Array.from({ length: 3 }, (_, index) => annotation(index));

    await createCheckRun(
      octokit(created, updated) as unknown as ReturnType<typeof github.getOctokit>,
      'sha123',
      'ollama-review',
      'Ollama Review',
      'Summary text',
      annotations,
      'success',
    );

    assert.equal(created.length, 1);
    assert.equal(updated.length, 0);

    const create = created[0] as Record<string, unknown>;
    assert.equal(create.name, 'ollama-review');
    assert.equal(create.head_sha, 'sha123');
    assert.equal(create.status, 'completed');
    assert.equal(create.conclusion, 'success');
    const output = create.output as Record<string, unknown>;
    assert.equal(output.title, 'Ollama Review');
    assert.equal(output.summary, 'Summary text');
    assert.deepEqual(output.annotations, [
      annotation(0),
      annotation(1),
      annotation(2),
    ]);
  });

  it('sends exactly 50 annotations in a single create with no update', async () => {
    const created: unknown[] = [];
    const updated: unknown[] = [];
    const annotations = Array.from({ length: 50 }, (_, index) => annotation(index));

    await createCheckRun(
      octokit(created, updated) as unknown as ReturnType<typeof github.getOctokit>,
      'sha123',
      'ollama-review',
      'Ollama Review',
      'Summary',
      annotations,
      'failure',
    );

    assert.equal(created.length, 1);
    assert.equal(updated.length, 0);
  });

  it('appends annotations beyond 50 in batches via update', async () => {
    const created: unknown[] = [];
    const updated: unknown[] = [];
    const annotations = Array.from({ length: 120 }, (_, index) => annotation(index));

    await createCheckRun(
      octokit(created, updated) as unknown as ReturnType<typeof github.getOctokit>,
      'sha123',
      'ollama-review',
      'Ollama Review',
      'Summary',
      annotations,
      'neutral',
    );

    assert.equal(created.length, 1);
    assert.equal(updated.length, 2);

    const firstCreate = (created[0] as Record<string, unknown>).output as Record<string, unknown>;
    assert.equal((firstCreate.annotations as unknown[]).length, 50);

    const firstUpdate = (updated[0] as Record<string, unknown>).output as Record<string, unknown>;
    assert.equal((updated[0] as Record<string, unknown>).check_run_id, 42);
    assert.equal((updated[0] as Record<string, unknown>).owner, 'owner');
    assert.equal((updated[0] as Record<string, unknown>).repo, 'repo');
    assert.equal((firstUpdate.annotations as unknown[]).length, 50);
    assert.deepEqual(firstUpdate.annotations, annotations.slice(50, 100));

    const secondUpdate = (updated[1] as Record<string, unknown>).output as Record<string, unknown>;
    assert.equal((secondUpdate.annotations as unknown[]).length, 20);
    assert.deepEqual(secondUpdate.annotations, annotations.slice(100, 120));
  });

  it('propagates a failing update with the batch position', async () => {
    const octokit = {
      rest: {
        checks: {
          create: async () => ({ data: { id: 42 } }),
          update: async () => {
            throw new Error('boom');
          },
        },
      },
    };
    const annotations = Array.from({ length: 120 }, (_, index) => annotation(index));

    await assert.rejects(
      createCheckRun(
        octokit as unknown as ReturnType<typeof github.getOctokit>,
        'sha123',
        'ollama-review',
        'Ollama Review',
        'Summary',
        annotations,
        'neutral',
      ),
      /Failed to append annotation batch at index 50 \(50 of 120 posted\): boom/,
    );
  });
});

describe('getPullRequestContext', () => {
  let savedPayload: typeof github.context.payload;
  let savedRef: string | undefined;

  beforeEach(() => {
    savedPayload = github.context.payload;
    savedRef = process.env.GITHUB_REF;
  });

  it('reads the pull request from the event payload', async () => {
    github.context.payload = {
      number: 7,
      pull_request: {
        number: 7,
        title: 'A title',
        body: 'A body',
        head: { sha: 'sha', ref: 'feature' },
        base: { ref: 'main', sha: 'base-sha' },
        user: { login: 'michael' },
        draft: true,
      },
    } as typeof github.context.payload;

    const context = await getPullRequestContext(createOctokit(emptyState()));

    assert.equal(context.number, 7);
    assert.equal(context.title, 'A title');
    assert.equal(context.headSha, 'sha');
    assert.equal(context.baseSha, 'base-sha');
    assert.equal(context.author, 'michael');
    assert.equal(context.draft, true);

    github.context.payload = savedPayload;
    process.env.GITHUB_REF = savedRef;
  });

  it('reads the pull request from the API when the payload does not carry it', async () => {
    github.context.payload = { number: 7 } as typeof github.context.payload;

    const context = await getPullRequestContext(createOctokit(emptyState()));

    assert.equal(context.number, 7);
    assert.equal(context.headSha, 'sha-from-api');
    assert.equal(context.baseSha, 'base-sha-from-api');
    assert.equal(context.title, 'From the API');
    assert.equal(context.draft, false);

    github.context.payload = savedPayload;
    process.env.GITHUB_REF = savedRef;
  });

  it('reads the draft flag from the API when the payload has no pull_request', async () => {
    github.context.payload = { number: 7 } as typeof github.context.payload;
    const octokit = {
      rest: {
        pulls: {
          get: async (params: { owner: string; repo: string; pull_number: number }) => {
            assert.deepEqual(params, { owner: 'owner', repo: 'repo', pull_number: 7 });
            return {
              data: {
                head: { sha: 'sha', ref: 'feature' },
                base: { ref: 'main', sha: 'base-sha' },
                title: 'Draft PR',
                body: '',
                user: { login: 'michael' },
                draft: true,
              },
            };
          },
        },
      },
    } as unknown as ReturnType<typeof github.getOctokit>;

    const context = await getPullRequestContext(octokit);

    assert.equal(context.draft, true);

    github.context.payload = savedPayload;
    process.env.GITHUB_REF = savedRef;
  });

  it('treats a payload pull_request without a draft flag as non-draft', async () => {
    github.context.payload = {
      number: 7,
      pull_request: {
        number: 7,
        title: 'No flag',
        body: '',
        head: { sha: 'sha', ref: 'feature' },
        base: { ref: 'main', sha: 'base-sha' },
        user: { login: 'michael' },
      },
    } as typeof github.context.payload;
    const octokit = {
      rest: {
        pulls: {
          get: async () => {
            throw new Error('should not fetch the pull request from the API');
          },
        },
      },
    } as unknown as ReturnType<typeof github.getOctokit>;

    const context = await getPullRequestContext(octokit);

    assert.equal(context.draft, false);

    github.context.payload = savedPayload;
    process.env.GITHUB_REF = savedRef;
  });
});
