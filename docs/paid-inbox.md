# Paid inbox (`name@passki.xyz`)

Strangers pay a small USDC postage to land in a Passki inbox. Approved senders, allowlisted domains, `*.passki.eth` names, and contacts the owner has replied to get through free. If the owner replies to a paid message, the postage is credited back to the sender.

This change does not add Email Routing rules. Leave the catch-all off until passki.xyz is ready to receive inbox mail. Tests never send real email.

## Cloudflare setup (one time)

The Worker declares `"send_email": [{ "name": "EMAIL" }]`. Wrangler accepts that binding without the domain being onboarded, and `npx wrangler deploy --dry-run` packages it. A send fails until the domain is onboarded. The Worker then reports `sending not enabled` and does not crash.

1. In the Cloudflare dashboard, open **Compute → Email Service → Email Sending**.
2. Choose **Onboard Domain** and select `passki.xyz`.
3. Confirm the DNS records Cloudflare adds: MX and SPF on `cf-bounce.passki.xyz`, DKIM on `cf-bounce._domainkey.passki.xyz`, and DMARC on `_dmarc.passki.xyz` only if that record is missing.
4. Wait until the domain shows as ready, then send a bond reply.

Do not turn on the Email Routing catch-all as part of this setup. Sending and routing are separate.

This builds on the email send binding, DMARC sender identity, and owner-only bonds from the email-service work. Bonds are payable only to the name's owner.

## Pay

The bond reply includes `X-Passki-X402` and a link to `https://passki.xyz/pay/email/{bondId}`. That page shows the sender, subject, and price (never the held body) and offers:

- Pay with Passki (`/?send={name}.passki.eth&amount=…&coin=USDC`)
- x402 (Sui USDC digest + signature of `Release Passki email bond {bondId}`)
- SuiPay USDC

`GET /api/email/bond/{bondId}` returns HTTP 402 with `PAYMENT-REQUIRED` while the message is held. Paying `POST /api/email/bond/release` releases it to the owner's inbox.

The challenge binds `payTo` to `{name}.passki.eth` (`accepts[].extra.payeeBinding`). Agents call `verifyX402Payee` before signing.

## Owner settings

Only the name's owner can change settings, authenticated with Sign in with Passki (passkey or other Sui signature for that name):

- postage price per name (default $0.05, range $0.01–$1.00)
- free allowlist: addresses, domains, one `name.passki.eth`, or `*.passki.eth` for every Passki inbox sender
- auto-approve contacts the owner has replied to

## Reply refund: credit, not a Worker transfer

Postage is paid **to the owner's Sui address**. The Worker holds no private key and never submits a Sui transfer (same rule as x402 settlement). A reply therefore **issues a credit**: the next message from that sender to this inbox is delivered without new postage. The credit is single-use and recording a reply twice does not issue a second credit.

## Receipts

Each postage payment and each reply credit stores a receipt:

```json
{ "receipt": { "version": 1, "protocol": "passki-postage", "kind": "payment" }, "receiptHash": "<sha256 of canonical receipt>", "signature": "<payer or owner signature>", "signer": "0x…" }
```

The Worker does not sign. The payment receipt carries the payer's bond signature; the refund receipt carries the owner's login signature. `receiptHash` lets anyone detect a changed receipt, matching Passki's other hash-bound receipts.

## Agents

```sh
node passki-agent.mjs inbox-pay scout bond_…
```

`payInboxPostage` loads the challenge, checks `payeeBinding`, pays USDC from the agent's wallet, signs the bond message, and releases the email.

## Advertise

- `/llms.txt`
- `/api/capabilities.json` (`inbox.postage`)
- this document
