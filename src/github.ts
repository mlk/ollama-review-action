import { info, warning } from '@actions/core';
import { context, getOctokit } from '@actions/github';

import { buildFileDiff } from './diff';
import { parseInlineFinding, parseSummaryMarker, SummaryMarker } from './render';
import { AnnotationLevel, FileDiff, Finding, PullRequestContext, RepoContextFile } from './types';

export interface ReviewComment {
  path: string;
  line: number;
  start_line?: number;
  side: 'RIGHT';
  start_side?: 'RIGHT';
  body: string;
}

function ownerRepo(): { owner: string; repo: string } {
  const owner = context.repo.owner;
  const repo = context.repo.repo;
  return { owner, repo };
}

interface PayloadPullRequest {
  head?: { sha?: string; ref?: string };
  base?: { ref?: string; sha?: string };
  title?: string;
  body?: string;
  user?: { login?: string };
  draft?: boolean;
}

export async function getPullRequestContext(
  octokit: ReturnType<typeof getOctokit>,
): Promise<PullRequestContext> {
  const { owner, repo } = ownerRepo();
  const payload = context.payload as Record<string, unknown>;
  const pullRequest = payload.pull_request as PayloadPullRequest | undefined;

  let number = context.issue.number;
  if (!number) {
    const ref = process.env.GITHUB_REF ?? '';
    const match = /refs\/pull\/(\d+)\//.exec(ref);
    if (match?.[1]) {
      number = Number.parseInt(match[1], 10);
    }
  }

  if (!number) {
    throw new Error(
      'This action must run on a pull_request (or pull_request_target) event - ' +
        'no pull request was found in the event payload.',
    );
  }

  if (pullRequest) {
    return {
      number,
      headSha: String(pullRequest.head?.sha ?? ''),
      baseSha: pullRequest.base?.sha,
      title: String(pullRequest.title ?? ''),
      body: String(pullRequest.body ?? ''),
      author: String(pullRequest.user?.login ?? 'unknown'),
      baseRef: String(pullRequest.base?.ref ?? ''),
      headRef: String(pullRequest.head?.ref ?? ''),
      draft: Boolean(pullRequest.draft),
    };
  }

  const { data } = await octokit.rest.pulls.get({ owner, repo, pull_number: number });
  return {
    number,
    headSha: data.head.sha,
    baseSha: data.base.sha,
    title: data.title,
    body: data.body ?? '',
    author: data.user?.login ?? 'unknown',
    baseRef: data.base.ref,
    headRef: data.head.ref,
    draft: Boolean(data.draft),
  };
}

/**
 * Reads files from the repository at the given ref (the base commit, so a
 * contributor cannot steer the review by editing guidance in their own PR).
 * Missing or unreadable files are skipped - they are context, never worth
 * failing the review over.
 */
export async function fetchContextFiles(
  octokit: ReturnType<typeof getOctokit>,
  paths: string[],
  ref: string,
  maxChars: number,
): Promise<RepoContextFile[]> {
  const { owner, repo } = ownerRepo();
  const files: RepoContextFile[] = [];

  for (const path of paths) {
    try {
      const { data } = await octokit.rest.repos.getContent({ owner, repo, path, ref });

      if (Array.isArray(data) || data.type !== 'file') {
        info(`Skipping context file "${path}": not a regular file.`);
        continue;
      }
      if (!data.content) {
        info(`Skipping context file "${path}": no content returned (likely exceeds the 1 MB contents API limit).`);
        continue;
      }

      let content = Buffer.from(data.content, 'base64').toString('utf8').trim();
      if (content === '') {
        continue;
      }
      if (content.length > maxChars) {
        content = `${content.slice(0, maxChars)}\n[truncated]`;
      }

      files.push({ path, content });
    } catch (error) {
      const status = (error as { status?: number }).status;
      if (status === 404) {
        info(`Context file "${path}" not found at ${ref.slice(0, 7)}; skipping.`);
      } else {
        warning(`Could not read context file "${path}": ${(error as Error).message}`);
      }
    }
  }

  return files;
}

