# soul-mirror-scribe

把 `sessions/*.jsonl` 转成两套 Markdown：
- 摘要馆（给 qmd 默认索引）
- 档案库（带 `<details>` 原始 JSON，排障时再查）

## 目录约定
默认输出：
- 摘要馆：`~/clawd/memory/sessions/YYYY-MM/YYYY-MM-DD/YY-MM-DD-<session-id>.md`
- 档案库：`~/clawd/memory/sessions-archive/YYYY-MM/YYYY-MM-DD/YY-MM-DD-<session-id>.md`

默认输入与状态：
- Sessions：`~/.openclaw/agents/main/sessions/*.jsonl`
- State：`~/.openclaw/memory/soul-mirror-scribe.state.json`
- Tag Rules：`~/clawd/memory/state/session_tag_rules.json`
- Tag Overrides：`~/clawd/memory/state/session_tag_overrides.json`
- Tag Reason Ledger：`~/clawd/memory/state/tag_reason_ledger.jsonl`
- Timezone：`Asia/Shanghai`（可配置）

## 启用
```bash
openclaw plugins enable soul-mirror-scribe
```

`~/.openclaw/openclaw.json` 中插件路径应包含：
```json
"plugins": {
  "load": {
    "paths": [
      "/Users/hackmac/clawd/plugin/soul-mirror-scribe"
    ]
  }
}
```

## 命令
查看状态：
```bash
openclaw soul-mirror status
```

全量扫描：
```bash
openclaw soul-mirror scan --full
```

增量扫描：
```bash
openclaw soul-mirror scan
```

实时追加（轮询）：
```bash
openclaw soul-mirror watch --poll-ms 5000
```

手工打标（按记录序号，1-based）：
```bash
openclaw soul-mirror tag <session-id> --lines 12-15
openclaw soul-mirror tag <session-id> --lines 2,8,19-23 --tags "favorite,important_fact"
openclaw soul-mirror tag <session-id> --lines 90-95 --tags "correction,shadow_ops" --reason "指挥官当时已入睡" --fact "NO_PROXY 补丁由姐姐与影子完成"
openclaw soul-mirror correct <session-id> --lines 90-95 --note "指挥官当时已入睡，由姐姐与影子独立完成 NO_PROXY 补丁。"
openclaw soul-mirror repair
```

重写档案头总结（按 session 全部分片）：
```bash
openclaw soul-mirror summarize <session-id>
openclaw soul-mirror summarize <session-id> --tone warm
openclaw soul-mirror summarize <session-id> --agent shadow
openclaw soul-mirror summarize <session-id> --fallback-local
```

相关记忆搜索（两跳）：
```bash
openclaw soul-mirror search "吃饭"
openclaw soul-mirror search "吃饭" --global
openclaw soul-mirror search "吃饭" --with-related
openclaw soul-mirror search "吃饭" --with-related --json
openclaw soul-mirror search "吃饭" --with-wisdom --json
```

跨 session 主题联想归档：
```bash
openclaw soul-mirror sync-thought "吃饭"
openclaw soul-mirror sync-thought "吃饭" --expires-after 30d
openclaw soul-mirror sync-thought "吃饭" --refresh
openclaw soul-mirror sync-thought "吃饭" --session 84328f93-04d5-4dc8-8360-51ae2a6bd13c
```

产物路径：
- `~/clawd/memory/thought-archive/<Topic_Name>/<Topic_Name>_YYYYMMDD-HHmm.md`

## 合成馆 Collection（memory-synthesis）
默认不会把 thought-archive 加入日常搜索。仅在 `--with-wisdom` 时查询该馆，并自动过滤 `status: active`。

首次配置（或重装后）：
```bash
# 先删除同名旧集合（没有会报错，可忽略）
qmd collection remove memory-synthesis

# 新建合成馆集合
qmd collection add ~/clawd/memory/thought-archive --name memory-synthesis --mask "**/*.md"

# 更新索引
qmd update
```

查看集合：
```bash
qmd collection list
```

## 插件自带编排脚本
脚本位置：`plugin/soul-mirror-scribe/scripts/sync.sh`

