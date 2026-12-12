# Passki Presentation Audit Log

A running log of how Passki reads to a hiring manager or staff engineer who has about 60 seconds (Brave, Stripe/Bridge, Coinbase, MoonPay, Cloudflare, WorkOS, Blockstream). Each pass records a baseline, what shipped, and the backlog. Times are America/New_York.

---

## Pass 1 — 2026-12-12

### Production safety check (do this before every deploy)

- Cloudflare Worker `dotski` (passki.xyz): latest deployment **2026-12-12 03:23 ET** (version 3596, `source: wrangler`, from Brandon's account). Before that came eight deploys between Dec 10 23:17 and 23:46 ET. All of them are **newer than anything on GitHub**: the newest GitHub commit at the time was `03f9239`, Dec 10 22:16 ET.
- The live `?v=` cache buster is an epoch value (`1797063825` = Dec 12 03:23 ET). The build script only falls back to an epoch outside a git checkout, so production was built from a local tree that is not on GitHub.
- Route diff, deployed bundle vs `03f9239`:
  - **Only in production:** `/ai`, `/api/ai/v1/{models,usage,chat/completions}`, `/pay-per-use`, `/api/license/*`, `/user`, `/api/latest_vaas`
  - **Only on GitHub:** `/brave` plus debug routes (`/api/pokedex/*`, `/api/thunder/*`, `/api/cache/debug-*`, etc.)
  - Production deliberately removed `/brave`: the bundle has no `renderBraveDemoHtml`.
- **Verdict: do not deploy from GitHub.** It would roll back the AI, license and pay-per-use features and bring back debug routes. Push the local production tree first, or merge this pass's branch into it, then deploy from there.

```bash
# Who/what is live (needs a Cloudflare token with Workers read):
#   GET /accounts/{acct}/workers/scripts/dotski/deployments
curl -s https://passki.xyz/ | grep -o 'v=[0-9a-f]*' | head -1   # epoch => built outside git; short hash => matches a commit
```

### Baseline findings (before Pass 1)

| Check | Result |
|---|---|
| `passki.xyz/brave` | **404** (plain text). It is linked from the README, ARCHITECTURE.md, `/check`, `/spend`, and the submitted Brave cover letter. `/brave/` falls back to the homepage. |
| Homepage console | ~25 `[ski] … hook installed` lines plus "Lit is in dev mode" |
| `ski.js` | 9.44 MB raw / 2.92 MB brotli (live). 7.20 MB when built from `03f9239`. |
| OG image | 512×512 logo with `twitter:card=summary`, which renders as a small preview |
| Inbox | `/inbox` says "coming soon", but `/u/:handle` showed a live-looking "x402 Inbox" card and the README linked "Paid Inbox" |
| GitHub `master` | Behind the feature branch, so `/developers` → `master/packages/passki-agent` returned **404** |
| README | Started with a dense badge wall; `npx -y @passki/mcp` doesn't work (the package isn't on npm) |
| Claims vs FACTS.md | 494/486 tests (actual: 526); "225+ releases, 38K+/yr" (actual: 227 / 39,482); "20 SQLite Durable Objects"; "Due-Diligence", "acquisition-grade" and "acquihire" framing |
| Repo description | Started with "Tokenless…" |

### Shipped in Pass 1

| Commit / action | What | Live? |
|---|---|---|
| `03f9239` (fast-forward `master`) | Merged `feat/passki-v2-unified-ui-x402` into `master` | GitHub `master/packages/passki-agent` 404 → **200** |
| `8f9c5a1` (`master`) | README rewrite (pitch, live-link table, 15-line quickstart); claims aligned; inbox marked planned; BRAVE_PROPOSAL.md rewritten as independent design notes; acquihire/due-diligence framing removed; workbench links → `/brave-pay` | GitHub only |
| `gh repo edit` | New description: "Passkey wallet with one free name (you.passki.eth) across Sui, Ethereum, Base, Solana, Bitcoin and TRON — no seed phrase, optional ML-DSA-65 post-quantum signing, Sign in with Passki, ERC-5564 stealth." | Yes |
| `arbuthnot-eth/arbuthnot-eth@f465817` | Profile README: "19 SQLite-backed Durable Objects" → plain summary with "backends on Cloudflare" | Yes |
| `819b6f2` (branch `polish/presentation-pass-1`) | `--production` build (no Lit dev mode); 25 dev-hook logs gated behind `localStorage['ski:debug']='1'`; 1200×630 `public/assets/og-card.png` + `summary_large_image`; inbox card removed from `/u/:handle`; `paidInboxStatus: 'planned'` in resolver + MCP; llms.txt updated | **Not deployed** (see the safety check) |

Metrics, Pass 1 (local build of `819b6f2`):
- `bun test`: **526 pass / 0 fail**, 57 files, 1,905 assertions
- `tsc --noEmit`: 262 errors, the same as baseline (no new errors)
- `ski.js`: 7,202,497 → 7,157,553 bytes; Lit dev-mode strings 2 → 0
- Hook-install `console.log` calls that run at startup: 25 → 0 (the text is still in the bundle and logs when `ski:debug=1`)

