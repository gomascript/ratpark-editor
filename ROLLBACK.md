# AI 執筆補助を戻す手順

履歴は残るので、どれもあとで入れ直せます。

## AI 執筆補助を入れる前に戻す

入れる前の状態は `96aa44b` です。それより後の変更をすべて打ち消します。

```
git revert --no-edit 96aa44b..HEAD
git push origin main
```

## 「相談」タブを入れる前に戻す

```
git revert --no-edit e274194..HEAD
```

## サイドバーをタブ分けする前に戻す

プロプラン対応は残ります。タブ分け、名前の変更、殴り書きの整形、相談がなくなります。

```
git revert --no-edit 537bb82..HEAD
```

## プロプラン対応の前に戻す（APIキー専用の版にする）

```
git revert --no-edit 94a6fd1..HEAD
```

原稿リポジトリの `.github/workflows/ratpark-ai.yml` は、残しておいても動きません（消してもかまいません）。

PC の自動起動をやめるには、PC で `node "$HOME\ratpark-ai.mjs" --uninstall` を実行します。
