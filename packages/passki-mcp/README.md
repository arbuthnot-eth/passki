# `@passki/mcp`

Zero-dependency **Model Context Protocol (MCP)** server connecting Claude Code, Cursor, Claude Desktop, and autonomous Web4 agents directly to **[Passki](https://passki.xyz)** (`passki.eth`).

## Quick Start

Add to your MCP config (Claude Desktop / Cursor / Claude Code):

```json
{
  "mcpServers": {
    "passki": {
      "command": "npx",
      "args": ["-y", "@passki/mcp"]
    }
  }
}
```

## Available Tools

| Tool | What It Does |
|---|---|
| `passki_resolve_handle` | Resolve any `.passki.eth` / `.sui` handle across **SUI, ETH, Base, Arbitrum, Optimism, SOL, BTC, TRON**, and x402 paid inbox |
| `passki_create_pay_link` | Generate instant USD payment request link (`/u/:handle/:amount`), OG share card, and GitHub README badge |
| `passki_check_availability` | Check if `<name>.passki.eth` is free (`$0` ETH gas) to claim |
| `passki_check_unclaimed_gifts` | Inspect pending 14-day Sui USDC escrow gifts waiting for an unclaimed handle |
| `passki_express_onramp` | Generate Apple Pay / Google Pay → **Sui USDC (`$0` gas transfers)** checkout URL (Base optional) |
| `passki_persona_create` | Create a persona grant so a delegate agent can claim several free `<label>.passki.eth` names (needs `PASSKI_OPERATOR_TOKEN` in the server env, or a grant the owner already signed) |
| `passki_persona_list` | List an owner's persona grants (active / revoked / expired / exhausted) and the names claimed under them |
| `passki_dwallet_sponsor` | Sponsor an IKA dWallet (secp256k1 BTC/ETH or ed25519 Solana) for a Sui address, paid in USDC — returns the exact amount, treasury address and a 1-tap pay URL (funded at once with `PASSKI_OPERATOR_TOKEN`) |
| `passki_dwallet_quote` | Read-only: the exact USDC (rounded up to the nearest cent, e.g. `1.60`) to sponsor a dWallet from Sui, Solana, Base or Ethereum — creates no voucher |
| `passki_dwallet_voucher_status` | Check a sponsored dWallet voucher: pending / funded / redeemed / expired |
| `passki_usdc_bridge_quote` | Quote a native 1:1 USDC transfer over Circle CCTP V2 between Sui, Base, Ethereum and Solana — fee, ETA and a ready-to-sign burn payload |
| `passki_usdc_bridge_status` | Circle Iris V2 attestation status for a CCTP burn: not_found / pending / complete, plus Sui mint readiness |

## Live Links
- Interactive Workbench: https://passki.xyz/brave
- Architecture & Security: https://github.com/arbuthnot-eth/passki/blob/master/ARCHITECTURE.md
- Core SDK: https://www.npmjs.com/package/passki (`passki`, `passki/embed`, `passki/stealth`, `passki/pq`)
- Web4 Agent Spec: https://passki.xyz/llms.txt
- Partner Domains (`*.yourapp.eth`): https://passki.xyz/partners
- Manifesto: https://passki.xyz/manifesto
