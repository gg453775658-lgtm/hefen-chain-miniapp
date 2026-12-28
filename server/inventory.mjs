import {
  catalog as defaultCatalog,
  BUILTIN_CATALOG,
  MAX_RECIPE_QTY,
  MAX_CASE_GRAMS,
  MAX_STOCK_QTY,
} from './catalog.mjs';
import {
  requireThat,
  Fault,
  bizDate,
  offsetDate,
  getStoreOps,
  safeAdd,
  safeSub,
  safeMul,
  safeSum,
} from './model.mjs';

const HOLD_MS = 15 * 60 * 1000;
const isPlainObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);

function getInventoryConfig(catalog = defaultCatalog) {
  return catalog?.inventory ?? defaultCatalog.inventory ?? BUILTIN_CATALOG.inventory;
}

function gramsPerBowl(sizeId, catalog = defaultCatalog) {
  const cfg = getInventoryConfig(catalog);
  const configured = cfg.rice?.sizeUsage?.[sizeId];
  if (configured !== undefined) {
    requireThat(
      Number.isSafeInteger(configured) && configured > 0 && configured <= MAX_RECIPE_QTY,
      '规格河粉用量配置超出安全范围',
      400
    );
    return configured;
  }
  return sizeId === 'large' ? 300 : 200;
}

function ricePerCaseGrams(catalog = defaultCatalog) {
  const cfg = getInventoryConfig(catalog);
  const configured = cfg.rice?.caseGrams;
  if (configured !== undefined) {
    requireThat(
      Number.isSafeInteger(configured) && configured > 0 && configured <= MAX_CASE_GRAMS,
      '单件河粉克重配置超出安全范围',
      400
    );
    return configured;
  }
  return 10000;
}

function ingredientDefMap(catalog = defaultCatalog) {
  const cfg = getInventoryConfig(catalog);
  return new Map((cfg.ingredients || []).map(ing => [ing.id, ing]));
}

function isValidHold(hold) {
  if (!isPlainObject(hold)) return false;
  if (!Number.isSafeInteger(hold.grams) || hold.grams < 0 || !Number.isFinite(hold.expiresAt)) return false;
  if (!isPlainObject(hold.ingredients)) return false;
  for (const qty of Object.values(hold.ingredients)) {
    if (!Number.isSafeInteger(qty) || qty < 1 || qty > MAX_STOCK_QTY) return false;
  }
  return true;
}

function row(state, storeId, catalog = defaultCatalog) {
  requireThat(catalog.stores.some(store => store.id === storeId), '库存门店不存在', 404);
  const cfg = getInventoryConfig(catalog);
  state.inventory ??= {};
  let r = state.inventory[storeId];
  if (!r) {
    const initialIngredients = {};
    for (const ing of cfg.ingredients || []) {
      const init = ing.initialStock?.[storeId];
      initialIngredients[ing.id] = Number.isSafeInteger(init) && init >= 0 && init <= MAX_STOCK_QTY ? init : 0;
    }
    const initRice = cfg.rice?.initialStock?.[storeId];
    r = {
      riceGrams: Number.isSafeInteger(initRice) && initRice >= 0 && initRice <= MAX_STOCK_QTY ? initRice : 0,
      ingredients: initialIngredients,
      holds: {},
      debits: {},
      refunds: {},
      receipts: {},
      supplies: {},
      batches: [],
      movements: [],
    };
    state.inventory[storeId] = r;
    return r;
  }
  r.ingredients ??= {};
  for (const ing of cfg.ingredients || []) {
    if (!Number.isSafeInteger(r.ingredients[ing.id])) {
      const init = ing.initialStock?.[storeId];
      r.ingredients[ing.id] = Number.isSafeInteger(init) && init >= 0 && init <= MAX_STOCK_QTY ? init : 0;
    }
  }
  r.holds ??= {};
  r.debits ??= {};
  r.refunds ??= {};
  r.receipts ??= {};
  r.supplies ??= {};
  r.batches ??= [];
  r.movements ??= [];
  return r;
}

