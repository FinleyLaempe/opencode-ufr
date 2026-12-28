# CLAUDE.md — opencode-ufr

Local gateway + opencode plugin for Uni Freiburg's Open WebUI API
(`openwebui.uni-freiburg.de`). Replaces the author's former self-hosted
LiteLLM proxy. Public repo — anything committed is published.

Design notes (spec, plan) are kept outside the published tree
(`docs/superpowers/`, local only) — agents should not expect them here.

## Commands

```bash
bun install
bun test                      # all tests, no network, no VPN, no keyring
bunx tsc --noEmit             # typecheck
OPENCODE_UFR_HOME=/tmp/ufr-dev bun src/daemon/main.ts   # run the daemon isolated
scripts/release.sh <version>  # bump package.json, commit, tag v<version>, push —
                              # .github/workflows/release.yml does the rest
```

Releases are tag-driven: the workflow verifies on ubuntu/macos/windows,
publishes to npm via OIDC trusted publishing (no `NPM_TOKEN` secret), then
creates the GitHub release with notes and the packed tarball. Approval
happens on npm's side (staged publish + 2FA), not in the Actions UI. The
workflow fails if the tag does not match `package.json`'s version.

`OPENCODE_UFR_HOME` puts config, state, cache and stats under one directory —
use it for every manual experiment so a real install is never touched.

## Layout

| path | what |
|---|---|
| `src/daemon/` | the gateway: `router.ts` is the request path, `daemon.ts` wires everything |
| `src/plugin/` | opencode plugin — only starts the daemon, registers the provider and watches /connect |
| `src/pi/` | omo (senpi/pi) extension — registers the provider, `/login unifreiburg`, `/ufr-logout`; loaded via `package.json` → `pi.extensions` |
| `src/shared/` | config, paths, secrets, connect + key lifecycle, models.json schema — used by daemon and plugin |
| `models.json` | maintained model facts, ships with the package — installs never pull it remotely (see below) |
| `scripts/` | `release.sh`, `probe-all-contexts.ts` (the primary CI probe), `import-overrides.ts`, measurement scripts `probe-*.py` (run inside the uni network or VPN) |
| `test/support/fake-ufr.ts` | fake UFR server — every behaviour below is reproduced there |

## UFR facts (measured — keep this table current)

