# v0.6 生产地基文档（批次 A + 批次 B + 批次 C）

范围：记录河粉工厂连锁小程序演示系统 v0.6 的工程化与生产地基建设，包含批次 A 的 CI 自动化检查（XW-503）、本地数据备份与恢复（XW-504）、审计日志地基（XW-505），批次 B 的 SQLite 数据库框架（XW-501），批次 C 的订单/库存/采购/结算全事务迁移与双读/回滚闸门，以及后续批次未完成项规划。

说明：当前版本仍处于本地模拟演示阶段，**模拟资金标记保持不变**，默认存储后端仍为 `json` 以保持零风险兼容并支持安全回退，可通过环境变量 `STORAGE_BACKEND=sqlite` 切换至 SQLite 全事务路径；所有金额在后端均以**整数分**存储与运算，对外显示统一使用**人民币元**（不裸用货币符号），**未接入真实支付**，且坚持零第三方 npm 依赖（仅使用 Node.js 内置模块，含 `node:sqlite`）。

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
| `actor` | string | 从当前有效会话提取的 `角色/账号`（如 `hq/[示例]隔离账号`、`store/[示例]隔离账号`）；取不到会话时记录 `anonymous` |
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
{"ts":"2026-12-28T10:00:05.000+08:00","actor":"hq/[示例]隔离账号","action":"supply.approval.reject","target":"supply_order:9f1a...","detail":{"orderId":"9f1a...","orderNumber":"CG261228-0002","storeId":"longxu","decision":"reject","approvalStatus":"rejected","hasReason":true,"reasonLength":6,"totalFen":12000}}
{"ts":"2026-12-28T11:00:00.000+08:00","actor":"hq/[示例]隔离账号","action":"hq.settle","target":"settlement:2026-12-28","detail":{"date":"2026-12-28","batchCount":2,"batchIds":["..."],"totalNetFen":11200,"simulated":true}}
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

## 5. 批次 B：XW-501 SQLite 数据库框架

依据 GPT 架构审查结论（单实例单直营店阶段以 SQLite 过渡、PostgreSQL 推迟至 v0.7 强制切换），批次 B 仅建设数据库核心地基与仓储示例，**不切换现有 JSON 业务读写路径**，确保现有业务与全部回归测试继续零改动通过。

### 5.1 目录结构与模块职责

```text
server/db/
├── connection.mjs                  # SQLite 连接管理、PRAGMA 强制开启、引擎版本查询、node:sqlite 可用性硬校验
├── transaction.mjs                 # 事务助手（BEGIN IMMEDIATE、失败回滚、SAVEPOINT 嵌套、严禁异步/网络等待）
├── migrate.mjs                     # 迁移执行器（schema_migrations、SHA-256 篡改校验、失败停启动、幂等执行）
├── index.mjs                       # 数据库框架统一导出入口
├── migrations/
│   ├── 001_organizations_stores.sql        # organizations, stores
│   ├── 002_auth_rbac_sessions.sql          # users, user_identities, roles, permissions, role_permissions, user_role_scopes, sessions
│   ├── 003_catalog_recipes.sql             # products, product_variants, store_products, ingredients, recipes, recipe_items
│   ├── 004_orders.sql                      # orders, order_items, order_events
│   ├── 005_inventory_batches.sql           # inventory_balances, inventory_reservations, inventory_movements, inventory_batches, batch_movements
│   ├── 006_procurement_supply.sql          # purchase_orders, purchase_items, purchase_approvals, shipments, purchase_receipts, receipt_items, purchase_discrepancies, discrepancy_events
│   ├── 007_payments_ledger_settlement.sql  # payment_intents, payment_transactions, refunds, ledger_entries, settlement_batches, settlement_items
│   └── 008_idempotency_audit.sql           # idempotency_keys, audit_logs
└── repositories/
    ├── stores.mjs                  # 组织与门店仓储示例（参数绑定、零直连 node:sqlite）
    ├── orders.mjs                  # 订单/明细/事件仓储示例（含事务封装与参数绑定）
    ├── ledger.mjs                  # 账本流水与结算批次仓储示例（防重复归集）
    └── idempotency.mjs             # 幂等键仓储（同键同参重放原结果、同键异参/进行中返回 409）
scripts/
└── db-init.mjs                     # 初始化与迁移 CLI（npm run db:init）
tests/
└── database.test.mjs               # 数据库连接、PRAGMA、迁移、约束、事务、仓储、幂等与 CLI 自动化测试
```

### 5.2 连接与 PRAGMA 规范（`server/db/connection.mjs`）

- **路径解析与最小权限边界**：优先级为调用参数 `path` > `XUNWEI_DB_PATH` > `SQLITE_DB_PATH` > 默认 `.data/xunwei.sqlite`（支持 `:memory:` 用于单元测试）。**仅对程序本次新建的专用数据目录设置 `0700`**，对已存在的目录（尤其是 `/tmp` 等公共目录或既有业务目录）一律不修改其权限；数据库主文件及其 `-wal`/`-shm` 伴生文件统一设为 `0600`。
- **强制 PRAGMA**（打开后立即执行并回读验证，任一未生效即报错退出）：
  - `PRAGMA journal_mode = WAL`（文件库强制验证为 `wal`，内存库为 `memory`）
  - `PRAGMA foreign_keys = ON`（强制外键与组合防串店外键生效）
  - `PRAGMA recursive_triggers = ON`（确保 `INSERT OR REPLACE` / `REPLACE INTO` 触发 `BEFORE DELETE` 触发器，彻底堵住通过替换语句绕过账本/幂等/结算/来源保护）
  - `PRAGMA synchronous = FULL`（保障提交持久性）
  - `PRAGMA busy_timeout = <100..30000ms>`（默认 `5000ms`，拒绝无界或非法值）