export interface ChangedFile {
  filename: string;
  previous_filename?: string;
  status: string;
  additions: number;
  deletions: number;
  patch?: string;
}

export async function fetchChangedFiles(
  octokit: ReturnType<typeof getOctokit>,
  pullNumber: number,
): Promise<FileDiff[]> {
  const { owner, repo } = ownerRepo();

  const files = (await octokit.paginate(octokit.rest.pulls.listFiles, {
    owner,
    repo,
    pull_number: pullNumber,
    per_page: 100,
  })) as ChangedFile[];

  return files.map((file) =>
    buildFileDiff({
      filename: file.filename,
      previous_filename: file.previous_filename ?? undefined,
      status: file.status,
      additions: file.additions,
      deletions: file.deletions,
      patch: file.patch ?? undefined,
    }),
  );
}

async function authenticatedLogin(
  octokit: ReturnType<typeof getOctokit>,
): Promise<string | undefined> {
  try {
    const { data } = await octokit.rest.users.getAuthenticated();
    return data.login;
  } catch {
    return undefined;
  }
}

/** Finds the bot's own sticky comment carrying `marker`, if there is one. */
async function findStickyComment(
  octokit: ReturnType<typeof getOctokit>,
  pullNumber: number,
  marker: string,
) {
  const { owner, repo } = ownerRepo();
  const login = await authenticatedLogin(octokit);

  const existing = await octokit.paginate(octokit.rest.issues.listComments, {
    owner,
    repo,
    issue_number: pullNumber,
    per_page: 100,
  });

  return existing
    .filter(
      (comment) =>
        comment.body?.includes(marker) && (login === undefined || comment.user?.login === login),
    )
    .pop();
}

export interface PreviousReviewMarker extends SummaryMarker {
  /** Body of the sticky summary comment, so callers can edit the marker in place. */
  body: string;
}

/**
 * Returns the head SHA and merge base recorded in the sticky summary comment
 * from the previous run, along with the comment body, or undefined when there
 * is no previous summary comment. A legacy marker may return an empty object
 * (no head/merge base).
 */
export async function fetchPreviousReviewMarker(
  octokit: ReturnType<typeof getOctokit>,
  pullNumber: number,
  marker: string,
): Promise<PreviousReviewMarker | undefined> {
  const previous = await findStickyComment(octokit, pullNumber, marker);
  if (!previous?.body) {
    return undefined;
  }
  return { ...parseSummaryMarker(previous.body), body: previous.body };
}

/**
 * Returns the merge base between `base` and `head` as reported by GitHub,
 * or undefined when the compare response does not include one.
 */
export async function fetchMergeBase(
  octokit: ReturnType<typeof getOctokit>,
  base: string,
  head: string,
): Promise<string | undefined> {
  const { owner, repo } = ownerRepo();
  const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
    owner,
    repo,
    basehead: `${base}...${head}`,
  });
  return data.merge_base_commit?.sha;
}

export interface CompareResult {
  /** True when every commit in `baseSha` is contained in `headSha` (history was not rewritten) and the file list is complete. */
  canIncrement: boolean;
  /** Why incrementing is not possible, when it is not. */
  reason?: 'rewritten' | 'truncated';
  /** Files that changed between the two commits. Only path fields are populated. */
  files: Array<{ filename: string; previous_filename?: string }>;
}

/** The compare API returns at most this many files; at the cap the list may be incomplete. */
export const COMPARE_FILE_LIMIT = 300;

/**
 * Compares two commits on the same branch. Used to find what changed since the
 * last review. A `basehead` of `base...head` compares the merge base against
 * `head`, so `behind_by > 0` means the PR branch no longer contains `baseSha`
 * - i.e. it was force-pushed or rebased, and the old review no longer maps
 * onto the current history.
 */