function prune(r, now) {
  const ts = now.getTime();
  for (const [id, hold] of Object.entries(r.holds)) {
    if (!hold || !Number.isFinite(hold.expiresAt) || hold.expiresAt <= ts) delete r.holds[id];
  }
}

const activeHolds = (r, now) => Object.values(r.holds).filter(h => h && h.expiresAt > now.getTime());
const heldGrams = (r, now) => safeSum(activeHolds(r, now).map(h => (Number.isSafeInteger(h.grams) && h.grams >= 0 ? h.grams : 0)), '河粉占用汇总');
const availableGrams = (r, now) => safeSub(r.riceGrams, heldGrams(r, now), '河粉可用库存');
const heldIngredient = (r, ingId, now) => safeSum(
  activeHolds(r, now).map(h => {
    const qty = h.ingredients?.[ingId];
    return Number.isSafeInteger(qty) && qty >= 0 ? qty : 0;
  }),
  '原料占用汇总'
);
const availableIngredient = (r, ingId, now) => safeSub(r.ingredients[ingId] ?? 0, heldIngredient(r, ingId, now), '原料可用库存');

function mergeRecipes(...recipes) {
  const total = {};
  for (const recipe of recipes) {
    if (!isPlainObject(recipe)) continue;
    for (const [ingId, qty] of Object.entries(recipe)) {
      requireThat(Number.isSafeInteger(qty) && qty > 0 && qty <= MAX_RECIPE_QTY, '配方原料用量超出安全范围', 400);
      total[ingId] = safeAdd(total[ingId] || 0, qty, '合并配方用量');
    }
  }
  return total;
}

function hasEnoughIngredients(recipe, availMap) {
  for (const [ingId, need] of Object.entries(recipe || {})) {
    if ((availMap[ingId] ?? 0) < need) return false;
  }
  return true;
}

export function consumeOrderUsage(order, catalog = defaultCatalog) {
  const cfg = getInventoryConfig(catalog);
  let grams = 0;
  const ingredients = {};
  for (const line of order.items || []) {
    const qty = line.qty;
    requireThat(Number.isSafeInteger(qty) && qty >= 1 && qty <= 20, '订单商品数量无效', 400);
    const bowlGrams = gramsPerBowl(line.sizeId, catalog);
    grams = safeAdd(grams, safeMul(bowlGrams, qty, '订单河粉用量'), '订单河粉总用量');
    requireThat(grams <= MAX_STOCK_QTY, '订单河粉用量超出安全上限', 400);

    const prodRecipe = cfg.productRecipes?.[line.productId];
    if (prodRecipe) {
      for (const [ingId, perUnit] of Object.entries(prodRecipe)) {
        requireThat(Number.isSafeInteger(perUnit) && perUnit > 0 && perUnit <= MAX_RECIPE_QTY, '商品配方用量超出安全范围', 400);
        const lineNeed = safeMul(perUnit, qty, '商品配方用量');
        ingredients[ingId] = safeAdd(ingredients[ingId] || 0, lineNeed, '原料总用量');
        requireThat(ingredients[ingId] <= MAX_STOCK_QTY, '订单原料总用量超出安全上限', 400);
      }
    }
    for (const toppingId of line.toppingIds || []) {
      const topRecipe = cfg.toppingRecipes?.[toppingId];
      if (!topRecipe) continue;
      for (const [ingId, perUnit] of Object.entries(topRecipe)) {
        requireThat(Number.isSafeInteger(perUnit) && perUnit > 0 && perUnit <= MAX_RECIPE_QTY, '配菜配方用量超出安全范围', 400);
        const lineNeed = safeMul(perUnit, qty, '配菜配方用量');
        ingredients[ingId] = safeAdd(ingredients[ingId] || 0, lineNeed, '原料总用量');
        requireThat(ingredients[ingId] <= MAX_STOCK_QTY, '订单原料总用量超出安全上限', 400);
      }
    }
  }
  return { grams, ingredients };
}

