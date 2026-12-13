# Passkey-First Sign-In Implementation Plan

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**Goal:** Replace the Social/Manual/Wallet sign-in pad with a ranked, passkey-first pad and count method choices anonymously.

**Architecture:** Pull the pad HTML builder out of the 20k-line `src/ui.ts` into a pure, tested `src/signin-pad.ts` (icons injected so it has no ui.ts dependency). `ui.ts` keeps every existing `data-new-passki-*` click handler; only the category handler changes. A new `/api/signin-stat` route writes one Workers Analytics Engine data point per choice.

**Tech Stack:** TypeScript, bun:test, Hono on Cloudflare Workers, Workers Analytics Engine.

**Spec:** `docs/superpowers/specs/2026-12-12-passkey-first-signin-design.md`

## Global Constraints
- Work in `/home/brandon/Dev/Sui-Dev/Projects/SKI-release` (branch `feat/passki-v2-unified-ui-x402`) — it is what passki.xyz serves.
- Reuse existing attributes unchanged: `data-new-passki-brave`, `data-new-passki-waap="<google|twitter|discord|github|email|phone>"`, `data-new-passki-ext`, `data-new-passki-open-url`, `data-new-passki-import`, `data-waap-wallet`.
- No new auth path; no private keys; no per-user/IP data in the stat (method + day only).
- Copy: "Continue with passkey", "Google", "More", "I already have a wallet", "Import a key (advanced)".
- Build & deploy: `bun run build && npx wrangler deploy` (never `bun run deploy`).

## Review Focus
- Wallet-browser on mobile (Slush/Phantom in-app): wallet row must still list detected wallets → covered in Task 1 test `wallet view lists detected wallets`.
- No wallets detected: wallet view falls back to Slush/Backpack/Suiet open-links → Task 1 test.
- Hostile wallet name (`<img onerror>`) in detected list must be escaped → Task 1 test.
- Bogus stat method (`"<script>"`, 10KB body) rejected with 400, never written → Task 3 tests.
- Stat beacon failure must never block sign-in (fire-and-forget `sendBeacon`, wrapped in try) → Task 2 step.

---

### Task 1: Pure pad builder

**Files:**
- Create: `src/signin-pad.ts`
- Test: `src/signin-pad.test.ts`

**Interfaces:**
- Produces:
  ```ts
  export type SigninPadView = 'main' | 'more' | 'wallet';
  export interface SigninPadIcons { passkey: string; google: string; x: string; discord: string; github: string; email: string; phone: string; slush: string; backpack: string; suiet: string; }
  export interface SigninPadOptions {
    waapWalletName: string;
    view?: SigninPadView;                              // default 'main'
    extWallets: { name: string; icon?: string }[];
    isMobile: boolean;
    walletHeading: string;                             // 'Wallet' | 'In-App Wallet' | 'Open In'
    icons: SigninPadIcons;
  }
  export function buildSigninPadHtml(o: SigninPadOptions): string;
  ```
  Category buttons use `data-new-passki-cat="more" | "wallet"`; back button `data-new-passki-back`.

- [ ] **Step 1: Write failing tests** (`src/signin-pad.test.ts`, bun:test) with a stub icon set:
  - `main view leads with passkey`: html contains `data-new-passki-brave`, text `Continue with passkey`, and its index is lower than `data-new-passki-waap="google"`.
  - `main view has one-tap Google, More, wallet row, import link`: contains `data-new-passki-waap="google"`, `data-new-passki-cat="more"`, `data-new-passki-cat="wallet"`, `data-new-passki-import`, `Import a key (advanced)`; does NOT contain `data-new-passki-waap="twitter"`.
  - `more view lists the rest`: view `'more'` contains twitter, discord, github, email, phone `data-new-passki-waap` values and `data-new-passki-back`.
  - `wallet view lists detected wallets`: extWallets `[{name:'Slush Wallet'}]` → contains `data-new-passki-ext="Slush Wallet"`.
  - `wallet view falls back to store links`: extWallets `[]` → three `data-new-passki-open-url` entries.
  - `escapes wallet names`: name `<img src=x onerror=1>` → html does not contain `<img src=x`.
- [ ] **Step 2:** `bun test src/signin-pad.test.ts` → FAIL (module not found).
- [ ] **Step 3:** Implement `buildSigninPadHtml` in `src/signin-pad.ts` (own local `esc`). Main view markup: `.ski-sp` root; `.ski-sp-primary` button; `.ski-sp-row` with Google + More; `.ski-sp-wallet` row button; `.ski-sp-import` text-link button.
- [ ] **Step 4:** `bun test src/signin-pad.test.ts` → PASS.
- [ ] **Step 5:** Commit `Passkey-first sign-in pad: pure builder + tests`.

