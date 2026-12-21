import { debug, info, setFailed, setOutput, summary as coreSummary, warning } from '@actions/core';
import { getOctokit } from '@actions/github';

import { Config, loadConfig } from './config';
import { chunkDiffs, oversizedDiffPaths, renderDiff, truncate } from './diff';
import {
  anchorFindings,
  CheckAnnotation,
  compareCommitsSince,
  createCheckRun,
  fetchCarriedInlineFindings,
  fetchChangedFiles,
  fetchContextFiles,
  fetchMergeBase,
  fetchPreviousReviewMarker,
  getPullRequestContext,
  replaceInlineComments,
  upsertSummaryComment,
} from './github';
import { ChatMessage, ChatResult, chatCompletion, OllamaClientOptions } from './ollama';
import { parseKeptIndices, parseReview } from './parse';
import { buildUserPrompt, buildVerifyPrompt, systemPromptFor, VERIFY_SYSTEM_PROMPT } from './prompt';
import { MARKER_INLINE, MARKER_SUMMARY, prepareUnanchoredFindings, renderFindingBody, renderSummaryBody, replaceSummaryMarkerMergeBase, sanitizeModelText, unlistedSkippedCount } from './render';
import { selectFilesWithReasons } from './select';
import { annotationLevelFor, Finding, meetsThreshold, SEVERITIES, Severity, SkippedFile, SkipReason, TokenUsage } from './types';

export type Octokit = ReturnType<typeof getOctokit>;

export interface Deps {
  loadConfig: () => Config;
  getOctokit: (token: string) => Octokit;
  chat: (options: OllamaClientOptions, messages: ChatMessage[]) => Promise<ChatResult>;
  info: (message: string) => void;
  warning: (message: string) => void;
  debug: (message: string) => void;
  setOutput: (name: string, value: unknown) => void;
  setFailed: (message: string) => void;
  writeSummary: (body: string) => Promise<void>;
}

export const defaultDeps: Deps = {
  loadConfig,
  getOctokit: (token) => getOctokit(token),
  chat: (options, messages) => chatCompletion(options, messages),
  info,
  warning,
  debug,
  setOutput,
  setFailed,
  writeSummary: async (body) => {
    await coreSummary.addRaw(body).write();
  },
};

function addChangedPaths(
  changedPaths: Set<string>,
  files: Array<{ filename: string; previous_filename?: string }>,
): void {
  for (const file of files) {
    changedPaths.add(file.filename);
    if (file.previous_filename) {
      changedPaths.add(file.previous_filename);
    }
  }
}

type FailSource = 'anchored' | 'unanchored' | 'carried';

interface FailCandidate {
  severity: Severity;
  source: FailSource;
}

function failCandidates(severities: Severity[], source: FailSource): FailCandidate[] {
  return severities.map((severity) => ({ severity, source }));
}

function worstCandidate(
  candidates: FailCandidate[],
): { severity: Severity; sources: FailSource[] } | undefined {
  let worst: Severity | undefined;
  const sources = new Set<FailSource>();
  for (const candidate of candidates) {
    if (!worst || SEVERITIES.indexOf(candidate.severity) > SEVERITIES.indexOf(worst)) {
      worst = candidate.severity;
      sources.clear();
      sources.add(candidate.source);
    } else if (candidate.severity === worst) {
      sources.add(candidate.source);
    }
  }
  return worst ? { severity: worst, sources: [...sources] } : undefined;
}

function describeFailSources(sources: FailSource[]): string {
  if (sources.length === 1) {
    switch (sources[0]) {
      case 'anchored':
        return 'an anchored finding';
      case 'unanchored':
        return 'an unanchored finding';
      case 'carried':
        return 'a carried-over inline finding';
    }
  }
  const labels: Record<FailSource, string> = {
    anchored: 'anchored',
    unanchored: 'unanchored',
    carried: 'carried-over inline',
  };
  const sourceLabels = sources.map((source) => labels[source]);
  return `${sourceLabels.slice(0, -1).join(', ')} and ${
    sourceLabels[sourceLabels.length - 1]
  } findings`;
}

const MAX_FINDINGS_JSON_BYTES = 100_000;

