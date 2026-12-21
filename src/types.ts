export type Severity = 'blocker' | 'critical' | 'major' | 'minor' | 'nit';

export const SEVERITIES: Severity[] = ['nit', 'minor', 'major', 'critical', 'blocker'];

export function isSeverity(value: string): value is Severity {
  return (SEVERITIES as string[]).includes(value);
}

/** Returns true when `severity` is at least as serious as `threshold`. */
export function meetsThreshold(severity: Severity, threshold: Severity): boolean {
  return SEVERITIES.indexOf(severity) >= SEVERITIES.indexOf(threshold);
}

/** Where findings are posted: inline comments, a check run, or both. */
export type OutputMode = 'comments' | 'check' | 'both';

/** The GitHub check-run annotation level. */
export type AnnotationLevel = 'notice' | 'warning' | 'failure';

/** Maps a finding severity onto the check-run annotation level. */
export function annotationLevelFor(severity: Severity): AnnotationLevel {
  if (severity === 'blocker' || severity === 'critical') {
    return 'failure';
  }
  if (severity === 'major' || severity === 'minor') {
    return 'warning';
  }
  return 'notice';
}

export interface Finding {
  /** Repository-relative path of the file the finding applies to. */
  path: string;
  /** Line number in the new revision of the file. */
  line: number;
  /** Optional last line of a multi-line range. */
  end_line?: number;
  severity: Severity;
  title: string;
  body: string;
  /** Optional replacement code, rendered as a GitHub suggestion block. */
  suggestion?: string;
}

export interface TokenUsage {
  promptTokens: number;
  completionTokens: number;
  totalTokens: number;
}

export type DiffLineKind = 'add' | 'del' | 'ctx' | 'hunk';

export interface DiffLine {
  kind: DiffLineKind;
  content: string;
  /** Line number in the new revision of the file. */
  newLine?: number;
  /** Line number in the previous revision of the file. */
  oldLine?: number;
  /** Present on `hunk` lines: the raw `@@ -a,b +c,d @@` header. */
  hunkHeader?: string;
}

export interface FileDiff {
  path: string;
  previousPath?: string;
  status: string;
  additions: number;
  deletions: number;
  /** Raw unified diff from the GitHub API. Undefined when GitHub truncates it. */
  patch?: string;
  lines: DiffLine[];
  /** New-file line numbers that GitHub accepts review comments on. */
  commentableLines: number[];
  /** True when GitHub omitted the patch because the diff is too large. */
  truncated: boolean;
}

/** A file from the repository under review, included in the prompt as context. */
export interface RepoContextFile {
  path: string;
  content: string;
}

export type SkipReason =
  | 'missing patch'
  | 'excluded by pattern'
  | 'over max_files'
  | 'budget exhausted'
  | 'zero reviewable lines'
  | 'deleted file';

/** A changed file that was not sent to the model, with the reason why. */
export interface SkippedFile {
  path: string;
  reason: SkipReason;
}

export interface PullRequestContext {
  number: number;
  headSha: string;
  /** Commit the PR branch is based on, when the event/API provides it. */
  baseSha?: string;
  title: string;
  body: string;
  author: string;
  baseRef: string;
  headRef: string;
  draft: boolean;
}
