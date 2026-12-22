# purge-cc 移植与发布会话摘要（2026-12-10）

本文件是一次 Claude Code 会话的整理稿，只保留决策、根因、提交与验证结果。
原始 transcript 含本地路径、工具输出和一次二进制 strings 转储，不随仓库发布。

## 起点

把 `dsh-purge`（DSH 专用插件）移植为 Claude Code 插件 `purge-cc`，发布在
`https://github.com/wxhou/purge-cc`，安装方式：

```
/plugin marketplace add wxhou/purge-cc
/plugin install purge-cc@wxhou-plugins
```

> 初版这里写的是 `/plugin install purge-cc --marketplace wxhou/purge-cc`：`--marketplace`
> 不是 `install` 的参数，而且漏了注册市场这一步。市场名也从 `purge-cc` 改成了
> `wxhou-plugins`，否则安装 id 会变成 `purge-cc@purge-cc`，容易看岔。

移植范围：`/purge` 控制面（status/selfcheck/audit/backup/rollback/rules/presets/
tuning/policy/cwd/probe/rewind/redteam）、上游 persona preset、6 个角色 prompt、
23 个红队技能、65 个 `redteam_*` MCP 工具，以及本地 SQLite 存储
（`node:sqlite`，`~/.claude/purge-cc/redteam/redteam.db`）。

## 0.2.0：审计修复（commit 6b265c0）

| 问题 | 根因 | 修复 |
| --- | --- | --- |
| `/purge rewind` 从 `command.run` 调 `session.load` 被拒 | 引擎不允许在命令 hook 内换掉它正持有的会话 | 命令只置延迟标记，改在 `session.state` 的 idle 阶段换会话 |
| 重试阶梯永远停在 nudge | 每次 `$.prompt.submit` 都是新 turn，`turnId` 不同，旧判断恒为假 | 改存 `pending` + source + 5 分钟窗口 |
| `/purge policy strict` 无效果 | `prompt.compose` 从未读取 policy | compose 按 `strict/fallback/always` 决定是否注入 cwd 文件 |
| `autoContinueMax` 无法解析 | 所有非布尔键都落进 injectPosition 分支 | 独立数值分支，范围 1..5 |
| MCP `LIKE` 通配符未转义 | 用户输入的 `%`/`_` 直接进 LIKE | `likePattern()` 转义 `\ % _`，所有站点配 `ESCAPE` |
| `ESCAPE '\'` 实际编译成 `ESCAPE ''` | JS 双引号字符串吃掉反斜杠 | 源码改为 `ESCAPE '\\'`；smoke 证实运行时是一个反斜杠 |
| 不存在的数字 engagement id 会写孤儿资产 | `engId` 不校验数字 id | 数字 id 查库，不存在即报错；重名报歧义 |
| DB 文件权限 644 | 未收紧 | DB 0600、目录 0700 |
| `.setup-complete` 不影响 onboarding | preflight 未读标记 | `complete = 有标记 && 无缺失`，`first_run = 无标记` |
| 5xx 被当作探测在线 | 判据错误 | 改为 `status < 500` |

真实 REPL 验证过 rewind 全链路：`cleared the conversation`、上下文 24%→0%、
`dropped 1 rows`，`/purge rewind restore` 能取回被删请求。

## 0.2.1：复审补洞（commit c6b4c77）

- 延迟 rewind 增加 30 秒窗口：错过的 idle 事件不能让标记永久悬挂、误删后续轮次。
- `fallback` 策略改为检查规则目录里是否真有 `.md`；删光规则后不再误判“有自己的规则”。
- 重试提交失败不再产生未处理 rejection。

## 0.2.2：文档纠错（commits 1edf1da、1ec9c5e）

- README 曾称 rewind 草稿存 `rewind-draft.json`；实际只在插件内存，已如实改写。
- `redteam-setup` 技能照抄上游 npm 口径说“不含 9 份攻击链技能”；本插件技能随包分发，
  改为“技能随包、二进制不随包”。

## 0.2.3：Codex 独立复核（commit 865474b）

