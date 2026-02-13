// @ts-nocheck
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import crypto from "node:crypto";
import { execFile } from "node:child_process";
import { promisify } from "node:util";

const DEFAULT_SESSIONS_DIR = "~/.openclaw/agents/main/sessions";
const DEFAULT_SUMMARY_ROOT = "~/clawd/memory/sessions";
const DEFAULT_ARCHIVE_ROOT = "~/clawd/memory/sessions-archive";
const DEFAULT_STATE_PATH = "~/.openclaw/memory/soul-mirror-scribe.state.json";
const DEFAULT_RULES_PATH = "~/clawd/memory/state/session_tag_rules.json";
const DEFAULT_OVERRIDES_PATH = "~/clawd/memory/state/session_tag_overrides.json";
const DEFAULT_TAG_REASON_LEDGER_PATH = "~/clawd/memory/state/tag_reason_ledger.jsonl";
const DEFAULT_TIMEZONE = "Asia/Shanghai";
const DEFAULT_SUMMARY_AGENT = "shadow";
const DEFAULT_QMD_BIN = "qmd";
const DEFAULT_QMD_COLLECTION = "memory-sessions";
const DEFAULT_WISDOM_COLLECTION = "memory-synthesis";
const DEFAULT_THOUGHT_ARCHIVE_ROOT = "~/clawd/memory/thought-archive";
const DEFAULT_POLL_MS = 5000;
const DEFAULT_MAX_TEXT_LEN = 420;
const DEFAULT_MAX_LINES_PER_CHUNK = 80;
const LOCK_STALE_MS = 10 * 60 * 1000;
const IMPORTANCE_LEVELS = ["low", "medium", "high"];

const BUILTIN_TAG_RULES = {
  version: 1,
  updatedAt: null,
  rules: [
    { id: "decision", enabled: true, priority: 90, match: { keywords: ["决定", "方案", "拍板", "采用", "改成", "我们就"] }, tags: ["decision", "important_fact"], importanceDelta: 2 },
    { id: "correction", enabled: true, priority: 100, match: { keywords: ["更正", "不对", "修正", "改一下", "应该是", "实际上"] }, tags: ["correction", "important_fact"], importanceDelta: 3 },
    { id: "todo", enabled: true, priority: 85, match: { keywords: ["TODO", "待办", "下一步", "要做", "需要做", "稍后做"] }, tags: ["todo"], importanceDelta: 2 },
    { id: "risk", enabled: true, priority: 95, match: { keywords: ["报错", "错误", "失败", "风险", "崩溃", "卡住", "无法"] }, tags: ["risk"], importanceDelta: 2 },
    { id: "preference", enabled: true, priority: 75, match: { keywords: ["我喜欢", "偏好", "默认", "习惯", "不要", "只要"] }, tags: ["preference", "important_fact"], importanceDelta: 1 },
  ],
};

function resolveUserPath(input) {
  if (!input) return input;
  if (input.startsWith("~")) return path.join(os.homedir(), input.slice(1));
  return path.resolve(input);
}

function nowIso() {
  return new Date().toISOString();
}

function safeDate(value) {
  const d = new Date(value);
  return Number.isNaN(d.valueOf()) ? new Date() : d;
}

function formatLocalDateTime(value, timezone) {
  const d = safeDate(value);
  const fmt = new Intl.DateTimeFormat("sv-SE", {
    timeZone: timezone,
    hour12: false,
    year: "numeric",
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    second: "2-digit",
  });
  // sv-SE => YYYY-MM-DD HH:mm:ss
  return fmt.format(d);
}

function formatLocalHms(value, timezone) {
  const text = formatLocalDateTime(value, timezone);
  return text.slice(11, 19);
}

function safeJsonParse(line) {
  try {
    return JSON.parse(line);
  } catch {
    return null;
  }
}

function asIsoTime(value) {
  if (typeof value === "number") {
    const d = new Date(value);
    return Number.isNaN(d.valueOf()) ? null : d.toISOString();
  }
  if (typeof value === "string") {
    const d = new Date(value);
    return Number.isNaN(d.valueOf()) ? null : d.toISOString();
  }
  return null;
}

function normalizeText(value) {
  if (typeof value !== "string") return "";
  return value.replace(/\r/g, "").replace(/\s*\n+\s*/g, " ").replace(/\s+/g, " ").trim();
}

function normalizeKeywordList(list) {
  if (!Array.isArray(list)) return [];
  return list
    .map((x) => (typeof x === "string" ? x.trim().toLowerCase() : ""))
    .filter(Boolean);
}

function normalizeRegexList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (typeof item !== "string" || !item.trim()) continue;
    try {
      out.push(new RegExp(item, "i"));
    } catch {}
  }
  return out;
}

function normalizeRule(rule) {
  if (!rule || typeof rule !== "object") return null;
  const id = typeof rule.id === "string" && rule.id.trim() ? rule.id.trim() : null;
  if (!id) return null;
  const enabled = rule.enabled !== false;
  const priority = Number.isFinite(Number(rule.priority)) ? Number(rule.priority) : 0;
  const match = rule.match && typeof rule.match === "object" ? rule.match : {};
  const scope = rule.scope && typeof rule.scope === "object" ? rule.scope : {};
  return {
    id,
    enabled,
    priority,
    keywords: normalizeKeywordList(match.keywords),
    regexes: normalizeRegexList(match.regex),
    scopeRoles: normalizeKeywordList(scope.roles),
    scopeTools: normalizeKeywordList(scope.tools),
    tags: normalizeKeywordList(rule.tags),
    importanceDelta: Number.isFinite(Number(rule.importanceDelta)) ? Number(rule.importanceDelta) : 0,
  };
}

async function loadTagRules(rulesPath, logger) {
  let data = BUILTIN_TAG_RULES;
  try {
    const raw = await fsp.readFile(rulesPath, "utf-8");
    const parsed = JSON.parse(raw);
    if (parsed && typeof parsed === "object") data = parsed;
  } catch {}
  const rulesRaw = Array.isArray(data.rules) ? data.rules : [];
  const rules = rulesRaw
    .map(normalizeRule)
    .filter((x) => x && x.enabled)
    .sort((a, b) => b.priority - a.priority);
  logger?.debug?.(`[soul-mirror] loaded tag rules: ${rules.length}`);
  return {
    version: data.version ?? BUILTIN_TAG_RULES.version,
    rules,
  };
}

function importanceByScore(score) {
  if (score >= 3) return "high";
  if (score >= 1) return "medium";
  return "low";
}

function evalTagInfo(rec, tagRules) {
  const text = normalizeText(rec.content || "").toLowerCase();
  const role = String(rec.role || "").toLowerCase();
  const toolName = String(rec.toolName || "").toLowerCase();
  const matchedRuleIds = [];
  const tagsSet = new Set();
  let score = rec.isError ? 1 : 0;

  for (const rule of tagRules.rules || []) {
    if (rule.scopeRoles.length && !rule.scopeRoles.includes(role)) continue;
    if (rule.scopeTools.length && !rule.scopeTools.includes(toolName)) continue;

    let matched = false;
    if (rule.keywords.length) {
      matched = rule.keywords.some((kw) => text.includes(kw));
    }
    if (!matched && rule.regexes.length) {
      matched = rule.regexes.some((re) => re.test(text));
    }
    if (!matched) continue;
    matchedRuleIds.push(rule.id);
    for (const tag of rule.tags) tagsSet.add(tag);
    score += rule.importanceDelta;
  }

  if (rec.isError) tagsSet.add("risk");
  const tags = [...tagsSet];
  const importanceRaw = importanceByScore(score);
  return { tags, importanceRaw, matchedRuleIds, score };
}

function topTags(records, maxCount = 6) {
  const counter = new Map();
  for (const rec of records) {
    for (const tag of rec._tagInfo?.tags || []) {
      counter.set(tag, (counter.get(tag) || 0) + 1);
    }
  }
  return [...counter.entries()]
    .sort((a, b) => b[1] - a[1])
    .slice(0, maxCount)
    .map(([tag]) => tag);
}

function highestImportance(records) {
  let maxLevel = 0;
  for (const rec of records) {
    const idx = IMPORTANCE_LEVELS.indexOf(rec._tagInfo?.importanceRaw || "low");
    if (idx > maxLevel) maxLevel = idx;
  }
  return IMPORTANCE_LEVELS[maxLevel] || "low";
}

function collectTextFromContent(content, maxTextLen) {
  if (!content) return "";
  if (typeof content === "string") return normalizeText(content).slice(0, maxTextLen);

  const parts = [];
  const images = [];

  if (Array.isArray(content)) {
    for (const block of content) {
      if (!block || typeof block !== "object") continue;
      const type = block.type || "unknown";
      if (type === "text" && typeof block.text === "string") {
        const t = normalizeText(block.text);
        if (t) parts.push(t);
        continue;
      }
      if (type.includes("image") || block.image || block.file || block.url) {
        const imageName = block.fileName || block.file || block.path || block.url || "(image)";
        const prompt = normalizeText(block.prompt || block.alt || block.caption || "");
        images.push(prompt ? `${imageName} | prompt: ${prompt}` : String(imageName));
        continue;
      }
      if (typeof block.value === "string") {
        const t = normalizeText(block.value);
        if (t) parts.push(t);
      }
    }
  } else if (typeof content === "object") {
    if (typeof content.text === "string") parts.push(normalizeText(content.text));
  }

  let joined = parts.filter(Boolean).join(" ").trim();
  if (joined.length > maxTextLen) joined = `${joined.slice(0, maxTextLen)} ...`;

  if (images.length > 0) {
    joined = joined ? `${joined} [images: ${images.join("; ")}]` : `[images: ${images.join("; ")}]`;
  }
  return joined;
}

function normalizeRecord(obj) {
  if (!obj || typeof obj !== "object") return null;

  let base = obj;
  let outerType = obj.type || null;
  if (obj.type === "message" && obj.message && typeof obj.message === "object") {
    base = obj.message;
  }

  const role = base.role || obj.role || outerType || "unknown";
  const ts = asIsoTime(base.timestamp ?? obj.timestamp) || nowIso();
  const id = base.id || obj.id || null;
  const content = collectTextFromContent(base.content ?? obj.content, DEFAULT_MAX_TEXT_LEN);
  const toolName = base.toolName || null;
  const isError = base.isError === true || obj.isError === true;

  return {
    role,
    ts,
    id,
    toolName,
    isError,
    content,
    raw: obj,
  };
}

function ymdParts(iso, timezone) {
  const text = formatLocalDateTime(iso, timezone); // YYYY-MM-DD HH:mm:ss
  const yyyy = text.slice(0, 4);
  const mm = text.slice(5, 7);
  const dd = text.slice(8, 10);
  const yy = yyyy.slice(-2);
  return { yyyy, mm, dd, yy };
}

function sessionIdFromRel(relPath) {
  return path.basename(relPath, ".jsonl");
}

function toOutputPaths(summaryRoot, archiveRoot, relPath, firstIso, partIndex, timezone) {
  const sid = sessionIdFromRel(relPath);
  const d = ymdParts(firstIso || nowIso(), timezone);
  const monthDir = `${d.yyyy}-${d.mm}`;
  const dayDir = `${d.yyyy}-${d.mm}-${d.dd}`;
  const partTag = `-p${String(partIndex).padStart(4, "0")}`;
  const fileName = `${d.yy}-${d.mm}-${d.dd}-${sid}${partTag}.md`;

  return {
    sessionId: sid,
    partIndex,
    summaryPath: path.join(summaryRoot, monthDir, dayDir, fileName),
    archivePath: path.join(archiveRoot, monthDir, dayDir, fileName),
  };
}