interface JsonFinding {
  path: string;
  line: number;
  end_line?: number;
  severity: Severity;
  title: string;
  body: string;
}

function toJsonFinding(finding: Finding): JsonFinding {
  return {
    path: sanitizeModelText(finding.path),
    line: finding.line,
    ...(finding.end_line !== undefined ? { end_line: finding.end_line } : {}),
    severity: finding.severity,
    title: sanitizeModelText(finding.title),
    body: sanitizeModelText(finding.body),
  };
}

function truncateFindingToFit(entry: JsonFinding, maxBytes: number): JsonFinding | undefined {
  const encodedBytes = (candidate: JsonFinding): number =>
    Buffer.byteLength(JSON.stringify(candidate), 'utf8');
  if (encodedBytes(entry) <= maxBytes) {
    return entry;
  }
  const withoutBody: JsonFinding = { ...entry, body: '' };
  if (encodedBytes(withoutBody) > maxBytes) {
    return undefined;
  }
  let low = 0;
  let high = entry.body.length;
  let bestBody = '';
  while (low <= high) {
    const middle = Math.floor((low + high) / 2);
    const candidate: JsonFinding = { ...withoutBody, body: entry.body.slice(0, middle) };
    if (encodedBytes(candidate) <= maxBytes) {
      bestBody = candidate.body;
      low = middle + 1;
    } else {
      high = middle - 1;
    }
  }
  let end = bestBody.length;
  while (end < entry.body.length) {
    const code = entry.body.charCodeAt(end);
    const next = entry.body.charCodeAt(end + 1);
    const isPair =
      code >= 0xd800 &&
      code <= 0xdbff &&
      next >= 0xdc00 &&
      next <= 0xdfff;
    const step = isPair ? 2 : 1;
    const candidate: JsonFinding = {
      ...withoutBody,
      body: entry.body.slice(0, end + step),
    };
    if (encodedBytes(candidate) > maxBytes) {
      break;
    }
    end += step;
  }
  return { ...withoutBody, body: entry.body.slice(0, end) };
}

function serializeFindingsJson(
  findings: Finding[],
  warn: (message: string) => void,
): string {
  const entries = findings.map(toJsonFinding);
  const encodedBytes = (candidate: JsonFinding): number =>
    Buffer.byteLength(JSON.stringify(candidate), 'utf8');
  const maxEntryBytes = MAX_FINDINGS_JSON_BYTES - 2;
  const sizes = new Map(entries.map((entry) => [entry, encodedBytes(entry)]));
  let total = 2;
  for (const entry of entries) {
    total += sizes.get(entry) ?? 0;
  }
  if (entries.length > 1) {
    total += entries.length - 1;
  }
  if (total <= MAX_FINDINGS_JSON_BYTES) {
    return JSON.stringify(entries);
  }

  warn(
    `findings_json exceeded the ${MAX_FINDINGS_JSON_BYTES}-byte output limit; trimming findings to fit (dropping entries that cannot fit without a body and lowest-severity entries first, truncating a single oversized body if needed).`,
  );
  const candidates = entries.filter(
    (entry) => encodedBytes({ ...entry, body: '' }) <= maxEntryBytes,
  );
  if (candidates.length === 0) {
    return '[]';
  }
  let candidateTotal = 2;
  for (const entry of candidates) {
    candidateTotal += sizes.get(entry) ?? 0;
  }
  if (candidates.length > 1) {
    candidateTotal += candidates.length - 1;
  }
  if (candidateTotal <= MAX_FINDINGS_JSON_BYTES) {
    return JSON.stringify(candidates);
  }

  const indexByEntry = new Map(entries.map((entry, index) => [entry, index]));
  const removalOrder = [...candidates].sort(
    (left, right) =>
      SEVERITIES.indexOf(left.severity) - SEVERITIES.indexOf(right.severity) ||
      (indexByEntry.get(right) ?? 0) - (indexByEntry.get(left) ?? 0),
  );
  const kept = new Set(candidates);
  for (const candidate of removalOrder) {
    if (candidateTotal <= MAX_FINDINGS_JSON_BYTES || kept.size <= 1) {
      break;
    }
    kept.delete(candidate);
    candidateTotal -= (sizes.get(candidate) ?? 0) + 1;
  }
  if (candidateTotal <= MAX_FINDINGS_JSON_BYTES) {
    return JSON.stringify(entries.filter((entry) => kept.has(entry)));
  }
  const remaining = candidates.find((entry) => kept.has(entry));
  const truncated = remaining
    ? truncateFindingToFit(remaining, maxEntryBytes)
    : undefined;
  return truncated ? JSON.stringify([truncated]) : '[]';
}

