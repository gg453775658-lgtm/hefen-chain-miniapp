# v0.6 批次 D 说明：旧 JSON 导入、勾稽验收、WAL 热备与切流前检查单

范围：记录河粉工厂连锁小程序 v0.6 批次 D 的 JSON (`schema=1`) 一次性安全导入 SQLite、10 项全口径勾稽核验、源数据异常阻断、SQLite WAL 一致性热备与恢复演练，以及正式切流前的操作清单与 `demo.sqlite` / `pilot.sqlite` 分离约定。

衔接关系：本文档与 [v0.6-production-foundation.md](./v06-production-foundation.md)（批次 A + 批次 B + 批次 C）完全衔接，**不改动任何现有 HTTP API 路径/字段、不改动批次 C 已验收的事务与切流指纹语义、不接入真实支付、不切流生产、不部署服务器**；金额继续保持整数分、库存整数单位、门店 `store_id` 严格隔离。

---

## 1. 交付文件与 CLI 命令总览

| 模块 | 文件 | npm 命令 / 用法 | 职责 |
|---|---|---|---|
| 只读连接扩展 | `server/db/connection.mjs` | `openReadOnlyDatabase` | 以只读模式打开 SQLite 快照，不修改 `journal_mode`、不生成 `-wal`/`-shm`、不改变文件 SHA-256 |
| 异常审计与 10 项勾稽 | `server/db/reconcile.mjs` | `auditJsonSourceState`、`reconcileJsonAndSqlite` | 纯只读检测 6 类源数据异常；复用批次 C `compareJsonAndSqlite` / `summarizeDomainState` / `extractDomainDetails` 并扩展至 10 项勾稽 |
| 单事务导入引擎 | `server/db/import-json.mjs` | `importJsonToSqlite`、`inspectImportTarget` | 源校验 → 目标库防护 → 单事务（`BEGIN IMMEDIATE`）全量导入 → 自动 10 项勾稽 |
| SQLite WAL 热备与恢复引擎 | `server/db/backup.mjs` | `runSqliteBackup`、`verifySqliteBackup`、`runSqliteRestore` | WAL 模式下基于 `VACUUM INTO ?` 生成自包含一致快照、内嵌北京时间时间戳与 SHA-256、恢复前自动热备与原子替换 |
| 导入 CLI | `scripts/db-import-json.mjs` | `npm run db:import -- ...` | 支持 `--source`、`--db`、`--dry-run`、`--force`、`--allow-overwrite-business-data`、`--backup-dir`、`--report`、`--json` |
| 独立勾稽 CLI | `scripts/db-verify-migration.mjs` | `npm run db:verify -- ...` | 严格只读执行源异常检查 + 10 项勾稽核验，输出 JSON + 人读摘要，有差异退出码为 `1` |
| WAL 热备 CLI | `scripts/db-backup.mjs` | `npm run db:backup -- ...` | WAL 在线一致热备，默认按目标库基名做前缀隔离与保留轮转 |
| SQLite 恢复 CLI | `scripts/db-restore.mjs` | `npm run db:restore -- ...` | 停服校验 SHA-256 + 完整性 + `server.lock` 独占恢复，支持可选 `--sync-manifest` |
| 自动化回归测试 | `tests/batchD-migration-backup.test.mjs` | `npm test` | 覆盖全链路导入、10 项勾稽、幂等/业务写入拦截、单事务回滚、全部异常类别、WAL 热备恢复与 CLI 实跑 |

---

## 2. `demo.sqlite` 与 `pilot.sqlite` 分离约定

为避免演示演练、回归测试与真实试运行数据相互污染，必须严格遵守数据库文件与备份前缀分离约定：

