# RatPark執筆エディタ

スマホで小説・シナリオを書くためのエディタです（GitHub Pages で配信）。
原稿は別のリポジトリにあり、このページは GitHub API でそれを読み書きします。
トークンはブラウザの中（localStorage）にだけ保存されます。

## ファイル

- `index.html` … エディタ本体
- `ai.js` … AI 執筆補助（右上の ✦ ボタンで開くパネル、文章を選択したときに出るボタン）
- `ai-plan.js` … AI 執筆補助をプロプランで動かす部分（依頼を GitHub に置いて結果を受け取る）
- `worker/ratpark-ai.mjs` … 依頼を処理する「AI係」。PC と GitHub Actions の両方で同じものを使う
- `ai-setup.html` … AI 執筆補助のはじめての設定（使う人向けの手順）
- `proofread.js` … 校正スキルのチェッカー（`RatRark_scenario/.claude/skills/ratpark-proofread/scripts/proofread.py`）を JavaScript に移したもの。proofread.py を直したら、こちらも合わせて直す
- `vendor/anthropic-sdk-1.20.0.js` … Claude API の公式 SDK（`@anthropic-ai/sdk` 1.20.0 を esbuild で1ファイルにまとめたもの。ライセンスは `vendor/anthropic-sdk-LICENSE.txt`）

## AI 執筆補助

- **APIキーは登録しなくても、すべての機能が動きます。** 契約中の Claude プロプランで動きます。
- **執筆中は PC を起動し、「AI係」（`node ratpark-ai.mjs`）を開いたままにしてください。** Windows では `--install` で自動起動を登録できます。PC が止まっているときは GitHub Actions で動くため、1回に1〜数分かかります。設定の手順は `ai-setup.html` にあります。
- 動かし方は次の順に決まります。
  1. APIキーを登録していて、個別修正（類似表現・キャラ台詞変換・個別指示）のとき … Claude API を直接呼ぶ（速い。従量課金）
  2. PC の AI係が動いているとき … PC の Claude Code
  3. それ以外 … GitHub Actions の Claude Code（原稿リポジトリの `.github/workflows/ratpark-ai.yml`）
- 2 と 3 は、原稿リポジトリに一時ブランチ（`ai-pc/〜`、`ai-gh/〜`）を作って依頼と結果をやりとりし、受け取ったら消します。原稿のファイルは変えません。
- `ratpark-ai.yml` は `worker/ratpark-ai.mjs` をコミット番号で指定して取ってきます。AI係を直したら、番号も書き換えてください。
- APIキーは使う端末のブラウザにだけ保存し、api.anthropic.com にだけ送ります。
- キャラクターの声・書式・表記は、原稿リポジトリの最終保存先ブランチ（main）にあるスキルと用語集から、依頼に必要な部分（出てくるキャラクターの口調、文中の用語など）だけを抜き出して AI に渡します。スキルを直せば AI の振る舞いも変わります。見出しの名前を変えると、抜き出せずに全文を渡します。
- パネルは「個別修正」「全文校正」「スクリプト生成」の3つのタブに分かれています。実行するとパネル全体が結果の画面になり、「戻る」で依頼の画面に戻ります。前の結果は、各タブの「これまでの結果」から開き直せます。
- AI の出力はすぐには本文に入りません。修正前と修正後を見て選んだものだけが入り、エディタの「元に戻す」でも戻せます。
- 校正済みの判定：GitHub の履歴で script.md を最後に「校正」したコミット（メッセージに「校正」を含む）を探し、その時点から変わった行の割合と、機械チェックの指摘数から % を出します。記録がないときは機械チェックだけで推定します（最大 60%）。AI の校正を反映して保存したコミットは「校正（AI執筆補助）: …」になります。
