# muse-solana-gateway

AI エージェント（Muse など）が、専用の少額ウォレットで Solana のミームコインを売買するための Cloudflare Worker です。

- 売買の判断（銘柄選び、サイズ、エントリー、エグジット）はすべてエージェントが行います。
- ゲートウェイは市場データの提供とスワップの実行だけを担当し、オペレーター（人間）が決めた上限を強制します。
- 出金・送金のエンドポイントはありません。ウォレット内でトークンをスワップすることしかできません。

AI エージェントがこのリポジトリを読む場合は [AGENTS.md](AGENTS.md) から始めてください。

## 構成

```mermaid
flowchart LR
    M[Muse / AI エージェント] -- "HTTPS + Bearer トークン<br/>REST /v1/* または MCP /mcp" --> W
    subgraph CF[Cloudflare]
      W["Worker<br/>認証 / IP 単位のレート制限 / 入力検証"]
      L[("Durable Object: Ledger<br/>スワップの直列化 / ポリシー判定<br/>取引ログ (SQLite) / 一時停止フラグ")]
      W -- "quote / swap / status" --> L
    end
    L -- "order / execute" --> J[Jupiter Swap V2]
    W -- "トークン情報 / 価格 / ランキング" --> J
    W -- "ペア / ブースト" --> D[DexScreener]
    W & L -- "残高" --> R["Solana RPC<br/>(未設定時は Jupiter holdings)"]
```

1. エージェントが `POST /v1/swap` を呼ぶ。
2. Ledger（単一の Durable Object）がスワップを 1 件ずつ処理する。オンチェーン残高の確認、Jupiter への注文（`taker` は自分のウォレット）、ポリシー判定、トランザクション検査の順に進む。
3. すべて通過した場合だけ署名し、Jupiter の execute で送信して結果を取引ログに記録する。

## セキュリティモデル

### できないこと

- 出金・送金・任意トランザクションの署名を行うエンドポイントはありません。
- 署名するのは、Worker 自身が Jupiter から取得した、`taker` が自分のウォレットのスワップトランザクションだけです。

### 署名前のトランザクション検査（`src/solana/inspect.ts`）

- プログラム許可リスト: System、Compute Budget、SPL Token、Token-2022、Associated Token、Jupiter v6、Memo のみ。追加は `EXTRA_ALLOWED_PROGRAMS`。
- トップレベルのトークン送金・Approve・SetAuthority などは拒否（許可するのはアカウント初期化、SyncNative、CloseAccount のみ）。
- CloseAccount の返却先（rent の戻り先）は自分のウォレットでなければ拒否。
- トップレベルの SOL 流出は「スワップ入力額 + `MAX_SOL_OVERHEAD`」まで。
- 優先手数料は `MAX_PRIORITY_FEE_SOL` まで。
- 既定では Jupiter の Metis ルーターのみ使用（`JUPITER_EXCLUDE_ROUTERS=jupiterz,dflow,okx`）。中身を検査できるトランザクションだけを扱うためです。

### 取引の上限（`wrangler.jsonc` の vars）

- 買い（出力が SOL/USDC/USDT 以外のスワップ）: 1 回あたりの上限（`MAX_BUY_USD`）、直近 24 時間の合計上限（`DAILY_BUY_LIMIT_USD`）、価格インパクト上限（`MAX_PRICE_IMPACT_PCT`）。USD 換算できない買いは拒否。
- すべてのスワップ: スリッページ上限（`MAX_SLIPPAGE_BPS`）、SOL 残高のリザーブ（`MIN_SOL_RESERVE`）、購入禁止ミント（`DENY_MINTS`）。
- エグジット（SOL/USDC/USDT への売却）にはサイズ上限がありません。いつでもポジションを手仕舞いできます。
- キルスイッチ: `POST /admin/pause`（`ADMIN_API_TOKEN` が必要）または `TRADING_ENABLED=false`。停止中は売りも含めすべてのスワップを拒否します。

### 認証とシークレット

- Bearer トークンは SHA-256 ハッシュ同士の定数時間比較で照合します。32 文字未満や未設定のトークンはすべての認証を失敗させます（fail closed）。
- 認証付きルートには IP 単位のレート制限（既定 120 リクエスト / 60 秒）があります。
- 秘密鍵・API トークン・RPC URL はすべて Wrangler secrets に置きます。リポジトリにもログにも出しません。秘密鍵は Worker 内で抽出不可の WebCrypto 鍵として読み込みます。

### 残るリスク

- Jupiter プログラム内部の CPI は検査できないため、Jupiter を信頼しています。
- `MUSE_API_TOKEN` が漏れると、第三者が上限の範囲内で不利な取引をしたり、ラグプル銘柄を買ったりできます。資金を抜き取ることはできませんが、価値を失わせることはできます。
- ミームコインは価値がゼロになることがよくあります。失ってもよい金額だけを入れてください。
- Jupiter の API キーなし（キーレス）は約 0.5 リクエスト/秒で、通常の 4〜5 回の連続呼び出しでも制限に当たります。API キーの設定は事実上必須です。

## エンドポイント

すべて REST と MCP ツール（同名）の両方で使えます。詳細は [references/api.md](skills/solana-memecoin-trader/references/api.md)、機械可読版は `GET /openapi.json`。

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

## Muse に渡すとき

デプロイ、ウォレット作成、シークレット設定、Muse への最初のメッセージのテンプレートは [SETUP.md](SETUP.md) にあります。Muse にはこのリポジトリの URL とゲートウェイの URL を伝え、トークンは Secure Credentials Store に登録します（チャットには貼りません）。

## ドキュメント

- [SETUP.md](SETUP.md): オペレーター向けの導入・運用手順
- [AGENTS.md](AGENTS.md): AI エージェント向けの入口
- [skills/solana-memecoin-trader/SKILL.md](skills/solana-memecoin-trader/SKILL.md): トレード用スキル
- [skills/solana-memecoin-trader/references/api.md](skills/solana-memecoin-trader/references/api.md): API リファレンス

## 開発

```bash
pnpm install
pnpm run check    # 型チェック + テスト + wrangler deploy --dry-run
pnpm run dev      # ローカル実行
```
