# AGENTS.md

Guidance for AI agents (and humans) working in this repository.

## Project

`ollama-review-action` is a GitHub Action that reviews a pull request with an Ollama Cloud model
and posts the result back as inline review comments plus an overall summary. It is a JavaScript
action: a TypeScript source tree compiled and bundled into `dist/index.js`, which is what the
runner actually executes.

| Part | Choice |
| --- | --- |
| Language | TypeScript (strict), compiled to CommonJS |
| Action runtime | `node24` |
| Runtime deps | `@actions/core`, `@actions/github` (octokit) |
| Model API | Ollama, OpenAI-compatible `/v1/chat/completions` |
| GitHub API | REST via octokit: pull request files, reviews, comments |
| Bundler | `@vercel/ncc` - `dist/index.js` is committed |
| Quality | ESLint, `tsc --noEmit`, node:test, c8 thresholds (global, `src/main.ts` excluded), GitHub Actions |

## Architecture

```
src/
├── main.ts     # Entry point. Calls run() and reports a failure.
├── app.ts      # The orchestration, behind an injectable dependency object.
├── config.ts   # Reads and validates the action inputs.
├── diff.ts     # Parses unified diffs, renders them with line numbers, chunks them.
├── github.ts   # The GitHub API layer: fetch files, anchor findings, post comments.
├── ollama.ts   # The model client: chat completions, retries, fallbacks.
├── parse.ts    # Turns the model response into a summary and a list of findings.
├── prompt.ts   # The reviewer prompt and the output schema.
├── render.ts   # Renders a finding and a summary as markdown.
├── select.ts   # Picks the files worth reviewing.
└── types.ts    # The shared types and the severity scale.
```

The flow is: `config` → `github` (fetch the diff) → `diff` (parse and render it) → `prompt` →
`ollama` (ask the model) → `parse` (read the answer) → `github` (post it). `app.ts` wires those
together and `render.ts` / `select.ts` hold the parts that are worth testing on their own.

`app.ts` takes its dependencies through the `Deps` object rather than importing them directly.
That is what makes the whole flow testable against fakes - it is not a mocking framework and not
a testing seam added for its own sake.

## Conventions

### Always use a pull request

**Never push directly to `main`.** Every change goes through a branch and a pull request, and
`main` is protected so a direct push is refused. The same applies to this repository's own
workflow: the CI and the self-review run on pull requests, so a change that is pushed straight to
`main` skips the checks it is supposed to pass.

Open the pull request, let CI run, then merge. Do not merge your own pull request without saying
so explicitly - the branch protection requires a pull request, not an approval, so the merge is
yours to make.

### `dist/` is committed and must be rebuilt

The runner executes `dist/index.js`, not `src/`. A change under `src/` that is not rebuilt is a
change that does not happen. CI fails when `dist/` is out of date, which catches this, but the
commit should still contain the rebuilt bundle.

### The pins have to be moved by hand

The action is pinned to a full commit SHA in `README.md` and in `.github/workflows/self-review.yml`.
A SHA is immutable, which is the point - but it means a new release is not picked up on its own.
CI fails if the two pins drift apart.

There is one release tag, `v1`, and it is a *moving* annotated tag: it always points at the commit
that consumers should be on. It is only bumped at release time, and it is never created per-fix.
Consumers who pin a SHA (as our own docs recommend) never notice the tag moving; `v1` exists for
people who prefer `uses: mlk/ollama-review-action@v1`. `package.json`'s `version` field is not used
to drive releases.

Cutting a release is therefore two pull requests plus one tag move:

1. The change itself. Merge it, then move the tag to the merge commit **from an up-to-date `main`**
   (tagging your local branch or a stale `main` tags the wrong commit):

   ```bash
   git fetch origin && git switch main && git pull
   git tag -fa v1 -m v1          # -f is required once v1 exists; -a keeps it annotated
   git push origin v1 --force
   ```

2. A pull request that moves both pins (`README.md` and `.github/workflows/self-review.yml`) to the
   SHA the tag now points at (`gh api repos/{owner}/{repo}/commits/v1 --jq .sha`) applies any
   deferred example updates marked with `pins PR:`, removes those markers, and removes any
   pinned-release caveats previously added to the README.

The order matters: tag first, then move the pins, so the pins never point at a commit that is not
released.