### Live status after Pass 1 (2026-12-12 ~08:10 ET)

| URL | Status |
|---|---|
| `/`, `/brave-pay`, `/developers`, `/u/brando`, `/check`, `/check/brando.passki.eth`, `/api/agent/resolve/brando`, `/api/stealth/roundtrip/brando` | 200 |
| `/brave` | **404, still blocked**: needs a Worker deploy from the production tree or a zone Redirect Rule. The Cloudflare connector token returned 403 on zone rulesets. |
| GitHub `master/packages/passki-agent`, `ARCHITECTURE.md`, `BRAVE_PROPOSAL.md` | 200 |

### To finish Pass 1 (Brandon's machine)

1. In the local production repo: `git fetch && git merge origin/master origin/polish/presentation-pass-1`, then push.
2. Fix `/brave` in that tree with either option below, then `bun test && bun run build && npx wrangler deploy`:
   - **(a)** Restore the workbench route: `app.get('/brave', …renderBraveDemoHtml…)` and keep `"/brave"` in `wrangler.jsonc` `run_worker_first`.
   - **(b)** Redirect it: `app.get('/brave', (c) => c.redirect('/brave-pay', 301));`
   - Alternative with no code change: Cloudflare dashboard → passki.xyz → Rules → Redirect Rules → `/brave` → `https://passki.xyz/brave-pay` (301).
3. Re-run the verification block below.

### Backlog for Pass 2

- **Visual pass:** headless Chrome on the agent box hangs, even on `about:blank`. Take 1366×900 and 390×844 screenshots of `/`, `/developers`, `/brave-pay`, `/u/brando` and `/check` from a working browser.
- **Code-split `ski.js`:** `bun build --splitting` produces 183 chunks with a ~2 MB largest chunk. That needs `--entry-naming`, a cache-buster update for the entry, and a check that `package.json` exports still resolve. Lazy-load WaaP (~0.97 MB chunk), IKA WASM and the Walrus/Seal paths on first use.
- **Publish `@passki/mcp`** (and `@passki/agent`) to npm so the one-line MCP config works, then restore `npx` in the README.
- **One guided 60-second demo path:** sign in → name on every chain → USDC/x402 pay, possibly a trimmed `/brave-pay`.
- **Remaining console noise:** a few `[.SKI]` WaaP and zkLogin lines from other modules.
- **Consistent chain list:** the homepage pitch names 4 chains, while the README and OG card name 6.
- **Commit hygiene:** consider conventional commit titles for public-facing work. The Pokémon codenames read as noise to outside reviewers.
- **STRATEGY.md** still describes job-search routes. Consider moving it out of the public repo.

### Verification commands

```bash
for p in / /brave /brave-pay /developers /u/brando /check /check/brando.passki.eth /api/agent/resolve/brando /api/stealth/roundtrip/brando; do
  printf '%s %s\n' "$(curl -s -o /dev/null -w '%{http_code}' https://passki.xyz$p)" "$p"; done
curl -s -o /dev/null -w '%{http_code} github master/packages/passki-agent\n' https://github.com/arbuthnot-eth/passki/tree/master/packages/passki-agent
curl -s https://passki.xyz/ | grep -E 'og:image"|twitter:card'
curl -s https://passki.xyz/api/agent/resolve/brando | grep -o '"paidInboxStatus":"[a-z]*"'
curl -s -H 'Accept-Encoding: br' -o /dev/null -w 'ski.js br bytes %{size_download}\n' "https://passki.xyz/dist/ski.js"
bun test && bun run build && grep -c 'Lit is in dev mode' public/dist/ski.js   # expect 0
```


---

## Addendum — 2026-12-12 (~08:15 ET): `/brave` redirect shipped without touching `dotski`

- `passki.xyz` and `www.passki.xyz` are Worker **Custom Domains** for `dotski`; there is also a zone route `*.passki.xyz/*` → `dotski`. Per Cloudflare docs, a Route takes precedence over a Custom Domain on the same hostname.
- Added a separate tiny Worker `passki-brave-redirect` and two routes: `passki.xyz/brave` and `www.passki.xyz/brave` → that Worker, which returns `301 → https://passki.xyz/brave-pay`.
- `dotski` was **not** modified: its latest deployment is still version `7370c478` (2026-12-12 03:23 ET).
- Verified live: `/brave` and `www/brave` → 301 `/brave-pay`; `/`, `/ai`, `/brave-pay`, `/developers`, `/u/brando` and `/brave/` → 200.
- Rollback: delete the two Worker routes (zone `passki.xyz` → Workers Routes) and the `passki-brave-redirect` script. If `/brave` is later restored inside `dotski`, remove these routes first or they will shadow it.
- Cloudflare connector permissions: Workers read/edit and zone Workers-routes edit work; zone rulesets (Redirect Rules) return 403.