- **引擎版本与硬失败策略**：
  - 通过 `connection.sqliteVersion` 与 `getSqliteEngineVersion(db)` 可随时查询底层 SQLite 引擎版本。
  - 当运行环境缺失 `node:sqlite` 时直接抛出 `SqliteUnavailableError`（`ERR_SQLITE_UNAVAILABLE`），明确注明当前版本与所需 Node.js 版本（`>= 22.13.0`），**绝不静默降级**至 JSON 或内存存储。

### 5.3 迁移规范（`server/db/migrate.mjs` 与 `001~008`）

- **元数据表 `schema_migrations`**：记录 `version`（主键）、`filename`（唯一）、`checksum`（64 位小写 SHA-256）、`applied_at`（UTC ISO-8601 时间戳）。
- **连续性与非空校验**：迁移目录非空且版本号必须从 `1` 起严格连续（`001..NNN`），缺号或空目录直接拒绝启动（`ERR_MIGRATION_VERSION_GAP` / `ERR_MIGRATIONS_DIR_EMPTY`）。
- **禁止迁移文件自带事务控制语句**：扫描器剥离注释与字符串字面量后检查语句起始关键字，允许 `CREATE TRIGGER ... BEGIN ... END;` 语法，但严格拒绝 `BEGIN`/`COMMIT`/`END`/`ROLLBACK`/`SAVEPOINT`/`RELEASE` 事务控制语句（`ERR_MIGRATION_FORBIDDEN_TX_SQL`），防止提前提交外层事务留下半建表。
- **已执行迁移禁止修改**：启动迁移前逐条核对已执行记录与磁盘文件；若文件缺失、文件名变更或 SHA-256 校验值不符，立即抛出 `ERR_MIGRATION_CHECKSUM_MISMATCH` / `ERR_MIGRATION_MISSING_FILE` 并拒绝启动。
- **并发安全与原子提交**：每个待执行迁移独立在 `BEGIN IMMEDIATE` 写锁事务内**重新查询 `schema_migrations`**（防止多进程并发读取过期快照），确认未应用后在同一事务内原子执行迁移 SQL 并写入版本记录；失败时原子回滚当前迁移并中止启动；若回滚本身也失败则绝不静默吞错，显式抛出 `ERR_MIGRATION_ROLLBACK_FAILED` 报告真实状态与原始/回滚双异常。
- **幂等执行**：重复运行 `runMigrations` 或 `npm run db:init` 时，已应用迁移仅校验校验值并跳过，不重复建表或报错。
- **CLI 用法**：

```bash
# 使用默认路径 .data/xunwei.sqlite 初始化并执行迁移
npm run db:init

# 指定目标数据库路径（或输出 JSON 摘要）
npm run db:init -- --db .data/pilot.sqlite
npm run db:init -- --db .data/pilot.sqlite --json

# 通过环境变量指定
XUNWEI_DB_PATH=.data/xunwei.sqlite npm run db:init
```

### 5.4 核心表约束与 PostgreSQL 兼容设计

全部 39 张核心业务表 + 1 张 `schema_migrations` 表均采用 SQLite `STRICT` 模式，并按 PostgreSQL 兼容规范设计：

- **主键、类型与安全整数边界**：UUID 文本主键（`TEXT PRIMARY KEY`），全库零 `REAL` 浮点列；金额统一整数分（`*_fen INTEGER`），库存与配方统一整数单位（`*_qty INTEGER`），全部金额与库存数量列均通过 `CHECK` 强制限制在 JS 安全整数范围（`<= 9007199254740991`，有符号差值列 `>= -9007199254740991`）与合理业务下限内；时间统一 UTC ISO-8601 文本，营业日统一 `Asia/Shanghai` 北京时间 `YYYY-MM-DD`。
- **作用域、防串店组合外键与多态来源完整性**：
  - 业务表统一携带 `organization_id` / `store_id`；通过组合唯一键 + 组合外键（如 `orders(id, store_id)` → `order_items`/`order_events`、`inventory_batches(id, store_id, ingredient_id)` → `batch_movements`、`shipments(id, purchase_order_id, store_id, stage)` → `purchase_receipts`、`settlement_batches(id, store_id, organization_id)` + `ledger_entries(id, store_id, organization_id, amount_fen)` → `settlement_items`）从数据库约束层杜绝跨店串写、错原料与发运/签收阶段错配。
  - `ledger_entries`、`inventory_movements`、`inventory_batches`、`batch_movements` 均配备双向多态来源完整性触发器：写入时校验来源存在且组织/门店/阶段/原料一致，来源建立后已被引用的单据（含订单、采购单、签收单、退款、支付交易、差异单、结算批次、库存余额/批次、审计日志）严禁删除、禁换店、禁改关键身份/原料/阶段；`ledger_entries` 在数据库触发器（配合 `recursive_triggers = ON`）与仓储层双重禁止 `DELETE`/`UPDATE`/`REPLACE`，冲销一律追加红字新流水。