| 用途环境 | 建议数据库路径 | 源 JSON 归档路径 | 备份文件前缀 | 环境变量示例 |
|---|---|---|---|---|
| 本地演示 / 演练 | `.data/demo.sqlite` | `.data/demo.json` | `demo-YYYYMMDD-HHmmss-SSS-NN-sha256-<hash>.sqlite` | `XUNWEI_DB_PATH=.data/demo.sqlite` |
| 单店内部试点（Pilot） | `.data/pilot.sqlite`（建议独立目录如 `.data/pilot/pilot.sqlite`） | `.data/pilot/legacy-demo.json`（只读封存） | `pilot-YYYYMMDD-HHmmss-SSS-NN-sha256-<hash>.sqlite` | `STORAGE_BACKEND=sqlite XUNWEI_DB_PATH=.data/pilot/pilot.sqlite` |
| 批次 B 默认框架路径 | `.data/xunwei.sqlite` | `.data/demo.json` | `xunwei-YYYYMMDD-HHmmss-SSS-NN-sha256-<hash>.sqlite` | `XUNWEI_DB_PATH=.data/xunwei.sqlite` |

分离硬规则：
1. **目录与锁隔离**：`server.lock` 与 `storage-state.json` 均按目标数据库所在目录推导；**试点环境必须使用独立目录**（例如 `.data/pilot/pilot.sqlite`），不得与演示 `.data/demo.sqlite` 共用 `storage-state.json` 或 `server.lock`。
2. **备份前缀隔离**：`scripts/db-backup.mjs` 默认以目标库基名（`demo` / `pilot`）为前缀，受管轮转仅清理同前缀旧快照，**`demo.sqlite` 的备份轮转绝不会误删 `pilot.sqlite` 的快照**；`pre-restore-*` 与 `pre-import-*` 均永久豁免常规轮转。
3. **禁止混用**：严禁把 `demo.sqlite` 直接改名为 `pilot.sqlite` 上线，也严禁在 `pilot.sqlite` 上运行演示数据重导脚本。

---

## 3. 标准导入流程（冻结 → 封存 → 预演 → 导入 → 勾稽 → 热备）

```bash
# 步骤 1：停止当前 JSON 写入服务，确保无 server.lock 存活进程

# 步骤 2：先用批次 A 备份脚本封存最终版 JSON（带 SHA-256 校验）
npm run backup -- --source .data/demo.json --dir backups

# 步骤 3：执行 Dry-Run 预演（校验源 JSON 异常与目标库安全状态，不创建/不改动 SQLite）
npm run db:import -- --source .data/demo.json --db .data/pilot/pilot.sqlite --dry-run

# 步骤 4：正式单事务导入 + 自动 10 项勾稽（可选 --report 保存完整 JSON 报告）
npm run db:import -- --source .data/demo.json --db .data/pilot/pilot.sqlite --report backups/import-report.json

# 步骤 5：独立只读复核勾稽（退出码 0 表示 10 项全过）
npm run db:verify -- --source .data/demo.json --db .data/pilot/pilot.sqlite

# 步骤 6：立即为导入完成的 SQLite 制作首份 WAL 一致性热备（作为基线快照）
npm run db:backup -- --db .data/pilot/pilot.sqlite --dir backups
```

### 3.1 参数与重复导入 / 覆盖语义

- **重复导入同一源 JSON（幂等策略：幂等跳过）**：
  - 导入成功后在 `organizations.metadata_json.importedFromJson` 写入 `sourceSha256`、`schema`、`importedAt` 与导入计数。
  - 当目标库 `businessWriteCount === 0` 且 `cutoverLocked === false`，且重复导入的源 JSON 内容 SHA-256 与库内记录完全一致（未传 `--force`）时：
    - 脚本执行只读 10 项勾稽复核；若仍一致则返回 `action: "skipped_idempotent"`，**绝不重复造数据**；
    - 若发现目标库已被私下篡改导致勾稽漂移，则直接报错 `ERR_IDEMPOTENT_STATE_DRIFT` 拒绝静默跳过。
