import { Fault } from './model.mjs';

/**
 * XW-502 RBAC 角色、权限目录、角色-权限矩阵与服务端范围鉴权引擎。
 * 原则：
 * 1. 默认拒绝（Default Deny）：未知角色、未知权限、缺失作用域或未显式授权一律 403 PERMISSION_DENIED。
 * 2. 职责分离：hq_admin 默认不含任何资金权（无 hq:settle、orders:refund、orders:pay、procurement:pay、procurement:discrepancy_offset）；
 *    hq_ops 同样不含任何资金权（已移除 orders:pay）；资金权集中归属 hq_finance；采购审批归属 hq_supply；
 *    高权限与财务角色治理需独立权限点（auth:grant_privileged_roles / auth:manage_finance_roles，归属 hq_security），
 *    普通 hq_admin 单独不可授予/撤销/接管财务账号；任何管理员严禁自授本人资金权限；
 *    auditor 仅只读与审计；门店三角色按收银/后厨/店长拆分。
 * 3. 一人多角色 + 作用域：每个授权项携带 scopeLevel（global/organization/store）与 storeId，
 *    门店数据范围完全由服务端会话授权决定，不信任客户端传参。
 */

export const SCOPE_LEVELS = Object.freeze({
  GLOBAL: 'global',
  ORGANIZATION: 'organization',
  STORE: 'store',
});

export const ROLES = Object.freeze({
  hq_admin: Object.freeze({
    id: 'role:hq_admin',
    code: 'hq_admin',
    name: '总部管理员',
    scopeLevel: SCOPE_LEVELS.ORGANIZATION,
    userType: 'staff',
    description: '普通账号管理、普通角色授权、会话撤销、员工微信邀请与总部只读；不含任何资金权，且单独不可授予/撤销/重置财务或高权角色',
  }),
  hq_security: Object.freeze({
    id: 'role:hq_security',
    code: 'hq_security',
    name: '总部安全授权员',
    scopeLevel: SCOPE_LEVELS.ORGANIZATION,
    userType: 'staff',
    description: '独立权限审批控制：高权限角色与财务角色授予/撤销/凭证重置控制；不含任何资金权或业务写权',
  }),
  hq_ops: Object.freeze({
    id: 'role:hq_ops',
    code: 'hq_ops',
    name: '总部运营',
    scopeLevel: SCOPE_LEVELS.ORGANIZATION,
    userType: 'staff',
    description: '总部运营看板、宣传 Banner、门店订单代建与制作流转（不含任何收款/退款/结算等资金权）与供货跟踪',
  }),
  hq_finance: Object.freeze({
    id: 'role:hq_finance',
    code: 'hq_finance',
    name: '总部财务',
    scopeLevel: SCOPE_LEVELS.ORGANIZATION,
    userType: 'staff',
    description: '资金权归属：T+1 结算、零售退款、采购付款、差异资金冲销、应付账款与经营报表',
  }),
  hq_supply: Object.freeze({
    id: 'role:hq_supply',
    code: 'hq_supply',
    name: '总部供应链',
    scopeLevel: SCOPE_LEVELS.ORGANIZATION,
    userType: 'staff',
    description: '采购单审批、备货发运与签收差异核实/补发处理（不含资金冲销）',
  }),
  store_manager: Object.freeze({
    id: 'role:store_manager',
    code: 'store_manager',
    name: '店长',
    scopeLevel: SCOPE_LEVELS.STORE,
    userType: 'staff',
    description: '限本店：点单/POS、收款退款、制作流转、采购下单/付款/签收/取消、营业与售罄开关',
  }),
  store_cashier: Object.freeze({
    id: 'role:store_cashier',
    code: 'store_cashier',
    name: '门店收银',
    scopeLevel: SCOPE_LEVELS.STORE,
    userType: 'staff',
    description: '限本店：订单查询、POS 开单、收款与退款；不可操作采购、制作状态或营业开关',
  }),
  store_kitchen: Object.freeze({
    id: 'role:store_kitchen',
    code: 'store_kitchen',
    name: '门店后厨',
    scopeLevel: SCOPE_LEVELS.STORE,
    userType: 'staff',
    description: '限本店：订单查询、出餐制作状态流转与商品售罄开关；不可收款、退款或采购',
  }),
  courier: Object.freeze({
    id: 'role:courier',
    code: 'courier',
    name: '配送员',
    scopeLevel: SCOPE_LEVELS.ORGANIZATION,
    userType: 'courier',
    description: '在途配送脱敏视图查询与途经/送达/异常上报，受配送登录禁用开关控制',
  }),
  customer: Object.freeze({
    id: 'role:customer',
    code: 'customer',
    name: '顾客',
    scopeLevel: SCOPE_LEVELS.GLOBAL,
    userType: 'customer',
    description: '仅本人 mini 渠道订单查询、下单与支付',
  }),
  auditor: Object.freeze({
    id: 'role:auditor',
    code: 'auditor',
    name: '审计员',
    scopeLevel: SCOPE_LEVELS.ORGANIZATION,
    userType: 'auditor',
    description: '全局只读与审计日志查阅；无任何写操作权限',
  }),
});