- **资金与单据金额勾稽约束**：
  - `payment_intents` 强约束 `biz_type` 与 `order_id`/`purchase_order_id` 严格匹配，且金额不超过对应单据总额；全额模型下同一支付意图仅允许一条曾成功交易（部分唯一索引 `payment_transactions(payment_intent_id) WHERE status IN ('succeeded', 'reversed')`），历史成功身份不因冲正（`succeeded → reversed`）释放；曾成功交易（含已冲正 `reversed`）与对应支付意图核心字段不可篡改、不可删除或替换，已冲正交易不可回退状态且不可在同一支付意图下再建新成功交易。
  - `refunds` 触发器校验原交易必须 `succeeded`、零售退款必须关联精确原订单、单笔与累计非失败退款均不得超过原支付金额；已成功退款禁止状态回退释放额度、禁止修改金额/归属/来源及删除/替换。
  - `orders`/`order_items` 校验 `total_fen = subtotal_fen - discount_fen`、`paid_fen <= total_fen`、`refunded_fen <= paid_fen`、`line_total_fen = unit_price_fen * qty` 及明细汇总与小计勾稽。
  - `settlement_batches` 强制执行“先 `draft` 草稿 → 挂齐 `settlement_items` 勾稽 → 流转正式状态”状态机：新建必须为 `draft`，正式状态必须至少包含 1 条明细且 `net_fen = SUM(settlement_items.amount_fen)`，正式批次严禁追加/修改/删除/替换明细、严禁退回草稿或修改金额/归属，同门店同结算日仅允许一条正式批次。**作废边界（方案 A）**：禁止已归集流水的正式结算批次（`pending_payout`/`transferred`/`settled`/`carry_forward`）及仍挂明细的草稿批次直接作废（`void` 拒绝），防止已归集流水被 `void` 批次永久占用锁死；仅尚未挂明细的空草稿允许作废，**完整结算批次冲正机制留待后续批次统一设计与实施**。
- **关键唯一约束**：
  - 身份：`user_identities(provider, app_id, subject)`
  - 门店商品：`store_products(store_id, product_id)`
  - 取餐号：`orders(store_id, business_date, pickup_no)`
  - 采购分阶段发运与签收：`shipments(purchase_order_id, stage)`、`purchase_receipts(purchase_order_id, stage)`
  - 原料批次：`inventory_batches(store_id, batch_no)`
  - 账本流水：`ledger_entries(source_type, source_id, entry_type, line_no)`
  - 结算归集每流水仅一次：`settlement_items(ledger_entry_id)`；同门店同结算日正式批次唯一：`settlement_batches(store_id, settlement_date) WHERE status IN ('pending_payout','transferred','settled','carry_forward')`
  - 统一幂等键：`idempotency_keys(namespace, idempotency_key)` 与 `(organization_id, COALESCE(store_id, ''), COALESCE(actor_user_id, ''), scope, idempotency_key)`；命名空间由服务端可信 `(organizationId, storeId, actorUserId, scope)` 构造，查询/重放/`complete`/`fail` 全程校验归属，已完成结果受状态机与触发器（含 `recursive_triggers = ON` 防 `INSERT OR REPLACE`）双重保护不可覆盖；保留策略由显式 `business_type` 字段决定（不靠 scope 正则），`payment.refund` 等资金操作及所有未识别操作默认 `permanent` 永久保留、永不清理，`purgeExpired` 仅清理显式非资金 `ephemeral` 已过期记录。
- **JSON 字段边界**：`snapshot_json` 仅作不可变成交快照，`metadata_json`/`ext_json`/`payload_json` 仅作非核心扩展，禁止把整份业务状态塞回单张 JSON 表。
- **领域层隔离**：`server/db/repositories/` 下各仓储仅依赖抽象接口（`get`/`all`/`run`）与 `?` 参数绑定，严禁拼接 SQL、严禁直接引入 `node:sqlite`。
- **事务纪律**：`server/db/transaction.mjs` 最外层使用 `BEGIN IMMEDIATE`，嵌套调用使用 `SAVEPOINT`；事务句柄 `tx` 严禁手动执行 `BEGIN`/`COMMIT`/`END`/`ROLLBACK`/`SAVEPOINT`/`RELEASE` 以及可隐式终止整个事务的冲突回滚子句（`OR ROLLBACK` / `ON CONFLICT ROLLBACK` / `RAISE(ROLLBACK, ...)`，词法剥离注释与字面量后判定，放行合法 `CREATE TRIGGER ... BEGIN ... END`），事务边界由框架内部统一持有；每次 `tx` 操作前后及提交/嵌套前均检测底层连接真实事务状态（`db.isTransaction`，并在 Node 22.13–22.15 无原生属性时自动降级为无锁 `BEGIN DEFERRED` 探测），一旦底层发生隐式回滚或触发违规语句即立即使当前及外层事务句柄全部失效，彻底杜绝事务外自动提交持久化；执行前即拒绝 `async` 回调，普通函数返回 Promise/thenable 立即回滚并失效事务句柄（`ERR_ASYNC_TRANSACTION_FORBIDDEN`）；事务提交或回滚结束后句柄立即失效，延迟微任务/定时器再次写入直接抛 `ERR_TRANSACTION_EXPIRED` 且绝不落库；`idempotency.executeInTransaction` 同步执行同套检查，确保异步 handler 绝不会提前标记 `completed`。

