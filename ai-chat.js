/* AI 執筆補助の「相談」タブ
 *
 * いま開いている話について、チャットのように相談する。ai.js より先に読み込む（パネルの組み立ては ai.js が行う）。
 * Claude は前の発言を覚えていないので、送るたびに、この話の本文・同じ章のプロット・これまでの会話をまとめて渡す。
 * 会話は話（フォルダ）ごとに、この端末のブラウザにだけ残す。
 */
"use strict";

const AI_CHAT_KEEP = 60;            // 1話ごとに残す発言の数
const AI_CHAT_FOLDERS = 40;         // 会話を残す話の数（古いものから消す）
const AI_CHAT_SEND = 20000;         // Claude に渡す会話の長さ（古いほうから省く）
const AI_CHAT_PLOTS = 9000;         // 一緒に渡す、同じ章のプロットの合計の長さ
const AI_CHAT_PLOT_FILES = 24;      // 同じく、読みにいく話の数（近い話から）
const AI_CHAT_STARTERS = ["ここの話の繋がりを自然にするには？", "この先の展開を3案出して", "この話の弱いところと改善案を指摘して", "選択肢の分岐を考えて"];
const AI_CHAT_PREAMBLE = `あなたは、スマホ向けの執筆エディタ「RatPark執筆エディタ」で、作者の相談相手をします。
作者は Rat Park（地下都市ラットパーク／組織モノリス／脳拡張・JB回路を扱うSF ADV）のシナリオを1人で書いています。各話は plot.md（プロット）と script.md（台本）でできています。
アイディアの壁打ち、展開の検討、人物の動機や伏線の整理、行き詰まりの相談などに乗ります。編集者のように、作品をよく読んだうえで、率直に話してください。

相談の受け方
- 聞かれたことに、まず答える。前置き、相談内容の言い直し、ほめ言葉から始めない
- 決めるのは作者。案を出すときは、方向の違うものを2〜3個にしぼり、それぞれの狙いと引き換えに失うものを短く添え、どれを勧めるかと理由を言う
- この話だけでなく、同じ章の前後の話とのつながり、人物の性格と動機、すでに書かれている設定との食い違いも見る。弱い所や矛盾は、遠慮せず具体的に（どの場面の、どこが）指摘する
- 作者の案に賛成できないときは、そう言って理由を述べる。よい案なら、なぜ効くのかを言い、さらに強くする手を1つ足す
- 下の資料に書かれていることと、あなたの推測や提案を、はっきり分けて書く。資料にない設定や過去の話を、あったことのように語らない。知らないことは「資料にない」と言う
- 情報が足りなくても、まず考えを述べる。質問は、答えで話が大きく変わるときだけ、最後に1つまで

書き方
- スマホの狭い画面で読む。ふつうは300字くらいまで。案を並べるときや、詳しくと頼まれたときだけ長くしてよい
- 短い段落で、話し言葉に近い「です・ます」で書く。表と見出しは使わない。並べるときは「・」で始まる行にし、強調は **太字** を少しだけ使う
- 台詞やプロットを書いてほしいと頼まれたら、下のスキルの口調と書式に従う
- あなたは原稿を書き換えられない。「直しておきました」のようには言わない

下に、人物の設定・書き方のスキル・用語集から、この相談に関係する部分を抜き出して載せます。`;

let aiChat = aiChatNew(null);       // いま開いている話の会話
function aiChatNew(folder) {
  const saved = folder === null ? null : store.get("aiChats", {})[folder];
  // r: u=作者 a=Claude ／ t: 本文 ／ q: 一緒に見せた文章 ／ f: 時間とモデル
  return { folder, msgs: saved ? saved.msgs : [], busy: false, unseen: false, error: null, ctrl: null, status: "", t0: 0, draft: "", usedQuote: "" };
}
function aiChatSave(c) {
  const all = store.get("aiChats", {});
  if (c.msgs.length) all[c.folder] = { t: Date.now(), msgs: c.msgs.slice(-AI_CHAT_KEEP) }; else delete all[c.folder];
  const keep = Object.entries(all).sort((a, b) => b[1].t - a[1].t).slice(0, AI_CHAT_FOLDERS);
  store.set("aiChats", Object.fromEntries(keep));
}
// 別の話に移ったとき。返事を待っている相談は止めずに、次に開いたときに受け取る
function aiChatFolder(folder) {
  if (aiChat.ctrl) aiChat.ctrl.abort("leave");
  aiChat = aiChatNew(folder);
  $("#aiChatIn").value = "";
  aiChatRender();
}

