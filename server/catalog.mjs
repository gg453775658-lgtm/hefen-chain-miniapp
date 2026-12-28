import { readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

export const DEFAULT_CATALOG_PATH = resolve(dirname(fileURLToPath(import.meta.url)), '../config/catalog.json');

const builtinSizes = [
  { id: 'regular', name: '标准碗', priceFen: 0 },
  { id: 'large', name: '大碗', priceFen: 300 },
];
const builtinToppings = [
  { id: 'egg', name: '卤蛋', priceFen: 200 },
  { id: 'beef', name: '加牛肉', priceFen: 600 },
  { id: 'greens', name: '时令青菜', priceFen: 300 },
  { id: 'tofu', name: '油豆腐', priceFen: 300 },
];

export const BUILTIN_CATALOG = Object.freeze({
  version: 'builtin-default',
  stores: [
    { id: 'longxu', name: '梧州龙圩店', address: '梧州 · 龙圩区（演示）', kind: '加盟店' },
    { id: 'wanxiu', name: '梧州万秀店', address: '梧州 · 万秀区（演示）', kind: '加盟店' },
  ],
  defaultBanner: {
    kicker: '广西梧州 · 河粉工厂',
    title: '一口鲜汤，一碗好粉',
    subtitle: '梧州风味，点好到店吃',
    cta: '开始点单',
    active: true,
  },
  products: [
    { id: 'beef-pho', name: '招牌鲜汤牛肉河粉', description: '清亮鲜汤，薄切牛肉配滑嫩河粉', category: '招牌汤粉', priceFen: 1800, sizes: builtinSizes, toppings: builtinToppings, badge: '招牌', art: 'classic' },
    { id: 'tomato-pho', name: '番茄鲜汤河粉', description: '酸甜番茄汤，搭配卤蛋和青菜', category: '招牌汤粉', priceFen: 1600, sizes: builtinSizes, toppings: builtinToppings, badge: '人气', art: 'tomato' },
    { id: 'sour-pho', name: '酸笋肉末干捞粉', description: '广西酸笋配香辣肉末，拌匀更入味', category: '梧州干捞', priceFen: 1500, sizes: builtinSizes, toppings: builtinToppings, badge: '梧州风味', art: 'sour' },
    { id: 'mushroom-pho', name: '菌菇清汤河粉', description: '清汤搭时令蔬菜和鲜菌', category: '招牌汤粉', priceFen: 1500, sizes: builtinSizes, toppings: builtinToppings.filter(x => x.id !== 'beef'), badge: '清爽', art: 'mushroom' },
  ],
  supplies: [
    { id: 'rice-pho', name: '工厂鲜切河粉', unit: '件 · 10 kg', description: '门店标准规格，演示不承诺保质期', priceFen: 4800, minimum: 1, shelfLifeDays: 3 },
    { id: 'broth-base', name: '招牌汤底料包', unit: '箱 · 12 包', description: '标准化出品，采购与销售流水独立', priceFen: 16800, minimum: 1, shelfLifeDays: 90 },
    { id: 'pickles', name: '酸笋配菜包', unit: '箱 · 6 袋', description: '梧州风味拌粉配料', priceFen: 9600, minimum: 1, shelfLifeDays: 30 },
    { id: 'bowls', name: '外带碗＋盖', unit: '箱 · 100 套', description: '门店包材，含配套碗盖', priceFen: 6900, minimum: 1, shelfLifeDays: 365 },
  ],
  inventory: {
    rice: {
      unit: '克',
      caseGrams: 10000,
      lowStockThreshold: 600,
      sizeUsage: {
        regular: 200,
        large: 300,
      },
      initialStock: {
        longxu: 1500,
        wanxiu: 1000,
      },
    },
    ingredients: [
      { id: 'egg', name: '卤蛋', unit: '颗', lowStockThreshold: 5, initialStock: { longxu: 20, wanxiu: 16 } },
      { id: 'tofu', name: '油豆腐', unit: '块', lowStockThreshold: 8, initialStock: { longxu: 30, wanxiu: 24 } },
      { id: 'greens', name: '时令青菜', unit: '克', lowStockThreshold: 300, initialStock: { longxu: 1200, wanxiu: 900 } },
      { id: 'beef', name: '现切牛肉', unit: '克', lowStockThreshold: 250, initialStock: { longxu: 1000, wanxiu: 800 } },
    ],
    toppingRecipes: {
      egg: { egg: 1 },
      tofu: { tofu: 3 },
      greens: { greens: 50 },
      beef: { beef: 40 },
    },
    productRecipes: {
      'beef-pho': { beef: 50 },
      'tomato-pho': { greens: 30 },
      'mushroom-pho': { greens: 30 },
    },
  },
});

export const MAX_PRICE_FEN = 10_000_000;
export const MAX_ORDER_TOTAL_FEN = 1_000_000_000;
export const MAX_SUPPLY_MIN_QTY = 99;
export const MAX_RECIPE_QTY = 100_000;
export const MAX_CASE_GRAMS = 10_000_000;
export const MAX_STOCK_QTY = 1_000_000_000;

const isPlainObject = x => x !== null && typeof x === 'object' && !Array.isArray(x);
const isNonEmptyString = x => typeof x === 'string' && x.trim().length > 0;
const isString = x => typeof x === 'string';
const isNonNegInt = (x, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(x) && x >= 0 && x <= max;
const isPosInt = (x, max = Number.MAX_SAFE_INTEGER) => Number.isSafeInteger(x) && x >= 1 && x <= max;

function validateOptionList(list, { allowEmpty = false } = {}) {
  if (!Array.isArray(list)) return null;
  if (!allowEmpty && list.length === 0) return null;
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!isPlainObject(item)) return null;
    if (!isNonEmptyString(item.id) || seen.has(item.id)) return null;
    if (!isNonEmptyString(item.name) || !isNonNegInt(item.priceFen, MAX_PRICE_FEN)) return null;
    seen.add(item.id);
    out.push({ id: item.id, name: item.name, priceFen: item.priceFen });
  }
  return out;
}

