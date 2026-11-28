# セキュリティモデル

ゲートウェイの目的は、Muse に売買の判断を任せつつ、ウォレットから資金が出ていく経路をなくすことです。取引の上限（サイズ、24 時間の買い枠、スリッページ、価格インパクト）は [limits.md](limits.md) を参照してください。

## できないこと

- 出金・送金・任意トランザクションの署名を行うエンドポイントはありません。
- 署名するのは、Worker 自身が Jupiter から取得した、`taker` が自分のウォレットのスワップトランザクションだけです。Muse がトランザクションを渡す手段はありません。

## 署名前のトランザクション検査（`src/solana/inspect.ts`）

Jupiter の応答が悪意あるものだったり壊れていたりしても、ウォレットから価値が流出しないように、署名前に次の点を確認します。1 つでも満たさなければ署名せず `transaction_rejected` を返します。

### 注文との照合（`src/trading.ts`）

- 注文の入力ミント・出力ミントがリクエストと一致し、入力額がリクエスト以下であること（違えば `order_mismatch`）。

### プログラム

- 許可リスト: System、Compute Budget、SPL Token、Token-2022、Associated Token、Jupiter v6、Memo のみ。追加は `EXTRA_ALLOWED_PROGRAMS`。
- プログラム ID はトランザクションの静的キーでなければならない（アドレスルックアップテーブル経由は不可）。

### Jupiter のルート命令

- 受け付けるのは ExactIn の `route_v2` / `shared_accounts_route_v2` のみで、1 トランザクションに 1 つだけ。ルートを含まないトランザクションも拒否。
- ルートの authority が自分のウォレットであること。
- ルート命令に埋め込まれた値を注文と照合: `in_amount` が注文の入力額と一致、`quoted_out_amount` が注文の見積もり以上、`slippage_bps` がリクエストのスリッページ以下。
- 出力先は「自分のウォレットの出力ミント用 ATA」に限る（Token / Token-2022 の両方で導出して照合）。ATA のアドレスは所有者とミントの両方で決まるので、ミントがアドレスルックアップテーブル経由で渡されても出力ミントを固定できます。出力ミントが静的キーの場合は直接も照合します。

### SOL とアカウント

- ウォレットからの SOL 送金は、自分のアカウント（wSOL のラップ先など、自分のトークンアカウント）宛てのみ。
- トップレベルの SOL 流出の合計は「スワップ入力額（SOL を売る場合）+ `MAX_SOL_OVERHEAD`」まで。
- 新しく作成できるアカウントはトークンアカウントのみで、同じトランザクション内で自分のウォレット用に初期化されなければならない。
- ATA の作成は自分のウォレット用に限る。

### トークン命令

- トップレベルで許可するのはアカウント初期化（`InitializeAccount` / `2` / `3`）、`SyncNative`、`CloseAccount` のみ。送金・Approve・SetAuthority などは拒否。
- `CloseAccount` の rent 返却先は自分のウォレットに限る。

### 手数料

- Compute Budget は `SetComputeUnitLimit`、`SetComputeUnitPrice`、`RequestHeapFrame`、`SetLoadedAccountsDataSizeLimit` のみ。
- 優先手数料（CU 単価 × CU 上限）は `MAX_PRIORITY_FEE_SOL` まで。

### ルーター

- 既定では Jupiter の Metis ルーターのみ使用（`JUPITER_EXCLUDE_ROUTERS=jupiterz,dflow,okx`）。中身を検査できるトランザクションだけを扱うためです（理由は [architecture.md](architecture.md#なぜ-metis-ルーターだけか)）。

実際の Jupiter Swap V2 トランザクション（`route_v2` / `shared_accounts_route_v2`、pump.fun 銘柄と Token-2022 銘柄を含む）がこの検査をそのまま通ることを、テスト（`test/real-jupiter.test.ts`）で確認しています。

## 認証とシークレット

- Bearer トークン（`Authorization: Bearer` または `X-API-Key`）は SHA-256 ハッシュ同士の定数時間比較で照合します。
- 32 文字未満や未設定のトークンはすべての認証を失敗させます（fail closed）。
- `ADMIN_API_TOKEN` が `MUSE_API_TOKEN` と同じ値の場合、`/admin/*` はすべて拒否されます。Muse が自分で停止を解除できないようにするためです。
- 認証付きルートには IP 単位のレート制限（既定 120 リクエスト / 60 秒）があり、トークンの総当たりも遅くします。
- 秘密鍵・API トークン・RPC URL はすべて Wrangler secrets に置きます。リポジトリにもログにも出しません。
- 秘密鍵は `@solana/web3.js` の `Keypair` として Worker 内で読み込みます。読み込みに失敗しても、エラーメッセージやログに鍵の情報は含めません。
- 上流 API のエラーメッセージからは、リクエスト URL や API キーらしき文字列を除去してから返します。
- 依存関係は固定バージョンで、公開直後のパッケージは入れません（[architecture.md](architecture.md#依存関係のサプライチェーン対策)）。

## 残るリスク

- 検査できるのはトップレベルの命令と、ルート命令の引数・アカウントまでです。Jupiter プログラムや各 AMM の内部で行われる CPI は信頼しています。
- `MUSE_API_TOKEN` が漏れると、第三者が上限の範囲内で不利な取引をしたり、ラグプル銘柄を買ったりできます。資金を抜き取ることはできませんが、価値を失わせることはできます。漏れた疑いがあれば一時停止してローテーションしてください（[operations.md](operations.md)）。
- ミームコインは価値がゼロになることがよくあります。失ってもよい金額だけを入れてください。
- Muse の判断そのものは保証されません。上限は損失の速さを抑えるだけです。
- Jupiter の API キーなし（キーレス）は約 0.5 リクエスト/秒で、通常の 4〜5 回の連続呼び出しでも制限に当たります。API キーの設定は事実上必須です。
- ウォレットのバックアップ（パスワードマネージャー内）が漏れると、ゲートウェイを経由せずに資金を抜かれます。