- **目标库已有其他非空数据（`businessWriteCount === 0`）**：
  - 默认拒绝覆盖（`ERR_TARGET_NOT_EMPTY`）；
  - 传入 `--force` 后，先自动对原库生成 `pre-import-*` WAL 热备，再在同目录临时库单事务重建并完成 10 项勾稽后原子替换（中途任一步失败，原库 100% 保持原样）。
- **目标库已存在真实业务写入（`businessWriteCount > 0` 或 `storage-state.json` 已锁定 `cutoverLocked: true`）**：
  - **默认坚决拒绝，即使单独传入 `--force` 依然拒绝（`ERR_TARGET_HAS_BUSINESS_WRITES`）**；
  - 仅在同时显式传入危险开关 `--force --allow-overwrite-business-data` 时才允许覆盖：程序会打印醒目的 `[DANGER WARNING]`、先自动生成 `pre-import-*` WAL 热备、归档旧 `storage-state.json` 后原子重建。
- **导入单事务与元数据衔接（对接批次 C 6.7）**：
  - 全量实体导入、组织元数据更新与 `audit_logs`（`action: "db.import.json"`）均在**单个 `BEGIN IMMEDIATE` 事务**内完成，任一失败整体回滚；若为新建库则同时清理未完成文件，不留半成品。
  - 导入完成后自动将 `organizations.metadata_json.seededDemoData` 置为 `true`（防止首次启动 `STORAGE_BACKEND=sqlite` 时重复注入演示种子），并保持 `businessWriteCount = 0`（保留切流前安全回退窗口）。

---

## 4. 10 项勾稽核验清单与源数据异常阻断规则

### 4.1 10 项勾稽清单（`reconcileJsonAndSqlite`）

勾稽全程**严格只读**，复用批次 C 的 `compareJsonAndSqlite` / `summarizeDomainState` / `extractDomainDetails` / `exportSqliteStateProjection`，发现任何差异逐项列明并退出非零，**严禁自动补造或修正任何数据**：

| 序号 | 勾稽项 | 核验内容 |
|---|---|---|
| 1 | 各集合数量（`collections`） | 门店、零售订单、订单明细、零售账本、结算批次、结算明细、采购单、采购明细、差异单、初次签收、补发签收、入库批次、钱包流水数量逐项相等 |
| 2 | 金额合计（分）（`amountsFen`） | 订单总额、账本收款/退款/净额、结算批次净额、采购总额/累计实付/净已付/待付/差异/已确认冲销/净应付、门店钱包总余额（全部整数分） |
| 3 | 库存三量（`inventoryThreeWay`） | 各店河粉与配方原料在库/预占/可用三量、采购物料在库量、数据库 `available_qty = on_hand_qty - reserved_qty` 零违规、入库批次全量明细一致 |
| 4 | 采购余额与流水（`procurementWallet`） | 各店模拟采购钱包余额与逐条 `debit`/`refund` 流水（关联采购单号、类型、金额分）逐条一致 |
| 5 | 五类差异状态（`discrepanciesFiveTypes`） | `pending`、`offset_confirmed`、`reship_pending`、`reship_received`、`closed_no_offset` 五类状态笔数、差异金额（分）与冲销退款金额（分）逐项一致 |
| 6 | 签收不重复（`receiptUniqueness`） | 核验 `(purchase_order_id, stage)` 无重复签收、`receipt_items` 无重复物料、`inventory_batches(store_id, batch_no)` 无重复、`purchase_items.received_qty === SUM(receipt_items.received_qty) <= ordered_qty` |
| 7 | 结算批次与明细（`settlementBatchesAndItems`） | 批次 `net_fen = gross_fen - refund_fen - fee_fen`、正式批次明细非空且 `SUM(settlement_items.amount_fen) === net_fen`、每条账本流水仅归集一次 |
| 8 | 外键与完整性（`foreignKeysAndIntegrity`） | `PRAGMA foreign_keys = ON`、`PRAGMA foreign_key_check` 0 违规、`PRAGMA integrity_check = ok`、账本与库存全部多态 `source_type/source_id` 双向引用 0 违规 |
| 9 | 幂等记录（`idempotencyRecords`） | 已导入订单 `order.create` 与采购单 `purchase.create` 幂等键全部 `completed` 且 `retention_policy = permanent`，零悬挂 `in_progress`、零资金类非永久策略记录 |
| 10 | 汇总 + 明细双层双读（`domainCompare`） | 直接复用批次 C `compareJsonAndSqlite`，确认 `summaryMatched === true` 且 `detailsMatched === true`（`diffCount === 0`） |

