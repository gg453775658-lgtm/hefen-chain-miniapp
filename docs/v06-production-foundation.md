# v0.6 生产地基文档（批次 A）

范围：记录河粉工厂连锁小程序演示系统 v0.6 批次 A 的工程化与运维地基建设，包含 CI 自动化检查（XW-503）、本地数据备份与恢复（XW-504）、审计日志地基（XW-505），以及后续批次未完成项规划。

说明：当前版本仍处于本地模拟演示阶段，**模拟资金标记保持不变**，所有金额在后端均以**整数分**存储与运算，对外显示统一使用**人民币元**（不裸用货币符号），**未接入真实支付**，且坚持零第三方 npm 依赖（仅使用 Node.js 内置模块）。

---

## 1. 批次 A 交付清单

| 编号 | 模块 | 交付文件 | 核心能力 |
|---|---|---|---|
| XW-503 | 持续集成 CI | `.github/workflows/ci.yml` | push 到 `XCXxunwei` 及 PR 触发，Node 22 环境下运行 `npm run check` 与 `npm test`，无 secrets、无部署步骤 |
| XW-504 | 备份与恢复 | `server/state-validate.mjs`、`server/locks.mjs`、`scripts/backup.mjs`、`scripts/restore.mjs`、`server/index.mjs`、`package.json` | 共享 `schema=1` 与核心集合深层元素校验（backup/restore/服务启动加载共用）、文件名内嵌 SHA-256 完整性校验、备份目录独占任务锁（覆盖创建+回读校验+轮转，有界等待超时报错）、服务端与 restore 共享独占锁（`wx` + 原子接管残留死锁，锁路径固定由数据文件推导防绕过）、恢复前自动快照与原子替换 |
| XW-505 | 审计日志地基 | `server/audit.mjs`、`server/index.mjs` | append-only JSON Lines 审计日志（`.data/audit.log`），记录 8 类敏感操作事件，按事件字段白名单过滤、敏感键/正则兜底脱敏、目录 `0700`/文件 `0600` 权限、写入失败不阻断业务并通过 `/api/health` 暴露失败计数与状态 |
| 测试与文档 | 回归与说明 | `tests/ci-workflow.test.mjs`、`tests/backup-restore.test.mjs`、`tests/audit-log.test.mjs`、`docs/v06-production-foundation.md` | 覆盖 CI 配置校验、备份恢复闭环/校验/锁/轮转边界、审计日志全链路/脱敏/权限/失败可观测 |

---

## 2. XW-503 CI 自动化检查

工作流文件位于 `.github/workflows/ci.yml`：

- **触发条件**：推送至 `XCXxunwei` 分支（`push.branches: [XCXxunwei]`）以及所有 Pull Request（`pull_request`）。
- **运行环境**：`ubuntu-latest` + Node.js 22（`actions/setup-node@v4`）。
- **执行步骤**：
  1. `npm run check`：对服务端、脚本、试点模型、测试及前端文件执行 `node --check` 语法检查。
  2. `npm test`：执行 `node --test tests/*.test.mjs pilot/*.test.mjs` 全量自动化测试。
- **安全边界**：最小权限 `contents: read`，不引用任何 GitHub Secrets，不包含部署或发布步骤。

---

## 3. XW-504 备份与恢复用法

### 3.1 备份数据（`scripts/backup.mjs`）

默认将 `.data/demo.json` 备份到 `backups/demo-YYYYMMDD-HHmmss-SSS-NN-sha256-<64位小写SHA256>.json`（北京时间时间戳 + 文件名内嵌 SHA-256 校验值）。

```bash
# 默认用法：备份 .data/demo.json 到 backups/，默认保留最近 30 份
npm run backup

# 自定义源路径、备份目录与保留份数
npm run backup -- --source .data/demo.json --dir backups --keep 30

# 或通过环境变量指定
DEMO_DB_PATH=.data/demo.json BACKUP_DIR=backups BACKUP_KEEP=14 npm run backup
```