Examples in `README.md` and `.github/workflows/self-review.yml` must stay valid for the
currently pinned release: never pass inputs or rely on behavior that the pinned SHA does not
have. When an example needs a newer release, leave the current valid example in place and mark
the deferred update next to it: an HTML comment in Markdown prose outside any code fence, for
example `<!-- pins PR: rewrite for <input> -->`, or a YAML comment in
`.github/workflows/self-review.yml`, for example `# pins PR: rewrite for <input>`. The next
pins PR (step 2 above) applies the deferred update and removes the marker. Find pending updates
with:

```bash
grep -n -e '<!-- pins PR:' -e '# pins PR:' README.md .github/workflows/self-review.yml
```

### Coverage is a floor, not a target

`npm run coverage` enforces global (not per-file) thresholds on `src/` - see `package.json` for the current values. `src/main.ts` is excluded because it is only the entrypoint that calls `run()` and reports failures.

A new behaviour without a test is not finished. When a module is hard to test, that is a signal
about the shape of the module, not a reason to leave it untested - `app.ts` and `render.ts` were
both extracted from `main.ts` for exactly this reason.

### Review-proof the change before opening a pull request

The automated review has repeatedly caught the same kinds of gaps. Treat this as a checklist
before pushing:

- **Prove the contract, the failures, and the combined paths.** A happy-path test is not
  enough. Fakes for the GitHub API must assert the request they receive (owner, repo,
  basehead/params), not just return canned data. Cover rejected/throwing calls, truncated
  responses, missing fields, and every fallback branch. Cover interactions between state
  transitions (for example, the head changed *and* the merge base moved), including paths
  that discard partial work and fall back to a full review. Put each test in the `describe`
  block for the function it exercises. For severity-ordered trimming, feed `[small nit, huge
  critical]` (survivor last, catching off-by-one tail drops), `[huge nit, small critical]`
  (mirror), and `[huge critical, small nit]` (survivor first, catching input-order front drops);
  for outputs, test every path that emits them (draft/skip, unreadable persisted state, no-op,
  incremental, full review, `post_review: false`, `verify`, skipped/budget-exhausted files, and
  the early-exit paths listed under the early-return rule below).
- **Pin frozen external formats.** Legacy comment markers and released payload formats must be
  tested with literal fixture strings, not generated by the current renderer - otherwise a
  format change can drift both sides together and silently break old data. Posted-comment
  fixtures must include the released footer and marker, and parser tests must cover legacy
  formats, title/body delimiters, and GitHub review-comment fields such as
  `start_line`/`line` mapping to finding `line`/`end_line`.
- **Declare and scope every action output.** Every name passed to `setOutput` must be declared
  under `outputs:` in `action.yml` and documented in the README Outputs table with its exact
  scope per path (draft/skip, unreadable persisted state, the no-op and early-exit paths listed
  under the early-return rule below, incremental, full review, `post_review: false`, `verify`,
  skipped/budget-exhausted files, and trimming). Document the authoritative gate (`fail_on` /
  `failed`) and any omissions next to every downstream example. Pending the README
  restructuring tracked in issue #45, complete the README per-path output scopes there -
  including `findings_json`'s draft/skip, unreadable-persisted-state, early-exit (no changed
  files, nothing reviewable, no reviewable file changed), and `post_review: false` filter
  scopes, the `failed` no-op/early-exit re-evaluation scope (a no-op with carried findings at
  or above `fail_on` sets `failed=true`), and the remaining outputs - and remove this pending
  note in the PR that closes issue #45 without exceeding the `context_max_chars` budget.
- **Bound machine-readable outputs by serialized bytes.** Outputs handed through `env:` must
  stay within the Linux per-value limit (~128 KiB) of serialized UTF-8 bytes (`Buffer.byteLength`
  of the JSON), not JS string length - UTF-16 code units undercount surrogate-pair content by
  2x; the Windows ~32K-character limit is not always met, so the README documents gating on a
  file there - do not raise the bound past the Linux limit. Test escape-dense and surrogate-pair
  content on each path whose emitted content can vary (carried or model-derived); paths that
  emit the constant `'[]'` only need their output pinned.
- **Keep the PR description in sync with the change.** Its size bounds, scope claims, and test
  list must match the code and README; update it whenever review fixes change behavior.
