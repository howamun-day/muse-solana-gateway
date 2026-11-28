# アーキテクチャ

## 全体像

```mermaid
flowchart LR
    M[Muse / AI エージェント] -- "HTTPS + Bearer トークン<br/>REST /v1/* または MCP /mcp" --> W
    subgraph CF[Cloudflare]
      W["Worker (Hono)<br/>認証 / IP 単位のレート制限 / 入力検証"]
      L[("Durable Object: Ledger<br/>スワップの直列化 / ポリシー判定 / 署名前検査<br/>取引ログ (SQLite) / 一時停止フラグ")]
      W -- "quote / swap / status" --> L
    end
    L -- "order / execute" --> J[Jupiter Swap V2]
    W -- "トークン情報 / 価格 / ランキング" --> J
    W -- "ペア / ブースト" --> D[DexScreener]
    W & L -- "残高" --> R["Solana RPC<br/>(未設定時は Jupiter holdings)"]
```

スワップ（`POST /v1/swap`）の流れ:

1. Worker が認証・レート制限・入力検証を行い、Ledger（単一の Durable Object）に渡す。
2. Ledger はスワップを 1 件ずつ処理する。オンチェーン残高の確認、Jupiter への注文（`taker` は自分のウォレット）、注文内容の照合、ポリシー判定（[limits.md](limits.md)）、トランザクション検査（[security.md](security.md)）の順に進む。
3. すべて通過した場合だけ署名し、Jupiter の execute で送信して結果を取引ログに記録する。

## コンポーネントとファイル

| ファイル | 役割 |
|---|---|
| `src/index.ts` | エントリーポイント。Worker と Durable Object（`Ledger`）をエクスポート |
| `src/app.ts` | Hono アプリ。公開ルート、認証・レート制限、REST ルート、`/mcp`、`/admin/*` |
| `src/operations.ts` | 全 API 操作の定義（1 か所）。REST、MCP ツール、OpenAPI はここから生成される |
| `src/mcp.ts` | ステートレスな MCP サーバー（Streamable HTTP、JSON レスポンスのみ） |
| `src/openapi.ts` | `/openapi.json`（OpenAPI 3.1）を生成 |
| `src/trading.ts` | 入力の解決、ポリシー判定、見積もりとスワップ実行 |
| `src/ledger.ts` | Durable Object。スワップの直列化、取引ログと一時停止フラグ（SQLite） |
| `src/solana/inspect.ts` | 署名前のトランザクション検査 |
| `src/solana/keypair.ts` | ウォレットの読み込み（`Keypair`、base58 / JSON 配列） |
| `src/signer.ts` | ウォレットのキャッシュと設定ミスの検出 |
| `src/clients/` | Jupiter、DexScreener、Solana RPC（と Jupiter holdings）のクライアント。429 の 1 回再試行、エラーメッセージの秘匿化 |
| `src/config.ts` | vars とシークレットの読み込み、既定値 |
| `src/auth.ts` | Bearer トークンの定数時間比較 |
| `src/errors.ts` | エラーを API のレスポンス形式に変換（内部情報は出さない） |
| `scripts/generate-wallet.mjs` | ウォレット生成と `WALLET_SECRET_KEY` の登録 |
| `test/` | vitest のテスト。`test/fixtures/jupiter-v2-orders.json` は実際の Jupiter Swap V2 トランザクション |

## エンドポイント

すべて REST と MCP ツール（同名）の両方で使えます。パラメーターとレスポンス例は [API リファレンス](../skills/solana-memecoin-trader/references/api.md)、機械可読版は `GET /openapi.json`。