export async function compareCommitsSince(
  octokit: ReturnType<typeof getOctokit>,
  baseSha: string,
  headSha: string,
): Promise<CompareResult> {
  const { owner, repo } = ownerRepo();

  const { data } = await octokit.rest.repos.compareCommitsWithBasehead({
    owner,
    repo,
    basehead: `${baseSha}...${headSha}`,
  });

  const behindBy = typeof data.behind_by === 'number' ? data.behind_by : 1;
  const files = (data.files ?? []).map((file) => ({
    filename: file.filename,
    previous_filename: file.previous_filename ?? undefined,
  }));

  if (behindBy !== 0) {
    return { canIncrement: false, reason: 'rewritten', files };
  }
  if (files.length >= COMPARE_FILE_LIMIT) {
    // The cap leaves no way to know whether files were dropped from the list.
    return { canIncrement: false, reason: 'truncated', files };
  }
  return { canIncrement: true, files };
}

/**
 * Posts the review summary as a sticky pull request comment.
 *
 * A review submitted through the pull request reviews API is immutable, so the
 * summary lives in an issue comment instead: that one can be edited in place
 * when the pull request is pushed to again.
 */
export async function upsertSummaryComment(
  octokit: ReturnType<typeof getOctokit>,
  pullNumber: number,
  body: string,
  marker: string,
): Promise<number> {
  const { owner, repo } = ownerRepo();

  const previous = await findStickyComment(octokit, pullNumber, marker);

  if (previous) {
    const { data } = await octokit.rest.issues.updateComment({
      owner,
      repo,
      comment_id: previous.id,
      body,
    });
    info(`Updated summary comment ${data.id}.`);
    return data.id;
  }

  const { data } = await octokit.rest.issues.createComment({
    owner,
    repo,
    issue_number: pullNumber,
    body,
  });

  info(`Created summary comment ${data.id}.`);
  return data.id;
}

/**
 * Removes the inline comments this action left on a previous run and posts the
 * current findings.
 *
 * When `onlyPaths` is given (incremental reviews), previous comments whose path
 * is not in the set are left alone: they belong to files that were not
 * re-reviewed, so their findings from the previous review are still current.
 * The severities of those kept comments are returned so callers can keep the
 * `fail_on` gate honest about findings that predate this run.
 */
export interface ReplaceInlineCommentsResult {
  /** Number of new inline comments posted. */
  posted: number;
  /** Findings reconstructed from kept comments whose path is outside `onlyPaths`. */
  carriedFindings: Finding[];
  /** Number of previous findings whose review threads were resolved via GraphQL this run. */
  resolvedCount: number;
  /** Number of previous findings that got an "appears fixed" reply without the thread being resolved. */
  repliedCount: number;
}

/** Line distance within which a previous finding is considered the same location. */
const MATCH_LINE_TOLERANCE = 5;

/** Hidden marker appended to the fallback "appears fixed" reply. */
const FIXED_REPLY_MARKER = '<!-- ollama-review-action:appears-fixed -->';

function normalizedTitle(title: string): string {
  return title.toLowerCase().replace(/[^a-z0-9]+/g, '');
}

function titlesSimilar(left: string, right: string): boolean {
  const a = normalizedTitle(left);
  const b = normalizedTitle(right);
  if (!a || !b) {
    return false;
  }
  if (a === b) {
    return true;
  }
  const longer = a.length >= b.length ? a : b;
  const shorter = a.length >= b.length ? b : a;
  return shorter.length >= 8 && longer.includes(shorter);
}

function nearby(previous: Finding, next: Finding): boolean {
  const previousStart = previous.line;
  const previousEnd = previous.end_line ?? previous.line;
  const nextStart = next.line;
  const nextEnd = next.end_line ?? next.line;
  return previousEnd >= nextStart - MATCH_LINE_TOLERANCE && nextEnd >= previousStart - MATCH_LINE_TOLERANCE;
}

