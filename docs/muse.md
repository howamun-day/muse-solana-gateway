# Muse に渡す

[setup.md](setup.md) を終え、ウォレットに入金したあとの手順です。Muse はこのリポジトリの [AGENTS.md](../AGENTS.md) から読み始め、[スキル](../skills/solana-memecoin-trader/SKILL.md) に沿って売買します。

## 1. リポジトリとゲートウェイの URL を伝える

Muse には次の 2 つを伝えます。

- リポジトリ: `https://github.com/howamun-day/muse-solana-gateway`
- ゲートウェイ: [setup.md](setup.md) の手順 5 で控えた `GATEWAY_URL`

## 2. リポジトリを読めるようにする

リポジトリが非公開の場合、Muse が読めるようにする必要があります。次のいずれかを選んでください。

- Muse の GitHub コネクターを、このリポジトリにアクセスできるアカウントで接続する。
- リポジトリを公開する。リポジトリにシークレットは含まれていません（秘密鍵・トークン・API キーはすべて Wrangler secrets と Muse の Secure Credentials Store にあります）。
- `AGENTS.md`、`skills/solana-memecoin-trader/SKILL.md`、`skills/solana-memecoin-trader/references/api.md` の内容を Muse に直接貼り付ける。

## 3. トークンを Secure Credentials Store に登録する

`MUSE_API_TOKEN` は Muse の Secure Credentials Store に登録します。**チャットには絶対に貼り付けないでください。** Muse 側には代替トークンしか渡らず、本物の値は Sentinel がネットワークの出口で差し替えます。

Sentinel がゲートウェイのホスト（`*.workers.dev`）への通信の承認を求めてきたら、`GATEWAY_URL` のホストであることを確認して許可します。

`ADMIN_API_TOKEN`、ウォレットの秘密鍵、バックアップファイルは Muse に渡しません。

## 4. 任意: MCP の Custom Connector

Muse に Custom Connector を作らせると、各操作をツールとして直接呼べます。

- URL: `<GATEWAY_URL>/mcp`（Streamable HTTP）
- ヘッダー: `Authorization: Bearer <MUSE_API_TOKEN>`（Secure Credentials Store の値を使う）

REST だけでも同じことができるので、必須ではありません。

## 5. 定期実行

目安:

- 1 時間ごと: 市場スキャン、候補の調査、必要なら売買
- 15〜30 分ごと: 保有ポジションの確認とエグジット判断（保有中のみ）
- 1 日 1 回: 取引の振り返りと戦略メモ（Memory.md）の更新、オーナーへの報告

呼び出し回数が増えると Jupiter のレート制限に当たりやすくなるので、間隔は短くしすぎないでください。

## Muse への最初のメッセージ（テンプレート）

`<GATEWAY_URL>` を置き換えて送ってください。トークンはこのメッセージに含めません。リポジトリが非公開なら、先に GitHub コネクターを接続しておくか、1 の代わりにスキルの内容を貼り付けてください。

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

## 渡したあと

- 取引の確認、停止、トークンのローテーション: [operations.md](operations.md)
- Muse が守る上限の中身: [limits.md](limits.md)