### 5.5 PostgreSQL 类型映射、同步接口迁 PG 适配说明与强制切换条件

1. **SQLite → PostgreSQL 类型与语法映射清单**：

   | 语义类别 | SQLite (`001~008`) | PostgreSQL 目标类型 / 写法 | 注意事项 |
   |---|---|---|---|
   | 金额整数分（`*_fen`） | `INTEGER`（64 位有符号） | **`BIGINT`** | **严禁映射为 32 位 `INTEGER`**（超 2147 万元分即溢出）；保留 `CHECK (<= 9007199254740991)` 防止 JS 精度丢失 |
   | 库存/配方整数数量（`*_qty`, `qty`, `low_stock_threshold`） | `INTEGER`（64 位有符号） | **`BIGINT`** | 与金额同口径，保留 `<= 9007199254740991` 上限约束 |
   | 普通计数/行号/状态码（`line_no`, `version`, `response_status`） | `INTEGER` | `INTEGER` / `SMALLINT` | 保留原下限与范围 `CHECK` |
   | 主键与外键 ID | `TEXT`（UUID） | `TEXT` 或 `UUID` | 过渡期可直接用 `TEXT` 保持零改造成本，或迁移脚本显式转换 `UUID` |
   | 布尔标志（`0/1`） | `INTEGER CHECK (IN (0, 1))` | `BOOLEAN`（或过渡期 `SMALLINT CHECK (IN (0, 1))`） | 仓储层统一映射为 JS `boolean` |
   | UTC 时间戳（`created_at`, `paid_at` 等） | `TEXT`（ISO-8601） | `TIMESTAMPTZ` | 始终存储 UTC，展示层按 `Asia/Shanghai` 格式化 |
   | 营业日/结算日/效期日（`*_date`） | `TEXT CHECK (GLOB '[0-9]...')` | `DATE`（或 `TEXT CHECK (~ '^\d{4}-\d{2}-\d{2}$')`） | 北京时间日历日 `YYYY-MM-DD` |
   | 快照与扩展 JSON（`*_json`） | `TEXT` | `JSONB` | 仅作快照与非核心扩展，不替代关系列 |
   | 表级约束与索引 | `STRICT`、部分唯一索引、表达式唯一索引 | 移除 `STRICT`；部分/表达式唯一索引语法 PG 原生兼容 | `COALESCE(...)` 与 `WHERE status IN (...)` 索引可直接复用 |
   | 触发器 | SQLite `CREATE TRIGGER ... BEGIN ... END` | `CREATE FUNCTION ... RETURNS TRIGGER` + `CREATE TRIGGER ... EXECUTE FUNCTION` | 迁移脚本逐条等价翻译；账本/退款/多态来源约束逻辑不变 |
   | 参数占位符与并发参数 | `?`、`PRAGMA busy_timeout/synchronous/foreign_keys` | `$1, $2, ...`、连接池 + `lock_timeout` / `statement_timeout` / `synchronous_commit = on` | 外键在 PG 默认开启 |

2. **同步接口迁 PG 的适配路径（Sync → Async 演进说明）**：
   - **为何 SQLite 阶段必须保持同步事务**：Node.js 内置 `node:sqlite`（`DatabaseSync`）是同步单连接驱动，若在同步连接上允许 `async` 回调会导致事件循环交错读写同一连接、写锁被长异步等待占用且微任务在事务结束后穿透落库；因此 v0.6 阶段在 `withTransaction` 与 `idempotency.executeInTransaction` 中强制同步回调与作用域句柄失效机制。
   - **v0.7 切换 PostgreSQL 时的分层适配方案**：
     1. **领域服务与 HTTP 路由边界（已天然异步）**：上层 HTTP Handler 与用例服务本身均为 `async` 函数；v0.7 迁移至 `pg` / `postgres.js` 驱动时，将仓储契约与 `withTransaction` 统一升级为异步签名（`await repo.xxx(...)`、`await withTransaction(pool, async tx => ...)`），由 PG 适配器从连接池借出独占 `PoolClient` 执行 `BEGIN` / `SAVEPOINT` / `COMMIT` / `ROLLBACK`，并在结束后立即归还连接且使 `tx` 封装句柄失效。
     2. **双驱动过渡期适配器**：切换期内如需继续在单测中保留 `:memory:` SQLite 跑核心业务测试，可提供一个极薄的异步包装层（`createAsyncSqliteAdapter(syncDb)`）对外暴露统一的 `async get/all/run/withTransaction` 契约，但底层执行 SQLite 事务时仍要求业务回调不得在事务内等待外部网络/磁盘 I/O，确保双引擎下事务语义等价。
     3. **跨引擎不变式**：无论 SQLite（同步）还是 PG（异步），外部网络调用（如微信支付下单/查单/退款 HTTP 请求）一律置于数据库事务之外，通过 `idempotency_keys`（归属命名空间 + 资金永久保留）与状态机衔接，严禁持锁等外部 I/O。

3. **强制迁 PG 触发条件（任一满足即强制切换，不得继续以 SQLite 承压）**：
   - 上线第二家正式门店、或首家加盟店独立主体结算；
   - 接入微信支付真实交易；
   - 部署多服务实例，或拆分独立支付回调/结算服务；
   - 正式云服务器落实上线；
   - 出现频繁写锁等待或备份恢复演练不达标。