function stockError(message) {
  const error = new Fault(message, 409);
  error.code = 'INSUFFICIENT_STOCK';
  throw error;
}

export function pendingExpired(order, now) {
  return order.status === 'pending_payment' && Date.parse(order.createdAt) + HOLD_MS <= now.getTime();
}

export function expireTimedOutOrders(state, now = new Date(), catalog = defaultCatalog, { storeId = null } = {}) {
  const targetStores = storeId
    ? (catalog.stores || []).filter(s => s.id === storeId)
    : (catalog.stores || []);
  for (const store of targetStores) {
    if (state.inventory?.[store.id]) {
      prune(row(state, store.id, catalog), now);
    }
  }
  const transitioned = [];
  const ts = now.toISOString();
  for (const order of state.orders || []) {
    if (storeId && order.storeId !== storeId) continue;
    if (order.status === 'pending_payment' && pendingExpired(order, now)) {
      order.status = 'expired';
      order.updatedAt = ts;
      if (state.inventory?.[order.storeId]?.holds) {
        delete state.inventory[order.storeId].holds[order.id];
      }
      transitioned.push({ orderId: order.id, storeId: order.storeId });
    }
  }
  return transitioned;
}

export function canRestoreRetailOnRefund(order, previousStatus) {
  const originStatus = previousStatus ?? order?.refundedFromStatus;
  return order?.status === 'refunded' && originStatus === 'paid';
}

export function migrateLegacyHolds(state, now = new Date(), catalog = defaultCatalog) {
  if (!isPlainObject(state?.inventory)) return { migrated: 0, invalidated: 0 };
  let migrated = 0;
  let invalidated = 0;
  const orderById = new Map((state.orders || []).map(o => [o.id, o]));
  for (const store of catalog.stores || []) {
    if (!state.inventory[store.id]) continue;
    const inv = row(state, store.id, catalog);
    prune(inv, now);
    for (const [orderId, hold] of Object.entries(inv.holds)) {
      if (isValidHold(hold)) continue;
      const order = orderById.get(orderId);
      const prevExpiresAt = hold?.expiresAt;
      delete inv.holds[orderId];
      if (!order || order.storeId !== store.id || order.status !== 'pending_payment' || pendingExpired(order, now)) {
        invalidated++;
        continue;
      }
      try {
        const { grams, ingredients } = consumeOrderUsage(order, catalog);
        const enoughRice = grams <= availableGrams(inv, now);
        const enoughIng = Object.entries(ingredients).every(([ingId, need]) => need <= availableIngredient(inv, ingId, now));
        if (!enoughRice || !enoughIng) {
          invalidated++;
          continue;
        }
        const orderExpiry = Date.parse(order.createdAt) + HOLD_MS;
        inv.holds[orderId] = {
          grams,
          ingredients,
          expiresAt: Number.isFinite(prevExpiresAt) ? Math.min(prevExpiresAt, orderExpiry) : orderExpiry,
        };
        migrated++;
      } catch {
        invalidated++;
      }
    }
  }
  return { migrated, invalidated };
}

