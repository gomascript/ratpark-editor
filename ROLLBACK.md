# AI 執筆補助を戻す手順

履歴は残るので、どれもあとで入れ直せます。

## AI 執筆補助を入れる前に戻す

入れる前の状態は `96aa44b` です。それより後の変更をすべて打ち消します。

```
git revert --no-edit 96aa44b..HEAD
git push origin main
```

## プロプラン対応だけを戻す（APIキー専用の版にする）

コミット「AI 執筆補助をプロプランで動くようにする」と「AI係の設定を PC の Claude に任せられるようにする」を、新しい順に `git revert` で打ち消します。

原稿リポジトリの `.github/workflows/ratpark-ai.yml` は、残しておいても動きません（消してもかまいません）。

PC の自動起動をやめるには、PC で `node "$HOME\ratpark-ai.mjs" --uninstall` を実行します。