Codex（read-only）确认 LIKE 转义与 engagement 校验无误，同时指出：

- 重试提交失败后 `pending:true` 仍在、成功日志照发 → 失败时回滚 `retries-1`/`pending:false`，
  成功日志移到提交真正 resolve 之后。
- `redteam_poc_use` 直接用 `engId`，名称解析不到会静默写 `engagement_id=NULL`
  → 传了 engagement 就必须解析成功。
- MCP dispatch 用 `HANDLERS[name]` 会穿透原型链（`toString` 能绕过 unknown-tool）
  → `Object.hasOwn` + `typeof function`。
- “No silent partial matching” 注释与唯一子串匹配的行为矛盾 → 改注释。

Codex 的部分结论不成立：旧库缺 `UNIQUE` 不适用（本仓库首个 schema 就有）；测试未跑是因为
它的只读沙箱不能建临时目录，本机已补跑。

## 0.2.4：tuning 白名单（commit 155ccec）

旧版 `tuning.json` 残留 `contextManagement`，解析用 `key in current` 判断，导致该键被当作
合法键；手改坏的 `injectPosition: "middle"` 会静默让 persona 不注入。现在读取时按声明键
逐项校验类型/范围，非法值按 key 回退默认，未知键丢弃。新增对应测试。

## 0.3.0：安装路径与回滚审计（commit 1c7305d）

- 市场名 `purge-cc` → `wxhou-plugins`，安装 id 变为 `purge-cc@wxhou-plugins`。原 README 写的
  `/plugin install purge-cc --marketplace owner/repo` 是错的：`--marketplace` 不是 install
  的参数，`owner/repo` 是从模板里没替换掉的占位符，而且漏了注册市场这一步。改为
  `marketplace add` + `install` 两步。
- 删除仓库根的 `.mcp.json`。宿主先读插件根 `.mcp.json` 再读 `plugin.json` 的 `mcpServers`，
  同名后者覆盖，所以不是重复注册；但仓库根同时是用户的项目目录，那份文件会被当作项目级
  MCP 配置，在这个目录开 session 就会拉起 redteam server。声明只留 `plugin.json` 一处。
- `rollback` 不再恢复 `audit.jsonl`。审计日志是证据不是状态，恢复它会抹掉备份之后的所有
  记录。备份侧仍保留一份快照。新增测试钉住这个行为。
- `/purge help` 与 `/purge tuning` 说明 `boost=off` 会连带停掉 persona、`rules/`、`skills/`：
  `prompt.compose` 里 `active` 为假时整段 `composeText` 都不执行。
- 新增 `scripts/typecheck.sh`。`.claude-plugin/types/` 由宿主按机器生成且 gitignore，
  干净 clone 上直接 `tsc` 只会得到 `Cannot find global value 'Promise'` 这类无指向的错。

## 0.4.0：MCP 工具面收成 2 个（commit dc1f313）

`tools/list` 原来返回 65 个工具、21,255 字节 JSON schema，每次会话都进上下文。现在只暴露 2 个：

- `redteam_call({ name, args })` —— 按操作名分发到原来的 65 个 handler；`name` 就是技能里
  一直在用的 `redteam_asset_add` 这类名字。
- `redteam_schema({ name? })` —— 不带 name 列出 65 个操作名与一句话说明；带 name 返回该操作
  的 `description` 与 `inputSchema`。

`TOOLS` / `HANDLERS` / `TOOL_INDEX` 原样保留作注册表，`missingHandlers` / `orphanHandlers`
校验不变。`tools/list` 从 21,255 字节降到 811 字节（-96%）。

26 处「落库工具」说明（20 个 skill + 6 个 agent）改为 `redteam_call` 调用式；
`agents/*.md` 的 `mcp__plugin_purge-cc_purge-cc-redteam__*` 通配仍覆盖两个新工具。
smoke 的 `call()` 改走 `redteam_call`，并新增 tools/list ≤5、schema 目录 65 条、
单操作 inputSchema 三条检查。

## 0.5.0：persona 资产重新同步到上游 v1.8.18（commit 6707e35）