// 预留规则：下单创建待付款单时即占用河粉与配菜原料（15 分钟有效）。
// 后续若门店将该商品标记为手动售罄，仅拦截新下单；已占用库存的待付款单在有效期内仍允许完成付款并实扣已预留库存。
export function reserveRetail(state, order, now, catalog = defaultCatalog) {
  if (order.status !== 'pending_payment') return false;
  requireThat(!pendingExpired(order, now), '订单已过库存保留时间，请重新下单', 409);
  const inventory = row(state, order.storeId, catalog);
  prune(inventory, now);
  if (inventory.debits[order.id]) return false;

  const existingHold = inventory.holds[order.id];
  if (existingHold) {
    if (isValidHold(existingHold)) return false;
    // 旧版占用缺少 ingredients 配方字段：必须迁移为含配方的完整占用，库存不足时立即失效旧占用并拒绝付款（禁止漏扣配菜）。
    delete inventory.holds[order.id];
  }

  const { grams, ingredients } = consumeOrderUsage(order, catalog);
  const hadLegacyHold = Boolean(existingHold);
  if (grams > availableGrams(inventory, now)) {
    stockError(hadLegacyHold
      ? '旧版订单库存占用已失效且河粉库存不足，请重新下单'
      : '门店河粉库存不足或规格已售罄，请刷新菜单后修改数量');
  }
  const ingMap = ingredientDefMap(catalog);
  for (const [ingId, need] of Object.entries(ingredients)) {
    if (need > availableIngredient(inventory, ingId, now)) {
      const name = ingMap.get(ingId)?.name || ingId;
      stockError(hadLegacyHold
        ? '旧版订单库存占用缺少配菜配方且当前「' + name + '」库存不足，已失效请重新下单'
        : '门店配菜/原料「' + name + '」库存不足或已售罄，请刷新菜单后调整配菜或数量');
    }
  }
  const orderExpiry = Date.parse(order.createdAt) + HOLD_MS;
  inventory.holds[order.id] = {
    grams,
    ingredients,
    expiresAt: existingHold && Number.isFinite(existingHold.expiresAt)
      ? Math.min(existingHold.expiresAt, orderExpiry)
      : orderExpiry,
  };
  return true;
}

export function consumeRetail(state, order, now, catalog = defaultCatalog) {
  const inventory = row(state, order.storeId, catalog);
  if (inventory.debits[order.id]) return false;
  if (order.status !== 'pending_payment') return false;
  reserveRetail(state, order, now, catalog);
  const hold = inventory.holds[order.id];
  if (!isValidHold(hold) || inventory.riceGrams < hold.grams) {
    delete inventory.holds[order.id];
    stockError('门店库存状态发生变化，请重新下单');
  }
  const holdIngredients = hold.ingredients;
  for (const [ingId, qty] of Object.entries(holdIngredients)) {
    if ((inventory.ingredients[ingId] ?? 0) < qty) {
      delete inventory.holds[order.id];
      stockError('门店配菜/原料库存状态发生变化，请重新下单');
    }
  }
  inventory.riceGrams = safeSub(inventory.riceGrams, hold.grams, '河粉库存扣减');
  for (const [ingId, qty] of Object.entries(holdIngredients)) {
    inventory.ingredients[ingId] = safeSub(inventory.ingredients[ingId], qty, '原料库存扣减');
  }
  delete inventory.holds[order.id];
  const at = now.toISOString();
  const debitedIngredients = { ...holdIngredients };
  inventory.debits[order.id] = { grams: hold.grams, ingredients: debitedIngredients, at };
  if (hold.grams > 0) {
    inventory.movements.push({
      kind: 'retail_debit',
      orderId: order.id,
      number: order.number,
      grams: -hold.grams,
      at,
    });
  }
  const ingMap = ingredientDefMap(catalog);
  for (const [ingId, qty] of Object.entries(debitedIngredients)) {
    if (qty <= 0) continue;
    const def = ingMap.get(ingId);
    inventory.movements.push({
      kind: 'recipe_debit',
      orderId: order.id,
      number: order.number,
      ingredientId: ingId,
      ingredientName: def?.name || ingId,
      qty: -qty,
      unit: def?.unit || '份',
      at,
    });
  }
  return true;
}