4. **运行期预警红线**：写冲突率 `> 0.1%`、写接口 `P95 > 500ms`、磁盘占用 `> 70%`、完整恢复耗时 `> 30min`。

### 5.6 运行时版本与 Altare Node v22.14 可用性验证方法

- **CI 与本地基线**：GitHub Actions CI 使用 `actions/setup-node@v4` 的 Node 22 最新维护版，本地开发环境为 Node 24；自 Node.js `v22.13.0` 起 `node:sqlite` 已无需 `--experimental-sqlite` 标志即可直接 `import('node:sqlite')`，所有数据库测试均在 CI 中全量实跑，**严禁跳过测试充数**。
- **Altare（Node v22.14）现场验证命令**：在部署内测前于 Altare 终端执行以下命令核验 `node:sqlite`、SQLite 引擎版本、WAL 与 `STRICT` 支持，以及完整建库迁移（使用独立临时子目录，禁止直接将数据库放在 `/tmp` 根目录）：

```bash
# 1. 核验 Node 版本、node:sqlite 直接导入与 SQLite 引擎版本
node -e "import('node:sqlite').then(m => { const db = new m.DatabaseSync(':memory:'); console.log({ node: process.version, sqlite: db.prepare('SELECT sqlite_version() AS v').get().v }); db.close(); })"

# 2. 在独立临时子目录上验证 WAL + STRICT + 001~008 全量迁移
TMP_CHECK_DIR=$(mktemp -d /tmp/xunwei-altare-check-XXXXXX) && npm run db:init -- --db "$TMP_CHECK_DIR/data/xunwei.sqlite" --json && rm -rf "$TMP_CHECK_DIR"

# 3. 执行数据库全量测试（确保零跳过、全通过）
node --test tests/database.test.mjs
```

> 若目标环境仍停留在 Node `v22.5–v22.12`，虽可临时通过 `NODE_OPTIONS=--experimental-sqlite` 启用，但**真实营业前必须升级至 CI 验证通过的维护版 Node 运行时并复核 SQLite 引擎版本（确认包含 WAL 缺陷修复）**。

---

## 6. 批次 C：订单/库存/采购/结算事务迁移到 SQLite

批次 C 在批次 B 建好的 SQLite 框架（`001~008` 表与约束、`withTransaction`、`idempotency_keys`、`audit_logs`）之上，将全部核心业务读写路径迁移至 SQLite 单事务执行，并保留原有 JSON 读写路径作为默认兼容模式与批次 D 导入源/回滚封存。

### 6.1 交付清单

| 模块 | 文件 | 职责 |
|---|---|---|
| 领域仓储补齐 | `server/db/repositories/catalog.mjs`、`inventory.mjs`、`procurement.mjs`、`payments.mjs`、`audit.mjs` | 商品/门店营业状态/售罄/Banner/业务写入计数、库存三量/条件更新防超卖/批次与流水、采购单/审批/发运/初次与补发签收/五类差异闭环、模拟支付/钱包/退款与账本流水、同事务 `audit_logs` 写入；全部仓储仅依赖抽象接口与 `?` 参数绑定，零直连 `node:sqlite` |
| SQLite 业务服务 | `server/db/store-service.mjs` | 将零售下单、模拟付款、退款、超时取消、后厨流转、门店开关/售罄、采购下单/审批/付款/取消/配送/初次与补发签收/差异冲销、T+1 结算批次生成与 Banner 更新全部封装为 `BEGIN IMMEDIATE` 单事务原子操作，并导出只读 `exportSqliteStateProjection` 供报表与双读复用 |
| 切换开关、回滚闸门与双读校验 | `server/db/dual-read.mjs`、`server/db/index.mjs`、`server/index.mjs` | 环境变量 `STORAGE_BACKEND` 切换、启动回滚闸门校验（`inspectRollbackGate` / `assertJsonRollbackAllowed`）、双读勾稽函数（`summarizeDomainState` / `compareJsonAndSqlite`）及总部运维接口 `/api/hq/storage/status`、`/api/hq/storage/verify` |
| 集成与回归测试 | `tests/sqlite-transactions.test.mjs`、`tests/pr17-p1-p2-fixes.test.mjs`、`package.json` | 覆盖全链路 API 兼容、失败全回滚、并发防超卖与跨连接/真正多进程并发竞争（库存预占、并发付款退款、并发签收、同日结算、忙锁超时回滚）、超时自动取消、支付/退款/签收/结算幂等、旧客户端重放返回最新状态、零金额规范拒绝、初次/补发签收重放、差异冲销、串店防护、跨日负额结转/零净额结算勾稽、审计双写与重启持久化、回滚闸门绑定与异路径/并发启动互斥、汇总+明细双层双读校验 |

### 6.2 存储后端切换开关（环境变量控制）

现有全部 HTTP API 路径、字段、权限校验、金额整数分、库存整数单位、北京时间营业日与三端页面（顾客 / 门店 / 总部）保持完全无感兼容。通过以下环境变量控制存储后端：

