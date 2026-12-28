-- 003: 商品目录、规格加料、门店上架状态、原料与配方表（含安全整数上限约束）

CREATE TABLE products (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  sku_code TEXT NOT NULL UNIQUE CHECK (length(sku_code) >= 1),
  name TEXT NOT NULL CHECK (length(name) >= 1),
  category TEXT NOT NULL CHECK (length(category) >= 1),
  description TEXT NOT NULL DEFAULT '',
  base_price_fen INTEGER NOT NULL CHECK (base_price_fen >= 0 AND base_price_fen <= 9007199254740991),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive', 'archived')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  UNIQUE (id, organization_id)
) STRICT;

CREATE TABLE product_variants (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  product_id TEXT NOT NULL REFERENCES products(id) ON DELETE RESTRICT,
  variant_type TEXT NOT NULL CHECK (variant_type IN ('size', 'topping', 'combo', 'spec')),
  code TEXT NOT NULL CHECK (length(code) >= 1),
  name TEXT NOT NULL CHECK (length(name) >= 1),
  price_delta_fen INTEGER NOT NULL DEFAULT 0 CHECK (price_delta_fen >= 0 AND price_delta_fen <= 9007199254740991),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  UNIQUE (product_id, variant_type, code)
) STRICT;

CREATE TABLE store_products (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  store_id TEXT NOT NULL,
  product_id TEXT NOT NULL,
  price_override_fen INTEGER CHECK (price_override_fen IS NULL OR (price_override_fen >= 0 AND price_override_fen <= 9007199254740991)),
  is_available INTEGER NOT NULL DEFAULT 1 CHECK (is_available IN (0, 1)),
  is_sold_out INTEGER NOT NULL DEFAULT 0 CHECK (is_sold_out IN (0, 1)),
  sort_order INTEGER NOT NULL DEFAULT 0 CHECK (sort_order >= 0),
  updated_by TEXT,
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (store_id, organization_id) REFERENCES stores(id, organization_id) ON DELETE RESTRICT,
  FOREIGN KEY (product_id, organization_id) REFERENCES products(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (store_id, product_id),
  UNIQUE (id, store_id)
) STRICT;

CREATE TABLE ingredients (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  code TEXT NOT NULL UNIQUE CHECK (length(code) >= 1),
  name TEXT NOT NULL CHECK (length(name) >= 1),
  unit TEXT NOT NULL CHECK (length(unit) >= 1),
  unit_type TEXT NOT NULL CHECK (unit_type IN ('gram', 'piece', 'ml', 'pack', 'case')),
  low_stock_threshold INTEGER NOT NULL DEFAULT 0 CHECK (low_stock_threshold >= 0 AND low_stock_threshold <= 9007199254740991),
  shelf_life_days INTEGER CHECK (shelf_life_days IS NULL OR (shelf_life_days >= 1 AND shelf_life_days <= 36500)),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  metadata_json TEXT NOT NULL DEFAULT '{}',
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  UNIQUE (id, organization_id)
) STRICT;

CREATE TABLE recipes (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  organization_id TEXT NOT NULL REFERENCES organizations(id) ON DELETE RESTRICT,
  product_id TEXT NOT NULL,
  variant_id TEXT REFERENCES product_variants(id) ON DELETE RESTRICT,
  version INTEGER NOT NULL DEFAULT 1 CHECK (version >= 1),
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'inactive')),
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  updated_at TEXT NOT NULL CHECK (length(updated_at) >= 20),
  FOREIGN KEY (product_id, organization_id) REFERENCES products(id, organization_id) ON DELETE RESTRICT,
  UNIQUE (product_id, variant_id, version)
) STRICT;

CREATE UNIQUE INDEX idx_recipes_product_base_version
  ON recipes (product_id, version)
  WHERE variant_id IS NULL;

CREATE TABLE recipe_items (
  id TEXT PRIMARY KEY CHECK (length(id) >= 1),
  recipe_id TEXT NOT NULL REFERENCES recipes(id) ON DELETE RESTRICT,
  ingredient_id TEXT NOT NULL REFERENCES ingredients(id) ON DELETE RESTRICT,
  qty INTEGER NOT NULL CHECK (qty > 0 AND qty <= 9007199254740991),
  unit TEXT NOT NULL CHECK (length(unit) >= 1),
  created_at TEXT NOT NULL CHECK (length(created_at) >= 20),
  UNIQUE (recipe_id, ingredient_id)
) STRICT;

CREATE INDEX idx_products_org_status ON products (organization_id, status);
CREATE INDEX idx_product_variants_product ON product_variants (product_id, status);
CREATE INDEX idx_store_products_store ON store_products (store_id, is_available, is_sold_out);
CREATE INDEX idx_ingredients_org_status ON ingredients (organization_id, status);
CREATE INDEX idx_recipes_product_status ON recipes (product_id, status);
CREATE INDEX idx_recipe_items_ingredient ON recipe_items (ingredient_id);