```bash
cd ~/clawd/plugin/soul-mirror-scribe

# 增量转写（可透传 scan 参数）
./scripts/sync.sh scan -- --max-files 10 --quiet

# 仅更新 qmd 文件索引
./scripts/sync.sh update

# 仅执行向量嵌入
./scripts/sync.sh embed

# 串行执行 scan + update + embed
./scripts/sync.sh all
```

cron 管理：
```bash
# 安装默认计划（scan 5m / update 30m / embed 6h）
./scripts/sync.sh install-cron

# 查看当前脚本相关计划
./scripts/sync.sh show-cron

# 卸载脚本相关计划
./scripts/sync.sh uninstall-cron
```

自定义 cron 表达式：
```bash
./scripts/sync.sh install-cron \
  --scan "*/10 * * * *" \
  --update "15 * * * *" \
  --embed "40 */8 * * *"
```

## 增量稳定性（v2）
- 状态文件原子写（tmp + rename），降低中断导致状态损坏的概率。
- 单实例锁（`statePath.lock`），避免多个 `scan/watch` 并发写同一份状态与输出。
- append 幂等 marker，重复触发不会重复写入同一批消息。
- 检测源 jsonl 截断/回退后自动重建该 session 分片，避免偏移错位。

## 开始索引（推荐日常流程）
```bash
cd ~/clawd

# 1) 先把最新 session 转成 md（增量）
openclaw soul-mirror scan

# 2) 更新 qmd 文件索引（集合文件清单）
qmd update

# 3) 跑向量嵌入（语义检索）
qmd embed
```

查看索引状态：
```bash
qmd collection list
qmd status
```

## 常用参数
- `--sessions-dir <path>`：输入 JSONL 目录
- `--summary-root <path>`：摘要馆根目录
- `--archive-root <path>`：档案库根目录
- `--state-path <path>`：增量状态文件
- `--rules-path <path>`：标签规则 JSON 文件
- `--overrides-path <path>`：手工标签覆盖文件
- `--ledger-path <path>`：标签原因台账（默认 `~/clawd/memory/state/tag_reason_ledger.jsonl`）
- `--qmd-bin <bin>`：qmd 可执行文件（默认 `qmd`）
- `--collection <name>`：qmd 集合名（默认 `memory-sessions`）
- `--wisdom-collection <name>`：合成馆集合名（默认 `memory-synthesis`）
- `--archive-root <path>`：`sync-thought` 产物目录（默认 `~/clawd/memory/thought-archive`）
- `--max-files <n>`：每次最多处理 n 个文件
- `--max-text-len <n>`：单条摘要最大长度
- `--max-lines-per-chunk <n>`：单个输出 md 最多记录数（默认 80，建议 60~120）
- `--quiet`：扫描时减少输出

## 标签与重要度
- 每条摘要行会输出：`[TAGS:tag1,tag2] [IMP:high|medium|low]`
- `search` 输出也会统一展示：`[session:<id>] [TAGS:...] [IMP:...]`
- `search --global` 会跨 session 检索并保持同样的标签格式
- 时间会按配置时区输出（默认 `Asia/Shanghai`）
- 规则来自：`memory/state/session_tag_rules.json`
- 你可以直接修改关键词与标签，下一次 `scan` 会自动生效
- 示例规则模板：`plugin/soul-mirror-scribe/session_tag_rules.example.json`
- 初始化规则文件：
```bash
cp ~/clawd/plugin/soul-mirror-scribe/session_tag_rules.example.json ~/clawd/memory/state/session_tag_rules.json
```

## 双层模板（给 qmd 更友好）
- 摘要馆每个增量块会先输出结构化摘要：`[HIGHLIGHT] [DECISION] [TODO] [RISK] [CORRECTION]`
- 然后再输出完整逐行记录（仍保留 `[TAGS] [IMP]`）
- 档案库继续保留完整记录 + `<details>` raw json，作为排障层
- 档案库支持 `SUMMARY_START/END` 可替换块，`summarize` 命令会只替换这个块
- `summarize` 默认调用 OpenClaw 内部 `agent --local --json` 生成摘要，失败时自动回退本地摘要器

## 建议的 qmd 接入
1. qmd 默认只索引 `~/clawd/memory/sessions`
2. 需要排障时，临时把 `~/clawd/memory/sessions-archive` 加入索引