/* ---------- 画面 ---------- */
const AI_CHAT_VIEW = `<section class="ai-form ai-chat" data-form="chat" id="aiChatView"></section>`;
const AI_CHAT_BAR = `<form class="ai-chatbar" id="aiChatBar" hidden>
    <div class="ai-quote" id="aiChatQuote" hidden><span></span><button type="button" aria-label="選んだ文章を外す">${icon("i-x")}</button></div>
    <div class="in"><textarea id="aiChatIn" rows="1" aria-label="相談の内容"></textarea><button type="submit" id="aiChatGo" aria-label="送る">${icon("i-send")}</button></div>
  </form>`;
function aiChatInit() {
  const inp = $("#aiChatIn"), touch = window.matchMedia("(pointer: coarse)").matches;
  inp.placeholder = touch ? "相談したいことを書く" : "相談したいことを書く（Shift + Enter で改行）";
  inp.addEventListener("input", aiChatBarUpdate);
  inp.addEventListener("keydown", (e) => {
    if (e.key !== "Enter" || e.isComposing || e.keyCode === 229) return;   // 変換の確定では送らない
    if (e.ctrlKey || e.metaKey || (!touch && !e.shiftKey)) { e.preventDefault(); aiChatSend(); }
  });
  $("#aiChatBar").addEventListener("submit", (e) => { e.preventDefault(); aiChatSend(); });
  $("#aiChatQuote button").onclick = () => { aiChat.usedQuote = aiSel ? aiSel.text : ""; aiChatBarUpdate(); };
  $("#aiChatView").addEventListener("click", (e) => {
    const b = e.target.closest("button");
    if (!b) return;
    if (b.dataset.copy) aiCopy(aiChat.msgs[+b.dataset.copy].t);
    else if (b.dataset.start) { inp.value = b.dataset.start; aiChatBarUpdate(); inp.focus(); }
    else if ("stop" in b.dataset) aiChat.ctrl.abort();
    else if ("again" in b.dataset) aiChatWork({});
    else if ("usekey" in b.dataset) aiChatWork({ useKey: true });
    else if ("clear" in b.dataset) aiChatClear();
  });
}
// 本文で選んでいる文章（一度見せたものは、もう付けない）
const aiChatPicked = () => (aiSel && aiSel.text.trim() && aiSel.text !== aiChat.usedQuote ? aiSel.text : "");
function aiChatBarUpdate() {
  const inp = $("#aiChatIn"), q = aiChatPicked();
  $("#aiChatQuote").hidden = !q;
  if (q) $("#aiChatQuote span").textContent = `選んだ文章も見せる：${q.replace(/\s+/g, " ").slice(0, 60)}`;
  $("#aiChatGo").disabled = aiChat.busy || !inp.value.trim();
  inp.style.height = "auto";
  inp.style.height = Math.min(inp.scrollHeight + 2, 150) + "px";
}
// Claude の返事に混ざる簡単な書式（太字・箇条書き・見出し）だけを整える
function aiChatHtml(t) {
  return esc(t).replace(/^#{1,6} +(.+)$/gm, "<b>$1</b>").replace(/\*\*([^*\n]+)\*\*/g, "<b>$1</b>").replace(/^( *)[-*] +/gm, "$1・");
}
function aiChatRender() {
  const c = aiChat, v = $("#aiChatView"), last = c.msgs[c.msgs.length - 1];
  const rows = c.msgs.map((m, i) => m.r === "u"
    ? `<div class="chat-u">${m.q ? `<blockquote>${esc(m.q.length > 120 ? m.q.slice(0, 120) + "…" : m.q)}</blockquote>` : ""}${esc(m.t)}</div>`
    : `<div class="chat-a"><div class="t">${aiChatHtml(m.t)}</div><div class="f"><span>${esc(m.f || "")}</span><button type="button" data-copy="${i}">コピー</button></div></div>`);
  if (!rows.length) {
    rows.push(`<div class="chat-hello"><b>この話について、何でも相談できます</b>アイディアの壁打ち、展開の迷い、人物の動機など。この話の plot と script、同じ章のプロット、人物の設定を読んだうえで答えます。
      <div class="st">${AI_CHAT_STARTERS.map((s) => `<button type="button" data-start="${esc(s)}">${esc(s)}</button>`).join("")}</div></div>`);
  } else {
    rows.unshift(`<div class="chat-top"><span>会話はこの端末に残ります</span><button type="button" data-clear>新しく始める</button></div>`);
  }
  if (c.busy) rows.push(`<div class="ai-wait"><span class="spinner"></span><span id="aiChatW"></span><button type="button" class="btn btn-ghost" data-stop>中止</button></div>`);
  else if (last && last.r === "u") {   // 返事を受け取れなかった
    const code = c.error && c.error.code;
    rows.push(`<div class="chat-err">${c.error ? `<p class="ai-err">${esc(c.error.message)}</p>` : ""}
      <button type="button" class="btn btn-ghost" data-again>もう一度送る</button>
      ${code === "setup" || code === "pc_off" ? `<a class="btn btn-ghost" href="${AI_SETUP_URL}" target="_blank" rel="noopener">はじめての設定を見る</a>` : ""}
      ${aiKey && ["setup", "pc_off", "plan"].includes(code) ? `<button type="button" class="btn btn-ghost" data-usekey>APIキーで実行する（従量課金）</button>` : ""}</div>`);
  }
  v.innerHTML = rows.join("");
  aiChatTick();
  aiChatBarUpdate();
  if (aiTab === "chat") aiChatScroll();
}
function aiChatTick() {
  const w = $("#aiChatW");
  if (w) w.textContent = `${aiChat.status}… ${Math.max(0, Math.round((Date.now() - aiChat.t0) / 1000))}秒`;
}
// 最後に送った発言が上に来るようにする（返事が長くても、読み始めの位置が見える）
function aiChatScroll() {
  const us = $("#aiChatView").querySelectorAll(".chat-u"), b = $("#aiBody");
  b.scrollTop = us.length ? us[us.length - 1].offsetTop - b.offsetTop - 12 : 0;
}
// 相談タブを開いたとき（ai.js の aiGo から呼ぶ）
function aiChatShow() {
  aiChat.unseen = false;
  aiChatBarUpdate();
  aiChatScroll();
}
async function aiChatClear() {
  const v = await sheet(`<h2>相談を新しく始めますか？</h2><p>この話のこれまでの相談は消えます。残したい所は、先にコピーしてください。</p>
    <div class="btns"><button class="btn btn-ghost" data-v="">キャンセル</button><button class="btn btn-primary" data-v="ok">消して始める</button></div>`);
  if (v !== "ok") return;
  if (aiChat.ctrl) aiChat.ctrl.abort();
  aiChat = { ...aiChatNew(null), folder: aiChat.folder };
  aiChatSave(aiChat);
  aiChatRender();
  aiRecent();
}

/* ---------- 送る・受け取る ---------- */
function aiChatSend() {
  const inp = $("#aiChatIn"), t = inp.value.trim(), q = aiChatPicked();
  if (!t || aiChat.busy) return;
  const m = { r: "u", t };
  if (q) { m.q = q; aiChat.usedQuote = q; }
  aiChat.msgs.push(m);
  aiChatSave(aiChat);
  inp.value = "";
  aiChatWork({});
}
// job があるときは、前に送ったまま離れた相談の返事を受け取る
async function aiChatWork({ job = null, useKey = false }) {
  const c = aiChat;
  if (c.busy) return;
  const ctrl = new AbortController();
  Object.assign(c, { busy: true, error: null, ctrl, status: "考えています", t0: job ? job.t0 || job.t : Date.now() });
  const o = { signal: ctrl.signal, onStatus: (s) => { c.status = s; if (aiChat === c) aiChatTick(); } };
  aiBusy(1);
  aiChatRender();
  aiRecent();
  const timer = setInterval(() => { if (aiChat === c) aiChatTick(); }, 1000);
  try {
    const res = job ? await aiPlanWait(job, o)
      : await aiRun({ kind: "chat", ...(await aiChatPrompt(c)), effort: "medium", maxTokens: 16000, useKey, keep: { kind: "chat", folder: c.folder }, ...o });
    const t = res.text.replace(/^\s*<you>|<\/you>\s*$/g, "").trim();
    if (!t) throw new AiFail("返事が空でした。もう一度送ってください", "plan");
    c.msgs.push({ r: "a", t, f: `${Math.round((Date.now() - c.t0) / 1000)}秒 · ${res.foot}` });
    aiChatSave(c);
    if (aiChat === c && !(aiIsOpen && aiTab === "chat")) { c.unseen = true; toast("相談の返事が来ました"); }
  } catch (e) {
    c.error = e;
    if (aiChat === c && !ctrl.signal.aborted && !(aiIsOpen && aiTab === "chat")) toast("相談の返事を受け取れませんでした", true);
  } finally {
    clearInterval(timer);
    aiBusy(-1);
    c.busy = false; c.ctrl = null;
    if (aiChat === c) { aiChatRender(); aiRecent(); }
  }
}
async function aiChatPrompt(c) {
  const scene = aiScene({ only: ["plot.md", "script.md"] });
  const conv = [];
  let len = 0;
  for (const m of c.msgs.slice().reverse()) {
    const s = m.r === "u" ? `<author>\n${m.q ? `<picked>\n${m.q}\n</picked>\n` : ""}${m.t}\n</author>` : `<you>\n${m.t}\n</you>`;
    if (conv.length && len + s.length > AI_CHAT_SEND) { conv.unshift("（これより前の会話は省略）"); break; }
    conv.unshift(s);
    len += s.length;
  }
  const talk = conv.join("\n");
  const chapter = await aiChatChapter(c.folder).catch(() => "");   // 読めなくても、この話だけで答えられる
  return {
    context: scene + "\n" + talk,
    who: aiChatWho(talk),
    prompt: `# いま開いている話（書きかけを含む、現在の内容。前の発言のあとに書き換わっていることがある）
${scene}

${chapter ? `# 同じ章のほかの話（保存済みのプロット。空の話と、遠い話の一部は載せていない）\n${chapter}\n\n` : ""}# これまでの相談（<author> が作者、<you> があなた。<picked> は作者が本文で選んで見せた文章）
<conversation>
${talk}
</conversation>

最後の作者の発言に返事をしてください。返事の文章だけを返し、タグは付けないでください。`,
  };
}
// 相談の中の人物名。「梶山」「可怜」のように略して書かれても、口調と性格の設定を渡せるよう、漢字2文字ずつに分けて探す
function aiChatWho(t) {
  const who = new Set(/ウェンズデ|水曜/.test(t) ? ["Wednesday"] : []);
  for (let i = 0; i < t.length - 1; i++) if (/^[\u4e00-\u9fff々]{2}$/.test(t.slice(i, i + 2))) who.add(t.slice(i, i + 2));
  return [...who];
}
// 同じ章の話の並びと、近い話のプロット
const aiChatBlobs = new Map();   // blob の sha → 中身
async function aiChatChapter(path) {
  const t = await loadTree();
  const up = (d) => d.slice(0, d.lastIndexOf("/")), name = (d) => d.slice(d.lastIndexOf("/") + 1);
  const all = [...new Set([path, ...t.scripts.keys(), ...t.plots.keys()])].filter((d) => up(d) === up(path)).sort((a, b) => a.localeCompare(b, "ja", { numeric: true }));
  const me = all.indexOf(path);
  const near = all.map((d, i) => ({ d, i, sha: t.plots.get(d) })).filter((x) => x.i !== me && x.sha)
    .sort((a, b) => Math.abs(a.i - me) - Math.abs(b.i - me) || a.i - b.i).slice(0, AI_CHAT_PLOT_FILES);
  let n = 0;
  await Promise.all(Array.from({ length: 6 }, async () => {
    while (n < near.length) {
      const x = near[n++];
      if (!aiChatBlobs.has(x.sha)) aiChatBlobs.set(x.sha, b64decode((await api("GET", `/git/blobs/${x.sha}`)).content).trim());
      x.text = aiChatBlobs.get(x.sha);
    }
  }));
  const use = [];
  let len = 0;
  for (const x of near) {
    if (!x.text) continue;
    if (len + x.text.length > AI_CHAT_PLOTS) break;
    use.push(x); len += x.text.length;
  }
  return `<chapter name="${name(up(path))}">
話の並び：${all.map((d, i) => (i === me ? `【いま開いている話：${name(d)}】` : name(d))).join("／")}
${use.sort((a, b) => a.i - b.i).map((x) => `<plot title="${name(x.d)}">\n${x.text}\n</plot>`).join("\n")}
</chapter>`;
}
