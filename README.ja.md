# muse-solana-gateway

[English](README.md) | 日本語

![TypeScript](https://img.shields.io/badge/TypeScript-3178C6?style=flat-square&logo=typescript&logoColor=white)
![Cloudflare Workers](https://img.shields.io/badge/Cloudflare-Workers-F38020?style=flat-square&logo=cloudflare&logoColor=white)
![Node.js 22+](https://img.shields.io/badge/Node.js-22%2B-5FA04E?style=flat-square&logo=nodedotjs&logoColor=white)
![Solana](https://img.shields.io/badge/Solana-mainnet-9945FF?style=flat-square&logo=solana&logoColor=white)
![Withdrawals: none](https://img.shields.io/badge/Withdrawals-none-555555?style=flat-square)

AI エージェント（Muse）が専用の少額ウォレットで Solana のミームコインを売買するための Cloudflare Worker です。市場データ、Jupiter でのスワップ、オペレーターが決めた上限の強制を担当します。

> [!IMPORTANT]
> ゲートウェイにできるのは、専用の少額ウォレットの中でトークンをスワップすることだけです。送金・出金のエンドポイントはありません。売買の判断はすべて Muse が行い、ゲートウェイは実行と上限の強制だけを担当します。ウォレットには失ってもよい金額だけを入れてください。

| 領域 | 実装 |
|---|---|
| エージェント向け API | 同じ操作定義から REST `/v1/*` と MCP `/mcp`（Streamable HTTP）を提供。OpenAPI は `/openapi.json` |
| 市場データ | Jupiter Tokens / Price API、DexScreener のペアとブースト |
| 執行 | Jupiter Swap V2（`order` / `execute`）。既定は Metis ルーターのみ |
| 署名前検査 | プログラム許可リスト、注文の金額・スリッページ・自分の ATA に固定された ExactIn ルート 1 つ、SOL の送り先は自分のアカウントのみ、手数料と流出額の上限 |
| リスク上限 | 1 回と直近 24 時間の買いの USD 上限、スリッページと価格インパクトの上限、SOL リザーブ（Worker 設定では 0.01 SOL）、購入禁止リスト。ミームコインからのエグジットにサイズ上限なし |
| 状態 | Durable Object 1 つ（SQLite）: スワップの直列化、取引ログ、一時停止フラグ |
| 認証 | 定数時間比較の Bearer トークン、IP 単位のレート制限、キルスイッチ用の別の管理者トークン |
| Solana ライブラリ | `@solana/web3.js` v1、`@solana/spl-token`、`bs58` |

## クイックスタート

[![Deploy to Cloudflare](https://deploy.workers.cloudflare.com/button)](https://deploy.workers.cloudflare.com/?url=https://github.com/howamun-day/muse-solana-gateway)

このボタンは、公開された GitHub リポジトリから自分の Cloudflare アカウントに新しい Worker をデプロイします。デプロイ後は、自分の GitHub アカウントに作成されたリポジトリをクローンし、その中で `pnpm install --frozen-lockfile` と `pnpm exec wrangler login` を実行してください。その後、[セットアップ手順のステップ 6 以降](docs/setup.md#6-ウォレットを作る)に沿ってウォレットを作成し、シークレットを登録して接続を確認します。

手動でデプロイする場合やローカルで確認する場合は、Node.js 22 以上と pnpm を使います。

```bash
pnpm install --frozen-lockfile
pnpm run check
```

`pnpm run check` は型チェック、テスト、Wrangler のドライランを実行します。デプロイ、ウォレット作成、シークレット設定は [docs/setup.md](docs/setup.md) の手順に従ってください。

そのあと、Muse にこのリポジトリの URL を渡します。Muse は [AGENTS.md](AGENTS.md) から読み始めます。認証情報の渡し方と最初のメッセージは [docs/muse.md](docs/muse.md) を参照してください。

## ドキュメント

| ガイド | 内容 |
|---|---|
| [セットアップ](docs/setup.md) | デプロイ、ウォレット、シークレット、設定変数、動作確認 |
| [Muse に渡す](docs/muse.md) | Secure Credentials Store、非公開リポジトリへのアクセス、MCP コネクター、最初のメッセージ、定期実行 |
| [取引の上限](docs/limits.md) | 買い・エグジット・SOL/USDC/USDT 同士の違い、24 時間の買い枠、スリッページ、価格インパクト、リザーブ |
| [セキュリティ](docs/security.md) | セキュリティモデル、署名前検査、残るリスク |
| [運用](docs/operations.md) | 停止と再開、トークンのローテーション、取引ログ、ログ、緊急時の出金、トラブルシューティング |
| [アーキテクチャ](docs/architecture.md) | 構成図、ファイル、エンドポイント、設計判断 |
| [AGENTS.md](AGENTS.md)（英語） | AI エージェントとコーディングエージェント向けの入口 |
| [トレード用スキル](skills/solana-memecoin-trader/SKILL.md)（英語） | Muse の売買手順と [API リファレンス](skills/solana-memecoin-trader/references/api.md) |