### 4.2 源数据异常分类与阻断策略

导入前调用 `auditJsonSourceState`（结合 `server/state-validate.mjs`），检出以下任一异常即输出结构化异常清单并**拒绝导入、不创建目标库、不改写源文件**：

1. **`unknown_schema`**：JSON 语法损坏、非对象根节点、缺少 `schema` 或 `schema !== 1`；
2. **`negative_inventory`**：河粉/配方原料/物料库存为负、预占量为负、批次数量 `<= 0`，或有效预占之和超过在库量导致可用库存为负；
3. **`amount_imbalance`**：订单/采购明细行金额或合计与主单总额不平、零金额或负金额订单/采购单、收款/退款账本金额与订单不平或缺失、结算批次净额公式或明细和不平、差异明细与差异总额不平、采购钱包余额与初始额度（50000 分）+ 流水和不平；
4. **`orphan_reference`**：引用不存在门店/商品/原料、账本指向不存在或跨店订单、结算批次与流水双向引用断链、钱包/付款事件/签收/库存批次指向不存在或跨店采购单、入库批次缺少对应阶段签收记录；
5. **`duplicate_id`**：重复订单 ID/单号/取餐号/`(clientId, requestId)`、重复采购单 ID/单号/`(storeId, requestId)`、重复账本 ID 或同单重复 `sale`/`refund`、重复结算批次或重复归集流水、重复差异单 ID/钱包流水 ID/付款事件 ID、重复入库批次号或重复签收物料；
6. **`receipt_inconsistency`**：签收合格数量超过采购量、初次+补发累计超采购量、有差异或补发签收却缺少初次签收。

> 处理原则：人工核对源 JSON 并确认业务事实后再修正封存副本重新执行 `--dry-run`，绝不由脚本静默修数据。

---

## 5. WAL 热备与恢复演练用法

**严禁直接拷贝 `.sqlite` 主库文件做备份！** WAL 模式下最新已提交事务可能仍停留在 `-wal` 日志中尚未 checkpoint，直接复制主文件会导致丢数据或逻辑损坏。

```bash
# 1. WAL 在线一致性热备（底层执行 VACUUM INTO ?，自动含未 checkpoint 的 WAL 帧）
npm run db:backup -- --db .data/pilot/pilot.sqlite --dir backups --keep 30

# 2. 离线恢复（必须先停止服务；默认自动对当前库做 pre-restore-* 热备并清理旧 -wal/-shm）
npm run db:restore -- --from backups/pilot-YYYYMMDD-HHmmss-SSS-00-sha256-<64位摘要>.sqlite --db .data/pilot/pilot.sqlite --backup-dir backups

# 3. 若需执行明确的时间点回滚（恢复的快照早于当前 storage-state.json 计数），人工确认后追加 --sync-manifest
npm run db:restore -- --from backups/pilot-...-sha256-<hash>.sqlite --db .data/pilot/pilot.sqlite --sync-manifest
```

安全保护机制：
- 快照文件采用只读连接（`openReadOnlyDatabase`）执行 `PRAGMA integrity_check` 与 `PRAGMA foreign_key_check`，确保校验不改写快照字节；
- 文件名内嵌北京时间时间戳与 64 位小写 SHA-256；篡改或缺少内嵌 SHA-256 的文件一律拒绝恢复；
- `scripts/db-restore.mjs` 固定通过目标库路径推导并独占获取 `server.lock`（禁止 `--lock`/`SERVER_LOCK_PATH` 绕过），服务运行中拒绝恢复；
- 恢复时先自动生成 `pre-restore-*` 热备，原子写入临时文件并 `fsync`，清理目标库陈旧 `-wal`/`-shm` 后 `renameSync` 替换；
- 默认不越权下调 `storage-state.json`，保留批次 C 的 `ERR_SQLITE_STATE_REGRESSION` / `ERR_STORAGE_CONFIG_MISMATCH` 防回退闸门；仅在人工显式传入 `--sync-manifest` 时同步清单。