function validateStores(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!isPlainObject(item)) return null;
    if (!isNonEmptyString(item.id) || seen.has(item.id)) return null;
    if (!isNonEmptyString(item.name) || !isString(item.address) || !isString(item.kind)) return null;
    seen.add(item.id);
    out.push({ id: item.id, name: item.name, address: item.address, kind: item.kind });
  }
  return out;
}

function validateBanner(banner) {
  if (banner === undefined) return structuredClone(BUILTIN_CATALOG.defaultBanner);
  if (!isPlainObject(banner)) return null;
  if (!isString(banner.kicker) || !isNonEmptyString(banner.title) || !isString(banner.subtitle) || !isNonEmptyString(banner.cta) || typeof banner.active !== 'boolean') {
    return null;
  }
  return {
    kicker: banner.kicker,
    title: banner.title,
    subtitle: banner.subtitle,
    cta: banner.cta,
    active: banner.active,
  };
}

function validateProducts(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!isPlainObject(item)) return null;
    if (!isNonEmptyString(item.id) || seen.has(item.id)) return null;
    if (!isNonEmptyString(item.name) || !isString(item.description) || !isString(item.category)) return null;
    if (!isNonNegInt(item.priceFen, MAX_PRICE_FEN)) return null;
    if (!isString(item.badge) || !isString(item.art)) return null;
    const sizes = validateOptionList(item.sizes, { allowEmpty: false });
    const toppings = validateOptionList(item.toppings, { allowEmpty: true });
    if (!sizes || !toppings) return null;
    let maxSizeFen = 0;
    for (const s of sizes) {
      if (s.priceFen > maxSizeFen) maxSizeFen = s.priceFen;
    }
    let maxUnitFen = item.priceFen + maxSizeFen;
    if (!Number.isSafeInteger(maxUnitFen)) return null;
    for (const t of toppings) {
      maxUnitFen += t.priceFen;
      if (!Number.isSafeInteger(maxUnitFen) || maxUnitFen > MAX_ORDER_TOTAL_FEN) return null;
    }
    seen.add(item.id);
    out.push({
      id: item.id,
      name: item.name,
      description: item.description,
      category: item.category,
      priceFen: item.priceFen,
      sizes,
      toppings,
      badge: item.badge,
      art: item.art,
    });
  }
  return out;
}

