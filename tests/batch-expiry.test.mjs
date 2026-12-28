import test from 'node:test';
import assert from 'node:assert/strict';
import { acceptProcurementStock, inventoryView, hqLowStockSummary } from '../server/inventory.mjs';

test('批次保质期：签收生成批次号/生产日期/到期，临期提醒（模拟）', () => {
  const state = {};
  const now = new Date('2026-12-28T10:00:00+08:00');
  const order = { id: 'po1', number: 'PO261228-001', storeId: 'longxu' };
  assert.equal(acceptProcurementStock(state, order, [{ productId: 'rice-pho', acceptedQty: 1 }, { productId: 'pickles', acceptedQty: 2 }], now), true);
  // 幂等不重复生成批次
  assert.equal(acceptProcurementStock(state, order, [{ productId: 'rice-pho', acceptedQty: 1 }], now), false);
  const inv = inventoryView(state, 'longxu', now);
  assert.equal(inv.batches.length, 2);
  const rice = inv.batches.find(b => b.productId === 'rice-pho');
  assert.equal(rice.batchNo, 'PO261228-001-rice-pho-initial');
  assert.equal(rice.receiptStage, 'initial');
  assert.equal(rice.shelfLifeDays, 3);
  assert.equal(rice.expiringSoon, true);
  assert.equal(rice.simulated, true);
  const pickles = inv.batches.find(b => b.productId === 'pickles');
  assert.equal(pickles.shelfLifeDays, 30);
  assert.equal(pickles.expiringSoon, false);
  const later = inventoryView(state, 'longxu', new Date('2027-01-05T10:00:00+08:00'));
  assert.equal(later.batches.find(b => b.productId === 'rice-pho').expired, true);
  const hq = hqLowStockSummary(state, now);
  assert.ok(hq.expiringBatches.some(b => b.productId === 'rice-pho' && b.storeId === 'longxu'));
});
