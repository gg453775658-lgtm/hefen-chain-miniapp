# 浔味连锁系统 v0.6 批次E：RBAC / 会话 / 微信登录地基（XW-502）

> 适用范围：批次E（XW-502）、GPT 一审十项安全加固（P0-01、P1-01 至 P1-09）、GPT 二审五项加固（P1-03-R2、P1-06-R2、P1-08-R2、P1-09-R2、R2-N01）、GPT 三审两项异常状态闭环（P1-03-R3、P1-09-R3）及 GPT 四审两项加固（P1-03-R4、R4-N01）。默认存储后端仍为 `json`（不切流），不接入真实支付与真实微信生产凭证；演示与模拟路径均显式标记，模拟资金操作同样按正式资金权限严格管控。

---

## 1. RBAC 角色、资金权最终表与职责分离

### 1.1 角色目录（11 个逻辑角色，支持一人多角色，必须个人账号）

| 角色代码 | 中文名 | 作用域 `scope_level` | 用户类型 `user_type` | 职责定位 |
|---|---|---|---|---|
| `hq_admin` | 总部管理员 | `organization` | `staff` | 普通账号创建/停用/改密、普通角色授权、会话撤销、员工微信邀请、存储诊断与总部只读；**不含任何资金权，且单独不可授予/撤销/重置财务或高权角色** |
| `hq_security` | 总部安全授权员 | `organization` | `staff` | **独立权限审批控制**：持有 `auth:grant_privileged_roles` 与 `auth:manage_finance_roles`，负责高权/财务角色授予、撤销及高权/财务账号（含 `hq_admin`/`hq_security`/`hq_finance`/`auditor`）凭证与状态治理；**不含任何资金权与日常业务写权** |
| `hq_ops` | 总部运营 | `organization` | `staff` | 总部看板、宣传 Banner、门店订单代建与制作流转、供货跟踪与非资金差异处理；**不含任何收款/退款/结算等资金权（已移除 `orders:pay`）** |
| `hq_finance` | 总部财务 | `organization` | `staff` | **唯一总部资金权归属**：总部收款、零售订单退款、T+1 结算、采购单付款、差异资金冲销、应付账款与经营报表 |
| `hq_supply` | 总部供应链 | `organization` | `staff` | 采购单审批（批准/驳回）、备货发运与签收差异核实/补发处理（不含资金冲销） |
| `store_manager` | 店长 | `store` | `staff` | 限本店：点单/POS、本店收款退款、制作流转、采购申请/付款/签收/取消、门店营业状态与商品售罄开关 |
| `store_cashier` | 门店收银 | `store` | `staff` | 限本店：订单查询、POS 开单、本店收款与退款；无制作改态、营业开关、售罄与采购权 |
| `store_kitchen` | 门店后厨 | `store` | `staff` | 限本店：订单查询、制作/出餐状态流转、商品售罄开关；无建单、收款、退款、营业开关与采购权 |
| `courier` | 配送员 | `organization` | `courier` | 供货在途脱敏任务查看与到站/送达/异常上报（受 `DISABLE_LOGISTICS_LOGIN` 开关控制） |
| `customer` | 顾客 | `global` | `customer` | 仅本人 `mini` 渠道订单查询、创建与支付 |
| `auditor` | 审计员 | `organization` | `auditor` | 全连锁只读与审计日志查阅；**无任何写操作与资金权限** |

### 1.2 资金权最终表（模拟资金同样按资金权限管控）

| 资金权限项 | 权限代码 | `hq_finance` | `hq_admin` | `hq_ops` | `hq_supply` | `hq_security` | `auditor` | `store_manager` | `store_cashier` | `store_kitchen` | `courier` | `customer` |
|---|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| 总部/门店零售收款 | `orders:pay` | **允许（组织）** | 禁止 | **禁止（已移除）** | 禁止 | 禁止 | 禁止 | **允许（限本店）** | **允许（限本店）** | 禁止 | 禁止 | 禁止 |
| 零售订单退款 | `orders:refund` | **允许（组织）** | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | **允许（限本店）** | **允许（限本店）** | 禁止 | 禁止 | 禁止 |
| 总部 T+1 结算 | `hq:settle` | **允许（组织）** | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 |
| 采购单付款 | `procurement:pay` | **允许（组织）** | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | **允许（限本店）** | 禁止 | 禁止 | 禁止 | 禁止 |
| 采购差异资金冲销 | `procurement:discrepancy_offset` | **允许（组织）** | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 |
| 顾客本人支付 | `orders:pay_own` | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | 禁止 | **允许（限本人 mini）** |

> 裁定说明：总部收款 / 退款 / T+1 结算 / 采购付款 / 差异冲销五项总部资金权，管理员（`hq_admin`）、运营（`hq_ops`）、供应链（`hq_supply`）、安全授权员（`hq_security`）、审计员（`auditor`）**全部禁止**，**仅财务（`hq_finance`）允许**；门店店长/收银保留本店收银范围。

