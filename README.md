# muse-solana-gateway

English | [日本語](README.ja.md)

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white)
![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)
![Solana](https://img.shields.io/badge/Solana-mainnet-9945FF?style=flat-square&logo=solana&logoColor=white)
![Withdrawals: none](https://img.shields.io/badge/Withdrawals-none-555555?style=flat-square)

A Cloudflare Worker that lets an AI agent (Muse) trade Solana memecoins from a small dedicated wallet, with market data, Jupiter swaps and operator-set hard limits.

> [!IMPORTANT]
> The gateway can only swap tokens inside one small, dedicated wallet. It has no transfer or withdrawal endpoint. Muse makes every trading decision; the gateway only executes and enforces limits. Fund the wallet only with money you can afford to lose.

| Area | Implementation |
|---|---|
| Agent interface | REST `/v1/*` and MCP `/mcp` (Streamable HTTP) from one set of operations, OpenAPI at `/openapi.json` |
| Market data | Jupiter Tokens / Price APIs, DexScreener pairs and boosts |
| Execution | Jupiter Swap V2 (`order` / `execute`), Metis router only by default |
| Pre-sign checks | Program allowlist, one ExactIn Jupiter route pinned to the order's amounts, slippage and the wallet's ATA, SOL only to wallet accounts, fee and outflow caps |
| Risk limits | Per-buy and rolling 24h USD caps, slippage and price-impact caps, 0.01 SOL reserve in the supplied Worker config, deny list. Exits from memecoins are never size-limited |
| State | One Durable Object (SQLite): serialized swaps, trade log, pause flag |
| Auth | Constant-time bearer tokens, per-IP rate limit, separate admin token for the kill switch |
| Solana libraries | `@solana/web3.js` v1, `@solana/spl-token`, `bs58` |

## Quickstart

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/howamun-day/muse-solana-gateway)

The button deploys a new Worker to your Cloudflare account from the public GitHub repository. To finish setup, clone the repository Cloudflare creates in your GitHub account. Run `pnpm install --frozen-lockfile` and `pnpm exec wrangler login` in that clone, then follow [the setup guide from step 6](docs/setup.md#6-ウォレットを作る) to create the wallet, register secrets, and verify the connection.

For manual deployment or local checks, use Node.js 22+ and pnpm.

```bash
pnpm install --frozen-lockfile
pnpm run check
```

`pnpm run check` runs the typecheck, the test suite and a Wrangler dry-run. To deploy, create the wallet and set secrets, follow [docs/setup.md](docs/setup.md).

Then give Muse this repo URL. It starts at [AGENTS.md](AGENTS.md); see [docs/muse.md](docs/muse.md) for credentials and the first message.

## Documentation

The guides are written in Japanese.

| Guide | Covers |
|---|---|
| [Setup](docs/setup.md) | Deploy, wallet, secrets, configuration variables, verification |
| [Muse](docs/muse.md) | Credentials store, private repo access, MCP connector, first message, schedule |
| [Limits](docs/limits.md) | Buys vs exits vs SOL/USDC/USDT swaps, 24h budget, slippage, price impact, reserve |
| [Security](docs/security.md) | Security model, pre-sign inspection, residual risks |
| [Operations](docs/operations.md) | Pause and resume, token rotation, trade log, logs, emergency withdrawal, troubleshooting |
| [Architecture](docs/architecture.md) | Diagram, files, endpoints, design decisions |
| [AGENTS.md](AGENTS.md) (English) | Entry point for AI agents and coding agents |
| [Trading skill](skills/solana-memecoin-trader/SKILL.md) (English) | Muse's trading workflow and the [API reference](skills/solana-memecoin-trader/references/api.md) |