export const ROLE_CODES = Object.freeze(Object.keys(ROLES));

export const PERMISSIONS = Object.freeze({
  // 零售订单
  'orders:read': Object.freeze({ resource: 'orders', action: 'read', description: '查询门店或全连锁零售订单', financial: false }),
  'orders:create': Object.freeze({ resource: 'orders', action: 'create', description: '创建门店零售/POS 订单', financial: false }),
  'orders:pay': Object.freeze({ resource: 'orders', action: 'pay', description: '执行门店零售订单收款', financial: true }),
  'orders:refund': Object.freeze({ resource: 'orders', action: 'refund', description: '执行零售订单退款', financial: true }),
  'orders:status': Object.freeze({ resource: 'orders', action: 'status', description: '推进零售订单制作与出餐状态', financial: false }),
  'orders:read_own': Object.freeze({ resource: 'orders', action: 'read_own', description: '顾客查询本人 mini 订单', financial: false }),
  'orders:create_own': Object.freeze({ resource: 'orders', action: 'create_own', description: '顾客创建本人 mini 订单', financial: false }),
  'orders:pay_own': Object.freeze({ resource: 'orders', action: 'pay_own', description: '顾客支付本人 mini 订单', financial: true }),

  // 门店运营
  'store:ops_read': Object.freeze({ resource: 'store', action: 'ops_read', description: '查看本店营业状态与售罄配置', financial: false }),
  'store:status': Object.freeze({ resource: 'store', action: 'status', description: '切换本店营业/打烊状态', financial: false }),
  'store:soldout': Object.freeze({ resource: 'store', action: 'soldout', description: '设置本店商品手动售罄状态', financial: false }),

  // 采购与供应链
  'procurement:read': Object.freeze({ resource: 'procurement', action: 'read', description: '查看本店采购单、钱包与库存', financial: false }),
  'procurement:create': Object.freeze({ resource: 'procurement', action: 'create', description: '提交本店采购单', financial: false }),
  'procurement:approve': Object.freeze({ resource: 'procurement', action: 'approve', description: '审批（批准/驳回）采购单', financial: false }),
  'procurement:pay': Object.freeze({ resource: 'procurement', action: 'pay', description: '执行采购单付款（资金权）', financial: true }),
  'procurement:dispatch': Object.freeze({ resource: 'procurement', action: 'dispatch', description: '执行采购单备货、发车与配送调度', financial: false }),
  'procurement:dispatch_route': Object.freeze({ resource: 'procurement', action: 'dispatch_route', description: '配送员上报到站、送达与途经异常', financial: false }),
  'procurement:receipt': Object.freeze({ resource: 'procurement', action: 'receipt', description: '门店采购签收与补发签收入库', financial: false }),
  'procurement:cancel': Object.freeze({ resource: 'procurement', action: 'cancel', description: '门店取消未备货采购单', financial: false }),
  'procurement:discrepancy': Object.freeze({ resource: 'procurement', action: 'discrepancy', description: '处理采购签收差异（补发/无冲销核实闭环）', financial: false }),
  'procurement:discrepancy_offset': Object.freeze({ resource: 'procurement', action: 'discrepancy_offset', description: '确认采购签收差异资金冲销退款（资金权）', financial: true }),
  'supply:read': Object.freeze({ resource: 'supply', action: 'read', description: '查看总部全链路供货、库存与差异总览', financial: false }),
  'supply:read_logistics': Object.freeze({ resource: 'supply', action: 'read_logistics', description: '配送员查看脱敏在途配送任务', financial: false }),
  'supply:payables': Object.freeze({ resource: 'supply', action: 'payables', description: '查看采购应付账款汇总', financial: false }),

  // 总部经营、结算与存储
  'hq:read': Object.freeze({ resource: 'hq', action: 'read', description: '查看总部经营汇总与账本看板', financial: false }),
  'hq:reports': Object.freeze({ resource: 'hq', action: 'reports', description: '查看并导出总部经营报表 CSV', financial: false }),
  'hq:settle': Object.freeze({ resource: 'hq', action: 'settle', description: '执行总部 T+1 资金结算批次（资金权）', financial: true }),
  'hq:banner': Object.freeze({ resource: 'hq', action: 'banner', description: '修改总部首页宣传 Banner', financial: false }),
  'storage:read': Object.freeze({ resource: 'storage', action: 'read', description: '查看存储后端状态与双读一致性校验', financial: false }),

  // 身份、权限、会话与审计
  'auth:manage_users': Object.freeze({ resource: 'auth', action: 'manage_users', description: '普通账号创建/停用/改密与普通非高权角色授予/撤销', financial: false }),
  'auth:grant_privileged_roles': Object.freeze({ resource: 'auth', action: 'grant_privileged_roles', description: '高权限角色（hq_admin/hq_security/auditor）授予/撤销与凭证治理控制', financial: false }),
  'auth:manage_finance_roles': Object.freeze({ resource: 'auth', action: 'manage_finance_roles', description: '财务角色（hq_finance）独立授予/撤销与财务账号凭证/状态变更控制', financial: false }),
  'auth:revoke_sessions': Object.freeze({ resource: 'auth', action: 'revoke_sessions', description: '强制撤销指定用户的全部活跃会话', financial: false }),
  'audit:read': Object.freeze({ resource: 'audit', action: 'read', description: '查询安全与业务审计日志', financial: false }),
  'wechat:invite_staff': Object.freeze({ resource: 'wechat', action: 'invite_staff', description: '签发员工微信一次性绑定邀请', financial: false }),
  'wechat:bind_staff': Object.freeze({ resource: 'wechat', action: 'bind_staff', description: '员工使用一次性邀请绑定/解绑本人微信身份', financial: false }),
});