### 1.3 职责分离与高权/财务角色独立控制（P1-01 / R2-N01）
1. **普通管理权与高权/财务授权控制分离（统一高权限角色目录单一来源）**：
   - 高权限与财务角色治理统一以 `server/rbac.mjs` 中的 `FINANCE_CONTROLLED_ROLES`、`PRIVILEGED_ROLES`（`hq_admin`、`hq_security`、`hq_finance`、`auditor`）以及 `requiredPermissionForRoleGovernance` / `requiredPermissionForTargetUserGovernance` 为**唯一真源**；用户创建、角色授予/撤销、密码重置、停用及代解绑微信等目标用户凭证治理入口共用同一判定函数，不各维护不一致清单。
   - `auth:manage_users`（归属 `hq_admin`）：仅覆盖普通账号与普通角色（`hq_ops`、`hq_supply`、门店三角色、`courier`、`customer`）。
   - `auth:grant_privileged_roles`（归属 `hq_security`）：控制高权限角色（`hq_admin`、`hq_security`、`auditor`）的创建、授予/撤销与账号凭证/状态治理（改密、停用、代解绑）。
   - `auth:manage_finance_roles`（归属 `hq_security`）：独立控制 `hq_finance` 角色的创建、授予、撤销，以及持有 `hq_finance` 角色账号的密码重置、停用与代解绑。
   - 单独 `hq_admin` 无法创建财务或高权账号、无法授予或撤销 `hq_finance`/`auditor`/`hq_admin`/`hq_security`，也无法独立重置密码或停用 `hq_finance` 与 `auditor` 等高权账号；须具备独立治理权限的 `hq_security` 方可执行。
2. **禁止自授资金权限**：任何管理员（包括同时持有 `auth:manage_finance_roles` 的账号）尝试为本人授予任何含资金权限的角色（`hq_finance`、`store_manager`、`store_cashier`），一律被路由层与服务层双重拒绝，返回 `403 SELF_FINANCIAL_GRANT_FORBIDDEN` 并写入审计。
3. **采购申请人不得自审**：采购单落申请人标识（JSON：`createdByUserId`/`createdByUsername`；SQLite：`purchase_orders.created_by_user_id` + `snapshot_json`）。审批（`approve`/`reject`）在服务层强制核验审批人 ≠ 申请人，否则返回 `403 SELF_APPROVAL_FORBIDDEN` 并写入 `supply.approval.self_blocked`。
4. **旧总部综合账号仅为兼容身份**：旧环境变量 `HQ_USER`/`HQ_PASS` 与 `DEMO_MODE` 下的 `显式环境演示账号` 显式标记 `compatOnly: true`，仅用于兼容历史 v0.5 审批/结算/演示回归路径，**严禁作为正式个人账号角色模板**；正式上线必须按职责拆分为独立个人账号（`hq_admin`、`hq_security`、`hq_finance`、`hq_ops`、`hq_supply`、`auditor`）。

### 1.4 完整角色 → 权限矩阵（权威真源：`server/rbac.mjs`）

| 权限代码 | 资金权 | `hq_admin` | `hq_security` | `hq_ops` | `hq_finance` | `hq_supply` | `store_manager` | `store_cashier` | `store_kitchen` | `courier` | `customer` | `auditor` |
|---|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|:---:|
| `orders:read` | | ✓(组织) | | ✓(组织) | ✓(组织) | | ✓(本店) | ✓(本店) | ✓(本店) | | | ✓(组织) |
| `orders:create` | | | | ✓(组织) | | | ✓(本店) | ✓(本店) | | | | |
| `orders:pay` | 是 | | | | ✓(组织) | | ✓(本店) | ✓(本店) | | | | |
| `orders:refund` | 是 | | | | ✓(组织) | | ✓(本店) | ✓(本店) | | | | |
| `orders:status` | | | | ✓(组织) | | | ✓(本店) | | ✓(本店) | | | |
| `orders:read_own` | | | | | | | | | | | ✓(本人) | |
| `orders:create_own` | | | | | | | | | | | ✓(本人) | |
| `orders:pay_own` | 是 | | | | | | | | | | ✓(本人) | |
| `store:ops_read` | | | | | | | ✓(本店) | ✓(本店) | ✓(本店) | | | |
| `store:status` | | | | | | | ✓(本店) | | | | | |
| `store:soldout` | | | | | | | ✓(本店) | | ✓(本店) | | | |
| `procurement:read` | | | | | | | ✓(本店) | | | | | |
| `procurement:create` | | | | | | | ✓(本店) | | | | | |
| `procurement:approve` | | | | | | ✓(组织) | | | | | | |
| `procurement:pay` | 是 | | | | ✓(组织) | | ✓(本店) | | | | | |
| `procurement:dispatch` | | | | ✓(组织) | | ✓(组织) | | | | | | |
| `procurement:dispatch_route` | | | | | | | | | | ✓(组织) | | |
| `procurement:receipt` | | | | | | | ✓(本店) | | | | | |
| `procurement:cancel` | | | | | | | ✓(本店) | | | | | |
| `procurement:discrepancy` | | | | ✓(组织) | ✓(组织) | ✓(组织) | | | | | | |
| `procurement:discrepancy_offset` | 是 | | | | ✓(组织) | | | | | | | |
| `supply:read` | | ✓(组织) | | ✓(组织) | ✓(组织) | ✓(组织) | | | | | | ✓(组织) |
| `supply:read_logistics` | | | | | | | | | | ✓(组织) | | |
| `supply:payables` | | ✓(组织) | | ✓(组织) | ✓(组织) | ✓(组织) | | | | | | ✓(组织) |
| `hq:read` | | ✓(组织) | ✓(组织) | ✓(组织) | ✓(组织) | ✓(组织) | | | | | | ✓(组织) |
| `hq:reports` | | ✓(组织) | | ✓(组织) | ✓(组织) | ✓(组织) | | | | | | ✓(组织) |
| `hq:settle` | 是 | | | | ✓(组织) | | | | | | | |
| `hq:banner` | | | | ✓(组织) | | | | | | | | |
| `storage:read` | | ✓(组织) | | | | | | | | | | ✓(组织) |
| `auth:manage_users` | | ✓(组织) | | | | | | | | | | |
| `auth:grant_privileged_roles` | | | ✓(组织) | | | | | | | | | |
| `auth:manage_finance_roles` | | | ✓(组织) | | | | | | | | | |
| `auth:revoke_sessions` | | ✓(组织) | | | | | | | | | | |
| `audit:read` | | ✓(组织) | ✓(组织) | | | | | | | | | ✓(组织) |
| `wechat:invite_staff` | | ✓(组织) | | | | | | | | | | |
| `wechat:bind_staff` | | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | ✓ | | ✓ |

