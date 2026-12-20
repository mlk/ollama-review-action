import { Finding, isSeverity, SEVERITIES, Severity, SkippedFile, TokenUsage } from './types';

export const MARKER_SUMMARY = '<!-- ollama-review-action:summary';
// Prefix shared by every marker this action writes into an inline review comment.
// Comments may carry attributes, e.g. `<!-- ollama-review-action:inline severity=major -->`.
export const MARKER_INLINE = '<!-- ollama-review-action:inline';
export const MAX_SKIPPED_FILES_LISTED = 20;

export function unlistedSkippedCount(files: readonly SkippedFile[] | readonly string[]): number {
  return Math.max(0, files.length - MAX_SKIPPED_FILES_LISTED);
}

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

const ACTION_MARKER_RE = /<!--\s*ollama-review-action:[\s\S]*?-->/gi;
const ACTION_MARKER_PREFIX_RE = /<!--\s*ollama-review-action:/gi;

function stripActionMarkers(text: string): string {
  return text.replace(ACTION_MARKER_RE, '').replace(ACTION_MARKER_PREFIX_RE, '');
}

function isEscapedAt(line: string, at: number): boolean {
  let slashes = 0;
  while (at - slashes - 1 >= 0 && line[at - slashes - 1] === '\\') {
    slashes += 1;
  }
  return slashes % 2 === 1;
}

function findCodeSpanRanges(line: string): Array<[number, number]> {
  const ranges: Array<[number, number]> = [];
  let index = 0;
  while (index < line.length) {
    if (line[index] !== '`') {
      index += 1;
      continue;
    }
    let ticks = 1;
    while (line[index + ticks] === '`') {
      ticks += 1;
    }
    if (isEscapedAt(line, index)) {
      index += ticks;
      continue;
    }
    let close = -1;
    let search = index + ticks;
    for (;;) {
      const candidate = line.indexOf('`'.repeat(ticks), search);
      if (candidate === -1) {
        break;
      }
      let runEnd = candidate;
      while (line[runEnd] === '`') {
        runEnd += 1;
      }
      if (runEnd - candidate === ticks && !isEscapedAt(line, candidate)) {
        close = candidate;
        break;
      }
      search = runEnd;
    }
    if (close !== -1) {
      ranges.push([index, close + ticks]);
      index = close + ticks;
    } else {
      index += ticks;
    }
  }
  return ranges;
}

function escapeMarkdownLabel(text: string): string {
  return text.replace(/[\\![\]]/g, '\\$&');
}

function escapeTrailingBangBeforeLink(result: string): string {
  if (!result.endsWith('!')) {
    return result;
  }
  let slashes = 0;
  for (let at = result.length - 2; at >= 0 && result[at] === '\\'; at -= 1) {
    slashes += 1;
  }
  if (slashes % 2 === 1) {
    return result;
  }
  return `${result.slice(0, -1)}\\!`;
}

function neutralizeImagesInLine(line: string): string {
  const ranges = findCodeSpanRanges(line);
  let rangeIndex = 0;
  let result = '';
  let index = 0;
  while (index < line.length) {
    while (rangeIndex < ranges.length && ranges[rangeIndex]![1] <= index) {
      rangeIndex += 1;
    }
    const range = ranges[rangeIndex];
    if (range && index === range[0]) {
      result += line.slice(range[0], range[1]);
      index = range[1];
      rangeIndex += 1;
      continue;
    }
    if (line[index] === '!' && line[index + 1] === '[') {
      const inline = /^!\[([^\]]*)\]\(([^)\n]+)\)/.exec(line.slice(index));
      if (inline) {
        const alt = inline[1] ? `image: ${escapeMarkdownLabel(inline[1])}` : 'image';
        result = escapeTrailingBangBeforeLink(result);
        result += `[${alt}](${inline[2]})`;
        index += inline[0].length;
        continue;
      }
      const reference = /^!\[([^\]]*)\]\[([^\]]*)\]/.exec(line.slice(index));
      if (reference) {
        const alt = reference[1] ? `image: ${escapeMarkdownLabel(reference[1])}` : 'image';
        result = escapeTrailingBangBeforeLink(result);
        result += `[${alt}][${escapeMarkdownLabel(reference[2] ?? '')}]`;
        index += reference[0].length;
        continue;
      }
      // Escape any other `![` so shortcut references and nested-bracket
      // images cannot slip through as images.
      result += '!\\[';
      index += 2;
      continue;
    }
    result += line[index];
    index += 1;
  }
  return result;
}

