// @ts-nocheck
import fs from "node:fs";
import fsp from "node:fs/promises";
import os from "node:os";
import path from "node:path";

const DEFAULT_SESSIONS_DIR = "~/.openclaw/agents/main/sessions";
const DEFAULT_SUMMARY_ROOT = "~/clawd/memory/sessions";
const DEFAULT_ARCHIVE_ROOT = "~/clawd/memory/sessions-archive";
const DEFAULT_STATE_PATH = "~/.openclaw/memory/soul-mirror-scribe.state.json";
const DEFAULT_POLL_MS = 5000;
const DEFAULT_MAX_TEXT_LEN = 420;
const DEFAULT_MAX_LINES_PER_CHUNK = 80;

function resolveUserPath(input) {
  if (!input) return input;
  if (input.startsWith("~")) return path.join(os.homedir(), input.slice(1));
  return path.resolve(input);
}

function nowIso() {
  return new Date().toISOString();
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

function ymdParts(iso) {
  const d = new Date(iso);
  const yyyy = String(d.getFullYear());
  const mm = String(d.getMonth() + 1).padStart(2, "0");
  const dd = String(d.getDate()).padStart(2, "0");
  const yy = yyyy.slice(-2);
  return { yyyy, mm, dd, yy };
}

function sessionIdFromRel(relPath) {
  return path.basename(relPath, ".jsonl");
}

function toOutputPaths(summaryRoot, archiveRoot, relPath, firstIso, partIndex) {
  const sid = sessionIdFromRel(relPath);
  const d = ymdParts(firstIso || nowIso());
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

function summaryLine(rec) {
  const ts = new Date(rec.ts).toISOString().slice(11, 19);
  const role = rec.role || "unknown";
  const body = rec.content || "(empty)";
  if (rec.toolName) return `- [${ts}] ${role}/${rec.toolName}: ${body}`;
  return `- [${ts}] ${role}: ${body}`;
}

function archiveBlock(rec) {
  const ts = new Date(rec.ts).toISOString();
  const hdr = `### ${ts} | ${rec.role}${rec.toolName ? `/${rec.toolName}` : ""}${rec.isError ? " | ERROR" : ""}`;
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
    "## 核心对话片段",
    "",
  ].join("\n");
}

function archiveHeader() {
  return [
    "# 会话完整档案",
    "",
    "## 逐条记录",
    "",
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

async function writeState(statePath, state) {
  await ensureDirForFile(statePath);
  const payload = {
    files: state.files || {},
    updatedAt: nowIso(),
  };
  await fsp.writeFile(statePath, JSON.stringify(payload, null, 2), "utf-8");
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
  if (startOffset >= size) {
    return { lines: [], nextOffset: size, mtimeMs: stat.mtimeMs, size };
  }
  const fh = await fsp.open(filePath, "r");
  try {
    const len = size - startOffset;
    const buffer = Buffer.alloc(len);
    await fh.read(buffer, 0, len, startOffset);
    const text = buffer.toString("utf-8");
    const lines = text.split(/\r?\n/).filter((x) => x.trim().length > 0);
    return { lines, nextOffset: size, mtimeMs: stat.mtimeMs, size };
  } finally {
    await fh.close();
  }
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
    full,
    logger,
  } = opts;

  const abs = path.join(sessionsDir, relPath);
  const prev = state.files[relPath] || { offset: 0, lines: 0 };
  const startOffset = full ? 0 : Number(prev.offset || 0);
  const delta = await readDeltaLines(abs, startOffset);
  if (delta.lines.length === 0) {
    state.files[relPath] = {
      offset: delta.nextOffset,
      lines: prev.lines || 0,
      mtimeMs: delta.mtimeMs,
      size: delta.size,
    };
    return { relPath, newLines: 0, skipped: true };
  }

  const normalized = [];
  for (const line of delta.lines) {
    const obj = safeJsonParse(line);
    if (!obj) continue;
    const rec = normalizeRecord(obj);
    if (!rec) continue;
    // Override max text length at runtime
    if (rec.content && rec.content.length > maxTextLen) {
      rec.content = `${rec.content.slice(0, maxTextLen)} ...`;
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

  const totalLines = Number(prev.lines || 0) + normalized.length;
  const startLineIndex = Number(prev.lines || 0);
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
    const out = toOutputPaths(summaryRoot, archiveRoot, relPath, partFirstTs, partIndex);

    await ensureDirForFile(out.summaryPath);
    await ensureDirForFile(out.archivePath);

    if (full || !fs.existsSync(out.summaryPath)) {
      const fm = buildFrontMatter({
        sessionId: out.sessionId,
        relPath,
        mode: "summary",
        updatedAt: nowIso(),
        lineCount: totalLines,
        firstTs: partFirstTs,
        lastTs: partLastTs,
      });
      await fsp.writeFile(out.summaryPath, `${fm}${summaryHeader()}`, "utf-8");
    }
    if (full || !fs.existsSync(out.archivePath)) {
      const fm = buildFrontMatter({
        sessionId: out.sessionId,
        relPath,
        mode: "archive",
        updatedAt: nowIso(),
        lineCount: totalLines,
        firstTs: partFirstTs,
        lastTs: partLastTs,
      });
      await fsp.writeFile(out.archivePath, `${fm}${archiveHeader()}`, "utf-8");
    }

    const summaryText = partRecords.map(summaryLine).join("\n") + "\n";
    const archiveText = partRecords.map(archiveBlock).join("\n") + "\n";
    await fsp.appendFile(out.summaryPath, summaryText, "utf-8");
    await fsp.appendFile(out.archivePath, archiveText, "utf-8");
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

async function runScan(opts) {
  const {
    sessionsDir,
    summaryRoot,
    archiveRoot,
    statePath,
    full,
    maxFiles,
    maxTextLen,
    maxLinesPerChunk,
    logger,
  } = opts;

  const state = await readState(statePath);
  if (full) state.files = {};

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
    totalFiles: target.length,
    totalNewLines,
    errors,
  };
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
        .action(async (opts) => {
          const cfg = createResolvedConfig(api.pluginConfig);
          if (opts.statePath) cfg.statePath = resolveUserPath(opts.statePath);
          const state = await readState(cfg.statePath);
          const files = Object.keys(state.files || {});
          console.log(JSON.stringify({
            sessionsDir: cfg.sessionsDir,
            summaryRoot: cfg.summaryRoot,
            archiveRoot: cfg.archiveRoot,
            statePath: cfg.statePath,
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
        .option("--max-text-len <n>", "Maximum summary text length per line")
        .option("--max-lines-per-chunk <n>", "Maximum records per output markdown file")
        .option("--quiet", "Reduce progress output")
        .action(async (opts) => {
          const cfg = createResolvedConfig(api.pluginConfig);
          if (opts.sessionsDir) cfg.sessionsDir = resolveUserPath(opts.sessionsDir);
          if (opts.summaryRoot) cfg.summaryRoot = resolveUserPath(opts.summaryRoot);
          if (opts.archiveRoot) cfg.archiveRoot = resolveUserPath(opts.archiveRoot);
          if (opts.statePath) cfg.statePath = resolveUserPath(opts.statePath);
          if (opts.maxTextLen) cfg.maxTextLen = parseNumber(opts.maxTextLen, cfg.maxTextLen);
          if (opts.maxLinesPerChunk) cfg.maxLinesPerChunk = parseNumber(opts.maxLinesPerChunk, cfg.maxLinesPerChunk);

          const result = await runScan({
            sessionsDir: cfg.sessionsDir,
            summaryRoot: cfg.summaryRoot,
            archiveRoot: cfg.archiveRoot,
            statePath: cfg.statePath,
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
        .option("--max-text-len <n>", "Maximum summary text length per line")
        .option("--max-lines-per-chunk <n>", "Maximum records per output markdown file")
        .action(async (opts) => {
          const cfg = createResolvedConfig(api.pluginConfig);
          if (opts.sessionsDir) cfg.sessionsDir = resolveUserPath(opts.sessionsDir);
          if (opts.summaryRoot) cfg.summaryRoot = resolveUserPath(opts.summaryRoot);
          if (opts.archiveRoot) cfg.archiveRoot = resolveUserPath(opts.archiveRoot);
          if (opts.statePath) cfg.statePath = resolveUserPath(opts.statePath);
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
    });
  },
};
