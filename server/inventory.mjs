import { catalog as defaultCatalog, BUILTIN_CATALOG } from './catalog.mjs';
import { requireThat, Fault, getStoreOps } from './model.mjs';

const HOLD_MS = 15 * 60 * 1000;

function getInventoryConfig(catalog = defaultCatalog) {
  return catalog?.inventory ?? defaultCatalog.inventory ?? BUILTIN_CATALOG.inventory;
}

function gramsPerBowl(sizeId, catalog = defaultCatalog) {
  const cfg = getInventoryConfig(catalog);
  const configured = cfg.rice?.sizeUsage?.[sizeId];
  if (Number.isInteger(configured) && configured > 0) return configured;
  return sizeId === 'large' ? 300 : 200;
}

function ricePerCaseGrams(catalog = defaultCatalog) {
  const cfg = getInventoryConfig(catalog);
  return Number.isInteger(cfg.rice?.caseGrams) && cfg.rice.caseGrams > 0 ? cfg.rice.caseGrams : 10000;
}

function ingredientDefMap(catalog = defaultCatalog) {
  const cfg = getInventoryConfig(catalog);
  return new Map((cfg.ingredients || []).map(ing => [ing.id, ing]));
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
      initialIngredients[ing.id] = Number.isInteger(init) && init >= 0 ? init : 0;
    }
    const initRice = cfg.rice?.initialStock?.[storeId];
    r = {
      riceGrams: Number.isInteger(initRice) && initRice >= 0 ? initRice : 0,
      ingredients: initialIngredients,
      holds: {},
      debits: {},
      refunds: {},
      receipts: {},
      supplies: {},
      movements: [],
    };
    state.inventory[storeId] = r;
    return r;
  }
  r.ingredients ??= {};
  for (const ing of cfg.ingredients || []) {
    if (!Number.isInteger(r.ingredients[ing.id])) {
      const init = ing.initialStock?.[storeId];
      r.ingredients[ing.id] = Number.isInteger(init) && init >= 0 ? init : 0;
    }
  }
  r.holds ??= {};
  r.debits ??= {};
  r.refunds ??= {};
  r.receipts ??= {};
  r.supplies ??= {};
  r.movements ??= [];
  return r;
}

function prune(r, now) {
  const ts = now.getTime();
  for (const [id, hold] of Object.entries(r.holds)) {
    if (hold.expiresAt <= ts) delete r.holds[id];
  }
}

const activeHolds = (r, now) => Object.values(r.holds).filter(h => h.expiresAt > now.getTime());
const heldGrams = (r, now) => activeHolds(r, now).reduce((n, h) => n + (h.grams || 0), 0);
const availableGrams = (r, now) => r.riceGrams - heldGrams(r, now);
const heldIngredient = (r, ingId, now) => activeHolds(r, now).reduce((n, h) => n + (h.ingredients?.[ingId] || 0), 0);
const availableIngredient = (r, ingId, now) => (r.ingredients[ingId] ?? 0) - heldIngredient(r, ingId, now);