function findingsMatch(previous: Finding, next: Finding): boolean {
  return (
    previous.path === next.path &&
    // Severity is deliberately part of the match: a re-rated finding is a new
    // finding (a fresh comment is posted), and the old thread is marked "fixed
    // or superseded" rather than reusing its now-out-of-date severity.
    previous.severity === next.severity &&
    nearby(previous, next) &&
    titlesSimilar(previous.title, next.title)
  );
}

function findingFromNewComment(comment: ReviewComment): Finding | undefined {
  const line = comment.start_line ?? comment.line;
  const endLine =
    comment.start_line !== undefined && comment.line !== comment.start_line
      ? comment.line
      : undefined;
  return parseInlineFinding(comment.body, comment.path, line, endLine);
}

function carriedFindingFromComment(comment: {
  path?: string;
  line?: number | null;
  original_line?: number | null;
  start_line?: number | null;
  original_start_line?: number | null;
  body?: string | null;
}): Finding | undefined {
  if (!comment.path) {
    return undefined;
  }
  const endLine = comment.line ?? comment.original_line ?? undefined;
  const startLine = comment.start_line ?? comment.original_start_line ?? undefined;
  const line = startLine ?? endLine ?? 1;
  return parseInlineFinding(
    comment.body ?? '',
    comment.path,
    line,
    startLine !== undefined && endLine !== undefined && endLine !== line
      ? endLine
      : undefined,
  );
}

interface GraphQlClient {
  graphql?: (query: string, variables?: Record<string, unknown>) => Promise<unknown>;
}

const RESOLVE_THREAD_QUERY = `query($owner: String!, $repo: String!, $number: Int!, $after: String) {
  repository(owner: $owner, name: $repo) {
    pullRequest(number: $number) {
      reviewThreads(first: 50, after: $after) {
        nodes {
          id
          isResolved
          comments(first: 50) {
            nodes {
              databaseId
              body
              author { login }
            }
          }
        }
        pageInfo { hasNextPage endCursor }
      }
    }
  }
}`;

const RESOLVE_THREAD_MUTATION = `mutation($threadId: ID!) {
  resolveReviewThread(input: { threadId: $threadId }) {
    thread { id isResolved }
  }
}`;

interface ThreadInfo {
  id: string;
  isResolved: boolean;
  replied: boolean;
}

async function threadIdsForComments(
  octokit: ReturnType<typeof getOctokit>,
  owner: string,
  repo: string,
  pullNumber: number,
  login?: string,
): Promise<Map<number, ThreadInfo>> {
  const client = octokit as unknown as GraphQlClient;
  if (typeof client.graphql !== 'function') {
    return new Map();
  }
  const map = new Map<number, ThreadInfo>();
  try {
    let after: string | null = null;
    for (let page = 0; page < 10; page += 1) {
      const result = (await client.graphql(RESOLVE_THREAD_QUERY, {
        owner,
        repo,
        number: pullNumber,
        after,
      })) as {
        repository?: {
          pullRequest?: {
            reviewThreads?: {
              nodes?: Array<{
                id: string;
                isResolved: boolean;
                comments?: {
                  nodes?: Array<{
                    databaseId: number;
                    body?: string | null;
                    author?: { login?: string | null } | null;
                  }>;
                };
              }>;
              pageInfo?: { hasNextPage: boolean; endCursor?: string | null };
            };
          };
        };
      };
      const threads = result?.repository?.pullRequest?.reviewThreads;
      for (const thread of threads?.nodes ?? []) {
        const replied = (thread.comments?.nodes ?? []).some(
          (comment, index) =>
            index > 0 &&
            comment.body?.includes(FIXED_REPLY_MARKER) &&
            (login === undefined || comment.author?.login === login),
        );
        for (const comment of thread.comments?.nodes ?? []) {
          map.set(comment.databaseId, {
            id: thread.id,
            isResolved: thread.isResolved,
            replied,
          });
        }
      }
      const pageInfo = threads?.pageInfo;
      if (!pageInfo?.hasNextPage || !pageInfo.endCursor) {
        break;
      }
      if (page === 9) {
        warning('Review thread pagination cap (10 pages) reached; some threads were not mapped for resolution.');
      }
      after = pageInfo.endCursor;
    }
  } catch (error) {
    warning(`Could not load review threads for resolution: ${(error as Error).message}`);
  }
  return map;
}