export const PERMISSION_CODES = Object.freeze(Object.keys(PERMISSIONS));

export const FINANCIAL_PERMISSIONS = Object.freeze(
  PERMISSION_CODES.filter(code => PERMISSIONS[code].financial)
);

/**
 * 高权限角色与财务角色集合（职责分离控制）：
 * - FINANCE_CONTROLLED_ROLES：总部财务角色，授予/撤销/凭证重置/停用必须具备独立 auth:manage_finance_roles 权限；
 * - PRIVILEGED_ROLES：高权限治理/审计角色，授予/撤销必须具备 auth:grant_privileged_roles 权限。
 */
export const FINANCE_CONTROLLED_ROLES = Object.freeze(['hq_finance']);
export const PRIVILEGED_ROLES = Object.freeze(['hq_admin', 'hq_security', 'hq_finance', 'auditor']);

/**
 * 角色 -> 权限矩阵（权威真源）。
 * 注意：hq_admin、hq_ops、hq_supply、hq_security、auditor 严禁包含任何总部资金权限
 * （hq:settle / orders:refund / orders:pay / procurement:pay / procurement:discrepancy_offset）。
 * 总部资金权限仅归属 hq_finance；门店店长/收银仅保留本店收银范围。
 */
export const ROLE_PERMISSION_MATRIX = Object.freeze({
  hq_admin: Object.freeze([
    'hq:read',
    'hq:reports',
    'orders:read',
    'supply:read',
    'supply:payables',
    'storage:read',
    'audit:read',
    'auth:manage_users',
    'auth:revoke_sessions',
    'wechat:invite_staff',
    'wechat:bind_staff',
  ]),
  hq_security: Object.freeze([
    'hq:read',
    'audit:read',
    'auth:grant_privileged_roles',
    'auth:manage_finance_roles',
    'wechat:bind_staff',
  ]),
  hq_ops: Object.freeze([
    'hq:read',
    'hq:reports',
    'hq:banner',
    'orders:read',
    'orders:create',
    'orders:status',
    'supply:read',
    'supply:payables',
    'procurement:dispatch',
    'procurement:discrepancy',
    'wechat:bind_staff',
  ]),
  hq_finance: Object.freeze([
    'hq:read',
    'hq:reports',
    'hq:settle',
    'orders:read',
    'orders:pay',
    'orders:refund',
    'supply:read',
    'supply:payables',
    'procurement:pay',
    'procurement:discrepancy',
    'procurement:discrepancy_offset',
    'wechat:bind_staff',
  ]),
  hq_supply: Object.freeze([
    'hq:read',
    'hq:reports',
    'supply:read',
    'supply:payables',
    'procurement:approve',
    'procurement:dispatch',
    'procurement:discrepancy',
    'wechat:bind_staff',
  ]),
  store_manager: Object.freeze([
    'orders:read',
    'orders:create',
    'orders:pay',
    'orders:refund',
    'orders:status',
    'store:ops_read',
    'store:status',
    'store:soldout',
    'procurement:read',
    'procurement:create',
    'procurement:pay',
    'procurement:receipt',
    'procurement:cancel',
    'wechat:bind_staff',
  ]),
  store_cashier: Object.freeze([
    'orders:read',
    'orders:create',
    'orders:pay',
    'orders:refund',
    'store:ops_read',
    'wechat:bind_staff',
  ]),
  store_kitchen: Object.freeze([
    'orders:read',
    'orders:status',
    'store:ops_read',
    'store:soldout',
    'wechat:bind_staff',
  ]),
  courier: Object.freeze([
    'supply:read_logistics',
    'procurement:dispatch_route',
    'wechat:bind_staff',
  ]),
  customer: Object.freeze([
    'orders:read_own',
    'orders:create_own',
    'orders:pay_own',
  ]),
  auditor: Object.freeze([
    'hq:read',
    'hq:reports',
    'orders:read',
    'supply:read',
    'supply:payables',
    'storage:read',
    'audit:read',
    'wechat:bind_staff',
  ]),
});