- **严格结构校验（共享模块 `server/state-validate.mjs`）**：
  - `scripts/backup.mjs`、`scripts/restore.mjs` 与 `server/index.mjs` 启动加载统一复用 `validateDemoData`。
  - 仅允许服务端实际支持的 `schema === 1`，任何非 `1` 版本（如 `schema=2`）均拒绝。
  - 深入校验核心集合元素：`orders`、`procurement`、`ledger`、`batches` 中每个元素必须为非空对象，严格校验唯一 `id`、金额整数分字段类型与业务范围（拒绝字符串、浮点与业务不允许的负数）、状态枚举、关联 `storeId` 合法性以及明细行；同时校验 `banner`、`storeOps`、`pickupCounters` 与可选 `supply`/`inventory` 结构。
  - 服务端启动加载损坏的数据文件时直接报错退出，避免带病启动后接口返回 500。
- **SHA-256 校验方式（文件名内嵌）**：
  - 备份时对原始字节流计算 SHA-256 并内嵌至备份文件名尾部（`-sha256-<64位十六进制>.json`），单文件自包含、无需维护额外 sidecar 文件。
- **并发任务锁与落盘顺序**：
  - 对同一备份目录独占获取任务锁（`backups/.backup.lock`，`wx` 写入 PID 与锁令牌，权限 `0600`），覆盖“读取校验 → 独占落盘 → 回读校验 → 轮转删除”全过程；残留死锁可原子接管，锁被存活进程占用时按有界超时（默认 5000ms，可通过 `--lock-timeout` 或 `BACKUP_LOCK_TIMEOUT_MS` 配置）等待，超时明确报错退出不静默。
  - 备份文件使用独占创建标志（`wx`，权限 `0600`）创建并执行 `fsync` 落盘，随后回读校验 SHA-256 与内部结构无损，确认保留份数 `keep >= 1` 有效后再执行旧备份轮转。
- **轮转保护规则**：
  - 仅管理 `demo-*.json` 受管备份文件；恢复前生成的 `pre-restore-*.json` 不会被常规轮转误删。
  - **永不删除源文件本身**（即使源文件恰好位于备份目录内也强制保护）。
  - **本次新生成的备份不参与本轮删除**（即使系统时钟倒退导致新备份时间戳早于旧备份，新备份仍强制保留且返回路径真实存在）。
- **输出信息**：打印备份文件绝对路径、文件大小（bytes）、schema 版本、SHA-256 摘要、当前保留份数及本次清理的旧备份数量。
- **Git 忽略**：`backups/` 已加入 `.gitignore`，避免将本地数据快照误提交至代码仓库。

### 3.2 恢复数据（`scripts/restore.mjs`）

从指定备份文件恢复目标数据文件，采用“**校验 SHA-256 与深层结构 → 独占获取服务锁（含残留死锁原子接管）→ 自动备份当前文件 → 原子落盘替换 → 校验归属后释放锁**”五步安全流程：

```bash
# 必须先停止正在运行的演示服务，再执行恢复
npm run restore -- --from backups/demo-20261228-100000-123-00-sha256-<64位摘要>.json

# 指定目标数据文件路径与恢复前快照目录（锁路径固定推导为目标文件同目录 server.lock，禁止自定义覆盖）
npm run restore -- --from backups/demo-20261228-100000-123-00-sha256-<64位摘要>.json --target .data/demo.json --backup-dir backups

# 或通过环境变量指定
RESTORE_FROM=backups/demo-20261228-100000-123-00-sha256-<64位摘要>.json DEMO_DB_PATH=.data/demo.json npm run restore
```

- **服务与恢复完整互斥锁保护（`server/locks.mjs`）**：
  - 锁路径固定由目标数据文件路径推导为 `<dirname(dbPath)>/server.lock`，**禁止**通过 `--lock`、选项 `lockPath` 或环境变量 `SERVER_LOCK_PATH` 传入空路径或自定义错误路径绕过。
  - `node server/index.mjs` 启动时**先**以 `wx` 独占获取 `server.lock`（记录 `pid`、启动时间、`token`、`owner`、`dbPath`）再加载数据与监听；同一数据文件启动第二个实例时立即报错退出，退出时仅在 `pid` 与 `token` 一致时才删除自身持有的锁。
  - `scripts/restore.mjs` 恢复时**独占获取并持有同一把 `server.lock` 至原子落盘完成**；服务运行中拒绝恢复，恢复持锁期间拒绝服务启动。
  - 若锁文件残留且对应 PID 进程已退出，通过 `.reclaim` 接管锁复核并原子接管，避免并发竞态误删存活进程刚创建的新锁。
