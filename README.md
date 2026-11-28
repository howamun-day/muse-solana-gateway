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
- Jupiter の命令は ExactIn の `route_v2` / `shared_accounts_route_v2` のみで、1 トランザクションに 1 つだけ。authority が自分のウォレットであることを確認し、ルートを含まないトランザクションは拒否。
- ルート命令に埋め込まれた値も注文と照合: `in_amount` が注文の入力額と一致、`quoted_out_amount` が注文の見積もり以上、`slippage_bps` が上限以下。
- スワップの出力先は「自分のウォレットの出力ミント用 ATA（Token / Token-2022 の両方で導出して照合）」に限る。ATA のアドレスが所有者とミントの両方を決めるため、ミントがアドレスルックアップテーブル経由で渡されても出力ミントを固定できます。
- ウォレットからの SOL 送金は、自分のトークンアカウント（wSOL のラップ）宛てのみ。トップレベルの SOL 流出は「スワップ入力額 + `MAX_SOL_OVERHEAD`」まで。
- 作成できるアカウントは自分のウォレットが所有するトークンアカウントのみ。ATA の作成も自分のウォレット用に限る。
- トップレベルのトークン送金・Approve・SetAuthority などは拒否（許可するのはアカウント初期化、SyncNative、CloseAccount のみ）。CloseAccount の rent 返却先は自分のウォレットに限る。
- 優先手数料は `MAX_PRIORITY_FEE_SOL` まで。
- 既定では Jupiter の Metis ルーターのみ使用（`JUPITER_EXCLUDE_ROUTERS=jupiterz,dflow,okx`）。中身を検査できるトランザクションだけを扱うためです。
- 実際の Jupiter Swap V2 トランザクション（pump.fun 銘柄、Token-2022 銘柄を含む）がこの検査をそのまま通ることを確認済みです。

### 取引の上限（`wrangler.jsonc` の vars）

- 買い（出力が SOL/USDC/USDT 以外のスワップ）: 1 回あたりの上限（`MAX_BUY_USD`）、直近 24 時間の合計上限（`DAILY_BUY_LIMIT_USD`）、価格インパクト上限（`MAX_PRICE_IMPACT_PCT`）。USD 額は入力側と出力側の評価額の大きい方。USD 換算できない買いや、Jupiter が価格インパクトを返さない買いは拒否。24 時間の合計には失敗した買いも含む（「失敗」の報告が確実とは限らないため）。
- すべてのスワップ: スリッページ上限（`MAX_SLIPPAGE_BPS`。Jupiter が実際に設定したスリッページも照合）、SOL 残高のリザーブ（`MIN_SOL_RESERVE`）、購入禁止ミント（`DENY_MINTS`）。
- SOL/USDC/USDT 同士のスワップ: スリッページ上限は `BASE_SWAP_MAX_SLIPPAGE_BPS`（既定 100 = 1%）、価格インパクト上限も適用。
- ミームコインから SOL/USDC/USDT へのエグジットには、サイズ上限も価格インパクト上限もありません。いつでもポジションを手仕舞いできます。
- キルスイッチ: `POST /admin/pause`（`ADMIN_API_TOKEN` が必要）または `TRADING_ENABLED=false`。停止中は売りも含めすべてのスワップを拒否します。

### 認証とシークレット

- Bearer トークンは SHA-256 ハッシュ同士の定数時間比較で照合します。32 文字未満や未設定のトークンはすべての認証を失敗させます（fail closed）。`ADMIN_API_TOKEN` が `MUSE_API_TOKEN` と同じ値の場合、`/admin/*` はすべて拒否されます（Muse が自分で停止を解除できないように）。
- 認証付きルートには IP 単位のレート制限（既定 120 リクエスト / 60 秒）があります。
- 秘密鍵・API トークン・RPC URL はすべて Wrangler secrets に置きます。リポジトリにもログにも出しません。秘密鍵は `@solana/web3.js` の `Keypair` として Worker 内で読み込み、エラーメッセージやログには一切含めません。
- 上流 API のエラーメッセージからは URL や API キーらしき文字列を除去してから返します。

### 残るリスク

- 検査できるのはトップレベルの命令とルート命令のアカウントまでです。Jupiter プログラムや各 AMM の内部で行われる CPI は信頼しています。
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

デプロイ、ウォレット作成、シークレット設定、Muse への最初のメッセージのテンプレートは [SETUP.md](SETUP.md) にあります。Muse にはこのリポジトリの URL とゲートウェイの URL を伝え、トークンは Secure Credentials Store に登録します（チャットには貼りません）。リポジトリが非公開の場合は、Muse の GitHub コネクターを接続するか、公開するか、スキルの内容を直接渡してください（リポジトリにシークレットは含まれていません）。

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