async function ensureDirForFile(filePath) {
  await fsp.mkdir(path.dirname(filePath), { recursive: true });
}

async function walkFiles(dir) {
  const out = [];
  const stack = [dir];
  while (stack.length) {
    const current = stack.pop();
    let ents = [];
    try {
      ents = await fsp.readdir(current, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of ents) {
      const abs = path.join(current, ent.name);
      if (ent.isDirectory()) {
        stack.push(abs);
      } else if (ent.isFile()) {
        out.push(abs);
      }
    }
  }
  return out;
}

function hashParts(parts) {
  const h = crypto.createHash("sha1");
  for (const part of parts) h.update(String(part ?? ""));
  return h.digest("hex");
}

function hashLine(line) {
  return hashParts([line.trim()]);
}

function parseLineSpec(spec) {
  const out = new Set();
  const text = String(spec || "").trim();
  if (!text) return out;
  const parts = text.split(",");
  for (const p of parts) {
    const token = p.trim();
    if (!token) continue;
    if (token.includes("-")) {
      const [aRaw, bRaw] = token.split("-", 2);
      const a = Number(aRaw);
      const b = Number(bRaw);
      if (!Number.isFinite(a) || !Number.isFinite(b)) continue;
      const lo = Math.max(1, Math.min(a, b));
      const hi = Math.max(a, b);
      for (let i = lo; i <= hi; i += 1) out.add(i);
    } else {
      const n = Number(token);
      if (Number.isFinite(n) && n >= 1) out.add(n);
    }
  }
  return out;
}

function parseTags(input, fallback = ["manual_pick", "important_fact"]) {
  if (!input || typeof input !== "string") return fallback;
  const tags = input
    .split(",")
    .map((x) => x.trim().toLowerCase())
    .filter(Boolean);
  return tags.length ? [...new Set(tags)] : fallback;
}

async function readTail(filePath, maxBytes = 65536) {
  try {
    const stat = await fsp.stat(filePath);
    const size = stat.size;
    if (size <= 0) return "";
    const start = Math.max(0, size - maxBytes);
    const fh = await fsp.open(filePath, "r");
    try {
      const len = size - start;
      const buf = Buffer.alloc(len);
      await fh.read(buf, 0, len, start);
      return buf.toString("utf-8");
    } finally {
      await fh.close();
    }
  } catch {
    return "";
  }
}

function buildPartMarker(relPath, partIndex, batchHash, nextOffset, recordCount) {
  return `<!-- soul-mirror: file=${relPath} part=${partIndex} offset=${nextOffset} count=${recordCount} hash=${batchHash} -->`;
}

async function appendIfMissingMarker(filePath, marker, payload) {
  const tail = await readTail(filePath);
  if (tail.includes(marker)) return { appended: false };
  await fsp.appendFile(filePath, `${payload}\n${marker}\n`, "utf-8");
  return { appended: true };
}

function summaryLine(rec, timezone) {
  const ts = formatLocalHms(rec.ts, timezone);
  const role = rec.role || "unknown";
  const body = rec.content || "(empty)";
  const tags = rec._tagInfo?.tags?.length ? rec._tagInfo.tags.join(",") : "none";
  const imp = rec._tagInfo?.importanceRaw || "low";
  const reason = rec._tagInfo?.manualReasons?.[0] ? ` [WHY:${String(rec._tagInfo.manualReasons[0]).slice(0, 60)}]` : "";
  if (rec.toolName) return `- [TAGS:${tags}] [IMP:${imp}]${reason} [${ts}] ${role}/${rec.toolName}: ${body}`;
  return `- [TAGS:${tags}] [IMP:${imp}]${reason} [${ts}] ${role}: ${body}`;
}

function archiveBlock(rec, timezone) {
  const ts = `${formatLocalDateTime(rec.ts, timezone)} (${timezone})`;
  const tags = rec._tagInfo?.tags?.length ? rec._tagInfo.tags.join(",") : "none";
  const imp = rec._tagInfo?.importanceRaw || "low";
  const hdr = `### ${ts} | ${rec.role}${rec.toolName ? `/${rec.toolName}` : ""}${rec.isError ? " | ERROR" : ""} | TAGS=${tags} | IMP=${imp}`;
  const body = rec.content ? `${rec.content}\n` : "(empty)\n";
  const raw = JSON.stringify(rec.raw, null, 2);
  return `${hdr}\n\n${body}\n<details>\n<summary>raw json</summary>\n\n\`\`\`json\n${raw}\n\`\`\`\n\n</details>\n`;
}

function buildFrontMatter(opts) {
  return [
    "---",
    `session_id: ${opts.sessionId}`,
    `source_file: ${opts.relPath}`,
    `mode: ${opts.mode}`,
    `importance: ${opts.importance || "normal"}`,
    `importance_raw: ${opts.importanceRaw || "low"}`,
    `tags_top: ${(opts.tagsTop || []).join(",")}`,
    `rules_version: ${opts.rulesVersion ?? 1}`,
    `timezone: ${opts.timezone}`,
    `updated_at: ${opts.updatedAt}`,
    `line_count: ${opts.lineCount}`,
    `first_timestamp: ${opts.firstTs || ""}`,
    `last_timestamp: ${opts.lastTs || ""}`,
    "---",
    "",
  ].join("\n");
}

function summaryHeader() {
  return [
    "# 会话摘要",
    "",
    "## 结构化摘要（检索优先）",
    "",
    "> 每次增量写入会先追加结构化摘要块，再追加逐行记录块。",
    "",
    "## 逐行片段",
    "",
  ].join("\n");
}

function archiveHeader() {
  return [
    "# 会话完整档案",
    "",
    "<!-- SUMMARY_START -->",
    "## 归档摘要",
    "",
    "- 尚未生成总结，可运行 `openclaw soul-mirror summarize <session-id>` 生成。",
    "",
    "<!-- SUMMARY_END -->",
    "",
    "## 逐条记录",
    "",
  ].join("\n");
}

function linePreview(rec, timezone, maxLen = 180) {
  const ts = formatLocalHms(rec.ts, timezone);
  const role = rec.role || "unknown";
  const tool = rec.toolName ? `/${rec.toolName}` : "";
  const text = (rec.content || "(empty)").slice(0, maxLen);
  return `- [${ts}] ${role}${tool}: ${text}`;
}

function selectByTag(records, tag, limit = 6) {
  const out = [];
  for (const rec of records) {
    if ((rec._tagInfo?.tags || []).includes(tag)) out.push(rec);
    if (out.length >= limit) break;
  }
  return out;
}

function selectHighImportance(records, limit = 8) {
  const out = [];
  for (const rec of records) {
    if ((rec._tagInfo?.importanceRaw || "low") === "high") out.push(rec);
    if (out.length >= limit) break;
  }
  return out;
}

function sectionBlock(title, key, records, timezone) {
  const head = `### [${key}] ${title}`;
  if (!records || records.length === 0) return `${head}\n\n- 无\n`;
  const lines = records.map((rec) => linePreview(rec, timezone)).join("\n");
  return `${head}\n\n${lines}\n`;
}

function structuredSummaryBlock(partRecords, timezone) {
  const high = selectHighImportance(partRecords, 8);
  const decisions = selectByTag(partRecords, "decision", 6);
  const todos = selectByTag(partRecords, "todo", 6);
  const risks = selectByTag(partRecords, "risk", 6);
  const corrections = selectByTag(partRecords, "correction", 6);
  return [
    "## 增量摘要块",
    "",
    sectionBlock("高优先信息", "HIGHLIGHT", high, timezone),
    sectionBlock("关键决策", "DECISION", decisions, timezone),
    sectionBlock("待办推进", "TODO", todos, timezone),
    sectionBlock("风险与报错", "RISK", risks, timezone),
    sectionBlock("修正与更正", "CORRECTION", corrections, timezone),
  ].join("\n");
}

function chooseRecords(records, pred, limit = 6) {
  const out = [];
  for (const rec of records) {
    if (pred(rec)) out.push(rec);
    if (out.length >= limit) break;
  }
  return out;
}

function makeBulletList(records, timezone, fallback = "- 无") {
  if (!records || records.length === 0) return fallback;
  return records.map((rec) => linePreview(rec, timezone, 160)).join("\n");
}

function buildNarrativeSummary(partRecords, timezone, sessionId, partIndex, tone = "balanced") {
  const decisions = chooseRecords(partRecords, (r) => (r._tagInfo?.tags || []).includes("decision"), 5);
  const todos = chooseRecords(partRecords, (r) => (r._tagInfo?.tags || []).includes("todo"), 5);
  const risks = chooseRecords(partRecords, (r) => (r._tagInfo?.tags || []).includes("risk"), 5);
  const corrections = chooseRecords(partRecords, (r) => (r._tagInfo?.tags || []).includes("correction"), 5);
  const prefs = chooseRecords(partRecords, (r) => (r._tagInfo?.tags || []).includes("preference"), 5);
  const firstTs = partRecords[0]?.ts || nowIso();
  const lastTs = partRecords[partRecords.length - 1]?.ts || firstTs;
  const styleLine = tone === "warm"
    ? "语气：更温柔、更有陪伴感；保留事实准确。"
    : tone === "strict"
      ? "语气：客观、紧凑、工程导向。"
      : "语气：知性 + 情感平衡，优先事实与可行动项。";
  return [
    "<!-- SUMMARY_START -->",
    "## 归档摘要（可重写）",
    "",
    `- Session: \`${sessionId}\` / Part: \`${String(partIndex).padStart(4, "0")}\``,
    `- 时间范围: ${formatLocalDateTime(firstTs, timezone)} ~ ${formatLocalDateTime(lastTs, timezone)} (${timezone})`,
    `- ${styleLine}`,
    "",
    "### 一句话总览",
    "",
    `- 这段会话主要围绕「${sessionId}」展开，共计 ${partRecords.length} 条记录，重点覆盖决策推进、风险排查与后续行动闭环。`,
    "",
    "### 关键决策",
    "",
    makeBulletList(decisions, timezone),
    "",
    "### 待办推进",
    "",
    makeBulletList(todos, timezone),
    "",
    "### 风险与阻塞",
    "",
    makeBulletList(risks, timezone),
    "",
    "### 修正与澄清",
    "",
    makeBulletList(corrections, timezone),
    "",
    "### 偏好与长期记忆点",
    "",
    makeBulletList(prefs, timezone),
    "",
    "<!-- SUMMARY_END -->",
  ].join("\n");
}

function replaceSummaryBlock(markdown, summaryBlock) {
  const start = "<!-- SUMMARY_START -->";
  const end = "<!-- SUMMARY_END -->";
  const s = markdown.indexOf(start);
  const e = markdown.indexOf(end);
  if (s >= 0 && e > s) {
    const tail = markdown.slice(e + end.length);
    return `${markdown.slice(0, s)}${summaryBlock}${tail}`;
  }
  if (markdown.startsWith("---\n")) {
    const fmEnd = markdown.indexOf("\n---\n", 4);
    if (fmEnd > 0) {
      const insertPos = fmEnd + 5;
      return `${markdown.slice(0, insertPos)}\n${summaryBlock}\n\n${markdown.slice(insertPos)}`;
    }
  }
  return `${summaryBlock}\n\n${markdown}`;
}

function parseQmdUri(uri) {
  const m = String(uri || "").match(/^qmd:\/\/([^/]+)\/(.+)$/);
  if (!m) return null;
  return { collection: m[1], relPath: m[2] };
}

function parseCollectionAndRel(fileUri) {
  const parsed = parseQmdUri(fileUri);
  if (!parsed) return { collection: null, relPath: null };
  return { collection: parsed.collection, relPath: parsed.relPath };
}

async function runQmdJson(qmdBin, args) {
  const run = promisify(execFile);
  const { stdout } = await run(qmdBin, args, {
    timeout: 180_000,
    maxBuffer: 8 * 1024 * 1024,
  });
  const parsed = extractJsonFromStdout(stdout);
  if (!parsed) throw new Error(`qmd json parse failed: ${args.join(" ")}`);
  return parsed;
}

function filePartIndexFromRel(relPath) {
  const m = String(relPath || "").match(/-p(\d+)\.md$/);
  return m ? Number(m[1]) : null;
}

function buildNeighborRelPath(relPath, delta) {
  const idx = filePartIndexFromRel(relPath);
  if (idx == null) return null;
  const next = idx + delta;
  if (next < 0) return null;
  return relPath.replace(/-p\d+\.md$/, `-p${String(next).padStart(4, "0")}.md`);
}

async function readFrontMatterStatus(mdPath) {
  try {
    const text = await fsp.readFile(mdPath, "utf-8");
    if (!text.startsWith("---\n")) return null;
    const end = text.indexOf("\n---\n", 4);
    if (end < 0) return null;
    const fm = text.slice(4, end);
    const m = fm.match(/^status:\s*([a-zA-Z0-9_-]+)\s*$/m);
    return m ? m[1].toLowerCase() : null;
  } catch {
    return null;
  }
}

function parseDurationDays(input) {
  const m = String(input || "").trim().match(/^(\d+)\s*d$/i);
  if (!m) return null;
  const n = Number(m[1]);
  if (!Number.isFinite(n) || n <= 0) return null;
  return n;
}

function normalizeTopic(topic) {
  return String(topic || "")
    .trim()
    .replace(/\s+/g, "-")
    .replace(/[^a-zA-Z0-9_\-\u4e00-\u9fff]/g, "_")
    .slice(0, 80) || "untitled";
}

function localStamp(value, timezone) {
  const text = formatLocalDateTime(value, timezone); // YYYY-MM-DD HH:mm:ss
  return `${text.slice(0, 4)}${text.slice(5, 7)}${text.slice(8, 10)}-${text.slice(11, 13)}${text.slice(14, 16)}`;
}

function extractDateHints(snippet) {
  const out = [];
  const text = String(snippet || "");
  const iso = text.match(/\d{4}-\d{2}-\d{2}/g) || [];
  for (const d of iso) out.push(d);
  return out;
}

function parseLocalYmd(ymd) {
  const m = String(ymd || "").match(/^(\d{4})-(\d{2})-(\d{2})$/);
  if (!m) return null;
  return { y: Number(m[1]), m: Number(m[2]), d: Number(m[3]) };
}

function compareYmd(a, b) {
  if (a.y !== b.y) return a.y - b.y;
  if (a.m !== b.m) return a.m - b.m;
  return a.d - b.d;
}

function uniqueByFile(list) {
  const seen = new Set();
  const out = [];
  for (const item of list || []) {
    const key = item?.file || "";
    if (!key || seen.has(key)) continue;
    seen.add(key);
    out.push(item);
  }
  return out;
}

function thoughtFrontMatter(meta) {
  return [
    "---",
    `topic: ${meta.topic}`,
    `generated_at: ${meta.generatedAt}`,
    `status: ${meta.status}`,
    `expires_after: ${meta.expiresAfter}`,
    `data_horizon: ${meta.dataHorizon}`,
    `sessions_involved: ${meta.sessionsInvolved}`,
    `evidence_count: ${meta.evidenceCount}`,
    `generator: soul-mirror sync-thought`,
    "---",
    "",
  ].join("\n");
}

function buildThoughtMarkdown(meta, primary, related) {
  const block = (title, items) => {
    if (!items.length) return `## ${title}\n\n- 无\n`;
    const lines = [];
    for (const item of items) {
      lines.push(`- ${item.file} | score=${item.score ?? "n/a"}${item.reason ? ` | reason=${item.reason}` : ""}`);
      if (item.snippet) lines.push(`  ${String(item.snippet).replace(/\s+/g, " ").slice(0, 240)}`);
    }
    return `## ${title}\n\n${lines.join("\n")}\n`;
  };
  return [
    thoughtFrontMatter(meta),
    `# 主题联想归档：${meta.topic}`,
    "",
    "## 综合结论",
    "",
    `- 本次围绕「${meta.topic}」完成跨 session 联想，主命中 ${primary.length} 条，相关扩展 ${related.length} 条。`,
    "- 建议优先阅读“主命中”中的高分结果，再查看“相关扩展”补全上下文。",
    "",
    block("主命中（Primary）", primary),
    block("相关联想（Related）", related),
  ].join("\n");
}

function toneHint(tone) {
  if (tone === "warm") return "语气要温暖、有陪伴感，但保持事实准确和克制。";
  if (tone === "strict") return "语气要专业、简洁、工程化，避免抒情。";
  return "语气保持知性与温情平衡，优先事实、洞察与可执行项。";
}

function buildLlmSource(partRecords, timezone) {
  const lines = partRecords.slice(0, 60).map((rec) => {
    const ts = formatLocalHms(rec.ts, timezone);
    const role = rec.role || "unknown";
    const tags = rec._tagInfo?.tags?.join(",") || "none";
    const imp = rec._tagInfo?.importanceRaw || "low";
    const body = (rec.content || "(empty)").slice(0, 180);
    return `- [${ts}] (${role}) [${tags}] [${imp}] ${body}`;
  });
  return lines.join("\n");
}

function extractJsonFromStdout(stdout) {
  const text = String(stdout || "").trim();
  if (!text) return null;
  if (/^no results found\.?$/i.test(text)) return [];
  try {
    return JSON.parse(text);
  } catch {}
  // qmd may print hints/progress before JSON; parse from the last JSON opener.
  const starts = [];
  for (let i = text.lastIndexOf("{"); i >= 0; i = text.lastIndexOf("{", i - 1)) starts.push(i);
  for (let i = text.lastIndexOf("["); i >= 0; i = text.lastIndexOf("[", i - 1)) starts.push(i);
  starts.sort((a, b) => b - a);
  for (const i of starts) {
    const maybe = text.slice(i).trim();
    try {
      return JSON.parse(maybe);
    } catch {}
  }
  return null;
}

function parseSessionIdFromText(text) {
  const m = String(text || "").match(/^session_id:\s*([0-9a-f-]{36})\s*$/m);
  return m ? m[1] : null;
}

function parseSessionIdFromUri(uri) {
  const m = String(uri || "").match(/([0-9a-f-]{36})/);
  return m ? m[1] : null;
}

function mergeImportance(a, b) {
  const ai = IMPORTANCE_LEVELS.indexOf(a || "low");
  const bi = IMPORTANCE_LEVELS.indexOf(b || "low");
  return IMPORTANCE_LEVELS[Math.max(ai, bi, 0)] || "low";
}

function parseTagsImportanceFromText(text) {
  const content = String(text || "");
  const re = /\[TAGS:([^\]]+)\]\s*\[IMP:([^\]]+)\]/g;
  const tags = new Set();
  let imp = "low";
  for (let m = re.exec(content); m; m = re.exec(content)) {
    const tagList = String(m[1] || "none").split(",").map((x) => x.trim()).filter(Boolean);
    for (const tag of tagList) if (tag !== "none") tags.add(tag);
    imp = mergeImportance(imp, String(m[2] || "low").trim().toLowerCase());
  }
  return {
    tags: tags.size > 0 ? [...tags] : ["none"],
    importance: imp,
  };
}