// 区分财务退款与库存退回：仅未开始制作（refundedFromStatus === 'paid'）的退款单自动回补原料库存；
// 已进入制作中（preparing）、待取餐（ready）或已完成（completed）的订单退款仅做财务退款，不得自动回补原料库存。
export function restoreRetail(state, order, now, catalog = defaultCatalog, { previousStatus } = {}) {
  const inventory = row(state, order.storeId, catalog);
  prune(inventory, now);
  if (inventory.refunds[order.id]) return false;
  if (!canRestoreRetailOnRefund(order, previousStatus)) return false;
  const debit = inventory.debits[order.id];
  if (!debit) return false;
  const at = now.toISOString();
  const grams = Number.isSafeInteger(debit.grams) && debit.grams >= 0 ? debit.grams : 0;
  const debitIngredients = isPlainObject(debit.ingredients) ? debit.ingredients : {};
  inventory.riceGrams = safeAdd(inventory.riceGrams, grams, '河粉库存回补');
  for (const [ingId, qty] of Object.entries(debitIngredients)) {
    if (Number.isSafeInteger(qty) && qty > 0) {
      inventory.ingredients[ingId] = safeAdd(inventory.ingredients[ingId] ?? 0, qty, '原料库存回补');
    }
  }
  inventory.refunds[order.id] = { grams, ingredients: { ...debitIngredients }, at };
  if (grams > 0) {
    inventory.movements.push({
      kind: 'retail_refund',
      orderId: order.id,
      number: order.number,
      grams,
      at,
    });
  }
  const ingMap = ingredientDefMap(catalog);
  for (const [ingId, qty] of Object.entries(debitIngredients)) {
    if (!Number.isSafeInteger(qty) || qty <= 0) continue;
    const def = ingMap.get(ingId);
    inventory.movements.push({
      kind: 'recipe_refund',
      orderId: order.id,
      number: order.number,
      ingredientId: ingId,
      ingredientName: def?.name || ingId,
      qty,
      unit: def?.unit || '份',
      at,
    });
  }
  return true;
}

export function acceptProcurementStock(state, order, items, now, catalog = defaultCatalog, { receiptKey, movementKind, receiptStage } = {}) {
  const inventory = row(state, order.storeId, catalog);
  prune(inventory, now);
  const key = typeof receiptKey === 'string' && receiptKey.length > 0 ? receiptKey : order.id;
  if (inventory.receipts[key]) return false;
  const stage = (receiptStage === 'reship' || movementKind === 'supply_reship_receipt' || key.endsWith(':reship'))
    ? 'reship'
    : 'initial';
  const kind = movementKind || (stage === 'reship' ? 'supply_reship_receipt' : 'supply_receipt');
  const perCase = ricePerCaseGrams(catalog);
  let nextRice = inventory.riceGrams;
  const nextSupplies = { ...inventory.supplies };
  const pendingMovements = [];
  const pendingBatches = [];
  const at = now.toISOString();
  const productionDate = bizDate(now);
  for (const line of items) {
    requireThat(Number.isSafeInteger(line.acceptedQty) && line.acceptedQty >= 0 && line.acceptedQty <= 99, '实收数量无效', 400);
    if (line.acceptedQty <= 0) continue;
    let grams = 0;
    if (line.productId === 'rice-pho') {
      grams = safeMul(line.acceptedQty, perCase, '采购河粉入库克重');
      nextRice = safeAdd(nextRice, grams, '河粉入库库存');
      requireThat(nextRice <= MAX_STOCK_QTY, '河粉库存超出安全上限', 400);
    } else {
      const updatedQty = safeAdd(nextSupplies[line.productId] || 0, line.acceptedQty, '物料入库库存');
      requireThat(updatedQty <= MAX_STOCK_QTY, '物料库存超出安全上限', 400);
      nextSupplies[line.productId] = updatedQty;
    }
    const supplyDef = (catalog.supplies || []).find(x => x.id === line.productId);
    const shelfLifeDays = Number.isSafeInteger(supplyDef?.shelfLifeDays) && supplyDef.shelfLifeDays > 0 ? supplyDef.shelfLifeDays : 30;
    const expiryDate = offsetDate(productionDate, shelfLifeDays);
    pendingBatches.push({
      batchNo: (order.number || order.id) + '-' + line.productId + '-' + stage,
      receiptStage: stage,
      recordType: 'inbound_batch_history',
      productId: line.productId,
      name: supplyDef?.name || line.productId,
      qty: line.acceptedQty,
      receivedQty: line.acceptedQty,
      unit: supplyDef?.unit || '',
      productionDate,
      shelfLifeDays,
      expiryDate,
      receivedAt: at,
      orderId: order.id,
      simulated: true,
    });
    pendingMovements.push({
      kind,
      orderId: order.id,
      number: order.number,
      productId: line.productId,
      qty: line.acceptedQty,
      grams,
      at,
    });
  }
  inventory.riceGrams = nextRice;
  inventory.supplies = nextSupplies;
  inventory.receipts[key] = true;
  inventory.movements.push(...pendingMovements);
  inventory.batches.push(...pendingBatches);
  return true;
}

