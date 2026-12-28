# v0.6 生产地基文档（批次 A）

范围：记录河粉工厂连锁小程序演示系统 v0.6 批次 A 的工程化与运维地基建设，包含 CI 自动化检查（XW-503）、本地数据备份与恢复（XW-504）、审计日志地基（XW-505），以及后续批次未完成项规划。

说明：当前版本仍处于本地模拟演示阶段，**模拟资金标记保持不变**，所有金额在后端均以**整数分**存储与运算，对外显示统一使用**人民币元**（不裸用货币符号），**未接入真实支付**，且坚持零第三方 npm 依赖（仅使用 Node.js 内置模块）。

---

## 1. 批次 A 交付清单

| 编号 | 模块 | 交付文件 | 核心能力 |
|---|---|---|---|
| XW-503 | 持续集成 CI | `.github/workflows/ci.yml` | push 到 `XCXxunwei` 及 PR 触发，Node 22 环境下运行 `npm run check` 与 `npm test`，无 secrets、无部署步骤 |
| XW-504 | 备份与恢复 | `scripts/backup.mjs`、`scripts/restore.mjs`、`package.json` | JSON 与 schema 校验、北京时间时间戳命名备份、保留最近 N 份自动清理最旧、恢复前自动备份当前文件、同目录临时文件原子替换 |
| XW-505 | 审计日志地基 | `server/audit.mjs`、`server/index.mjs` | append-only JSON Lines 审计日志（`.data/audit.log`），记录 7 类敏感操作，自动脱敏且写入失败不阻断业务 |
| 测试与文档 | 回归与说明 | `tests/ci-workflow.test.mjs`、`tests/backup-restore.test.mjs`、`tests/audit-log.test.mjs`、`docs/v06-production-foundation.md` | 覆盖 CI 配置校验、备份恢复闭环与损坏拦截、审计日志全链路与容错 |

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

默认将 `.data/demo.json` 备份到 `backups/demo-YYYYMMDD-HHmmss-SSS-NN.json`（北京时间时间戳），并在写入前严格校验 JSON 可解析、根节点为对象且包含合法的 `schema` 字段（正整数）。

```bash
# 默认用法：备份 .data/demo.json 到 backups/，默认保留最近 30 份
npm run backup

# 自定义源路径、备份目录与保留份数
npm run backup -- --source .data/demo.json --dir backups --keep 30

# 或通过环境变量指定
DEMO_DB_PATH=.data/demo.json BACKUP_DIR=backups BACKUP_KEEP=14 npm run backup
```

- **输出信息**：打印备份文件绝对路径、文件大小（bytes）、schema 版本、当前保留份数及本次清理的旧备份数量。
- **保留策略**：仅管理 `demo-YYYYMMDD-HHmmss-SSS-NN.json` 命名的备份文件，超出 `keep`（默认 30）时按时间顺序删除最旧文件；恢复前生成的 `pre-restore-*.json` 快照不会被常规备份轮转误删。
- **Git 忽略**：`backups/` 已加入 `.gitignore`，避免将本地数据快照误提交至代码仓库。

### 3.2 恢复数据（`scripts/restore.mjs`）

从指定备份文件恢复目标数据文件，采用“**先校验 → 自动备份当前文件 → 原子替换**”三步安全流程：

```bash
# 指定备份文件恢复到默认 .data/demo.json
npm run restore -- --from backups/demo-20261228-100000-123-00.json

# 指定目标路径与恢复前快照目录
npm run restore -- --from backups/demo-20261228-100000-123-00.json --target .data/demo.json --backup-dir backups

# 或通过环境变量指定
RESTORE_FROM=backups/demo-20261228-100000-123-00.json DEMO_DB_PATH=.data/demo.json npm run restore
```

- **损坏拦截**：若待恢复文件不存在、JSON 语法损坏、缺少 `schema` 字段或核心数组字段结构异常，脚本立即报错退出（非零退出码），**原目标文件保持原样不动**，也不会写入冗余的恢复前快照。
- **恢复前保护**：当目标文件已存在时，自动将其原样备份至 `backups/pre-restore-YYYYMMDD-HHmmss-SSS-NN.json`，确保误恢复可回退。
- **原子替换**：先在目标文件同目录写入临时文件（权限 `0600`），再通过 `renameSync` 原子替换目标文件，防止进程中断导致半写损坏。
- **运维提醒**：执行恢复前建议先停止正在运行的 `node server/index.mjs` 服务，避免服务内存中的旧状态在下次写请求时覆盖刚恢复的磁盘文件。

---

## 4. XW-505 审计日志格式与保留建议

### 4.1 日志位置与写入特性

- **默认路径**：`.data/audit.log`（可通过环境变量 `AUDIT_LOG_PATH` 或 `createDemoServer({ auditLogPath })` 覆盖）。
- **目录自建**：首次写入时若父目录不存在，自动递归创建（`mkdirSync(..., { recursive: true })`）。
- **追加只写**：采用 append-only 模式（`appendFileSync`，权限 `0600`），每行一条独立 JSON 对象（JSON Lines / `.jsonl` 风格）。
- **容错降级**：任何磁盘满、权限不足或路径异常均在 `server/audit.mjs` 内捕获并通过 `console.error` 输出，**绝不阻断正常业务请求**。