- **Every early return must leave persisted state consistent and outputs defined.** If a run
  reads or writes a marker/comment, a no-op or early-return path must not leave a stale marker
  that causes repeated work or the wrong review scope on the next run. Update the marker when
  the baseline moves, even if there is nothing new to review - except a draft skip, which
  leaves the recorded baseline untouched so draft-period changes are re-reviewed after the PR
  is marked ready (see the draft-skip path under the exception below). A skip/early-return
  path must set the documented action outputs to neutral values (`summary=''`, `findings_count=0`,
  `comment_id=''`, `failed=false`, `budget_exhausted=false`, `findings_json='[]'`), and its
  tests must pin the full outputs object. Exception: the no-op and early-exit paths that
  re-evaluate `fail_on` - against carried findings when persisted state can be read, or failing
  closed when it cannot - set `failed` from that re-evaluation instead of the neutral `false`;
  the paths that can read carried state also re-emit it in `findings_json`, and - only on a
  draft skip - keep the draft-skip message in `summary` instead of the neutral `''`. Carried
  state consists of carried inline findings reconstructed from posted comments plus persisted
  unanchored findings from the summary marker, so a downstream gate still sees it on reopen or
  re-run. Those paths are:
  - a no-op: the recorded head and merge base are both unchanged;
  - no changed files in the pull request;
  - nothing reviewable left after skipping: every changed file was missing a patch, deleted,
    had zero reviewable lines, was excluded, or was over `max_files`;
  - no reviewable file changed since the last review;
  - a draft skip under `review_drafts: false`: it leaves the recorded baseline untouched and
    keeps the draft-skip summary, but re-emits carried state and re-evaluates the gate;
  - an early return whose persisted state cannot be read: nothing is re-emitted and the gate
    fails closed (`failed=true` when `fail_on` is set) - see "Blocking a pull request" in the
    README.
  Carried state is as defined under `findings_json` in the README Outputs table. Carried
  findings always exclude paths re-reviewed this run; with `post_review: false` the stale
  comments on those paths remain posted but still do not count, for both `findings_json` and
  `fail_on`. If the currently pinned release leaves outputs unset on a skip path, document that
  in the README's Outputs table and make the next pins PR remove the note - do not add new
  unset paths.
- **Keep `ready_for_review` in draft-capable triggers.** Every trigger whose pull requests can
  turn from draft to ready (including the `pull_request_target` example under "Pull requests
  from forks") must include `ready_for_review`. Without it and no later push, a workflow that
  runs on draft pushes leaves the skip run as the head SHA's status check with no ready-state
  review, and with a job-level `draft == false` guard the skipped job still satisfies a
  required status check, so the PR is likewise mergeable; only `ready_for_review` prevents
  this in both cases.
- **Logs and README claims are part of the contract.** Log skip/early-exit decisions before any
  banner claiming work is starting. Log each failure once, at the point that decides the
  fallback. Say whether this run or the next run falls back, and name the actual
  cause/reference (for example, the merge base when the head is unchanged). Do not blame an
  older version when a failed lookup can produce the same marker. README statements must
  match exact semantics (ancestry vs cause, union vs intersection, what happens on
  retarget/advance).
- **Keep context files within budget.** Every `context_files` entry (currently `AGENTS.md` and
  `README.md`) must fit its `context_max_chars` budget in `.github/workflows/self-review.yml`;
  trim or cross-reference rather than exceeding it.
- **Keep rationale single-sourced and timeless.** State nuanced rationale once (usually the
  README input table) and cross-reference it from other rows, `action.yml`, and workflow
  comments. Avoid time-bound claims such as "the pinned SHA predates X" that will become
  false after the next pins PR; state the lasting reason instead. The exceptions are the
  pinned-release behavioral caveats described under the early-return bullet above (for example
  the Outputs-table note about unset outputs), the `pins PR` example-update markers described
  under release step 2, and temporary caveats that name the tracked issue and the PR that will
  remove them; the first two are removed by the pins PR per step 2, the last by its named PR.
  When documenting a guard or workaround, include every condition needed to change it and
  the tradeoff (for example, model spend versus starting a runner, especially under
  `pull_request_target`).
- **Do not leave dead exports or dead result fields.** Exports and fields must have a
  production caller or a purpose beyond tests. `npm run check:dead-exports` fails on exports
  referenced only from tests. Extract repeated fallback/error-handling scaffolding into a
  helper instead of copy-pasting it.

### Keep the model honest

The model is asked to report only what it can point at in the diff. Two rules in `prompt.ts`
exist because the model got it wrong in practice:

* it must not assert facts the diff cannot show - whether a library, model or version exists is
  not checkable from a diff, so it has to be raised as a question;
* it must not pad the review. An empty finding list is a valid answer.

Do not weaken these to make a run look better.

### Only retry what a retry can fix

The model client retries rate limits and server errors. A 401, a 404 or a 400 is a fact about
the request, and retrying it just burns the backoff before failing the same way. If a new error
is added to the client, decide deliberately whether a retry can help.

### Findings are anchored to real lines

A review comment can only be attached to a line that is part of the diff. `github.ts` snaps a
finding to the nearest valid line, or drops it to the summary. Do not relax that: a comment on a
line GitHub rejects makes the whole review fail with a 422.

### Writing AGENTS.md rules

`AGENTS.md` is loaded into the reviewer's context whenever `context_files` lists it (the default
does), so write rules the same way you want code and README claims written:

