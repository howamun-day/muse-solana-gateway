# セットアップ

ゲートウェイをデプロイし、ウォレットを用意するまでの手順です。所要時間は 30 分ほどです。終わったら [muse.md](muse.md) に進んで Muse に渡します。

> [!NOTE]
> pnpm のスクリプトは必ず `pnpm run <名前>` で実行してください。特に `pnpm deploy` は pnpm 自体のワークスペース用コマンドで、このリポジトリのデプロイとは別物です。

## 1. 前提

- Cloudflare アカウント（Workers の無料プランで動きます。Durable Objects は SQLite バックエンドを使用）
- Node.js 22 以上
- pnpm（`corepack enable` で有効化できます）
- パスワードマネージャー（秘密鍵のバックアップとトークンの保管に使います）
- Jupiter の API キー（無料、https://portal.jup.ag で取得）
- Solana RPC の URL（[Helius](https://www.helius.dev/) の無料プランを推奨）

## 2. 取得とインストール

```bash
git clone https://github.com/howamun-day/muse-solana-gateway.git
cd muse-solana-gateway
pnpm install --frozen-lockfile
pnpm run check   # 型チェック + テスト + デプロイのドライラン
```

## 3. Cloudflare にログイン

```bash
pnpm exec wrangler login
```

ブラウザが開くので、使うアカウントを許可します。

## 4. 取引上限を決める

秘密ではない設定は `wrangler.jsonc` の `vars` に書きます。変更後は `pnpm run deploy` で反映されます。各上限がどのスワップに適用されるかは [limits.md](limits.md) を参照してください。

| 変数 | 既定値 | 意味 |
|---|---|---|
| `TRADING_ENABLED` | `"true"` | `"false"` にすると売りを含むすべてのスワップを拒否 |
| `MAX_BUY_USD` | `"10"` | 1 回の買いの上限（USD） |
| `DAILY_BUY_LIMIT_USD` | `"50"` | 直近 24 時間の買いの合計上限（USD）。失敗・結果不明の買いも数える |
| `MAX_SLIPPAGE_BPS` | `"1500"` | スリッページの上限（bps、1500 = 15%） |
| `BASE_SWAP_MAX_SLIPPAGE_BPS` | `"100"` | SOL/USDC/USDT 同士のスワップに使う、より厳しいスリッページ上限（bps） |
| `DEFAULT_SLIPPAGE_BPS` | `"300"` | スリッページ未指定時の値（bps） |
| `MAX_PRICE_IMPACT_PCT` | `"5"` | 価格インパクト上限（%）。買いと SOL/USDC/USDT 同士のスワップに適用 |
| `MIN_SOL_RESERVE` | `"0.01"` | SOL のスワップ入力額を計算するときに差し引く予備額（手数料・rent 用） |
| `MAX_SOL_OVERHEAD` | `"0.01"` | トランザクションがスワップ入力額とは別に送れる SOL の上限（一時アカウントの rent など） |
| `MAX_PRIORITY_FEE_SOL` | `"0.002"` | 優先手数料の上限（SOL） |
| `JUPITER_EXCLUDE_ROUTERS` | `"jupiterz,dflow,okx"` | 除外する Jupiter ルーター。既定では Metis のみ使う。空にすると他ルーターも使うが、その多くは許可リスト外のプログラムを使うため署名前検査で拒否される |
| `EXTRA_ALLOWED_PROGRAMS` | `""` | 許可リストに追加するプログラム ID（カンマ区切り） |
| `DENY_MINTS` | `""` | 購入を禁止するミント（カンマ区切り）。売却は可能 |
| `REPO_URL` | `"https://github.com/howamun-day/muse-solana-gateway"` | `/` と `/openapi.json` に表示するリポジトリ URL |

IP 単位のレート制限は `ratelimits` の `simple`（既定 `limit: 120`, `period: 60`）で変更できます。

数値として読めない値や不正なプログラム ID を入れると、認証付きの全エンドポイントが `500 internal_error` になります。

## 5. 初回デプロイ

```bash
pnpm run deploy
```

表示された URL（例 `https://muse-solana-gateway.<アカウント>.workers.dev`）を控えます。これが `GATEWAY_URL` です。

この時点ではシークレットが未設定なので、`/v1/*` はすべて `401` を返します（安全側に倒れる設計）。

## 6. ウォレットを作る

```bash
pnpm run wallet:generate
```

- 新しい鍵ペアを作り、秘密鍵を `WALLET_SECRET_KEY` シークレットとして Worker に登録します。秘密鍵は画面に表示されません。
- バックアップとして `wallet-XXXXXXXX.keypair.json`（パーミッション 600、gitignore 済み）がカレントディレクトリに作られます。
  1. このファイルの中身をパスワードマネージャーに保存する。
  2. ファイルを削除する（`rm wallet-*.keypair.json`）。
- バックアップは緊急時に手動で出金するための唯一の手段です。ゲートウェイには出金機能がありません。
- `--no-backup` を付けるとバックアップを作りません。その場合、資金はスワップできても取り出せなくなります。
- 表示されたアドレスも控えておきます（Solscan で残高を確認できます）。

`wrangler secret put` が失敗した場合は、バックアップの中身（JSON 配列）を手動で登録します。

```bash
pnpm exec wrangler secret put WALLET_SECRET_KEY   # プロンプトに JSON 配列を貼り付ける
```

## 7. シークレットを登録する

シークレットは必ず `wrangler secret put` で登録します。値はプロンプトに貼り付けるので、シェルの履歴に残りません。コマンドライン引数や `echo` で渡さないでください。

```bash
# 1. Muse 用トークン（32 文字以上必須）。生成した値をパスワードマネージャーに保存してから登録する
openssl rand -base64 48
pnpm exec wrangler secret put MUSE_API_TOKEN

# 2. 管理者用トークン（一時停止用）。必ず MUSE_API_TOKEN とは別の値にする。Muse には渡さない
openssl rand -base64 48
pnpm exec wrangler secret put ADMIN_API_TOKEN

# 3. Jupiter API キー（https://portal.jup.ag で無料取得）
pnpm exec wrangler secret put JUPITER_API_KEY

# 4. Solana RPC URL（例: https://mainnet.helius-rpc.com/?api-key=...）
pnpm exec wrangler secret put SOLANA_RPC_URL
```

| シークレット | 必須 | 説明 |
|---|---|---|
| `WALLET_SECRET_KEY` | 必須 | 手順 6 で登録済み。base58 または JSON 配列（64 バイト） |
| `MUSE_API_TOKEN` | 必須 | `/v1/*` と `/mcp` の Bearer トークン。32 文字未満だと全リクエストが 401 |
| `ADMIN_API_TOKEN` | 推奨 | `/admin/*` 用。未設定、または `MUSE_API_TOKEN` と同じ値の場合、`/admin/*` は常に 401（キルスイッチが使えない）。同じ値を拒否するのは、Muse が自分で停止を解除できないようにするため |
| `JUPITER_API_KEY` | 事実上必須 | 未設定だとキーレス（約 0.5 リクエスト/秒）になり、通常の 4〜5 回の連続呼び出しで制限に当たる |
| `SOLANA_RPC_URL` | 推奨 | 残高取得用。Helius の無料プランを推奨。公開 RPC（`api.mainnet-beta.solana.com`）はクラウドの IP を拒否する（403）。PublicNode の無料エンドポイントはトークンなしでは `getTokenAccountsByOwner` に対応しない。未設定時は Jupiter の holdings エンドポイント（上流で非推奨、Jupiter のレート制限を共有）で代用する |

シークレットは登録した時点で反映されます。再デプロイは不要です。

## 8. 動作確認

```bash
GATEWAY_URL=https://muse-solana-gateway.<アカウント>.workers.dev
read -rs MUSE_API_TOKEN   # トークンを貼り付けて Enter（画面にも履歴にも残らない）

curl -s "$GATEWAY_URL/health"
# {"ok":true}

curl -s -H "Authorization: Bearer $MUSE_API_TOKEN" "$GATEWAY_URL/v1/policy"
# "canTrade": true と上限値が返る

curl -s -H "Authorization: Bearer $MUSE_API_TOKEN" "$GATEWAY_URL/v1/wallet"
# 手順 6 のアドレスと残高 0 が返る
```

## 9. ウォレットに入金する

手順 6 のアドレスに、失ってもよい少額の SOL を送ります。SOL のスワップ入力額を計算するときに `MIN_SOL_RESERVE`（Worker 設定では 0.01 SOL）が差し引かれるので、その分を上乗せしてください。新しいトークンの口座を作るときは rent（約 0.002 SOL）もかかります。

入金後、もう一度 `/v1/wallet` で残高を確認します。

## 次のステップ

- Muse に渡す: [muse.md](muse.md)
- 日々の運用とトラブル対応: [operations.md](operations.md)
