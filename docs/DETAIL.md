# PaddleOCR API

Registers the `paddleocr_parse` tool. It submits a file URL or a workspace file to the PaddleOCR AIStudio job API, polls until the job finishes, and returns the parsed Markdown plus result image URLs.

## Open-ended accounts

Accounts are discovered on every call from two sources (configured credentials only):

1. `config.accounts` in `cordis.patch.yml`: `{ [accountId]: credentialRef }` for arbitrary custom names.
2. Numbered credential convention: `PADDLEOCR_AISTUDIO_ACCESS_TOKEN` (`account1`), `PADDLEOCR_AISTUDIO_ACCESS_TOKEN_2` (`account2`), `_3`, … up to `_32`.

Adding a new account only requires storing `PADDLEOCR_AISTUDIO_ACCESS_TOKEN_N` (or adding a `config.accounts` mapping) in DSH credentials; no plugin code change is needed. Tokens are read from `ctx.credentials` at call time and never stored in configuration or conversation.

## Account modes — exact semantics

- `account` omitted or `"auto"`: **sequential failover**. Tries configured accounts in discovery order (so `account1` is used first when healthy). Switches to the next account **only** on quota/rate-limit failures (`isQuotaFailure`: HTTP 429, HTTP 403, or error text matching `quota|limit|balance|insufficient|配额|余额|次数`). Timeouts, HTTP 413, ordinary HTTP 500, network errors and other failures throw immediately without switching. Switching happens per call, so across separate calls `auto` does not balance load.
- `account: "<id>"` (specific id): **single account, no failover**. Any failure throws immediately.
- `account: "all"` or `accounts: ["id1", "id2", …]`: **parallel duplicate submission**. The same document is submitted to every listed account concurrently. This consumes N× quota, returns N independent results (not merged, not deduplicated), and does **not** make one document finish faster. Per-account errors are caught into `jobs[i].error` instead of throwing, provided at least one account succeeds; if all fail, the call throws. `accounts` in the return value lists the requested target accounts (including failed ones), not only successful ones.

### Correct concurrency for batches

Throughput for many files comes from running **different files** concurrently (multiple `paddleocr_parse` tool calls in one turn), not from multi-account parameters on one file. Each concurrent call must use its own distinct `save_dir`, because every run writes `doc_0.md`, `doc_1.md`, … and concurrent runs sharing a directory overwrite each other. Account choice per file is independent: `auto` favors the first healthy account (good for automatic quota fallback), explicit account ids pin load to chosen accounts (caller handles retries).

Tokens and result files: `save_dir` writes `doc_<i>.md` and `image_<i>.jpg` (images flattened, markdown `<img>` references are not rewritten). Relative `save_dir` paths must stay inside the session workspace.

Pass exactly one of `file_url` (HTTP(S) URL) or `file_path` (path in the session workspace). `save_dir` is supported with `file_path` only; with `file_url` it fails with a `scope` reference error.