### 1.5 默认拒绝与空授权集规则（P0-01）
- **新 RBAC 空授权集 = 无权限**：凡经 `auth.actor(req)` 构造的主体均带 `rbacAuthoritative: true` 及显式 `roleScopes` 数组；当用户全部角色被撤销后，实时重载的 `roleScopes = []`、`role = 'none'`、`permissions = []`，**绝不回落旧角色兼容映射**，普通权限与资金权限全部返回 `403 PERMISSION_DENIED`。
- **历史兼容仅限明确识别的非 RBAC 调用**：`resolveActorRoleScopes` 仅在不存在 `rbacAuthoritative` / `roleScopes` / `roles` 字段的遗留单测调用时才执行历史兼容映射。
- **区分首次初始化与管理员主动撤销**：SQLite 端通过 `user_role_scopes` 历史记录（`hasAnyRoleScopeHistory`）与 `organizations.metadata_json.rbacBootstrappedUserIds` 持久化记录已完成初始化的账号；一旦全部角色被管理员撤销，重启初始化绝不重新授予启动配置角色。

---

## 2. 会话安全、凭证唯一权威与组合限速

### 2.1 不透明令牌、SHA-256 摘要存储与时效截断
- 会话令牌采用 `crypto.randomBytes(32).toString('hex')`；服务端**仅存 SHA-256 摘要**（SQLite `sessions.token_digest` / JSON 内存 Map 键），令牌原文仅登录响应返回一次，绝不落库、不入日志、不入审计。
- 员工 / 配送员 / 审计员会话：绝对有效期默认 **8h**（硬上限 8h，超配自动截断），闲置超时默认 **30min**（硬上限 30min）。
- 顾客会话：默认 **7 天**（硬上限 7 天）。

### 2.2 唯一凭证权威与历史兼容会话永久撤销（P1-03 / P1-03-R2 / P1-03-R3 / P1-03-R4）
- **统一凭证权威**：旧兼容账号（`STORE_*` / `STORE_ACCOUNTS` / `HQ_*` / `LOGISTICS_*` / `DEMO_MODE`）迁入内部用户库（SQLite `users` / JSON 内存用户表）后，登录校验**统一以内部用户库 `passwordHash` 为唯一权威**，不再回落启动配置密码；管理端改密后旧密码立即失效（401）、新密码立即生效（200）、旧会话立即撤销，且 SQLite 重启后不覆盖已修改的持久化密码。
- **区分「暂时不可访问」与「永久撤销」两种语义**（`COMPAT_SESSION_STATES`）：
  - **暂时不可访问（`temporary_unavailable`）**：仅用于不撤销会话本身的临时性拦截（如来源/入口/全局限速等），条件解除后原会话在有效期内可继续使用。
  - **永久撤销（`permanent_revoke`）**：因**关闭演示模式**（`DEMO_MODE` 关闭、`compat_demo_disabled`）、**停用配送认证**（`DISABLE_LOGISTICS_LOGIN=1` 等、`compat_logistics_disabled`）、**禁用/移除兼容账号配置**（`HQ_*`/`STORE_*`/`STORE_ACCOUNTS`/`LOGISTICS_*` 关闭或门店范围收缩、`compat_account_disabled`）以及**非演示/生产环境禁用模拟微信**（`compat_wechat_mock_disabled`）而失效的历史兼容会话，一律归类为**永久撤销**而非暂时不可访问。
