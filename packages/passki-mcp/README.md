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
| `passki_usdc_bridge_quote` | Quote a native 1:1 USDC transfer over Circle CCTP V2 between Sui, Base, Ethereum and Solana — fee, ETA and a ready-to-sign burn payload |
| `passki_sign_in_challenge` | Issue a Sign in with Passki challenge (domain-bound nonce + validity window) for an app or agent API |
| `passki_verify_sign_in` | Verify a Sign in with Passki login via passki.xyz: signature (ML-DSA-65 or any Sui wallet) and the `.passki.eth` / `.whelm.eth` name binding |
| `passki_usdc_bridge_status` | Circle Iris V2 attestation status for a CCTP burn: not_found / pending / complete, plus Sui mint readiness |

## Live Links
- Interactive Workbench: https://passki.xyz/brave
- Architecture & Security: https://github.com/arbuthnot-eth/passki/blob/master/ARCHITECTURE.md
- Core SDK: https://www.npmjs.com/package/passki (`passki`, `passki/embed`, `passki/stealth`, `passki/pq`)
- Web4 Agent Spec: https://passki.xyz/llms.txt
- Partner Domains (`*.yourapp.eth`): https://passki.xyz/partners
- Manifesto: https://passki.xyz/manifesto

Agent-held keys (signing in, x402 auto-pay in Sui USDC, per-app stealth addresses) live in `passki-agent mcp --as <agent>` from [`@passki/agent`](../passki-agent/README.md): `passki-agent init <name>` prints the config.