function resolveLocalPathForUri(cfg, fileUri) {
  const parsed = parseQmdUri(fileUri);
  if (!parsed) return null;
  if (parsed.collection === cfg.qmdCollection) return path.join(cfg.summaryRoot, parsed.relPath);
  if (parsed.collection === cfg.wisdomCollection) return path.join(cfg.thoughtArchiveRoot, parsed.relPath);
  return null;
}

async function enrichSearchItem(cfg, item, cache, reasonsBySession) {
  const fileUri = String(item?.file || "");
  const localPath = resolveLocalPathForUri(cfg, fileUri);
  const cached = localPath ? cache.get(localPath) : null;
  if (cached) {
    const sid = cached.session_id || parseSessionIdFromUri(fileUri);
    const reasons = sid ? (reasonsBySession.get(sid) || []) : [];
    return { ...item, ...cached, reasons };
  }

  let text = "";
  if (localPath && fs.existsSync(localPath)) {
    try {
      text = await fsp.readFile(localPath, "utf-8");
    } catch {}
  }
  const parsed = parseTagsImportanceFromText(text);
  const meta = {
    session_id: parseSessionIdFromText(text) || parseSessionIdFromUri(fileUri),
    tags: parsed.tags,
    importance: parsed.importance,
  };
  const reasons = meta.session_id ? (reasonsBySession.get(meta.session_id) || []) : [];
  if (localPath) cache.set(localPath, meta);
  return { ...item, ...meta, reasons };
}

async function enrichSearchList(cfg, list, reasonsBySession) {
  const cache = new Map();
  const out = [];
  for (const item of list || []) out.push(await enrichSearchItem(cfg, item, cache, reasonsBySession));
  return out;
}

function getSessionHintFromEnv() {
  const candidates = [
    process.env.OPENCLAW_SESSION_ID,
    process.env.CLAWDBOT_SESSION_ID,
    process.env.OPENCLAW_SESSION_KEY,
    process.env.CLAWDBOT_SESSION_KEY,
  ].filter(Boolean);
  for (const raw of candidates) {
    const m = String(raw).match(/([0-9a-f-]{36})/);
    if (m) return m[1];
  }
  return null;
}

function previewReasons(reasons, limit = 2) {
  const list = Array.isArray(reasons) ? reasons : [];
  if (list.length === 0) return "";
  const head = list.slice(0, limit).map((x) => {
    const why = String(x?.reason || "").trim();
    const fact = String(x?.fact || "").trim();
    if (why && fact) return `${why} | fact=${fact}`;
    return why || fact || "";
  }).filter(Boolean);
  if (head.length === 0) return "";
  const more = list.length > head.length ? ` (+${list.length - head.length} more)` : "";
  return `${head.join(" ; ")}${more}`;
}

async function generateSummaryViaOpenClawAgent(params) {
  const {
    sessionId,
    partIndex,
    tone,
    timezone,
    partRecords,
    agentId,
  } = params;
  const run = promisify(execFile);
  const openclawBin = process.env.OPENCLAW_BIN || "openclaw";
  const prompt = [
    "你是一位知性、温情且专业的 AI 姐姐。",
    "请根据下面聊天片段，生成 3-5 句话的中文总结。",
    "要求：",
    "- 必须包含：关键决策、风险/阻塞、下一步建议",
    "- 不要虚构事实，不要输出工具细节噪声",
    `- ${toneHint(tone)}`,
    "",
    `会话ID: ${sessionId}`,
    `分片: ${String(partIndex).padStart(4, "0")}`,
    `时区: ${timezone}`,
    "",
    "语料：",
    buildLlmSource(partRecords, timezone),
  ].join("\n");

  const summarizeSession = `soul-mirror:summarize:${sessionId}:p${String(partIndex).padStart(4, "0")}`;
  const args = [
    "agent",
    "--local",
    "--json",
    "--agent",
    agentId || DEFAULT_SUMMARY_AGENT,
    "--session-id",
    summarizeSession,
    "--message",
    prompt,
  ];
  const { stdout } = await run(openclawBin, args, {
    timeout: 180_000,
    maxBuffer: 4 * 1024 * 1024,
  });
  const parsed = extractJsonFromStdout(stdout);
  const text = parsed?.payloads?.[0]?.text;
  if (!text || typeof text !== "string") {
    throw new Error("model summary output empty");
  }
  return text.trim();
}