### 4.2 记录字段格式

| 字段 | 类型 | 说明 |
|---|---|---|
| `ts` | string | 北京时间 ISO 8601 时间戳（固定 `+08:00` 偏移，如 `2026-12-28T17:30:45.678+08:00`） |
| `actor` | string | 从当前有效会话提取的 `角色/账号`（如 `hq/hq-demo`、`store/store-longxu-demo`）；取不到会话时记录 `anonymous` |
| `action` | string | 标准操作标识（见下表） |
| `target` | string | 作用对象标识（如 `store:longxu`、`order:<id>`、`supply_order:<id>`、`settlement:2026-12-28`） |
| `detail` | object | 结构化摘要（经脱敏与长度截断，金额保留整数分字段） |

### 4.3 已接入敏感操作清单

| 业务操作 | 接口 | `action` | `actor` 来源 |
|---|---|---|---|
| 登录成功 | `POST /api/auth/*login` | `auth.login.success` | 新签发会话的 `role/username` |
| 登录失败 | `POST /api/auth/*login` | `auth.login.failure` | 当前请求会话（未登录记 `anonymous`） |
| 登出 | `POST /api/auth/logout` | `auth.logout` | 销毁前解析的当前会话（无会话记 `anonymous`） |
| 总部结算批次生成 | `POST /api/hq/settle` | `hq.settle` | 当前总部会话 |
| 采购审批通过 | `POST /api/supply/orders/:id/approval` (`approve`) | `supply.approval.approve` | 当前总部会话 |
| 采购审批驳回 | `POST /api/supply/orders/:id/approval` (`reject`) | `supply.approval.reject` | 当前总部会话 |
| 订单退款 | `POST /api/orders/:id/refund` | `order.refund` | 当前门店或总部会话 |
| 门店营业开关变更 | `POST /api/store/status` | `store.status.change` | 当前门店会话 |

示例记录（JSON Lines）：

```json
{"ts":"2026-12-28T10:00:00.000+08:00","actor":"anonymous","action":"auth.login.failure","target":"role:hq","detail":{"role":"hq","username":"hq-demo","storeId":null,"status":401,"code":null,"reason":"账号或密码错误","outcome":"failure"}}
{"ts":"2026-12-28T10:00:05.000+08:00","actor":"hq/hq-demo","action":"supply.approval.reject","target":"supply_order:9f1a...","detail":{"orderNumber":"CG261228-0002","storeId":"longxu","decision":"reject","approvalStatus":"rejected","reason":"库存尚足暂缓","totalFen":12000}}
{"ts":"2026-12-28T11:00:00.000+08:00","actor":"hq/hq-demo","action":"hq.settle","target":"settlement:2026-12-28","detail":{"date":"2026-12-28","batchCount":2,"batchIds":["..."],"totalNetFen":11200,"simulated":true}}
```

### 4.4 敏感信息脱敏规则

- 调用方仅传入必要摘要字段，不传递密码、会话令牌或原始请求体。
- `server/audit.mjs` 内置深度脱敏过滤器，自动剔除所有键名匹配 `password`、`pass`、`pwd`、`secret`、`token`、`authorization`、`cookie`、`credential`、`rawBody`、`requestBody`（不区分大小写）的字段，并限制嵌套深度、键数量与单字段字符串长度。

### 4.5 保留与轮转建议

1. **轮转策略**：生产化部署时建议使用系统 `logrotate`（`copytruncate` 或按月切分，单文件上限如 50 MB）对 `.data/audit.log` 进行归档压缩。
2. **保留周期**：财务结算、退款与采购审批相关审计日志建议本地热存至少 90 天、只读归档保留不少于 180 天（正式接入财务合规要求后按审计制度延长至 1–3 年）。
3. **防篡改与权限**：日志目录与文件保持 `0600` 最小权限，归档后同步只读备份至异地存储或集中日志服务，避免与业务数据同盘单点丢失。

---

## 5. 未完成项（后续批次规划）

以下生产级基础设施能力尚未在批次 A 实施，按计划延后至后续批次推进：

- **XW-501 数据库迁移（待批次 B）**：
  - 将当前单文件 JSON 状态存储（`.data/demo.json`）迁移至关系型数据库（如 PostgreSQL / SQLite 过渡方案），补齐事务一致性、并发锁、索引查询、迁移脚本（migrations）与备份恢复对接。
- **XW-502 细粒度 RBAC 权限体系（待批次 C）**：
  - 从当前“单总部全门店管理员 + 门店独立账号 + 配送员”的环境变量/内存会话模型升级为完整 RBAC：角色与权限矩阵、区域/分店分级授权、账号生命周期管理（禁用/改密/强制下线）与持久化会话存储。