/** Truncates text to at most `maxBytes` UTF-8 bytes without splitting a code point. */
function clipBytes(text: string, maxBytes: number): string {
  let result = '';
  let bytes = 0;
  for (const char of text) {
    bytes += Buffer.byteLength(char, 'utf8');
    if (bytes > maxBytes) {
      break;
    }
    result += char;
  }
  return result;
}

/** Appends an "Other observations" list of findings to a check-run summary. */
function appendFindings(text: string, findings: Finding[]): string {
  if (findings.length === 0) {
    return text;
  }
  const items = findings.map(
    (finding) =>
      `- **\`${finding.severity}\`** ${sanitizeModelText(finding.title)} - \`${sanitizeModelText(finding.path)}\` (line ${finding.line})`,
  );
  return `${text}\n\n### Other observations\n${items.join('\n')}`;
}

export async function run(deps: Deps = defaultDeps): Promise<void> {
  const config = deps.loadConfig();
  const octokit = deps.getOctokit(config.token);

  const gateOutcome = (
    candidates: FailCandidate[],
  ): { failed: boolean; worst: ReturnType<typeof worstCandidate> } => {
    const worst = worstCandidate(candidates);
    const failed =
      worst !== undefined && config.failOn !== 'none' && meetsThreshold(worst.severity, config.failOn);
    return { failed, worst };
  };

  const applyFailGate = (candidates: FailCandidate[]): boolean => {
    const { failed, worst } = gateOutcome(candidates);
    deps.setOutput('failed', failed ? 'true' : 'false');
    if (failed && worst) {
      deps.setFailed(
        `The review found a ${worst.severity} severity issue (fail_on=${config.failOn}) in ${describeFailSources(
          worst.sources,
        )}.`,
      );
    }
    return failed;
  };

  const setNeutralOutputs = (): void => {
    deps.setOutput('summary', '');
    deps.setOutput('findings_count', 0);
    deps.setOutput('comment_id', '');
    deps.setOutput('budget_exhausted', 'false');
    deps.setOutput('findings_json', '[]');
  };

  const pullRequest = await getPullRequestContext(octokit);
  deps.info(`PR #${pullRequest.number}: ${pullRequest.title}`);

  let previous: Awaited<ReturnType<typeof fetchPreviousReviewMarker>>;
  let previousLoaded = false;
  let previousError: Error | undefined;
  const loadPrevious = async (): Promise<void> => {
    if (previousLoaded) {
      return;
    }
    previousLoaded = true;
    try {
      previous = await fetchPreviousReviewMarker(octokit, pullRequest.number, MARKER_SUMMARY);
    } catch (error) {
      previousError = error as Error;
    }
  };

  const applyCarriedGate = async (): Promise<{ failed: boolean; findings: Finding[] }> => {
    await loadPrevious();
    if (previousError && config.failOn !== 'none') {
      deps.setOutput('failed', 'true');
      deps.setFailed(
        `Could not read persisted review findings (${previousError.message}); fail_on=${config.failOn} cannot be evaluated safely.`,
      );
      return { failed: true, findings: [] };
    }
    if (previousError) {
      deps.info(
        `Persisted unanchored findings could not be read (${previousError.message}); they are not counted toward fail_on.`,
      );
    }
    const carriedFindings = await fetchCarriedInlineFindings(
      octokit,
      pullRequest.number,
      MARKER_INLINE,
    );
    const unanchoredFindings = previous?.unanchoredFindings ?? [];
    deps.setOutput(
      'findings_json',
      serializeFindingsJson(
        [...unanchoredFindings, ...carriedFindings],
        (message) => deps.warning(message),
      ),
    );
    const carried = failCandidates(
      carriedFindings.map((finding) => finding.severity),
      'carried',
    );
    const unanchoredCandidates =
      config.failOnUnanchored && previous?.unanchoredFindings
        ? failCandidates(
            previous.unanchoredFindings.map((finding) => finding.severity),
            'unanchored',
          )
        : [];
    const failed = applyFailGate([...carried, ...unanchoredCandidates]);
    return { failed, findings: [...carriedFindings, ...unanchoredFindings] };
  };

  // Early-exit paths post a check run so a required `ollama-review` status
  // check is satisfied rather than left pending forever.
  const postCheckRun = async (
    summary: string,
    annotations: CheckAnnotation[],
    conclusion: 'success' | 'failure' | 'neutral',
  ): Promise<void> => {
    if (config.output !== 'comments' && config.postReview) {
      try {
        await createCheckRun(
          octokit,
          pullRequest.headSha,
          'ollama-review',
          'Ollama Review',
          clipBytes(summary, 65536),
          annotations,
          conclusion,
        );
      } catch (error) {
        const message = `Failed to create the check run: ${(error as Error).message}`;
        if (config.output === 'check') {
          deps.setFailed(message);
        } else {
          deps.warning(message);
        }
      }
    }
  };

  const postEarlyExitCheckRun = (
    summary: string,
    failed: boolean,
    findings: Finding[],
  ): Promise<void> =>
    postCheckRun(appendFindings(summary, findings), [], failed ? 'failure' : 'neutral');

  if (pullRequest.draft && !config.reviewDrafts) {
    deps.info(
      'Pull request is a draft and review_drafts is false - skipping the review.',
    );
    setNeutralOutputs();
    deps.setOutput('summary', 'Skipped: pull request is a draft (review_drafts is false).');
    const outcome = await applyCarriedGate();
    await postEarlyExitCheckRun('Skipped: pull request is a draft (review_drafts is false).', outcome.failed, outcome.findings);
    return;
  }

  deps.info(`Reviewing pull request with model "${config.model}" via ${config.host}.`);

  const files = await fetchChangedFiles(octokit, pullRequest.number);
  if (files.length === 0) {
    deps.info('No changed files to review.');
    setNeutralOutputs();
    const outcome = await applyCarriedGate();
    await postEarlyExitCheckRun('No changed files to review.', outcome.failed, outcome.findings);
    return;
  }

  const selection = selectFilesWithReasons(files, config.excludePaths, config.maxFiles, deps.info, deps.warning);
  const selected = selection.selected;
  const skippedFiles: SkippedFile[] = [...selection.skipped];
  if (selected.length === 0) {
    deps.info('Nothing to review after filtering.');
    setNeutralOutputs();
    const outcome = await applyCarriedGate();
    await postEarlyExitCheckRun('Nothing to review after filtering.', outcome.failed, outcome.findings);
    return;
  }

  // Narrow to the files that changed since the last review, so a synchronize
  // event does not re-review (and re-bill) the whole pull request. Findings
  // for the skipped files are already posted on the pull request, so nothing
  // is lost by not re-sending them to the model.
  const shortSha = (sha: string): string => sha.slice(0, 7);
  let reviewed = selected;
  let incrementalSince: string | undefined;
  let currentMergeBase: string | undefined;
  let mergeBaseError: string | undefined;
  const base = pullRequest.baseRef || pullRequest.baseSha || '';
  try {
    currentMergeBase = await fetchMergeBase(octokit, base, pullRequest.headSha);
  } catch (error) {
    mergeBaseError = (error as Error).message;
  }

  // Check-only output has no inline comments to carry findings from, so it
  // must always review the full diff rather than narrow incrementally.
  if (config.incremental && config.output !== 'check') {
    await loadPrevious();
    if (previousError) {
      throw previousError;
    }
    if (!previous) {
      deps.info('No previous review found for this pull request - doing a full review.');
    } else if (!previous.headSha || !previous.mergeBaseSha) {
      const field = !previous.headSha ? 'head SHA' : 'merge base';
      deps.info(
        `The previous review marker is missing its ${field} (no ${field} was recorded - either an older version of the action or a failed lookup); falling back to a full review.`,
      );
    } else if (!currentMergeBase) {
      deps.info(
        `Could not determine the merge base for this pull request${
          mergeBaseError ? ` (${mergeBaseError})` : ''
        }; falling back to a full review.`,
      );
    } else {
      const mergeBaseMoved = previous.mergeBaseSha !== currentMergeBase;
      const headChanged = previous.headSha !== pullRequest.headSha;
      let canNarrow = true;
      const changedPaths = new Set<string>();

      if (!mergeBaseMoved && !headChanged) {
        deps.info(
          `The head commit has not changed since the last review (${shortSha(previous.headSha)}); nothing to do.`,
        );
        setNeutralOutputs();
        const outcome = await applyCarriedGate();
        await postEarlyExitCheckRun('No new commits since the last review.', outcome.failed, outcome.findings);
        return;
      }

      const tryCompare = async (
        from: string,
        to: string,
        describe: string,
      ): Promise<Awaited<ReturnType<typeof compareCommitsSince>> | undefined> => {
        try {
          return await compareCommitsSince(octokit, from, to);
        } catch (error) {
          deps.info(
            `Could not compare ${describe} ${shortSha(from)} with ${shortSha(
              to,
            )} (${(error as Error).message}); falling back to a full review.`,
          );
          return undefined;
        }
      };

      if (mergeBaseMoved) {
        const baseCompare = await tryCompare(
          previous.mergeBaseSha,
          currentMergeBase,
          'the previous merge base',
        );
        if (!baseCompare || !baseCompare.canIncrement) {
          if (baseCompare) {
            deps.info(
              baseCompare.reason === 'truncated'
                ? `The comparison between merge bases lists ${baseCompare.files.length} or more files and may be incomplete; falling back to a full review.`
                : `The base branch moved since the last review (merge base ${shortSha(
                    previous.mergeBaseSha,
                  )} is not an ancestor of ${shortSha(
                    currentMergeBase,
                  )}; the base was force-pushed, rebased or the pull request was retargeted); falling back to a full review.`,
            );
          }
          canNarrow = false;
        } else {
          addChangedPaths(changedPaths, baseCompare.files);
        }
      }

      if (canNarrow && headChanged) {
        const compare = await tryCompare(
          previous.headSha,
          pullRequest.headSha,
          'the previous review head',
        );
        if (!compare || !compare.canIncrement) {
          if (compare) {
            deps.info(
              compare.reason === 'truncated'
                ? `The comparison lists ${compare.files.length} or more files and may be incomplete; falling back to a full review.`
                : `The branch history was rewritten since ${shortSha(previous.headSha)} (force-push or rebase); falling back to a full review.`,
            );
          }
          canNarrow = false;
        } else {
          addChangedPaths(changedPaths, compare.files);
        }
      }

      if (canNarrow) {
        const narrowed = selected.filter(
          (diff) =>
            changedPaths.has(diff.path) ||
            (diff.previousPath !== undefined && changedPaths.has(diff.previousPath)),
        );
        if (narrowed.length === 0) {
          deps.info(
            `No reviewed files changed since the last review (${shortSha(previous.headSha)}); leaving the existing review in place.`,
          );
          setNeutralOutputs();
          const outcome = await applyCarriedGate();
          if (mergeBaseMoved && config.postReview) {
            await upsertSummaryComment(
              octokit,
              pullRequest.number,
              replaceSummaryMarkerMergeBase(previous.body, currentMergeBase),
              MARKER_SUMMARY,
            );
          }
          await postEarlyExitCheckRun('No reviewed files changed since the last review.', outcome.failed, outcome.findings);
          return;
        }
        incrementalSince = headChanged ? previous.headSha : previous.mergeBaseSha;
        deps.info(
          `Incremental review: re-reviewing ${narrowed.length} of ${selected.length} file(s) that changed since ${shortSha(incrementalSince)}.`,
        );
        reviewed = narrowed;
      }
    }
  }

  let contextFiles: Awaited<ReturnType<typeof fetchContextFiles>> = [];
  if (config.contextFiles.length > 0) {
    try {
      // Guidance comes from the base commit: a pull request must not be able to
      // steer its own review by editing guidance in the same diff. The PR's own
      // edits to those files are still visible to the model through the diff.
      contextFiles = await fetchContextFiles(
        octokit,
        config.contextFiles,
        pullRequest.baseSha || pullRequest.baseRef,
        config.contextMaxChars,
      );
    } catch (error) {
      deps.warning(`Could not read repository context files: ${(error as Error).message}`);
    }
    if (contextFiles.length > 0) {
      deps.info(
        `Including ${contextFiles.length} context file(s): ${contextFiles.map((f) => f.path).join(', ')}`,
      );
    }
  }


  const systemPrompt = systemPromptFor(config.profile);

  const { chunks } = chunkDiffs(reviewed, config.maxDiffChars);
  const oversizedSelectedPaths = oversizedDiffPaths(selected, config.maxDiffChars);
  for (const path of oversizedSelectedPaths) {
    deps.info(`${path} exceeds max_diff_chars; only part of it fit the review budget.`);
  }
  deps.info(`Reviewing ${reviewed.length} file(s) in ${chunks.length} request(s).`);

  const summaries: string[] = [];
  const findings: Finding[] = [];
  const totalUsage: TokenUsage = { promptTokens: 0, completionTokens: 0, totalTokens: 0 };
  let sawUsage = false;
  let budgetTokens = 0;
  let budgetExhausted = false;
  let processedFileCount = 0;
  const processedPaths = new Set<string>();
  const budgetSkippedFiles: string[] = [];
  const recordUsage = (response: ChatResult, promptText: string): void => {
    if (response.usage) {
      totalUsage.promptTokens += response.usage.promptTokens;
      totalUsage.completionTokens += response.usage.completionTokens;
      totalUsage.totalTokens += response.usage.totalTokens;
      sawUsage = true;
      budgetTokens += response.usage.totalTokens;
    } else {
      budgetTokens += Math.ceil((promptText.length + response.content.length) / 4);
    }
  };

  for (const [index, chunk] of chunks.entries()) {
    if (config.maxTotalTokens !== undefined && budgetTokens >= config.maxTotalTokens) {
      const remainingChunks = chunks.slice(index);
      const remainingPaths = remainingChunks.flat().map((diff) => diff.path);
      budgetSkippedFiles.push(...remainingPaths);
      budgetExhausted = true;
      deps.warning(
        `Token budget exhausted (max_total_tokens=${config.maxTotalTokens}); skipping ${remainingChunks.length} remaining chunk(s) (${remainingPaths.length} file(s)): ${remainingPaths.join(', ')}.`,
      );
      break;
    }
    processedFileCount += chunk.length;
    for (const diff of chunk) {
      processedPaths.add(diff.path);
      if (diff.previousPath) {
        processedPaths.add(diff.previousPath);
      }
    }
    const diffText = truncate(renderDiff(chunk), config.maxDiffChars);
    const userPrompt = buildUserPrompt(
      pullRequest,
      diffText,
      config.extraPrompt,
      chunk.length,
      contextFiles,
    );

    const response = await deps.chat(
      {
        host: config.host,
        apiKey: config.apiKey,
        model: config.model,
        temperature: config.temperature,
        timeoutMs: config.ollamaTimeoutMs,
        ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
      },
      [
        { role: 'system', content: systemPrompt },
        { role: 'user', content: userPrompt },
      ],
    );

    recordUsage(response, `${systemPrompt}\n${userPrompt}`);

    try {
      const review = parseReview(response.content);
      summaries.push(review.summary);
      let chunkFindings = review.findings;
      if (config.verify && chunkFindings.length > 0) {
        const beforeVerify = chunkFindings.length;
        try {
          const verifyPrompt = buildVerifyPrompt(
            diffText,
            chunkFindings,
            contextFiles,
            config.extraPrompt,
          );
          const verifyResponse = await deps.chat(
            {
              host: config.host,
              apiKey: config.apiKey,
              model: config.model,
              temperature: 0,
              timeoutMs: config.ollamaTimeoutMs,
              ...(config.reasoningEffort ? { reasoningEffort: config.reasoningEffort } : {}),
            },
            [
              { role: 'system', content: VERIFY_SYSTEM_PROMPT },
              { role: 'user', content: verifyPrompt },
            ],
          );
          recordUsage(verifyResponse, `${VERIFY_SYSTEM_PROMPT}\n${verifyPrompt}`);
          const kept = new Set(
            parseKeptIndices(verifyResponse.content, chunkFindings.length),
          );
          chunkFindings = chunkFindings.filter((_, findingIndex) => kept.has(findingIndex + 1));
          deps.info(
            `Verify pass kept ${chunkFindings.length} of ${beforeVerify} finding(s) for chunk ${index + 1}.`,
          );
        } catch (error) {
          deps.warning(
            `Could not verify findings for chunk ${index + 1}: ${(error as Error).message}; keeping the original findings.`,
          );
        }
      }
      findings.push(...chunkFindings);
    } catch (error) {
      deps.warning(
        `Could not parse the model response for chunk ${index + 1}: ${(error as Error).message}`,
      );
      deps.debug(response.content);
    }
  }

  if (budgetExhausted) {
    deps.info(
      'The token budget skipped remaining chunks; the next run will fall back to a full review.',
    );
  }
  const budgetSkippedSet = new Set(budgetSkippedFiles);
  const skipPriority: Record<SkipReason, number> = {
    'budget exhausted': 0,
    'over max_files': 1,
    'missing patch': 2,
    'zero reviewable lines': 3,
    'deleted file': 4,
    'excluded by pattern': 5,
  };
  const finalSkippedFiles: SkippedFile[] = [
    ...skippedFiles,
    ...oversizedSelectedPaths
      .filter((path) => !budgetSkippedSet.has(path))
      .map((path) => ({ path, reason: 'budget exhausted' as const })),
  ].sort((left, right) => skipPriority[left.reason] - skipPriority[right.reason]);
  const unlisted = unlistedSkippedCount(finalSkippedFiles);
  if (unlisted > 0) {
    deps.info(`${unlisted} skipped file(s) are not listed in the summary (see the job log).`);
  }

  const summary =
    summaries.join('\n\n') || 'The model did not return a summary for this pull request.';
  const { anchored, unanchored } = anchorFindings(findings, reviewed);

  // Paths whose previous inline comments are replaced with this run's findings:
  // exactly the files that were re-reviewed (plus their old names on renames).
  const reReviewedPaths = incrementalSince || budgetExhausted ? processedPaths : undefined;
  const carriedUnanchored =
    reReviewedPaths && previous?.unanchoredFindings
      ? previous.unanchoredFindings.filter((finding) => !reReviewedPaths.has(finding.path))
      : [];
  const preparedUnanchored = prepareUnanchoredFindings([
    ...carriedUnanchored,
    ...unanchored,
  ]);
  if (preparedUnanchored.dropped > 0) {
    deps.info(
      `${preparedUnanchored.dropped} unanchored finding(s) exceeded the summary-marker budget and were not persisted for later runs.`,
    );
  }
  const allUnanchored = preparedUnanchored.findings;

  deps.info(`${anchored.length} anchored finding(s), ${allUnanchored.length} unanchored.`);

  const changedFilePaths = new Set<string>();
  const processedPathsForComments = new Set(processedPaths);
  for (const file of files) {
    if (file.status === 'removed') {
      continue;
    }
    changedFilePaths.add(file.path);
    if (file.previousPath) {
      changedFilePaths.add(file.previousPath);
      if (processedPaths.has(file.path)) {
        processedPathsForComments.add(file.previousPath);
      }
    }
  }

  const comments = anchored.map((finding) => {
    const comment: {
      path: string;
      line: number;
      start_line?: number;
      side: 'RIGHT';
      start_side?: 'RIGHT';
      body: string;
    } = {
      path: finding.path,
      line: finding.end_line ?? finding.line,
      side: 'RIGHT',
      body: renderFindingBody(finding),
    };
    if (finding.end_line && finding.end_line > finding.line) {
      comment.start_line = finding.line;
      comment.start_side = 'RIGHT';
    }
    return comment;
  });

  let summaryCommentId = '';
  // Severities of the findings that are kept on the pull request from earlier
  // runs (files not re-reviewed). The gate has to count those alongside this
  // run's findings, or a carried-over blocker would stop failing the check.
  let carriedFindings: Finding[] = [];
  let resolvedCount = 0;
  let repliedCount = 0;
  // Post inline comments only when the output mode asks for them; a check-only
  // run still reads carried findings from the existing comments for the gate.
  if (config.postReview && config.output !== 'check') {
    const result = await replaceInlineComments(
      octokit,
      pullRequest.number,
      comments,
      MARKER_INLINE,
      pullRequest.headSha,
      processedPathsForComments,
      changedFilePaths,
    );
    carriedFindings = result.carriedFindings;
    resolvedCount = result.resolvedCount;
    repliedCount = result.repliedCount;
  } else {
    const fetchedCarriedFindings = await fetchCarriedInlineFindings(
      octokit,
      pullRequest.number,
      MARKER_INLINE,
    );
    carriedFindings = fetchedCarriedFindings.filter(
      (finding) => !processedPathsForComments.has(finding.path),
    );
  }

  const gateCandidates: FailCandidate[] = [
    ...failCandidates(
      anchored.map((finding) => finding.severity),
      'anchored',
    ),
    ...(config.failOnUnanchored
      ? failCandidates(
          allUnanchored.map((finding) => finding.severity),
          'unanchored',
        )
      : []),
    ...failCandidates(carriedFindings.map((finding) => finding.severity), 'carried'),
  ];

  const body = renderSummaryBody(
    config.model,
    summary,
    anchored,
    allUnanchored,
    sawUsage ? totalUsage : undefined,
    {
      ...(budgetExhausted || config.output === 'check'
        ? {}
        : {
            headSha: pullRequest.headSha || undefined,
            mergeBaseSha: currentMergeBase,
          }),
      unanchoredFindings: allUnanchored,
      skippedFiles: finalSkippedFiles,
      budgetSkippedFiles,
      ...(incrementalSince && !budgetExhausted
        ? { incremental: { since: incrementalSince, files: processedFileCount } }
        : {}),
      ...(resolvedCount > 0 ? { resolvedCount } : {}),
      ...(repliedCount > 0 ? { repliedCount } : {}),
    },
  );

  if (config.postReview) {
    summaryCommentId = String(
      await upsertSummaryComment(octokit, pullRequest.number, body, MARKER_SUMMARY),
    );
  } else {
    deps.info('post_review is false - not posting to GitHub.');
    deps.info(body);
  }

  if (config.output !== 'comments' && config.postReview) {
    const checkAnnotations = anchored.map((finding) => {
      const title = Array.from(sanitizeModelText(finding.title)).slice(0, 255).join('');
      const body = sanitizeModelText(finding.body);
      return {
        path: finding.path,
        start_line: finding.line,
        // Single line only: multi-line annotation ranges have been rejected in
        // some Checks API versions, and a single line is safe everywhere.
        end_line: finding.line,
        annotation_level: annotationLevelFor(finding.severity),
        title,
        message: clipBytes(body || title, 65536),
      };
    });
    const gateFailed = gateOutcome(gateCandidates).failed;
    const conclusion: 'success' | 'failure' | 'neutral' = gateFailed
      ? 'failure'
      : budgetExhausted || config.failOn === 'none'
        ? 'neutral'
        : 'success';
    // Name unanchored and carried findings so a failure with no annotation is still explained.
    const checkSummary = appendFindings(sanitizeModelText(summary), [
      ...allUnanchored,
      ...carriedFindings,
    ]);
    await postCheckRun(checkSummary, checkAnnotations, conclusion);
  }

  try {
    await deps.writeSummary(body);
  } catch (error) {
    deps.warning(`Could not write the job summary: ${(error as Error).message}`);
  }

  deps.setOutput('summary', summary);
  deps.setOutput('findings_count', anchored.length);
  deps.setOutput('comment_id', summaryCommentId);
  deps.setOutput('budget_exhausted', budgetExhausted ? 'true' : 'false');
  deps.setOutput(
    'findings_json',
    serializeFindingsJson(
      [...anchored, ...allUnanchored, ...carriedFindings],
      (message) => deps.warning(message),
    ),
  );

  applyFailGate(gateCandidates);
}
