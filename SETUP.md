# セットアップと運用（オペレーター向け）

このゲートウェイをデプロイし、Muse に渡すまでの手順です。所要時間は 30 分ほどです。

> **注意:** pnpm のスクリプトは必ず `pnpm run <名前>` で実行してください。特に `pnpm deploy` は pnpm 自体のワークスペース用コマンドで、このリポジトリのデプロイとは別物です。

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
pnpm install
pnpm run check   # 型チェック + テスト + デプロイのドライラン
```

## 3. Cloudflare にログイン

```bash
pnpm exec wrangler login
```

ブラウザが開くので、使うアカウントを許可します。

## 4. 取引上限を決める（`wrangler.jsonc` の `vars`）

秘密ではない設定は `wrangler.jsonc` に書きます。変更後は `pnpm run deploy` で反映されます。

| 変数 | 既定値 | 意味 |
|---|---|---|
| `TRADING_ENABLED` | `"true"` | `"false"` にすると売りを含むすべてのスワップを拒否 |
| `MAX_BUY_USD` | `"10"` | 1 回の買いの上限（USD） |
| `DAILY_BUY_LIMIT_USD` | `"50"` | 直近 24 時間の買いの合計上限（USD）。失敗・結果不明の買いも数える |
| `MAX_SLIPPAGE_BPS` | `"1500"` | スリッページの上限（bps、1500 = 15%）。全スワップに適用。Jupiter が注文に設定した実際のスリッページも照合する |
| `BASE_SWAP_MAX_SLIPPAGE_BPS` | `"100"` | SOL/USDC/USDT 同士のスワップに使う、より厳しいスリッページ上限（bps）。これらのスワップの既定スリッページは `DEFAULT_SLIPPAGE_BPS` とこの値の小さい方 |
| `DEFAULT_SLIPPAGE_BPS` | `"300"` | スリッページ未指定時の値（bps） |
| `MAX_PRICE_IMPACT_PCT` | `"5"` | 価格インパクト上限（%）。買いと SOL/USDC/USDT 同士のスワップに適用（ミームコインからのエグジットには適用しない）。価格インパクトが不明な買いは拒否 |
| `MIN_SOL_RESERVE` | `"0.02"` | スワップで使わずに残す SOL（手数料・rent 用） |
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

手順 6 のアドレスに、失ってもよい少額の SOL を送ります。`MIN_SOL_RESERVE`（既定 0.02 SOL）は手数料用に常に残るので、その分を上乗せしてください。新しいトークンを買うたびにトークンアカウントの rent（約 0.002 SOL）もかかります。

入金後、もう一度 `/v1/wallet` で残高を確認します。

## 10. Muse の設定

### (a) リポジトリとゲートウェイの URL を伝える

Muse には次の 2 つを伝えます。

- リポジトリ: `https://github.com/howamun-day/muse-solana-gateway`
- ゲートウェイ: 手順 5 の `GATEWAY_URL`

Muse は `AGENTS.md` とスキル（`skills/solana-memecoin-trader/SKILL.md`）を読み、手順を理解します。

**リポジトリが非公開の場合、Muse が読めるようにする必要があります。** 次のいずれかを選んでください。

- Muse の GitHub コネクターを、このリポジトリにアクセスできるアカウントで接続する。
- リポジトリを公開する。リポジトリにシークレットは含まれていません（秘密鍵・トークン・API キーはすべて Wrangler secrets と Muse の Secure Credentials Store にあります）。
- `AGENTS.md`、`SKILL.md`、`references/api.md` の内容を Muse に直接貼り付ける。

### (b) トークンを Secure Credentials Store に登録する

`MUSE_API_TOKEN` は Muse の Secure Credentials Store に登録します。**チャットには絶対に貼り付けないでください。** Muse 側には代替トークンしか渡らず、本物の値は Sentinel がネットワークの出口で差し替えます。

Sentinel がゲートウェイのホスト（`*.workers.dev`）への通信の承認を求めてきたら、`GATEWAY_URL` のホストであることを確認して許可します。

`ADMIN_API_TOKEN`、ウォレットの秘密鍵、バックアップファイルは Muse に渡しません。

### (c) 任意: MCP の Custom Connector

Muse に Custom Connector を作らせると、各操作をツールとして直接呼べます。

- URL: `<GATEWAY_URL>/mcp`（Streamable HTTP）
- ヘッダー: `Authorization: Bearer <MUSE_API_TOKEN>`（Secure Credentials Store の値を使う）