- **SHA-256 校验与旧备份策略**：
  - 恢复时从文件名提取内嵌 SHA-256 并与文件内容实际摘要比对；任何篡改或损坏均立即拒绝恢复，**原目标文件保持原样不动**。
  - **无校验值的旧备份策略：明确拒绝**。若待恢复文件缺少 `-sha256-<64位十六进制>.json` 内嵌校验值，脚本在基础结构检查后明确拒绝恢复并提示使用新版带校验备份，避免未经完整性校验的文件覆盖业务数据。
- **损坏与不兼容拦截**：若待恢复文件不存在、JSON 语法损坏、`schema !== 1` 或缺失必要业务字段/字段类型异常，脚本立即报错退出，**原目标文件保持原样不动**，也不会写入冗余的恢复前快照。
- **恢复前保护**：当目标文件已存在时，自动以独占 `wx` + `fsync` 方式将其原样备份至 `backups/pre-restore-YYYYMMDD-HHmmss-SSS-NN-sha256-<64位摘要>.json`，确保误恢复可回退。
- **原子替换**：先在目标文件同目录独占写入临时文件（权限 `0600`）并执行 `fsync`，再通过 `renameSync` 原子替换目标文件，防止进程中断导致半写损坏。

---

## 4. XW-505 审计日志格式与保留建议

### 4.1 日志位置、权限与容错观测

- **默认路径**：`.data/audit.log`（可通过环境变量 `AUDIT_LOG_PATH` 或 `createDemoServer({ auditLogPath })` 覆盖）。
- **目录自建与最小权限**：首次写入时自动递归创建父目录，并在支持 POSIX 权限的平台上将审计目录权限设为 `0700`、审计日志文件权限设为 `0600`。
- **追加只写**：采用 append-only 模式（`appendFileSync`），每行一条独立 JSON 对象（JSON Lines / `.jsonl` 风格）。
- **容错降级与可观测状态**：
  - 任何磁盘满、权限不足或路径异常均在 `server/audit.mjs` 内捕获并通过 `console.error` 输出，**绝不阻断正常业务请求**。
  - 审计记录器在内存中维护写入与失败计数（`writeCount`、`failCount`、`consecutiveFailures`、`healthy`、`lastError`、`lastErrorCode`、`lastFailureAt`、`lastSuccessAt`），并在现有 `GET /api/health` 接口中通过新增 `audit` 字段对外暴露（完整保留原有 `mode` 与 `businessDate` 字段兼容性）。

### 4.2 记录字段格式

| 字段 | 类型 | 说明 |
|---|---|---|
| `ts` | string | 北京时间 ISO 8601 时间戳（固定 `+08:00` 偏移，如 `2026-12-28T17:30:45.678+08:00`） |
| `actor` | string | 从当前有效会话提取的 `角色/账号`（如 `hq/hq-demo`、`store/store-longxu-demo`）；取不到会话时记录 `anonymous` |
| `action` | string | 标准操作标识（见下表） |
| `target` | string | 作用对象标识（如 `store:longxu`、`order:<id>`、`supply_order:<id>`、`settlement:2026-12-28`；未知自由文本做脱敏处理） |
| `detail` | object | 严格按事件白名单过滤后的结构化摘要（自由文本不原样入日志，金额保留整数分字段） |

### 4.3 已接入敏感操作与 `detail` 字段白名单

| 业务操作 | 接口 | `action` | `detail` 白名单字段 |
|---|---|---|---|
| 登录成功 | `POST /api/auth/*login` | `auth.login.success` | `role`、`storeId`、`outcome` |
| 登录失败 | `POST /api/auth/*login` | `auth.login.failure` | `role`、`usernameDigest`、`storeId`、`status`、`code`、`reason`、`outcome` |
| 登出 | `POST /api/auth/logout` | `auth.logout` | `hadSession`、`role`、`storeId` |
| 总部结算批次生成 | `POST /api/hq/settle` | `hq.settle` | `date`、`batchCount`、`batchIds`、`totalNetFen`、`simulated` |
| 采购审批通过 | `POST /api/supply/orders/:id/approval` (`approve`) | `supply.approval.approve` | `orderId`、`orderNumber`、`storeId`、`decision`、`approvalStatus`、`hasReason`、`reasonLength`、`totalFen` |
| 采购审批驳回 | `POST /api/supply/orders/:id/approval` (`reject`) | `supply.approval.reject` | `orderId`、`orderNumber`、`storeId`、`decision`、`approvalStatus`、`hasReason`、`reasonLength`、`totalFen` |
| 订单退款 | `POST /api/orders/:id/refund` | `order.refund` | `orderId`、`orderNumber`、`storeId`、`totalFen`、`priorStatus`、`alreadyRefunded`、`inventoryRestored`、`inventoryReturnReason` |
| 门店营业开关变更 | `POST /api/store/status` | `store.status.change` | `storeId`、`previousIsOpen`、`isOpen` |

