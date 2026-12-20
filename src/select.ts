import { info, warning } from '@actions/core';

import { matchesAnyGlob } from './diff';
import { FileDiff, SkippedFile } from './types';

export interface SelectionResult {
  selected: FileDiff[];
  skipped: SkippedFile[];
}

/**
 * Picks the files worth sending to the model: not deleted, not excluded by
 * pattern, and not missing a patch (GitHub omits patches for very large
 * diffs, and there is nothing to review in those files). Also returns the
 * skipped files and reasons so the review summary can show its blind spots.
 */
export function selectFilesWithReasons(
  diffs: FileDiff[],
  excludePaths: string[],
  maxFiles: number,
  log: (message: string) => void = info,
): SelectionResult {
  const selected: FileDiff[] = [];
  const skipped: SkippedFile[] = [];

  for (const diff of diffs) {
    if (diff.status === 'removed') {
      log(`Skipping deleted path: ${diff.path}`);
      skipped.push({ path: diff.path, reason: 'deleted file' });
      continue;
    }
    if (excludePaths.length > 0 && matchesAnyGlob(diff.path, excludePaths)) {
      log(`Skipping excluded path: ${diff.path}`);
      skipped.push({ path: diff.path, reason: 'excluded by pattern' });
      continue;
    }
    if (diff.truncated) {
      log(`Skipping ${diff.path}: GitHub did not return a patch for it.`);
      skipped.push({ path: diff.path, reason: 'missing patch' });
      continue;
    }
    if (diff.commentableLines.length === 0) {
      log(`Skipping ${diff.path}: no reviewable lines in the diff.`);
      skipped.push({ path: diff.path, reason: 'zero reviewable lines' });
      continue;
    }
    selected.push(diff);
  }

  // Sort by change size (descending) so the cap keeps the most substantial
  // files rather than whatever order GitHub returned them in. Path is the
  // tiebreaker so equal-sized files keep a deterministic order.
  selected.sort(
    (left, right) =>
      right.additions + right.deletions - (left.additions + left.deletions) ||
      left.path.localeCompare(right.path),
  );

  if (selected.length > maxFiles) {
    warning(
      `Reviewing the ${maxFiles} largest of ${selected.length} changed files (input "max_files").`,
    );
    for (const diff of selected.slice(maxFiles)) {
      log(`Skipping ${diff.path}: over max_files (input "max_files").`);
      skipped.push({ path: diff.path, reason: 'over max_files' });
    }
    return { selected: selected.slice(0, maxFiles), skipped };
  }

  return { selected, skipped };
}