REST だけでも同じことができるので、必須ではありません。

### (d) 定期実行の例

- 1 時間ごと: 市場スキャン、候補の調査、必要なら売買
- 15〜30 分ごと: 保有ポジションの確認とエグジット判断（保有中のみ）
- 1 日 1 回: 取引の振り返りと戦略メモ（Memory.md）の更新、オーナーへの報告

呼び出し回数が増えると Jupiter のレート制限に当たりやすくなるので、間隔は短くしすぎないでください。

### Muse への最初のメッセージ（テンプレート）

`<GATEWAY_URL>` を置き換えて送ってください。トークンはこのメッセージに含めません。リポジトリが非公開なら、先に GitHub コネクターを接続しておくか、手順 1 の代わりにスキルの内容を貼り付けてください。

```text
Solana のミームコイン売買をお願いしたいです。専用のウォレットを用意し、少額の SOL を入れてあります。
このウォレットの運用（戦略、銘柄選び、サイズ、エントリーとエグジット）はすべてあなたの判断に任せます。

リポジトリ: https://github.com/howamun-day/muse-solana-gateway
ゲートウェイ URL: <GATEWAY_URL>

お願いしたいこと:
1. リポジトリの AGENTS.md と skills/solana-memecoin-trader/SKILL.md（参照: references/api.md）を読み
   （非公開リポジトリなので GitHub コネクター経由で読んでください）、
   この売買手順をあなたのスキルとして保存してください。
2. API トークンはチャットには書きません。Secure Credentials Store に MUSE_API_TOKEN という名前で
   登録したいので、登録の画面を出してください。私が値を入力します。ゲートウェイ URL は GATEWAY_URL として覚えてください。
3. /v1/policy と /v1/wallet を呼んで、接続できたことと残高・上限を報告してください。
4. あなたの売買戦略とリスク管理のルールを Memory.md に書き、取引のたびに記録をつけてください。
   結果を見て戦略を見直してかまいません。
5. 定期タスクを設定してください（目安: 1 時間ごとに市場スキャンと売買判断、保有中は 15〜30 分ごとにポジション確認、
   1 日 1 回の振り返りと私への短い報告）。

守ってほしいこと:
- 秘密鍵は不要です。求めないでください。出金や送金もできない仕組みです。
- ゲートウェイの上限は私が決めたものです。回避しようとしないでください。
- 私が停止を指示したら、取引をやめて保有状況を報告してください。
```

## 運用

以下の例では `ADMIN_API_TOKEN` を `read -rs ADMIN_API_TOKEN` で読み込んである前提です。

### 一時停止と再開（キルスイッチ）

```bash
curl -s -X POST -H "Authorization: Bearer $ADMIN_API_TOKEN" "$GATEWAY_URL/admin/pause"    # {"paused":true}
curl -s -X POST -H "Authorization: Bearer $ADMIN_API_TOKEN" "$GATEWAY_URL/admin/resume"   # {"paused":false}
curl -s -H "Authorization: Bearer $ADMIN_API_TOKEN" "$GATEWAY_URL/admin/status"           # {"paused":false,"dailyBuyUsedUsd":12.4}
```

停止中は売りも含めすべてのスワップが拒否されます。市場データの取得はできます。停止状態は Durable Object に保存され、再デプロイしても維持されます。

### 取引履歴を見る

```bash
curl -s -H "Authorization: Bearer $MUSE_API_TOKEN" "$GATEWAY_URL/v1/trades?limit=20"
```

各取引には Muse が書いた理由（`reason`）、状態、署名が記録されています。オンチェーンの記録は Solscan（`https://solscan.io/account/<アドレス>`）で確認できます。

### ログを見る

```bash
pnpm exec wrangler tail
```

スワップごとに `swap` / `swap_error` イベント、停止・再開時に `paused` / `resumed` が出力されます。

### 上限を変える

`wrangler.jsonc` の `vars` を編集して `pnpm run deploy`。Cloudflare のダッシュボードで変更しても、次のデプロイで `wrangler.jsonc` の値に戻ります。

### トークンをローテーションする

```bash
openssl rand -base64 48                          # 新しい値をパスワードマネージャーに保存
pnpm exec wrangler secret put MUSE_API_TOKEN     # 即時反映。古いトークンは使えなくなる
```