| fact | measured |
|---|---|
| per-key bucket: **20 requests per 60 s, enforced again** — a key past 20 requests in 60 s gets 429 JSON `throttling_error` "Rate limit exceeded for end_user: … Limit type: requests. Current limit: 20", on free and OpenAI models alike. Gateway stats: zero 429s at 20–123 req/min per key 2026-11-16 … 12-08 (the bucket was off, as measured 2026-11-09), every minute above ~20 on one key drew 429s since 2026-12-18. Default `limits.keyRpm` is 19 again | 2026-12-18 (was 20/60 s on 2026-09-28, off 2026-11-09) |
| model list: the OpenAI ids lost their version — `openai/gpt-luna`, `openai/gpt-sol`, `openai/gpt-terra` (same in/out prices as gpt-6-luna / gpt-6.1-sol / gpt-6.1-terra; the old ids are aliases in models.json). Gone: glm-5.2, gpt-oss-120b, qwen-3.5-397b, qwen-3.6-27b, every versioned `openai/gpt-5.x`/`gpt-6.x`, gpt-5.3-codex | 2026-12-18 |
| one API key per UFR account → more throughput needs more accounts | 2026-09-28 |
| every 429 seen so far: bucket, model wall and daily $ cap share the `budget_exceeded` body, `Content-Type: text/plain`, **no `Retry-After`** (2026-09-28); the glm burst 429 of 2026-11-09 was JSON (`type: throttling_error`, "Limit resets at …") **with** `Retry-After: 60`, and the bucket 429 of 2026-12-18 has the same JSON body | 2026-09-28 / 2026-11-09 / 2026-12-18 |
| the daily-budget error has changed shape three times: 429 text/plain with the `budget_exceeded` marker (2026-09-28), 400 `ExceededBudget` detail carrying the Spend/Budget numbers (2026-10-07), and since 2026-11-13 a **422** whose JSON `error.type` carries `budget_exceeded` (no numbers anymore). The body marker is the stable tell and wins over every status rule — except a 429 keeps its rate_limited handling (the breaker reads UFR's walls there). A marker-carrying 429 is ambiguous, so the key pool only suspects the budget (short block) and blocks until 02:00 on a second budget signal within 15 min | 2026-11-13 / 2026-12-19 |
| the daily $ budget resets at **02:00 local**, not midnight (a key blocked over budget answered again at 02:00) | 2026-11-13 |
| cached prompt tokens: `usage.prompt_tokens_details.cached_tokens` is reported by glm-5.3-flash, deepseek-v4.1-flash and the OpenAI models; cached reads are **free** on glm and deepseek (portal), OpenAI cache write luna = $0.125/Mtok (declared price confirmed); uncached input is billed as cache writes at the input price (deepseek $0.10/Mtok, glm $0.05/Mtok since the 2026-12-19 price table) | 2026-11-09 / 2026-12-19 |
| the ~900 req/h pooled model-group wall is gone (README: verified 2026-10-06); not re-tested at higher volume | 2026-10-06 |
| **off the VPN every path answers `HTTP 200` + HTML "VPN erforderlich"** | 2026-09-28 |
| off the VPN the front proxy answers requests up to ~0.9 MiB with the VPN page (200) and **bodies over 1 MiB with an HTML `413 Request Entity Too Large`** (921 581 B → 200, 1 126 381 B → 413, unauthenticated POST) — a 413 means "VPN not connected", not "request too large"; no body size limit has been observed on the real route (780 KB bodies passed 2026-11-09) | 2026-11-10 |
| prices (UFR portal price table): local models are free except **GLM 5.3 Flash $0.05/$0.05** (was $0.10) and **DeepSeek V4.1 Flash $0.10/$0.10** (was $0.025); external at vendor list price (GPT-6.1 Sol $2/$10, Terra $1/$5, GPT-6 Luna $0.10/$0.50, Mistral 4 Large $0.68/$2.09, Mistral Large $0.50/$1.50, Codestral $0.30/$0.90). Cached reads still free: key1's gateway estimate at these prices ($1.92) matched the portal (37.82% of $5 = $1.89). Keys used outside the gateway can be full at the portal while the gateway estimates ~$1 — the local spend is a lower bound | 2026-12-19, portal |
| model groups: `ufr/reasoning-complex` = GLM 5.3 Flash and `ufr/coding-complex` = DeepSeek V4.1 Flash (portal table, self-identification, DeepSeek's own effort error) — **swapped** since 2026-11-11; `standard-reasoning-ufr` / `standard-coding-ufr` answer as those groups, `standard-chat-neu` as nemotron-3.5-super (aliases in models.json); `ufr/chat-standard` and `ufr/vision-standard` are listed but answer 400 "Invalid model name" | 2026-12-19 |
| output limit: vLLM caps `max_tokens` only at `max_model_len` (GLM/DeepSeek 1048576, inkling 256000; `max_tokens=131072` accepted). The old 16384 default cut off 42 GLM / 15 DeepSeek / 8 inkling answers in 14 days (completion_tokens at the cap) — likely the empty "no assistant output" turns at reasoning high | 2026-12-19 |
| no cost or rate-limit headers; streams send a `usage` chunk when `stream_options.include_usage` is set (`cached_tokens` now present, see above). The OpenAI models' usage also carries `cost` (USD per request, streamed too; matches the models.json prices exactly); free models (glm, gemma, deepseek) report no `cost` | 2026-11-09 / 2026-12-18 |
| `reasoning_effort` works (2026-11-11) but **each model accepts its own values**; others answer 400 `Unexpected reasoning effort` (deepseek: none/low/high/xhigh, qwen-3.8: none/low/medium/xhigh, mistral-small-4: none/high, mistral-large-4: not none, OpenAI + glm + most ufr/*: all six; re-measured 2026-12-18 for openai/gpt-luna/-sol/-terra: all six). `none` turns reasoning off (0 tokens, no block) — the old gpt-6.1-sol still spent ~24 tokens, gpt-sol spends 0. Measured set per model is `reasoning.efforts` in models.json | 2026-11-11 / 2026-12-18 |
| reasoning text: glm, deepseek, qwen, nemotron, kolibri return `reasoning_content` (also streamed) by themselves. **OpenAI models (via LiteLLM → Responses API) only report `reasoning_tokens`** — the text needs `reasoning_effort` set to a value other than none **plus** `reasoning_summary: "auto"` (without an effort: no text; with `none`: no text); luna streams it as `reasoning_content` before the answer, sol may return none for easy tasks; Mistral rejects the parameter with 422. The gateway adds it for models flagged `reasoning.summary`. **Since the version-less ids (openai/gpt-luna/-sol/-terra) no text comes back at all** — effort medium + `reasoning_summary: "auto"`, streamed and not, only `reasoning_tokens`; none of them is flagged | 2026-11-11 / 2026-12-18 |
| accuracy: the reasoning is used, not thrown away — "divisible by exactly one of 3 and 7 below 500" (=191), 8 runs each: luna 1/8 → 8/8, terra 3/8 → 8/8, deepseek 0/8 → 8/8 for effort none → high | 2026-11-11 |
| `403 litellm.PermissionDeniedError: Model is blocked` is per model (gemma-4-12b) and says nothing about the key; qwen3.5-9b answers 429 "No deployments available" | 2026-11-11 |
| portal shows spend only as % of the daily budget per key, two decimals — **$5/day since 2026-12-02**, $20/day before | 2026-12-02 |
| UFR's server clock runs ~70 s fast | 2026-09-28 |
| context probe: one oversized request is refused **before pricing** (740 ms, x-process-time 0) and names the exact limit — rejected probes are free and don't consume the key bucket | 2026-10-05 |
| IPsec on `fortivpn.uni-freiburg.de` (same host as SSL-VPN): IKEv1 aggressive mode, pre-shared key `homeoffice` (published by the RZ, not a secret), then XAuth. One login-free opening per DH group, IPv4, unprivileged source port to UDP 500: groups 20, 14 and 5 are answered; it picks AES-CBC-128, SHA2-256, auth method 65001 (XAUTHInitPreShared), life 86400; HASH_R verifies with `homeoffice`; the reply carries NAT-D and the NAT-T (RFC 3947), DPD, XAUTH, Unity and FortiGate vendor ids. One full login with a regular uni account: XAuth asks for user + password only, inner address from 10.23.0.0/16, phase 2 with PFS group 20 accepted, tunnel up in 251 ms, Open WebUI answers through it. Not measured: rekeying on the real gateway, administration accounts | 2026-12-28 |

## Rules

- **Never write, log or print a UFR key.** Keys live only in the OS keyring
  (`Bun.secrets`, service `opencode-ufr`). Error messages name the alias, never the value.
- **Tests never touch the real OS keyring.** `bunfig.toml` preloads
  `test/support/no-real-keyring.ts`, which swaps `Bun.secrets` for an in-memory
  store (a test once wiped the author's keys through `plugin.setup()`).
  `OPENCODE_UFR_HOME` does **not** isolate the keyring: a manual experiment
  that logs in or out writes the real `opencode-ufr` keys.
- **opencode and omo share one keyring; the last login/logout wins.**
  `keys-owner.json` in the state dir records which tool set the keys — the
  opencode plugin must consult it before wiping or re-applying.
- **Tests never talk to the real UFR.** New UFR behaviour → reproduce it in
  `test/support/fake-ufr.ts` first, then write the test.
- **No `Date.now()` inside `src/daemon/`** — take `now` from the deps so tests run on a fake clock.
- **No runtime dependencies.** Bun built-ins only; it must run on opencode's embedded Bun.
- **models.json ships with the package — installs never pull it remotely.** Every change must
  pass `bun test test/unit/models-file.test.ts test/unit/models-json.test.ts`;
  bump `updated`; put the measurement source in the entry's `note`.
- **The built-in VPN lives in `src/daemon/vpn/`** (SSL-VPN and IPsec behind the
  one `Tunnel` type of `tunnel.ts`; `manager.ts` picks by `vpn.protocol`); all
  upstream traffic flows through `src/daemon/transport.ts` — keep it that way.
- **CI runs on GitHub-hosted runners only.** Never self-hosted (fork PRs would run code on the runner's host).
- When a UFR fact is re-measured: update the table above, the spec's "Verified facts"
  (local spec, gitignored — skip if absent), and the fake UFR, in the same commit.