// 兼容映射（显式历史兼容身份，非正式模板）：将旧环境变量/演示三类入口映射到 RBAC 逻辑角色集合。
// 注意：hq_admin 本身无资金权且不含独立财务授权权；旧总部综合账号仅为明确历史兼容身份（不可作为新个人账号模板），
// 显式叠加 hq_admin + hq_ops + hq_finance + hq_supply，并显式排除 store 侧采购付款 procurement:pay
// （保留 v0.5 总部不可代门店调 /supply/orders/:id/pay 的历史契约，独立 hq_finance 个人账号不受此排除限制）。
export const LEGACY_ROLE_COMPAT_MAPPING = Object.freeze({
  store: Object.freeze({
    roles: Object.freeze(['store_manager']),
    deniedPermissions: Object.freeze([]),
    compatOnly: true,
  }),
  hq: Object.freeze({
    roles: Object.freeze(['hq_admin', 'hq_ops', 'hq_finance', 'hq_supply']),
    deniedPermissions: Object.freeze(['procurement:pay']),
    compatOnly: true,
  }),
  logistics: Object.freeze({
    roles: Object.freeze(['courier']),
    deniedPermissions: Object.freeze([]),
    compatOnly: true,
  }),
});

export function isValidRoleCode(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(ROLES, code);
}

export function isValidPermissionCode(code) {
  return typeof code === 'string' && Object.prototype.hasOwnProperty.call(PERMISSIONS, code);
}

export function isFinancialPermission(permission) {
  return isValidPermissionCode(permission) && PERMISSIONS[permission].financial === true;
}

export function isFinanceControlledRole(roleCode) {
  return typeof roleCode === 'string' && FINANCE_CONTROLLED_ROLES.includes(roleCode);
}

export function isPrivilegedRole(roleCode) {
  return typeof roleCode === 'string' && PRIVILEGED_ROLES.includes(roleCode);
}