| メソッド | パス | MCP ツール | 内容 |
|---|---|---|---|
| GET | `/` | - | 概要とリンク（認証不要） |
| GET | `/health` | - | 死活確認（認証不要） |
| GET | `/openapi.json` | - | OpenAPI 3.1（認証不要） |
| POST | `/mcp` | - | MCP（Streamable HTTP、ステートレス） |
| GET | `/v1/wallet` | `get_wallet` | 残高と USD 評価額 |
| GET | `/v1/policy` | `get_policy` | 上限、停止状態、24h 買い枠の残り |
| GET | `/v1/tokens/search` | `search_tokens` | シンボル・名前・ミントで検索 |
| GET | `/v1/tokens/info` | `get_token` | 監査情報、organic score、主要 DEX ペア |
| GET | `/v1/market/trending` | `get_trending` | Jupiter のランキング |
| GET | `/v1/market/new` | `get_new_tokens` | 新規上場トークン |
| GET | `/v1/market/boosted` | `get_boosted` | DexScreener の有料ブースト |
| GET | `/v1/prices` | `get_prices` | USD 価格（最大 50 ミント） |
| POST | `/v1/quote` | `quote_swap` | 見積もりとポリシー判定（署名しない） |
| POST | `/v1/swap` | `execute_swap` | スワップ実行 |
| GET | `/v1/trades` | `get_trades` | 取引ログ |
| POST | `/admin/pause` | - | 全スワップ停止（`ADMIN_API_TOKEN`） |
| POST | `/admin/resume` | - | 再開（`ADMIN_API_TOKEN`） |
| GET | `/admin/status` | - | 停止状態と 24h 買い額（`ADMIN_API_TOKEN`） |

## 設計判断

### なぜ Durable Object か

- 24 時間の買い枠は「これまでの合計 + 今回」で判定するため、同時に来たスワップが並行して判定されると上限を超えられてしまいます。単一の Durable Object（`Ledger`）でスワップを 1 件ずつ処理し、この競合をなくしています。
- 取引ログと一時停止フラグは Durable Object の SQLite に保存します。強い整合性があり、再デプロイしても残ります。KV のような結果整合のストアでは、停止直後のスワップを止められない可能性があります。

### なぜ Metis ルーターだけか

- Metis のトランザクションは Jupiter v6 プログラムのルート命令を使うので、その中身（入力額、見積もり、スリッページ、出力先）を検査して注文と照合できます。
- RFQ 系のルーター（JupiterZ、DFlow、OKX）は別のプログラムやマーケットメーカーの署名を使い、同じ検査ができません。そのため既定で除外しています（`JUPITER_EXCLUDE_ROUTERS=jupiterz,dflow,okx`）。

### なぜ Jupiter のルート命令だけ手でデコードするか

- `@solana/web3.js` にも `@solana/spl-token` にも Jupiter 用のデコーダーはありません。Anchor の IDL クライアントを入れると依存が大きく増えます。
- 必要なのは固定長の先頭部分（discriminator、`in_amount`、`quoted_out_amount`、`slippage_bps`）とアカウントの位置だけです。受け付けるのは ExactIn の `route_v2` と `shared_accounts_route_v2` の 2 種類に限り、それ以外は拒否します（fail closed）。
- レイアウトは実際の Jupiter Swap V2 トランザクション（`test/fixtures/jupiter-v2-orders.json`、pump.fun 銘柄や Token-2022 銘柄を含む）で検証しています。

### なぜ `@solana/web3.js` v1 か

- ATA の導出とトークン命令のデコードに使う `@solana/spl-token`（0.4 系）は web3.js v1 の型（`PublicKey`、`TransactionInstruction`）の上に作られています。
- v1 には `VersionedTransaction` の部分署名、`Keypair`、System / Compute Budget 命令のデコーダーがそろっていて、必要な機能を自前で書かずに済みます。
- npm の `latest` は 3.x（`@solana/kit` の上に v1 互換 API をかぶせたもの）ですが、`@solana/spl-token` 0.4.15 の peer dependency は `@solana/web3.js ^1.95.5` で、3.x を満たしません。そのため v1 系の最新版 1.99.0（2026-09 公開）に固定しています。
- `@solana/kit` 系へ移行する場合は、spl-token 部分も `@solana-program/token` などに置き換える必要があります。
- `Buffer` を使うため、Worker では `nodejs_compat` を有効にしています。

### 依存関係のサプライチェーン対策

- 依存は公開から 2 週間以上たったバージョンに完全固定しています。
- `pnpm-workspace.yaml` の `minimumReleaseAge: 4320`（3 日）で、公開直後のパッケージのインストールを拒否します。
- web3.js が任意で使うネイティブアドオン（`bigint-buffer`、`bufferutil`、`utf-8-validate`）のビルドは無効にしています。