- **全路径统一永久撤销机制、外层事务解耦与批量配置清扫同级守卫（P1-03-R3 / P1-03-R4）**：
  - **全路径统一守卫（无旁路）**：启动清扫、配置重载批量清扫（`reloadCompatConfig` / `revokeDisallowedCompatSessions`）、常规会话解析及已有事务句柄路径（如 `server/wechat-auth.mjs` 的 `bindStaffWechat` 事务内核验 `auth.verifyActiveSession(..., tx)`）均走**同一套永久撤销待持久化守卫（`pendingCompatRevocations` + 读异常待补扫策略快照 `pendingCompatSweeps`）与统一持久化/告警管线**，在同一事务/保存点内将 `sessions.status` 置为 `'revoked'` 并调用 `recordBusinessWrite(orgId, 'auth.session.compat_revoke')` 推进安全状态指纹与 `storage-state.json` 切流清单。
  - **批量配置变更存储异常保障（P1-03-R4）**：配置重新加载触发批量清扫时，先将全部命中 `PERMANENT_REVOKE` 的活跃会话登记进 `pendingCompatRevocations`（若扫描读库本身失败则登记带截止时间戳的策略快照至 `pendingCompatSweeps`），再统一经 `flushPendingCompatRevocations` -> `persistCompatRevocationIndependently` 落库。批量事务失败时，所有目标历史会话持续处于 fail-closed 失效状态（返回 401）并保留健康告警与 `auth.session.compat_revoke.failed` 审计记录；故障期间即使配置改回/恢复，也不得让已判定必须撤销的历史会话复活；仅在存储异常解除并确认持久化落库成功后才清除守卫并解除健康告警。
  - **不依赖外层业务事务成败**：当在已有外层事务句柄中触发兼容会话永久撤销时，除登记进程内 fail-closed 拒绝守卫外，通过 `onTransactionSettled` 根事务结算回调保证——无论外层业务事务（或嵌套保存点）回滚与否，根事务释放写锁后立即经独立事务完成撤销持久化与安全状态指纹同步，绝不因外层业务失败而丢失撤销。
  - **撤销持久化异常不静默**：独立撤销或批量撤销分支持久化失败时绝不静默吞错——立即维持进程内 fail-closed 安全拒绝（即使期间恢复兼容配置也不得恢复旧会话可用），同步通过 `console.error` 日志、外部审计 `auth.session.compat_revoke.failed` 与 `GET /api/health`（`healthy = false`、`security.healthy = false`、`security.compatRevocation`）三处明确告警；存储异常解除后自动（或经 `flushPendingCompatRevocations()` / `reloadCompatConfig()`）完成最终落库撤销与指纹登记并恢复健康状态。
  - **恢复配置或重启 SQLite 后旧会话永不复活**：重新开启 `DEMO_MODE`、重新启用配送登录或重新配置兼容账号后，已被永久撤销的历史会话依然返回 401，必须通过重新认证签发全新令牌与新会话记录。

### 2.3 组合登录限速与可信客户端来源口径（P1-06）
- **四维组合密码限速**（统一持久化在 SQLite `login_attempts` / JSON 有界 Map）：
  1. **账号维度**（`u:<sha256(username)>`）：默认 10 分钟内失败 `AUTH_LOGIN_MAX_ATTEMPTS=10` 次锁定 `AUTH_LOGIN_LOCK_SECONDS=600` 秒；成功登录清零该账号计数。
  2. **可信客户端来源维度**（`src:<sha256(trustedIp)>`）：默认 10 分钟内同源失败 `AUTH_SOURCE_MAX_ATTEMPTS=30` 次锁定 `AUTH_SOURCE_LOCK_SECONDS=600` 秒，防多账号撞库/密码喷洒；单账号成功登录不清零来源计数。
  3. **认证入口维度**（`entry:<entry>:<sha256(trustedIp)>`）：默认 10 分钟内单入口失败 `AUTH_ENTRY_MAX_ATTEMPTS=40` 次锁定 `AUTH_ENTRY_LOCK_SECONDS=300` 秒。
  4. **系统全局维度**（`global:auth`）：默认 10 分钟内全系统失败 `AUTH_GLOBAL_MAX_ATTEMPTS=100` 次锁定 `AUTH_GLOBAL_LOCK_SECONDS=300` 秒。
- **微信限速、上游预算与超时保护**：
  - 微信入口来源限速（`WECHAT_SOURCE_MAX_REQUESTS=30`）与微信全局限速（`WECHAT_GLOBAL_MAX_REQUESTS=120`），超限返回 `429 WECHAT_RATE_LIMITED`。
  - 微信上游 `code2Session` 调用预算（`WECHAT_UPSTREAM_MAX_CALLS=60` / `WECHAT_UPSTREAM_WINDOW_SECONDS=60`），超限返回 `429 WECHAT_UPSTREAM_BUDGET_EXCEEDED`。
  - 上游调用强制超时中止（`WECHAT_UPSTREAM_TIMEOUT_MS=5000`），超时返回 `504 WECHAT_UPSTREAM_TIMEOUT`。