示例记录（JSON Lines）：

```json
{"ts":"2026-12-28T10:00:00.000+08:00","actor":"anonymous","action":"auth.login.failure","target":"role:hq","detail":{"role":"hq","usernameDigest":"hq***#a1b2c3d4","storeId":null,"status":401,"code":null,"reason":"账号或密码错误","outcome":"failure"}}
{"ts":"2026-12-28T10:00:05.000+08:00","actor":"hq/hq-demo","action":"supply.approval.reject","target":"supply_order:9f1a...","detail":{"orderId":"9f1a...","orderNumber":"CG261228-0002","storeId":"longxu","decision":"reject","approvalStatus":"rejected","hasReason":true,"reasonLength":6,"totalFen":12000}}
{"ts":"2026-12-28T11:00:00.000+08:00","actor":"hq/hq-demo","action":"hq.settle","target":"settlement:2026-12-28","detail":{"date":"2026-12-28","batchCount":2,"batchIds":["..."],"totalNetFen":11200,"simulated":true}}
```

### 4.4 敏感信息脱敏规则

1. **按事件字段白名单过滤**：`server/audit.mjs` 内置 `AUDIT_DETAIL_WHITELIST`，所有已注册审计事件仅保留白名单字段，其余字段自动丢弃。
2. **自由文本隔离**：
   - 登录失败不落盘用户输入用户名原文，统一转为截断/SHA-256 摘要（`usernameDigest`，含敏感模式或短串直接记 `redacted#<8位摘要>`）；未知 `storeId` 亦做摘要脱敏。
   - 采购审批备注不落盘原文，仅记录业务记录 `orderId`、`hasReason` 与字符长度 `reasonLength`。
3. **敏感键剔除 + 正则值兜底**：
   - 深度遍历对象与数组，自动剔除键名匹配 `session_key`、`AppSecret`、`password`/`pass`/`pwd`、`secret`、`token`、`authorization`、`bearer`、`cookie`、`credential`、`private_key`、`access_key`、`api_key`、`rawBody`、`requestBody`、`idCard`/`identity`、`phone`/`mobile`（不区分大小写）的字段。
   - 对所有字符串值（含 `actor`、`target`、`detail` 及嵌套字段）执行正则兜底脱敏，自动替换 `session_key`、`AppSecret`、`token`、`password`、`Bearer`/JWT、15/18 位身份证号与 11 位中国大陆手机号样式内容，并限制嵌套深度、键数量与字符串长度。

### 4.5 保留与轮转建议

1. **轮转策略**：生产化部署时建议使用系统 `logrotate`（`copytruncate` 或按月切分，单文件上限如 50 MB）对 `.data/audit.log` 进行归档压缩。
2. **保留周期**：财务结算、退款与采购审批相关审计日志建议本地热存至少 90 天、只读归档保留不少于 180 天（正式接入财务合规要求后按审计制度延长至 1–3 年）。
3. **防篡改与权限**：日志目录保持 `0700`、文件保持 `0600` 最小权限，归档后同步只读备份至异地存储或集中日志服务，避免与业务数据同盘单点丢失。

---

## 5. 未完成项（后续批次规划）

以下生产级基础设施能力尚未在批次 A 实施，按计划延后至后续批次推进：

- **XW-501 数据库迁移（待批次 B）**：
  - 将当前单文件 JSON 状态存储（`.data/demo.json`）迁移至关系型数据库（如 PostgreSQL / SQLite 过渡方案），补齐事务一致性、并发锁、索引查询、迁移脚本（migrations）与备份恢复对接。
- **XW-502 细粒度 RBAC 权限体系（待批次 C）**：
  - 从当前“单总部全门店管理员 + 门店独立账号 + 配送员”的环境变量/内存会话模型升级为完整 RBAC：角色与权限矩阵、区域/分店分级授权、账号生命周期管理（禁用/改密/强制下线）与持久化会话存储。
