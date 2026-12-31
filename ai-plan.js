"use strict";
/* ============================== プロプランで動かす ==============================
 * 依頼を原稿リポジトリの一時ブランチに置き、Claude Code に処理してもらって結果を受け取る。
 *   ai-pc/〜 … 作者の PC で起動している「AI係」（worker/ratpark-ai.mjs）が処理する
 *   ai-gh/〜 … GitHub Actions（原稿リポジトリの .github/workflows/ratpark-ai.yml）が処理する
 * 受け取るか中止したら、一時ブランチは消す。原稿のファイルには触らない。
 * ai.js より先に読み込む（関数の中では ai.js の AiFail などを使う）。
 */
const AI_SETUP_URL = "ai-setup.html";
const AI_ROUTES = { auto: "自動（PC → GitHub）", pc: "PC だけ", gh: "GitHub だけ" };
// Claude Code には系列名だけを渡す（その時点の最新版が動く）。name は初めて使うまでの表示用で、使ったあとは実際に動いた版を出す
const AI_PLAN_MODELS = {
  sonnet: { name: "Sonnet 5.6", note: "標準" },
  opus: { name: "Opus 5.6", note: "高品質" },
  haiku: { name: "Haiku 5.5", note: "節約" },
};
const aiPlanName = (k) => store.get("aiSeen", {})[k] || AI_PLAN_MODELS[k].name;
const AI_POLL_MS = 2500;
const AI_PC_TRIES = 5;                    // この回数見に行っても PC が受け取らなければ、動いていないとみなす
const AI_PC_FRESH_MS = 2 * 60 * 1000;     // PC の接続確認の結果を使い回す時間
const AI_PLAN_LIMIT_MS = 17 * 60 * 1000;
const AI_JOB_KEEP_MS = 24 * 60 * 60 * 1000;

const AI_PC_PARALLEL = 2;                 // PC の AI係が同時に処理する件数（worker の MAX_PARALLEL と同じ）
const AI_PC_RENEW_MS = 2 * 60 * 1000;     // これより長く順番を待ったら、依頼を出し直す（AI係は3分より古い依頼を処理しない）
const aiPcBusy = new Set();               // いま PC が処理している依頼
let aiPc = { state: "unknown", at: 0 };   // unknown / checking / on / off
const aiRoute = () => (AI_ROUTES[settings.aiRoute] ? settings.aiRoute : "auto");
const aiPlanModel = () => (AI_PLAN_MODELS[settings.aiPlanModel] ? settings.aiPlanModel : "sonnet");

function aiAbortFail(signal) { return new AiFail("中止しました", signal.reason === "leave" ? "leave" : "abort"); }
function aiSleep(ms, signal) {
  return new Promise((ok, ng) => {
    if (signal && signal.aborted) return ng(aiAbortFail(signal));
    const stop = () => { clearTimeout(t); ng(aiAbortFail(signal)); };
    const t = setTimeout(() => { if (signal) signal.removeEventListener("abort", stop); ok(); }, ms);
    if (signal) signal.addEventListener("abort", stop, { once: true });
  });
}

/* ---------- 一時ブランチ ---------- */
// 依頼を1コミットにして、最後にブランチを作る（GitHub Actions が2回動かないように、ブランチ作成を1回で済ませる）
async function aiJobCommit(request, withBase) {
  const file = { path: ".ai-job/request.json", mode: "100644", type: "blob", content: JSON.stringify(request) };
  let parents = [], tree = { tree: [file] };
  if (withBase) {
    const r = await api("GET", `/git/ref/heads/${encPath(settings.base)}`);
    const c = await api("GET", `/git/commits/${r.object.sha}`);
    parents = [r.object.sha]; tree = { base_tree: c.tree.sha, tree: [file] };
  }
  const t = await api("POST", "/git/trees", tree);
  return (await api("POST", "/git/commits", { message: "AI執筆補助の依頼（一時）", tree: t.sha, parents })).sha;
}
async function aiJobBranch(route, sha) {
  const branch = `ai-${route}/${Date.now().toString(36)}${Math.random().toString(36).slice(2, 8)}`;
  await api("POST", "/git/refs", { ref: "refs/heads/" + branch, sha });
  return branch;
}
async function aiJobRenew(job) {   // 同じ中身のまま、日時の新しい依頼に差し替える
  const c = await api("GET", `/git/commits/${job.sha}`), old = job.branch;
  job.sha = (await api("POST", "/git/commits", { message: c.message, tree: c.tree.sha, parents: c.parents.map((p) => p.sha) })).sha;
  job.branch = await aiJobBranch("pc", job.sha); job.t = Date.now();
  aiJobSave(job);
  aiJobDelete(old);
}
const aiJobDelete = (branch) => api("DELETE", `/git/refs/heads/${encPath(branch)}`).catch(() => {});
async function aiJobFiles(branch) {   // 置かれているファイル名。ブランチがなければ null
  try { return new Set((await ghListDir(".ai-job", branch)).map((f) => f.name)); }
  catch (e) { if (e.code === "not_found") return null; throw e; }
}
async function aiJobResult(branch) { return JSON.parse((await ghReadFile(".ai-job/result.json", branch)).text); }