- State one unambiguous requirement per bullet.
- Do not stack `must` and `should` in one requirement.
- Do not offer alternatives unless each one is genuinely acceptable.
- If an option exists only for compatibility with the currently pinned release, label it as a
  temporary caveat rather than a free choice.
- Do not let bullets or sections contradict each other.
- When adding a rule, a caveat, or an exception, audit the rest of this file in the same change.
- Make the exception explicit where the conflicting rule lives.
- Prefer concrete examples to abstract phrasing.
- For rules about flags, guards, or conditions, use a concrete example, in the style of the
  `review_drafts` flag-parity bullet under Testing conventions.
- Keep terminology exact: the tag `v1` is moved; the pins PR moves the pins to the new SHA; a SHA
  itself is immutable and is never "moved".
- Reference numbered release steps instead of paraphrasing them.
- Follow "Keep rationale single-sourced and timeless" under Review-proof: avoid time-bound
  standing rules.
- An unavoidable temporary caveat names its removal step (release step 2, the pins PR, or the
  tracked issue and PR that will remove it).
- If a new convention creates an immediate requirement for the repository (for example a README
  note about behavior missing from the currently pinned release), satisfy it in the same PR.
- If that is genuinely not possible, open a follow-up issue, link it from the PR description, and
  record which PR will resolve it (for example the next pins PR). Do not leave the convention
  unmet and untracked.

## Commands

```bash
npm install
npm run lint               # ESLint over src, test and scripts
npm run typecheck          # tsc --noEmit
npm run check:dead-exports # Fail on src exports referenced only by tests
npm test                   # The unit tests
npm run coverage           # The unit tests plus the coverage report and the thresholds
npm run build              # Bundle src/main.ts into dist/index.js
```

Run `npm run all` before opening a pull request - it runs the lint, typecheck, dead-export check, coverage and build steps that CI also runs. CI additionally verifies the bundle is complete (`verify:bundle`), that `dist/` matches `src/`, that each `context_files` entry in `.github/workflows/self-review.yml` fits within its `context_max_chars` budget, and that the pinned action SHA in `README.md` and `.github/workflows/self-review.yml` agree.

## Development

The usual loop is: change `src/`, add or update a test, run `npm run all` (which lints, typechecks,
coverage-checks and rebuilds `dist/`), commit everything including the rebuilt `dist/`, and open a
pull request.

Pull requests to this repo get an automated review from the action itself
(`.github/workflows/self-review.yml`). Treat its findings as input, not verdicts: fix what is real,
and say why the rest does not apply.

### Testing conventions

- Tests use the `node:test` runner and `node:assert/strict`, live in `test/`, and mirror the
  module they cover.
- `npm test` first compiles to `lib/` (`tsc -p tsconfig.test.json`) and then runs
  `node --test lib/test/*.test.js`. `lib/` is gitignored build output.
- The model client is tested by stubbing `globalThis.fetch` and restoring it in `afterEach`.
- The GitHub API is faked with plain object literals cast `as unknown as Octokit` - no mocking
  library, and fakes stay minimal on purpose.
- Tests that touch `github.context.payload` or `GITHUB_REF` save and restore them in the same
  `describe`/test block that mutates them, even when an outer `beforeEach` resets them.
- When a flag routes an otherwise-skipped case onto the normal path (for example
  `review_drafts: true` reviewing drafts like ready ones), its test must assert the same
  observable behavior as the existing normal-path test (model calls, posted comments,
  outputs).
- Tests must not hit the network, the clock or the filesystem.

## Traps

- Never hand-edit `dist/index.js` - rebuild it. CI rejects a stale bundle.
- Never push to `main`. Open a pull request; the self-review and CI run there.
- Never weaken the two honesty rules in `prompt.ts`, and never relax the line-anchoring in
  `github.ts` to make a test pass.
- Never merge your own pull request or tag a release without saying so explicitly.
- Reviewers see `dist/` in the diff - an unexplained `dist/` change is a red flag in review.
- This file is loaded into the reviewer's context on releases that include `context_files`, so it
  is worth keeping accurate. A stale AGENTS.md teaches every future review the wrong conventions.