function buildSummaryBlockFromLlm(partRecords, timezone, sessionId, partIndex, tone, llmSummary, agentId) {
  const firstTs = partRecords[0]?.ts || nowIso();
  const lastTs = partRecords[partRecords.length - 1]?.ts || firstTs;
  return [
    "<!-- SUMMARY_START -->",
    "## 归档摘要（可重写）",
    "",
    `- Session: \`${sessionId}\` / Part: \`${String(partIndex).padStart(4, "0")}\``,
    `- 时间范围: ${formatLocalDateTime(firstTs, timezone)} ~ ${formatLocalDateTime(lastTs, timezone)} (${timezone})`,
    `- 语气: ${tone}`,
    `- 生成器: openclaw agent --local (${agentId || DEFAULT_SUMMARY_AGENT})`,
    "",
    "### LLM 总结",
    "",
    llmSummary,
    "",
    "<!-- SUMMARY_END -->",
  ].join("\n");
}

async function readState(statePath) {
  try {
    const raw = await fsp.readFile(statePath, "utf-8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") return { files: {}, updatedAt: null };
    if (!data.files || typeof data.files !== "object") data.files = {};
    return data;
  } catch {
    return { files: {}, updatedAt: null };
  }
}

async function readOverrides(overridesPath) {
  try {
    const raw = await fsp.readFile(overridesPath, "utf-8");
    const data = JSON.parse(raw);
    if (!data || typeof data !== "object") return { version: 1, sessions: {} };
    if (!data.sessions || typeof data.sessions !== "object") data.sessions = {};
    return data;
  } catch {
    return { version: 1, sessions: {} };
  }
}

async function writeState(statePath, state) {
  await ensureDirForFile(statePath);
  const payload = {
    version: 2,
    files: state.files || {},
    updatedAt: nowIso(),
  };
  const tmpPath = `${statePath}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmpPath, JSON.stringify(payload, null, 2), "utf-8");
  await fsp.rename(tmpPath, statePath);
}

async function writeOverrides(overridesPath, payload) {
  await ensureDirForFile(overridesPath);
  const tmpPath = `${overridesPath}.tmp-${process.pid}-${Date.now()}`;
  await fsp.writeFile(tmpPath, JSON.stringify(payload, null, 2), "utf-8");
  await fsp.rename(tmpPath, overridesPath);
}

async function readTagReasonLedger(ledgerPath) {
  try {
    const text = await fsp.readFile(ledgerPath, "utf-8");
    const lines = text.split(/\r?\n/).filter((x) => x.trim().length > 0);
    const events = [];
    for (const line of lines) {
      const obj = safeJsonParse(line);
      if (!obj || typeof obj !== "object") continue;
      if (!obj.session_id || !obj.line_spec) continue;
      events.push(obj);
    }
    return events;
  } catch {
    return [];
  }
}

async function appendTagReasonLedger(ledgerPath, event) {
  await ensureDirForFile(ledgerPath);
  await fsp.appendFile(ledgerPath, `${JSON.stringify(event)}\n`, "utf-8");
}

function buildReasonIndexBySession(events) {
  const bySession = new Map();
  const seenEvent = new Set();
  for (const ev of events || []) {
    const sid = String(ev.session_id || "");
    if (!sid) continue;
    const id = String(ev.event_id || "");
    if (id && seenEvent.has(id)) continue;
    if (id) seenEvent.add(id);
    const bucket = bySession.get(sid) || [];
    bucket.push({
      event_id: ev.event_id || null,
      timestamp: ev.timestamp || null,
      line_spec: ev.line_spec || null,
      tags: Array.isArray(ev.tags) ? ev.tags : [],
      reason: ev.reason || "",
      fact: ev.fact || "",
      source: ev.source || "tag",
      status: ev.status || "active",
    });
    bySession.set(sid, bucket);
  }
  for (const [sid, rows] of bySession.entries()) {
    rows.sort((a, b) => String(b.timestamp || "").localeCompare(String(a.timestamp || "")));
    bySession.set(sid, rows.filter((x) => x.status !== "retracted"));
  }
  return bySession;
}

function mergeTagReasonEntry(entry, incoming) {
  const prev = entry && typeof entry === "object" ? entry : {};
  const mergedTags = new Set([...(prev.tags || []), ...(incoming.tags || [])]);
  const reasons = Array.isArray(prev.reasons) ? [...prev.reasons] : [];
  if (incoming.reason || incoming.fact) {
    const already = reasons.some((x) => x?.event_id && x.event_id === incoming.event_id);
    if (!already) {
      reasons.push({
        event_id: incoming.event_id || null,
        timestamp: incoming.timestamp || nowIso(),
        source: incoming.source || "tag",
        reason: incoming.reason || "",
        fact: incoming.fact || "",
        tags: [...new Set(incoming.tags || [])],
      });
    }
  }
  return {
    ...prev,
    tags: [...mergedTags],
    note: incoming.reason || prev.note || undefined,
    fact: incoming.fact || prev.fact || undefined,
    reasons,
    source: incoming.source || prev.source || "tag",
    eventId: incoming.event_id || prev.eventId || undefined,
    updatedAt: incoming.timestamp || nowIso(),
  };
}

function applyTagReasonEventToOverrides(overrides, sessionId, records, event) {
  const wanted = parseLineSpec(event.line_spec);
  const entries = overrides.sessions[sessionId].entries || {};
  let applied = 0;
  const misses = [];
  for (const lineNo of [...wanted].sort((a, b) => a - b)) {
    const rec = records[lineNo - 1];
    if (!rec) {
      misses.push(lineNo);
      continue;
    }
    const next = mergeTagReasonEntry(entries[rec._fingerprint], {
      tags: event.tags || [],
      reason: event.reason || "",
      fact: event.fact || "",
      event_id: event.event_id || null,
      source: event.source || "tag",
      timestamp: event.timestamp || nowIso(),
    });
    next.lineNo = lineNo;
    next.preview = (rec.content || "").slice(0, 200);
    entries[rec._fingerprint] = next;
    applied += 1;
  }
  overrides.sessions[sessionId].entries = entries;
  return { applied, misses };
}

async function withRunLock(statePath, logger, fn) {
  const lockPath = `${statePath}.lock`;
  await ensureDirForFile(lockPath);
  for (let attempt = 0; attempt < 20; attempt += 1) {
    try {
      const fh = await fsp.open(lockPath, "wx");
      try {
        await fh.writeFile(JSON.stringify({ pid: process.pid, ts: Date.now() }), "utf-8");
      } finally {
        await fh.close();
      }
      try {
        return await fn();
      } finally {
        await fsp.unlink(lockPath).catch(() => {});
      }
    } catch (err) {
      const code = err && typeof err === "object" ? err.code : null;
      if (code !== "EEXIST") throw err;
      try {
        const stat = await fsp.stat(lockPath);
        if (Date.now() - stat.mtimeMs > LOCK_STALE_MS) {
          await fsp.unlink(lockPath).catch(() => {});
          continue;
        }
      } catch {}
      if (attempt === 19) {
        throw new Error(`lock busy: ${lockPath}`);
      }
      logger?.debug?.(`[soul-mirror] waiting lock ${attempt + 1}/20`);
      await new Promise((resolve) => setTimeout(resolve, 250));
    }
  }
  throw new Error(`lock unavailable: ${lockPath}`);
}

async function listSessionJsonl(sessionsDir) {
  const entries = await fsp.readdir(sessionsDir, { withFileTypes: true });
  const files = [];
  for (const ent of entries) {
    if (!ent.isFile()) continue;
    if (!ent.name.endsWith(".jsonl")) continue;
    files.push(ent.name);
  }
  files.sort();
  return files;
}

async function readDeltaLines(filePath, startOffset) {
  const stat = await fsp.stat(filePath);
  const size = stat.size;
  if (startOffset > size) {
    return { lines: [], nextOffset: size, mtimeMs: stat.mtimeMs, size, truncated: true };
  }
  if (startOffset === size) {
    return { lines: [], nextOffset: size, mtimeMs: stat.mtimeMs, size, truncated: false };
  }
  const fh = await fsp.open(filePath, "r");
  try {
    const len = size - startOffset;
    const buffer = Buffer.alloc(len);
    await fh.read(buffer, 0, len, startOffset);
    const text = buffer.toString("utf-8");
    const lines = text.split(/\r?\n/).filter((x) => x.trim().length > 0);
    return { lines, nextOffset: size, mtimeMs: stat.mtimeMs, size, truncated: false };
  } finally {
    await fh.close();
  }
}

async function readAllSessionRecords(absJsonlPath) {
  const text = await fsp.readFile(absJsonlPath, "utf-8");
  const lines = text.split(/\r?\n/).filter((x) => x.trim().length > 0);
  const records = [];
  for (let i = 0; i < lines.length; i += 1) {
    const rawLine = lines[i];
    const obj = safeJsonParse(rawLine);
    if (!obj) continue;
    const rec = normalizeRecord(obj);
    if (!rec) continue;
    rec._fingerprint = hashLine(rawLine);
    rec._lineNo = records.length + 1;
    records.push(rec);
  }
  return records;
}

function parsePartIndexFromPath(filePath) {
  const m = filePath.match(/-p(\d+)\.md$/);
  if (!m) return 0;
  return Number(m[1]) || 0;
}

async function listSessionArchiveFiles(archiveRoot, sessionId) {
  const files = (await walkFiles(archiveRoot)).filter((filePath) => filePath.endsWith(".md") && filePath.includes(sessionId));
  files.sort((a, b) => parsePartIndexFromPath(a) - parsePartIndexFromPath(b) || a.localeCompare(b));
  return files;
}

async function rebuildOneFile(opts) {
  const {
    sessionsDir,
    relPath,
    summaryRoot,
    archiveRoot,
    state,
    maxTextLen,
    maxLinesPerChunk,
    timezone,
    tagRules,
    overrides,
    full,
    logger,
  } = opts;

  const abs = path.join(sessionsDir, relPath);
  const prev = state.files[relPath] || { offset: 0, lines: 0, size: 0 };
  const forceReset = !full && Number(prev.offset || 0) > Number(prev.size || 0);
  const startOffset = full || forceReset ? 0 : Number(prev.offset || 0);
  const delta = await readDeltaLines(abs, startOffset);
  const rebuildFromZero = full || forceReset || delta.truncated;

  if (rebuildFromZero) {
    const sid = sessionIdFromRel(relPath);
    const globRoots = [summaryRoot, archiveRoot];
    for (const root of globRoots) {
      const hit = (await walkFiles(root)).filter((filePath) => filePath.endsWith(".md") && filePath.includes(sid));
      for (const filePath of hit) {
        await fsp.unlink(filePath).catch(() => {});
      }
    }
  }

  if (delta.lines.length === 0) {
    state.files[relPath] = {
      offset: delta.nextOffset,
      lines: rebuildFromZero ? 0 : prev.lines || 0,
      mtimeMs: delta.mtimeMs,
      size: delta.size,
    };
    return { relPath, newLines: 0, skipped: true };
  }

  const normalized = [];
  const sid = sessionIdFromRel(relPath);
  for (const line of delta.lines) {
    const obj = safeJsonParse(line);
    if (!obj) continue;
    const rec = normalizeRecord(obj);
    if (!rec) continue;
    // Override max text length at runtime
    if (rec.content && rec.content.length > maxTextLen) {
      rec.content = `${rec.content.slice(0, maxTextLen)} ...`;
    }
    rec._fingerprint = hashLine(line);
    rec._tagInfo = evalTagInfo(rec, tagRules);
    const manual = overrides?.sessions?.[sid]?.entries?.[rec._fingerprint];
    if (manual && Array.isArray(manual.tags) && manual.tags.length) {
      const tags = new Set([...(rec._tagInfo?.tags || []), ...manual.tags]);
      rec._tagInfo.tags = [...tags];
      rec._tagInfo.score = Math.max(3, Number(rec._tagInfo.score || 0) + 2);
      rec._tagInfo.importanceRaw = importanceByScore(rec._tagInfo.score);
      if (Array.isArray(manual.reasons) && manual.reasons.length) {
        rec._tagInfo.manualReasons = manual.reasons
          .map((x) => (x?.reason ? String(x.reason).trim() : ""))
          .filter(Boolean);
      }
    }
    normalized.push(rec);
  }

  if (normalized.length === 0) {
    state.files[relPath] = {
      offset: delta.nextOffset,
      lines: prev.lines || 0,
      mtimeMs: delta.mtimeMs,
      size: delta.size,
    };
    return { relPath, newLines: 0, skipped: true };
  }

  const prevLines = rebuildFromZero ? 0 : Number(prev.lines || 0);
  const totalLines = prevLines + normalized.length;
  const startLineIndex = prevLines;
  const groups = new Map();
  for (let i = 0; i < normalized.length; i += 1) {
    const globalLineIndex = startLineIndex + i;
    const partIndex = Math.floor(globalLineIndex / maxLinesPerChunk);
    if (!groups.has(partIndex)) groups.set(partIndex, []);
    groups.get(partIndex).push(normalized[i]);
  }

  const partIndexes = [...groups.keys()].sort((a, b) => a - b);
  const outputFiles = [];
  for (const partIndex of partIndexes) {
    const partRecords = groups.get(partIndex) || [];
    if (partRecords.length === 0) continue;
    const partFirstTs = partRecords[0]?.ts || nowIso();
    const partLastTs = partRecords[partRecords.length - 1]?.ts || partFirstTs;
    const partTagsTop = topTags(partRecords);
    const partImportance = highestImportance(partRecords);
    const out = toOutputPaths(summaryRoot, archiveRoot, relPath, partFirstTs, partIndex, timezone);

    await ensureDirForFile(out.summaryPath);
    await ensureDirForFile(out.archivePath);

    if (full || !fs.existsSync(out.summaryPath)) {
      const fm = buildFrontMatter({
        sessionId: out.sessionId,
        relPath,
        mode: "summary",
        timezone,
        updatedAt: `${formatLocalDateTime(nowIso(), timezone)} (${timezone})`,
        lineCount: totalLines,
        importanceRaw: partImportance,
        tagsTop: partTagsTop,
        rulesVersion: tagRules.version,
        firstTs: `${formatLocalDateTime(partFirstTs, timezone)} (${timezone})`,
        lastTs: `${formatLocalDateTime(partLastTs, timezone)} (${timezone})`,
      });
      await fsp.writeFile(out.summaryPath, `${fm}${summaryHeader()}`, "utf-8");
    }
    if (full || !fs.existsSync(out.archivePath)) {
      const fm = buildFrontMatter({
        sessionId: out.sessionId,
        relPath,
        mode: "archive",
        timezone,
        updatedAt: `${formatLocalDateTime(nowIso(), timezone)} (${timezone})`,
        lineCount: totalLines,
        importanceRaw: partImportance,
        tagsTop: partTagsTop,
        rulesVersion: tagRules.version,
        firstTs: `${formatLocalDateTime(partFirstTs, timezone)} (${timezone})`,
        lastTs: `${formatLocalDateTime(partLastTs, timezone)} (${timezone})`,
      });
      await fsp.writeFile(out.archivePath, `${fm}${archiveHeader()}`, "utf-8");
    }

    const batchHash = hashParts(partRecords.map((rec) => `${rec.id}|${rec.ts}|${rec.role}|${rec.toolName || ""}|${rec.content}`));
    const marker = buildPartMarker(relPath, partIndex, batchHash, delta.nextOffset, partRecords.length);
    const summaryStructured = structuredSummaryBlock(partRecords, timezone);
    const summaryLines = partRecords.map((rec) => summaryLine(rec, timezone)).join("\n");
    const summaryText = `${summaryStructured}\n\n### 原始逐行记录\n\n${summaryLines}`;
    const archiveText = partRecords.map((rec) => archiveBlock(rec, timezone)).join("\n");
    await appendIfMissingMarker(out.summaryPath, marker, `${summaryText}\n`);
    await appendIfMissingMarker(out.archivePath, marker, `${archiveText}\n`);
    outputFiles.push({
      partIndex,
      summaryPath: out.summaryPath,
      archivePath: out.archivePath,
    });
  }

  state.files[relPath] = {
    offset: delta.nextOffset,
    lines: totalLines,
    mtimeMs: delta.mtimeMs,
    size: delta.size,
    outputFiles,
    maxLinesPerChunk,
    lastTs: normalized[normalized.length - 1]?.ts || nowIso(),
  };

  logger?.info?.(`[soul-mirror] ${relPath} +${normalized.length} lines`);

  return {
    relPath,
    newLines: normalized.length,
    outputParts: outputFiles.length,
  };
}

