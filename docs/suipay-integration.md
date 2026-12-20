# SuiPay (Sui Agent Payments) integration in Passki

Passki integrates with the **live** SuiPay package on Sui mainnet (Mysten's Sui Agent Payments). There is no Move fork and no MVR registration. Owners fund a shared spend account and grant an agent a budget-limited spending authority. The agent then pays HTTP 402 endpoints that speak the SuiPay MPP ("Payment") challenge, settling on chain from its grant.

The existing plain x402 USDC/SUI flow is unchanged and remains the default. SuiPay is only used when it is explicitly configured.

## Architecture

| Layer | File | What it does |
| --- | --- | --- |
| Shared protocol | \`src/suipay.ts\` | Mainnet constants, hash helpers, 16-shard \`RecipientRegistry\` derivation and lookup, owner PTB builders, delegate/payer PTB builders (including refund-vault variants), MPP 402 challenge/proof/receipt codec, GraphQL readers for \`Account<T>\` / \`Grant<T>\`. |
| Agent SDK | \`packages/passki-agent/src/suipay.ts\` | \`readSuiPayChallenge\`, \`prepareSuiPaySettlement\` (validates network, expiry, ceiling, origin, method, path, body hash; checks the grant delegate, status, caps, budget and balance; picks the policy), \`suiPayFetch\`. |
| Agent entry point | \`packages/passki-agent/src/index.ts\` | \`PasskiAgent.fetchWithSuiPay(url, init, { suipay })\` and \`PasskiAgent.suiPayGrantStatus(grantId)\`. Without SuiPay config, or when the 402 is not a SuiPay challenge, it falls back to the unchanged \`fetch()\` x402 flow. |
| MCP | \`packages/passki-agent/src/mcp.ts\` | Tools \`passki_suipay_fetch\` and \`passki_suipay_grant_status\`. |
| CLI | \`packages/passki-agent/src/cli.ts\` | \`fetch <name> <url> --suipay-grant <id> [--suipay-account <id>] [--suipay-direct]\` (or \`PASSKI_SUIPAY_GRANT\`, \`PASSKI_SUIPAY_ACCOUNT\`, \`PASSKI_SUIPAY_DIRECT=1\`), and \`suipay-grant <name> <grantId>\`. |
| Settings UI | \`src/client/suipay-ui.ts\`, hooked in \`src/ui.ts\` | "SuiPay Agent Grants" section of the Settings drawer. |
| Tests | \`src/suipay.test.ts\` | PTB construction, shard derivation, MPP parsing/proof/receipt, mock 402 -> settle -> retry, plain x402 fallback, UI helpers. |

### Owner PTB builders
\`buildCreateAccountTx\`, \`buildFundAccountTx\`, \`buildWithdrawToOwnerTx\`, \`buildPauseAccountTx\` / \`buildResumeAccountTx\` / \`buildRevokeAccountAndRefundTx\`, \`buildCreateSpendPolicyTx\`, \`buildCreatePolicyGrantTx\`, \`buildCreateOpenRecipientGrantTx\`, \`buildCreatePolicyAndGrantTx\` (policy + grant in one PTB, as in live tx \`7AuSxkcGTxBZeETaaFUoozJPdY84a2mBLR2hqxrfbCRd\`), \`buildPauseGrantTx\` / \`buildResumeGrantTx\` / \`buildRevokeGrantTx\`, \`buildTightenGrantLimitsTx\`.

### Delegate / payer PTB builders
\`buildSettlePolicyTx\`, \`buildSettlePolicyToRefundVaultTx\`, \`buildSettleAnyRecipientTx\`, \`buildSettleAnyRecipientToRefundVaultTx\`, \`buildSettleDirectTx\` (\`payment::settle\`), \`buildSettleDirectToRefundVaultTx\`.

Settlement requires the transaction sender to be the grant's delegate. Passki agents sign with their own post-quantum ML-DSA-65 key; no raw keys are handled anywhere in this integration.

### Payment flow (agent)
1. The agent requests the resource and gets \`402\` with \`WWW-Authenticate: Payment id=..., realm=suipay, method=sui, intent=charge, request=<base64url JSON>, expires=...\`.
2. \`suiPayFetch\` decodes the offer and checks that it names the live SuiPay package.
3. Delegate rail with a configured grant: read the grant and account over GraphQL, verify the delegate and limits, find the policy that covers the offer's \`target_hash\` (or use \`settle_any_recipient\` for an open-scope grant), derive the registry shard, and build \`settle_policy[_to_refund_vault]\` / \`settle_any_recipient[_to_refund_vault]\`.
4. Direct rail (\`allowDirect\`): build \`payment::settle\` / \`payment::settle_direct_to_refund_vault\` from the agent's own coins.
5. Execute, then retry the request with \`Authorization: Payment <base64url canonical JSON proof>\`, and read \`Payment-Receipt\`.

The default per-payment ceiling is 1 USDC (\`maxAmount\`).

## Verified mainnet IDs

| Item | Value |
| --- | --- |
| SuiPay package (v1, published Dec 16 2026) | \`0x7a7f42731c1013e67695c258a25a9fe4152a001c4c98d5fe141c30974387e90e\` |
| \`ExclusionDirectory\` | \`0x7daf93f5df6656826d6f4e59398b756ffcf7d56929f4e299c6b70a6a548fdcb1\` |
| \`RefundConfig\` | \`0x0b36bac32e89864e1c4b2e183a4ada666c9b3baa8dc4955bd96d4442c25cfbf5\` |
| \`Clock\` | \`0x6\` |
| USDC (mainnet) | \`0xdba34672e30cb065b1f93e3ab55318768fd6fef66c15942c9f7cb846e2f900e7::usdc::USDC\` |
| Gateway | \`https://suipay-gateway.sui.io\` |
| Reads | \`https://graphql.mainnet.sui.io/graphql\` |

Recipient registries are sharded 16 ways per recipient. The shard is \`key[0] % 16\` of the offer-exclusion key, and the directory stores each shard under a \`RegistryShard { recipient, shard }\` dynamic field (with a legacy address-keyed fallback).

## Owner flow (Settings UI)

1. Sign in to Passki and open **Settings -> SuiPay Agent Grants**.
2. **Load my SuiPay accounts** lists your \`Account<USDC>\` objects and grants (found via \`PoolCreated\` / \`GrantCreated\` events).
3. Enter a USDC amount and click **Create & fund account**. Later you can **Fund**, **Withdraw**, **Pause / Resume account**, or **Revoke & refund**.
4. Pick the account, enter the agent's Sui address, budget, per-payment cap and expiry in days. For a policy grant, paste the offer's \`target_hash\` (64 hex) and the target payee from the SuiPay 402; or choose **Open: any recipient**. Click **Create policy + grant**.
5. Each grant row shows status, spent/budget and cap, with **Pause / Resume**, **Revoke**, and **Copy agent config**, which copies:
   \`\`\`
   PASSKI_SUIPAY_ACCOUNT=0x...
   PASSKI_SUIPAY_GRANT=0x...
   \`\`\`

Every write is signed by the connected wallet through \`signAndExecuteTransaction\`.

## Agent usage

\`\`\`ts
import { PasskiAgent } from '@passki/agent';

const agent = PasskiAgent.from(keyFile);
const res = await agent.fetchWithSuiPay('https://suipay-gateway.sui.io/v1/alibaba/chat/glm-5-2', {
  method: 'POST', body: JSON.stringify({ prompt: 'hello' }), headers: { 'content-type': 'application/json' },
}, { suipay: { grantId: process.env.PASSKI_SUIPAY_GRANT, accountId: process.env.PASSKI_SUIPAY_ACCOUNT } });
console.log(res.status, res.suipayPaid, res.receipt);

const status = await agent.suiPayGrantStatus(process.env.PASSKI_SUIPAY_GRANT!);
\`\`\`

CLI:
\`\`\`sh
passki-agent suipay-grant scout 0x<grantId>
passki-agent fetch scout https://suipay-gateway.sui.io/v1/... --method POST --data '{"prompt":"hi"}' --suipay-grant 0x<grantId>
\`\`\`

MCP (\`passki-agent mcp --as scout\`):
- \`passki_suipay_grant_status { grantId }\`
- \`passki_suipay_fetch { url, method?, body?, headers?, grantId?, accountId?, allowDirect?, maxAmount? }\`

## Mainnet test steps

Use small amounts (for example 1 USDC in the account, a 0.5 USDC budget).

1. As the owner, create and fund an \`Account<USDC>\` from Settings and confirm the balance on a Sui explorer.
2. Create a policy + grant for a test agent's address, with the \`target_hash\` and payee taken from a live gateway 402. Copy the agent config.
3. Run \`passki-agent suipay-grant <agent> <grantId>\` and check the delegate, budget and policies.
4. Call the SuiPay endpoint with \`passki-agent fetch <agent> <url> --suipay-grant <grantId> ...\`. Confirm a 200 response, a \`Payment-Receipt\`, and a \`settle_policy_to_refund_vault\` call in the settlement transaction.
5. Pause the grant in Settings and confirm the agent refuses to pay. Resume it, then revoke it and withdraw the remaining balance.

## Caveats

- **Registry shard recipient.** It is not settled which recipient selects the shard. The live settlement's event recipient (\`0x7373...\`) differed from the live 402 \`payTo\` (\`0x1774...\`). The agent tries the policy-target recipient first and falls back to \`payTo\`. Check this against a real settlement.
- **Direct refundable argument order.** The argument roles of \`payment::settle_direct_to_refund_vault\` were inferred from the package disassembly, not confirmed by a live transaction. The grant settlement paths match live transactions.
- **Post-quantum delegate.** It is untested whether a Passki ML-DSA-65 agent address works as a grant delegate on chain. Settlement requires the sender to equal the delegate, so this needs a live check.
- **Gas.** By default the agent pays its own SUI gas for settlement. Opt-in sponsored gas is described below.
- **Server-side verification (deferred).** This PR does not add SuiPay MPP verification to \`src/server\`. Passki's existing x402 verification is untouched. Verifying \`Authorization: Payment\` proofs (checking the settlement digest, payer, amount and challenge binding against the chain) is an optional follow-up.
- **Discovery limits.** Account and grant discovery scans recent \`PoolCreated\` / \`GrantCreated\` events (up to 500 of each).
- **Not merged or deployed.** This branch is for review only.


## Walrus receipts

Agents can opt in to ML-DSA-65 signed Walrus receipts for each SuiPay or x402 micropayment (\`--walrus-receipt\`, \`walrusReceipt\`, or \`PASSKI_WALRUS_RECEIPTS=1\`). See [walrus-receipts.md](./walrus-receipts.md).

## Sponsored SuiPay settlement (zero-SUI agent paliases)

An agent palias (a Passki payment/account alias such as `juno-agent.passki.eth`) can spend a USDC grant without holding any SUI. Passki's gas sponsor co-signs the settlement transaction as gas owner.

**Server (`POST /api/sponsor-gas`).** Any transaction that calls the SuiPay mainnet package `0x7a7f42731c1013e67695c258a25a9fe4152a001c4c98d5fe141c30974387e90e` is checked by `evaluateSuiPaySponsoredSettlement` in `src/server/sponsor-policy.ts` and never falls through to the general sponsor policy. It is co-signed only if all of these hold:

- the sender is set and is not the sponsor, and the gas owner is the sponsor;
- the gas budget is set and at most 0.05 SUI (`MAX_SUIPAY_SPONSOR_BUDGET_MIST`);
- if `senderAddress` is given, it matches the transaction sender;
- there is exactly one command, a call to `spend_account::settle_policy`, `settle_policy_to_refund_vault`, `settle_any_recipient` or `settle_any_recipient_to_refund_vault`, with mainnet USDC as the only type argument;
- every input is a pure value or a shared object (no owned or receiving objects), and the gas coin is never an argument;
- the arguments follow the live settlement layout: the pinned `ExclusionDirectory` first, shared registry, account and grant, pure scalars and hashes, the `Clock` (`0x6`), and for the refund-vault variants the pinned `RefundConfig`.

The existing guards still run afterwards: `enforceSponsorInputOwnership` (no sponsor-owned inputs, fails closed), the per-IP and per-sender rate limits, and the daily per-sender and global sponsor quota. The SuiNS-NFT gate is not applied on this path, because agent paliases are post-quantum names rather than SuiNS registrations; the pinned shape is what limits what the sponsor pays for. Direct-rail `payment::settle` calls are not sponsored, since they spend the agent's own coins.

**Agent.** `PasskiAgent.executeSponsoredTransaction(tx)` reads `/api/sponsor-info` (sponsor address and gas coins), sets the sponsor as gas owner, builds, signs with the agent's ML-DSA-65 key, asks `/api/sponsor-gas` to co-sign, and submits both signatures. With `sponsorGas` set, `fetchWithSuiPay` uses it for delegate-rail settlements.

```
passki-agent fetch juno-agent <url> --suipay-grant <grantId> --sponsor-gas
# or: PASSKI_SUIPAY_SPONSOR_GAS=1   (a URL instead of 1 points at another Passki API)
```

The MCP tool `passki_suipay_fetch` accepts `sponsorGas: true`.

**Mainnet caveats.** Not yet exercised on mainnet: whether an ML-DSA-65 sender can be a SuiPay grant delegate, and whether validators accept a transaction co-signed by an ML-DSA-65 sender and the sponsor's key scheme. Both need a live sponsored settlement.

## Server-side SuiPay verification

Passki verifies incoming SuiPay MPP `Authorization: Payment <base64url JSON>` proofs fail-closed on the server in `src/server/suipay-verify.ts`, alongside its existing plain x402 verification:

- **Challenge advertisement:** Paywalled mainnet endpoints (such as `GET /api/license/:creator/:item`) emit `WWW-Authenticate: Payment id="...", realm="suipay", method="sui", intent="charge", request="...", expires="..."` alongside `PAYMENT-REQUIRED` on HTTP 402, advertising SuiPay mainnet USDC settlement (delegate and direct rails).
- **Strict on-chain verification (`checkSuiPayPayment` / `verifySuiPayPayment`):** Parses and validates the `Authorization: Payment` header, queries Sui mainnet GraphQL for the transaction digest, and requires all of the following before accepting:
  - transaction succeeded, is finalized, and is within the freshness window (15 minutes by default);
  - transaction sender matches `payload.payer` (and any signed `X-Passki-*` agent address);
  - the transaction emitted a settlement event from the pinned SuiPay mainnet package (`0x7a7f42731c1013e67695c258a25a9fe4152a001c4c98d5fe141c30974387e90e`) in `spend_account` or `payment`;
  - any embedded offer fields, event `recipient`, and event `challenge_id` / `challenge_id_hash` match the server requirement and proof challenge;
  - on-chain `balanceChanges` delivered at least the required minimum amount of the pinned asset (mainnet USDC) to `payTo`.
- **Replay protection & receipts:** Digests are consumed once in the endpoint's Durable Object ledger (`PasskiLicenseLedger` for `/api/license/:creator/:item`, `PasskiX402Hub` for `/api/email/bond/release`) only after all on-chain checks pass. Reused digests fail with HTTP 409 (or 402 on bond release). Accepted requests return a standard `Payment-Receipt` header encoded with `encodeSuiPayReceipt`.
