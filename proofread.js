/* Rat Park script.md 校正チェッカー（ブラウザ版）
 *
 * 原稿リポジトリの .claude/skills/ratpark-proofread/scripts/proofread.py を移植したもの。
 * シナリオシート用GAS（GAS-Custom-Tools）の
 *   1. md取り込み（CreateNewSheet.js）
 *   2. Text改行整形（FormatScenarioText.js）
 *   3. 自動校正（ScenarioSheetValidator.js）
 * と ratpark-scriptgen の表記ルール（警告）を再現する。判定を変えるときは proofread.py と揃えること。
 *
 * 使い方: RatParkProofread.check(mdText) → { blocks, issues, cells, stageNotes }
 */
(function (global) {
  "use strict";

  /* ===== FormatScenarioText.js の移植 ===== */
  const MAX_LINE = 19;
  const SHORT_REMAINDER = 3;
  const DASH_CHARS = new Set([..."―ー－-—–"]);
  const ELLIPSIS = "…";

  const isHalfWidth = (ch) => { const c = ch.codePointAt(0); return c <= 0x7f || (c >= 0xff61 && c <= 0xff9f); };
  const charCount = (ch) => (isHalfWidth(ch) ? 0.5 : 1);
  const stringCount = (t) => { let n = 0; for (const ch of t) n += charCount(ch); return n; };
  const visibleCount = (t) => stringCount(t.replace(/<[^>]*>/g, ""));

  const PAIRED_TAG = /<(ruby|em)=([^>]+)>([\s\S]*?)<\/\1>/y;

  function tokenize(text) {
    const chars = [...text];
    const s = chars.join("");
    const tokens = [];
    // コードポイント単位で進めつつ、正規表現は UTF-16 の位置で使う
    let i = 0; // UTF-16 index
    while (i < s.length) {
      PAIRED_TAG.lastIndex = i;
      const m = PAIRED_TAG.exec(s);
      if (m) { tokens.push({ text: m[0], count: visibleCount(m[3]), type: m[1] }); i = PAIRED_TAG.lastIndex; continue; }
      const ch = String.fromCodePoint(s.codePointAt(i));
      if (ch === "<") {
        const end = s.indexOf(">", i + 1);
        if (end !== -1) { tokens.push({ text: s.slice(i, end + 1), count: 0, type: "tag" }); i = end + 1; continue; }
      }
      let done = false;
      for (const [kind, pred] of [["ellipsis", (c) => c === ELLIPSIS], ["dash", (c) => DASH_CHARS.has(c)], ["char", (c) => c === "！" || c === "？"]]) {
        if (pred(ch)) {
          let end = i + ch.length;
          while (end < s.length) {
            const c2 = String.fromCodePoint(s.codePointAt(end));
            if (!pred(c2)) break;
            end += c2.length;
          }
          const t = s.slice(i, end);
          tokens.push({ text: t, count: stringCount(t), type: kind });
          i = end; done = true; break;
        }
      }
      if (done) continue;
      tokens.push({ text: ch, count: charCount(ch), type: "char" });
      i += ch.length;
    }
    return tokens;
  }

  const isSentenceBreak = (t) => t.type === "char" && (t.text === "。" || /^[！？]+$/.test(t.text));
  const isExclOrQ = (t) => t != null && t.type === "char" && /^[！？]+$/.test(t.text);
  const isNoWrapHead = (t) => t.type === "ellipsis" || t.type === "dash" || (t.type === "char" && t.text === "、") || isSentenceBreak(t);
  const endsWithNoWrapTail = (text) => {
    if (!text) return false;
    const ch = [...text].pop();
    return ch === "、" || ch === ELLIPSIS || DASH_CHARS.has(ch);
  };
  const canCommit = (n) => n > SHORT_REMAINDER;
  const canWrapBefore = (cur, t) => !isNoWrapHead(t) && !endsWithNoWrapTail(cur);
  const joinT = (ts) => ts.map((t) => t.text).join("");
  const sumT = (ts) => ts.reduce((a, t) => a + t.count, 0);

  function carryTrailing(tokens) {
    const carried = [];
    let cc = 0;
    while (tokens.length) {
      const t = tokens.pop();
      carried.unshift(t);
      cc += t.count;
      if (cc > 0 && !endsWithNoWrapTail(joinT(tokens))) break;
    }
    return carried;
  }

  function wrap(text, max = MAX_LINE) {
    const tokens = tokenize(text);
    const result = [];
    let cur = "", curN = 0, curT = [], idx = 0;
    while (idx < tokens.length) {
      const t = tokens[idx];
      if (cur !== "" && curN + t.count > max && canWrapBefore(cur, t)) {
        if (canCommit(curN)) { result.push(cur); cur = ""; curN = 0; curT = []; }
        else { cur += t.text; curN += t.count; curT.push(t); idx++; }
        continue;
      }
      if (cur !== "" && curN + t.count > max) {
        const carried = carryTrailing(curT);
        const line = joinT(curT), lineN = sumT(curT);
        if (line !== "" && canCommit(lineN)) {
          result.push(line);
          curT = carried; cur = joinT(curT); curN = sumT(curT);
        } else {
          curT = curT.concat(carried);
          cur = joinT(curT) + t.text; curN = sumT(curT) + t.count;
          curT.push(t); idx++;
        }
        continue;
      }
      cur += t.text; curN += t.count; curT.push(t); idx++;
      const next = idx < tokens.length ? tokens[idx] : null;
      if (isSentenceBreak(t) && !(isExclOrQ(t) && isExclOrQ(next)) && canCommit(curN) && sumT(tokens.slice(idx)) > SHORT_REMAINDER) {
        result.push(cur); cur = ""; curN = 0; curT = [];
      }
    }
    if (cur !== "") result.push(cur);
    return result;
  }

  const normalizeLB = (t) => t.replace(/\r\n/g, "\n").replace(/\r/g, "\n");
  function formatCell(text) {
    const merged = normalizeLB(text).replace(/\n/g, "");
    return merged === "" ? "" : wrap(merged).join("\n");
  }

  /* ===== CreateNewSheet.js の移植（md → 行データ） ===== */
  const MIND_LOG_SPEAKER = "梶山徹平【心の声】";
  const STAGE_NOTE_SPEAKER = "//演出メモ";
  const SPEAKER_RE = /^(.+?)：\s*(.*)$/s;
  const halfDigits = (t) => t.replace(/[０-９]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
  // Python の str.strip() と同じく、Unicode の空白を両端から除く
  const PY_WS = "\\t\\n\\v\\f\\r\\u001c-\\u001f \\u0085\\u00a0\\u1680\\u2000-\\u200a\\u2028\\u2029\\u202f\\u205f\\u3000";
  const PY_STRIP = new RegExp(`^[${PY_WS}]+|[${PY_WS}]+$`, "g");
  const pyStrip = (t) => t.replace(PY_STRIP, "");

  function parseMd(md) {
    const blocks = [], orphans = [];
    let current = null;
    normalizeLB(halfDigits(md)).split("\n").forEach((raw, i) => {
      const no = i + 1;
      const line = pyStrip(raw);
      if (!line) return;
      const m = line.match(SPEAKER_RE);
      if (m) {
        current = { speaker: pyStrip(m[1]), start: no, lines: [] };
        blocks.push(current);
        const first = pyStrip(m[2]);
        if (first) current.lines.push([no, first]);
      } else if (current) current.lines.push([no, line]);
      else orphans.push([no, line]);
    });
    return { blocks, orphans };
  }

  /* ===== ScenarioSheetValidator.js の移植 ===== */
  const visualLength = (line) => { let n = 0; for (const ch of line.replace(/<[^>]+>/g, "")) n += /^[ -~]$/.test(ch) ? 0.5 : 1; return n; };
  const fmtNum = (n) => (Number.isInteger(n) ? String(n) : String(n));
  const isLongRuby = (m) => !!m && [...m[2]].length >= 4 && [...m[1]].length >= [...m[2]].length + 5;
  function hasLongRubyAtEdge(lines) {
    for (const l of lines) {
      const s = pyStrip(l);
      if (isLongRuby(s.match(/^<ruby=([^>]+)>([^<]+)<\/ruby>/))) return true;
      if (isLongRuby(s.match(/<ruby=([^>]+)>([^<]+)<\/ruby>$/))) return true;
    }
    return false;
  }
  function validateCell(text, arg1) {
    text = pyStrip(text);
    if (!text) return [];
    const lines = text.split("\n").map((l) => l.replace(/^ /, ""));
    const cleaned = lines.join("\n");
    const errors = [];
    if (lines.length >= 7) errors.push(["E1", `文章が7行以上です（現在の行数: ${lines.length}）`]);
    const long = lines.filter((l) => visualLength(l) >= 20);
    if (long.length) errors.push(["E2", "1行あたり20文字以上の行があります（" + long.map((l) => fmtNum(visualLength(l)) + "文字").join("、") + "）"]);
    if (!/[。！？―]$/.test(cleaned)) errors.push(["E3", "文末が適切な句点で終わっていません"]);
    if (!arg1 || arg1.toLowerCase() === "nan") errors.push(["E4", "台詞があるのにArg1が空欄です"]);
    if (/[()（）]/.test(cleaned)) errors.push(["E5", "括弧が含まれています"]);
    if (/[:：]/.test(cleaned)) errors.push(["E6", "コロンが含まれています"]);
    if (hasLongRubyAtEdge(lines)) errors.push(["E7", "行頭または行末に長いルビがあります"]);
    return errors;
  }

  /* ===== ratpark-scriptgen の表記ルール（警告） ===== */
  const HEADING_LIKE = /^[#＃*＊▶]|選択肢/;
  const HEADING_LIKE_START = /^(?:[#＃*＊▶]|選択肢)/;
  const cut = (t, n) => [...t].slice(0, n).join("");

  function styleWarnings(b) {
    const w = [];
    if (HEADING_LIKE.test(b.speaker)) w.push([b.start, "W1", `「${b.speaker}」が話者として取り込まれます（見出し・選択肢の行に全角コロンがある）`]);
    else if ([...b.speaker].length > 15) w.push([b.start, "W1", `話者名が長すぎます。台詞中の全角コロンが話者行と誤認されていないか確認してください（${cut(b.speaker, 15)}…）`]);
    if (b.lines.length && b.lines[0][0] === b.start && b.lines[0][1].startsWith("【")) {
      const suf = b.lines[0][1].match(/^【[^】]*】/);
      if (suf) w.push([b.start, "W8", `「${suf[0]}」が台詞として取り込まれます。話者名は「${b.speaker}${suf[0]}：」と書く`]);
    }
    let prev = b.start;
    for (const [no, line] of b.lines) {
      if (no > prev + 1 && !HEADING_LIKE_START.test(line)) w.push([no, "W13", `空行の後に話者行がないため、直前の「${b.speaker}」の台詞に連結されます。話者名の「：」抜けの可能性があります: ${cut(line, 20)}`]);
      prev = no;
    }
    for (const [no, line] of b.lines) {
      const body = line.replace(/<[^>]*>/g, "");
      if (b.speaker !== STAGE_NOTE_SPEAKER && /^[（(][^（()）]+[）)]$/.test(body)) w.push([no, "W10", `ト書きの可能性があります。「${STAGE_NOTE_SPEAKER}：」のブロックに分ける: ${cut(body, 20)}`]);
      if (/ +[。、！？」』）]/.test(body)) w.push([no, "W9", "句読点の直前に半角スペースがあります"]);
      if (HEADING_LIKE_START.test(line)) { w.push([no, "W2", `見出し・選択肢行が直前の台詞「${b.speaker}」に連結されます: ${cut(line, 20)}`]); continue; }
      const syms = [...new Set(body.replace(/(?<=\d)\.(?=\d)/g, "").match(/[!-/:-@[-`{-~]/g) || [])].filter((c) => c !== '"').sort();
      if (syms.length) w.push([no, "W3", "半角記号があります（全角にする）: " + syms.join(" ")]);
      if (body.includes('"')) w.push([no, "W4", "半角ダブルクォートは自動タグ付けで傍点 <em=・> に変換されます"]);
      if ((body.match(/…+/g) || []).some((r) => r.length % 2) || /・・|\.\.|‥/.test(body)) w.push([no, "W5", "三点リーダは「……」（2つ1組）で書く"]);
    }
    return w;
  }

  function check(md) {
    const { blocks, orphans } = parseMd(md);
    const issues = [], cells = [], stageNotes = [];
    for (const [no, line] of orphans) issues.push({ line: no, speaker: "", level: "WARN", rule: "W6", message: `最初の話者行より前の行は取り込まれません: ${cut(line, 20)}` });
    for (const b of blocks) {
      if (!b.lines.length) { issues.push({ line: b.start, speaker: b.speaker, level: "WARN", rule: "W7", message: "台詞が空のブロックは取り込まれません" }); continue; }
      const arg1 = b.speaker === MIND_LOG_SPEAKER ? "梶山徹平" : b.speaker;
      const cell = formatCell(b.lines.map((l) => l[1]).join("\n"));
      cells.push({ line: b.start, speaker: b.speaker, text: cell });
      if (b.speaker === STAGE_NOTE_SPEAKER) stageNotes.push({ line: b.start, text: cell.replace(/\n/g, "") });
      for (const [rule, message] of validateCell(cell, arg1)) issues.push({ line: b.start, speaker: b.speaker, level: "ERROR", rule, message, cell });
      for (const [no, rule, message] of styleWarnings(b)) issues.push({ line: no, speaker: b.speaker, level: "WARN", rule, message });
    }
    issues.sort((a, b) => a.line - b.line || (a.rule < b.rule ? -1 : a.rule > b.rule ? 1 : 0));
    return { blocks: blocks.length, issues, cells, stageNotes };
  }

  global.RatParkProofread = { check, formatCell };
})(typeof window !== "undefined" ? window : globalThis);
