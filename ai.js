"use strict";
/* ============================== AI 執筆補助 ==============================
 * AI の動かし方は2通り。
 *   1. プロプラン … 作者の PC か GitHub で Claude Code を動かす（ai-plan.js）。APIキーなしで全機能が動く
 *   2. APIキー（任意）… 登録すると、選択箇所の直しだけ Claude API を直接呼んで速くする。
 *      キーはこの端末のブラウザ（localStorage）にだけ置き、api.anthropic.com にだけ送る
 * AI の出力はその場では本文に入れない。パネルに案として並べ、作者が「反映」を押したときだけ
 * 本文を書き換える（エディタの「元に戻す」でも戻せる）。
 * キャラクターの声・書式・表記は、原稿リポジトリにあるスキル（台詞生成・プロット生成・校正）と
 * 用語集をそのまま読み込んで AI に渡す。スキルを直せば、このアプリの AI の振る舞いも変わる。
 * index.html の後に読み込む（$, esc, icon, store, settings, files, active, ed などを使う）。
 */

const AI_SDK_URL = "./vendor/anthropic-sdk-1.20.0.js";
// 料金は 100万トークンあたりの米ドル（目安の表示用）。cw はキャッシュ書き込み（1時間）、cr はキャッシュ読み込み
const AI_MODELS = {
  "claude-opus-5-6": { label: "Opus 5.6（高品質・高め）", short: "Opus 5.6", in: 4, out: 20, cw: 8, cr: 0.2, fallback: true },
  "claude-sonnet-5-6": { label: "Sonnet 5.6（標準）", short: "Sonnet 5.6", in: 2, out: 10, cw: 4, cr: 0.1, fallback: true },
  "claude-haiku-5-5": { label: "Haiku 5.5（最安）", short: "Haiku 5.5", in: 0.1, out: 0.5, cw: 0.2, cr: 0.01, fallback: false },
};
const AI_DEFAULT_MODEL = "claude-sonnet-5-6";
const AI_SOURCES = [
  ["ratpark-scriptgen", ".claude/skills/ratpark-scriptgen/SKILL.md"],
  ["ratpark-plotgen", ".claude/skills/ratpark-plotgen/SKILL.md"],
  ["ratpark-proofread", ".claude/skills/ratpark-proofread/SKILL.md"],
  ["用語集", "library/dictionary.md"],
];
const AI_PREAMBLE = `あなたは、スマホ向けの執筆エディタ「RatPark執筆エディタ」に組み込まれた執筆補助AIです。
作者は Rat Park（地下都市ラットパーク／組織モノリス／脳拡張・JB回路を扱うSF ADV）のシナリオを書いています。
各話は plot.md（プロット）と script.md（台本）の2ファイルでできています。

この下に、作者がこの作品のために用意したスキル（台詞生成 ratpark-scriptgen・プロット生成 ratpark-plotgen・校正 ratpark-proofread）と用語集から、今回の依頼に必要な部分を抜き出して載せます。
キャラクターの声・書式・表記・用語は、必ずこれらに従ってください。

このアプリでは次のように動きます。
- 依頼は1回ごとに独立しています。依頼文が指定する形式だけで返してください。前置き・後書き・コードブロックの囲みは付けません。
- スキルに書かれた「ファイルに保存する」「コミット・プッシュする」「スクリプトを実行する」「HTMLレポートを出す」「チャットで報告する」といった手順は、このアプリでは行いません。保存は作者が結果を確認してから自分で行います。
- 校正スキルのチェッカー（proofread.py）は、アプリが同じ判定をブラウザで実行し、その結果を依頼文に添えます。
- スキルの「確認すべき場面」に当たって判断がつかないときは、推測で埋めずに、注記の欄（note や comment、summary）に短く書いてください。`;

let aiKey = store.get("aiKey", "");
let aiSdkP = null, aiSrcP = null, aiSrcBranch = null;
let aiSel = null;        // 最後に選択された範囲 { fi, start, end, text }
let aiIsOpen = false, aiRunning = 0, aiCardSeq = 0;
let aiPfState = null;    // 校正状態 { folder, hist, histP }
let aiPfTimer = null;

const aiModel = () => (AI_MODELS[settings.aiFastModel] ? settings.aiFastModel : AI_DEFAULT_MODEL);
class AiFail extends Error { constructor(msg, code) { super(msg); this.code = code; } }