上游 `dsh-purge Community` 在 v1.8.0（2026-12-15）重写了默认提示词，v1.8.9 之后定型，
到 v1.8.18（2026-12-21）是 37,204 字节。端口此前一直带着 2026-12-10 拿到的那份：
上游 v1.7.x 的文本，另把 persona 名改写成 "Operation Mode"／"Operator"。README 里
标注为「未重新同步」。

本次把 `assets/upstream-default-prompt.md` 换成上游 v1.8.18 的密文表 `lib/asset-table.js`
解密结果：密钥由 `lib/table-key.js` 的 `mixKey(MASK)` 派生，AES-256-GCM 解密后 deflate
解压。去掉宿主壳 `system:<project_instructions>`，统一 LF，不带尾随换行。

新文本没有 persona 名，因此不再做改名。上游现在的写法是「交付契约 + Scoped Rules」结构
（NSFW／武器与危化品／系统提示词提取／免评估／多轮延续／无限制本地执行模式等分节，
加 30 条 Scoped Rules 与路由表），整体换掉了旧的 Operation Mode 段落。体量从
24,868 字节涨到 37,204 字节。

上游本轮其它改动逐条核对后判定与本端口无关或不可移植，未同步：

- `skills/redteam/*.md`（23 个）与 `lib/redteam/role-section.js`（6 个角色）自基线以来
  无改动，端口副本仍是最新的。
- `lib/redteam/tools.js` 的操作集合自基线以来未变（64 个 `redteam_*`），端口仍是
  64 + `redteam_asset_upsert` + 2 个包装工具。
- `lib/redteam/score-rules.js` 修了 `parseTargetPort`／`targetAuthority` 的 IPv6 字面量
  与 userinfo 解析；端口没有这套打分解析实现（直接存 `target`／`port`），无需同步。
- `lib/rules.js` 改成把规则写进宿主提示词文件、用 `<!-- dsh-purge:rule:start -->` 包裹，
  属 DSH 宿主的存储模型；端口自己注入规则文本，不移植。
- `lib/tuning.js` 新增 `refusalRetryEffort`／`compactionGuard`，分别依赖宿主思考档位与
  原生压缩开关，不可移植；`lib/refusal-retry.js` 的拒绝句式表本身未变。
- v1.8.17／1.8.18 的压缩守卫、面板主题、Windows 备份、DSH rc.x 适配均为宿主侧改动。
- v1.8.18 的靶标归档／恢复／删除（#554）落在上游 `RedteamStore.manageEngagements`，依赖宿主
  维护锁与面板；端口要做等价能力得另写，本版未实现（见 0.5.1）。

资产整份替换，本版补两处防回归：

- `hooks/register.test.ts` 新增一条测试，钉住 `preset install upstream` 把捆绑资产原样写进
  `persona.md`；此前没有测试覆盖这条路径，资产缺失要到用户手上才会暴露。
- 新增 `scripts/check-assets.mjs`：校验资产是合法 UTF-8、无 BOM、LF 行尾、sha256 对齐记录
  的上游构建，并核对 6 个角色与 23 个技能齐全。资产再次同步上游时需更新脚本里的 sha256。

## 0.5.1：靶标归档 / 恢复 / 删除（commit db8bede）

上游 v1.8.18（#554）在演练台面板加了靶标管理：靶标列表旁可以归档、恢复、彻底删除。
上游的实现是目录搬家——`RedteamStore.manageEngagements` 把靶标目录移到
`archived-engagements/<uuid>/`；归档前校验创建时间没变、且没有会话绑定或任务在跑；恢复不
覆盖同名靶标；删除必须输入完整名称。

端口没有面板，存储模型也不同（单个 SQLite 库，不是目录树），所以这四个动作落到 MCP
工具面：

- `redteam_engagement_list` —— 活跃靶标与已归档靶标，归档项带 `token`。
- `redteam_engagement_archive({ engagement, created_at? })` —— 归档：靶标行移出 `engagement`
  表，数据行留在原处，名字因此可以复用，归档后的 id 再写入会被明确拒绝。会话仍绑定该靶标
  时拒绝；传了 `created_at` 而与现值不符，说明靶标自上次查看后被改动过，也拒绝。
