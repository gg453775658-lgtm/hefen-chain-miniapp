import { randomUUID } from 'node:crypto';
import { BUILTIN_CATALOG } from '../../catalog.mjs';

export const DEFAULT_ORG_ID = 'org-xunwei';
export const DEFAULT_ORG_CODE = 'xunwei-hq';
export const DEFAULT_ORG_NAME = '河粉工厂连锁总部';

function nowIso(now) {
  return (now instanceof Date ? now : new Date()).toISOString();
}

function parseJsonSafe(raw, fallback) {
  if (typeof raw !== 'string') return fallback;
  try {
    return JSON.parse(raw);
  } catch {
    return fallback;
  }
}

function inferUnitType(unit) {
  const text = String(unit || '');
  if (text.includes('克') || /g\b/i.test(text) || text.includes('kg')) return 'gram';
  if (text.includes('毫升') || /ml\b/i.test(text)) return 'ml';
  if (text.includes('箱') || text.includes('件')) return 'case';
  if (text.includes('包') || text.includes('袋')) return 'pack';
  return 'piece';
}

function inferStoreType(kind) {
  const text = String(kind || '');
  if (text.includes('直营')) return 'direct';
  if (text.includes('央厨') || text.includes('工厂')) return 'central_kitchen';
  return 'franchise';
}