export function inventoryView(state, storeId, now, catalog = defaultCatalog) {
  const r = row(state, storeId, catalog);
  const cfg = getInventoryConfig(catalog);
  const store = catalog.stores.find(s => s.id === storeId);
  const storeName = store?.name || storeId;
  const heldRice = heldGrams(r, now);
  const availRice = availableGrams(r, now);
  const riceThreshold = Number.isSafeInteger(cfg.rice?.lowStockThreshold) ? cfg.rice.lowStockThreshold : 0;
  const riceLowStock = availRice <= riceThreshold;

  const ingredients = (cfg.ingredients || []).map(ing => {
    const stockQty = r.ingredients[ing.id] ?? 0;
    const heldQty = heldIngredient(r, ing.id, now);
    const availableQty = safeSub(stockQty, heldQty, '原料可用库存');
    const lowStock = availableQty <= ing.lowStockThreshold;
    return {
      ingredientId: ing.id,
      name: ing.name,
      unit: ing.unit,
      stockQty,
      heldQty,
      availableQty,
      lowStockThreshold: ing.lowStockThreshold,
      lowStock,
      soldOut: availableQty <= 0,
    };
  });

  const lowStockItems = [];
  if (riceLowStock) {
    lowStockItems.push({
      storeId,
      storeName,
      itemType: 'rice',
      id: 'rice-pho',
      name: '工厂鲜切河粉',
      unit: cfg.rice?.unit || '克',
      stockQty: r.riceGrams,
      heldQty: heldRice,
      availableQty: availRice,
      lowStockThreshold: riceThreshold,
      deficitQty: Math.max(0, safeSub(riceThreshold, availRice, '低库存缺口')),
      soldOut: availRice <= 0,
    });
  }
  for (const ing of ingredients) {
    if (!ing.lowStock) continue;
    lowStockItems.push({
      storeId,
      storeName,
      itemType: 'ingredient',
      id: ing.ingredientId,
      name: ing.name,
      unit: ing.unit,
      stockQty: ing.stockQty,
      heldQty: ing.heldQty,
      availableQty: ing.availableQty,
      lowStockThreshold: ing.lowStockThreshold,
      deficitQty: Math.max(0, safeSub(ing.lowStockThreshold, ing.availableQty, '低库存缺口')),
      soldOut: ing.soldOut,
    });
  }

  const todayBizDate = bizDate(now);
  const todayUtcMs = Date.parse(todayBizDate + 'T00:00:00Z');
  const allBatches = (r.batches || []).map(b => {
    const daysLeft = Math.round((Date.parse(b.expiryDate + 'T00:00:00Z') - todayUtcMs) / 86400000);
    return {
      ...b,
      receivedQty: b.receivedQty ?? b.qty,
      recordType: b.recordType || 'inbound_batch_history',
      daysLeft,
      expiringSoon: daysLeft >= 0 && daysLeft <= 3,
      expired: daysLeft < 0,
    };
  });
  const expiringBatches = allBatches
    .filter(b => b.expiringSoon || b.expired)
    .sort((a, b) => a.daysLeft - b.daysLeft || String(a.expiryDate).localeCompare(String(b.expiryDate)));

  return {
    storeId,
    storeName,
    riceGrams: r.riceGrams,
    heldRiceGrams: heldRice,
    availableRiceGrams: availRice,
    riceLowStockThreshold: riceThreshold,
    riceLowStock,
    ingredients,
    lowStockItems,
    lowStockCount: lowStockItems.length,
    totalBatchCount: allBatches.length,
    expiringCount: expiringBatches.length,
    expiredCount: expiringBatches.filter(b => b.expired).length,
    expiringSoonCount: expiringBatches.filter(b => b.expiringSoon).length,
    batchTrackingNote: '入库批次记录（模拟，按北京时间计算生产/到期日期；仅记录历史入库量，暂未追踪批次实际消耗剩余量）',
    supplies: catalog.supplies.filter(x => x.id !== 'rice-pho').map(x => ({
      productId: x.id,
      name: x.name,
      qty: r.supplies[x.id] || 0,
      unit: x.unit,
    })),
    expiringBatches,
    batches: allBatches.slice(-50).reverse(),
    movements: r.movements.slice(-30).reverse(),
  };
}