async function handleStaleComment(
  octokit: ReturnType<typeof getOctokit>,
  owner: string,
  repo: string,
  pullNumber: number,
  comment: { id: number },
  threadId?: string,
): Promise<'resolved' | 'replied' | 'failed'> {
  const client = octokit as unknown as GraphQlClient;
  try {
    await octokit.rest.pulls.createReplyForReviewComment({
      owner,
      repo,
      pull_number: pullNumber,
      comment_id: comment.id,
      body: `This finding was not re-reported by the latest review — it appears to have been fixed or superseded.\n\n${FIXED_REPLY_MARKER}`,
    });
  } catch (error) {
    warning(`Could not mark review comment ${comment.id} as fixed: ${(error as Error).message}`);
    return 'failed';
  }

  if (threadId && typeof client.graphql === 'function') {
    try {
      await client.graphql(RESOLVE_THREAD_MUTATION, { threadId });
      return 'resolved';
    } catch (error) {
      warning(`Could not resolve review thread for comment ${comment.id}: ${(error as Error).message}`);
    }
  }
  return 'replied';
}

function repliedIdsFor(
  comments: Array<{
    id: number;
    in_reply_to_id?: number | null;
    body?: string | null;
    user?: { login?: string } | null;
  }>,
  login?: string,
): Set<number> {
  return new Set(
    comments
      .filter(
        (comment) =>
          comment.in_reply_to_id !== undefined &&
          comment.in_reply_to_id !== null &&
          comment.body?.includes(FIXED_REPLY_MARKER) &&
          (login === undefined || comment.user?.login === login),
      )
      .map((comment) => comment.in_reply_to_id as number),
  );
}

function isHandled(
  commentId: number,
  repliedIds: Set<number>,
  threadIds: Map<number, ThreadInfo>,
): boolean {
  return repliedIds.has(commentId) || threadIds.get(commentId)?.replied === true;
}