| 环境变量 | 允许值 | 默认值 | 说明 |
|---|---|---|---|
| `STORAGE_BACKEND`（别名 `XUNWEI_STORAGE_BACKEND`） | `json` \| `sqlite` | `json` | 控制业务读写后端；非法值启动直接报错拒绝 |
| `XUNWEI_DB_PATH`（别名 `SQLITE_DB_PATH`） | 文件路径或 `:memory:` | 与 `DEMO_DB_PATH` 同目录的 `xunwei.sqlite`（默认 `.data/xunwei.sqlite`） | SQLite 数据库文件路径；`sqlite` 模式下优先于自动推导路径 |
| `DEMO_DB_PATH` | 文件路径 | `.data/demo.json` | `json` 模式的读写文件；`sqlite` 模式下保留为只读 JSON 导入源，供 `/api/hq/storage/verify` 双读比对 |
| `ALLOW_UNSAFE_JSON_ROLLBACK` | `1`（仅紧急演练） | 未设置 | 回滚闸门应急覆盖开关（详见 6.5 节） |

启动示例：

```bash
# 默认 JSON 模式（保持兼容，可回退）
npm start

# 切换至 SQLite 全事务模式（使用默认 .data/xunwei.sqlite）
STORAGE_BACKEND=sqlite npm start

# 指定独立 SQLite 路径并保留 .data/demo.json 作为双读比对源
STORAGE_BACKEND=sqlite XUNWEI_DB_PATH=.data/pilot.sqlite DEMO_DB_PATH=.data/demo.json npm start
```

### 6.3 全事务化、并发防超卖与审计双写

- **单事务原子与失败全回滚**：下单（含河粉+配菜配方预占）、模拟付款（预占转实扣+支付意图/回执+账本+状态更新）、退款（退款单+红字账本+仅未制作单回补库存）、超时取消（释放预占+订单标 `expired`）、采购审批/付款/取消冲销、初次与补发签收（收货单+三量库存+独立 `-initial`/`-reship` 批次+差异单）、差异冲销与 T+1 结算批次生成均在单个 `BEGIN IMMEDIATE` 事务内完成，任何校验失败、库存不足或约束违规立即整体回滚，不留半写入单据、预占、账本或审计记录。
- **并发与防超卖**：强制 `PRAGMA foreign_keys = ON`、`PRAGMA recursive_triggers = ON`、`PRAGMA synchronous = FULL`、文件库 `WAL` + 有界 `busy_timeout`。库存预占与扣减采用条件 `UPDATE inventory_balances ... WHERE available_qty >= ? AND (on_hand_qty - (reserved_qty + ?)) >= 0` 叠加 `STRICT` 表 `CHECK (available_qty = on_hand_qty - reserved_qty)` 约束，杜绝高并发超卖；两家门店通过组合外键与服务层鉴权双重隔离，且所有鉴权均在任何状态变更（含超时清理）之前执行。
- **审计双写**：SQLite 模式下，全部关键业务事件（下单、付款、退款、超时取消、状态流转、门店开关/售罄、采购全链路、结算、Banner、登录/登出）与业务写入在**同一数据库事务**内写入 `audit_logs` 表（复用 `server/audit.mjs` 的白名单与深度脱敏规则）；同时**完整保留**批次 A 的外部 append-only JSONL 审计日志（`.data/audit.log`）及 `/api/health` 健康状态暴露。

### 6.4 幂等接入规范与零金额边界

支付、退款、签收、结算以及下单/采购审批/取消/配送/差异处理均接入批次 B 的 `idempotency_keys` 框架：

- **传递方式与旧客户端重放语义**：优先读取请求头 `Idempotency-Key`，其次读取请求体 `idempotencyKey` 字段；未显式传入时，下单与采购兼容原有 `clientId:requestId` / `requestId` 契约，**重放不重复写入，且返回单据当前最新持久化状态**（如已付款订单返回 `paid`、已审批已付款采购单返回最新状态；同键异参仍返回 `409`）；支付/退款/签收/结算在通过状态机前置校验后登记自动幂等键（已退款/已取消单据严格拒 409，不误重放）。**超时订单重放**：无论是否携带显式 `Idempotency-Key`，下单重放前均先统一执行超时过期与预占释放处理，已超过 15 分钟保留期的订单一律返回 `expired`（绝不返回陈旧 `pending_payment`），且不建新单、不占库存。
- **显式 `business_type` 与永久保留**：零售支付传 `payment`、零售退款传 `refund`、采购付款/签收/差异/审批传 `purchase`、T+1 结算传 `settlement`、下单传 `order`，全部强制 `retention_policy = 'permanent'` 永久保留。
- **归属命名空间隔离与冲突语义**：由服务端可信 `(organizationId, storeId, actorUserId, scope)` 构造命名空间——跨门店、跨操作员使用相同 `Idempotency-Key` 互不冲突（且 `payment_intents.idempotency_key` 同步带操作员前缀，避免同店跨角色触发唯一索引冲突）；同归属同键同参重放返回原结果、不重复记账/不重复入库；同归属同键异参返回 `409`（`ERR_IDEMPOTENCY_CONFLICT`）。
- **零金额订单/采购限制（本阶段统一约束）**：为严格守住底层资金表与账本流水 `CHECK (amount_fen > 0)` / `CHECK (amount_fen != 0)` 约束（不放宽任何资金约束），本阶段在 SQLite 与 JSON 两条写入路径**统一禁止创建零金额（`totalFen === 0`）零售订单与采购单**，创建前即返回规范业务错误（HTTP `400`，`code: 'ZERO_AMOUNT_NOT_ALLOWED'`），确保零半成品单据、预占、幂等键或审计记录落库；若后续版本引入全额免单券/赠品核销，须在独立营销冲抵科目与零元闭环状态机设计完成后再行开放。