export function hqLowStockSummary(state, now, catalog = defaultCatalog) {
  const inventories = catalog.stores.map(store => inventoryView(state, store.id, now, catalog));
  const items = inventories.flatMap(inv => inv.lowStockItems);
  const expiringBatches = inventories
    .flatMap(inv => inv.expiringBatches.map(b => ({ storeId: inv.storeId, storeName: inv.storeName, ...b })))
    .sort((a, b) => a.daysLeft - b.daysLeft || String(a.expiryDate).localeCompare(String(b.expiryDate)));
  return {
    totalAlertCount: items.length,
    soldOutCount: items.filter(x => x.soldOut).length,
    affectedStoreCount: inventories.filter(inv => inv.lowStockCount > 0).length,
    items,
    expiringBatchCount: expiringBatches.length,
    expiringBatches,
    byStore: inventories.map(inv => ({
      storeId: inv.storeId,
      storeName: inv.storeName,
      lowStockCount: inv.lowStockCount,
      items: inv.lowStockItems,
      expiringCount: inv.expiringCount,
    })),
  };
}

export function visibleCatalog(state, storeId, products, now, catalog = defaultCatalog) {
  const inv = inventoryView(state, storeId, now, catalog);
  const cfg = getInventoryConfig(catalog);
  const stockGrams = inv.availableRiceGrams;
  const availMap = Object.fromEntries(inv.ingredients.map(i => [i.ingredientId, i.availableQty]));
  const storeOps = getStoreOps(state, storeId, catalog);
  const soldOutSet = new Set(storeOps.soldOutProductIds);
  // 公开菜单仅暴露顾客所需的营业与售罄状态，不得泄露 updatedBy/updatedAt 等内部操作员信息。
  const publicStoreStatus = {
    storeId,
    isOpen: storeOps.isOpen,
    soldOutProductIds: [...storeOps.soldOutProductIds],
  };

  const menu = products.map(product => {
    const manualSoldOut = soldOutSet.has(product.id);
    const baseRecipe = cfg.productRecipes?.[product.id] || {};
    const baseIngredientsAvailable = hasEnoughIngredients(baseRecipe, availMap);
    const sizes = product.sizes.map(size => {
      const stockAvailable = stockGrams >= gramsPerBowl(size.id, catalog) && baseIngredientsAvailable;
      return {
        ...size,
        stockAvailable,
        available: !manualSoldOut && stockAvailable,
      };
    });
    const toppings = product.toppings.map(topping => {
      const tRecipe = cfg.toppingRecipes?.[topping.id] || {};
      const combined = mergeRecipes(baseRecipe, tRecipe);
      const stockAvailable = hasEnoughIngredients(combined, availMap);
      return {
        ...topping,
        stockAvailable,
        available: !manualSoldOut && stockAvailable,
      };
    });
    return {
      ...product,
      manualSoldOut,
      ingredientSoldOut: !baseIngredientsAvailable,
      sizes,
      toppings,
      available: !manualSoldOut && sizes.some(s => s.available),
    };
  });

  return {
    products: menu,
    stockGrams,
    isOpen: publicStoreStatus.isOpen,
    soldOutProductIds: publicStoreStatus.soldOutProductIds,
    storeStatus: publicStoreStatus,
  };
}
