# 取引の上限とポリシー

オペレーターが決めた上限を、ゲートウェイがスワップごとに強制します。各変数の既定値と設定方法は [setup.md の変数一覧](setup.md#4-取引上限を決める) にあります。ここでは判定のしかたを説明します。

上限に引っかかると `422 policy_violation` が返り、`details.violations` に理由が並びます（メッセージ一覧は [API リファレンス](../skills/solana-memecoin-trader/references/api.md#errors)）。`quote_swap` では同じ判定結果が `allowed` / `violations` として返るので、実行前に確認できます。

## スワップの分類

| 種類 | 条件 | 例 |
|---|---|---|
| 買い（buy） | 出力が SOL / USDC / USDT 以外 | SOL → ミームコイン、ミームコイン → 別のミームコイン |
| エグジット（exit） | 出力が SOL / USDC / USDT | ミームコイン → SOL |
| 基軸通貨同士 | 入力も出力も SOL / USDC / USDT | SOL → USDC（分類上はエグジット） |

## 適用される上限

| 上限 | 買い | ミームコインからのエグジット | 基軸通貨同士 |
|---|---|---|---|
| 1 回の上限 `MAX_BUY_USD` | 適用 | なし | なし |
| 24 時間の買い枠 `DAILY_BUY_LIMIT_USD` | 適用 | なし | なし |
| 価格インパクト上限 `MAX_PRICE_IMPACT_PCT` | 適用（不明なら拒否） | なし | 適用（不明なら拒否） |
| スリッページ上限 | `MAX_SLIPPAGE_BPS` | `MAX_SLIPPAGE_BPS` | `BASE_SWAP_MAX_SLIPPAGE_BPS` と `MAX_SLIPPAGE_BPS` の小さい方 |
| Jupiter が注文に設定したスリッページ ≤ 上限 | 適用 | 適用 | 適用 |
| 購入禁止 `DENY_MINTS`（出力側） | 適用 | 適用 | 適用 |
| 一時停止 / `TRADING_ENABLED=false` | 拒否 | 拒否 | 拒否 |

ミームコインからのエグジットにはサイズ上限も価格インパクト上限もないので、停止中でない限りいつでも手仕舞いできます。

## 買いの USD 額

- Jupiter の注文に含まれる入力側・出力側の USD 評価額の大きい方を使います。注文に評価額がなければ Jupiter Price API で計算します。片側の価格がおかしくても、買いが小さく見えることはありません。
- どちらの側も価格がわからない買いは拒否します。

## 24 時間の買い枠

- 直近 24 時間（ローリング）に署名まで進んだ買いの USD 額を合計します。
- 状態が `success` / `failed` / `unknown` / `pending` のどれでも数えます。「失敗」の報告が確実とは限らず、トランザクションが後から着地する可能性があるためです。失敗した試行も枠を消費します。
- ポリシーや検査で拒否されたリクエストは記録されず、枠も消費しません。
- 残りは `GET /v1/policy` の `dailyBuyRemainingUsd`、オペレーターは `GET /admin/status` で確認できます。
- スワップは Durable Object で 1 件ずつ処理されるので、同時リクエストで枠を超えることはできません。

## スリッページ

- Muse が `slippageBps` を省略した場合、`DEFAULT_SLIPPAGE_BPS` を使います。基軸通貨同士のスワップでは `DEFAULT_SLIPPAGE_BPS` と `BASE_SWAP_MAX_SLIPPAGE_BPS` の小さい方です。
- 指定値が上限を超えると拒否します。Jupiter が注文に設定した実際のスリッページも上限と照合し、さらにトランザクション内のルート命令のスリッページがリクエスト値以下であることも検査します（[security.md](security.md)）。

## 価格インパクト

- Jupiter が報告する価格インパクト（%、絶対値）を `MAX_PRICE_IMPACT_PCT` と比べます。
- 買いと基軸通貨同士のスワップでは、Jupiter が価格インパクトを報告しない場合も拒否します（判断材料なしで取引しないため）。

## SOL のリザーブと残高

- `MIN_SOL_RESERVE`（Worker 設定では 0.01 SOL）は手数料と rent のための予備額です。SOL のスワップ入力額は、残高から予備額を引いた範囲に制限されます。`percent` 指定もその範囲を基準にします。
- `execute_swap` で残高が足りなければ `422 insufficient_balance` を返します。`quote_swap` は残高不足を `violations` に入れて返すだけなので、入金前でも見積もりを取れます。
- トランザクションがスワップ入力額とは別に送れる SOL は `MAX_SOL_OVERHEAD` まで、優先手数料は `MAX_PRIORITY_FEE_SOL` までです。新しいトークンを買うたびにトークンアカウントの rent（約 0.002 SOL）がかかります。

## 停止

- `POST /admin/pause`（`ADMIN_API_TOKEN`）で即時に停止し、`/admin/resume` で再開します。停止状態は Durable Object に保存され、再デプロイ後も残ります。
- `TRADING_ENABLED="false"` にしてデプロイしても停止できます。
- どちらの場合も、売りを含むすべてのスワップを拒否します。市場データの取得や見積もりはできます。