export function createCatalogRepository(db) {
  if (!db || typeof db.get !== 'function' || typeof db.all !== 'function' || typeof db.run !== 'function') {
    throw new TypeError('createCatalogRepository 需要抽象数据库连接接口（get/all/run）');
  }

  return {
    ensureSeeded(catalog, now = new Date(), { orgId = DEFAULT_ORG_ID } = {}) {
      const ts = nowIso(now);
      const invCfg = catalog?.inventory ?? BUILTIN_CATALOG.inventory;

      const existingOrg = db.get('SELECT * FROM organizations WHERE id = ?', [orgId]);
      if (!existingOrg) {
        const metadata = {
          banner: catalog.defaultBanner ?? BUILTIN_CATALOG.defaultBanner,
          catalogVersion: catalog.version || 'builtin-default',
          businessWriteCount: 0,
          lastBusinessWriteAt: null,
          lastBusinessWriteAction: null,
          lastBusinessWriteId: null,
          seededDemoData: false,
        };
        db.run(
          `INSERT INTO organizations (
            id, code, name, org_type, status, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, 'headquarters', 'active', ?, ?, ?)`,
          [orgId, DEFAULT_ORG_CODE, DEFAULT_ORG_NAME, JSON.stringify(metadata), ts, ts]
        );
      }

      for (const store of catalog.stores || []) {
        const existingStore = db.get('SELECT id FROM stores WHERE id = ?', [store.id]);
        if (!existingStore) {
          db.run(
            `INSERT INTO stores (
              id, organization_id, code, name, store_type, address, timezone, is_open, status, metadata_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 'Asia/Shanghai', 1, 'active', ?, ?, ?)`,
            [
              store.id,
              orgId,
              store.id,
              store.name,
              inferStoreType(store.kind),
              store.address || '',
              JSON.stringify({ kind: store.kind || '', opsUpdatedAt: null, opsUpdatedBy: null }),
              ts,
              ts,
            ]
          );
        }
      }

      for (const product of catalog.products || []) {
        const existingProd = db.get('SELECT id FROM products WHERE id = ?', [product.id]);
        if (!existingProd) {
          db.run(
            `INSERT INTO products (
              id, organization_id, sku_code, name, category, description, base_price_fen, status, metadata_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, 'active', ?, ?, ?)`,
            [
              product.id,
              orgId,
              product.id,
              product.name,
              product.category || '默认分类',
              product.description || '',
              product.priceFen,
              JSON.stringify({ badge: product.badge || '', art: product.art || '' }),
              ts,
              ts,
            ]
          );
        }

        (product.sizes || []).forEach((size, idx) => {
          const variantId = `${product.id}:size:${size.id}`;
          if (!db.get('SELECT id FROM product_variants WHERE id = ?', [variantId])) {
            db.run(
              `INSERT INTO product_variants (
                id, product_id, variant_type, code, name, price_delta_fen, status, sort_order, created_at, updated_at
              ) VALUES (?, ?, 'size', ?, ?, ?, 'active', ?, ?, ?)`,
              [variantId, product.id, size.id, size.name, size.priceFen, idx, ts, ts]
            );
          }
        });

        (product.toppings || []).forEach((topping, idx) => {
          const variantId = `${product.id}:topping:${topping.id}`;
          if (!db.get('SELECT id FROM product_variants WHERE id = ?', [variantId])) {
            db.run(
              `INSERT INTO product_variants (
                id, product_id, variant_type, code, name, price_delta_fen, status, sort_order, created_at, updated_at
              ) VALUES (?, ?, 'topping', ?, ?, ?, 'active', ?, ?, ?)`,
              [variantId, product.id, topping.id, topping.name, topping.priceFen, idx, ts, ts]
            );
          }
        });

        for (const store of catalog.stores || []) {
          const spId = `${store.id}:${product.id}`;
          if (!db.get('SELECT id FROM store_products WHERE store_id = ? AND product_id = ?', [store.id, product.id])) {
            db.run(
              `INSERT INTO store_products (
                id, organization_id, store_id, product_id, price_override_fen, is_available, is_sold_out, sort_order, updated_by, created_at, updated_at
              ) VALUES (?, ?, ?, ?, NULL, 1, 0, 0, NULL, ?, ?)`,
              [spId, orgId, store.id, product.id, ts, ts]
            );
          }
        }
      }

      // 主料：工厂鲜切河粉
      const riceSupply = (catalog.supplies || []).find(s => s.id === 'rice-pho');
      if (!db.get('SELECT id FROM ingredients WHERE id = ?', ['rice-pho'])) {
        db.run(
          `INSERT INTO ingredients (
            id, organization_id, code, name, unit, unit_type, low_stock_threshold, shelf_life_days, status, metadata_json, created_at, updated_at
          ) VALUES (?, ?, ?, ?, ?, 'gram', ?, ?, 'active', ?, ?, ?)`,
          [
            'rice-pho',
            orgId,
            'rice-pho',
            riceSupply?.name || '工厂鲜切河粉',
            invCfg.rice?.unit || '克',
            invCfg.rice?.lowStockThreshold ?? 600,
            riceSupply?.shelfLifeDays ?? 3,
            JSON.stringify({ kind: 'rice', caseGrams: invCfg.rice?.caseGrams ?? 10000 }),
            ts,
            ts,
          ]
        );
      }

      // 配方原料
      for (const ing of invCfg.ingredients || []) {
        if (!db.get('SELECT id FROM ingredients WHERE id = ?', [ing.id])) {
          db.run(
            `INSERT INTO ingredients (
              id, organization_id, code, name, unit, unit_type, low_stock_threshold, shelf_life_days, status, metadata_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, NULL, 'active', ?, ?, ?)`,
            [
              ing.id,
              orgId,
              ing.id,
              ing.name,
              ing.unit,
              inferUnitType(ing.unit),
              ing.lowStockThreshold ?? 0,
              JSON.stringify({ kind: 'ingredient' }),
              ts,
              ts,
            ]
          );
        }
      }

      // 其余采购物料（非河粉）
      for (const supply of catalog.supplies || []) {
        if (supply.id === 'rice-pho') continue;
        if (!db.get('SELECT id FROM ingredients WHERE id = ?', [supply.id])) {
          db.run(
            `INSERT INTO ingredients (
              id, organization_id, code, name, unit, unit_type, low_stock_threshold, shelf_life_days, status, metadata_json, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, 0, ?, 'active', ?, ?, ?)`,
            [
              supply.id,
              orgId,
              supply.id,
              supply.name,
              supply.unit,
              inferUnitType(supply.unit),
              supply.shelfLifeDays ?? 30,
              JSON.stringify({ kind: 'supply', priceFen: supply.priceFen, minimum: supply.minimum }),
              ts,
              ts,
            ]
          );
        }
      }

      // 配方表（基础商品配方 + 规格河粉配方）
      for (const product of catalog.products || []) {
        const baseRecipe = invCfg.productRecipes?.[product.id];
        if (baseRecipe && Object.keys(baseRecipe).length > 0) {
          const existingBase = db.get(
            'SELECT id FROM recipes WHERE product_id = ? AND variant_id IS NULL AND version = 1',
            [product.id]
          );
          const recipeId = existingBase ? existingBase.id : randomUUID();
          if (!existingBase) {
            db.run(
              `INSERT INTO recipes (
                id, organization_id, product_id, variant_id, version, status, created_at, updated_at
              ) VALUES (?, ?, ?, NULL, 1, 'active', ?, ?)`,
              [recipeId, orgId, product.id, ts, ts]
            );
            for (const [ingId, qty] of Object.entries(baseRecipe)) {
              const ingRow = db.get('SELECT unit FROM ingredients WHERE id = ?', [ingId]);
              if (!ingRow) continue;
              db.run(
                `INSERT INTO recipe_items (id, recipe_id, ingredient_id, qty, unit, created_at)
                 VALUES (?, ?, ?, ?, ?, ?)`,
                [randomUUID(), recipeId, ingId, qty, ingRow.unit, ts]
              );
            }
          }
        }

        for (const size of product.sizes || []) {
          const grams = invCfg.rice?.sizeUsage?.[size.id];
          if (!Number.isSafeInteger(grams) || grams <= 0) continue;
          const variantId = `${product.id}:size:${size.id}`;
          const existingSize = db.get(
            'SELECT id FROM recipes WHERE product_id = ? AND variant_id = ? AND version = 1',
            [product.id, variantId]
          );
          if (!existingSize) {
            const recipeId = randomUUID();
            db.run(
              `INSERT INTO recipes (
                id, organization_id, product_id, variant_id, version, status, created_at, updated_at
              ) VALUES (?, ?, ?, ?, 1, 'active', ?, ?)`,
              [recipeId, orgId, product.id, variantId, ts, ts]
            );
            db.run(
              `INSERT INTO recipe_items (id, recipe_id, ingredient_id, qty, unit, created_at)
               VALUES (?, ?, 'rice-pho', ?, ?, ?)`,
              [randomUUID(), recipeId, grams, invCfg.rice?.unit || '克', ts]
            );
          }
        }
      }

      return orgId;
    },

    getOrganizationMetadata(orgId = DEFAULT_ORG_ID) {
      const row = db.get('SELECT metadata_json FROM organizations WHERE id = ?', [orgId]);
      return parseJsonSafe(row?.metadata_json, {});
    },

    updateOrganizationMetadata(orgId = DEFAULT_ORG_ID, patch = {}, now = new Date()) {
      const current = this.getOrganizationMetadata(orgId);
      const next = { ...current, ...patch };
      db.run(
        'UPDATE organizations SET metadata_json = ?, updated_at = ? WHERE id = ?',
        [JSON.stringify(next), nowIso(now), orgId]
      );
      return next;
    },

    recordBusinessWrite(orgId = DEFAULT_ORG_ID, action = 'business.write', now = new Date()) {
      const current = this.getOrganizationMetadata(orgId);
      const count = Number.isSafeInteger(current.businessWriteCount) ? current.businessWriteCount + 1 : 1;
      const ts = nowIso(now);
      const next = {
        ...current,
        cutoverLocked: true,
        businessWriteCount: count,
        lastBusinessWriteAt: ts,
        lastBusinessWriteAction: String(action || 'business.write'),
        lastBusinessWriteId: randomUUID(),
      };
      db.run(
        'UPDATE organizations SET metadata_json = ?, updated_at = ? WHERE id = ?',
        [JSON.stringify(next), ts, orgId]
      );
      return next;
    },

    getBanner(orgId = DEFAULT_ORG_ID, fallback = BUILTIN_CATALOG.defaultBanner) {
      const meta = this.getOrganizationMetadata(orgId);
      return meta.banner && typeof meta.banner === 'object' ? { ...meta.banner } : { ...fallback };
    },

    setBanner(orgId = DEFAULT_ORG_ID, banner, now = new Date()) {
      this.updateOrganizationMetadata(orgId, { banner }, now);
      return { ...banner };
    },

    getStoreOps(storeId, validProductIds = null) {
      const storeRow = db.get('SELECT id, is_open, metadata_json, updated_at FROM stores WHERE id = ?', [storeId]);
      if (!storeRow) return null;
      const meta = parseJsonSafe(storeRow.metadata_json, {});
      const soldRows = db.all(
        'SELECT product_id FROM store_products WHERE store_id = ? AND is_sold_out = 1 ORDER BY product_id ASC',
        [storeId]
      );
      const soldOutProductIds = soldRows
        .map(r => r.product_id)
        .filter(pid => !validProductIds || validProductIds.has(pid));
      return {
        storeId: storeRow.id,
        isOpen: storeRow.is_open === 1,
        soldOutProductIds,
        updatedAt: meta.opsUpdatedAt || null,
        updatedBy: meta.opsUpdatedBy || null,
      };
    },

    setStoreOpenStatus(storeId, isOpen, operator = null, now = new Date()) {
      const storeRow = db.get('SELECT metadata_json FROM stores WHERE id = ?', [storeId]);
      if (!storeRow) return null;
      const ts = nowIso(now);
      const meta = parseJsonSafe(storeRow.metadata_json, {});
      meta.opsUpdatedAt = ts;
      meta.opsUpdatedBy = operator || meta.opsUpdatedBy || null;
      db.run(
        'UPDATE stores SET is_open = ?, metadata_json = ?, updated_at = ? WHERE id = ?',
        [isOpen ? 1 : 0, JSON.stringify(meta), ts, storeId]
      );
      return this.getStoreOps(storeId);
    },

    setProductSoldOut(storeId, productId, soldOut, operator = null, now = new Date(), orgId = DEFAULT_ORG_ID) {
      const ts = nowIso(now);
      const existing = db.get(
        'SELECT id FROM store_products WHERE store_id = ? AND product_id = ?',
        [storeId, productId]
      );
      if (existing) {
        db.run(
          'UPDATE store_products SET is_sold_out = ?, updated_by = ?, updated_at = ? WHERE id = ?',
          [soldOut ? 1 : 0, operator || null, ts, existing.id]
        );
      } else {
        db.run(
          `INSERT INTO store_products (
            id, organization_id, store_id, product_id, price_override_fen, is_available, is_sold_out, sort_order, updated_by, created_at, updated_at
          ) VALUES (?, ?, ?, ?, NULL, 1, ?, 0, ?, ?, ?)`,
          [`${storeId}:${productId}`, orgId, storeId, productId, soldOut ? 1 : 0, operator || null, ts, ts]
        );
      }

      const storeRow = db.get('SELECT metadata_json FROM stores WHERE id = ?', [storeId]);
      if (storeRow) {
        const meta = parseJsonSafe(storeRow.metadata_json, {});
        meta.opsUpdatedAt = ts;
        meta.opsUpdatedBy = operator || meta.opsUpdatedBy || null;
        db.run('UPDATE stores SET metadata_json = ?, updated_at = ? WHERE id = ?', [JSON.stringify(meta), ts, storeId]);
      }

      return this.getStoreOps(storeId);
    },
  };
}
