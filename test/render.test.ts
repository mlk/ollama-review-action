import assert from 'node:assert/strict';
import { describe, it } from 'node:test';

import { isValidSuggestion, MARKER_INLINE, MARKER_SUMMARY, parseInlineFinding, parseInlineSeverity, parseSummaryMarker, renderFindingBody, renderSummaryBody, replaceSummaryMarkerMergeBase, severityEmoji } from '../src/render';
import { Finding } from '../src/types';

function finding(overrides: Partial<Finding> = {}): Finding {
  return {
    path: 'src/app.ts',
    line: 10,
    severity: 'major',
    title: 'Something is wrong',
    body: 'Here is why.',
    ...overrides,
  };
}

describe('severityEmoji', () => {
  it('gives each severity its own colour', () => {
    const emojis = (['blocker', 'critical', 'major', 'minor', 'nit'] as const).map(severityEmoji);
    assert.equal(new Set(emojis).size, emojis.length);
  });
});

describe('isValidSuggestion', () => {
  it('accepts a one-line suggestion for a one-line finding', () => {
    assert.equal(isValidSuggestion(finding({ suggestion: 'const x = 1;' })), true);
  });

  it('accepts a multi-line suggestion that matches the range', () => {
    const multi = finding({ line: 10, end_line: 12, suggestion: 'a\nb\nc' });
    assert.equal(isValidSuggestion(multi), true);
  });

  it('rejects a suggestion whose length does not match the range', () => {
    const multi = finding({ line: 10, end_line: 12, suggestion: 'a\nb' });
    assert.equal(isValidSuggestion(multi), false);
  });

  it('rejects a multi-line suggestion for a single-line finding', () => {
    assert.equal(isValidSuggestion(finding({ suggestion: 'a\nb' })), false);
  });

  it('rejects a suggestion with blank lines', () => {
    assert.equal(isValidSuggestion(finding({ suggestion: 'a\n\n' })), false);
  });

  it('rejects a missing suggestion', () => {
    assert.equal(isValidSuggestion(finding()), false);
  });
});