function validateSupplies(list) {
  if (!Array.isArray(list) || list.length === 0) return null;
  const seen = new Set();
  const out = [];
  for (const item of list) {
    if (!isPlainObject(item)) return null;
    if (!isNonEmptyString(item.id) || seen.has(item.id)) return null;
    if (!isNonEmptyString(item.name) || !isNonEmptyString(item.unit) || !isString(item.description)) return null;
    if (!isNonNegInt(item.priceFen, MAX_PRICE_FEN) || !isPosInt(item.minimum, MAX_SUPPLY_MIN_QTY)) return null;
    const minTotalFen = item.priceFen * item.minimum;
    if (!Number.isSafeInteger(minTotalFen) || minTotalFen > MAX_ORDER_TOTAL_FEN) return null;
    seen.add(item.id);
    out.push({
      id: item.id,
      name: item.name,
      unit: item.unit,
      description: item.description,
      priceFen: item.priceFen,
      minimum: item.minimum,
      shelfLifeDays: isPosInt(item.shelfLifeDays, 3650) ? item.shelfLifeDays : 30,
    });
  }
  return out;
}

function validateIntMap(obj, { positive = false, allowEmpty = true, max = Number.MAX_SAFE_INTEGER } = {}) {
  if (!isPlainObject(obj)) return null;
  const entries = Object.entries(obj);
  if (!allowEmpty && entries.length === 0) return null;
  const out = {};
  for (const [k, v] of entries) {
    if (!isNonEmptyString(k)) return null;
    if (positive ? !isPosInt(v, max) : !isNonNegInt(v, max)) return null;
    out[k.trim()] = v;
  }
  return out;
}

function validateRecipeMap(rawMap, validIngredientIds) {
  if (rawMap === undefined) return {};
  if (!isPlainObject(rawMap)) return null;
  const out = {};
  for (const [ownerId, recipe] of Object.entries(rawMap)) {
    if (!isNonEmptyString(ownerId)) return null;
    const parsed = validateIntMap(recipe, { positive: true, allowEmpty: true, max: MAX_RECIPE_QTY });
    if (!parsed) return null;
    for (const ingId of Object.keys(parsed)) {
      if (!validIngredientIds.has(ingId)) return null;
    }
    out[ownerId.trim()] = parsed;
  }
  return out;
}