export async function replaceInlineComments(
  octokit: ReturnType<typeof getOctokit>,
  pullNumber: number,
  comments: ReviewComment[],
  marker: string,
  headSha: string,
  onlyPaths?: ReadonlySet<string>,
  diffPaths?: ReadonlySet<string>,
): Promise<ReplaceInlineCommentsResult> {
  const { owner, repo } = ownerRepo();
  const login = await authenticatedLogin(octokit);
  let carriedFindings: Finding[] = [];
  let previous: Array<{
    id: number;
    path?: string;
    body?: string | null;
    line?: number | null;
    original_line?: number | null;
    start_line?: number | null;
    original_start_line?: number | null;
    in_reply_to_id?: number | null;
    user?: { login?: string } | null;
  }> = [];

  try {
    previous = await octokit.paginate(octokit.rest.pulls.listReviewComments, {
      owner,
      repo,
      pull_number: pullNumber,
      per_page: 100,
    });
  } catch (error) {
    warning(`Could not list previous inline comments: ${(error as Error).message}`);
  }

  const mine = previous.filter(
    (comment) =>
      comment.body?.includes(marker) && (login === undefined || comment.user?.login === login),
  );

  const stale =
    onlyPaths === undefined && diffPaths === undefined
      ? mine
      : mine.filter(
          (comment) =>
            !comment.path ||
            onlyPaths?.has(comment.path) ||
            (diffPaths !== undefined && !diffPaths.has(comment.path)),
        );
  const staleIds = new Set(stale.map((comment) => comment.id));
  const kept = mine.filter((comment) => !staleIds.has(comment.id));

  const repliedIds = repliedIdsFor(previous, login);
  const threadIds = mine.length > 0
    ? await threadIdsForComments(octokit, owner, repo, pullNumber, login)
    : new Map<number, ThreadInfo>();
  carriedFindings = kept
    .filter((comment) => !isHandled(comment.id, repliedIds, threadIds))
    .map(carriedFindingFromComment)
    .filter((finding): finding is Finding => finding !== undefined);

  const reused = new Set<number>();
  const resolvedThisRun = new Set<string>();
  const reusedThreads = new Set<string>();
  let resolvedCount = 0;
  let repliedCount = 0;
  const newFindings = comments.map((comment) => findingFromNewComment(comment));

  for (const previousComment of stale) {
    const thread = threadIds.get(previousComment.id);
    const previousFinding = carriedFindingFromComment(previousComment);
    let matchedIndex = -1;
    if (previousFinding) {
      matchedIndex = newFindings.findIndex(
        (nextFinding, index) =>
          nextFinding !== undefined &&
          !reused.has(index) &&
          findingsMatch(previousFinding, nextFinding),
      );
    }
    if (matchedIndex >= 0) {
      // Reuse the existing comment only while its thread is still open; a
      // resolved or replied thread gets a fresh comment so the regression is
      // visible again without disturbing a human's resolution.
      if (!thread?.isResolved && !thread?.replied && !repliedIds.has(previousComment.id)) {
        reused.add(matchedIndex);
        if (thread) {
          reusedThreads.add(thread.id);
        }
      }
      continue;
    }
    if (
      thread?.isResolved ||
      thread?.replied ||
      repliedIds.has(previousComment.id) ||
      (thread && (resolvedThisRun.has(thread.id) || reusedThreads.has(thread.id)))
    ) {
      // Already handled on a previous run (or by a sibling comment sharing
      // this thread); leave it alone.
      continue;
    }
    const status = await handleStaleComment(
      octokit,
      owner,
      repo,
      pullNumber,
      previousComment,
      thread?.id,
    );
    if (status === 'resolved') {
      if (thread) {
        resolvedThisRun.add(thread.id);
      }
      resolvedCount += 1;
    } else if (status === 'replied') {
      repliedCount += 1;
    }
  }

  let posted = 0;
  for (let index = 0; index < comments.length; index += 1) {
    if (reused.has(index)) {
      continue;
    }
    const comment = comments[index];
    if (!comment) {
      continue;
    }
    const payload: Parameters<typeof octokit.rest.pulls.createReviewComment>[0] = {
      owner,
      repo,
      pull_number: pullNumber,
      commit_id: headSha,
      path: comment.path,
      line: comment.line,
      side: comment.side,
      body: comment.body,
    };
    if (comment.start_line !== undefined) {
      payload.start_line = comment.start_line;
      payload.start_side = comment.start_side ?? 'RIGHT';
    }
    await octokit.rest.pulls.createReviewComment(payload);
    posted += 1;
  }

  info(
    `Posted ${posted} inline comment(s), reused ${reused.size} still-valid comment(s), kept ${kept.length} earlier comment(s), resolved ${resolvedCount} previous finding(s), replied to ${repliedCount} without resolving.`,
  );
  return { posted, carriedFindings, resolvedCount, repliedCount };
}

/**
 * Findings reconstructed from the inline comments this action left on the pull
 * request that are still standing - used when a run posts nothing new (or
 * skips re-reviewing a file) so `findings_json` and the `fail_on` gate still
 * account for findings from earlier runs.
 */
