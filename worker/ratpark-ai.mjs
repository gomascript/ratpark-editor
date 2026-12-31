#!/usr/bin/env node
/* RatPark執筆エディタの AI 係
 *
 * アプリが GitHub に置いた依頼を受け取り、この機械の Claude Code（ログイン中のプラン）で処理して、
 * 結果を GitHub に返す。2通りの動かし方がある。
 *   PC      : node ratpark-ai.mjs              … 起動している間、ai-pc/〜 の依頼を待ち続ける
 *   GitHub  : node ratpark-ai.mjs --job ブランチ … ai-gh/〜 の依頼を1件だけ処理する（GitHub Actions から呼ぶ）
 *
 * 依頼と結果は、依頼ごとの一時ブランチの .ai-job/ に置く。アプリが受け取ったらブランチごと消す。
 * Claude にはツールを一切渡さない（ファイルの読み書きもコマンドの実行もできない）。
 * 必要なもの: Node.js 18 以上、Claude Code。ほかのパッケージは使わない。
 */
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, writeFileSync, chmodSync, rmSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline/promises";

const API = process.env.GITHUB_API_URL || "https://api.github.com";
const CONFIG = join(homedir(), ".ratpark-ai.json");
const DEFAULT_REPO = "gomascript/RatRark_scenario";
const PREFIX = "ai-pc/";
const POLL_MS = 3000;
const STALE_MS = 3 * 60 * 1000;     // これより古い依頼は、アプリがもう待っていないので処理しない
const RUN_LIMIT_MS = 14 * 60 * 1000;
const MAX_PARALLEL = 2;
const MODELS = ["sonnet", "opus", "haiku"];
const EFFORTS = ["low", "medium", "high"];
const WIN = process.platform === "win32";

let repo = "", token = "", lastServerTime = Date.now();
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const clock = () => new Date().toLocaleTimeString("ja-JP", { hour12: false });
const log = (...a) => console.log(clock(), ...a);
class Gone extends Error {}

/* ---------- GitHub ---------- */
async function gh(method, path, body, headers = {}) {
  const res = await fetch(`${API}/repos/${repo}${path}`, {
    method,
    headers: {
      Authorization: `Bearer ${token}`, Accept: "application/vnd.github+json",
      "X-GitHub-Api-Version": "2022-11-28", "User-Agent": "ratpark-ai",
      ...(body ? { "Content-Type": "application/json" } : {}), ...headers,
    },
    body: body ? JSON.stringify(body) : undefined,
    signal: AbortSignal.timeout(30000),
  });
  const d = Date.parse(res.headers.get("date") || "");
  if (d) lastServerTime = d;
  if (res.status === 304 || res.status === 204) return { status: res.status, data: null, etag: res.headers.get("etag") };
  const data = await res.json().catch(() => null);
  if (!res.ok) {
    const e = new Error(`GitHub ${res.status}: ${(data && data.message) || ""}`);
    e.status = res.status;
    throw e;
  }
  return { status: res.status, data, etag: res.headers.get("etag") };
}
const encRef = (b) => b.split("/").map(encodeURIComponent).join("/");
async function readJob(branch) {
  const { data } = await gh("GET", `/contents/.ai-job/request.json?ref=${encodeURIComponent(branch)}`);
  let b64 = data.content;
  if (!b64) b64 = (await gh("GET", `/git/blobs/${data.sha}`)).data.content;
  return JSON.parse(Buffer.from(b64, "base64").toString("utf8"));
}
async function putJson(branch, name, obj) {
  try {
    await gh("PUT", `/contents/.ai-job/${name}`, {
      message: `AI執筆補助: ${name}`, branch, content: Buffer.from(JSON.stringify(obj), "utf8").toString("base64"),
    });
  } catch (e) {
    if (e.status === 404) throw new Gone();   // アプリ側で中止された（ブランチが消えた）
    throw e;
  }
}
async function branchExists(branch) {
  try { await gh("GET", `/git/ref/heads/${encRef(branch)}`); return true; }
  catch (e) { if (e.status === 404) return false; throw e; }
}

