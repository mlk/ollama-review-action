import { Finding, isSeverity, Severity, TokenUsage } from './types';

export const MARKER_SUMMARY = '<!-- ollama-review-action:summary';
// Prefix shared by every marker this action writes into an inline review comment.
// Comments may carry attributes, e.g. `<!-- ollama-review-action:inline severity=major -->`.
export const MARKER_INLINE = '<!-- ollama-review-action:inline';

export function severityEmoji(severity: Severity): string {
  switch (severity) {
    case 'blocker':
      return '\u{1F534}';
    case 'critical':
      return '\u{1F7E0}';
    case 'major':
      return '\u{1F7E1}';
    case 'minor':
      return '\u{1F535}';
    default:
      return '\u{26AA}';
  }
}

/**
 * A GitHub suggestion block replaces the commented line range, so it is only
 * valid when the number of suggested lines matches that range exactly.
 */
export function isValidSuggestion(finding: Finding): boolean {
  if (!finding.suggestion) {
    return false;
  }
  const lines = finding.suggestion.replace(/\n$/, '').split('\n');
  const expected = finding.end_line ? finding.end_line - finding.line + 1 : 1;
  return lines.length === expected && lines.every((line) => line.trim() !== '');
}

export function renderFindingBody(finding: Finding): string {
  const parts: string[] = [];

  parts.push(`**${severityEmoji(finding.severity)} \`${finding.severity}\` - ${finding.title}**`);
  parts.push('');

  if (finding.body) {
    parts.push(finding.body);
    parts.push('');
  }

  if (finding.suggestion) {
    if (isValidSuggestion(finding)) {
      parts.push('```suggest');
      parts.push(finding.suggestion.replace(/\n$/, ''));
      parts.push('```');
    } else {
      parts.push('Suggested change:');
      parts.push('');
      parts.push('```');
      parts.push(finding.suggestion.replace(/\n$/, ''));
      parts.push('```');
    }
    parts.push('');
  }

  parts.push(`${MARKER_INLINE} severity=${finding.severity} -->`);

  return parts.join('\n').trimEnd();
}