/**
 * 统一角色治理权限判定（单一真源，R2-N01）：
 * - 财务受控角色（FINANCE_CONTROLLED_ROLES）-> auth:manage_finance_roles
 * - 其他高权限治理/审计角色（PRIVILEGED_ROLES，含 hq_admin/hq_security/auditor）-> auth:grant_privileged_roles
 * - 普通角色 -> auth:manage_users
 */
export function requiredPermissionForRoleGovernance(roleCode) {
  if (isFinanceControlledRole(roleCode)) return 'auth:manage_finance_roles';
  if (isPrivilegedRole(roleCode)) return 'auth:grant_privileged_roles';
  return 'auth:manage_users';
}

/**
 * 统一目标用户凭证/状态治理权限判定（单一真源，R2-N01）：
 * 所有账号治理入口（改密、停用、启用、角色变更、代解绑等）共用此函数，
 * 严格基于 FINANCE_CONTROLLED_ROLES 与 PRIVILEGED_ROLES（涵盖 auditor）。
 */
export function requiredPermissionForTargetUserGovernance(targetRoleScopes = [], { userType = null } = {}) {
  const codes = (Array.isArray(targetRoleScopes) ? targetRoleScopes : [])
    .map(rs => (typeof rs === 'string' ? rs : rs?.role))
    .filter(Boolean);
  if (codes.some(isFinanceControlledRole)) return 'auth:manage_finance_roles';
  if (codes.some(isPrivilegedRole) || userType === 'auditor') return 'auth:grant_privileged_roles';
  return 'auth:manage_users';
}

export function roleHasFinancialPermission(roleCode) {
  if (!isValidRoleCode(roleCode)) return false;
  return (ROLE_PERMISSION_MATRIX[roleCode] || []).some(p => isFinancialPermission(p));
}

export function isRoleCompatibleWithUserType(userType, roleCode) {
  if (!isValidRoleCode(roleCode)) return false;
  const roleUserType = ROLES[roleCode].userType;
  if (!userType) return true;
  return roleUserType === userType;
}

export function filterRoleScopesForSession(roleScopes, { sessionType = null, authMethod = null, userType = null } = {}) {
  const list = Array.isArray(roleScopes) ? roleScopes : [];
  const isWechatCustomerAuth = authMethod === 'wechat_miniapp' || authMethod === 'wechat_mock';
  if (sessionType === 'customer' || isWechatCustomerAuth) {
    if (userType && userType !== 'customer') return [];
    return list.filter(rs => rs && rs.role === 'customer');
  }
  const requiredType = sessionType && ['staff', 'courier', 'auditor'].includes(sessionType)
    ? sessionType
    : (userType && ['staff', 'courier', 'auditor'].includes(userType) ? userType : null);
  if (userType && requiredType && userType !== requiredType) {
    return [];
  }
  if (!requiredType) return list.filter(rs => rs && isValidRoleCode(rs.role));
  return list.filter(rs => rs && isValidRoleCode(rs.role) && ROLES[rs.role].userType === requiredType);
}

export function normalizeRoleScopes(roleScopes, { organizationId = 'org-default', catalogStores = null } = {}) {
  if (!Array.isArray(roleScopes)) return [];
  const validStoreIds = Array.isArray(catalogStores) ? new Set(catalogStores.map(s => s.id)) : null;
  const dedup = new Map();
  for (const item of roleScopes) {
    if (!item || typeof item !== 'object') continue;
    const roleCode = typeof item.role === 'string' ? item.role.trim() : (typeof item.roleCode === 'string' ? item.roleCode.trim() : '');
    if (!isValidRoleCode(roleCode)) continue;
    const roleDef = ROLES[roleCode];
    const scopeLevel = roleDef.scopeLevel;
    const orgId = (typeof item.organizationId === 'string' && item.organizationId.trim()) ? item.organizationId.trim() : organizationId;
    let storeId = null;
    if (scopeLevel === SCOPE_LEVELS.STORE) {
      storeId = typeof item.storeId === 'string' && item.storeId.trim() ? item.storeId.trim() : null;
      if (!storeId) continue;
      if (validStoreIds && !validStoreIds.has(storeId)) continue;
    }
    const key = `${roleCode}|${orgId}|${storeId ?? ''}`;
    if (!dedup.has(key)) {
      dedup.set(key, {
        role: roleCode,
        scopeLevel,
        organizationId: orgId,
        storeId,
      });
    }
  }
  return [...dedup.values()];
}