/* ---------- 途中の依頼の控え（時間のかかる依頼は、画面を離れても続きから受け取れるようにする） ---------- */
const aiJobs = () => store.get("aiJobs", []);
function aiJobSave(job) { store.set("aiJobs", [...aiJobs().filter((j) => j.id !== job.id), job]); }
function aiJobForget(id) { store.set("aiJobs", aiJobs().filter((j) => j.id !== id)); }
async function aiJobDrop(job) { aiJobForget(job.id); await aiJobDelete(job.branch); }
let aiSwept = false;
function aiJobSweep() {   // 前に開いたときの使い残しを片付ける
  if (aiSwept) return;
  aiSwept = true;
  for (const j of aiJobs()) if (!j.keep || Date.now() - j.t > AI_JOB_KEEP_MS) aiJobDrop(j);
}

/* ---------- 依頼して待つ ---------- */
async function aiPlanCall({ prompt, schema, effort = "medium", signal, onStatus = () => {}, keep = null }) {
  const full = schema ? `${prompt}

# 出力の形
次の JSON スキーマに合う JSON を1つだけ返してください。JSON の前後に文章やコードブロックの囲みを付けないでください。
<schema>
${JSON.stringify(schema)}
</schema>` : prompt;
  const mode = aiRoute();
  const pcOff = mode === "auto" && aiPc.state === "off" && Date.now() - aiPc.at < AI_PC_FRESH_MS;
  const route = mode === "gh" || pcOff ? "gh" : "pc";
  let job;
  try {
    onStatus(route === "pc" ? "PC に頼んでいます" : "GitHub に頼んでいます");
    const sha = await aiJobCommit({ type: "run", prompt: full, model: aiPlanModel(), effort }, mode !== "pc");
    if (signal.aborted) throw aiAbortFail(signal);
    job = { id: sha, sha, route, branch: await aiJobBranch(route, sha), t: Date.now(), keep, model: aiPlanModel() };
  } catch (e) { throw aiPlanError(e); }
  aiJobSave(job);
  return aiPlanWait(job, { schema, signal, onStatus });
}
async function aiPlanWait(job, { schema, signal, onStatus = () => {} }) {
  let running = false, queued = false, tries = 0, gone = 0, offline = 0;
  const say = () => onStatus(job.route === "pc" ? (running ? "PC で処理しています" : queued ? "PC が前の依頼を処理中です。順番を待っています" : "PC に頼んでいます")
    : (running ? "GitHub で処理しています" : "GitHub で準備しています（1〜数分かかります）"));
  try {
    for (;;) {
      say();
      let names;
      try { names = await aiJobFiles(job.branch); offline = 0; }
      catch (e) {
        if (e.code !== "network" || ++offline > 40) throw e;
        onStatus("電波が切れています。つながるのを待っています");
        await aiSleep(AI_POLL_MS, signal);
        continue;
      }
      if (!names) { if (++gone >= 4) throw new AiFail("依頼が見つからなくなりました。もう一度実行してください", "plan"); }
      else {
        gone = 0;
        if (names.has("result.json")) return aiPlanResult(await aiJobResult(job.branch), job, schema);
        if (names.has("status.json")) { running = true; if (job.route === "pc") { aiPcBusy.add(job.id); if (aiPc.state === "on") aiPc.at = Date.now(); else aiPcSet("on"); } }
        else if (job.route === "pc" && aiPcBusy.size >= AI_PC_PARALLEL) {   // PC は動いていて、手がふさがっているだけ
          tries = 0; queued = true;
          if (Date.now() - job.t > AI_PC_RENEW_MS) await aiJobRenew(job);
        }
        else if (job.route === "pc" && ++tries >= AI_PC_TRIES) {
          aiPcSet("off");
          if (aiRoute() === "pc") throw new AiFail("PC が応答しません。PC を起動し、「RatPark AI係」を開いてから、もう一度実行してください", "pc_off");
          const old = job.branch;
          job.branch = await aiJobBranch("gh", job.sha); job.route = "gh"; job.t = Date.now();
          aiJobSave(job);
          aiJobDelete(old);
          continue;
        }
        if (Date.now() - job.t > AI_PLAN_LIMIT_MS) throw new AiFail("時間がかかりすぎているため止めました。GitHub が混んでいる可能性があります。PC の AI係を起動すると、GitHub を待たずに動かせます", "plan");
      }
      await aiSleep(AI_POLL_MS, signal);
    }
  } catch (e) {
    if (e.code === "leave" && job.keep) throw e;   // 画面を離れただけなら、依頼は残しておく
    aiJobDrop(job);
    throw aiPlanError(e);
  } finally { aiPcBusy.delete(job.id); }
}
function aiPlanResult(r, job, schema) {
  const pc = job.route === "pc";
  if (!r.ok) {
    const m = String(r.message || "").slice(0, 200);
    throw new AiFail({
      no_secret: "GitHub 側の設定がまだ終わっていません（CLAUDE_CODE_OAUTH_TOKEN が未登録）。「はじめての設定」の手順で登録してください",
      login: pc ? "PC の Claude Code がログインしていません。PC で claude を開き、/login でログインしてください" : "GitHub に登録した認証トークンが無効か期限切れです。「はじめての設定」の手順で作り直してください",
      limit: `プロプランの利用上限に達しました（${m}）`,
      no_claude: "Claude Code が見つかりません。「はじめての設定」を確認してください",
      timeout: "時間がかかりすぎたため止めました。もう一度実行してください",
    }[r.code] || `処理に失敗しました：${m}`, ["no_secret", "login", "no_claude"].includes(r.code) ? "setup" : "plan");
  }
  aiJobDrop(job);
  const text = String(r.text || "");
  return {
    text, parsed: schema ? aiParseJson(text, schema) : null, truncated: r.stop === "max_tokens",
    foot: `プロプラン（${pc ? "PC" : "GitHub"}・${aiUsedModel(r, job.model)}）`,
  };
}
// 実際に動いたモデルの名前（例：Opus 5.6）。次からの表示にも使うので覚えておく
function aiUsedModel(r, want) {
  const ids = r.models || [];
  const m = (ids.find((x) => x.includes(want)) || ids[0] || "").match(/claude-([a-z]+)-(\d+)(?:-(\d{1,2})(?!\d))?/);
  if (!m) return "Claude";
  const name = `${m[1][0].toUpperCase()}${m[1].slice(1)} ${m[2]}${m[3] ? "." + m[3] : ""}`;
  if (AI_PLAN_MODELS[m[1]]) { store.set("aiSeen", { ...store.get("aiSeen", {}), [m[1]]: name }); if (aiIsOpen) aiRenderModel(); }
  return name;
}
// 返ってきた文章から JSON を取り出し、必要な項目がそろっているかを確かめる
function aiParseJson(text, schema) {
  const s = text.indexOf("{"), e = text.lastIndexOf("}");
  let v = null;
  try { v = JSON.parse(text.slice(s, e + 1)); } catch {}
  const types = { string: "string", integer: "number", number: "number" };
  const ok = (x, sc) => sc.type === "array" ? Array.isArray(x) && x.every((i) => ok(i, sc.items))
    : sc.type === "object" ? !!x && typeof x === "object" && sc.required.every((k) => ok(x[k], sc.properties[k]))
      : typeof x === types[sc.type] && (!sc.enum || sc.enum.includes(x));
  if (!ok(v, schema)) throw new AiFail("AI の出力が決まった形になりませんでした。もう一度実行してください", "plan");
  return v;
}
function aiPlanError(e) {
  if (e instanceof AiFail) return e;
  if (e.code === "forbidden" || e.code === "not_found") return new AiFail("AI への依頼を GitHub に置けませんでした。アプリの GitHub トークンに Contents の書き込み権限があるか確認してください", "plan");
  return new AiFail(String(e.message || e).slice(0, 240), "plan");
}

/* ---------- PC の AI係につながっているか ---------- */
function aiPcSet(state) { aiPc = { state, at: Date.now() }; if (aiIsOpen) aiRenderNotice(); }
async function aiPcCheck(force) {
  if (aiRoute() === "gh" || aiPc.state === "checking") return;
  if (aiPcBusy.size) return aiPcSet("on");   // いま処理しているなら、確かめるまでもない
  if (!force && aiPc.state !== "unknown" && Date.now() - aiPc.at < AI_PC_FRESH_MS) return;
  aiPcSet("checking");
  let branch = null, on = false;
  try {
    branch = await aiJobBranch("pc", await aiJobCommit({ type: "ping" }, false));
    aiJobSave({ id: branch, branch, t: Date.now(), keep: null });   // 途中で画面を閉じても、次に開いたときに消せるように
    for (let i = 0; i < AI_PC_TRIES && !on; i++) {
      await aiSleep(AI_POLL_MS);
      on = !!((await aiJobFiles(branch)) || new Set()).has("result.json");
    }
    aiPcSet(on ? "on" : "off");
  } catch { aiPcSet("unknown"); }
  if (branch) aiJobDrop({ id: branch, branch });
}
