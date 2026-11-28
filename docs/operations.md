# 運用

以下の例では、`GATEWAY_URL` を設定し、トークンを `read -rs MUSE_API_TOKEN` / `read -rs ADMIN_API_TOKEN` で読み込んである前提です（画面にもシェルの履歴にも残りません）。

## 一時停止と再開（キルスイッチ）

```bash
curl -s -X POST -H "Authorization: Bearer $ADMIN_API_TOKEN" "$GATEWAY_URL/admin/pause"    # {"paused":true}
curl -s -X POST -H "Authorization: Bearer $ADMIN_API_TOKEN" "$GATEWAY_URL/admin/resume"   # {"paused":false}
curl -s -H "Authorization: Bearer $ADMIN_API_TOKEN" "$GATEWAY_URL/admin/status"           # {"paused":false,"dailyBuyUsedUsd":12.4}
```

停止中は売りも含めすべてのスワップが拒否されます。市場データの取得はできます。停止状態は Durable Object に保存され、再デプロイしても維持されます。

## 取引履歴を見る

```bash
curl -s -H "Authorization: Bearer $MUSE_API_TOKEN" "$GATEWAY_URL/v1/trades?limit=20"
```

各取引には Muse が書いた理由（`reason`）、状態、署名が記録されています。記録されるのは署名まで進んだ取引だけで、ポリシーや検査で拒否されたリクエストは残りません。オンチェーンの記録は Solscan（`https://solscan.io/account/<アドレス>`）で確認できます。

## ログを見る

```bash
pnpm exec wrangler tail
```

スワップごとに `swap` / `swap_error` イベント、停止・再開時に `paused` / `resumed` が出力されます。

## 上限を変える

`wrangler.jsonc` の `vars` を編集して `pnpm run deploy`。Cloudflare のダッシュボードで変更しても、次のデプロイで `wrangler.jsonc` の値に戻ります。変数の一覧は [setup.md](setup.md#4-取引上限を決める)、判定のしかたは [limits.md](limits.md)。

## トークンをローテーションする

```bash
openssl rand -base64 48                          # 新しい値をパスワードマネージャーに保存
pnpm exec wrangler secret put MUSE_API_TOKEN     # 即時反映。古いトークンは使えなくなる
```

その後、Muse の Secure Credentials Store の値を更新します。`ADMIN_API_TOKEN` も同じ手順です（`MUSE_API_TOKEN` と同じ値にはしないこと）。トークンが漏れた疑いがあるときは、先に一時停止してからローテーションしてください。

## 緊急時（資金を引き揚げる）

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
| `500 misconfigured` | `WALLET_SECRET_KEY` が未設定か読み込めない。[setup.md](setup.md) の手順 6 をやり直すか、バックアップから手動登録 |
| `422 transaction_rejected`（`program ... is not in the allowlist`） | Jupiter が許可リスト外のプログラムを含むトランザクションを返した。`JUPITER_EXCLUDE_ROUTERS` を変更した場合はまず既定値に戻す。Solscan でプログラムを確認し、信頼できる場合だけ `EXTRA_ALLOWED_PROGRAMS` に追加する |
| `422 transaction_rejected`（`priority fee ... exceeds cap`） | ネットワーク混雑時。必要なら `MAX_PRIORITY_FEE_SOL` を上げる |
| `422 transaction_rejected`（`top-level SOL outflow ...`） | rent などが `MAX_SOL_OVERHEAD` を超えた。頻発する場合だけ少し上げる |
| `422 transaction_rejected`（`unknown or unsupported Jupiter instruction`、`Jupiter route output does not go to the wallet's token account ...`、`Jupiter route spends ...` など） | Jupiter のトランザクション形式や内容が想定外。署名していないので資金は動いていない。続く場合は `pnpm exec wrangler tail` でメッセージを確認し、コードの更新を検討する |
| `422 policy_violation`（`Jupiter did not report price impact ...`） | Jupiter が価格インパクトを返さなかったため拒否した。時間をおけば通ることが多い |
| `422 no_route` | Jupiter がルートを見つけられない（新しすぎる・流動性が薄いトークン）。ゲートウェイ側の問題ではない |
| `503 upstream_rate_limited` | Jupiter または RPC のレート制限（ゲートウェイは 1 回再試行済み）。`JUPITER_API_KEY` と `SOLANA_RPC_URL` を設定する。Muse の実行間隔を延ばす |
| `429 rate_limited` | ゲートウェイの IP 単位の制限（既定 120 回 / 60 秒）。Muse の呼び出し頻度を下げるか、`ratelimits` を調整する |
| `502 upstream_error`（`solana-rpc`、`HTTP 403`） | RPC が Workers からのアクセスを拒否している。Helius など Workers から使える RPC を `SOLANA_RPC_URL` に設定する |
| `/v1/wallet` の USD 評価額が `null` | Jupiter に価格がないトークン。残高自体は正しい |
| `pnpm deploy` でエラーになる | pnpm 組み込みのコマンドが動いている。`pnpm run deploy` を使う |