async function rebuildSessionById(opts) {
  const {
    sessionId,
    cfg,
    overrides,
    logger,
  } = opts;
  const relPath = `${sessionId}.jsonl`;
  const state = await readState(cfg.statePath);
  const tagRules = await loadTagRules(cfg.rulesPath, logger);
  await withRunLock(cfg.statePath, logger, async () => {
    await rebuildOneFile({
      sessionsDir: cfg.sessionsDir,
      relPath,
      summaryRoot: cfg.summaryRoot,
      archiveRoot: cfg.archiveRoot,
      state,
      maxTextLen: cfg.maxTextLen,
      maxLinesPerChunk: cfg.maxLinesPerChunk,
      timezone: cfg.timezone,
      tagRules,
      overrides,
      full: true,
      logger,
    });
    await writeState(cfg.statePath, state);
  });
  return { relPath };
}

async function runScan(opts) {
  const {
    sessionsDir,
    summaryRoot,
    archiveRoot,
    statePath,
    timezone,
    full,
    maxFiles,
    maxTextLen,
    maxLinesPerChunk,
    rulesPath,
    overridesPath,
    logger,
  } = opts;

  return withRunLock(statePath, logger, async () => {
    const state = await readState(statePath);
    if (full) state.files = {};
    const tagRules = await loadTagRules(rulesPath, logger);
    const overrides = await readOverrides(overridesPath);

    const allFiles = await listSessionJsonl(sessionsDir);
    const target = Number.isFinite(maxFiles) && maxFiles > 0 ? allFiles.slice(0, maxFiles) : allFiles;

    let totalNewLines = 0;
    const files = [];
    const errors = [];

    for (let i = 0; i < target.length; i += 1) {
      const relPath = target[i];
      try {
        const result = await rebuildOneFile({
          sessionsDir,
          relPath,
          summaryRoot,
          archiveRoot,
          state,
          maxTextLen,
          maxLinesPerChunk,
          timezone,
          tagRules,
          overrides,
          full,
          logger,
        });
        files.push(result);
        totalNewLines += result.newLines || 0;
        if (!opts.quiet) {
          console.log(`[soul-mirror] ${i + 1}/${target.length} ${relPath} +${result.newLines || 0}`);
        }
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        errors.push(`${relPath}: ${message}`);
        if (!opts.quiet) {
          console.log(`[soul-mirror] ${i + 1}/${target.length} ${relPath} ERROR: ${message}`);
        }
      }
    }

    await writeState(statePath, state);

    return {
      sessionsDir,
      summaryRoot,
      archiveRoot,
      statePath,
      rulesPath,
      overridesPath,
      timezone,
      totalFiles: target.length,
      totalNewLines,
      rulesVersion: tagRules.version,
      errors,
    };
  });
}

function parseNumber(input, fallback) {
  const n = Number(input);
  return Number.isFinite(n) ? n : fallback;
}

function createResolvedConfig(pluginConfig) {
  const cfg = pluginConfig || {};
  return {
    sessionsDir: resolveUserPath(cfg.sessionsDir || DEFAULT_SESSIONS_DIR),
    summaryRoot: resolveUserPath(cfg.summaryRoot || DEFAULT_SUMMARY_ROOT),
    archiveRoot: resolveUserPath(cfg.archiveRoot || DEFAULT_ARCHIVE_ROOT),
    statePath: resolveUserPath(cfg.statePath || DEFAULT_STATE_PATH),
    rulesPath: resolveUserPath(cfg.rulesPath || DEFAULT_RULES_PATH),
    overridesPath: resolveUserPath(cfg.overridesPath || DEFAULT_OVERRIDES_PATH),
    tagReasonLedgerPath: resolveUserPath(cfg.tagReasonLedgerPath || DEFAULT_TAG_REASON_LEDGER_PATH),
    timezone: typeof cfg.timezone === "string" && cfg.timezone.trim() ? cfg.timezone.trim() : DEFAULT_TIMEZONE,
    qmdBin: typeof cfg.qmdBin === "string" && cfg.qmdBin.trim() ? cfg.qmdBin.trim() : DEFAULT_QMD_BIN,
    qmdCollection: typeof cfg.qmdCollection === "string" && cfg.qmdCollection.trim() ? cfg.qmdCollection.trim() : DEFAULT_QMD_COLLECTION,
    wisdomCollection: typeof cfg.wisdomCollection === "string" && cfg.wisdomCollection.trim() ? cfg.wisdomCollection.trim() : DEFAULT_WISDOM_COLLECTION,
    thoughtArchiveRoot: resolveUserPath(cfg.thoughtArchiveRoot || DEFAULT_THOUGHT_ARCHIVE_ROOT),
    pollMs: parseNumber(cfg.pollMs, DEFAULT_POLL_MS),
    maxTextLen: parseNumber(cfg.maxTextLen, DEFAULT_MAX_TEXT_LEN),
    maxLinesPerChunk: parseNumber(cfg.maxLinesPerChunk, DEFAULT_MAX_LINES_PER_CHUNK),
  };
}