### Task 2: Wire pad into ui.ts + styles

**Files:**
- Modify: `src/ui.ts` (`buildNewPasskiPadHtml` ~L2318–2405, create-waap detail block ~L2430–2455, `[data-new-passki-cat]` handler ~L20702, the four `npWaapTile`/`npBraveTile`/`npExtTile`/`npImportTile` handlers)
- Modify: `public/styles.css` (append `.ski-sp*` rules; delete `.ski-np-footer-row` / `.ski-np-title-badge` rules ~L10069–10106)

**Interfaces:**
- Consumes: `buildSigninPadHtml`, `SigninPadView` from Task 1; `POST /api/signin-stat` from Task 3 (body `{"method": SigninMethod}`).

- [ ] **Step 1:** `buildNewPasskiPadHtml(waapWalletName, view?: SigninPadView)` becomes a thin wrapper calling `buildSigninPadHtml` with `detectWalletBrowserEnv()` values and the existing `SOCIAL_ICON_*` / `WALLET_ICON_*` constants. Drop `NewPasskiCategory`.
- [ ] **Step 2:** Category handler accepts `'more' | 'wallet'`.
- [ ] **Step 3:** Create-waap detail: remove the `.ski-np-footer-row` (duplicate "● New Passki" badge + Import Key button); import now lives in the pad.
- [ ] **Step 4:** Add `function recordSigninChoice(method: string): void` — `try { navigator.sendBeacon('/api/signin-stat', JSON.stringify({ method })) } catch {}`; call it first thing in the brave (`passkey`), waap (`rawMethod`), ext (`wallet`), open-url (`wallet`) and import (`import`) handlers.
- [ ] **Step 5:** Styles: primary = full-width green filled button 48px tall; Google/More = two equal outline buttons; wallet row = plain row with chevron; import = small muted underlined text. Use existing color tokens from `.ski-np-cat-row`.
- [ ] **Step 6:** `bun test` → all pass; `bun run build` → succeeds.
- [ ] **Step 7:** Visual check: `npx wrangler dev` locally, Playwright screenshot at 1280×860 and 390×844; confirm no overlap, passkey on top, single "New Passki".
- [ ] **Step 8:** Commit `Sign-in screen: passkey first, Google one tap, rest under More; fix footer overlap`.

### Task 3: Anonymous sign-in method counter

**Files:**
- Create: `src/server/signin-stat.ts`, `src/server/signin-stat.test.ts`
- Modify: `src/server/index.ts` (route), `wrangler.jsonc` (`"analytics_engine_datasets": [{ "binding": "SIGNIN_STATS", "dataset": "passki_signin" }]`)

**Interfaces:**
- Produces:
  ```ts
  export const SIGNIN_METHODS = ['passkey','google','twitter','discord','github','email','phone','wallet','import'] as const;
  export type SigninMethod = typeof SIGNIN_METHODS[number];
  export function parseSigninMethod(body: unknown): SigninMethod | null;
  export function handleSigninStat(rawBody: string, ds?: { writeDataPoint(p: { blobs: string[]; indexes: string[] }): void }): { status: 204 | 400 };
  ```
- [ ] **Step 1: Failing tests:** `parseSigninMethod({method:'passkey'})` → `'passkey'`; `{method:'<script>'}` → null; `'nope'` → null; `handleSigninStat` with a 10_000-char body → 400 and no write; valid body → 204 and exactly one `writeDataPoint({blobs:['passkey'],indexes:['passkey']})`; missing dataset → 204, no throw.
- [ ] **Step 2:** `bun test src/server/signin-stat.test.ts` → FAIL.
- [ ] **Step 3:** Implement (reject bodies > 256 bytes before JSON.parse).
- [ ] **Step 4:** Route `app.post('/api/signin-stat', …)`: `rpcRateCheck(c,'signin-stat')` then `handleSigninStat(await c.req.text(), c.env.SIGNIN_STATS)`; respond with status only.
- [ ] **Step 5:** `bun test` → PASS.
- [ ] **Step 6:** Commit `Anonymous sign-in method counter on Workers Analytics Engine`.

### Task 4: Ship

- [ ] **Step 1:** `bun run build && npx wrangler deploy` → deploy succeeds.
- [ ] **Step 2:** Screenshot https://passki.xyz desktop + mobile; open the pad; confirm layout.
- [ ] **Step 3:** `curl -s -o /dev/null -w '%{http_code}' -X POST https://passki.xyz/api/signin-stat -d '{"method":"passkey"}'` → `204`; with `{"method":"x"}` → `400`.
