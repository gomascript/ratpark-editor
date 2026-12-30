# RatPark執筆エディタ

スマホで小説・シナリオを書くためのエディタです（GitHub Pages で配信）。
原稿は別のリポジトリにあり、このページは GitHub API でそれを読み書きします。
トークンはブラウザの中（localStorage）にだけ保存されます。

## ファイル

- `index.html` … エディタ本体
- `ai.js` … AI 執筆補助（右上の ✦ ボタンで開くパネル、文章を選択したときに出るボタン）
- `proofread.js` … 校正スキルのチェッカー（`RatRark_scenario/.claude/skills/ratpark-proofread/scripts/proofread.py`）を JavaScript に移したもの。proofread.py を直したら、こちらも合わせて直す
- `vendor/anthropic-sdk-1.20.0.js` … Claude API の公式 SDK（`@anthropic-ai/sdk` 1.20.0 を esbuild で1ファイルにまとめたもの。ライセンスは `vendor/anthropic-sdk-LICENSE.txt`）

## AI 執筆補助

- Claude API をブラウザから直接呼びます。Claude Console（https://platform.claude.com/settings/keys）で作った APIキーを、アプリの設定かパネルで入れてください。キーはこの端末のブラウザにだけ保存し、api.anthropic.com にだけ送ります。利用料は Console の従量課金です（claude.ai のプランとは別）。
- キャラクターの声・書式・表記は、原稿リポジトリの最終保存先ブランチ（main）にあるスキルと用語集をその都度読み込んで AI に渡します（`ratpark-scriptgen` / `ratpark-plotgen` / `ratpark-proofread` の SKILL.md、`library/dictionary.md`）。スキルを直せば AI の振る舞いも変わります。
- AI の出力はすぐには本文に入りません。案を見て「反映」を押したものだけが入り、エディタの「元に戻す」でも戻せます。
- 校正済みの判定：GitHub の履歴で script.md を最後に「校正」したコミット（メッセージに「校正」を含む）を探し、その時点から変わった行の割合と、機械チェックの指摘数から % を出します。記録がないときは機械チェックだけで推定します（最大 60%）。AI の校正を反映して保存したコミットは「校正（AI執筆補助）: …」になります。