export function expandPermissionsFromRoleScopes(roleScopes, deniedPermissions = []) {
  const denied = new Set(Array.isArray(deniedPermissions) ? deniedPermissions : []);
  const perms = new Set();
  for (const rs of roleScopes || []) {
    if (!rs || !isValidRoleCode(rs.role)) continue;
    for (const p of ROLE_PERMISSION_MATRIX[rs.role]) {
      if (!denied.has(p)) perms.add(p);
    }
  }
  return [...perms].sort();
}

export function deriveLegacyPortalRole(roleScopes, fallbackRole = null) {
  const codes = new Set((roleScopes || []).map(rs => rs.role));
  if (
    codes.has('hq_admin') ||
    codes.has('hq_security') ||
    codes.has('hq_ops') ||
    codes.has('hq_finance') ||
    codes.has('hq_supply')
  ) {
    return 'hq';
  }
  if (codes.has('auditor')) return 'auditor';
  if (codes.has('store_manager') || codes.has('store_cashier') || codes.has('store_kitchen')) {
    return 'store';
  }
  if (codes.has('courier')) return 'logistics';
  if (codes.has('customer')) return 'customer';
  return fallbackRole || 'none';
}

export function deriveSessionType(roleScopes, userType = null) {
  if (userType && ['staff', 'customer', 'courier', 'auditor'].includes(userType)) {
    return userType;
  }
  const codes = new Set((roleScopes || []).map(rs => rs.role));
  if (
    codes.has('hq_admin') || codes.has('hq_security') || codes.has('hq_ops') || codes.has('hq_finance') || codes.has('hq_supply') ||
    codes.has('store_manager') || codes.has('store_cashier') || codes.has('store_kitchen')
  ) {
    return 'staff';
  }
  if (codes.has('auditor')) return 'auditor';
  if (codes.has('courier')) return 'courier';
  return 'customer';
}

/**
 * 解析主体有效 roleScopes：
 * 1. 新 RBAC 主体（rbacAuthoritative=true 或显式携带 roleScopes / roles 数组）严格以其显式授权集为准；
 *    空授权集即无权限，严禁回落旧角色兼容映射（P0-01）。
 * 2. 持续施加会话类型 / 认证方式 / 用户类型一致性过滤：顾客会话与微信顾客认证仅允许 customer 角色，
 *    永不可获得员工权限（P1-07）。
 * 3. 仅当直接构造明确识别的旧式测试兼容 actor（不含 roleScopes / roles / rbacAuthoritative）时，才执行历史兼容映射。
 */