export default {
  meta: {
    name: "Soul Mirror Scribe",
    description: "Convert sessions/*.jsonl into summary/archive markdown for QMD indexing",
    version: "0.1.0",
  },

  register(api) {
    api.registerCli(({ program }) => {
      const cmd = program.command("soul-mirror").description("Session JSONL -> Markdown mirror commands");

      cmd
        .command("status")
        .description("Show scribe state and output roots")
        .option("--state-path <path>", "State file path")
        .option("--rules-path <path>", "Tag rules path")
        .option("--overrides-path <path>", "Manual tag override path")
        .option("--ledger-path <path>", "Tag reason ledger path")
        .action(async (opts) => {
          const cfg = createResolvedConfig(api.pluginConfig);
          if (opts.statePath) cfg.statePath = resolveUserPath(opts.statePath);
          if (opts.rulesPath) cfg.rulesPath = resolveUserPath(opts.rulesPath);
          if (opts.overridesPath) cfg.overridesPath = resolveUserPath(opts.overridesPath);
          if (opts.ledgerPath) cfg.tagReasonLedgerPath = resolveUserPath(opts.ledgerPath);
          const state = await readState(cfg.statePath);
          const rules = await loadTagRules(cfg.rulesPath, api.logger);
          const overrides = await readOverrides(cfg.overridesPath);
          const ledger = await readTagReasonLedger(cfg.tagReasonLedgerPath);
          const files = Object.keys(state.files || {});
          console.log(JSON.stringify({
            sessionsDir: cfg.sessionsDir,
            summaryRoot: cfg.summaryRoot,
            archiveRoot: cfg.archiveRoot,
            statePath: cfg.statePath,
            rulesPath: cfg.rulesPath,
            overridesPath: cfg.overridesPath,
            timezone: cfg.timezone,
            rulesVersion: rules.version,
            rulesCount: rules.rules.length,
            overrideSessions: Object.keys(overrides.sessions || {}).length,
            ledgerPath: cfg.tagReasonLedgerPath,
            ledgerEvents: ledger.length,
            trackedFiles: files.length,
            updatedAt: state.updatedAt || null,
          }, null, 2));
        });

      cmd
        .command("scan")
        .description("Run full/incremental scan and write markdown mirrors")
        .option("--full", "Rebuild state from scratch")
        .option("--max-files <n>", "Process at most n files")
        .option("--sessions-dir <path>", "Sessions directory")
        .option("--summary-root <path>", "Summary output root")
        .option("--archive-root <path>", "Archive output root")
        .option("--state-path <path>", "State file path")
        .option("--rules-path <path>", "Tag rules path")
        .option("--overrides-path <path>", "Manual tag override path")
        .option("--max-text-len <n>", "Maximum summary text length per line")
        .option("--max-lines-per-chunk <n>", "Maximum records per output markdown file")
        .option("--quiet", "Reduce progress output")
        .action(async (opts) => {
          const cfg = createResolvedConfig(api.pluginConfig);
          if (opts.sessionsDir) cfg.sessionsDir = resolveUserPath(opts.sessionsDir);
          if (opts.summaryRoot) cfg.summaryRoot = resolveUserPath(opts.summaryRoot);
          if (opts.archiveRoot) cfg.archiveRoot = resolveUserPath(opts.archiveRoot);
          if (opts.statePath) cfg.statePath = resolveUserPath(opts.statePath);
          if (opts.rulesPath) cfg.rulesPath = resolveUserPath(opts.rulesPath);
          if (opts.overridesPath) cfg.overridesPath = resolveUserPath(opts.overridesPath);
          if (opts.maxTextLen) cfg.maxTextLen = parseNumber(opts.maxTextLen, cfg.maxTextLen);
          if (opts.maxLinesPerChunk) cfg.maxLinesPerChunk = parseNumber(opts.maxLinesPerChunk, cfg.maxLinesPerChunk);

          const result = await runScan({
            sessionsDir: cfg.sessionsDir,
            summaryRoot: cfg.summaryRoot,
            archiveRoot: cfg.archiveRoot,
            statePath: cfg.statePath,
            rulesPath: cfg.rulesPath,
            overridesPath: cfg.overridesPath,
            timezone: cfg.timezone,
            full: Boolean(opts.full),
            maxFiles: opts.maxFiles ? Number(opts.maxFiles) : null,
            maxTextLen: cfg.maxTextLen,
            maxLinesPerChunk: cfg.maxLinesPerChunk,
            logger: api.logger,
            quiet: Boolean(opts.quiet),
          });
          console.log(JSON.stringify(result, null, 2));
        });

      cmd
        .command("watch")
        .description("Poll sessions dir and append new markdown records incrementally")
        .option("--poll-ms <n>", "Polling interval in ms")
        .option("--sessions-dir <path>", "Sessions directory")
        .option("--summary-root <path>", "Summary output root")
        .option("--archive-root <path>", "Archive output root")
        .option("--state-path <path>", "State file path")
        .option("--rules-path <path>", "Tag rules path")
        .option("--overrides-path <path>", "Manual tag override path")
        .option("--max-text-len <n>", "Maximum summary text length per line")
        .option("--max-lines-per-chunk <n>", "Maximum records per output markdown file")
        .action(async (opts) => {
          const cfg = createResolvedConfig(api.pluginConfig);
          if (opts.sessionsDir) cfg.sessionsDir = resolveUserPath(opts.sessionsDir);
          if (opts.summaryRoot) cfg.summaryRoot = resolveUserPath(opts.summaryRoot);
          if (opts.archiveRoot) cfg.archiveRoot = resolveUserPath(opts.archiveRoot);
          if (opts.statePath) cfg.statePath = resolveUserPath(opts.statePath);
          if (opts.rulesPath) cfg.rulesPath = resolveUserPath(opts.rulesPath);
          if (opts.overridesPath) cfg.overridesPath = resolveUserPath(opts.overridesPath);
          if (opts.maxTextLen) cfg.maxTextLen = parseNumber(opts.maxTextLen, cfg.maxTextLen);
          if (opts.maxLinesPerChunk) cfg.maxLinesPerChunk = parseNumber(opts.maxLinesPerChunk, cfg.maxLinesPerChunk);
          if (opts.pollMs) cfg.pollMs = parseNumber(opts.pollMs, cfg.pollMs);

          let running = true;
          const stop = () => {
            running = false;
          };
          process.on("SIGINT", stop);
          process.on("SIGTERM", stop);

          console.log(`[soul-mirror] watch started, poll=${cfg.pollMs}ms`);
          while (running) {
            try {
              const result = await runScan({
                sessionsDir: cfg.sessionsDir,
                summaryRoot: cfg.summaryRoot,
            archiveRoot: cfg.archiveRoot,
            statePath: cfg.statePath,
            rulesPath: cfg.rulesPath,
            overridesPath: cfg.overridesPath,
            timezone: cfg.timezone,
            full: false,
                maxFiles: null,
                maxTextLen: cfg.maxTextLen,
                maxLinesPerChunk: cfg.maxLinesPerChunk,
                logger: api.logger,
                quiet: true,
              });
              if (result.totalNewLines > 0) {
                console.log(`[soul-mirror] +${result.totalNewLines} lines at ${nowIso()}`);
              }
            } catch (err) {
              const message = err instanceof Error ? err.message : String(err);
              console.log(`[soul-mirror] watch error: ${message}`);
            }
            await new Promise((resolve) => setTimeout(resolve, cfg.pollMs));
          }
          console.log("[soul-mirror] watch stopped");
        });

      cmd
        .command("tag <sessionId>")
        .description("Apply manual tags by record lines and rebuild that session")
        .requiredOption("--lines <spec>", "Line spec, e.g. 12-15 or 1,3,8-10")
        .option("--tags <csv>", "Tags to apply, comma-separated", "manual_pick,important_fact")
        .option("--note <text>", "Optional note (same as --reason)")
        .option("--reason <text>", "Reason for tagging, stored in ledger")
        .option("--fact <text>", "Optional corrected fact")
        .option("--sessions-dir <path>", "Sessions directory")
        .option("--summary-root <path>", "Summary output root")
        .option("--archive-root <path>", "Archive output root")
        .option("--state-path <path>", "State file path")
        .option("--rules-path <path>", "Tag rules path")
        .option("--overrides-path <path>", "Manual tag override path")
        .option("--ledger-path <path>", "Tag reason ledger path")
        .option("--max-text-len <n>", "Maximum summary text length per line")
        .option("--max-lines-per-chunk <n>", "Maximum records per output markdown file")
        .action(async (sessionId, opts) => {
          const cfg = createResolvedConfig(api.pluginConfig);
          if (opts.sessionsDir) cfg.sessionsDir = resolveUserPath(opts.sessionsDir);
          if (opts.summaryRoot) cfg.summaryRoot = resolveUserPath(opts.summaryRoot);
          if (opts.archiveRoot) cfg.archiveRoot = resolveUserPath(opts.archiveRoot);
          if (opts.statePath) cfg.statePath = resolveUserPath(opts.statePath);
          if (opts.rulesPath) cfg.rulesPath = resolveUserPath(opts.rulesPath);
          if (opts.overridesPath) cfg.overridesPath = resolveUserPath(opts.overridesPath);
          if (opts.ledgerPath) cfg.tagReasonLedgerPath = resolveUserPath(opts.ledgerPath);
          if (opts.maxTextLen) cfg.maxTextLen = parseNumber(opts.maxTextLen, cfg.maxTextLen);
          if (opts.maxLinesPerChunk) cfg.maxLinesPerChunk = parseNumber(opts.maxLinesPerChunk, cfg.maxLinesPerChunk);

          const relPath = `${sessionId}.jsonl`;
          const absPath = path.join(cfg.sessionsDir, relPath);
          const wantedLines = parseLineSpec(opts.lines);
          if (wantedLines.size === 0) throw new Error(`invalid --lines: ${opts.lines}`);
          const tags = parseTags(opts.tags);
          const reason = typeof opts.reason === "string" && opts.reason.trim()
            ? opts.reason.trim()
            : (typeof opts.note === "string" ? opts.note.trim() : "");
          const fact = typeof opts.fact === "string" ? opts.fact.trim() : "";

          const records = await readAllSessionRecords(absPath);
          if (records.length === 0) throw new Error(`no records parsed: ${relPath}`);

          const overrides = await readOverrides(cfg.overridesPath);
          overrides.version = 1;
          overrides.updatedAt = nowIso();
          overrides.sessions = overrides.sessions || {};
          overrides.sessions[sessionId] = overrides.sessions[sessionId] || { entries: {} };
          const event = {
            event_id: hashParts([sessionId, opts.lines, tags.join(","), reason, fact, nowIso(), Math.random()]),
            timestamp: nowIso(),
            session_id: sessionId,
            line_spec: String(opts.lines),
            tags,
            reason: reason || "",
            fact: fact || "",
            source: "tag",
            status: "active",
          };
          const applyRes = applyTagReasonEventToOverrides(overrides, sessionId, records, event);
          await writeOverrides(cfg.overridesPath, overrides);
          await appendTagReasonLedger(cfg.tagReasonLedgerPath, event);

          await rebuildSessionById({ sessionId, cfg, overrides, logger: api.logger });

          console.log(JSON.stringify({
            sessionId,
            relPath,
            applied: applyRes.applied,
            misses: applyRes.misses,
            tags,
            reason: reason || null,
            fact: fact || null,
            ledgerPath: cfg.tagReasonLedgerPath,
            overridesPath: cfg.overridesPath,
          }, null, 2));
        });

      cmd
        .command("correct <sessionId>")
        .description("Semantic correction wrapper: apply correction tags + ledger + rebuild")
        .requiredOption("--lines <spec>", "Line spec, e.g. 90 or 90-95")
        .requiredOption("--note <text>", "Correction reason/note")
        .option("--tags <csv>", "Extra tags, comma-separated", "")
        .option("--fact <text>", "Optional corrected fact")
        .option("--sessions-dir <path>", "Sessions directory")
        .option("--summary-root <path>", "Summary output root")
        .option("--archive-root <path>", "Archive output root")
        .option("--state-path <path>", "State file path")
        .option("--rules-path <path>", "Tag rules path")
        .option("--overrides-path <path>", "Manual tag override path")
        .option("--ledger-path <path>", "Tag reason ledger path")
        .option("--max-text-len <n>", "Maximum summary text length per line")
        .option("--max-lines-per-chunk <n>", "Maximum records per output markdown file")
        .action(async (sessionId, opts) => {
          const cfg = createResolvedConfig(api.pluginConfig);
          if (opts.sessionsDir) cfg.sessionsDir = resolveUserPath(opts.sessionsDir);
          if (opts.summaryRoot) cfg.summaryRoot = resolveUserPath(opts.summaryRoot);
          if (opts.archiveRoot) cfg.archiveRoot = resolveUserPath(opts.archiveRoot);
          if (opts.statePath) cfg.statePath = resolveUserPath(opts.statePath);
          if (opts.rulesPath) cfg.rulesPath = resolveUserPath(opts.rulesPath);
          if (opts.overridesPath) cfg.overridesPath = resolveUserPath(opts.overridesPath);
          if (opts.ledgerPath) cfg.tagReasonLedgerPath = resolveUserPath(opts.ledgerPath);
          if (opts.maxTextLen) cfg.maxTextLen = parseNumber(opts.maxTextLen, cfg.maxTextLen);
          if (opts.maxLinesPerChunk) cfg.maxLinesPerChunk = parseNumber(opts.maxLinesPerChunk, cfg.maxLinesPerChunk);

          const relPath = `${sessionId}.jsonl`;
          const absPath = path.join(cfg.sessionsDir, relPath);
          const wantedLines = parseLineSpec(opts.lines);
          if (wantedLines.size === 0) throw new Error(`invalid --lines: ${opts.lines}`);
          const extraTags = parseTags(opts.tags, []);
          const tags = [...new Set(["correction", "important_fact", ...extraTags])];
          const reason = String(opts.note || "").trim();
          const fact = typeof opts.fact === "string" ? opts.fact.trim() : "";
          if (!reason) throw new Error("--note is required");

          const records = await readAllSessionRecords(absPath);
          if (records.length === 0) throw new Error(`no records parsed: ${relPath}`);

          const overrides = await readOverrides(cfg.overridesPath);
          overrides.version = 1;
          overrides.updatedAt = nowIso();
          overrides.sessions = overrides.sessions || {};
          overrides.sessions[sessionId] = overrides.sessions[sessionId] || { entries: {} };

          const event = {
            event_id: hashParts([sessionId, opts.lines, tags.join(","), reason, fact, nowIso(), Math.random()]),
            timestamp: nowIso(),
            session_id: sessionId,
            line_spec: String(opts.lines),
            tags,
            reason,
            fact: fact || "",
            source: "correct",
            status: "active",
          };
          const applyRes = applyTagReasonEventToOverrides(overrides, sessionId, records, event);
          await writeOverrides(cfg.overridesPath, overrides);
          await appendTagReasonLedger(cfg.tagReasonLedgerPath, event);
          await rebuildSessionById({ sessionId, cfg, overrides, logger: api.logger });

          console.log(JSON.stringify({
            sessionId,
            relPath,
            applied: applyRes.applied,
            misses: applyRes.misses,
            tags,
            reason,
            fact: fact || null,
            ledgerPath: cfg.tagReasonLedgerPath,
            overridesPath: cfg.overridesPath,
          }, null, 2));
        });

      cmd
        .command("repair")
        .description("Replay tag reason ledger into overrides and rebuild impacted sessions")
        .option("--ledger-path <path>", "Tag reason ledger path")
        .option("--overrides-path <path>", "Manual tag override path")
        .option("--sessions-dir <path>", "Sessions directory")
        .option("--summary-root <path>", "Summary output root")
        .option("--archive-root <path>", "Archive output root")
        .option("--state-path <path>", "State file path")
        .option("--rules-path <path>", "Tag rules path")
        .option("--max-text-len <n>", "Maximum summary text length per line")
        .option("--max-lines-per-chunk <n>", "Maximum records per output markdown file")
        .action(async (opts) => {
          const cfg = createResolvedConfig(api.pluginConfig);
          if (opts.sessionsDir) cfg.sessionsDir = resolveUserPath(opts.sessionsDir);
          if (opts.summaryRoot) cfg.summaryRoot = resolveUserPath(opts.summaryRoot);
          if (opts.archiveRoot) cfg.archiveRoot = resolveUserPath(opts.archiveRoot);
          if (opts.statePath) cfg.statePath = resolveUserPath(opts.statePath);
          if (opts.rulesPath) cfg.rulesPath = resolveUserPath(opts.rulesPath);
          if (opts.overridesPath) cfg.overridesPath = resolveUserPath(opts.overridesPath);
          if (opts.ledgerPath) cfg.tagReasonLedgerPath = resolveUserPath(opts.ledgerPath);
          if (opts.maxTextLen) cfg.maxTextLen = parseNumber(opts.maxTextLen, cfg.maxTextLen);
          if (opts.maxLinesPerChunk) cfg.maxLinesPerChunk = parseNumber(opts.maxLinesPerChunk, cfg.maxLinesPerChunk);

          const events = await readTagReasonLedger(cfg.tagReasonLedgerPath);
          const overrides = await readOverrides(cfg.overridesPath);
          overrides.version = 1;
          overrides.updatedAt = nowIso();
          overrides.sessions = overrides.sessions || {};

          const bySession = new Map();
          for (const ev of events) {
            const sid = String(ev.session_id || "");
            if (!sid) continue;
            const arr = bySession.get(sid) || [];
            arr.push(ev);
            bySession.set(sid, arr);
          }

          const missing = [];
          let applied = 0;
          const rebuilt = [];
          for (const [sessionId, rows] of bySession.entries()) {
            const relPath = `${sessionId}.jsonl`;
            const absPath = path.join(cfg.sessionsDir, relPath);
            if (!fs.existsSync(absPath)) {
              missing.push(sessionId);
              continue;
            }
            const records = await readAllSessionRecords(absPath);
            overrides.sessions[sessionId] = overrides.sessions[sessionId] || { entries: {} };
            for (const ev of rows) {
              const one = applyTagReasonEventToOverrides(overrides, sessionId, records, ev);
              applied += one.applied;
            }
            await rebuildSessionById({ sessionId, cfg, overrides, logger: api.logger });
            rebuilt.push(sessionId);
          }
          await writeOverrides(cfg.overridesPath, overrides);

          console.log(JSON.stringify({
            ledgerPath: cfg.tagReasonLedgerPath,
            overridesPath: cfg.overridesPath,
            events: events.length,
            sessions: bySession.size,
            applied,
            rebuilt,
            missingSessions: missing,
          }, null, 2));
        });

      cmd
        .command("summarize <sessionId>")
        .description("Regenerate archive summary block for a session (all parts)")
        .option("--tone <style>", "Summary tone: balanced|warm|strict", "balanced")
        .option("--agent <id>", "Agent id used for model summary (default: shadow)")
        .option("--fallback-local", "Use local summarizer only (skip model generation)")
        .option("--sessions-dir <path>", "Sessions directory")
        .option("--archive-root <path>", "Archive output root")
        .option("--state-path <path>", "State file path")
        .option("--max-lines-per-chunk <n>", "Maximum records per output markdown file")
        .action(async (sessionId, opts) => {
          const cfg = createResolvedConfig(api.pluginConfig);
          if (opts.sessionsDir) cfg.sessionsDir = resolveUserPath(opts.sessionsDir);
          if (opts.archiveRoot) cfg.archiveRoot = resolveUserPath(opts.archiveRoot);
          if (opts.statePath) cfg.statePath = resolveUserPath(opts.statePath);
          if (opts.maxLinesPerChunk) cfg.maxLinesPerChunk = parseNumber(opts.maxLinesPerChunk, cfg.maxLinesPerChunk);
          const tone = ["balanced", "warm", "strict"].includes(String(opts.tone || "")) ? String(opts.tone) : "balanced";
          const agentId = typeof opts.agent === "string" && opts.agent.trim() ? opts.agent.trim() : DEFAULT_SUMMARY_AGENT;
          const fallbackLocal = Boolean(opts.fallbackLocal);

          const relPath = `${sessionId}.jsonl`;
          const absPath = path.join(cfg.sessionsDir, relPath);
          const records = await readAllSessionRecords(absPath);
          if (records.length === 0) throw new Error(`no records parsed: ${relPath}`);
          const archiveFiles = await listSessionArchiveFiles(cfg.archiveRoot, sessionId);
          if (archiveFiles.length === 0) throw new Error(`no archive files found for session: ${sessionId}`);

          const state = await readState(cfg.statePath);
          const fileState = state.files?.[relPath] || {};
          const linesPerChunk = Number(fileState.maxLinesPerChunk || cfg.maxLinesPerChunk || DEFAULT_MAX_LINES_PER_CHUNK);

          let updated = 0;
          const errors = [];
          await withRunLock(cfg.statePath, api.logger, async () => {
            for (const archivePath of archiveFiles) {
              const partIndex = parsePartIndexFromPath(archivePath);
              const start = partIndex * linesPerChunk;
              const end = start + linesPerChunk;
              const partRecords = records.slice(start, end);
              if (partRecords.length === 0) continue;
              let summaryBlock = "";
              if (!fallbackLocal) {
                try {
                  const llmSummary = await generateSummaryViaOpenClawAgent({
                    sessionId,
                    partIndex,
                    tone,
                    timezone: cfg.timezone,
                    partRecords,
                    agentId,
                  });
                  summaryBlock = buildSummaryBlockFromLlm(partRecords, cfg.timezone, sessionId, partIndex, tone, llmSummary, agentId);
                } catch (err) {
                  const message = err instanceof Error ? err.message : String(err);
                  errors.push(`part ${partIndex}: ${message}`);
                }
              }
              if (!summaryBlock) {
                summaryBlock = buildNarrativeSummary(partRecords, cfg.timezone, sessionId, partIndex, tone);
              }
              const oldMd = await fsp.readFile(archivePath, "utf-8");
              const newMd = replaceSummaryBlock(oldMd, summaryBlock);
              if (newMd !== oldMd) {
                await fsp.writeFile(archivePath, newMd, "utf-8");
                updated += 1;
              }
            }
          });

          console.log(JSON.stringify({
            sessionId,
            relPath,
            tone,
            filesTotal: archiveFiles.length,
            filesUpdated: updated,
            archiveRoot: cfg.archiveRoot,
            agentId,
            usedLlm: !fallbackLocal,
            errors,
          }, null, 2));
        });

      cmd
        .command("search <query>")
        .description("Search memory-sessions and optionally expand related memory")
        .option("-n, --top-n <n>", "Primary results count", "6")
        .option("--global", "Search across all sessions")
        .option("--with-related", "Include related memory expansion")
        .option("--with-wisdom", "Include memory-synthesis collection (active only)")
        .option("--wisdom-n <n>", "Wisdom results count", "4")
        .option("--wisdom-collection <name>", "qmd wisdom collection name (default memory-synthesis)")
        .option("--related-n <n>", "Related results count", "8")
        .option("--qmd-bin <bin>", "qmd binary path")
        .option("--collection <name>", "qmd collection name (default memory-sessions)")
        .option("--ledger-path <path>", "Tag reason ledger path")
        .option("--json", "Output JSON")
        .action(async (query, opts) => {
          const cfg = createResolvedConfig(api.pluginConfig);
          if (opts.qmdBin) cfg.qmdBin = opts.qmdBin;
          if (opts.collection) cfg.qmdCollection = opts.collection;
          if (opts.wisdomCollection) cfg.wisdomCollection = opts.wisdomCollection;
          if (opts.ledgerPath) cfg.tagReasonLedgerPath = resolveUserPath(opts.ledgerPath);
          const topN = Math.max(1, Number(opts.topN || 6));
          const wisdomN = Math.max(1, Number(opts.wisdomN || 4));
          const relatedN = Math.max(1, Number(opts.relatedN || 8));

          const primary = await runQmdJson(cfg.qmdBin, [
            "search",
            String(query),
            "--json",
            "-n",
            String(topN),
            "-c",
            cfg.qmdCollection,
          ]);

          const primaryList = Array.isArray(primary) ? primary : [];
          const seen = new Set(primaryList.map((x) => x?.file).filter(Boolean));
          const related = [];
          const wisdom = [];
          const sessionHint = getSessionHintFromEnv();
          const shouldFilterBySession = !opts.global && !!sessionHint;
          const inScope = (item) => !shouldFilterBySession || String(item?.file || "").includes(sessionHint);
          const reasonEvents = await readTagReasonLedger(cfg.tagReasonLedgerPath);
          const reasonsBySession = buildReasonIndexBySession(reasonEvents);

          if (opts.withRelated) {
            // 1) semantic expansion
            const vec = await runQmdJson(cfg.qmdBin, [
              "vsearch",
              String(query),
              "--json",
              "-n",
              String(relatedN * 2),
              "-c",
              cfg.qmdCollection,
            ]).catch(() => []);
            const vecList = Array.isArray(vec) ? vec : [];
            for (const item of vecList) {
              if (!inScope(item)) continue;
              if (!item?.file || seen.has(item.file)) continue;
              seen.add(item.file);
              related.push({ ...item, reason: "semantic-neighbor" });
              if (related.length >= relatedN) break;
            }

            // 2) same-session adjacent parts
            if (related.length < relatedN) {
              for (const item of primaryList) {
                if (!inScope(item)) continue;
                const parsed = parseQmdUri(item?.file);
                if (!parsed || parsed.collection !== cfg.qmdCollection) continue;
                for (const d of [-1, 1]) {
                  const neighborRel = buildNeighborRelPath(parsed.relPath, d);
                  if (!neighborRel) continue;
                  const neighborUri = `qmd://${parsed.collection}/${neighborRel}`;
                  if (seen.has(neighborUri)) continue;
                  const localPath = path.join(cfg.summaryRoot, neighborRel);
                  if (!fs.existsSync(localPath)) continue;
                  seen.add(neighborUri);
                  related.push({
                    docid: null,
                    score: null,
                    file: neighborUri,
                    title: "会话摘要",
                    snippet: `邻近分片：${path.basename(neighborRel)}`,
                    reason: "adjacent-part",
                  });
                  if (related.length >= relatedN) break;
                }
                if (related.length >= relatedN) break;
              }
            }
          }

          if (opts.withWisdom) {
            const wisdomRaw = await runQmdJson(cfg.qmdBin, [
              "search",
              String(query),
              "--json",
              "-n",
              String(wisdomN * 2),
              "-c",
              cfg.wisdomCollection,
            ]).catch(() => []);
            const wisdomList = Array.isArray(wisdomRaw) ? wisdomRaw : [];
            for (const item of wisdomList) {
              if (!inScope(item)) continue;
              if (!item?.file || seen.has(item.file)) continue;
              const parsed = parseQmdUri(item.file);
              if (!parsed || parsed.collection !== cfg.wisdomCollection) continue;
              const mdPath = path.join(cfg.thoughtArchiveRoot, parsed.relPath);
              const status = await readFrontMatterStatus(mdPath);
              if (status !== "active") continue;
              seen.add(item.file);
              wisdom.push({ ...item, reason: "wisdom-active" });
              if (wisdom.length >= wisdomN) break;
            }
          }

          const primaryScoped = primaryList.filter(inScope);
          const primaryEnriched = await enrichSearchList(cfg, primaryScoped, reasonsBySession);
          const relatedEnriched = await enrichSearchList(cfg, related, reasonsBySession);
          const wisdomEnriched = await enrichSearchList(cfg, wisdom, reasonsBySession);

          const payload = {
            query,
            scope: opts.global ? "global" : "default",
            collection: cfg.qmdCollection,
            primary: primaryEnriched,
            related: relatedEnriched,
            wisdom: wisdomEnriched,
          };

          if (opts.json) {
            console.log(JSON.stringify(payload, null, 2));
            return;
          }

          console.log(`Query: ${query}`);
          console.log(`Collection: ${cfg.qmdCollection}`);
          console.log(`Scope: ${opts.global ? "global" : "default"}`);
          console.log("");
          console.log("Primary:");
          if (primaryEnriched.length === 0) {
            console.log("- (no results)");
          } else {
            for (const item of primaryEnriched) {
              const tags = Array.isArray(item.tags) && item.tags.length ? item.tags.join(",") : "none";
              const imp = item.importance || "low";
              console.log(`- [session:${item.session_id || "n/a"}] [TAGS:${tags}] [IMP:${imp}] ${item.file} | score=${item.score ?? "n/a"}`);
              if (item.snippet) console.log(`  ${String(item.snippet).replace(/\s+/g, " ").slice(0, 220)}`);
              const why = previewReasons(item.reasons);
              if (why) console.log(`  reasons: ${why}`);
            }
          }
          if (opts.withRelated) {
            console.log("");
            console.log("Related:");
            if (relatedEnriched.length === 0) {
              console.log("- (no related results)");
            } else {
              for (const item of relatedEnriched) {
                const tags = Array.isArray(item.tags) && item.tags.length ? item.tags.join(",") : "none";
                const imp = item.importance || "low";
                console.log(`- [session:${item.session_id || "n/a"}] [TAGS:${tags}] [IMP:${imp}] ${item.file} | reason=${item.reason || "n/a"} | score=${item.score ?? "n/a"}`);
                if (item.snippet) console.log(`  ${String(item.snippet).replace(/\s+/g, " ").slice(0, 220)}`);
                const why = previewReasons(item.reasons);
                if (why) console.log(`  reasons: ${why}`);
              }
            }
          }
          if (opts.withWisdom) {
            console.log("");
            console.log("Wisdom:");
            if (wisdomEnriched.length === 0) {
              console.log("- (no wisdom results)");
            } else {
              for (const item of wisdomEnriched) {
                const tags = Array.isArray(item.tags) && item.tags.length ? item.tags.join(",") : "none";
                const imp = item.importance || "low";
                console.log(`- [session:${item.session_id || "n/a"}] [TAGS:${tags}] [IMP:${imp}] ${item.file} | reason=${item.reason || "n/a"} | score=${item.score ?? "n/a"}`);
                if (item.snippet) console.log(`  ${String(item.snippet).replace(/\s+/g, " ").slice(0, 220)}`);
                const why = previewReasons(item.reasons);
                if (why) console.log(`  reasons: ${why}`);
              }
            }
          }
        });

      cmd
        .command("sync-thought <topic>")
        .description("Build cross-session thought archive from primary + related memory")
        .option("--global", "Search across all sessions (default true)")
        .option("--session <id>", "Limit to one session id")
        .option("--top-n <n>", "Primary results count", "8")
        .option("--related-n <n>", "Related results count", "12")
        .option("--expires-after <dur>", "Expiration duration, e.g. 7d/30d", "7d")
        .option("--refresh", "Refresh latest active archive of this topic")
        .option("--qmd-bin <bin>", "qmd binary path")
        .option("--collection <name>", "qmd collection name (default memory-sessions)")
        .option("--archive-root <path>", "Thought archive root")
        .option("--json", "Output JSON")
        .action(async (topic, opts) => {
          const cfg = createResolvedConfig(api.pluginConfig);
          if (opts.qmdBin) cfg.qmdBin = opts.qmdBin;
          if (opts.collection) cfg.qmdCollection = opts.collection;
          if (opts.archiveRoot) cfg.thoughtArchiveRoot = resolveUserPath(opts.archiveRoot);
          const topN = Math.max(1, Number(opts.topN || 8));
          const relatedN = Math.max(1, Number(opts.relatedN || 12));
          const expiresAfter = String(opts.expiresAfter || "7d");
          const expDays = parseDurationDays(expiresAfter);
          if (!expDays) throw new Error(`invalid --expires-after: ${expiresAfter}`);

          const primaryRaw = await runQmdJson(cfg.qmdBin, [
            "search",
            String(topic),
            "--json",
            "-n",
            String(topN),
            "-c",
            cfg.qmdCollection,
          ]);
          let primary = Array.isArray(primaryRaw) ? primaryRaw : [];
          if (opts.session) {
            const sid = String(opts.session).trim();
            primary = primary.filter((x) => String(x?.file || "").includes(sid));
          }

          const vecRaw = await runQmdJson(cfg.qmdBin, [
            "vsearch",
            String(topic),
            "--json",
            "-n",
            String(relatedN * 2),
            "-c",
            cfg.qmdCollection,
          ]).catch(() => []);
          let related = Array.isArray(vecRaw) ? vecRaw : [];
          if (opts.session) {
            const sid = String(opts.session).trim();
            related = related.filter((x) => String(x?.file || "").includes(sid));
          }

          const seen = new Set(primary.map((x) => x?.file).filter(Boolean));
          const relatedOut = [];
          for (const item of related) {
            if (!item?.file || seen.has(item.file)) continue;
            seen.add(item.file);
            relatedOut.push({ ...item, reason: "semantic-neighbor" });
            if (relatedOut.length >= relatedN) break;
          }
          related = relatedOut;

          const horizonDates = [];
          const sessions = new Set();
          for (const item of [...primary, ...related]) {
            const { relPath } = parseCollectionAndRel(item.file);
            if (relPath) {
              const sid = relPath.match(/([0-9a-f-]{36})/)?.[1];
              if (sid) sessions.add(sid);
            }
            for (const d of extractDateHints(item.snippet)) horizonDates.push(d);
          }
          let dataHorizon = "unknown";
          const parsedDates = horizonDates.map(parseLocalYmd).filter(Boolean);
          if (parsedDates.length) {
            parsedDates.sort(compareYmd);
            const a = parsedDates[0];
            const b = parsedDates[parsedDates.length - 1];
            const fmt = (x) => `${x.y}-${String(x.m).padStart(2, "0")}-${String(x.d).padStart(2, "0")}`;
            dataHorizon = `${fmt(a)} to ${fmt(b)}`;
          }

          const now = nowIso();
          const topicSlug = normalizeTopic(topic);
          const topicDir = path.join(cfg.thoughtArchiveRoot, topicSlug);
          await fsp.mkdir(topicDir, { recursive: true });
          let targetPath = "";
          if (opts.refresh) {
            const all = await walkFiles(topicDir);
            const candidates = all
              .filter((p) => path.basename(p).startsWith(`${topicSlug}_`) && p.endsWith(".md"))
              .sort();
            if (candidates.length) {
              targetPath = candidates[candidates.length - 1];
            }
          }
          if (!targetPath) {
            targetPath = path.join(topicDir, `${topicSlug}_${localStamp(now, cfg.timezone)}.md`);
          }

          const meta = {
            topic: String(topic),
            generatedAt: formatLocalDateTime(now, cfg.timezone),
            status: "active",
            expiresAfter,
            dataHorizon,
            sessionsInvolved: sessions.size,
            evidenceCount: primary.length + related.length,
          };

          const markdown = buildThoughtMarkdown(meta, uniqueByFile(primary), uniqueByFile(related));
          await fsp.writeFile(targetPath, markdown, "utf-8");

          const result = {
            topic: String(topic),
            archivePath: targetPath,
            refresh: Boolean(opts.refresh),
            collection: cfg.qmdCollection,
            primaryCount: primary.length,
            relatedCount: related.length,
            sessionsInvolved: sessions.size,
            dataHorizon,
            expiresAfter,
          };
          if (opts.json) {
            console.log(JSON.stringify(result, null, 2));
            return;
          }
          console.log(JSON.stringify(result, null, 2));
        });
    });
  },
};