/* ---------- Claude Code ---------- */
function killTree(child) {
  if (WIN) spawn("taskkill", ["/pid", String(child.pid), "/T", "/F"], { stdio: "ignore" });
  else child.kill("SIGTERM");
}
function startClaude(args, opts) {
  // Windows では claude が .cmd のことがあるので cmd.exe を通す。引数はこのファイルで決めた固定の文字だけ
  if (!WIN) return spawn("claude", args, opts);
  const line = ["claude", ...args.map((a) => (/^[\w./:=-]+$/.test(a) ? a : `"${a}"`))].join(" ");
  return spawn(line, { ...opts, shell: true });
}
function runClaude(job, onChild) {
  return new Promise((resolve) => {
    const cwd = mkdtempSync(join(tmpdir(), "ratpark-ai-"));
    const env = { ...process.env, CLAUDE_CODE_MAX_OUTPUT_TOKENS: "64000" };
    // API キーが環境にあると従量課金になるので外し、必ずログイン中のプランで動かす
    delete env.ANTHROPIC_API_KEY; delete env.ANTHROPIC_AUTH_TOKEN; delete env.GITHUB_TOKEN;
    const args = ["-p", "--output-format", "json", "--model", job.model, "--effort", job.effort,
      "--tools", "", "--strict-mcp-config", "--setting-sources", "", "--disable-slash-commands",
      "--no-session-persistence", "--system-prompt", "You are a writing assistant for a Japanese game scenario. Follow the instructions in the user message."];
    let out = "", err = "", done = false;
    const child = startClaude(args, { cwd, env, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    const finish = (r) => {
      if (done) return;
      done = true; clearTimeout(timer);
      try { rmSync(cwd, { recursive: true, force: true }); } catch {}
      resolve(r);
    };
    const timer = setTimeout(() => { killTree(child); finish({ ok: false, code: "timeout", message: "時間がかかりすぎたため止めました" }); }, RUN_LIMIT_MS);
    onChild(child);
    child.stdout.setEncoding("utf8"); child.stderr.setEncoding("utf8");
    child.stdout.on("data", (d) => { out += d; });
    child.stderr.on("data", (d) => { err += d; });
    child.stdin.on("error", () => {});
    child.on("error", (e) => finish({ ok: false, code: "no_claude", message: `Claude Code を起動できません（${e.code || e.message}）` }));
    child.on("close", (code) => {
      let r = null;
      try { r = JSON.parse(out); } catch {}
      if (Array.isArray(r)) r = r.find((x) => x && x.type === "result") || null;
      if (r && !r.is_error && typeof r.result === "string") {
        return finish({ ok: true, text: r.result, stop: r.stop_reason || "", usage: r.usage || null, models: Object.keys(r.modelUsage || {}) });
      }
      finish(explain(String((r && r.result) || err || out || `終了コード ${code}`).trim()));
    });
    child.stdin.end(job.prompt, "utf8");
  });
}
function explain(msg) {
  const m = msg.slice(0, 400);
  if (/not logged in|\/login|authenticat|oauth|invalid.*(token|key)|401/i.test(m)) return { ok: false, code: "login", message: m };
  if (/limit/i.test(m)) return { ok: false, code: "limit", message: m };
  if (/not recognized|command not found/i.test(m)) return { ok: false, code: "no_claude", message: m };
  return { ok: false, code: "claude", message: m };
}

/* ---------- 依頼1件 ---------- */
function checkJob(j) {
  if (!j || typeof j !== "object") throw new Error("依頼の形が正しくありません");
  if (j.type === "ping") return { type: "ping" };
  if (j.type !== "run" || typeof j.prompt !== "string" || !j.prompt || j.prompt.length > 400000) throw new Error("依頼の形が正しくありません");
  return { type: "run", prompt: j.prompt, model: MODELS.includes(j.model) ? j.model : "sonnet", effort: EFFORTS.includes(j.effort) ? j.effort : "medium" };
}
async function handle(branch, by, onChild = () => {}) {
  let job;
  try { job = checkJob(await readJob(branch)); }
  catch (e) {
    if (e.status === 404) throw new Gone();
    if (e.status) throw e;
    await putJson(branch, "result.json", { ok: false, code: "bad_job", message: e.message });
    return "依頼を読めませんでした";
  }
  if (job.type === "ping") { await putJson(branch, "result.json", { ok: true, pong: true, by }); return "接続確認に応答しました"; }
  if (by === "github" && !process.env.CLAUDE_CODE_OAUTH_TOKEN) {
    await putJson(branch, "result.json", { ok: false, code: "no_secret", message: "CLAUDE_CODE_OAUTH_TOKEN が登録されていません" });
    return "CLAUDE_CODE_OAUTH_TOKEN が登録されていません";
  }
  await putJson(branch, "status.json", { state: "running", by });
  const t0 = Date.now();
  const r = await runClaude(job, onChild);
  const sec = Math.round((Date.now() - t0) / 1000);
  for (let i = 0; ; i++) {   // 結果を返すところだけは、通信が切れても粘る
    try { await putJson(branch, "result.json", { ...r, by, sec }); break; }
    catch (e) { if (e instanceof Gone || i >= 4) throw e; await sleep(2000 * (i + 1)); }
  }
  return r.ok ? `完了（${job.model}・${sec}秒）` : `失敗：${r.message.slice(0, 160)}`;   // 原稿の中身は表示しない
}

/* ---------- GitHub Actions ---------- */
async function runOnce(branch) {
  repo = process.env.GITHUB_REPOSITORY; token = process.env.GITHUB_TOKEN;
  if (!repo || !token || !/^ai-gh\/[\w-]+$/.test(branch)) throw new Error("GitHub Actions から呼んでください");
  let child = null, cancelled = false;
  const watch = setInterval(async () => {   // アプリで中止されたら、Claude も止める
    if (!child || cancelled) return;
    if (!(await branchExists(branch).catch(() => true))) { cancelled = true; killTree(child); }
  }, 5000);
  try { console.log(await handle(branch, "github", (c) => { child = c; })); }
  catch (e) { if (!(e instanceof Gone)) throw e; console.log("アプリ側で中止されました"); }
  finally { clearInterval(watch); }
}

/* ---------- PC ---------- */
async function setup() {
  let c = {};
  try { c = JSON.parse(readFileSync(CONFIG, "utf8")); } catch {}
  if (process.argv.includes("--reset")) c = {};
  if (!c.repo || !c.token) {
    const rl = createInterface({ input: process.stdin, output: process.stdout });
    console.log("はじめての設定です。\n");
    const r = (await rl.question(`原稿のリポジトリ（そのまま Enter で ${DEFAULT_REPO}）: `)).trim() || DEFAULT_REPO;
    const t = (await rl.question("GitHub のトークン（アプリで使っているもの）を貼り付けて Enter: ")).trim();
    rl.close();
    c = { repo: r, token: t };
  }
  repo = c.repo; token = c.token;
  try { await gh("GET", ""); }
  catch (e) {
    if (!e.status) throw new Error("GitHub に接続できません。インターネット接続を確認してください");
    throw new Error(`GitHub に接続できません（${e.message}）。トークンを確かめ、「node ratpark-ai.mjs --reset」でやり直してください`);
  }
  writeFileSync(CONFIG, JSON.stringify(c), { mode: 0o600 });
  try { chmodSync(CONFIG, 0o600); } catch {}
}
function checkClaude() {
  return new Promise((resolve) => {
    const c = startClaude(["--version"], { stdio: ["ignore", "pipe", "ignore"], windowsHide: true });
    let v = ""; c.stdout.on("data", (d) => { v += d; });
    c.on("error", () => resolve("")); c.on("close", (code) => resolve(code === 0 ? v.trim() : ""));
  });
}
async function watchPc() {
  const v = await checkClaude();
  if (!v) throw new Error("Claude Code が見つかりません。インストールしてから、もう一度起動してください");
  await setup();
  console.log(`\nRatPark AI係を起動しました（${repo} / Claude Code ${v}）`);
  console.log("執筆中は、この画面を開いたままにしてください。PC がスリープすると止まります。");
  console.log("終わるときは、この画面を閉じるか Ctrl + C を押してください。\n");
  const active = new Map(), seen = new Set();
  let etag = "", refs = [], failing = false;
  for (;;) {
    try {
      const r = await gh("GET", `/git/matching-refs/heads/${PREFIX}`, null, etag ? { "If-None-Match": etag } : {});
      if (r.status !== 304) { refs = r.data; etag = r.etag || ""; }
      if (failing) { failing = false; log("GitHub につながりました"); }
      const names = new Set(refs.map((x) => x.ref.slice("refs/heads/".length)));
      for (const [b, a] of active) if (!names.has(b) && a.child && !a.stopped) { a.stopped = true; killTree(a.child); }
      for (const b of seen) if (!names.has(b) && !active.has(b)) seen.delete(b);
      for (const x of refs) {
        const b = x.ref.slice("refs/heads/".length);
        if (seen.has(b) || active.size >= MAX_PARALLEL) continue;
        seen.add(b);
        const { data: c } = await gh("GET", `/git/commits/${x.object.sha}`);
        if (lastServerTime - Date.parse(c.committer.date) > STALE_MS) continue;
        const a = { child: null, stopped: false };
        active.set(b, a);
        handle(b, "pc", (ch) => { a.child = ch; log("依頼を処理しています…"); })
          .then((m) => log(m), (e) => log(e instanceof Gone ? "アプリ側で中止されました" : `エラー：${e.message}`))
          .finally(() => active.delete(b));
      }
    } catch (e) {
      if (e.status === 401) throw new Error("GitHub のトークンが無効です。「node ratpark-ai.mjs --reset」で入れ直してください");
      if (!failing) { failing = true; log(`GitHub につながりません。つながるまで待ちます（${e.message}）`); }
      await sleep(10000);
    }
    await sleep(POLL_MS);
  }
}

const i = process.argv.indexOf("--job");
(i > 0 ? runOnce(process.argv[i + 1] || "") : watchPc()).then(
  () => process.exit(0),
  (e) => { console.error("\n" + e.message); process.exit(1); },
);