### 6.5 回滚条件、持久化绑定与回滚闸门说明（严禁双写脑裂）

系统通过**持久化切流状态清单（`storage-state.json`，权限 `0600`，原子写落盘）**与 SQLite `organizations.metadata_json` 双向绑定唯一存储身份 `storageId`、关联 `jsonPath`/`sqlitePath` 及业务写入计数（`businessWriteCount`、`lastBusinessWriteAt`、`lastBusinessWriteAction`；纯建库迁移与初始演示种子写入不计入业务写入）：

1. **统一业务排他锁与消除锁前窗口**：
   - 无论 `STORAGE_BACKEND=json` 还是 `sqlite`，服务启动均**先按字典序独占获取全部涉及数据目录的 `server.lock`**，持锁后再读取 `storage-state.json`（并对其记录的关联路径目录补充加锁），最后校验配置一致性与回滚闸门；彻底消除「先查闸门、后加锁」的并发竞态窗口，确保同目录/异路径并发启动严格仅有一个实例成功。
2. **配置不一致与已切流库完整性防护默认拒绝（fail-closed）**：
   - 若 `storage-state.json` 损坏、JSON 与 SQLite 目录的 `storageId` 不一致、当前配置的 `DEMO_DB_PATH`/`XUNWEI_DB_PATH` 与已绑定路径不一致，或企图用另一空 SQLite 路径绕过同目录已写入库，`createDemoServer` 立即抛出 `StorageConfigError`（`ERR_STORAGE_CONFIG_MISMATCH` / `ERR_STORAGE_STATE_CORRUPT`）拒绝启动并释放全部锁。
   - **已切流数据库文件缺失、空库替换或旧版本恢复拒绝启动**：持久化清单同时记录唯一存储身份 `storageId`、业务写入计数 `businessWriteCount`、最近写入指纹 `lastBusinessWriteId` / `lastBusinessWriteAt` 与迁移版本 `schemaVersion`。一旦进入已切流锁定态（`cutoverLocked === true` 或 `businessWriteCount > 0`），若目标 SQLite 数据库文件被删除（`ERR_SQLITE_DB_MISSING`）、被替换为 0 字节文件/无表空库/仅迁移未初始化库（`ERR_SQLITE_DB_EMPTY_REPLACEMENT`）、存储身份或绑定路径缺失/不匹配（`ERR_STORAGE_CONFIG_MISMATCH`）、业务写入计数归零/回退或写入指纹分叉（`ERR_SQLITE_STATE_REGRESSION`），或迁移版本回退（`ERR_SQLITE_SCHEMA_REGRESSION`），服务一律在打开建表前直接拒绝启动，**严禁自动初始化空库，且绝不清零或下调持久化业务写入计数**；仅在恢复完整最新备份（或正常崩溃后 SQLite 计数领先清单的场景）时放行启动。
3. **允许回退 JSON 的条件（闸门未锁：`businessWriteCount === 0` 且 `cutoverLocked === false`）**：
   - 仅执行了建库迁移、空库验证、纯读双读比对，或尚未产生任何真实业务写入时，允许直接将 `STORAGE_BACKEND` 改回 `json` 启动服务。
4. **禁止回滚 JSON 的闸门条件（闸门已锁：`businessWriteCount > 0` 或 `cutoverLocked === true`）**：
   - 一旦 SQLite 产生了任意真实业务写入（下单、付款、退款、采购、签收、结算、营业状态变更等），同一事务递增 SQLite `businessWriteCount` 并在提交后同步将 `storage-state.json` 锁定为 `cutoverLocked: true`。
   - 此后即使在**不同存储路径配置下**（例如未传 `XUNWEI_DB_PATH` 仅启动原 JSON 目录，或换路径挂接已写入 SQLite），只要尝试以 `STORAGE_BACKEND=json` 启动服务，`createDemoServer` 均立即抛出 `RollbackGateError`（`ERR_JSON_ROLLBACK_FORBIDDEN`）或 `StorageConfigError` 拒绝启动，彻底防止双写脑裂、覆盖与丢单。
   - 如需继续对外服务，应保持 `STORAGE_BACKEND=sqlite` 与原绑定路径一致。
5. **紧急人工演练覆写流程**：
   - 仅在路径与存储身份一致的人工应急演练场景下，须先停止服务并完整封存备份 SQLite 主文件及 `-wal`/`-shm` 文件，再显式传入 `ALLOW_UNSAFE_JSON_ROLLBACK=1` 方可放行启动 JSON 模式（且仍保留 `cutoverLocked: true`，禁止将其写入常驻生产配置）。

### 6.6 双读校验（汇总 + 明细双层）与运维诊断接口（仅总部账号可查）

