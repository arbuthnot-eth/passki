# Listing Passki in the Sui Agent Payments catalog (prepared, not submitted)

Nothing here has been submitted. `GET https://passki.xyz/.well-known/suipay-seller` serves the prepared draft
(`status: "prepared-not-registered"`). The console reads that document to prefill a draft; reading it registers nothing.

## What the docs say registration needs

- Managed seller lane: the SuiPay gateway sits in front of the seller and forwards only to origins the operator has allowlisted.
  Listing does not add an origin to that allowlist; the operator adds it by hand.
- Registration: `POST https://suipay-gateway.sui.io/v1/register` with a verified owner session. The service is owned by the
  session wallet, and `payTo` must be that same wallet (`403 auth.forbidden` otherwise, `401 auth.required` without a session).
- Going live: `POST /gateway/api/services/:id/status {"status":"live"}` (console Publish button).
- Going live fails with `409 request.recipient_registry_missing` if `payTo` has no SuiPay payment registry.
- A `delegate` rail registration may only use `dialects: ["mpp"]` unless the gateway enables spend-account x402.
- Third-party sellers verifying the gateway delivery proof themselves are described as a post-launch plan.

## Steps for Brandon

1. Decide the payout wallet. The draft uses brando's payout address `0x2b3524ebf158c4b01f482c6d687d8ba0d922deaec04c3b495926d73cb0a7ee28`.
   You must sign in to the Sui Agent Payments console (https://www.sui.io/agentpayments) with the wallet that owns that address.
2. Check that this address has a SuiPay recipient registry (the console shows this when publishing). Creating one is an on-chain
   transaction signed by that wallet and costs gas. Nothing has been created.
3. In the console, add seller origin `https://passki.xyz` so it reads `/.well-known/suipay-seller`, review the two services
   (`passki-call-brando`, 0.005 USDC, POST; `passki-returns-ep2`, 0.01 USDC, GET), register the drafts, then Publish.
4. Ask the Sui Agent Payments operator (seller contact in their docs: suipaymentagents@mystenlabs.com) to allowlist `https://passki.xyz`.
   Until then a listed service settles but the gateway returns its own synthesized response instead of Passki's answer.
5. Paid show episodes count a return only with the viewer's passkey sign-in. Check that a gateway-forwarded request can carry it
   before listing that service; `/call/brando` has no such requirement.

Inbox postage bonds are created per received email, so they have no fixed path to register.