function neutralizeExternalImages(text: string): string {
  const lines = text.split('\n');
  let fence: string | undefined;
  let buffer: string[] = [];
  const output: string[] = [];
  const flush = (): void => {
    if (buffer.length === 0) {
      return;
    }
    const segment = escapeUnclosedHtmlComments(buffer.join('\n'))
      .replace(/<img\b[\s\S]*?>/gi, '[image removed]')
      .replace(/<img\b/gi, '&lt;img');
    for (const line of segment.split('\n')) {
      output.push(neutralizeImagesInLine(line));
    }
    buffer = [];
  };
  for (const line of lines) {
    if (!fence) {
      const open = /^ {0,3}(`{3,}|~{3,})(.*)$/.exec(line);
      if (open?.[1] && !(open[1][0] === '`' && (open[2] ?? '').includes('`'))) {
        flush();
        fence = open[1];
        output.push(line);
        continue;
      }
      buffer.push(line);
      continue;
    }
    output.push(line);
    const close = /^ {0,3}(`{3,}|~{3,})\s*$/.exec(line);
    if (close?.[1] && close[1][0] === fence[0] && close[1].length >= fence.length) {
      fence = undefined;
    }
  }
  flush();
  if (fence !== undefined) {
    output.push(fence);
  }
  return output.join('\n');
}

function escapeUnclosedHtmlComments(text: string): string {
  const mask = new Uint8Array(text.length);
  let lineStart = 0;
  for (const line of text.split('\n')) {
    for (const [start, end] of findCodeSpanRanges(line)) {
      mask.fill(1, lineStart + start, lineStart + end);
    }
    lineStart += line.length + 1;
  }
  let result = '';
  let index = 0;
  while (index < text.length) {
    if (!mask[index] && text.startsWith('<!--', index)) {
      let close = -1;
      let search = index + 4;
      while (search < text.length) {
        const candidate = text.indexOf('-->', search);
        if (candidate === -1) {
          break;
        }
        if (!mask[candidate]) {
          close = candidate;
          break;
        }
        search = candidate + 3;
      }
      if (close === -1) {
        result += '&lt;!--';
        index += 4;
      } else {
        result += text.slice(index, close + 3);
        index = close + 3;
      }
      continue;
    }
    if (mask[index]) {
      let end = index;
      while (end < text.length && mask[end]) {
        end += 1;
      }
      result += text.slice(index, end);
      index = end;
      continue;
    }
    result += text[index];
    index += 1;
  }
  return result;
}

/** Sanitises model-generated text before it is embedded in markdown comments or outputs. */
export function sanitizeModelText(text: string): string {
  return neutralizeExternalImages(stripActionMarkers(text));
}

function codeFenceFor(content: string, language: string): string[] {
  // CommonMark accepts longer backtick fences with the same info string; a
  // fence longer than any run in the content cannot be closed early by it.
  const runs = content.match(/`+/g) ?? [];
  const fence = '`'.repeat(Math.max(3, ...runs.map((run) => run.length + 1)));
  return [`${fence}${language}`, content.replace(/\n$/, ''), fence];
}

export function renderFindingBody(finding: Finding): string {
  const parts: string[] = [];
  const severity = isSeverity(finding.severity) ? finding.severity : 'minor';
  const title = sanitizeModelText(finding.title);
  const bodyText = sanitizeModelText(finding.body);
  const suggestion = finding.suggestion ? stripActionMarkers(finding.suggestion) : undefined;

  parts.push(`**${severityEmoji(severity)} \`${severity}\` - ${title}**`);
  parts.push('');

  if (bodyText) {
    parts.push(bodyText);
    parts.push('');
  }

  if (suggestion) {
    const renderedFinding = { ...finding, severity, suggestion };
    if (isValidSuggestion(renderedFinding)) {
      parts.push('Model-generated suggestion (review before applying):');
      parts.push('');
      parts.push(...codeFenceFor(suggestion, 'suggest'));
    } else {
      parts.push('Suggested change: model-generated; review before applying.');
      parts.push('');
      parts.push(...codeFenceFor(suggestion, 'text'));
    }
    parts.push('');
  }

  parts.push('<sub>Model-generated finding - verify against the diff before acting.</sub>');
  parts.push('');
  parts.push(`${MARKER_INLINE} severity=${severity} -->`);

  return parts.join('\n').trimEnd();
}

const INLINE_SEVERITY_RE = /<!--\s*ollama-review-action:inline[^>]*?\bseverity=(blocker|critical|major|minor|nit)\b/;
// Fallback for comments posted before the marker carried the severity: the
// bolded header line is rendered as `**<emoji> \`severity\` - title**`.
const HEADER_SEVERITY_RE = /\*\*[^`\n]*`(blocker|critical|major|minor|nit)`/;

const INLINE_FINDING_HEADER_RE =
  /^\*\*[^`\n]*`(blocker|critical|major|minor|nit)`\s+-\s+(.*)\*\*$/;
const INLINE_MARKER_LINE_RE = /^<!--\s*ollama-review-action:inline\b/;
const INLINE_FOOTER_LINE_RE =
  /^<sub>Model-generated finding - verify against the diff before acting\.<\/sub>$/;
const INLINE_SUGGESTION_LINE_RE =
  /^(Model-generated suggestion \(review before applying\):|Suggested change: model-generated; review before applying\.)$/;

/**
 * Reconstructs a finding from an inline comment this action posted, for
 * carried-over findings on files that were not re-reviewed. Returns undefined
 * when the comment has no parseable severity.
 */
export function parseInlineFinding(
  body: string,
  path: string,
  line: number,
  endLine?: number,
): Finding | undefined {
  const severity = parseInlineSeverity(body);
  if (!severity) {
    return undefined;
  }
  const lines = body.split('\n');
  const headerIndex = lines.findIndex((candidate) => INLINE_FINDING_HEADER_RE.test(candidate));
  let title: string;
  let bodyLines: string[];
  if (headerIndex >= 0) {
    const match = INLINE_FINDING_HEADER_RE.exec(lines[headerIndex] ?? '');
    title = (match?.[2] ?? '').trim() || 'Carried finding';
    bodyLines = lines.slice(headerIndex + 1);
  } else {
    const stripped = body.replace(/<!--[\s\S]*?-->/g, '').trim();
    const [first = '', ...rest] = stripped.split('\n');
    title = first.replace(/^\*\*|\*\*$/g, '').trim() || 'Carried finding';
    bodyLines = rest;
  }
  const contentLines = bodyLines.slice();
  const trimBlank = (fromStart: boolean): void => {
    while (fromStart && contentLines.length > 0 && (contentLines[0] ?? '').trim() === '') {
      contentLines.shift();
    }
    while (
      !fromStart &&
      contentLines.length > 0 &&
      (contentLines[contentLines.length - 1] ?? '').trim() === ''
    ) {
      contentLines.pop();
    }
  };
  trimBlank(true);
  trimBlank(false);
  if (
    contentLines.length > 0 &&
    INLINE_MARKER_LINE_RE.test((contentLines[contentLines.length - 1] ?? '').trim())
  ) {
    contentLines.pop();
    trimBlank(false);
  }
  if (
    contentLines.length > 0 &&
    INLINE_FOOTER_LINE_RE.test((contentLines[contentLines.length - 1] ?? '').trim())
  ) {
    contentLines.pop();
    trimBlank(false);
  }
  let suggestionIndex = -1;
  for (let index = 0; index < contentLines.length; index += 1) {
    if (INLINE_SUGGESTION_LINE_RE.test((contentLines[index] ?? '').trim())) {
      suggestionIndex = index;
    }
  }
  if (suggestionIndex >= 0) {
    contentLines.splice(suggestionIndex);
  }
  const bodyText = contentLines.join('\n').trim();
  return {
    path,
    line,
    ...(endLine !== undefined ? { end_line: endLine } : {}),
    severity,
    title,
    body: bodyText,
  };
}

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
const UNANCHORED_FIELD_RE = /:unanchored=([A-Za-z0-9_-]+)/;
const MAX_UNANCHORED_TITLE_CHARS = 120;
const MAX_UNANCHORED_BODY_CHARS = 500;
const MAX_UNANCHORED_MARKER_CHARS = 8_000;

export interface SummaryMarker {
  /** Head commit the previous review covered, if recorded. */
  headSha?: string;
  /** Merge base between the base branch and that head, if recorded. */
  mergeBaseSha?: string;
  /** Unanchored findings from that review, if recorded. */
  unanchoredFindings?: Finding[];
}

function parseUnanchoredFindings(raw: string): Finding[] | undefined {
  try {
    const parsed: unknown = JSON.parse(Buffer.from(raw, 'base64url').toString('utf8'));
    if (!Array.isArray(parsed)) {
      return undefined;
    }
    const findings: Finding[] = [];
    for (const item of parsed) {
      if (item === null || typeof item !== 'object') {
        continue;
      }
      const record = item as Record<string, unknown>;
      if (
        typeof record.path !== 'string' ||
        typeof record.line !== 'number' ||
        typeof record.title !== 'string' ||
        typeof record.body !== 'string' ||
        typeof record.severity !== 'string' ||
        !isSeverity(record.severity)
      ) {
        continue;
      }
      findings.push({
        path: record.path,
        line: record.line,
        severity: record.severity,
        title: record.title,
        body: record.body,
      });
    }
    return findings;
  } catch {
    return undefined;
  }
}

function truncateMarkerText(value: string, maxChars: number): string {
  if (value.length <= maxChars) {
    return value;
  }
  return `${value.slice(0, maxChars - 3)}...`;
}

export function prepareUnanchoredFindings(findings: Finding[]): {
  findings: Finding[];
  dropped: number;
} {
  const byKey = new Map<string, Finding>();
  for (const finding of findings) {
    const prepared: Finding = {
      path: finding.path,
      line: finding.line,
      severity: finding.severity,
      title: truncateMarkerText(finding.title, MAX_UNANCHORED_TITLE_CHARS),
      body: truncateMarkerText(finding.body, MAX_UNANCHORED_BODY_CHARS),
    };
    const key = `${prepared.path}\u0000${prepared.title}`;
    const existing = byKey.get(key);
    if (
      !existing ||
      SEVERITIES.indexOf(prepared.severity) >= SEVERITIES.indexOf(existing.severity)
    ) {
      byKey.set(key, prepared);
    }
  }

  const candidates = [...byKey.values()];
  const kept = [...candidates];
  const encodedLength = (items: Finding[]): number =>
    Buffer.from(JSON.stringify(items), 'utf8').toString('base64url').length;
  while (kept.length > 0 && encodedLength(kept) > MAX_UNANCHORED_MARKER_CHARS) {
    let lowestIndex = 0;
    for (let index = 1; index < kept.length; index += 1) {
      if (
        SEVERITIES.indexOf(kept[index]!.severity) <
        SEVERITIES.indexOf(kept[lowestIndex]!.severity)
      ) {
        lowestIndex = index;
      }
    }
    kept.splice(lowestIndex, 1);
  }
  return { findings: kept, dropped: candidates.length - kept.length };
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
  const unanchoredFindings = unanchoredRaw
    ? parseUnanchoredFindings(unanchoredRaw)
    : undefined;
  return {
    ...(headSha ? { headSha } : {}),
    ...(mergeBaseSha ? { mergeBaseSha } : {}),
    ...(unanchoredFindings && unanchoredFindings.length > 0 ? { unanchoredFindings } : {}),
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
  /** Unanchored findings, recorded so early returns and incremental runs keep them. */
  unanchoredFindings?: Finding[];
  /** Files skipped before or during review, listed under "Not reviewed". */
  skippedFiles?: SkippedFile[];
  /** Files skipped because the token budget was exhausted, listed under "Not reviewed (budget)". */
  budgetSkippedFiles?: string[];
  /** Set when only some files were re-reviewed; adds a note explaining the scope. */
  incremental?: { since: string; files: number };
  /** Number of previous findings resolved this run; adds a resolution note. */
  resolvedCount?: number;
  /** Number of previous findings replied to without resolving; adds a note. */
  repliedCount?: number;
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

  const preparedUnanchored = prepareUnanchoredFindings(options.unanchoredFindings ?? unanchored);
  const storedUnanchored = options.unanchoredFindings ? preparedUnanchored.findings : undefined;
  const marker = [
    `:model=${model}`,
    options.headSha ? `:sha=${options.headSha}` : '',
    options.mergeBaseSha ? `:merge-base=${options.mergeBaseSha}` : '',
    storedUnanchored && storedUnanchored.length > 0
      ? `:unanchored=${Buffer.from(JSON.stringify(storedUnanchored), 'utf8').toString(
          'base64url',
        )}`
      : '',
  ].join('');
  lines.push(`${MARKER_SUMMARY}${marker} -->`);
  lines.push('');
  lines.push('## Ollama review');
  lines.push('');
  lines.push(sanitizeModelText(summary));
  lines.push('');

  if (options.incremental) {
    const { since, files } = options.incremental;
    lines.push(
      `_Incremental review: only the ${files} file${files === 1 ? '' : 's'} that changed since \`${since.slice(0, 7)}\` were re-reviewed; findings on unchanged files are from the previous review._`,
    );
    lines.push('');
  }

  if (options.resolvedCount) {
    lines.push(
      `_Resolved ${options.resolvedCount} previously reported review thread${options.resolvedCount === 1 ? '' : 's'} that this run could not re-confirm._`,
    );
    lines.push('');
  }

  if (options.repliedCount) {
    lines.push(
      `_Replied to ${options.repliedCount} previously reported review thread${options.repliedCount === 1 ? '' : 's'} that this run could not re-confirm, without resolving ${options.repliedCount === 1 ? 'it' : 'them'}._`,
    );
    lines.push('');
  }

  if (preparedUnanchored.findings.length > 0) {
    lines.push('### Other observations');
    lines.push('');
    for (const finding of preparedUnanchored.findings) {
      const severity = isSeverity(finding.severity) ? finding.severity : 'minor';
      const title = sanitizeModelText(finding.title);
      const body = sanitizeModelText(finding.body.replace(/\n+/g, ' '));
      const path = sanitizeModelText(finding.path);
      lines.push(
        `- **\`${severity}\`** ${title} - \`${path}\` (line ${finding.line})`,
      );
      if (body) {
        lines.push(`  ${body.replace(/\n+/g, ' ')}`);
      }
    }
    lines.push('');
  }

  if (options.skippedFiles && options.skippedFiles.length > 0) {
    lines.push('### Not reviewed');
    lines.push('');
    const listedSkipped = options.skippedFiles.slice(0, MAX_SKIPPED_FILES_LISTED);
    for (const skipped of listedSkipped) {
      const detail =
        skipped.reason === 'budget exhausted' ? ' (partially reviewed; diff truncated)' : '';
      lines.push(`- \`${skipped.path}\` - ${skipped.reason}${detail}`);
    }
    const unlisted = unlistedSkippedCount(options.skippedFiles);
    if (unlisted > 0) {
      lines.push(`- and ${unlisted} more (see the job log)`);
    }
    lines.push('');
  }

  if (options.budgetSkippedFiles && options.budgetSkippedFiles.length > 0) {
    lines.push('### Not reviewed (budget)');
    lines.push('');
    const listedBudget = options.budgetSkippedFiles.slice(0, MAX_SKIPPED_FILES_LISTED);
    for (const path of listedBudget) {
      lines.push(`- \`${path}\` - max_total_tokens budget reached`);
    }
    const unlistedBudget = unlistedSkippedCount(options.budgetSkippedFiles);
    if (unlistedBudget > 0) {
      lines.push(`- and ${unlistedBudget} more (see the job log)`);
    }
    lines.push('');
  }

  const format = (value: number): string => value.toLocaleString('en-US');
  const footer = [
    `Model-generated review with \`${model}\` - ${findings.length} finding${findings.length === 1 ? '' : 's'}.`,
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