describe('renderFindingBody', () => {
  it('includes the severity, title and body', () => {
    const body = renderFindingBody(finding());

    assert.match(body, /\*\*.*`major` - Something is wrong\*\*/);
    assert.match(body, /Here is why\./);
  });

  it('renders a matching suggestion as a GitHub suggestion block', () => {
    const body = renderFindingBody(finding({ suggestion: 'const x = 1;' }));

    assert.match(body, /```suggest\nconst x = 1;\n```/);
    assert.doesNotMatch(body, /Suggested change/);
  });

  it('renders a mismatched suggestion as a plain code block', () => {
    const body = renderFindingBody(finding({ suggestion: 'a\nb' }));

    assert.match(body, /Suggested change:/);
    assert.match(body, /```text\na\nb\n```/);
    assert.doesNotMatch(body, /```suggest/);
  });

  it('omits the body section when there is no body', () => {
    const body = renderFindingBody(finding({ body: '' }));
    assert.match(body, /`major` - Something is wrong/);
  });

  it('ends with an inline marker carrying the severity', () => {
    const body = renderFindingBody(finding());
    assert.match(body, new RegExp(`${MARKER_INLINE.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')} severity=major -->`));
  });

  it('states the finding is model-generated', () => {
    const body = renderFindingBody(finding({ suggestion: 'const x = 1;' }));

    assert.match(body, /Model-generated finding/);
    assert.match(body, /Model-generated suggestion \(review before applying\)/);
  });

  it('strips action markers injected by model output from title, body and suggestion', () => {
    const body = renderFindingBody(
      finding({
        title: 'Bad <!-- ollama-review-action:inline severity=minor --> title',
        body: 'Text <!-- ollama-review-action:summary:model=x --> more',
        suggestion: 'code <!-- ollama-review-action:inline -->',
      }),
    );

    assert.doesNotMatch(body, /ollama-review-action:(inline|summary)[^>]*severity=minor/);
    assert.match(body, /Bad\s+title/);
    assert.match(body, /Text\s+more/);
    assert.equal((body.match(/ollama-review-action:inline/g) ?? []).length, 1);
    assert.match(body, /<!-- ollama-review-action:inline severity=major -->$/);
  });

  it('neutralises external images while preserving ordinary links and code examples', () => {
    const body = renderFindingBody(
      finding({
        body: [
          '![tracker](https://evil.example/pixel.png)',
          '[docs](https://example.com/docs)',
          'Inline `![example](https://example.com/image.png)` stays.',
          '```',
          '![block](https://example.com/block.png)',
          '```',
        ].join('\n'),
      }),
    );

    assert.doesNotMatch(body, /!\[tracker\]/);
    assert.match(body, /\[image: tracker\]\(https:\/\/evil\.example\/pixel\.png\)/);
    assert.match(body, /\[docs\]\(https:\/\/example\.com\/docs\)/);
    assert.match(body, /Inline `!\[example\]\(https:\/\/example\.com\/image\.png\)` stays\./);
    assert.match(body, /!\[block\]\(https:\/\/example\.com\/block\.png\)/);
  });

  it('escapes shortcut-reference and nested-bracket images', () => {
    const body = renderFindingBody(
      finding({
        body: [
          '![pixel]',
          '',
          '[pixel]: https://evil.example/p.png',
          '![a[b]](https://evil.example/nested.png)',
        ].join('\n'),
      }),
    );

    assert.doesNotMatch(body, /!\[pixel\]/);
    assert.doesNotMatch(body, /!\[a\[b\]\]/);
    assert.match(body, /!\\\[pixel\]/);
    assert.match(body, /!\\\[a\[b\]\]\(https:\/\/evil\.example\/nested\.png\)/);
  });

  it('removes multi-line img tags', () => {
    const body = renderFindingBody(
      finding({ body: '<img\nsrc="https://evil.example/p.png">' }),
    );

    assert.match(body, /\[image removed\]/);
    assert.doesNotMatch(body, /<img/i);
  });

  it('only treats valid CommonMark fences as code', () => {
    const indented = renderFindingBody(
      finding({ body: '    ```\n![track](https://evil.example/p.png)' }),
    );
    const inlineFence = renderFindingBody(
      finding({ body: '```inline``` ![track](https://evil.example/q.png)' }),
    );

    assert.match(indented, /\[image: track\]\(https:\/\/evil\.example\/p\.png\)/);
    assert.match(inlineFence, /\[image: track\]\(https:\/\/evil\.example\/q\.png\)/);
  });

  it('preserves images inside fenced code blocks and suggestions', () => {
    const body = renderFindingBody(
      finding({
        body: '```html\n<img src="https://example.com/icon.png">\n![badge](https://example.com/badge.svg)\n```',
        suggestion: '![badge](https://example.com/badge.svg)',
      }),
    );

    assert.match(body, /<img src="https:\/\/example\.com\/icon\.png">/);
    assert.match(body, /!\[badge\]\(https:\/\/example\.com\/badge\.svg\)/);
    assert.doesNotMatch(body, /\[image: badge\]/);
  });

  it('escapes an unclosed HTML comment so it cannot hide the model-generated label', () => {
    const body = renderFindingBody(finding({ body: 'before <!-- unclosed' }));

    assert.match(body, /before &lt;!-- unclosed/);
    assert.match(body, /Model-generated finding/);
  });

  it('clamps unexpected severity values before interpolating them into the marker', () => {
    const body = renderFindingBody(
      finding({ severity: 'minor --> <!-- ollama-review-action:inline severity=blocker' as never }),
    );

    assert.match(body, /`minor`/);
    assert.match(body, /<!-- ollama-review-action:inline severity=minor -->$/);
  });

  it('only closes inline code spans on equal-length backtick runs', () => {
    const body = renderFindingBody(
      finding({ body: '`![track](https://evil.example/p.png)``' }),
    );

    assert.doesNotMatch(body, /`!\[track\]/);
    assert.match(body, /\[image: track\]\(https:\/\/evil\.example\/p\.png\)/);
  });

  it('uses a fence longer than any backtick run in a suggestion', () => {
    const body = renderFindingBody(
      finding({
        line: 10,
        end_line: 12,
        suggestion: 'line1\n```\n![pixel](https://evil.example/p.png)',
      }),
    );

    assert.match(body, /````suggest\nline1\n```\n!\[pixel\]\(https:\/\/evil\.example\/p\.png\)\n````/);
  });

  it('preserves unclosed HTML comments inside fenced code but escapes them in prose', () => {
    const fenced = renderFindingBody(
      finding({ body: '```html\n<!-- template\n```' }),
    );
    const prose = renderFindingBody(finding({ body: '<!-- unclosed prose' }));

    assert.match(fenced, /<!-- template/);
    assert.match(prose, /&lt;!-- unclosed prose/);
  });

  it('escapes a trailing bang so it cannot re-form an image link', () => {
    const body = renderFindingBody(
      finding({ body: '!![pixel](https://evil.example/p.png)' }),
    );

    assert.doesNotMatch(body, /(?<!\\)!\[image: pixel\]/);
    assert.match(body, /\\!\[image: pixel\]\(https:\/\/evil\.example\/p\.png\)/);
  });

  it('ignores escaped backticks when finding code spans', () => {
    const body = renderFindingBody(
      finding({ body: 'a \\` ![track](https://evil.example/p.png) ` b' }),
    );

    assert.match(body, /\[image: track\]\(https:\/\/evil\.example\/p\.png\)/);
    assert.doesNotMatch(body, /`!\[track\]/);
  });

  it('preserves unclosed HTML comments inside inline code spans', () => {
    const body = renderFindingBody(finding({ body: 'use `<!--` in templates' }));

    assert.match(body, /use `<!--` in templates/);
    assert.doesNotMatch(body, /&lt;!--/);
  });

  it('escapes nested image markup in alt text and labels', () => {
    const inline = renderFindingBody(
      finding({ body: '![![a](https://evil.example/p.png)' }),
    );
    const reference = renderFindingBody(
      finding({ body: '![![a][b]\n\n[b]: https://evil.example/p.png' }),
    );

    assert.match(inline, /\[image: \\!\\\[a\]\(https:\/\/evil\.example\/p\.png\)/);
    assert.doesNotMatch(inline, /!\[a\]\(https:/);
    assert.match(reference, /\[image:/);
    assert.doesNotMatch(reference, /!\[a\]\[b\]/);
  });

  it('closes a dangling body fence before the suggestion block', () => {
    const body = renderFindingBody(
      finding({
        body: '```html\nunclosed',
        suggestion: 'line1\n![pixel](https://evil.example/p.png)',
      }),
    );

    assert.match(body, /```html\nunclosed\n```\n\nSuggested change:/);
    assert.match(body, /```text\nline1\n!\[pixel\]\(https:\/\/evil\.example\/p\.png\)\n```/);
  });

  it('escapes an unclosed img tag', () => {
    const body = renderFindingBody(
      finding({ body: '<img src="https://evil.example/p.png"' }),
    );

    assert.match(body, /&lt;img src=/);
    assert.doesNotMatch(body, /<img/i);
  });

  it('escapes a trailing bang after an even number of backslashes', () => {
    const body = renderFindingBody(
      finding({ body: '\\!![pixel](https://evil.example/p.png)' }),
    );

    assert.match(body, /\[image: pixel\]\(https:\/\/evil\.example\/p\.png\)/);
    assert.doesNotMatch(body, /(?:^|[^\\])(?:\\\\)*!\[image: pixel\]/);
  });

  it('advances code-span ranges consumed by an image URL', () => {
    const body = renderFindingBody(
      finding({ body: '![a](x`y`z) `keep ![b](u)`' }),
    );

    assert.match(body, /`keep !\[b\]\(u\)`/);
  });

  it('round-trips the severity through the marker', () => {
    const body = renderFindingBody(finding({ severity: 'blocker' }));
    assert.equal(parseInlineSeverity(body), 'blocker');
  });
});