その後、Muse の Secure Credentials Store の値を更新します。`ADMIN_API_TOKEN` も同じ手順です。トークンが漏れた疑いがあるときは、先に一時停止してからローテーションしてください。

### 緊急時（資金を引き揚げる）

1. 一時停止する（`/admin/pause`）。急ぐ場合は `TRADING_ENABLED` を `"false"` にしてデプロイしてもよい。
2. パスワードマネージャーのバックアップ（JSON 配列）を Phantom や Solflare の「秘密鍵をインポート」で読み込み、別のウォレットへ送金する。
   ウォレットが JSON 配列を受け付けない場合は、次のコマンドで base58 に変換できます（秘密鍵が画面に表示されるので注意）。

   ```bash
   node -e 'const A="123456789ABCDEFGHJKLMNPQRSTUVWXYZabcdefghijkmnopqrstuvwxyz",b=Buffer.from(JSON.parse(require("fs").readFileSync(process.argv[1],"utf8")));let n=BigInt("0x"+b.toString("hex")),s="";while(n>0n){s=A[Number(n%58n)]+s;n/=58n}let z=0;while(b[z]===0)z++;console.log("1".repeat(z)+s)' wallet-XXXXXXXX.keypair.json
   ```

   Solana CLI を使う場合は `solana transfer --keypair wallet-XXXXXXXX.keypair.json <送金先> ALL` でも送れます。
3. 作業後、一時ファイルを削除する。ウォレットを作り直す場合は `pnpm run wallet:generate` を再実行する（`WALLET_SECRET_KEY` が上書きされる）。

## トラブルシューティング

| 症状 | 原因と対処 |
|---|---|
| `401 unauthorized` | トークンの誤り、または `MUSE_API_TOKEN` が未設定か 32 文字未満。`/admin/*` で出る場合は `ADMIN_API_TOKEN` が未設定か誤り、または `MUSE_API_TOKEN` と同じ値 |
| 全エンドポイントが `500 internal_error` | `wrangler.jsonc` の vars に不正な値（数値でない、`EXTRA_ALLOWED_PROGRAMS` / `DENY_MINTS` に不正なアドレス） |
| `500 misconfigured` | `WALLET_SECRET_KEY` が未設定か読み込めない。手順 6 をやり直すか、バックアップから手動登録 |
| `422 transaction_rejected`（`program ... is not in the allowlist`） | Jupiter が許可リスト外のプログラムを含むトランザクションを返した。`JUPITER_EXCLUDE_ROUTERS` を変更した場合はまず既定値に戻す。Solscan でプログラムを確認し、信頼できる場合だけ `EXTRA_ALLOWED_PROGRAMS` に追加する |
| `422 transaction_rejected`（`priority fee ... exceeds cap`） | ネットワーク混雑時。必要なら `MAX_PRIORITY_FEE_SOL` を上げる |
| `422 transaction_rejected`（`top-level SOL outflow ...`） | rent などが `MAX_SOL_OVERHEAD` を超えた。頻発する場合だけ少し上げる |
| `422 transaction_rejected`（`unknown Jupiter instruction`、`route output does not go to the wallet's token account ...` など） | Jupiter のトランザクション形式が想定外。資金は動いていない。続く場合は `pnpm exec wrangler tail` でメッセージを確認し、コードの更新を検討する |
| `422 policy_violation`（`Jupiter did not report price impact ...`） | Jupiter が価格インパクトを返さなかったため買いを拒否した。時間をおけば通ることが多い |
| `422 no_route` | Jupiter がルートを見つけられない（新しすぎる・流動性が薄いトークン）。ゲートウェイ側の問題ではない |
| `503 upstream_rate_limited` | Jupiter または RPC のレート制限（ゲートウェイは 1 回再試行済み）。`JUPITER_API_KEY` と `SOLANA_RPC_URL` を設定する。Muse の実行間隔を延ばす |
| `429 rate_limited` | ゲートウェイの IP 単位の制限（既定 120 回 / 60 秒）。Muse の呼び出し頻度を下げるか、`ratelimits` を調整する |
| `502 upstream_error`（`solana-rpc`、`HTTP 403`） | RPC が Workers からのアクセスを拒否している。Helius など Workers から使える RPC を `SOLANA_RPC_URL` に設定する |
| `/v1/wallet` の USD 評価額が `null` | Jupiter に価格がないトークン。残高自体は正しい |
| `pnpm deploy` でエラーになる | pnpm 組み込みのコマンドが動いている。`pnpm run deploy` を使う |