const INLINE_SEVERITY_RE = /<!--\s*ollama-review-action:inline[^>]*?\bseverity=(blocker|critical|major|minor|nit)\b/;
// Fallback for comments posted before the marker carried the severity: the
// bolded header line is rendered as `**<emoji> \`severity\` - title**`.
const HEADER_SEVERITY_RE = /\*\*[^`\n]*`(blocker|critical|major|minor|nit)`/;

/**
 * Reads the severity out of an inline comment posted by this action. Returns
 * undefined when it cannot be determined - callers should treat unknown as
 * non-blocking rather than failing the gate on a comment they cannot parse.
 */
export function parseInlineSeverity(body: string): Severity | undefined {
  const marker = INLINE_SEVERITY_RE.exec(body);
  if (marker?.[1]) {
    return marker[1] as Severity;
  }
  const header = HEADER_SEVERITY_RE.exec(body);
  return header?.[1] as Severity | undefined;
}

const SUMMARY_MARKER_RE = new RegExp(`${MARKER_SUMMARY}[^>]*-->`);
const HEAD_SHA_FIELD_RE = /:sha=([^\s>:]{6,64})/i;
const MERGE_BASE_FIELD_RE = /:merge-base=([^\s>:]{6,64})/i;
const MERGE_BASE_REPLACE_RE = /:merge-base=[^\s>:]+/i;
const UNANCHORED_FIELD_RE = /:unanchored=([a-z,]+)/i;

export interface SummaryMarker {
  /** Head commit the previous review covered, if recorded. */
  headSha?: string;
  /** Merge base between the base branch and that head, if recorded. */
  mergeBaseSha?: string;
  /** Severities of unanchored findings from that review, if recorded. */
  unanchoredSeverities?: Severity[];
}

/** Parses the marker written by {@link renderSummaryBody}. */
export function parseSummaryMarker(body: string): SummaryMarker {
  const marker = SUMMARY_MARKER_RE.exec(body);
  if (!marker) {
    return {};
  }
  const headSha = HEAD_SHA_FIELD_RE.exec(marker[0])?.[1];
  const mergeBaseSha = MERGE_BASE_FIELD_RE.exec(marker[0])?.[1];
  const unanchoredRaw = UNANCHORED_FIELD_RE.exec(marker[0])?.[1];
  const unanchoredSeverities = unanchoredRaw
    ? [
        ...new Set(
          unanchoredRaw
            .split(',')
            .map((severity) => severity.toLowerCase())
            .filter((severity): severity is Severity => isSeverity(severity)),
        ),
      ]
    : undefined;
  return {
    ...(headSha ? { headSha } : {}),
    ...(mergeBaseSha ? { mergeBaseSha } : {}),
    ...(unanchoredSeverities && unanchoredSeverities.length > 0
      ? { unanchoredSeverities }
      : {}),
  };
}

/** Rewrites the merge-base field in a summary comment's marker, leaving everything else untouched. */
export function replaceSummaryMarkerMergeBase(body: string, mergeBaseSha: string): string {
  const marker = SUMMARY_MARKER_RE.exec(body);
  if (!marker) {
    return body;
  }
  const updated = MERGE_BASE_REPLACE_RE.test(marker[0])
    ? marker[0].replace(MERGE_BASE_REPLACE_RE, `:merge-base=${mergeBaseSha}`)
    : marker[0].replace(/\s*-->$/, `:merge-base=${mergeBaseSha} -->`);
  return body.slice(0, marker.index) + updated + body.slice(marker.index + marker[0].length);
}

export interface SummaryBodyOptions {
  /** Head commit this review covers. Recorded in the marker so the next run knows where to start from. */
  headSha?: string;
  /** Merge base of the comparison this review covers. Recorded so base rewrites/retargets are detected. */
  mergeBaseSha?: string;
  /** Severities of unanchored findings, recorded so early-return gates still see them. */
  unanchoredSeverities?: Severity[];
  /** Set when only some files were re-reviewed; adds a note explaining the scope. */
  incremental?: { since: string; files: number };
}

export function renderSummaryBody(
  model: string,
  summary: string,
  findings: Finding[],
  unanchored: Finding[],
  usage?: TokenUsage,
  options: SummaryBodyOptions = {},
): string {
  const lines: string[] = [];

  const marker = [
    `:model=${model}`,
    options.headSha ? `:sha=${options.headSha}` : '',
    options.mergeBaseSha ? `:merge-base=${options.mergeBaseSha}` : '',
    options.unanchoredSeverities && options.unanchoredSeverities.length > 0
      ? `:unanchored=${options.unanchoredSeverities.join(',')}`
      : '',
  ].join('');
  lines.push(`${MARKER_SUMMARY}${marker} -->`);
  lines.push('');
  lines.push('## Ollama review');
  lines.push('');
  lines.push(summary);
  lines.push('');

  if (options.incremental) {
    const { since, files } = options.incremental;
    lines.push(
      `_Incremental review: only the ${files} file${files === 1 ? '' : 's'} that changed since \`${since.slice(0, 7)}\` were re-reviewed; findings on unchanged files are from the previous review._`,
    );
    lines.push('');
  }

  if (unanchored.length > 0) {
    lines.push('### Other observations');
    lines.push('');
    for (const finding of unanchored) {
      lines.push(
        `- **\`${finding.severity}\`** ${finding.title} - \`${finding.path}\` (line ${finding.line})`,
      );
      if (finding.body) {
        lines.push(`  ${finding.body.replace(/\n+/g, ' ')}`);
      }
    }
    lines.push('');
  }

  const format = (value: number): string => value.toLocaleString('en-US');
  const footer = [
    `Reviewed with \`${model}\` - ${findings.length} finding${findings.length === 1 ? '' : 's'}.`,
  ];

  if (usage) {
    footer.push(
      `${format(usage.totalTokens)} tokens (${format(usage.promptTokens)} in / ${format(
        usage.completionTokens,
      )} out)`,
    );
  }

  lines.push(`<sub>${footer.join(' · ')}</sub>`);

  return lines.join('\n');
}