export async function fetchCarriedInlineFindings(
  octokit: ReturnType<typeof getOctokit>,
  pullNumber: number,
  marker: string,
): Promise<Finding[]> {
  const { owner, repo } = ownerRepo();
  const login = await authenticatedLogin(octokit);

  try {
    const comments = await octokit.paginate(octokit.rest.pulls.listReviewComments, {
      owner,
      repo,
      pull_number: pullNumber,
      per_page: 100,
    });

    const mine = comments.filter(
      (comment) =>
        comment.body?.includes(marker) && (login === undefined || comment.user?.login === login),
    );

    const repliedIds = repliedIdsFor(comments, login);
    const threadIds = mine.length > 0
      ? await threadIdsForComments(octokit, owner, repo, pullNumber, login)
      : new Map<number, ThreadInfo>();

    return mine
      .filter((comment) => !isHandled(comment.id, repliedIds, threadIds))
      .map(carriedFindingFromComment)
      .filter((finding): finding is Finding => finding !== undefined);
  } catch (error) {
    warning(`Could not list previous inline comments: ${(error as Error).message}`);
    return [];
  }
}
/**
 * Maps model findings onto files and lines that GitHub actually accepts a
 * review comment on. Findings that cannot be anchored are returned separately
 * so they can still be shown in the summary.
 */
export function anchorFindings(
  findings: Finding[],
  diffs: FileDiff[],
): { anchored: Array<Finding & { diff: FileDiff }>; unanchored: Finding[] } {
  const byPath = new Map<string, FileDiff>();
  for (const diff of diffs) {
    byPath.set(diff.path, diff);
  }

  const anchored: Array<Finding & { diff: FileDiff }> = [];
  const unanchored: Finding[] = [];

  for (const finding of findings) {
    const normalized = finding.path.replace(/^[ab]\//, '');
    const diff = byPath.get(normalized) ?? byPath.get(finding.path);

    if (!diff) {
      unanchored.push(finding);
      continue;
    }

    if (diff.commentableLines.includes(finding.line)) {
      anchored.push({ ...finding, path: diff.path, diff });
      continue;
    }

    // Snap to the closest commentable line in the same file.
    const nearest = diff.commentableLines.reduce<number | undefined>((best, candidate) => {
      const distance = Math.abs(candidate - finding.line);
      if (best === undefined || distance < Math.abs(best - finding.line)) {
        return candidate;
      }
      return best;
    }, undefined);

    if (nearest !== undefined && Math.abs(nearest - finding.line) <= 5) {
      anchored.push({ ...finding, path: diff.path, line: nearest, end_line: undefined, diff });
      continue;
    }

    unanchored.push(finding);
  }

  return { anchored, unanchored };
}

/** A single finding rendered as a check-run annotation. */
export interface CheckAnnotation {
  path: string;
  start_line: number;
  end_line: number;
  annotation_level: AnnotationLevel;
  title: string;
  message: string;
}

/** GitHub caps check-run annotations at 50 per request; more are appended via update. */
const MAX_ANNOTATIONS_PER_REQUEST = 50;

/**
 * Creates a check run on `headSha` carrying the findings as annotations, with
 * the given conclusion. Annotations are sent in batches of 50: the first batch
 * is created with the run, and each later batch is appended with an update.
 */
export async function createCheckRun(
  octokit: ReturnType<typeof getOctokit>,
  headSha: string,
  name: string,
  title: string,
  summary: string,
  annotations: CheckAnnotation[],
  conclusion: 'success' | 'failure' | 'neutral',
): Promise<void> {
  const { owner, repo } = ownerRepo();

  const { data } = await octokit.rest.checks.create({
    owner,
    repo,
    name,
    head_sha: headSha,
    status: 'completed',
    conclusion,
    output: {
      title,
      summary,
      annotations: annotations.slice(0, MAX_ANNOTATIONS_PER_REQUEST),
    },
  });

  for (
    let index = MAX_ANNOTATIONS_PER_REQUEST;
    index < annotations.length;
    index += MAX_ANNOTATIONS_PER_REQUEST
  ) {
    try {
      await octokit.rest.checks.update({
        owner,
        repo,
        check_run_id: data.id,
        output: {
          title,
          summary,
          annotations: annotations.slice(index, index + MAX_ANNOTATIONS_PER_REQUEST),
        },
      });
    } catch (error) {
      throw new Error(
        `Failed to append annotation batch at index ${index} (${index} of ${annotations.length} posted): ${(error as Error).message}`,
      );
    }
  }
}