function resolveActorRoleScopes(actor) {
  if (!actor || typeof actor !== 'object') return { roleScopes: [], denied: new Set() };
  const denied = new Set(Array.isArray(actor.deniedPermissions) ? actor.deniedPermissions : []);
  if (actor.authenticated === false) {
    return { roleScopes: [], denied };
  }

  const isExplicitRbac = actor.rbacAuthoritative === true
    || Array.isArray(actor.roleScopes)
    || Array.isArray(actor.roles);

  if (isExplicitRbac) {
    let rawScopes = [];
    if (Array.isArray(actor.roleScopes)) {
      rawScopes = actor.roleScopes;
    } else if (Array.isArray(actor.roles)) {
      for (const r of actor.roles) {
        if (!isValidRoleCode(r)) continue;
        const def = ROLES[r];
        if (def.scopeLevel === SCOPE_LEVELS.STORE) {
          const sids = Array.isArray(actor.storeIds) && actor.storeIds.length > 0
            ? actor.storeIds
            : (actor.storeId ? [actor.storeId] : []);
          for (const sid of sids) {
            rawScopes.push({ role: r, scopeLevel: SCOPE_LEVELS.STORE, organizationId: actor.organizationId || 'org-default', storeId: sid });
          }
        } else {
          rawScopes.push({ role: r, scopeLevel: def.scopeLevel, organizationId: actor.organizationId || 'org-default', storeId: null });
        }
      }
    }
    const filtered = filterRoleScopesForSession(rawScopes, {
      sessionType: actor.sessionType || null,
      authMethod: actor.authMethod || null,
      userType: actor.userType || null,
    });
    return { roleScopes: filtered, denied };
  }

  if (actor.legacyCompat === false) {
    return { roleScopes: [], denied };
  }

  // 仅限明确识别的历史兼容调用（无 RBAC roleScopes/roles 字段）
  if (actor.role === 'hq') {
    const map = LEGACY_ROLE_COMPAT_MAPPING.hq;
    return {
      roleScopes: map.roles.map(r => ({ role: r, scopeLevel: SCOPE_LEVELS.ORGANIZATION, organizationId: actor.organizationId || 'org-default', storeId: null })),
      denied: new Set([...denied, ...map.deniedPermissions]),
    };
  }
  if (actor.role === 'store' && actor.storeId) {
    return {
      roleScopes: [{ role: 'store_manager', scopeLevel: SCOPE_LEVELS.STORE, organizationId: actor.organizationId || 'org-default', storeId: actor.storeId }],
      denied,
    };
  }
  if (actor.role === 'logistics') {
    return {
      roleScopes: [{ role: 'courier', scopeLevel: SCOPE_LEVELS.ORGANIZATION, organizationId: actor.organizationId || 'org-default', storeId: null }],
      denied,
    };
  }
  if (actor.role === 'customer' && actor.userId) {
    return {
      roleScopes: [{ role: 'customer', scopeLevel: SCOPE_LEVELS.GLOBAL, organizationId: actor.organizationId || 'org-default', storeId: null }],
      denied,
    };
  }
  return { roleScopes: [], denied };
}

/**
 * 评估 actor 对指定 permission（以及可选 storeId / organizationId）是否具有权限。
 * 返回 { allowed, permission, matchedRole, scopeLevel, storeIds, reason, code }。
 * 默认拒绝。
 */
export function evaluateAuthorization(actor, permission, context = {}) {
  if (!isValidPermissionCode(permission)) {
    return {
      allowed: false,
      permission,
      matchedRole: null,
      scopeLevel: null,
      storeIds: [],
      code: 'PERMISSION_DENIED',
      reason: `未知或未注册的权限：${String(permission)}`,
    };
  }
  if (!actor || typeof actor !== 'object' || actor.authenticated === false) {
    return {
      allowed: false,
      permission,
      matchedRole: null,
      scopeLevel: null,
      storeIds: [],
      code: 'PERMISSION_DENIED',
      reason: '未登录或无权执行该操作',
    };
  }

  const { roleScopes, denied } = resolveActorRoleScopes(actor);
  if (denied.has(permission)) {
    return {
      allowed: false,
      permission,
      matchedRole: null,
      scopeLevel: null,
      storeIds: [],
      code: 'PERMISSION_DENIED',
      reason: `当前账号未获授权限 ${permission}`,
    };
  }

  const targetStoreId = typeof context.storeId === 'string' && context.storeId.trim() ? context.storeId.trim() : null;
  const targetOrgId = typeof context.organizationId === 'string' && context.organizationId.trim() ? context.organizationId.trim() : null;
  const activeStoreId = typeof actor.storeId === 'string' && actor.storeId.trim() ? actor.storeId.trim() : null;

  let orgMatch = null;
  let globalMatch = null;
  const permittedStoreIds = new Set();
  let storeMatchedRole = null;

  for (const rs of roleScopes) {
    if (!rs || !isValidRoleCode(rs.role)) continue;
    const matrix = ROLE_PERMISSION_MATRIX[rs.role];
    if (!matrix || !matrix.includes(permission)) continue;
    if (targetOrgId && rs.organizationId && rs.organizationId !== targetOrgId) continue;

    if (rs.scopeLevel === SCOPE_LEVELS.GLOBAL) {
      globalMatch = rs;
    } else if (rs.scopeLevel === SCOPE_LEVELS.ORGANIZATION) {
      orgMatch = rs;
    } else if (rs.scopeLevel === SCOPE_LEVELS.STORE && rs.storeId) {
      // 若当前会话锁定了活跃门店 activeStoreId，则门店级角色必须与会话锁定门店一致（防跨店越权）
      if (activeStoreId && rs.storeId !== activeStoreId && actor.enforceActiveStore !== false) {
        // 如果用户持有明确的多门店授权列表且未要求锁定单店，仍纳入 permittedStoreIds；
        // 但若登录时选定单店（如门店工作台登录），仅允许活跃门店。
        continue;
      }
      permittedStoreIds.add(rs.storeId);
      if (!storeMatchedRole) storeMatchedRole = rs;
    }
  }

  if (globalMatch) {
    return {
      allowed: true,
      permission,
      matchedRole: globalMatch.role,
      scopeLevel: SCOPE_LEVELS.GLOBAL,
      storeIds: null,
      code: null,
      reason: null,
    };
  }

  if (orgMatch) {
    return {
      allowed: true,
      permission,
      matchedRole: orgMatch.role,
      scopeLevel: SCOPE_LEVELS.ORGANIZATION,
      storeIds: null,
      code: null,
      reason: null,
    };
  }

  if (permittedStoreIds.size > 0) {
    if (targetStoreId && !permittedStoreIds.has(targetStoreId)) {
      return {
        allowed: false,
        permission,
        matchedRole: null,
        scopeLevel: SCOPE_LEVELS.STORE,
        storeIds: [...permittedStoreIds],
        code: 'PERMISSION_DENIED',
        reason: `无权跨门店操作（目标门店：${targetStoreId}）`,
      };
    }
    return {
      allowed: true,
      permission,
      matchedRole: storeMatchedRole.role,
      scopeLevel: SCOPE_LEVELS.STORE,
      storeIds: [...permittedStoreIds],
      code: null,
      reason: null,
    };
  }

  return {
    allowed: false,
    permission,
    matchedRole: null,
    scopeLevel: null,
    storeIds: [],
    code: 'PERMISSION_DENIED',
    reason: `权限不足：缺少 ${permission}`,
  };
}