- **可信客户端来源口径**：
  - **默认绝不信任客户端请求头**（`X-Forwarded-For` / `X-Real-IP` 一律忽略），来源固定取服务端 TCP 连接对端地址 `req.socket.remoteAddress`。
  - 仅当显式配置 `TRUST_PROXY=1` 且（如配置 `TRUSTED_PROXY_IPS`）直连对端命中受控代理白名单时，才从 `X-Forwarded-For` 右侧跳过受控代理跳点取首个客户端来源 IP，防止伪造头绕过限速。
- **限速记录清理与有效锁定保护（P1-06-R2）**：JSON 与 SQLite 采用完全一致的清理与容量保护规则——先清理已过窗且未锁定的记录，容量不足时仅允许按时间驱逐最旧的**未锁定**单账号及非保护维度记录，**任何清理分支（含后备分支）均严禁提前删除仍处于有效锁定期（`locked_until > now`）的记录**；若容量全部被有效锁定与保护记录占满而无法腾出新槽位，则安全拒绝新尝试（`429 LOGIN_RATE_LIMITED`，`dimension: 'capacity'`），绝不以删除有效锁定换取容量。

### 2.4 安全审计同事务与撤销优先持久化补偿闭环（P1-09 / P1-09-R2 / P1-09-R3 / R4-N01 / R5-N01）
- **统一事务（Fail-Closed）**：SQLite 模式下，密码登录成功、微信顾客登录成功、用户创建、角色授予/撤销、账号停用、改密、微信邀请签发与员工微信绑定/解绑，均与 `audit_logs` 写入在**同一 SQLite 事务**中提交；若审计写入失败，整个事务回滚并返回 `500 AUDIT_WRITE_FAILED`，杜绝被误报成功的未审计身份操作。
- **登录失败与限速原子可追踪**：密码登录失败在同事务内同步更新 `login_attempts` 与 `audit_logs`；若审计表故障，限速状态仍通过独立事务持久化提交并落补偿记录。
- **登出与紧急撤销优先策略 + 可跨重启恢复的幂等持久化补偿闭环**：
  - `POST /api/auth/logout` 与 `POST /api/hq/sessions/revoke` 优先在单事务内同时完成撤销、安全状态指纹登记与 DB 审计；若 `audit_logs` 写入故障，**绝不回滚撤销**——立即通过独立事务提交会话撤销与安全状态指纹，并写入持久化补偿文件（`<audit.log>.compensation.jsonl`）。无论审计是否故障，已撤销会话均永久失效、重启不恢复。
  - **脱敏、唯一标识与单条记录完整性校验（R4-N01）**：补偿记录严格沿用 `server/audit.mjs` 的白名单与深度脱敏规范（`sanitizeDetail` / `redactSensitiveText`），不落明文密码、令牌或敏感头；每条补偿分配全局唯一 `compensationId`，补录写入 SQLite `audit_logs` 时使用确定性主键 `comp:<compensationId>` 与 `request_id`。每条落盘记录采用 `xunwei-comp-v2` 封装，附加规范化正文字节长度 `_len`、SHA-256 校验和 `_crc` 与强制换行分隔符 `\n`，支持单条记录独立完整性判定。
  - **磁盘持久性确认、隔离留证统一完整性校验与截断顺序闸门（P1-09-R3 / R4-N01 / R5-N01）**：
    - 补偿记录追加写入与 `flushAuditCompensations()` 处理终态（`status: 'flushed'`）写入均执行 `openSync` + `writeSync` 循环 + 文件 `fsyncSync` + 父目录元数据 `fsyncSync` 确认；真实 I/O 刷盘故障（如 `EIO`/`ENOSPC`）按持久化失败处理，不静默忽略。
    - **抗部分写入、隔离留证统一完整性与截断顺序闸门（R5-N01）**：写入发生半截 I/O 失败时立即标记损坏证据与健康/审计告警（`auth.audit.compensation.corrupt`），不返回 `persisted = true`；后续追加写入或重启加载（`syncCompensationsFromDisk`）发现不完整/校验失败尾部时，隔离留证文件（`<audit.log>.compensation.jsonl.corrupt.jsonl`）纳入与活跃补偿文件统一的 `xunwei-comp-v2` 完整性机制（`_fmt`/`_len`/`_crc` + 换行边界 + 文件与目录 `fsyncSync` + 写后回读校验确认刚追加记录完整可解析、`_len`/`_crc` 校验通过且 `fragmentSha256` 一致）。**严格执行顺序闸门：只有隔离证据写入、fsync 与写后回读校验全部通过后，才允许截断活跃文件残缺尾部并 fsync**；隔离任一步失败时，活跃文件残片字节原样保留不截断，health 维持告警，待故障解除后重试完成隔离与截断。
    - **隔离文件加载统一校验、向后兼容与告警跨重启不丢失（R5-N01）**：加载 `.corrupt.jsonl` 时逐行执行封装完整性与必填字段校验；读取异常（`quarantine_read_error`）、无法解析/截断行（`quarantine_json_parse_error` / `quarantine_incomplete_line_no_newline`）、校验和或封装破坏（`quarantine_checksum_mismatch` / `quarantine_invalid_integrity_envelope`）一律不得静默跳过，必须以稳定去重标识计入损坏证据与 health/审计告警，且不阻断其余完好隔离记录与正常补偿记录恢复。对历史旧格式（无 `_fmt`/`_len`/`_crc` 的 `corrupt_evidence` 行）保持向后兼容（标记 `legacy: true` 并恢复证据与告警），新追加一律写入 `xunwei-comp-v2`。跨多次重启后损坏证据（含隔离文件自身损坏/解析异常）与 health 告警持续保留，按稳定标识幂等去重不放大计数。
    - **落盘回读完整性校验**：活跃补偿文件与隔离留证文件每次写盘完成后均回读尾部校验换行分隔、JSON 可解析性及 `_len`/`_crc` 匹配；任何不可解析、被静默截断或校验失败的记录绝不误报持久化成功。
  - **重启恢复与人工幂等重放（不加后台自动重试）**：服务启动时自动加载 `<audit.log>.compensation.jsonl` 与历史隔离留证文件 `<audit.log>.compensation.jsonl.corrupt.jsonl`，将校验通过的未完成项恢复至待处理队列、已记录 `status: 'flushed'` 终态的补偿项纳入去重集合；保持人工触发 `flushAuditCompensations()` + 按 `comp:<compensationId>` 幂等补录，且人工 flush 会顺带补落盘此前写盘/fsync/部分写入失败的历史待补记录与处理终态记录——重复 flush 或重启后再次 flush 均不丢失有效记录、不产生重复审计。
  - **未持久化欠账与损坏记录纳入健康判断（不提前解除告警，P1-09-R3 / R4-N01 / R5-N01）**：`auth.getAuditCompensationHealth()` 与 `GET /api/health` 明确暴露 `unpersistedCompensationCount`、`corruptCompensationCount` 及 `audit.compensation` 下的 `unpersistedCount`、`unpersistedPendingCount`、`unpersistedResolutionCount`、`corruptRecordCount`、`parseErrorCount`、`isolatedTailCount`、`quarantinePath`、`corruptEvidence`、`lastCorruptError`、`writeFailCount`、`consecutiveWriteFailures`、`lastWriteError`、`lastWriteFailureAt`；只要存在任何历史未持久化记录、未持久化处理终态、活跃补偿文件损坏或隔离留证文件自身读取/解析/校验异常，`audit.healthy` 与 `audit.compensation.healthy` 持续保持 `false`——**后续单次成功写入清零 `consecutiveWriteFailures` 绝不掩盖历史欠账或损坏告警**。