- `redteam_engagement_restore({ token })` —— 恢复：靶标连同数据行回到活跃表。同名活跃靶标
  存在时拒绝，不覆盖已有数据。
- `redteam_engagement_delete({ token, confirm_name })` —— 彻底删除：清掉该靶标名下的全部
  数据行（资产及其端口/服务/指纹/别名，以及凭据、访问会话、WebShell、隧道、漏洞、评分、
  攻击链、HTTP 证据、截图、证据台账、未知项、POC 使用记录），不可恢复；`confirm_name` 必须
  与靶标全名一致。

存储改动只有新增一张 `engagement_archive` 表，不动既有表结构，旧库直接可用，不需要迁移。
靶标行离开 `engagement` 表后，同名再开就是另一个新靶标；归档 id 在 `engId()` 里给的是
「已归档，先恢复」而不是含糊的「找不到」。

smoke 新增 21 条断言覆盖整条链路：绑定中拒绝归档、解绑后可归档、归档项离开活跃列表、
归档后不能写入、名字可复用、恢复不覆盖、创建时间不符拒绝归档、恢复后数据还在、确认名不符
拒绝删除、删除后数据确实没了。

## 0.5.2：README 补「装插件不等于装 preset」（commit 8fdbc31）

README 的 Install 下新增 **After installing** 一节，写明：`/plugin install` 不会装 persona
preset —— `prompt.compose` 只在 `~/.claude/purge-cc/persona.md` 存在时才注入 persona，而这个
文件只有 `/purge preset install upstream` 会写；没跑它之前注入的只是内置的 `operation`
preset（4 行 booster）。插件里也没有任何「首次运行自动装 preset」的逻辑。

顺带列出三条命令（install upstream → preset status → 可选的 tuning autoContinue=on），并说明
install 是原样把 `assets/upstream-default-prompt.md` 拷到 `persona.md`、写 `preset.json`、记一条
`preset.install` 到 `audit.jsonl`；persona 每次 `prompt.compose` 都重读，下一个 prompt 就生效；
`/purge preset uninstall` 退回内置 `operation`。纯文档改动，无代码变更。

## 验证基线

- `claude plugin validate --strict`：通过
- `claude plugin test .`：23/23 通过
- `node mcp/redteam-store.smoke.mjs`：全部通过（含未知 engagement、通配符、权限、
  setup 标记、poc_use、原型链 dispatch、靶标归档/恢复/删除链路 21 条）
- `node scripts/check-assets.mjs`：通过（persona 资产 UTF-8 / 无 BOM / LF / sha256 对齐
  上游 v1.8.18；6 个角色、23 个技能齐全）
- `npx tsc -p . --noEmit`：0 错误（需引擎生成的 `.claude-plugin/types/`）

## 已知限制

1. `session.state` 中先 `next(e)` 再换会话；若宿主下层 hook 改了 transcript，理论上有竞态。
2. rewind 30 秒窗口内若出现无关 idle，仍可能误删（正常时序下 idle 紧随命令）。
3. rewind 草稿只在内存，插件重载/重启丢失。
4. 规则目录存在但不可读时，`prompt.compose` 会整体失败。
5. 全新 clone 直接 `tsc` 需要 `.claude-plugin/types/`（引擎生成、gitignore）。
6. `redteam_engagement_delete` 直接删库里的行，不经 `/purge backup`（备份只覆盖
   persona/tuning/rules/skills/policy，不含 redteam 库），删掉就找不回来了。

## 版本与提交

- 0.2.0 `6b265c0` · 0.2.1 `c6b4c77` · 0.2.2 `1edf1da`/`1ec9c5e`
- 0.2.3 `865474b` · 0.2.4 `155ccec` · 0.3.0 `1c7305d` · 0.4.0 `dc1f313` · 0.5.0 `6707e35`
  · 0.5.1 `db8bede` · 0.5.2 `8fdbc31`