export function hasPermission(actor, permission, context = {}) {
  return evaluateAuthorization(actor, permission, context).allowed;
}

/**
 * 统一鉴权入口：校验失败抛出 403 Fault(code='PERMISSION_DENIED')，可选触发拒绝回调（用于审计）。
 */
export function authorize(actor, permission, context = {}) {
  const decision = evaluateAuthorization(actor, permission, context);
  if (!decision.allowed) {
    if (typeof context.onDenied === 'function') {
      try {
        context.onDenied(decision);
      } catch {
        // 审计回调失败不遮蔽权限拒绝本身
      }
    }
    const err = new Fault(context.message || decision.reason || '权限不足', 403);
    err.code = decision.code || 'PERMISSION_DENIED';
    err.permission = permission;
    throw err;
  }
  return decision;
}

/**
 * 返回 actor 在指定权限下被允许访问的门店集合：
 * - 返回 null 表示组织级全门店范围；
 * - 返回 string[] 表示限定的门店 ID 列表（空数组表示无权）。
 */
export function authorizedStoreScope(actor, permission) {
  const decision = evaluateAuthorization(actor, permission);
  if (!decision.allowed) return [];
  if (decision.scopeLevel === SCOPE_LEVELS.ORGANIZATION || decision.scopeLevel === SCOPE_LEVELS.GLOBAL) {
    return null;
  }
  return decision.storeIds || [];
}

/**
 * 判断采购单审批人是否为同一申请人（支持 userId 与 username 双重比对，防止多角色一人自审）。
 */
export function isSelfApproval(applicant, approver) {
  if (!applicant || !approver) return false;
  const appUserId = typeof applicant.userId === 'string' && applicant.userId.trim() ? applicant.userId.trim() : null;
  const revUserId = typeof approver.userId === 'string' && approver.userId.trim() ? approver.userId.trim() : null;
  if (appUserId && revUserId && appUserId === revUserId) return true;

  const appUsername = typeof applicant.username === 'string' && applicant.username.trim() ? applicant.username.trim().toLowerCase() : null;
  const revUsername = typeof approver.username === 'string' && approver.username.trim() ? approver.username.trim().toLowerCase() : null;
  if (appUsername && revUsername && appUsername === revUsername) return true;

  return false;
}