- **`GET /api/hq/storage/status`**：仅 `hq` 角色可访问（门店/匿名返回 `403`），返回当前 `backend`、唯一存储身份 `storageId`、是否内存库、SQLite 引擎版本、`pragmas`（`journalMode`、`foreignKeys`、`recursiveTriggers`、`synchronous`、`busyTimeout`）、`migrationVersion`、`rollbackGate` 状态以及 `hasJsonSource`。
- **`GET /api/hq/storage/verify`**：仅 `hq` 角色可访问，在 `sqlite` 或 `json` 任一模式下均可执行只读**汇总 + 明细双层**双读比对（JSON 模式下直接只读投影 SQLite，绝不触发建表或种子写入），**仅当汇总层与明细层全部零差异时返回 `matched: true`**：
  - **汇总层（`summarizeDomainState`）**：Banner、两店营业开关与手动售罄、订单总数/总金额/按状态/按门店汇总、零售账本收款/退款笔数与净额、结算批次总数/净额与已归集流水数、采购单与应付/已付/未付/五类差异汇总、各店河粉与配方原料三量库存及批次数、模拟采购钱包余额与流水数；
  - **明细层（`extractDomainDetails`）**：逐笔零售订单（单号、门店、渠道、就餐、取餐号、状态、金额、下单/付款/退款营业日期、商品明细）、逐条零售账本流水（订单号、门店、类型、金额、营业日期、结算批次归属及双向引用一致性）、逐条结算批次（门店、结算日、期间首日、各金额分项、所含全部流水键清单）、逐笔采购单（单号、门店、营业日、送达日、审批/支付/配送/初次与补发签收/差异明细）、逐条门店钱包流水与**全量入库批次明细**（直接读取完整批次数据而非最近 50 条展示视图，逐条校验门店/采购单/商品/阶段归属、数量、生产日期、到期日期与保质期）。
  - 返回 `{ backend, matched, summaryMatched, detailsMatched, diffCount, summaryDiffCount, detailDiffCount, checkedAt, businessDate, summary: { json, sqlite }, details: { json, sqlite }, diffs }`。

### 6.7 批次 D 导入衔接点

为确保批次 D（旧 JSON 一次性导入与勾稽脚本）平滑对接批次 C，已预留以下稳定接口与约定：

1. **统一勾稽内核复用**：`server/db/index.mjs` 导出 `summarizeDomainState`、`extractDomainDetails`、`exportSqliteStateProjection` 与 `compareJsonAndSqlite`，批次 D 的 `scripts/verify-migration.mjs` 与 `scripts/import-legacy-json.mjs` 可直接复用同一套「汇总 + 明细」双层比对口径，避免脚本与线上接口口径分叉。
2. **组织元数据与回滚闸门衔接**：
   - 批次 D 导入脚本落库后应将 `organizations.metadata_json.seededDemoData` 置为 `true`，防止首次启动 `STORAGE_BACKEND=sqlite` 时重复注入演示种子数据。
   - 导入完成但尚未正式切流放量前，建议保持 `businessWriteCount = 0`，以便运维团队先在双读校验 `matched === true` 期间保留安全回退窗口；一旦正式切流并发生首笔线上业务写入，闸门自动锁死。
3. **JSON 源文件封存与备份演练**：
   - 切至 SQLite 前应先执行 `npm run backup` 封存最后一份带 SHA-256 校验的 `demo.json`，切流后 `demo.json` 仅作只读归档/导入源，禁止恢复写入。
   - 正式结算批次的完整红字冲正机制与 SQLite WAL 在线热备（`VACUUM INTO` / checkpoint 备份）将在批次 D 及后续批次补齐。

---

## 7. 批次 D：JSON 导入、10 项勾稽与 WAL 热备（已完成）

批次 D 已完成交付，详细流程、参数语义、10 项勾稽清单、源数据异常阻断、`demo.sqlite` / `pilot.sqlite` 分离约定、WAL 热备恢复与切流前检查单见专项文档 [v06-batchD-migration-guide.md](./v06-batchD-migration-guide.md)。

核心交付入口：
- 导入脚本：`scripts/db-import-json.mjs`（`npm run db:import`），引擎位于 `server/db/import-json.mjs`；
- 勾稽核验：`scripts/db-verify-migration.mjs`（`npm run db:verify`），引擎位于 `server/db/reconcile.mjs`（复用并扩展批次 C `compareJsonAndSqlite` / `summarizeDomainState` / `extractDomainDetails`）；
- WAL 一致性热备与恢复：`scripts/db-backup.mjs`（`npm run db:backup`，基于 `VACUUM INTO ?`）、`scripts/db-restore.mjs`（`npm run db:restore`），引擎位于 `server/db/backup.mjs`；
- 自动化测试：`tests/batchD-migration-backup.test.mjs`。

---

## 8. 批次状态与后续规划

- **批次 E — XW-502 细粒度 RBAC、会话与审计联动（已合入）**：
  - [PR #19](https://github.com/gg453775658-lgtm/hefen-chain-miniapp/pull/19) 合并点 `b2a0b5bef9510295256310dbbe6629b3de1b88ea`，身份与 R3 契约见 [v06-batchE-rbac.md](v06-batchE-rbac.md)。MFA、真实微信联调、前端 RBAC 界面仍未完成。
- **批次 F — XW-506A/B/C（待验收）**：
  - 20 并发库存/下单/退款/初次及补发签收/结算与完整模拟冲正、崩溃恢复/WAL 热备及隔离恢复（不等于真实异地服务）、长稳混合负载与隔离 PG 实际迁移演练。已归集正式批次不可直接 void。
  - 具体合同、验收条件和 F 收官后的 XW-601~607 独立增强包见 [浔味框架路线图](xw-framework-roadmap.md)。当前先完成 F，不因后续增强延误基础收官；不以本次文档变更视为 F 已完成。