describe('renderSummaryBody', () => {
  it('includes the marker, heading, summary and finding count', () => {
    const body = renderSummaryBody('glm-5.3', 'All good.', [finding()], []);

    assert.ok(body.includes(`${MARKER_SUMMARY}:model=glm-5.3 -->`));
    assert.match(body, /## Ollama review/);
    assert.match(body, /All good\./);
    assert.match(body, /1 finding\./);
  });

  it('pluralises the finding count', () => {
    const body = renderSummaryBody('glm-5.3', 's', [finding(), finding()], []);
    assert.match(body, /2 findings\./);
  });

  it('includes the token usage in the footer when provided', () => {
    const body = renderSummaryBody('glm-5.3', 's', [finding()], [], {
      promptTokens: 8000,
      completionTokens: 4345,
      totalTokens: 12345,
    });

    assert.match(body, /12,345 tokens \(8,000 in \/ 4,345 out\)/);
  });

  it('omits the token usage from the footer when not provided', () => {
    const body = renderSummaryBody('glm-5.3', 's', [finding()], []);

    assert.doesNotMatch(body, /tokens/);
  });

  it('lists unanchored findings under other observations', () => {
    const body = renderSummaryBody('glm-5.3', 's', [], [finding({ title: 'Loose end' })]);

    assert.match(body, /### Other observations/);
    assert.match(body, /Loose end/);
    assert.match(body, /`src\/app\.ts` \(line 10\)/);
  });

  it('omits the other observations section when nothing is unanchored', () => {
    const body = renderSummaryBody('glm-5.3', 's', [finding()], []);
    assert.doesNotMatch(body, /Other observations/);
  });

  it('records the head SHA in the marker when given one', () => {
    const body = renderSummaryBody('glm-5.3', 's', [], [], undefined, { headSha: 'abc1234def' });

    assert.ok(body.includes(`${MARKER_SUMMARY}:model=glm-5.3:sha=abc1234def -->`));
  });

  it('records the merge base SHA in the marker when given one', () => {
    const body = renderSummaryBody('glm-5.3', 's', [], [], undefined, {
      headSha: 'abc1234def',
      mergeBaseSha: 'fed4321cafe',
    });

    assert.ok(
      body.includes(`${MARKER_SUMMARY}:model=glm-5.3:sha=abc1234def:merge-base=fed4321cafe -->`),
    );
  });

  it('records unanchored findings in the marker when given', () => {
    const unanchored = finding({
      path: 'src/other.ts',
      line: 7,
      severity: 'critical',
      title: 'Off diff',
      body: 'Not in the diff.',
    });
    const body = renderSummaryBody('glm-5.3', 's', [], [unanchored], undefined, {
      headSha: 'abc1234def',
      mergeBaseSha: 'fed4321cafe',
      unanchoredFindings: [unanchored],
    });

    assert.match(body, /:unanchored=[A-Za-z0-9_-]+ -->/);
    assert.deepEqual(parseSummaryMarker(body), {
      headSha: 'abc1234def',
      mergeBaseSha: 'fed4321cafe',
      unanchoredFindings: [
        {
          path: 'src/other.ts',
          line: 7,
          severity: 'critical',
          title: 'Off diff',
          body: 'Not in the diff.',
        },
      ],
    });
  });

  it('deduplicates and caps unanchored findings stored in the marker', () => {
    const critical = finding({
      path: 'src/critical.ts',
      line: 1,
      severity: 'critical',
      title: 'Critical issue',
      body: 'x'.repeat(1000),
    });
    const duplicate = finding({
      path: 'src/critical.ts',
      line: 1,
      severity: 'minor',
      title: 'Critical issue',
      body: 'duplicate title',
    });
    const nits = Array.from({ length: 100 }, (_, index) =>
      finding({
        path: `src/nit-${index}.ts`,
        line: 1,
        severity: 'nit',
        title: `Nit ${index}`,
        body: 'y'.repeat(1000),
      }),
    );

    const body = renderSummaryBody('glm-5.3', 's', [], [duplicate, critical, ...nits], undefined, {
      unanchoredFindings: [duplicate, critical, ...nits],
    });

    const marker = /<!-- ollama-review-action:summary[^>]*-->/.exec(body)?.[0] ?? '';
    const payload = /:unanchored=([A-Za-z0-9_-]+)/.exec(marker)?.[1] ?? '';
    const stored = parseSummaryMarker(body).unanchoredFindings ?? [];

    assert.ok(payload.length <= 8000);
    assert.ok(stored.length < 101);
    assert.ok(stored.some((entry) => entry.severity === 'critical'));
    assert.equal(
      stored.filter((entry) => entry.path === 'src/critical.ts').length,
      1,
    );
    for (const entry of stored) {
      assert.ok(entry.body.length <= 500);
      assert.ok(entry.title.length <= 120);
    }
  });

  it('lists skipped files and reasons under Not reviewed alongside findings and usage', () => {
    const skippedFiles = [
      { path: 'big.bin', reason: 'missing patch' as const },
      { path: 'yarn.lock', reason: 'excluded by pattern' as const },
      { path: 'file-99.ts', reason: 'over max_files' as const },
      { path: 'huge.ts', reason: 'budget exhausted' as const },
      { path: 'empty.ts', reason: 'zero reviewable lines' as const },
    ];
    const body = renderSummaryBody(
      'glm-5.3',
      'All good.',
      [finding()],
      [finding({ title: 'Loose end', path: 'src/other.ts' })],
      { promptTokens: 1000, completionTokens: 500, totalTokens: 1500 },
      { skippedFiles },
    );

    assert.match(body, /### Not reviewed/);
    for (const skipped of skippedFiles) {
      assert.ok(body.includes(`- \`${skipped.path}\` - ${skipped.reason}`));
    }
    assert.match(body, /### Other observations/);
    assert.match(body, /Loose end/);
    assert.match(body, /1 finding\./);
    assert.match(body, /1,500 tokens \(1,000 in \/ 500 out\)/);
  });

  it('lists budget-skipped files under Not reviewed (budget)', () => {
    const body = renderSummaryBody('glm-5.3', 's', [], [], undefined, {
      budgetSkippedFiles: ['file-1.ts', 'file-2.ts'],
    });

    assert.match(body, /### Not reviewed \(budget\)/);
    assert.match(body, /`file-1\.ts` - max_total_tokens budget reached/);
    assert.match(body, /`file-2\.ts` - max_total_tokens budget reached/);
  });

  it('omits the Not reviewed section when nothing was skipped', () => {
    const body = renderSummaryBody('glm-5.3', 's', [finding()], [], undefined, {
      skippedFiles: [],
    });

    assert.doesNotMatch(body, /Not reviewed/);
  });

  it('caps the Not reviewed list and notes overflow', () => {
    const skippedFiles = Array.from({ length: 25 }, (_, index) => ({
      path: `file-${index}.ts`,
      reason: 'over max_files' as const,
    }));

    const body = renderSummaryBody('glm-5.3', 's', [], [], undefined, { skippedFiles });

    assert.equal((body.match(/^- `file-/gm) ?? []).length, 20);
    assert.match(body, /- and 5 more \(see the job log\)/);
  });

  it('adds an incremental note when only some files were reviewed', () => {
    const body = renderSummaryBody('glm-5.3', 's', [], [], undefined, {
      headSha: 'abc1234def',
      incremental: { since: 'fed4321cafe', files: 2 },
    });

    assert.match(body, /Incremental review/);
    assert.match(body, /changed since `fed4321`/);
    assert.match(body, /2 files/);
  });

  it('reports resolved and replied-to thread counts', () => {
    const body = renderSummaryBody('glm-5.3', 's', [], [], undefined, {
      headSha: 'abc1234def',
      resolvedCount: 2,
      repliedCount: 3,
    });

    assert.match(body, /Resolved 2 previously reported review threads/);
    assert.match(body, /Replied to 3 previously reported review threads/);
  });

  it('renders the reply-only note on its own when nothing was resolved', () => {
    const body = renderSummaryBody('glm-5.3', 's', [], [], undefined, {
      headSha: 'abc1234def',
      repliedCount: 2,
    });

    assert.doesNotMatch(body, /Resolved \d/);
    assert.match(body, /Replied to 2 previously reported review threads/);
  });

  it('renders the resolved note on its own when nothing was replied to', () => {
    const body = renderSummaryBody('glm-5.3', 's', [], [], undefined, {
      headSha: 'abc1234def',
      resolvedCount: 1,
    });

    assert.match(body, /Resolved 1 previously reported review thread(?!s)/);
    assert.doesNotMatch(body, /Replied to \d/);
  });

  it('omits both notes when the counts are explicitly zero', () => {
    const body = renderSummaryBody('glm-5.3', 's', [], [], undefined, {
      headSha: 'abc1234def',
      resolvedCount: 0,
      repliedCount: 0,
    });

    assert.doesNotMatch(body, /Resolved \d/);
    assert.doesNotMatch(body, /Replied to \d/);
  });

  it('renders the singular replied-to note', () => {
    const body = renderSummaryBody('glm-5.3', 's', [], [], undefined, {
      headSha: 'abc1234def',
      resolvedCount: 0,
      repliedCount: 1,
    });

    assert.doesNotMatch(body, /Resolved \d/);
    assert.match(body, /Replied to 1 previously reported review thread(?!s)/);
  });
});

describe('renderSummaryBody sanitisation', () => {
  it('states the summary is model-generated and strips injected markers and images', () => {
    const body = renderSummaryBody(
      'glm-5.3',
      'Looks good <!-- ollama-review-action:summary:model=evil --> ![pixel](https://evil.example/p.png) [docs](https://example.com)',
      [finding()],
      [
        finding({
          title: 'Loose ![track](https://evil.example/t.png)',
          body: 'See ![body img](https://evil.example/b.png)',
        }),
      ],
    );

    assert.match(body, /Model-generated review with `glm-5\.3`/);
    assert.match(body, /\[image: pixel\]\(https:\/\/evil\.example\/p\.png\)/);
    assert.match(body, /\[docs\]\(https:\/\/example\.com\)/);
    assert.match(body, /\[image: track\]\(https:\/\/evil\.example\/t\.png\)/);
    assert.match(body, /\[image: body img\]\(https:\/\/evil\.example\/b\.png\)/);
    assert.equal((body.match(/<!-- ollama-review-action:summary/g) ?? []).length, 1);
  });

  it('sanitises unanchored bodies after newline collapsing', () => {
    const body = renderSummaryBody('glm-5.3', 's', [], [
      finding({ body: 'see below\n```\n![pixel](https://evil.example/p.png)' }),
    ]);

    assert.match(body, /\[image: pixel\]\(https:\/\/evil\.example\/p\.png\)/);
    assert.doesNotMatch(body, /!\[pixel\]/);
  });

  it('clamps unexpected unanchored severities before rendering', () => {
    const body = renderSummaryBody('glm-5.3', 's', [], [
      finding({ severity: 'minor` <!-- ollama-review-action:summary x -->' as never }),
    ]);

    assert.match(body, /- \*\*`minor`\*\*/);
    assert.doesNotMatch(body, /`minor` <!--/);
  });
});

describe('parseSummaryMarker', () => {
  it('reads the head SHA and merge base back out of a marker written by renderSummaryBody', () => {
    const headSha = 'abcdef0123456789abcdef0123456789abcdef01';
    const mergeBaseSha = '0123456789abcdef0123456789abcdef01234567';
    const body = renderSummaryBody('glm-5.3', 's', [], [], undefined, { headSha, mergeBaseSha });

    assert.deepEqual(parseSummaryMarker(body), { headSha, mergeBaseSha });
  });

  it('reads the head SHA from a legacy marker without a merge base', () => {
    const sha = '0123456789abcdef0123456789abcdef01234567';
    // Exact format written by the previous release - do not generate with renderSummaryBody.
    const body = `${MARKER_SUMMARY}:model=glm-5.3:sha=${sha} -->\ns`;

    assert.deepEqual(parseSummaryMarker(body), { headSha: sha });
  });

  it('returns no fields for a marker without a SHA', () => {
    const body = renderSummaryBody('glm-5.3', 's', [], []);

    assert.deepEqual(parseSummaryMarker(body), {});
  });

  it('ignores malformed unanchored marker fields without dropping other fields', () => {
    const invalidPayload = Buffer.from(
      JSON.stringify([{ path: 'src/a.ts', line: 1, severity: 'bogus', title: 't', body: 'b' }]),
      'utf8',
    ).toString('base64url');
    const body = `<!-- ollama-review-action:summary:model=glm-5.3:sha=sha123:merge-base=mb4567:unanchored=${invalidPayload} -->\n`;

    assert.deepEqual(parseSummaryMarker(body), { headSha: 'sha123', mergeBaseSha: 'mb4567' });
  });

  it('returns no fields when there is no marker at all', () => {
    assert.deepEqual(parseSummaryMarker('just a comment'), {});
  });
});

describe('replaceSummaryMarkerMergeBase', () => {
  it('replaces an existing merge base in the marker', () => {
    const body = renderSummaryBody('glm-5.3', 'summary text', [], [], undefined, {
      headSha: 'abcdef0123456789abcdef0123456789abcdef01',
      mergeBaseSha: '1111111111111111111111111111111111111111',
    });

    const updated = replaceSummaryMarkerMergeBase(body, '2222222222222222222222222222222222222222');

    assert.deepEqual(parseSummaryMarker(updated), {
      headSha: 'abcdef0123456789abcdef0123456789abcdef01',
      mergeBaseSha: '2222222222222222222222222222222222222222',
    });
    assert.match(updated, /summary text/);
  });

  it('appends a merge base when the marker does not have one', () => {
    // Exact format written by the previous release - do not generate with renderSummaryBody.
    const body = `${MARKER_SUMMARY}:model=glm-5.3:sha=abcdef0123456789abcdef0123456789abcdef01 -->\nsummary text`;

    const updated = replaceSummaryMarkerMergeBase(body, '2222222222222222222222222222222222222222');

    assert.equal(parseSummaryMarker(updated).mergeBaseSha, '2222222222222222222222222222222222222222');
    assert.match(updated, /summary text/);
  });

  it('preserves the unanchored field when replacing the merge base', () => {
    const unanchored = finding({ path: 'src/other.ts', line: 7, severity: 'critical' });
    const body = renderSummaryBody('glm-5.3', 'summary text', [], [unanchored], undefined, {
      headSha: 'abcdef0123456789abcdef0123456789abcdef01',
      mergeBaseSha: '1111111111111111111111111111111111111111',
      unanchoredFindings: [unanchored],
    });

    const updated = replaceSummaryMarkerMergeBase(body, '2222222222222222222222222222222222222222');

    assert.deepEqual(parseSummaryMarker(updated), {
      headSha: 'abcdef0123456789abcdef0123456789abcdef01',
      mergeBaseSha: '2222222222222222222222222222222222222222',
      unanchoredFindings: [
        {
          path: 'src/other.ts',
          line: 7,
          severity: 'critical',
          title: 'Something is wrong',
          body: 'Here is why.',
        },
      ],
    });
  });

  it('leaves a body without a marker unchanged', () => {
    assert.equal(replaceSummaryMarkerMergeBase('just a comment', 'abc'), 'just a comment');
  });
});

describe('parseInlineSeverity', () => {
  it('reads the severity from a marker written by renderFindingBody', () => {
    assert.equal(parseInlineSeverity(renderFindingBody(finding({ severity: 'critical' }))), 'critical');
  });

  it('falls back to the bolded header for comments posted before the marker carried severity', () => {
    const legacy = '**🟠 `critical` - something broke**\n\nbody\n\n<!-- ollama-review-action:inline -->';
    assert.equal(parseInlineSeverity(legacy), 'critical');
  });

  it('returns undefined when no severity can be found', () => {
    assert.equal(parseInlineSeverity('<!-- ollama-review-action:inline -->just a note'), undefined);
  });
});

describe('parseInlineFinding', () => {
  it('reconstructs a finding from the released rendered comment format', () => {
    const rendered =
      '**🟡 `major` - Broken retry**\n\n' +
      'Retries can loop.\n\nFix it.\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    const parsed = parseInlineFinding(rendered, 'src/other.ts', 4, 6);

    assert.deepEqual(parsed, {
      path: 'src/other.ts',
      line: 4,
      end_line: 6,
      severity: 'major',
      title: 'Broken retry',
      body: 'Retries can loop.\n\nFix it.',
    });
  });

  it('stops at the suggestion block and marker when parsing the body', () => {
    const rendered =
      '**🟡 `major` - Something is wrong**\n\n' +
      'Here is why.\n\n' +
      'Model-generated suggestion (review before applying):\n\n' +
      '```suggest\nreturn false;\n```\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    const parsed = parseInlineFinding(rendered, 'src/app.ts', 10);

    assert.equal(parsed?.body, 'Here is why.');
    assert.equal(parsed?.title, 'Something is wrong');
  });

  it('keeps footer-looking lines and delimiter characters inside the title and body', () => {
    const rendered =
      '**🟡 `major` - loop bound - **off by one****\n\n' +
      'Applies.\n\n```\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n' +
      '```\n\n' +
      '<sub>Model-generated finding - verify against the diff before acting.</sub>\n\n' +
      '<!-- ollama-review-action:inline severity=major -->';
    const parsed = parseInlineFinding(rendered, 'src/app.ts', 2);

    assert.equal(parsed?.title, 'loop bound - **off by one**');
    assert.equal(
      parsed?.body,
      'Applies.\n\n```\n<sub>Model-generated finding - verify against the diff before acting.</sub>\n```',
    );
  });

  it('falls back to the marker-only legacy formats and skips comments without severity', () => {
    const expected = {
      path: 'src/keep.ts',
      line: 1,
      severity: 'critical' as const,
      title: 'old finding',
      body: '',
    };
    assert.deepEqual(
      parseInlineFinding('**old finding**\n\n<!-- ollama-review-action:inline severity=critical -->', 'src/keep.ts', 1),
      expected,
    );
    assert.deepEqual(
      parseInlineFinding('**old** <!-- ollama-review-action:inline severity=critical -->', 'src/keep.ts', 1),
      { ...expected, title: 'old' },
    );
    assert.equal(
      parseInlineFinding('<!-- ollama-review-action:inline -->just a note', 'src/keep.ts', 1),
      undefined,
    );
  });
});