---

## 3. 个人账号治理与内部 User ID 口径

### 3.1 内部 User ID 服务端生成口径（P1-02）
- `POST /api/hq/users` **严格执行新增语义，内部 User ID 一律由服务端生成（`usr:<uuid>`），不接受客户端指定 `id`/`userId`**：
  - 若客户端传入已存在的内部 ID，返回 `409 DUPLICATE_USER_ID`；
  - 若客户端传入任意自定义 ID，返回 `400 CLIENT_USER_ID_FORBIDDEN`；
  - 数据库仓储层 `createUser` 采用纯 `INSERT` 语义（绝不走 `UPDATE` 覆盖），禁止借创建接口修改既有用户的密码、角色、状态、会话或微信绑定。
- `AUTH_USERS_JSON` 启动配置仅允许提供 `passwordHash`（`scrypt$...`），严禁明文 `password`/`pass`、严禁重复用户名、重复 `id` 或不同账号共用相同密码哈希。

### 3.2 生成 scrypt 密码哈希

```bash
node --input-type=module -e "import { hashPassword } from './server/auth.mjs'; console.log(hashPassword(process.argv[1]));" "ReplaceWithStrongPassword#2026"
```

### 3.3 管理员账号治理接口
- `GET /api/hq/users`（需 `auth:manage_users` / `auth:grant_privileged_roles` / `auth:manage_finance_roles`）：查询用户、角色范围与脱敏外部身份。
- `POST /api/hq/users`（需 `auth:manage_users`；含财务角色加检 `auth:manage_finance_roles`；含其他高权角色加检 `auth:grant_privileged_roles`）。
- `POST /api/hq/users/:userId/roles/grant` / `revoke`（按目标角色分级检权；任何角色自授资金权一律 `403 SELF_FINANCIAL_GRANT_FORBIDDEN`）。
- `POST /api/hq/users/:userId/disable` / `password`（统一按 `requiredPermissionForTargetUserGovernance` 依目标用户角色/身份分级检权：财务账号须 `auth:manage_finance_roles`，高权账号含 `hq_admin`/`hq_security`/`auditor` 须 `auth:grant_privileged_roles`，普通账号须 `auth:manage_users`）。
- `POST /api/hq/sessions/revoke`（需 `auth:revoke_sessions`）。
- `GET /api/hq/audit`（需 `audit:read`）。

---

## 4. 顾客归属、下单幂等隔离与微信登录地基

