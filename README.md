# Ollama PR Review

A GitHub Action that sends your pull request diff to an [Ollama Cloud](https://ollama.com/cloud) model and posts the result back as **inline review comments** plus an overall summary.

- No OpenAI, no Anthropic - just an Ollama API key and a model name.
- Uses the model of your choice: `glm-5.3`, `kimi-k3.1-pro`, `deepseek-v4.1-flash`, ... whatever your account has access to.
- Comments land on the exact lines that changed, so they show up in the "Files changed" tab.
- Never runs code from the pull request - the diff is fetched through the GitHub API, so it is safe on untrusted forks.

## Setup

**1. Create an Ollama API key** at [ollama.com/settings/keys](https://ollama.com/settings/keys).

**2. Add it as a repository secret** (`Settings` -> `Secrets and variables` -> `Actions` -> `New repository secret`):

| Secret | Value |
| --- | --- |
| `OLLAMA_API_KEY` | your Ollama API key |

**3. Add the workflow** to `.github/workflows/ollama-review.yml` in the repository you want to review:

```yaml
name: Ollama Review

on:
  pull_request:
    types: [opened, synchronize, reopened, ready_for_review]

permissions:
  contents: read
  pull-requests: write

concurrency:
  group: ollama-review-${{ github.event.pull_request.number }}
  cancel-in-progress: true

jobs:
  review:
    if: >-
      github.event.pull_request.draft == false &&
      github.event.pull_request.head.repo.full_name == github.repository
    runs-on: ubuntu-latest
    timeout-minutes: 15
    steps:
      - uses: mlk/ollama-review-action@c009a6bb12b6ddec409d41b561b780a5d080c458 # v1
        with:
          model: glm-5.3
        env:
          OLLAMA_API_KEY: ${{ secrets.OLLAMA_API_KEY }}
```

There is deliberately no `actions/checkout` step: the action reads the diff through the GitHub API and never touches the working tree, so checking out the repository would download it for nothing on every push. Add a checkout only if you extend the action to read files from the repository.

The details in that snippet are worth keeping:

| Line | Why |
| --- | --- |
| `permissions` | The action only needs to read the repo and write to the pull request. Anything broader is a risk if the action is ever compromised. |
| `if` | Skips pull requests from forks (secrets are withheld there, so the action would fail with no API key) and drafts. The action skips drafts itself via `review_drafts` (default `false`); the condition is kept regardless because it avoids starting a runner on every push to a draft - see `review_drafts` under Inputs. See [Pull requests from forks](#pull-requests-from-forks) to review fork PRs too. |
| `concurrency` | `synchronize` fires on every push. Without a group, rapid pushes start overlapping runs that post reviews on top of each other. `cancel-in-progress` keeps only the newest one. |
| `timeout-minutes` | The runner default is 6 hours. A stuck model call should fail in minutes, not hold a runner. |
| Commit SHA pin | See below. |

### Pinning to a commit SHA

The example pins the action to a commit SHA rather than the `v1` tag. Tags are mutable - anyone who can push to this repository can repoint `v1` at different code, and that code runs in your workflow with access to your `OLLAMA_API_KEY` and a token with `pull-requests: write`. A SHA is immutable.

The trailing `# v1` comment is just for humans; GitHub ignores it. To move to a newer release, look up the SHA for the tag you want and replace it:

```bash
gh api repos/mlk/ollama-review-action/commits/v1 --jq .sha
```

Use that rather than `git ls-remote ... refs/tags/v1`, which prints the SHA of the *annotated tag object* rather than the commit it points at, and so looks like a mismatch when it is not.

Pin the same SHA in the README and in your own workflow - CI in this repository checks that the two never drift apart. Pinning to a SHA means you do not get new releases automatically. If you would rather track the tag, use `mlk/ollama-review-action@v1` and accept the tradeoff.

### Pull requests from forks

The example above skips pull requests from forks, because GitHub withholds repository secrets there - the action would start up with no API key and fail. To review them as well, switch the trigger to `pull_request_target` and drop the repository check from the `if` condition:

```yaml
on:
  pull_request_target:
    types: [opened, synchronize, reopened, ready_for_review]

jobs:
  review:
    if: github.event.pull_request.draft == false
```

The action never checks out or executes PR code; it only reads the diff via the API. `pull_request_target` still runs with base-repository secrets, so protect it like any workflow holding your API key. The `draft == false` guard avoids starting a runner with those secrets on draft pushes; see `review_drafts` under Inputs. Keep `ready_for_review` in `types` so a draft marked ready triggers a review (see Blocking a pull request).

### Before you trust it with a secret

The action needs `pull-requests: write` and your `OLLAMA_API_KEY`, so it is worth reading the source before you wire it into a repository you care about. It is a few hundred lines in `src/`, and the bundled `dist/index.js` is the exact artifact that runs - the SHA pin in the example is what makes that review meaningful, since a tag could be repointed later.

## Inputs

| Input | Default | Description |
| --- | --- | --- |
| `model` | _required_ | Ollama Cloud model id, e.g. `glm-5.3`. There is deliberately no default - pick the one that fits your budget and latency needs. |
| `ollama_api_key` | `OLLAMA_API_KEY` env | Ollama API key. Prefer passing it as an environment variable from a secret. |
| `ollama_host` | `https://ollama.com` | Base URL of the Ollama API. Must use `https://`. Plain `http://` is only accepted for loopback addresses (`localhost`, `127.0.0.0/8`, `[::1]`) for local development; anything else is rejected when the action starts. The Ollama API key is never sent to a different origin - see "The Ollama host and TLS" below. |
| `ollama_timeout_ms` | `180000` | Timeout in milliseconds for each Ollama API request (review and verify). The default is 3 minutes. |
| `github-token` | `${{ github.token }}` | Token used to read the PR and post the review. The workflow token is picked up automatically - you only need to override this to use a PAT. |
| `profile` | `default` | Named review profile that focuses the system prompt: `default`, `security`, `performance` or `maintainability`. See "Review profiles" below. |
| `prompt` | - | Extra review instructions appended on top of the profile-selected system prompt. |
| `max_diff_chars` | `60000` | Maximum characters of diff per request. Larger diffs are split across several requests. |
| `max_files` | `50` | Maximum number of changed files to review (largest changes first). |
| `exclude_paths` | - | Comma-separated glob patterns to skip, e.g. `**/*.lock,dist/**,docs/**`. |
| `context_files` | `AGENTS.md,README.md` | Comma-separated repository files to include in the prompt as review context, read at the base commit (so a pull request cannot inject its own guidance). Missing files are skipped; set to `none` to disable. |
| `context_max_chars` | `12000` | Maximum characters per context file before it is truncated. |
| `reasoning_effort` | model default | Thinking budget for reasoning models: `low`, `medium`, `high`. |
| `temperature` | `0.2` | Sampling temperature. |
| `fail_on` | `none` | Fail when a finding of this severity or worse appears: `none`, `nit`, `minor`, `major`, `critical`, `blocker`. Unanchored "Other observations" findings count by default. Carried inline findings count only on files not processed this run (including skipped files and `post_review: false`, where stale comments remain posted but do not count); threads the action marked 'appears fixed' are excluded. |
| `fail_on_unanchored` | `true` | Count unanchored findings (findings that could not be attached to a diff line) toward `fail_on`. They persist across incremental runs (recorded in the summary comment) until their file is re-reviewed or a full review replaces them. Stored findings are capped (lowest severity dropped first and logged) to keep the comment marker under budget. Set to `false` to only gate on anchored inline findings. |
| `post_review` | `true` | Set to `false` to print the review to the job log without posting it. With `false`, carried inline findings still count toward `findings_json` and `fail_on` but only for files not re-reviewed this run (none on a full review); their posted comments remain but do not count. |
| `incremental` | `true` | On pushes to an already-reviewed PR, only re-review changed files. Set `false` to review the full diff every run (more tokens; `findings_json` covers the diff up to 100 KB; skipped files add no new entries, but their earlier inline comments are carried). |
| `verify` | `false` | Run a second self-critique pass at temperature 0 before posting: the model re-reads the diff and drops findings it cannot point at; on failure the original findings are posted with a warning. Verify tokens count toward the usage footer. The summary text comes from the first pass and is not re-checked. |
| `max_total_tokens` | unset | Maximum total tokens (review + verify) to spend in one run; unset means unlimited. Before each chunk request, usage so far is compared against this budget and any remaining chunks are skipped when exhausted. Skipped files are listed in the summary under "Not reviewed (budget)", a warning is logged, and `budget_exhausted` is set. A budget-exhausted run omits the incremental baseline so the next run is a full review (raise the budget if it keeps tripping at the same chunk). |
| `review_drafts` | `false` | Set to `true` to review draft pull requests like ready ones. When `false` (default), draft PRs exit early with a log line without spending model calls. A workflow-level `draft == false` condition is redundant for model spend when this is `false`, but still avoids starting a runner on draft pushes; remove it only with setting this to `true`. The `ready_for_review` trigger behaviour is unchanged. |

## The Ollama host and TLS

The Ollama API key is sent as a bearer token with every request, so `ollama_host` is validated
before any request is made:

- The host must use `https://`. Plain `http://` is only accepted for loopback addresses
  (`localhost`, anything under `127.0.0.0/8`, or `[::1]`), which is meant for a local Ollama
  server during development, e.g. `ollama_host: http://localhost:11434`.
- The URL must be valid and must not embed credentials (`https://user:pass@host` is rejected).
- Redirects are followed only within the same origin. If the API answers with a redirect to a
  different origin, the request is refused rather than re-sending the key there.

Anything else fails the action at startup with a clear error, before any network call is made.

## Outputs

| Output | Description |
| --- | --- |
| `summary` | The model's overall summary; the draft-skip message on a draft skip; empty on a no-op or other early exit. |
| `findings_count` | Anchored findings reported as inline comments this run (posted or kept); `0` on draft skips, no-ops and early exits. |
| `comment_id` | ID of the summary comment, or empty when none was posted (`post_review: false`, a draft skip, a no-op, or an early exit). |
| `failed` | `true` when a finding (anchored, unanchored unless `fail_on_unanchored` is false, or carried) reaches `fail_on`. Unreadable persisted state fails closed when `fail_on` is set; draft skips, no-ops and early exits re-evaluate the gate. |
| `budget_exhausted` | `true` only when `max_total_tokens` stopped remaining chunks; `false` otherwise. |
| `findings_json` | Single-line JSON (`path`, `line`, `end_line` if any, `severity`, `title`, `body`). On a review: current anchored/unanchored findings plus carried inline findings from files not re-reviewed. On draft skips, no-ops and early exits: carried inline plus persisted unanchored findings (and `failed` re-evaluates against them); if persisted state is unreadable, nothing is re-emitted and `failed` fails closed. Carried/unanchored entries can exceed `findings_count`; unanchored `line` is the model's claim, not an anchor. Excludes `verify` drops; sanitised like comments; threads the action marked 'appears fixed' are excluded. Always valid JSON (`[]` when empty, even `post_review: false`). Bounded to 100 KB (Linux ~128 KiB; Windows ~32K chars - use a file there): drop entries whose non-body fields overflow, then lowest-severity to fit, truncating a lone body; else `[]`. Comments stay; warn on drop or truncation. |


### Using `findings_json` downstream

Give the [Setup](#setup) review step `id: review` and `incremental: false`, then add the step below, keeping the workflow's `if`, `concurrency`, `timeout-minutes` guards:

```yaml
      - id: review
        uses: mlk/ollama-review-action@c009a6bb12b6ddec409d41b561b780a5d080c458 # v1
        with:
          model: glm-5.3
          # The gate must see every finding, not just the latest delta - see `incremental` under Inputs.
          incremental: false
        env:
          OLLAMA_API_KEY: ${{ secrets.OLLAMA_API_KEY }}

      - name: Block critical findings in payments
        env:
          FINDINGS_JSON: ${{ steps.review.outputs.findings_json }}
        run: |
          node -e '
            const findings = JSON.parse(process.env.FINDINGS_JSON);
            const blocking = findings.filter(
              (finding) =>
                ["critical", "blocker"].includes(finding.severity) &&
                finding.path.startsWith("src/payments/"),
            );
            if (blocking.length > 0) {
              console.error(
                `Blocking findings:\n${blocking
                  .map((finding) => `- [${finding.severity}] ${finding.path}:${finding.line} ${finding.title}`)
                  .join("\n")}`,
              );
              process.exit(1);
            }
          '
```

`fail_on`/`failed` is authoritative; `findings_json` omits `verify`-dropped, skipped, and size-bound findings. This example sets `incremental: false` (see tradeoff) so the gate sees a full review's findings except size-bound drops; that review replaces persisted unanchored ones. Default incremental and no-op runs also emit carried findings. Skipped files (max_files, exclude_paths, missing patch, budget exhaustion) add no new entries, but their earlier inline comments are carried; on reviewed files a run re-matches earlier comments (kept if the finding still reproduces, else resolved or replied to). Strict gates should check `budget_exhausted`.


## Blocking a pull request

```yaml
- uses: mlk/ollama-review-action@c009a6bb12b6ddec409d41b561b780a5d080c458 # v1
  with:
    model: glm-5.3
    fail_on: critical
  env:
    OLLAMA_API_KEY: ${{ secrets.OLLAMA_API_KEY }}
```

The review posts first; the job fails if the model reports a finding at or above the threshold, including unanchored "Other observations" findings (set `fail_on_unanchored: false` to gate only on inline findings). If `fail_on` is set and persisted state cannot be read on an early-return path, the gate fails closed rather than passing. Draft skips re-evaluate carried findings and re-emit them in `findings_json`. Keep `ready_for_review` in every trigger whose PRs can turn ready: without it (or a later push), a draft-push run stays as the head SHA's status check with no ready-state review, and with a job-level `draft == false` guard the skipped job still satisfies the required check - only `ready_for_review` prevents this either way. Combine with a required status check to block merges.

## Review profiles

The `profile` input selects a named focus for the review instead of writing the same instructions by hand every time:

| Profile | Focus |
| --- | --- |
| `default` | Balanced review across correctness, security, reliability, performance and maintainability. |
| `security` | Vulnerabilities: injection, broken access control, secrets, unsafe defaults and crypto, plus correctness bugs with a security impact. |
| `performance` | Algorithmic and I/O efficiency: quadratic behaviour, N+1 queries, blocking work on hot paths, unbounded growth, waste. |
| `maintainability` | Structure: duplicated logic, misleading names and abstractions, dead code, missing error context, hidden coupling. |

Every profile keeps the same honesty rules (no findings you cannot point at in the diff, no invented facts, no padding) and the same line-anchoring and output format. Only the "look for" section of the system prompt changes.

`profile` and `prompt` compose: the profile picks the system prompt, and `prompt` is appended after it as extra instructions. For example, a security review that also cares about backwards compatibility:

```yaml
- uses: mlk/ollama-review-action@c009a6bb12b6ddec409d41b561b780a5d080c458 # v1
  with:
    model: glm-5.3
    profile: security
    prompt: |
      Our public API must stay backwards compatible.
      Pay special attention to the webhook handlers.
```

An unknown `profile` value fails the action at startup with the list of valid values.

## Customising the review

The reviewer automatically reads `AGENTS.md` and `README.md` from the base commit of the pull request and treats them as project context, so the conventions you document there are applied without having to repeat them per review. Change the list with `context_files` (for example add `CONTRIBUTING.md`), or set it to `none` to disable.

You can also add one-off instructions with the `prompt` input:

```yaml
- uses: mlk/ollama-review-action@c009a6bb12b6ddec409d41b561b780a5d080c458 # v1
  with:
    model: glm-5.3
    prompt: |
      Our API must stay backwards compatible.
      Focus on database migrations and transaction handling.
      Ignore changes to generated files.
```

## How it works

1. The action fetches the changed files and their patches from the GitHub API and parses each hunk, tracking line numbers in both the old and new revision. It also reads the files listed in `context_files` (`AGENTS.md` and `README.md` by default) from the base commit - so a pull request cannot inject its own guidance - to give the model the project's own conventions.
2. The diff is rendered with explicit line numbers, so the model can point at a specific line instead of guessing.
3. Diffs larger than `max_diff_chars` are split into chunks and reviewed in separate requests; the findings are merged afterwards.
4. The model returns JSON (`summary` + `findings`). The action parses it, tolerating markdown fences and reasoning blocks. When `verify: true`, a second temperature-0 pass re-checks the findings against the diff and drops unsupported ones; if that pass fails, the original findings are kept. When `max_total_tokens` is set, each chunk checks accumulated token usage first and skips remaining chunks once the budget is reached.
5. Each finding is anchored to a line GitHub accepts a comment on. Findings that land on a line outside the diff are either snapped to the nearest valid line or listed in the summary under "Other observations". Files that were skipped (missing patch, excluded by pattern, over `max_files`, zero reviewable lines, or deleted), plus files whose diff alone exceeds `max_diff_chars` and was therefore only partially reviewed, are listed under "Not reviewed" (up to 20 entries, with any overflow noted; the full list is in the job log). If every changed file is skipped, the action exits without posting a review summary and the reasons remain in the job log.

Before posting, model output is sanitised: action markers are stripped, external markdown images are neutralised into links (images inside fenced code blocks and single-line code spans are preserved; raw `<img>` tags are removed everywhere outside fenced code blocks), and findings/suggestions are labelled as model-generated.
6. The summary is posted as a sticky pull request comment and each finding is posted as an inline review comment on the changed line.
7. When the pull request is pushed to again, the action compares the head commit and merge base against the values recorded in the summary comment and re-reviews only the files that changed since then; the rest of the pull request is left alone. If the base was rewritten or retargeted it falls back to a full review. The previous summary comment is edited in place; on re-reviewed files, findings that still reproduce keep their comment, and stale threads get an "appears fixed" reply and are resolved via `resolveReviewThread` when permitted, so stale reviews never pile up; the summary reports the resolved and reply-only counts.

## Incremental re-reviews

On a `synchronize` event the action does not blindly re-review the whole pull request. It records the head commit SHA and the merge base of the base...head comparison it reviewed in the sticky summary comment, and on the next run compares them against the current head and merge base:

- Files that changed since that commit are re-reviewed; the rest keep the findings from the previous review.
- Inline comments on non-re-reviewed files remain. On re-reviewed files, findings that still reproduce (same file, nearby line, similar title, same severity) keep their comment while its thread is open (a matched finding in a resolved or replied thread gets a fresh comment), and stale threads get an "appears fixed" reply and are resolved via `resolveReviewThread` when permitted; the summary reports the resolved and reply-only counts.
- If the branch history was rewritten (a force-push or rebase), or the comparison fails for any reason, the action logs why and falls back to a full review instead of erroring.
- If the merge base moved in a way that invalidates the baseline - the old merge base is no longer an ancestor of the new one (the base was force-pushed, rebased, or the pull request was retargeted to an unrelated base) - the action logs why and falls back to a full review. A retarget to a base whose merge base still descends from the old one continues incrementally, re-reviewing files changed in either the merge-base delta or the head delta.
- A base that only advanced normally (including a merge of the base branch into the pull request) does not trigger a full review; it continues from the previous head, as long as the old merge base is still an ancestor of the new one.
- The first review on a pull request, a legacy summary marker without a recorded merge base, or a missing previous summary comment is always a full review; the marker then records the merge base going forward.
- Pushing with no new commits is a no-op only if the merge base is also unchanged: the recorded head SHA and merge base match and the action exits without calling the model.
- A run that exhausts `max_total_tokens` does not record a new incremental baseline, so the next run falls back to a full review and can pick up the files skipped for budget.
- Set `incremental: false` to always review the full diff.

Note that the action only runs on pull request events. A base-only change (a base rewrite or retarget with no new push to the head) produces no run of its own; the fallback to a full review happens on the next run that does occur.

## Troubleshooting

**"Input \"model\" is required"** - pass a `model` input. The action ships without a default model on purpose.

**"No Ollama API key found"** - make sure the secret is named `OLLAMA_API_KEY` and is passed via `env:` on the step.

**401 from Ollama** - the key is wrong or expired. Check <https://ollama.com/settings/keys>.

**"Model not found"** - the model id must match one from <https://ollama.com/search?c=cloud> and be available to your account.

**The review has no inline comments** - GitHub omits the patch for very large diffs, and only lines that appear in the diff can be commented on. Those files are skipped and listed in the job log. Raise `max_diff_chars` or lower `max_files` to focus the review.

**Timeouts on large pull requests** - the default request timeout is 3 minutes (`ollama_timeout_ms: 180000`). Raise `ollama_timeout_ms`, split the work by lowering `max_diff_chars`, or use a faster model.

## Development

```bash
npm install
npm run lint        # eslint
npm run typecheck   # tsc --noEmit
npm test            # unit tests
npm run coverage    # unit tests with a coverage report and thresholds
npm run build       # bundle to dist/index.js with ncc
```

`dist/` is committed because GitHub Actions runs the bundled JavaScript directly. After changing anything under `src/`, run `npm run build` and commit the updated bundle - CI fails if `dist/` is out of date.

`npm run coverage` enforces a floor of 85% line coverage, 78% branch coverage and 85% function coverage over `src/`, so a change that quietly drops the tests fails the build. `src/main.ts` is excluded because it is only the entrypoint that calls `run()` and reports failures.

### Cutting a release

```bash
git fetch origin && git switch main && git pull
git tag -fa v1 -m "v1"   # move the existing annotated tag to the merge commit
git push origin v1 --force
```

`v1` is a moving tag - it always points at the release commit. Do not create per-release tags. Then open a pins PR that bumps the pinned SHA in `README.md` and `.github/workflows/self-review.yml` to the commit the tag points at, applies any deferred example updates marked with `pins PR:` (removing those markers), and removes any pinned-release caveats. CI fails if those two pins drift apart.

```bash
gh api repos/mlk/ollama-review-action/commits/v1 --jq .sha
```

## License

MIT