/* ---------- SDK とスキルの読み込み ---------- */
function aiSdk() {
  if (!aiSdkP) aiSdkP = import(AI_SDK_URL).catch((e) => { aiSdkP = null; throw new AiFail("AI の部品を読み込めませんでした。電波状況を確認してください"); });
  return aiSdkP;
}
function aiSources() {
  const b = settings.base;
  if (aiSrcP && aiSrcBranch === b) return aiSrcP;
  aiSrcBranch = b;
  aiSrcP = Promise.all(AI_SOURCES.map(async ([name, path]) => {
    try {
      const { text } = await ghReadFile(path, b);
      return { name, path, text: text.replace(/^---\n[\s\S]*?\n---\n/, "").trim() };
    } catch (e) {
      if (isConnError(e)) throw e;
      return { name, path, text: "" };   // 見つからないスキルは飛ばす（パネルに注意を出す）
    }
  })).catch((e) => { aiSrcP = null; throw e; });
  return aiSrcP;
}
/* ---------- 依頼に必要な部分だけを抜き出す（読む量を減らして、利用枠・料金・待ち時間を抑える） ---------- */
const aiSections = (md) => md.split(/\n(?=## )/);
// 見出しが keys で始まる節だけを残す。1つでも見つからなければ、構成が変わったとみなして全文を使う
function aiPick(md, keys) {
  const secs = aiSections(md);
  const got = keys.map((k) => secs.find((x) => x.startsWith("## " + k)));
  return got.every(Boolean) ? got.join("\n") : md;
}
const aiOmit = (md, keys) => aiSections(md).filter((x) => !keys.some((k) => x.startsWith("## " + k))).join("\n");
// ボイスプロファイルは、出てくるキャラクターの分だけ残す
function aiSlimVoices(md, text, who) {
  const labels = [...text.matchAll(/^(.{1,30}?)：/gm)].map((m) => m[1].replace(/【.*?】$/, "").trim()).concat(who || []).filter((x) => x.length > 1);
  return aiSections(md).map((sec) => {
    if (!sec.startsWith("## ボイスプロファイル")) return sec;
    const [head, ...profs] = sec.split(/\n(?=### )/);
    return [head, ...profs.filter((p) => {
      const name = p.slice(4).split("\n")[0].trim();
      return /^[▼※]/.test(name) || text.includes(name) || labels.some((l) => name.includes(l));
    })].join("\n");
  }).join("\n");
}
// 用語集は、文中に出てくる用語の説明だけ残す。表記を確かめられるように、用語名は全部載せる
function aiSlimGlossary(md, text) {
  const ents = md.split(/\n(?=#{2,3} )/).filter((x) => x.startsWith("### ")).map((x) => ({ name: x.slice(4).split("\n")[0].trim(), t: x.trim() }));
  if (!ents.length) return md;
  return `用語の一覧：${ents.map((e) => e.name).join("、")}\n\n${ents.filter((e) => text.includes(e.name)).map((e) => e.t).join("\n\n")}`.trim();
}
async function aiSystem(kind, text, who) {
  const src = await aiSources();
  const get = (n) => (src.find((s) => s.name === n) || {}).text || "";
  const sg = aiSlimVoices(get("ratpark-scriptgen"), text, who), pf = get("ratpark-proofread");
  const skills = {
    small: { "ratpark-scriptgen": aiPick(sg, ["ボイスプロファイル", "関係性別の口調", "作家としての品質原則", "出力フォーマット"]) },
    script: { "ratpark-scriptgen": sg, "ratpark-proofread": aiPick(pf, ["自動修正するもの", "ト書きの書き方", "取り込み時に起きること"]) },
    plot: { "ratpark-plotgen": get("ratpark-plotgen") },
    proofread: { "ratpark-scriptgen": aiPick(sg, ["ボイスプロファイル", "関係性別の口調"]), "ratpark-proofread": aiOmit(pf, ["findings.json", "校正レポート"]) },
  }[kind];
  const parts = [AI_PREAMBLE];
  for (const [name, t] of Object.entries(skills)) if (t) parts.push(`<skill name="${name}">\n${t}\n</skill>`);
  const g = get("用語集");
  if (g) parts.push(`<glossary>\n${aiSlimGlossary(g, text)}\n</glossary>`);
  return parts.join("\n\n");
}
// 台詞生成スキルのボイスプロファイルからキャラクター名を拾う
async function aiCharacters() {
  const names = [];
  try {
    const src = await aiSources();
    const t = (src.find((s) => s.name === "ratpark-scriptgen") || {}).text || "";
    const sec = t.split(/\n## /).find((x) => x.startsWith("ボイスプロファイル")) || "";
    for (const m of sec.matchAll(/^### (.+)$/gm)) if (!/[▼※]/.test(m[1])) names.push(m[1].trim());
  } catch {}
  for (const n of speakers()) if (!names.includes(n) && !n.startsWith("//")) names.push(n.replace(/【.*?】$/, ""));
  return [...new Set(names)];
}

/* ---------- Claude を呼ぶ ---------- */
function aiError(e, A) {
  if (e instanceof AiFail) return e;
  if (e && e.code && typeof isConnError === "function" && isConnError(e)) return new AiFail("GitHub のトークンが無効なため、スキルを読み込めませんでした");
  if (A) {
    if (e instanceof A.APIUserAbortError) return new AiFail("中止しました", "abort");
    if (e instanceof A.AuthenticationError) return new AiFail("Claude の APIキーが無効です。入れ直すか、キーを削除すればプロプランで動きます", "key");
    if (e instanceof A.PermissionDeniedError) return new AiFail("この APIキーでは、選んだモデルを使えません");
    if (e instanceof A.RateLimitError) return new AiFail("利用の上限に達しました。少し待ってから試してください");
    if (e instanceof A.BadRequestError) return new AiFail("Claude が依頼を受け付けませんでした：" + String(e.message).slice(0, 240));
    if (e instanceof A.APIConnectionError) return new AiFail("Claude に接続できません。電波状況を確認してください");
    if (e instanceof A.APIError) return new AiFail(`Claude API のエラー（${e.status}）：` + String(e.message).slice(0, 200));
  }
  return new AiFail(String((e && e.message) || e).slice(0, 240));
}
// 小さな直しは APIキーがあれば直接呼ぶ。それ以外はプロプランで動かす
async function aiRun(o) {
  const system = await aiSystem(o.kind, o.context, o.who).catch((e) => { throw aiError(e); });
  if (aiKey && (o.kind === "small" || o.useKey)) return aiCall({ ...o, system });
  return aiPlanCall({ ...o, prompt: `${system}\n\n----\n\n${o.prompt}` });
}
async function aiCall({ system, prompt, schema, effort = "medium", maxTokens = 16000, onText, signal }) {
  if (!aiKey) throw new AiFail("Claude の APIキーが設定されていません", "key");
  let mod;
  try {
    mod = await aiSdk();
    const model = aiModel();
    const client = new mod.Anthropic({ apiKey: aiKey, dangerouslyAllowBrowser: true });
    const params = {
      model,
      max_tokens: maxTokens,
      system,
      messages: [{ role: "user", content: prompt }],
      output_config: { effort, ...(schema ? { format: mod.betaJSONSchemaOutputFormat(schema) } : {}) },
    };
    // 安全判定で断られたときは、サーバー側で別モデルに引き継がせる
    if (AI_MODELS[model].fallback) { params.betas = ["server-side-fallback-2026-07-01"]; params.fallbacks = "default"; }
    const stream = client.beta.messages.stream(params, { signal });
    if (onText) stream.on("text", (_d, snap) => onText(snap));
    const msg = await stream.finalMessage();
    if (msg.stop_reason === "refusal") throw new AiFail("この依頼は Claude に断られました。言い回しを変えて試してください");
    if (msg.stop_reason === "schema_enforcement_failed") throw new AiFail("AI の出力が決まった形になりませんでした。もう一度実行してください");
    const text = msg.content.filter((b) => b.type === "text").map((b) => b.text).join("");
    let parsed = null;
    if (schema) {
      if (msg.stop_reason === "max_tokens") throw new AiFail("出力が長すぎて途中で切れました。範囲を狭めて試してください");
      try { parsed = msg.parsed_output ?? JSON.parse(text); } catch { throw new AiFail("AI の出力を読み取れませんでした。もう一度実行してください"); }
    }
    return { text, parsed, truncated: msg.stop_reason === "max_tokens", foot: "APIキー · " + aiCost(msg.usage, model) };
  } catch (e) {
    throw aiError(e, mod && mod.Anthropic);
  }
}
function aiCost(usage, model) {
  const p = AI_MODELS[model];
  if (!p || !usage) return "";
  const usd = ((usage.input_tokens || 0) * p.in + (usage.cache_creation_input_tokens || 0) * p.cw
    + (usage.cache_read_input_tokens || 0) * p.cr + (usage.output_tokens || 0) * p.out) / 1e6;
  return `${p.short} · 約 $${usd < 0.01 ? usd.toFixed(3) : usd.toFixed(2)}`;
}

/* ---------- 文脈と範囲 ---------- */
const AI_AROUND = 800, AI_PLOT_MAX = 1500;   // 小さな直しで渡す、選択箇所の前後とプロットの字数
function aiAround(body, mark) {
  let a = Math.max(0, mark.start - AI_AROUND), b = Math.min(body.length, mark.end + AI_AROUND);
  if (a > 0) { const n = body.lastIndexOf("\n\n", a); a = n < 0 || a - n > 400 ? a : n + 2; }
  if (b < body.length) { const n = body.indexOf("\n\n", b); b = n < 0 || n - b > 400 ? b : n; }
  return (a > 0 ? "（前略）\n" : "") + body.slice(a, mark.start) + "⟦選択ここから⟧" + body.slice(mark.start, mark.end) + "⟦選択ここまで⟧" + body.slice(mark.end, b) + (b < body.length ? "\n（後略）" : "");
}
function aiScene({ mark, only } = {}) {
  const out = [`<scene folder="${folder}">`];
  files.forEach((f, i) => {
    if (only && !only.includes(f.name)) return;
    let body = f.content;
    if (mark && mark.fi === i) body = aiAround(body, mark);
    else if (mark && f.name !== "plot.md") return;   // 小さな直しでは、プロット以外のほかのファイルは渡さない
    else if (mark && body.length > AI_PLOT_MAX) body = body.slice(0, AI_PLOT_MAX) + "\n（以下略）";
    out.push(`<file name="${f.name}">\n${body}\n</file>`);
  });
  out.push("</scene>");
  return out.join("\n");
}
function aiFileIndex(name) { return files.findIndex((f) => f.name === name); }
// 範囲がまだ元の文字列のままか確かめる。ずれていたら同じ文字列を探す（いちばん近いもの）
function aiLocate(fi, start, text) {
  const f = files[fi];
  if (!f) return null;
  if (f.content.slice(start, start + text.length) === text) return start;
  let best = -1, i = -1, n = 0;
  while ((i = f.content.indexOf(text, i + 1)) !== -1 && n++ < 200) if (best < 0 || Math.abs(i - start) < Math.abs(best - start)) best = i;
  return best < 0 ? null : best;
}
function aiSpeakerAt(fi, pos) {
  const lines = files[fi].content.slice(0, pos).split("\n");
  for (let i = lines.length - 1; i >= 0; i--) {
    const m = lines[i].match(/^(.{1,30}?)：\s*$/);
    if (m) return m[1].replace(/【.*?】$/, "");
  }
  return "";
}
// 本文を書き換える。execCommand で入れるので「元に戻す」で戻せる
function aiReplace(fi, start, end, text, { select = true } = {}) {
  if (mode === "read") setMode("write");
  if (fi !== active) switchTab(fi);
  const top = ed.scrollTop;
  ed.focus();
  ed.setSelectionRange(start, end);
  insertText(text);
  if (select) ed.setSelectionRange(start, start + text.length);
  if (end - start > 2000) ed.scrollTop = top;
  if (!window.matchMedia("(min-width: 900px)").matches) aiClose();
}
function aiJumpLine(fi, line) {
  if (fi !== active) switchTab(fi);
  if (mode === "read") setMode("write");
  const lines = files[fi].content.split("\n");
  let pos = 0;
  for (let i = 0; i < Math.min(line - 1, lines.length); i++) pos += lines[i].length + 1;
  const end = pos + (lines[line - 1] || "").length;
  if (!window.matchMedia("(min-width: 900px)").matches) aiClose();
  ed.focus();
  ed.setSelectionRange(pos, end);
  // 選択した行が見える位置までスクロールする
  const lh = parseFloat(getComputedStyle(ed).lineHeight) || 30;
  ed.scrollTop = Math.max(0, ed.value.slice(0, pos).split("\n").length * lh - ed.clientHeight / 3);
}

/* ---------- 差分表示 ---------- */
function aiDiff(a, b) {
  const A = [...a], B = [...b];
  if (!A.length || !B.length || A.length * B.length > 360000) {
    return (A.length ? `<del class="d">${esc(a)}</del>` : "") + (B.length ? `<ins class="d">${esc(b)}</ins>` : "");
  }
  const n = A.length, m = B.length;
  const dp = Array.from({ length: n + 1 }, () => new Uint16Array(m + 1));
  for (let i = n - 1; i >= 0; i--) for (let j = m - 1; j >= 0; j--) dp[i][j] = A[i] === B[j] ? dp[i + 1][j + 1] + 1 : Math.max(dp[i + 1][j], dp[i][j + 1]);
  const ops = [];
  const push = (t, ch) => { const l = ops[ops.length - 1]; if (l && l.t === t) l.s += ch; else ops.push({ t, s: ch }); };
  let i = 0, j = 0;
  while (i < n && j < m) {
    if (A[i] === B[j]) { push("=", A[i]); i++; j++; }
    else if (dp[i + 1][j] >= dp[i][j + 1]) push("-", A[i++]);
    else push("+", B[j++]);
  }
  while (i < n) push("-", A[i++]);
  while (j < m) push("+", B[j++]);
  return ops.map((o) => o.t === "=" ? esc(o.s) : o.t === "-" ? `<del class="d">${esc(o.s)}</del>` : `<ins class="d">${esc(o.s)}</ins>`).join("");
}

/* ---------- パネル ---------- */
function aiInit() {
  const panel = document.createElement("aside");
  panel.className = "ai-panel";
  panel.id = "aiPanel";
  panel.hidden = true;
  panel.setAttribute("aria-label", "AI執筆補助");
  panel.innerHTML = `
    <header class="ai-head">
      <span class="ai-mark">${icon("i-spark")}</span>
      <div class="ai-title">AI執筆補助<small id="aiModelName"></small></div>
      <button class="icon-btn" id="aiClose" aria-label="閉じる">${icon("i-x")}</button>
    </header>
    <div class="ai-body" id="aiBody">
      <div id="aiNotice"></div>
      <section class="ai-sec">
        <h3>選択した文章</h3>
        <div class="ai-sel none" id="aiSelView">本文の一部を選択すると、ここから言い換えや直しを頼めます。</div>
        <div class="ai-acts">
          <button class="ai-act" data-act="para">${icon("i-spark")}言い換え案</button>
          <button class="ai-act" data-act="voice">${icon("i-user")}セリフに直す</button>
          <select class="ai-char" id="aiChar" aria-label="キャラクター"></select>
        </div>
        <div class="ai-free">
          <textarea id="aiFree" rows="2" placeholder="自由に指示（例：もっと短く／溝渕に詰められて焦る感じに）"></textarea>
          <button class="ai-act" data-act="free">${icon("i-send")}直す</button>
        </div>
      </section>
      <section class="ai-sec">
        <h3>この話全体</h3>
        <div id="aiPf"></div>
        <div class="ai-whole">
          <button class="ai-act" data-act="proofread">${icon("i-check")}<span class="t">script を校正スキルで校正<small>直す箇所を1件ずつ確かめて反映</small></span></button>
          <button class="ai-act" data-act="plot2script">${icon("i-doc")}<span class="t">プロット → スクリプト生成<small>plot.md をもとに script.md を書く</small></span></button>
          <button class="ai-act" data-act="script2plot">${icon("i-doc")}<span class="t">スクリプト → プロット生成<small>script.md から plot.md を起こす</small></span></button>
        </div>
        <textarea class="ai-note" id="aiWholeNote" rows="2" placeholder="追加の指示（任意。生成・校正の両方に使います）"></textarea>
      </section>
      <section class="ai-sec" id="aiResSec" hidden>
        <h3>結果<button class="ai-clear" id="aiClearRes">すべて消す</button></h3>
        <div class="ai-results" id="aiResults"></div>
      </section>
      <p class="hint">結果はすぐには本文に入りません。内容を見て「反映」を押したものだけが入ります。反映したあとも、エディタの「元に戻す」で戻せます。</p>
    </div>`;
  document.body.appendChild(panel);
  const scrim = document.createElement("div");
  scrim.className = "ai-scrim";
  scrim.id = "aiScrim";
  scrim.hidden = true;
  scrim.onclick = aiClose;
  document.body.appendChild(scrim);

  $("#aiClose").onclick = aiClose;
  $("#aiBtn").onclick = () => (aiIsOpen ? aiClose() : aiOpen());
  $("#aiClearRes").onclick = () => aiClearCards("user");
  panel.addEventListener("click", (e) => {
    const b = e.target.closest("[data-act]");
    if (b) aiAction(b.dataset.act);
  });

  // 選択中に出る AI のボタン（入力補助の上）
  const bar = $("#aiSelbar");
  bar.innerHTML = `<span class="lbl">${icon("i-spark")}<span id="aiSelN"></span></span>
    <button data-sel="para">言い換え</button><button data-sel="voice">セリフに直す</button><button data-sel="free">指示して直す</button>`;
  bar.addEventListener("pointerdown", (e) => { if (e.target.closest("button")) e.preventDefault(); });
  bar.addEventListener("click", (e) => {
    const b = e.target.closest("[data-sel]");
    if (!b) return;
    aiCaptureSel();
    aiOpen();
    if (b.dataset.sel === "free") { setTimeout(() => $("#aiFree").focus(), 60); return; }
    aiAction(b.dataset.sel);
  });
  document.addEventListener("selectionchange", aiOnSelChange);
  ed.addEventListener("input", () => { aiSelbarUpdate(); if (aiIsOpen) aiPfSchedule(); });
}

function aiOpen() {
  if (folder === null) return;
  aiIsOpen = true;
  aiCaptureSel();
  $("#aiPanel").hidden = false;
  $("#aiScrim").hidden = false;
  document.body.classList.add("ai-open");
  $("#aiBtn").classList.add("on");
  aiRenderNotice();
  aiPcCheck();
  aiRenderSel();
  aiFillChars();
  aiPfRender();
}
function aiClose() {
  aiIsOpen = false;
  $("#aiPanel").hidden = true;
  $("#aiScrim").hidden = true;
  document.body.classList.remove("ai-open");
  $("#aiBtn").classList.remove("on");
}
function aiRenderNotice() {
  const r = aiRoute(), st = aiPc.state;
  $("#aiModelName").textContent = "プロプラン" + (aiKey ? "＋APIキー" : "");
  const slow = "GitHub で動くため、1回に1〜数分かかります。";
  const [cls, head, text] = r === "gh" ? ["", "GitHub で動きます", "1回に1〜数分かかります。PC の電源は切れていてもかまいません。"]
    : st === "on" ? ["on", "PC につながっています", "執筆中は PC を起動したままにし、「RatPark AI係」の画面を閉じないでください。"]
      : st === "off" ? ["off", "PC につながりません", "PC を起動し、「RatPark AI係」を開いてください。" + (r === "auto" ? "それまでは " + slow : "それまで AI は動きません。")]
        : ["", st === "checking" ? "PC を確認しています…" : "PC の状態は未確認です", "執筆中は PC を起動し、「RatPark AI係」を開いておいてください。" + (r === "auto" ? "PC が止まっているときは " + slow : "")];
  $("#aiNotice").innerHTML = `<div class="ai-stat ${cls}"><div class="h"><i></i><b>${head}</b>${r === "gh" ? "" : `<button type="button" data-pc ${st === "checking" ? "disabled" : ""}>再確認</button>`}</div>
    <p>${text}</p>
    <p>${aiKey ? "選択した文章の直しは、登録した APIキーで動きます（従量課金）。" : "APIキーは登録しなくても、すべての機能が動きます。"}<a href="${AI_SETUP_URL}" target="_blank" rel="noopener">はじめての設定</a></p>
    <p class="ai-err" id="aiMiss" hidden></p></div>`;
  const b = $("#aiNotice [data-pc]");
  if (b) b.onclick = () => aiPcCheck(true);
  aiSourcesNotice();
}
async function aiSourcesNotice() {
  const miss = (await aiSources().catch(() => [])).filter((s) => !s.text);
  const el = $("#aiMiss");
  if (!el || !miss.length) return;
  el.hidden = false;
  el.textContent = `原稿リポジトリの ${settings.base} に見つからないファイルがあります（${miss.map((s) => s.path).join("、")}）。その内容なしで動きます。`;
}
function aiKeyFormHtml(where) {
  return `<div class="notice">
    <h3>Claude の APIキー（任意）</h3>
    <p><b>登録しなくても、すべての機能がプロプランで動きます。</b>登録すると、選択した文章の直し（言い換え・セリフ・指示）だけが速くなります。</p>
    <p><a href="https://platform.claude.com/settings/keys" target="_blank" rel="noopener">Claude Console</a> で作った APIキー（<code>sk-ant-</code> で始まる）を貼り付けてください。</p>
    <p>利用料は Console の従量課金です（claude.ai の有料プランとは別）。キーはこの端末のブラウザにだけ保存し、Anthropic の API にだけ送ります。</p>
    <form class="tok-form" data-keyform="${where}">
      <input class="text-in" type="password" autocomplete="off" autocapitalize="off" spellcheck="false" placeholder="sk-ant-..." data-k>
      <button class="btn btn-primary" type="submit">${icon("i-check")}保存する</button>
      <p class="tok-err" hidden data-e></p>
    </form></div>`;
}
function aiBindKeyForm(root, done) {
  const form = root.querySelector("[data-keyform]");
  form.addEventListener("submit", async (ev) => {
    ev.preventDefault();
    const k = form.querySelector("[data-k]").value.trim();
    const err = form.querySelector("[data-e]");
    const btn = form.querySelector("button");
    if (!/^sk-ant-/.test(k)) { err.hidden = false; err.textContent = "「sk-ant-」で始まるキーを貼り付けてください"; return; }
    btn.disabled = true; err.hidden = true;
    try {
      const mod = await aiSdk();
      const client = new mod.Anthropic({ apiKey: k, dangerouslyAllowBrowser: true });
      await client.models.list({ limit: 1 });
      aiKey = k; store.set("aiKey", k);
      toast("Claude の APIキーを保存しました");
      done && done();
    } catch (e) {
      const f = aiError(e, (await aiSdk().catch(() => null))?.Anthropic);
      err.hidden = false; err.textContent = f.code === "key" ? "APIキーが正しくありません" : f.message;
      btn.disabled = false;
    }
  });
}
// 設定シートから呼ぶ
function aiKeySheet() {
  sheet(aiKeyFormHtml("sheet") + `<div class="btns"><button class="btn btn-ghost" data-v="">閉じる</button>${aiKey ? `<button class="btn btn-ghost" data-v="clear">キーを削除</button>` : ""}</div>`, {
    onMount(el, close) { aiBindKeyForm(el, () => { close("ok"); if (aiIsOpen) aiRenderNotice(); }); },
  }).then((v) => {
    if (v === "clear") { aiKey = ""; store.del("aiKey"); toast("APIキーを削除しました。プロプランで動きます"); if (aiIsOpen) aiRenderNotice(); }
  });
}

/* ---------- 選択範囲 ---------- */
function aiCaptureSel() {
  if (folder === null || !files[active]) return;
  const s = ed.selectionStart, e = ed.selectionEnd;
  if (e > s) aiSel = { fi: active, start: s, end: e, text: ed.value.slice(s, e) };
}
function aiOnSelChange() {
  if (document.activeElement !== ed || folder === null) return;
  const s = ed.selectionStart, e = ed.selectionEnd;
  if (e > s) aiSel = { fi: active, start: s, end: e, text: ed.value.slice(s, e) };
  else aiSel = null;
  aiSelbarUpdate();
  if (aiIsOpen) aiRenderSel();
}
function aiSelbarUpdate() {
  const has = document.activeElement === ed && ed.selectionEnd > ed.selectionStart && mode === "write";
  $("#aiSelbar").hidden = !has;
  if (has) $("#aiSelN").textContent = `選択 ${countChars(ed.value.slice(ed.selectionStart, ed.selectionEnd)).toLocaleString()}字`;
}
function aiRenderSel() {
  const v = $("#aiSelView");
  const ok = aiSel && files[aiSel.fi] && aiLocate(aiSel.fi, aiSel.start, aiSel.text) !== null;
  if (!ok) { aiSel = null; v.className = "ai-sel none"; v.textContent = "本文の一部を選択すると、ここから言い換えや直しを頼めます。"; }
  else {
    v.className = "ai-sel";
    v.innerHTML = `<small>${esc(files[aiSel.fi].name)} · ${countChars(aiSel.text).toLocaleString()}字</small>${esc(aiSel.text.length > 400 ? aiSel.text.slice(0, 400) + "…" : aiSel.text)}`;
  }
  document.querySelectorAll('#aiPanel [data-act="para"], #aiPanel [data-act="voice"], #aiPanel [data-act="free"]').forEach((b) => { b.disabled = !ok; });
  aiFillChars();
}
async function aiFillChars() {
  const sel = $("#aiChar");
  const keep = sel.value;
  const guess = aiSel ? aiSpeakerAt(aiSel.fi, aiSel.start) : "";
  const names = await aiCharacters();
  sel.innerHTML = `<option value="">${guess ? `話者に合わせる（${esc(guess)}）` : "キャラを選ぶ"}</option>` + names.map((n) => `<option>${esc(n)}</option>`).join("");
  if (keep && names.includes(keep)) sel.value = keep;
}

/* ---------- 結果カード ---------- */
function aiCard(tag, sub) {
  const id = ++aiCardSeq;
  const el = document.createElement("div");
  el.className = "ai-card";
  el.innerHTML = `<div class="ai-card-h"><span class="ai-tag">${esc(tag)}</span><span class="sub">${esc(sub || "")}</span>
      <button class="icon-btn" data-x aria-label="この結果を消す">${icon("i-x")}</button></div>
    <div class="ai-card-b"></div><div class="ai-foot"></div>`;
  $("#aiResSec").hidden = false;
  $("#aiResults").prepend(el);
  el.scrollIntoView({ block: "start", behavior: "smooth" });
  const ctrl = new AbortController();
  const body = el.querySelector(".ai-card-b");
  const foot = el.querySelector(".ai-foot");
  const t0 = Date.now();
  let timer = null, label = "";
  el._abort = (reason) => ctrl.abort(reason);
  el.querySelector("[data-x]").onclick = () => { ctrl.abort(); el.remove(); if (!$("#aiResults").children.length) $("#aiResSec").hidden = true; };
  const card = {
    id, el, body, foot, signal: ctrl.signal,
    abort() { ctrl.abort(); },
    status(t) { if (t === label) return; label = t; const w = body.querySelector("[data-w]"); if (w) w.textContent = `${t}… ${Math.round((Date.now() - t0) / 1000)}秒`; },
    wait(t = "考えています") {
      label = t;
      body.innerHTML = `<div class="ai-wait"><span class="spinner"></span><span data-w>${esc(label)}…</span><button class="btn btn-ghost" data-stop>中止</button></div>`;
      body.querySelector("[data-stop]").onclick = () => ctrl.abort();
      clearInterval(timer);
      timer = setInterval(() => { const w = body.querySelector("[data-w]"); if (w) w.textContent = `${label}… ${Math.round((Date.now() - t0) / 1000)}秒`; }, 1000);
      aiBusy(1);
    },
    done(res) {
      clearInterval(timer); aiBusy(-1);
      if (res) foot.textContent = `${Math.round((Date.now() - t0) / 1000)}秒 · ${res.foot}`;
    },
    fail(e, withKey) {   // withKey: プロプランで失敗したときに、APIキーでやり直す関数
      clearInterval(timer); aiBusy(-1);
      body.innerHTML = `<p class="ai-err">${esc(e.message)}</p>`;
      if (e.code === "setup" || e.code === "pc_off") body.insertAdjacentHTML("beforeend", `<a class="btn btn-ghost" href="${AI_SETUP_URL}" target="_blank" rel="noopener">はじめての設定を見る</a>`);
      if (aiKey && withKey && ["setup", "pc_off", "plan"].includes(e.code)) {
        body.insertAdjacentHTML("beforeend", `<button class="btn btn-ghost" data-usekey>APIキーで実行する（従量課金）</button>`);
        body.querySelector("[data-usekey]").onclick = withKey;
      }
      if (e.code === "key") { body.insertAdjacentHTML("beforeend", `<button class="btn btn-ghost" data-key>APIキーを設定</button>`); body.querySelector("[data-key]").onclick = aiKeySheet; }
    },
  };
  return card;
}
function aiClearCards(reason) {   // 処理中のものは止める。reason が leave なら、時間のかかる依頼は続けておく
  for (const el of [...$("#aiResults").children]) el._abort(reason);
  $("#aiResults").innerHTML = "";
  $("#aiResSec").hidden = true;
}
function aiBusy(d) {
  aiRunning = Math.max(0, aiRunning + d);
  $("#aiBtn").classList.toggle("busy", aiRunning > 0);
}

/* ---------- 依頼 ---------- */
const AI_CAND_SCHEMA = {
  type: "object",
  properties: {
    candidates: {
      type: "array",
      items: { type: "object", properties: { text: { type: "string" }, note: { type: "string" } }, required: ["text", "note"], additionalProperties: false },
    },
    comment: { type: "string" },
  },
  required: ["candidates", "comment"],
  additionalProperties: false,
};
const AI_PF_SCHEMA = {
  type: "object",
  properties: {
    summary: { type: "string" },
    items: {
      type: "array",
      items: {
        type: "object",
        properties: {
          kind: { type: "string", enum: ["auto", "warn"] },
          rule: { type: "string" }, short: { type: "string" }, line: { type: "integer" },
          before: { type: "string" }, after: { type: "string" }, reason: { type: "string" }, why: { type: "string" },
        },
        required: ["kind", "rule", "short", "line", "before", "after", "reason", "why"],
        additionalProperties: false,
      },
    },
  },
  required: ["summary", "items"],
  additionalProperties: false,
};
const AI_CAND_RULES = `- 書式は台詞生成スキルと校正スキルのルールに従う（三点リーダは「……」、括弧を使わない、読み仮名はルビ記法、台詞の中でコロンを使わない、など）
- candidates[].text は、選択部分をそのまま置き換えられる文字列にする。⟦⟧の印は含めない。選択部分に話者行や改行・空行が含まれていれば同じ構造を保つ。含まれていなければ話者行を足さない
- candidates[].note には、その案の狙いや変えた点を25字以内で書く
- comment には全体への補足があれば書く（なければ空文字）`;

function aiAction(act) {
  if (act === "para" || act === "voice" || act === "free") return aiSelAction(act);
  if (act === "proofread") return aiProofread();
  if (act === "plot2script") return aiGenerate("script");
  if (act === "script2plot") return aiGenerate("plot");
}

async function aiSelAction(act) {
  aiRenderSel();
  if (!aiSel) return toast("先に本文の一部を選択してください", true);
  const sel = { ...aiSel };
  const instr = $("#aiFree").value.trim();
  if (act === "free" && !instr) { $("#aiFree").focus(); return toast("どう直すかを入力してください", true); }
  const speaker = aiSpeakerAt(sel.fi, sel.start);
  const who = act === "voice" ? ($("#aiChar").value || speaker) : "";
  if (act === "voice" && !who) { $("#aiChar").focus(); return toast("キャラクターを選んでください", true); }
  const head = sel.text.replace(/\s+/g, " ").slice(0, 40);
  const tag = { para: "言い換え", voice: `${who}のセリフに`, free: "指示して直す" }[act];
  const card = aiCard(tag, head);
  const task = {
    para: `# 依頼：言い換え案
⟦選択ここから⟧と⟦選択ここまで⟧で示した部分（下の <selection> と同じ文字列）について、別の言い回しを4案出してください。
- 意味・情報・話者の声（一人称・語尾・相手別の口調）は保つ。話者は ${speaker || "前後から判断"}
- 前後の台詞から自然につながるようにする
- 案ごとに方向を変える（簡潔にする／言葉を足して膨らませる／語順やリズムを変える／語彙を変える など）`,
    voice: `# 依頼：キャラクターの台詞に直す
⟦選択ここから⟧と⟦選択ここまで⟧で示した部分（下の <selection> と同じ文字列）を、${who} の台詞として、ボイスプロファイル・掛け合いマトリクス（相手別の口調）・代表台詞に合わせて直してください。3案。
- 誰に向けた台詞かは前後の文脈から判断する
- 選択部分がプロット風の説明・メモ・地の文なら、${who} の台詞（発話ブロック）に書き起こす。その場合は「${who}：」の話者行から始める
- 選択部分がすでに台詞なら、意味と情報は保ったまま、言い回し・語尾・一人称・二人称を ${who} らしくする`,
    free: `# 依頼：作者の指示どおりに直す
⟦選択ここから⟧と⟦選択ここまで⟧で示した部分（下の <selection> と同じ文字列）を、作者の次の指示どおりに直してください。2〜3案。指示の解釈が分かれるときは、解釈の違う案を並べる。
<instruction>
${instr}
</instruction>
- 指示にないところは変えない。話者の声（一人称・語尾・相手別の口調）は保つ。話者は ${speaker || "前後から判断"}`,
  }[act];
  const scene = aiScene({ mark: sel });
  const prompt = `${scene}

${task}
${AI_CAND_RULES}

<selection>
${sel.text}
</selection>`;
  card.wait();
  try {
    const res = await aiRun({
      kind: "small", context: scene + "\n" + instr, who, prompt, schema: AI_CAND_SCHEMA, effort: "low", maxTokens: 16000,
      signal: card.signal, onStatus: card.status,
    });
    card.done(res);
    aiRenderCands(card, sel, res.parsed);
  } catch (e) { card.fail(e); }
}

function aiRenderCands(card, sel, data) {
  const cands = (data && data.candidates) || [];
  const b = card.body;
  b.innerHTML = `<div class="ai-orig"><small>元の文章</small><div class="cand-text">${esc(sel.text)}</div></div>`
    + (cands.length ? "" : `<p class="ai-err">案が返ってきませんでした。</p>`)
    + (data && data.comment ? `<p class="ai-comment">${esc(data.comment)}</p>` : "");
  cands.forEach((c, i) => {
    const el = document.createElement("div");
    el.className = "cand";
    el.innerHTML = `<div class="cand-text">${aiDiff(sel.text, c.text)}</div>
      ${c.note ? `<div class="cand-note">${esc(c.note)}</div>` : ""}
      <div class="cand-btns"><button class="btn btn-primary" data-apply>${icon("i-check")}反映</button><button class="btn btn-ghost" data-copy>コピー</button></div>`;
    el.querySelector("[data-copy]").onclick = () => aiCopy(c.text);
    el.querySelector("[data-apply]").onclick = (ev) => {
      if (el.classList.contains("applied")) {
        // 反映済みを元に戻す
        const at = aiLocate(sel.fi, el._at ?? sel.start, c.text);
        if (at === null) return toast("反映した文章が見つからないため、戻せません（エディタの「元に戻す」を使ってください）", true);
        aiReplace(sel.fi, at, at + c.text.length, sel.text);
        el.classList.remove("applied");
        ev.currentTarget.innerHTML = `${icon("i-check")}反映`;
        return;
      }
      if (card.el.querySelector(".cand.applied")) return toast("この結果はすでに別の案を反映しています。先にそちらを戻してください", true);
      const at = aiLocate(sel.fi, sel.start, sel.text);
      if (at === null) return toast("元の文章が本文に見つかりません（書き換わった可能性があります）", true);
      aiReplace(sel.fi, at, at + sel.text.length, c.text);
      el._at = at;
      el.classList.add("applied");
      ev.currentTarget.innerHTML = `${icon("i-undo")}元に戻す`;
      toast("反映しました");
    };
    b.appendChild(el);
  });
}
function aiCopy(text) {
  (navigator.clipboard ? navigator.clipboard.writeText(text) : Promise.reject()).then(() => toast("コピーしました"), () => toast("コピーできませんでした", true));
}

/* ---------- プロット ⇄ スクリプト ---------- */
async function aiGenerate(target, useKey) {
  const srcName = target === "script" ? "plot.md" : "script.md";
  const dstName = target + ".md";
  const si = aiFileIndex(srcName), di = aiFileIndex(dstName);
  if (si < 0 || !files[si].content.trim()) return toast(`${srcName} が空なので生成できません`, true);
  if (di < 0) return toast(`このフォルダには ${dstName} がありません`, true);
  const note = $("#aiWholeNote").value.trim();
  const task = target === "script"
    ? `# 依頼：プロットから script.md を書く
上の plot.md をプロットとして、台詞生成スキル（ratpark-scriptgen）の入力・出力フォーマットと「script.md ファイルへの保存ルール」「エピソード構成の型」に従って、この話の script.md の全文を書いてください。
- 出力は script.md の本文だけ。前置き・後書き・見出し・コードブロックは付けない
- 校正スキル（ratpark-proofread）の書式ルールも満たし、シナリオシートの自動校正でエラーにならない形にする
- プロットの全項目を会話に含める
- 上の script.md にすでに本文があれば、声や用語の参考にしてよい。ただし出力はプロット全体をカバーする完成版にする`
    : `# 依頼：script.md からプロットを起こす
上の script.md を素材として、プロット生成スキル（ratpark-plotgen）の出力フォーマットと「plot.md ファイルへの保存ルール」に従って、この話の plot.md の全文を書いてください（台本からプロットへの逆起こし）。
- 出力は plot.md の本文だけ（キャラクター／プロットのブロック）。前置き・後書き・見出し・コードブロックは付けない
- 台詞の本文は書かず、「誰が何をする／何を話す」という展開で、各項目に主語を明示する
- 選択肢・分岐があれば、その構造がわかるように書く`;
  const scene = aiScene({ only: ["plot.md", "script.md"] });
  const prompt = `${scene}

${task}${note ? `\n\n作者からの追加の指示：\n<instruction>\n${note}\n</instruction>` : ""}`;
  const card = aiCard(target === "script" ? "スクリプト生成" : "プロット生成", `${srcName} → ${dstName}`);
  card.wait("書いています");
  let pre = null;
  try {
    const res = await aiRun({
      kind: target, context: scene + "\n" + note, prompt, effort: "medium", maxTokens: 64000, useKey,
      signal: card.signal, onStatus: card.status, keep: { kind: target, folder },
      onText(snap) {
        if (!pre) {
          card.body.innerHTML = `<pre class="ai-pre"></pre><div class="ai-wait"><span class="spinner"></span>書いています…<button class="btn btn-ghost" data-stop>中止</button></div>`;
          pre = card.body.querySelector("pre");
          card.body.querySelector("[data-stop]").onclick = () => card.abort();
        }
        pre.textContent = snap;
        pre.scrollTop = pre.scrollHeight;
      },
    });
    aiFinishGenerate(card, di, res);
  } catch (e) { card.fail(e, () => aiGenerate(target, true)); }
}
function aiFinishGenerate(card, di, res) {
  card.done(res);
  aiRenderWhole(card, di, res.text.replace(/^```[^\n]*\n|\n```\s*$/g, "").trim() + "\n", res.truncated);
}
function aiRenderWhole(card, di, text, truncated) {
  const f = files[di];
  const chk = f.name === "script.md" ? RatParkProofread.check(text) : null;
  const errs = chk ? chk.issues.filter((i) => i.level === "ERROR").length : 0;
  const warns = chk ? chk.issues.length - errs : 0;
  const has = f.content.trim().length > 0;
  card.body.innerHTML = `<pre class="ai-pre">${esc(text)}</pre>
    <p class="ai-meta">${countChars(text).toLocaleString()}字${chk ? ` · 機械チェック ERROR ${errs} · WARN ${warns}` : ""}${truncated ? ` · <b class="ai-err">長すぎて途中で切れています</b>` : ""}</p>
    <div class="cand-btns">
      <button class="btn btn-primary" data-r>${icon("i-check")}${has ? `${esc(f.name)} を置き換え` : `${esc(f.name)} に入れる`}</button>
      ${has ? `<button class="btn btn-ghost" data-a>末尾に追加</button>` : ""}
      <button class="btn btn-ghost" data-c>コピー</button>
    </div>`;
  card.body.querySelector("[data-c]").onclick = () => aiCopy(text);
  const apply = async (how) => {
    const cur = files[di];
    if (how === "replace" && cur.content.trim()) {
      const v = await sheet(`<div class="dlg-ico">${icon("i-alert")}</div><h2>${esc(cur.name)} を置き換えますか？</h2>
        <p>いまの内容（${countChars(cur.content).toLocaleString()}字）を、AI が書いた内容に置き換えます。保存するまでは GitHub には反映されず、エディタの「元に戻す」で戻せます。</p>
        <div class="btns"><button class="btn btn-ghost" data-v="">キャンセル</button><button class="btn btn-primary" data-v="ok">置き換える</button></div>`);
      if (v !== "ok") return;
    }
    if (how === "replace") aiReplace(di, 0, cur.content.length, text, { select: false });
    else {
      const sep = cur.content.endsWith("\n\n") ? "" : cur.content.endsWith("\n") ? "\n" : "\n\n";
      aiReplace(di, cur.content.length, cur.content.length, sep + text, { select: false });
    }
    if (how === "replace") ed.scrollTop = 0;
    card.body.querySelectorAll(".cand-btns .btn").forEach((b) => { b.disabled = true; });
    card.body.insertAdjacentHTML("beforeend", `<p class="ai-ok">${icon("i-check")}${how === "replace" ? "置き換えました" : "末尾に追加しました"}。保存すると GitHub に反映されます。</p>`);
  };
  card.body.querySelector("[data-r]").onclick = () => apply("replace");
  const a = card.body.querySelector("[data-a]");
  if (a) a.onclick = () => apply("append");
}

/* ---------- 校正 ---------- */
async function aiProofread(useKey) {
  const fi = aiFileIndex("script.md");
  if (fi < 0 || !files[fi].content.trim()) return toast("script.md が空です", true);
  const content = files[fi].content;
  const chk = RatParkProofread.check(content);
  const errs = chk.issues.filter((i) => i.level === "ERROR");
  const note = $("#aiWholeNote").value.trim();
  const numbered = content.split("\n").map((l, i) => `L${i + 1}: ${l}`).join("\n");
  const issues = chk.issues.map((i) => `- L${i.line} [${i.level} ${i.rule}] ${i.speaker ? i.speaker + "：" : ""}${i.message}`
    + (i.cell ? `\n  GASに取り込んだ後のText：\n  ${i.cell.replace(/\n/g, "\n  ")}` : "")).join("\n");
  const prompt = `${aiScene({ only: ["plot.md"] })}

# 依頼：script.md の校正
校正スキル（ratpark-proofread）の手順2〜4（目視チェック・振り分け・自動修正の内容決め）を、下の script.md に対して行い、修正の一覧を返してください。
ファイルの書き換え・findings.json・レポートは作りません。アプリが作者に1件ずつ見せ、作者が選んだものだけを本文に反映します。

## script.md（行番号付き。行頭の「L12: 」は行番号で、本文ではない）
<script>
${numbered}
</script>

## チェッカーの結果（proofread.py と同じ判定。ERROR ${errs.length}件 / WARN ${chk.issues.length - errs.length}件）
${issues || "指摘なし"}
${note ? `\n## 作者からの追加の指示\n<instruction>\n${note}\n</instruction>\n` : ""}
## 返し方
- items は修正1件ごとに1つ。kind は "auto"（自動修正）か "warn"（警告。スキルの「警告に回す基準」に当たるもの）
- before は修正前の文字列を script.md からそのまま写す（行頭の「L12: 」は含めない）。同じ文字列がほかにもあると場所が決まらないので、なるべく1行全体か、一意になる長さにする。複数行にまたがるときは改行（\\n）で行をつなぐ
- after は置き換え後の文字列。ブロックを分ける・演出メモを挟むときは、空行も含めて after に書く。warn では修正案を after に書く
- line は before が始まる行番号（校正前）
- rule はチェッカーのルールID（E1〜E7、W1〜W13）か、目視の項目名（誤字・口調・表記ゆれ・ト書き など）
- short は10字くらいの項目名。reason は直したこと（warn では指摘の内容）。why は warn にした理由と基準の番号（auto では空文字）
- 同じ行に複数の直しがあるときは、1件にまとめる（before が重ならないようにする）
- シートでの手作業が必要なもの（W1・W2・W6 など md 上で直さないもの）は items に入れず、summary に書く
- 直す必要がなければ items は空にする
- summary には、全体の所見とシート作業を2〜4文で書く`;
  const card = aiCard("校正", "script.md");
  card.wait("校正しています");
  try {
    const res = await aiRun({
      kind: "proofread", context: content + "\n" + note, prompt, schema: AI_PF_SCHEMA, effort: "medium", maxTokens: 32000, useKey,
      signal: card.signal, onStatus: card.status, keep: { kind: "proofread", folder, base: content },
    });
    card.done(res);
    aiRenderProofread(card, fi, content, chk, res.parsed);
  } catch (e) { card.fail(e, () => aiProofread(true)); }
}
// 前に頼んだまま離れた依頼（生成・校正）の結果を受け取る
async function aiResume(job) {
  const k = job.keep, pf = k.kind === "proofread";
  const i = aiFileIndex(pf || k.kind === "script" ? "script.md" : "plot.md");
  if (i < 0) return aiJobDrop(job);
  const card = aiCard({ proofread: "校正", script: "スクリプト生成", plot: "プロット生成" }[k.kind], "前回の続き");
  card.wait("結果を確認しています");
  try {
    const res = await aiPlanWait(job, { schema: pf ? AI_PF_SCHEMA : null, signal: card.signal, onStatus: card.status });
    if (!pf) return aiFinishGenerate(card, i, res);
    card.done(res);
    aiRenderProofread(card, i, k.base, RatParkProofread.check(k.base), res.parsed);
  } catch (e) { card.fail(e); }
}
// 修正前の文字列が本文のどこにあるかを探す（行番号に近いものを選ぶ）
function aiFindEdit(text, it) {
  const lineStart = (n) => { let p = 0; const ls = text.split("\n"); for (let i = 0; i < Math.min(n - 1, ls.length); i++) p += ls[i].length + 1; return p; };
  const target = lineStart(Math.max(1, it.line || 1));
  for (const b of [it.before, it.before.split("\n").map((l) => l.replace(/^L\d+: ?/, "")).join("\n")]) {
    if (!b) continue;
    let best = -1, i = -1, n = 0;
    while ((i = text.indexOf(b, i + 1)) !== -1 && n++ < 500) if (best < 0 || Math.abs(i - target) < Math.abs(best - target)) best = i;
    if (best >= 0) return { start: best, end: best + b.length, before: b };
  }
  return null;
}
function aiRenderProofread(card, fi, base, chk, data) {
  const items = ((data && data.items) || []).map((it, i) => ({ ...it, i, loc: aiFindEdit(base, it) }));
  const autos = items.filter((x) => x.kind === "auto").length;
  const b = card.body;
  b.innerHTML = `<p class="ai-comment">${esc((data && data.summary) || "")}</p>
    <p class="ai-meta">自動修正 ${autos}件 · 警告 ${items.length - autos}件（警告は初期状態でチェックを外しています）</p>
    ${items.length ? `<div class="pf-tools"><button class="btn btn-ghost" data-all>すべて選ぶ</button><button class="btn btn-ghost" data-none>すべて外す</button></div>` : ""}
    <div class="pf-list"></div>
    ${items.length ? `<div class="cand-btns"><button class="btn btn-primary" data-apply></button></div>` : `<p class="ai-ok">${icon("i-check")}直すところは見つかりませんでした。</p>`}`;
  const list = b.querySelector(".pf-list");
  for (const it of items) {
    const row = document.createElement("label");
    row.className = "pf-item " + it.kind + (it.loc ? "" : " lost");
    row.innerHTML = `<input type="checkbox" ${it.kind === "auto" && it.loc ? "checked" : ""} ${it.loc ? "" : "disabled"}>
      <div class="pf-main">
        <div class="pf-h"><span class="pf-kind">${it.kind === "auto" ? "自動修正" : "警告"}</span><b>${esc(it.short || it.rule)}</b><span class="pf-rule">${esc(it.rule)}</span><button type="button" class="pf-line" data-line="${it.line}">L${it.line}</button></div>
        <div class="cand-text pf-diff">${aiDiff(it.before, it.after)}</div>
        ${it.reason ? `<div class="cand-note">${esc(it.reason)}</div>` : ""}
        ${it.why ? `<div class="cand-note pf-why">${esc(it.why)}</div>` : ""}
        ${it.loc ? "" : `<div class="cand-note ai-err">本文に修正前の文字列が見つからないため、反映できません</div>`}
      </div>`;
    row._it = it;
    list.appendChild(row);
  }
  const btn = b.querySelector("[data-apply]");
  const count = () => { if (btn) btn.innerHTML = `${icon("i-check")}選んだ ${list.querySelectorAll("input:checked").length} 件を反映`; };
  list.addEventListener("change", count);
  list.addEventListener("click", (e) => { const l = e.target.closest("[data-line]"); if (l) { e.preventDefault(); aiJumpLine(fi, +l.dataset.line); } });
  const all = b.querySelector("[data-all]"), none = b.querySelector("[data-none]");
  if (all) all.onclick = () => { list.querySelectorAll("input:not(:disabled)").forEach((c) => { c.checked = true; }); count(); };
  if (none) none.onclick = () => { list.querySelectorAll("input").forEach((c) => { c.checked = false; }); count(); };
  count();
  if (!btn) return;
  btn.onclick = () => {
    const f = files[fi];
    if (f.content !== base) return toast("校正を頼んだあとに script.md が変わったため反映できません。もう一度校正してください", true);
    const picked = [...list.querySelectorAll(".pf-item")].filter((r) => r.querySelector("input").checked).map((r) => r._it);
    if (!picked.length) return toast("反映する項目を選んでください", true);
    // 後ろから順に置き換える。重なる修正は先に来たものだけ使う
    picked.sort((a, b2) => a.loc.start - b2.loc.start);
    const used = [];
    let lastEnd = -1;
    for (const it of picked) { if (it.loc.start >= lastEnd) { used.push(it); lastEnd = it.loc.end; } }
    let text = base;
    for (const it of used.slice().reverse()) text = text.slice(0, it.loc.start) + it.after + text.slice(it.loc.end);
    aiReplace(fi, 0, base.length, text, { select: false });
    toast(`校正を${used.length}件反映しました`);
    f.aiProofread = true;   // 次の保存のコミットに「校正」と書く（校正済みの判定に使う）
    const after = RatParkProofread.check(text);
    const e2 = after.issues.filter((i) => i.level === "ERROR").length;
    list.querySelectorAll("input").forEach((c) => { c.disabled = true; });
    btn.disabled = true;
    b.querySelectorAll(".pf-tools .btn").forEach((x) => { x.disabled = true; });
    b.insertAdjacentHTML("beforeend", `<p class="ai-ok">${icon("i-check")}${used.length}件を反映しました${used.length < picked.length ? `（重なっていた ${picked.length - used.length}件は除外）` : ""}。
      機械チェック：ERROR ${e2} · WARN ${after.issues.length - e2}。保存すると「校正」として記録されます。</p>`);
    aiPfRender();
  };
}

/* ---------- 校正済みかどうか ---------- */
// GitHub の履歴で、script.md を最後に校正したコミット（メッセージに「校正」を含む）を探す
async function aiPfHistory(path) {
  const branches = [...new Set([settings.branch, settings.base])];
  const lists = await Promise.all(branches.map((b) =>
    api("GET", `/commits?path=${encodeURIComponent(path)}&sha=${encodeURIComponent(b)}&per_page=50`).catch(() => [])));
  const seen = new Map();
  for (const c of lists.flat()) if (c && c.sha) seen.set(c.sha, c);
  const commits = [...seen.values()].sort((a, b) => new Date(b.commit.committer.date) - new Date(a.commit.committer.date));
  const pf = commits.find((c) => c.commit.message.includes("校正"));
  if (!pf) return { found: false, count: commits.length };
  const at = new Date(pf.commit.committer.date);
  const after = commits.filter((c) => new Date(c.commit.committer.date) > at && !/^(Merge|最終保存)|取り込み/.test(c.commit.message)).length;
  const { text } = await ghReadFile(path, pf.sha);
  return { found: true, date: at, message: pf.commit.message.split("\n")[0], text, after };
}
function aiPfScore(content, hist, chk) {
  const E = chk.issues.filter((i) => i.level === "ERROR").length;
  const W = chk.issues.length - E;
  const lines = content.split("\n").map((s) => s.trim()).filter(Boolean);
  if (hist && hist.found) {
    const bag = new Map();
    for (const l of hist.text.split("\n").map((s) => s.trim()).filter(Boolean)) bag.set(l, (bag.get(l) || 0) + 1);
    let changed = 0;
    for (const l of lines) { const n = bag.get(l) || 0; if (n) bag.set(l, n - 1); else changed++; }
    const ratio = lines.length ? changed / lines.length : 0;
    const score = Math.round(Math.max(0, Math.min(100, 100 * (1 - ratio) - Math.min(25, E * 5) - Math.min(10, W))));
    return { score, E, W, changed, total: lines.length };
  }
  // 校正の記録がないときは、機械チェックの結果だけで推定する（記録がない分、上限を低くする）
  return { score: Math.max(3, Math.min(60, 60 - E * 6 - W * 2)), E, W };
}
function aiPfSchedule() { clearTimeout(aiPfTimer); aiPfTimer = setTimeout(aiPfRender, 900); }
async function aiPfRender() {
  const box = $("#aiPf");
  const fi = aiFileIndex("script.md");
  if (fi < 0) { box.innerHTML = ""; return; }
  const f = files[fi];
  if (!aiPfState || aiPfState.folder !== folder) {
    aiPfState = { folder, hist: null, histP: null };
    aiPfState.histP = aiPfHistory(f.path).then((h) => { if (aiPfState && aiPfState.folder === folder) aiPfState.hist = h; return h; }).catch(() => ({ found: false, failed: true }));
  }
  const st = aiPfState;
  const draw = (hist) => {
    const chk = RatParkProofread.check(f.content);
    const s = aiPfScore(f.content, hist, chk);
    const lvl = s.score >= 80 ? "high" : s.score >= 40 ? "mid" : "low";
    const label = hist && hist.found ? "校正済み" : "校正済みの見込み";
    const d = hist && hist.found ? new Date(hist.date) : null;
    const lines = [];
    if (!hist) lines.push("校正の記録を GitHub で確認しています…");
    else if (hist.failed) lines.push("GitHub の履歴を読めなかったため、機械チェックの結果だけで推定しています");
    else if (hist.found) lines.push(`${d.getMonth() + 1}/${d.getDate()} に校正（${esc(hist.message.slice(0, 40))}）。その後 ${hist.after}回保存、${s.total}行中 ${s.changed}行が校正時と違います`);
    else lines.push("履歴に校正の記録がないため、機械チェックの結果から推定しています");
    if (f.aiProofread) lines.push("AI の校正を反映済み（まだ保存していません）");
    lines.push(`機械チェック（シートの自動校正と同じ判定）：ERROR ${s.E} · WARN ${s.W}`);
    box.innerHTML = `<div class="pf ${lvl}">
      <div class="pf-top"><b>${s.score}%</b><span>${label}</span></div>
      <div class="pf-bar"><i style="width:${s.score}%"></i></div>
      ${lines.map((l) => `<small>${l}</small>`).join("")}
      ${chk.issues.length ? `<details class="pf-issues"><summary>機械チェックの指摘を見る（${chk.issues.length}件）</summary>
        ${chk.issues.slice(0, 80).map((i) => `<button type="button" class="pf-issue" data-line="${i.line}"><span class="pf-rule ${i.level === "ERROR" ? "e" : ""}">${i.rule}</span>L${i.line} ${esc(i.message)}</button>`).join("")}</details>` : ""}
    </div>`;
    box.querySelectorAll("[data-line]").forEach((el) => { el.onclick = () => aiJumpLine(fi, +el.dataset.line); });
  };
  draw(st.hist);
  if (!st.hist) { const h = await st.histP; if (aiPfState === st && aiIsOpen) draw(h); }
}

/* ---------- index.html から呼ぶ ---------- */
function aiOnFolder() {
  aiSel = null;
  aiPfState = null;
  aiClearCards("leave");
  $("#aiFree").value = "";
  $("#aiWholeNote").value = "";
  $("#aiSelbar").hidden = true;
  if (folder === null) return;
  aiJobSweep();
  for (const j of aiJobs()) if (j.keep && j.keep.folder === folder) aiResume(j);
}
function aiOnLeave() { folder = null; aiClose(); aiOnFolder(); }
function aiAfterCommit(saved) {
  // 保存したら校正履歴を取り直す
  if (saved.some((f) => f.name === "script.md")) aiPfState = null;
  if (aiIsOpen) aiPfRender();
}
function aiSettingsHtml() {
  const opts = (o, v) => Object.entries(o).map(([k, t]) => `<option value="${k}" ${k === v ? "selected" : ""}>${esc(t.label || t)}</option>`).join("");
  return `<div class="field"><div class="lbl">AI を動かす場所<small>PC で使うときは PC を起動しておいてください</small></div><select id="sAiRoute">${opts(AI_ROUTES, aiRoute())}</select></div>
    <div class="field"><div class="lbl">AI のモデル（プロプラン）</div><select id="sAiPlan">${opts(AI_PLAN_MODELS, aiPlanModel())}</select></div>
    <div class="field"><div class="lbl">Claude の APIキー（任意）<small>${aiKey ? "登録済み。選択箇所の直しに使います" : "登録しなくても動きます。選択箇所の直しを速くできます"}</small></div>
      <button class="btn btn-ghost" id="sAiKey" style="height:38px;font-size:13px">${aiKey ? "変更・削除" : "登録する"}</button></div>
    ${aiKey ? `<div class="field"><div class="lbl">AI のモデル（APIキー）<small>選択箇所の直し</small></div><select id="sAiFast">${opts(AI_MODELS, aiModel())}</select></div>` : ""}`;
}
function aiSettingsBind(el) {
  const on = (id, key) => { const s = el.querySelector(id); if (s) s.onchange = () => { settings[key] = s.value; applySettings(); if (aiIsOpen) aiRenderNotice(); }; };
  on("#sAiRoute", "aiRoute"); on("#sAiPlan", "aiPlanModel"); on("#sAiFast", "aiFastModel");
  el.querySelector("#sAiKey").onclick = aiKeySheet;
}

aiInit();