### 4.1 顾客归属与下单幂等重放隔离（P1-04）
- 顾客登录后下单绑定 `customerUserId`（JSON 订单字段 + SQLite `orders.customer_user_id`）；非 `DEMO_MODE` 严禁匿名顾客下单/查单/支付（`401 CUSTOMER_AUTH_REQUIRED`）。
- **显式/隐式幂等键统一按内部 User ID 隔离（双后端一致）**：
  - 顾客 A 与顾客 B 即使使用完全相同的 `(clientId, requestId)` 或相同的显式 `Idempotency-Key`，因归属命名空间严格绑定各自 `customerUserId`，互不返回对方订单、互不错误归属、各自重放不重复预占库存。
  - 返回任何已有订单前强制重验订单所有者与访问权限（不匹配返回 `403 ORDER_OWNERSHIP_DENIED`）。
  - `DEMO_MODE=1` 下的历史匿名兼容请求严禁访问、重放或命中任何已绑定内部用户的订单。

### 4.2 顾客与员工身份持续会话约束（P1-07）
- **用户类型 / 角色类型 / 认证方式 / 会话类型四维统一约束**：
  - `createUser`、`grantUserRole` 与 `AUTH_USERS_JSON` 强制校验角色 `userType` 与账号 `userType` 一致，禁止向顾客账号授予员工/配送/审计角色（`400 ROLE_USER_TYPE_MISMATCH`）。
  - `resolveSession` 与 `evaluateAuthorization` 持续按 `sessionType` 与 `authMethod` 过滤权限：顾客会话及微信顾客认证会话（`wechat_miniapp` / `wechat_mock`）**永不获得任何员工权限**；即使底层数据库记录被异常篡改角色或更改 `user_type`，既有微信顾客会话仍不会获得员工权限（`user_type` 偏离时会话立即失效）。
  - 员工/配送/审计会话必须来自独立员工密码认证，不可经顾客微信入口获取。
  - **模拟微信会话非演示环境立即失效**：在 `DEMO_MODE=1` + `WECHAT_MOCK=1` 下签发的模拟微信会话（`simulated: true` / `authMethod: 'wechat_mock'`），一旦切换到非演示或 `NODE_ENV=production` 环境，`resolveSession` 立即拒绝使其失效（401）。

### 4.3 微信登录与员工一次性邀请并发原子消费（P1-05）
- `POST /api/auth/wechat/login` 配置门控与隐私边界保持不变（`AppSecret`/`session_key`/`OpenID` 绝不出服务端或入审计）。
- `POST /api/hq/wechat/invites` 仅存邀请令牌 SHA-256 摘要，带有效期与单次使用语义。
- `POST /api/auth/wechat/bind-staff`（双后端一致）：
  - 异步 `code2Session` 完成后，以**最终提交时间 `commitNow`** 在原子临界区（SQLite 单事务 / JSON 同步无 `await` 临界区）内重新核验：会话仍有效（未被撤销/登出/过期）、员工账号未停用、实时仍具备 `wechat:bind_staff` 权限、邀请状态仍为 `active` 且未过期、目标员工一致。
  - 双后端严格保证并发使用同一邀请**最多 1 次成功**，其余返回 `409 INVITE_ALREADY_USED`；上游期间过期返回 `409 INVITE_EXPIRED`；会话撤销返回 `401 SESSION_REVOKED`；账号停用/权限撤销返回 `403`。
  - 任何上游失败、微信身份已被他人绑定（`409 IDENTITY_ALREADY_BOUND`）或校验失败，均回滚/不修改邀请状态，绝不错误消耗邀请。

---

## 5. SQLite 安全状态恢复保护与历史恢复失效策略（P1-08）

### 5.1 安全治理变更与主动登出纳入批次D切流与恢复指纹（P1-08 / P1-08-R2）
- 在 SQLite 模式下，全部关键身份治理变更与真实会话撤销（`rbac.user.create`、`rbac.role.grant`、`rbac.role.revoke`、`rbac.user.disable`、`rbac.user.password_change`、`auth.session.revoke`、`auth.logout`、`auth.session.compat_revoke`、`auth.customer.create`、`auth.wechat.customer.create`、`wechat.invite.create`、`wechat.staff.bind`、`wechat.staff.unbind`）均在**同一 SQLite 事务**内调用 `recordBusinessWrite` 推进 `organizations.metadata_json` 的 `businessWriteCount` / `lastBusinessWriteId` / `cutoverLocked`，并在提交后同步落盘 `storage-state.json`。
- **主动登出与管理员撤销同级别保护**：`POST /api/auth/logout` 确有有效活跃会话被撤销时，无论处于正常审计路径还是审计故障补偿路径，均在撤销同事务内登记安全状态变更并同步切流清单；重复登出（会话已撤销/不存在）不重复登记、不推进指纹。
- 任何安全状态正式变更或主动登出后，若被静默替换为过时 SQLite 副本，或执行了未带 `--sync-manifest` 的历史恢复，服务启动防回退闸门将立即拒绝启动（`ERR_SQLITE_STATE_REGRESSION`），绝不无提示接受过时副本导致已撤销权限、已停用账号、已登出会话或已更换旧密码悄然复活。