function mergeRecipes(...recipes) {
  const total = {};
  for (const recipe of recipes) {
    if (!recipe || typeof recipe !== 'object') continue;
    for (const [ingId, qty] of Object.entries(recipe)) {
      if (Number.isInteger(qty) && qty > 0) {
        total[ingId] = (total[ingId] || 0) + qty;
      }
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
    grams += gramsPerBowl(line.sizeId, catalog) * qty;
    const prodRecipe = cfg.productRecipes?.[line.productId];
    if (prodRecipe) {
      for (const [ingId, perUnit] of Object.entries(prodRecipe)) {
        if (Number.isInteger(perUnit) && perUnit > 0) {
          ingredients[ingId] = (ingredients[ingId] || 0) + perUnit * qty;
        }
      }
    }
    for (const toppingId of line.toppingIds || []) {
      const topRecipe = cfg.toppingRecipes?.[toppingId];
      if (!topRecipe) continue;
      for (const [ingId, perUnit] of Object.entries(topRecipe)) {
        if (Number.isInteger(perUnit) && perUnit > 0) {
          ingredients[ingId] = (ingredients[ingId] || 0) + perUnit * qty;
        }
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

export function reserveRetail(state, order, now, catalog = defaultCatalog) {
  if (order.status !== 'pending_payment') return false;
  requireThat(!pendingExpired(order, now), '订单已过库存保留时间，请重新下单', 409);
  const inventory = row(state, order.storeId, catalog);
  prune(inventory, now);
  if (inventory.holds[order.id] || inventory.debits[order.id]) return false;
  const { grams, ingredients } = consumeOrderUsage(order, catalog);
  if (grams > availableGrams(inventory, now)) {
    stockError('门店河粉库存不足或规格已售罄，请刷新菜单后修改数量');
  }
  const ingMap = ingredientDefMap(catalog);
  for (const [ingId, need] of Object.entries(ingredients)) {
    if (need > availableIngredient(inventory, ingId, now)) {
      const name = ingMap.get(ingId)?.name || ingId;
      stockError('门店配菜/原料「' + name + '」库存不足或已售罄，请刷新菜单后调整配菜或数量');
    }
  }
  inventory.holds[order.id] = {
    grams,
    ingredients,
    expiresAt: Date.parse(order.createdAt) + HOLD_MS,
  };
  return true;
}

export function consumeRetail(state, order, now, catalog = defaultCatalog) {
  const inventory = row(state, order.storeId, catalog);
  if (inventory.debits[order.id]) return false;
  if (order.status !== 'pending_payment') return false;
  reserveRetail(state, order, now, catalog);
  const hold = inventory.holds[order.id];
  if (!hold || inventory.riceGrams < hold.grams) {
    stockError('门店库存状态发生变化，请重新下单');
  }
  const holdIngredients = hold.ingredients || {};
  for (const [ingId, qty] of Object.entries(holdIngredients)) {
    if ((inventory.ingredients[ingId] ?? 0) < qty) {
      stockError('门店配菜/原料库存状态发生变化，请重新下单');
    }
  }
  inventory.riceGrams -= hold.grams;
  for (const [ingId, qty] of Object.entries(holdIngredients)) {
    inventory.ingredients[ingId] -= qty;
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

export function restoreRetail(state, order, now, catalog = defaultCatalog) {
  const inventory = row(state, order.storeId, catalog);
  prune(inventory, now);
  if (inventory.refunds[order.id]) return false;
  const debit = inventory.debits[order.id];
  if (!debit) return false;
  const at = now.toISOString();
  const grams = Number.isInteger(debit.grams) ? debit.grams : 0;
  const debitIngredients = debit.ingredients || {};
  inventory.riceGrams += grams;
  for (const [ingId, qty] of Object.entries(debitIngredients)) {
    if (Number.isInteger(qty) && qty > 0) {
      inventory.ingredients[ingId] = (inventory.ingredients[ingId] ?? 0) + qty;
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
    if (!Number.isInteger(qty) || qty <= 0) continue;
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

export function acceptProcurementStock(state, order, items, now, catalog = defaultCatalog) {
  const inventory = row(state, order.storeId, catalog);
  prune(inventory, now);
  if (inventory.receipts[order.id]) return false;
  inventory.receipts[order.id] = true;
  const perCase = ricePerCaseGrams(catalog);
  for (const line of items) {
    if (line.acceptedQty <= 0) continue;
    let grams = 0;
    if (line.productId === 'rice-pho') {
      grams = line.acceptedQty * perCase;
      inventory.riceGrams += grams;
    } else {
      inventory.supplies[line.productId] = (inventory.supplies[line.productId] || 0) + line.acceptedQty;
    }
    inventory.movements.push({
      kind: 'supply_receipt',
      orderId: order.id,
      number: order.number,
      productId: line.productId,
      qty: line.acceptedQty,
      grams,
      at: now.toISOString(),
    });
  }
  return true;
}

export function inventoryView(state, storeId, now, catalog = defaultCatalog) {
  const r = row(state, storeId, catalog);
  const cfg = getInventoryConfig(catalog);
  const store = catalog.stores.find(s => s.id === storeId);
  const storeName = store?.name || storeId;
  const heldRice = heldGrams(r, now);
  const availRice = availableGrams(r, now);
  const riceThreshold = Number.isInteger(cfg.rice?.lowStockThreshold) ? cfg.rice.lowStockThreshold : 0;
  const riceLowStock = availRice <= riceThreshold;

  const ingredients = (cfg.ingredients || []).map(ing => {
    const stockQty = r.ingredients[ing.id] ?? 0;
    const heldQty = heldIngredient(r, ing.id, now);
    const availableQty = stockQty - heldQty;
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
      deficitQty: Math.max(0, riceThreshold - availRice),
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
      deficitQty: Math.max(0, ing.lowStockThreshold - ing.availableQty),
      soldOut: ing.soldOut,
    });
  }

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
    supplies: catalog.supplies.filter(x => x.id !== 'rice-pho').map(x => ({
      productId: x.id,
      name: x.name,
      qty: r.supplies[x.id] || 0,
      unit: x.unit,
    })),
    movements: r.movements.slice(-30).reverse(),
  };
}

export function hqLowStockSummary(state, now, catalog = defaultCatalog) {
  const inventories = catalog.stores.map(store => inventoryView(state, store.id, now, catalog));
  const items = inventories.flatMap(inv => inv.lowStockItems);
  return {
    totalAlertCount: items.length,
    soldOutCount: items.filter(x => x.soldOut).length,
    affectedStoreCount: inventories.filter(inv => inv.lowStockCount > 0).length,
    items,
    byStore: inventories.map(inv => ({
      storeId: inv.storeId,
      storeName: inv.storeName,
      lowStockCount: inv.lowStockCount,
      items: inv.lowStockItems,
    })),
  };
}

export function visibleCatalog(state, storeId, products, now, catalog = defaultCatalog) {
  const inv = inventoryView(state, storeId, now, catalog);
  const cfg = getInventoryConfig(catalog);
  const stockGrams = inv.availableRiceGrams;
  const availMap = Object.fromEntries(inv.ingredients.map(i => [i.ingredientId, i.availableQty]));
  const storeStatus = getStoreOps(state, storeId, catalog);
  const soldOutSet = new Set(storeStatus.soldOutProductIds);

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
        recipe: tRecipe,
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
    isOpen: storeStatus.isOpen,
    soldOutProductIds: storeStatus.soldOutProductIds,
    storeStatus,
  };
}