---

## 6. 回滚条件（衔接批次 C 回滚闸门）

1. **允许直接回退 JSON（安全窗口：`businessWriteCount === 0` 且 `cutoverLocked === false`）**：
   - 仅完成了 JSON 封存、SQLite 导入、10 项勾稽与只读校验（或 `/api/hq/storage/verify` 双读），尚未开放线上写流量时，可直接切回 `STORAGE_BACKEND=json`。
2. **禁止回退 JSON（闸门已锁：`businessWriteCount > 0` 或 `cutoverLocked === true`）**：
   - 一旦 `STORAGE_BACKEND=sqlite` 产生首笔线上真实业务写入，批次 C 回滚闸门自动锁死，严禁切回 JSON 写入路径以防双写脑裂与丢单。
   - 若 SQLite 侧出现故障，应**留在 SQLite 路径内排查或使用 `npm run db:restore` 从经 SHA-256 校验的 WAL 热备快照恢复**。
3. **仅限人工应急演练**：遵循 [v0.6-production-foundation.md](./v06-production-foundation.md) 6.5 节流程，先停服并用 `npm run db:backup` 完整封存 SQLite 快照后，方可显式设置 `ALLOW_UNSAFE_JSON_ROLLBACK=1`。

---

## 7. 切流前检查单（Pre-Cutover Checklist）

在真正将试点环境从 `STORAGE_BACKEND=json` 切换至 `STORAGE_BACKEND=sqlite` 前，须逐项打勾确认：

- [ ] **运行时核验**：目标机 Node.js 版本 `>= 22.13.0`（Altare Node v22.14 已验证 `node:sqlite` + WAL + `STRICT` + `001~008` 迁移）。
- [ ] **测试基线通过**：本地与 CI 执行 `npm run check` 与 `npm test` 全部通过、0 跳过。
- [ ] **路径与环境隔离**：已明确区分 `.data/demo.sqlite` 与独立目录 `.data/pilot/pilot.sqlite`，环境变量中无 `ALLOW_UNSAFE_JSON_ROLLBACK=1`。
- [ ] **停写与 JSON 封存**：已停止旧 JSON 写服务，已通过 `npm run backup` 生成带 SHA-256 的最终 `demo.json` 归档。
- [ ] **预演无异常**：`npm run db:import -- --dry-run` 返回 `ok: true`、`anomalies: []`。
- [ ] **单事务导入与 10 项勾稽全绿**：`npm run db:import` 与 `npm run db:verify` 返回 `ok: true`、`diffCount: 0`，10 项勾稽全部 `PASS`。
- [ ] **基线 WAL 热备与恢复演练完成**：已运行 `npm run db:backup` 生成首份 `.sqlite` 快照，并在临时路径完成至少一次「热备 → 模拟写入 → 恢复 → 勾稽一致」演练。
- [ ] **只读启动双读验证**：首次以 `STORAGE_BACKEND=sqlite` 启动后，在开放写流量前调用 `GET /api/hq/storage/status` 与 `GET /api/hq/storage/verify`，确认 `matched: true`、`businessWriteCount: 0`、全部 PRAGMA（`WAL`、`foreign_keys=ON`、`recursive_triggers=ON`、`synchronous=FULL`）生效。
- [ ] **非演示认证配置就绪**：非演示模式已配置独立强口令（禁止默认演示密码、禁止三角色共用密码），审计日志 `.data/.../audit.log` 与数据库内 `audit_logs` 均正常可写。