### 5.2 正式历史恢复后会话与未消费邀请强制失效策略
- 执行带 `--sync-manifest` 的正式授权历史恢复（`runSqliteRestore`）时，恢复流程在提交新 `recoveryEpoch` 与 `db.restore.sqlite` 审计的同一事务内强制执行：
  1. 将恢复目标库中所有 `sessions.status = 'active'` 的既有会话统一置为 `status = 'revoked'`（`revoke_reason = 'db_restore:<recoveryEpoch>'`）；
  2. 将恢复目标库中所有 `user_invites.status = 'active'` 的未消费邀请统一置为 `status = 'revoked'`；
  3. 将失效计数写入 `recoveryRecord.securityInvalidation`（同步记录到 `organizations.metadata_json`、`audit_logs` 与 `storage-state.json`）。
- **结论**：历史恢复绝不会让任何历史会话或已撤销会话重新有效，也不会让未消费的旧员工微信邀请在恢复后继续可用；所有操作员与顾客在历史恢复后必须重新认证，所需邀请须由管理员重新签发。

---

## 6. 裁定项与遗留风险（如实披露）

1. **MFA 分期裁定（正式营业前强制）**：管理员（`hq_admin`）、安全授权员（`hq_security`）与财务（`hq_finance`）的 MFA 二次验证**经裁定允许分期实现**（本轮仅保留 `users.mfa_enabled` 与响应中的 `mfaEnabled` 字段，未接入 TOTP/短信/硬件密钥挑战流程）；**真实营业上线前必须强制启用 MFA，未上线 MFA 前不得切入真实资金营业环境**。
2. **JSON 后端仅演示裁定（禁止作生产后端）**：默认存储后端仍保持 `json`（不切流）。**明确裁定：`json` 后端下的个人账号、会话摘要 Map、微信身份、一次性邀请与登录限速计数均驻进程内存，服务重启即清空且无数据库级跨表原子事务，仅用于本地开发与演示，严禁作为生产或正式门店试点后端**；正式试点必须使用经过批次C/D/E验证的 `sqlite` 后端（v0.6）或后续 PostgreSQL（v0.7）。
3. **真实微信凭证未联调**：本批次不接真实支付与真实微信小程序生产凭证；真机 `wx.login` 联调待正式小程序主体与凭证到位后在安全环境实测。
4. **前端 RBAC 管理与绑定 UI 延后**：本批次聚焦后端 RBAC、会话安全、限速与微信地基 API；前端用户管理/角色审批/微信绑定界面经裁定允许延后至后续前端批次衔接。
5. **极端双故障边界已知限制（GPT 四审裁定，不计 P1）**：
   - **会话存储故障 + 进程崩溃导致进程内待撤销守卫丢失**：`pendingCompatRevocations` / `pendingCompatSweeps` 为进程内 fail-closed 守卫；若兼容会话撤销持久化期间发生 SQLite 存储故障且紧接着进程异常崩溃重启，进程内守卫将随进程退出丢失。此为演示/单机阶段已知限制，正式营业上线须具备跨进程持久化撤销保障或故障后统一会话失效机制。
   - **审计库 + 补偿磁盘双故障叠加进程退出丢失内存补偿**：当 SQLite `audit_logs` 与本地补偿磁盘同时不可写时，补偿记录暂存于进程内存并持续告警；若此时进程退出，尚未落盘的内存补偿将丢失。接受物理双故障限制，正式营业须配套双故障停服/告警/恢复后人工核对与补录规程。


### R2 安全收口与升级说明

- 普通业务写入在异步正文完成后，以当时的会话、授权及业务时间同步进入业务事务；已提供而失效的凭据禁止降级匿名。SQLite 当前设计为单实例，加业务事务约束；PostgreSQL/多实例须补事务内授权和并发控制，不得凭此声称多实例安全。
- 会话持久保存入口上下文版本及入口类别，同时以当前账号授权求交集。门店入口只含选定门店角色，总部入口只含总部角色；专用入口和角色码入口均不扩权；通用个人入口保持合法多角色组合。无法确定历史入口的旧会话需重新登录。
- 微信请求的同一截止时间覆盖响应头和正文消费；员工绑定 HTTP 参数白名单及提交时实时会话复核继续生效；顾客再次登录与当前有效权限一致。
- DEMO_MODE 仅控制模拟业务。所有演示登录均需显式、独立环境变量；旧公开账号名字退役。现有兼容账号配置关闭时永久撤销机制保持；恢复配置不能复活旧会话。测试单独动态注入凭据，不继承生产配置。
- 验收：保持 R1 全套回归语义，增加 R2 请求提交时权限、专用入口跨重启、演示开关、微信正文超时与顾客权限一致性专项。仍不接真实支付、微信或生产部署。

### R3 门禁补充

微信模式、当前凭证与配置切换由同一服务端配置快照控制；正式配置重载递增代际（包括恢复旧配置）。上游结果必须属于当前代际与相关字段，方可建档、签发或消费员工邀请。移除 WECHAT_MOCK、关闭演示模式或转生产时，旧mock会话永久撤销，恢复配置不复活。限流/限时数值仍为启动时配置。顾客自查/mini下单的失效凭据按401认证契约拒绝，POS/总部/门店受保护业务保留历史403；所有失效凭据均不得降级为匿名演示请求。