function validateInventory(rawInv) {
  if (rawInv === undefined) return structuredClone(BUILTIN_CATALOG.inventory);
  if (!isPlainObject(rawInv)) return null;

  const defaultRice = BUILTIN_CATALOG.inventory.rice;
  let rice;
  if (rawInv.rice === undefined) {
    rice = structuredClone(defaultRice);
  } else {
    if (!isPlainObject(rawInv.rice)) return null;
    const unit = rawInv.rice.unit === undefined ? defaultRice.unit : rawInv.rice.unit;
    const caseGrams = rawInv.rice.caseGrams === undefined ? defaultRice.caseGrams : rawInv.rice.caseGrams;
    const lowStockThreshold = rawInv.rice.lowStockThreshold === undefined ? defaultRice.lowStockThreshold : rawInv.rice.lowStockThreshold;
    const sizeUsage = rawInv.rice.sizeUsage === undefined
      ? structuredClone(defaultRice.sizeUsage)
      : validateIntMap(rawInv.rice.sizeUsage, { positive: true, allowEmpty: false, max: MAX_RECIPE_QTY });
    const initialStock = rawInv.rice.initialStock === undefined
      ? structuredClone(defaultRice.initialStock)
      : validateIntMap(rawInv.rice.initialStock, { positive: false, allowEmpty: true, max: MAX_STOCK_QTY });
    if (!isNonEmptyString(unit) || !isPosInt(caseGrams, MAX_CASE_GRAMS) || !isNonNegInt(lowStockThreshold, MAX_STOCK_QTY) || !sizeUsage || !initialStock) {
      return null;
    }
    rice = { unit: unit.trim(), caseGrams, lowStockThreshold, sizeUsage, initialStock };
  }

  if (!Array.isArray(rawInv.ingredients)) return null;
  const seenIng = new Set();
  const ingredients = [];
  for (const item of rawInv.ingredients) {
    if (!isPlainObject(item)) return null;
    if (!isNonEmptyString(item.id) || seenIng.has(item.id.trim())) return null;
    if (!isNonEmptyString(item.name) || !isNonEmptyString(item.unit)) return null;
    if (!isNonNegInt(item.lowStockThreshold, MAX_STOCK_QTY)) return null;
    const initialStock = item.initialStock === undefined
      ? {}
      : validateIntMap(item.initialStock, { positive: false, allowEmpty: true, max: MAX_STOCK_QTY });
    if (!initialStock) return null;
    const id = item.id.trim();
    seenIng.add(id);
    ingredients.push({
      id,
      name: item.name.trim(),
      unit: item.unit.trim(),
      lowStockThreshold: item.lowStockThreshold,
      initialStock,
    });
  }

  const toppingRecipes = validateRecipeMap(rawInv.toppingRecipes, seenIng);
  const productRecipes = validateRecipeMap(rawInv.productRecipes, seenIng);
  if (!toppingRecipes || !productRecipes) return null;

  return {
    rice,
    ingredients,
    toppingRecipes,
    productRecipes,
  };
}

function validateCatalog(raw) {
  if (!isPlainObject(raw)) return null;
  if (!isNonEmptyString(raw.version)) return null;
  const storesList = validateStores(raw.stores);
  const banner = validateBanner(raw.defaultBanner);
  const productsList = validateProducts(raw.products);
  const suppliesList = validateSupplies(raw.supplies);
  const inventoryCfg = validateInventory(raw.inventory);
  if (!storesList || !banner || !productsList || !suppliesList || !inventoryCfg) return null;
  return {
    version: raw.version.trim(),
    stores: storesList,
    defaultBanner: banner,
    products: productsList,
    supplies: suppliesList,
    inventory: inventoryCfg,
  };
}

export function loadCatalog(configPath = DEFAULT_CATALOG_PATH) {
  const targetPath = configPath === undefined ? DEFAULT_CATALOG_PATH : configPath;
  try {
    if (!isNonEmptyString(targetPath)) throw new Error('Invalid catalog config path');
    const raw = JSON.parse(readFileSync(targetPath, 'utf8'));
    const validated = validateCatalog(raw);
    if (!validated) throw new Error('Invalid catalog config schema');
    return {
      ...validated,
      source: 'file',
      fallback: false,
      configPath: targetPath,
    };
  } catch {
    const fallbackData = structuredClone(BUILTIN_CATALOG);
    return {
      ...fallbackData,
      source: 'builtin',
      fallback: true,
      configPath: targetPath,
    };
  }
}

export const catalog = loadCatalog(process.env.CATALOG_CONFIG_PATH || DEFAULT_CATALOG_PATH);
export const catalogVersion = catalog.version;
export const stores = catalog.stores;
export const defaultBanner = catalog.defaultBanner;
export const products = catalog.products;
export const supplies = catalog.supplies;
export const inventoryConfig = catalog.inventory;
