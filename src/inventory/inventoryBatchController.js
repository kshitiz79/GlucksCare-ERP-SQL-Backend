// src/inventory/inventoryBatchController.js
const { Op } = require('sequelize');
const defaultDatabase = require('../config/database');
const defineInventoryBatch = require('./InventoryBatch');

const ensuredDatabases = new WeakSet();

const getModels = (req) => {
  const models = req.db || (req.app && req.app.get('models')) || defaultDatabase;
  const sequelize = req.tenantSequelize || req.tenantDb || (req.app && req.app.get('sequelize')) || defaultDatabase.sequelize;

  const resolved = { ...models };
  if (sequelize && !resolved.InventoryBatch) {
    resolved.InventoryBatch = defineInventoryBatch(sequelize);
  }
  return { models: resolved, sequelize };
};

const ensureInventoryBatchTable = async (sequelize) => {
  if (!sequelize || ensuredDatabases.has(sequelize)) return;

  await sequelize.query(`
    CREATE TABLE IF NOT EXISTS inventory_batches (
      id UUID PRIMARY KEY,
      inventory_item_id UUID NULL REFERENCES inventory_items(id) ON DELETE SET NULL ON UPDATE CASCADE,
      product_id UUID NULL REFERENCES products(id) ON DELETE SET NULL ON UPDATE CASCADE,
      item_name VARCHAR(255) NOT NULL,
      batch_no VARCHAR(100) NOT NULL,
      mfg_date DATE NULL,
      expiry_date DATE NOT NULL,
      quantity INTEGER NOT NULL DEFAULT 0,
      mrp NUMERIC(12, 2) NULL,
      purchase_rate NUMERIC(12, 2) NULL,
      last_sold_date DATE NULL,
      rack_location VARCHAR(100) NULL,
      notes TEXT NULL,
      is_active BOOLEAN NOT NULL DEFAULT TRUE,
      created_by UUID NULL,
      updated_by UUID NULL,
      created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
      updated_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
    );
  `);

  await sequelize.query('CREATE INDEX IF NOT EXISTS idx_inventory_batches_expiry_date ON inventory_batches (expiry_date);');
  await sequelize.query('CREATE INDEX IF NOT EXISTS idx_inventory_batches_item_id ON inventory_batches (inventory_item_id);');
  await sequelize.query('CREATE INDEX IF NOT EXISTS idx_inventory_batches_product_id ON inventory_batches (product_id);');
  await sequelize.query('CREATE INDEX IF NOT EXISTS idx_inventory_batches_batch_no ON inventory_batches (batch_no);');

  ensuredDatabases.add(sequelize);
};

const getTodayIST = () =>
  new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());

const diffDaysFrom = (targetDateStr, baseDateMs) => {
  if (!targetDateStr) return null;
  const normalized = String(targetDateStr).slice(0, 10);
  const ms = Date.parse(`${normalized}T00:00:00Z`);
  if (Number.isNaN(ms)) return null;
  return Math.floor((ms - baseDateMs) / 86400000);
};

const parseNullableNumber = (val) => {
  if (val === undefined || val === null || val === '') return null;
  const num = Number(val);
  return Number.isFinite(num) && num >= 0 ? num : null;
};

const parseNullableDate = (val) => {
  if (!val || String(val).trim() === '') return null;
  const str = String(val).slice(0, 10);
  return /^\d{4}-\d{2}-\d{2}$/.test(str) ? str : null;
};

// GET /api/inventory/stock-risk
exports.getStockRiskSummary = async (req, res) => {
  try {
    const { models, sequelize } = getModels(req);
    await ensureInventoryBatchTable(sequelize);

    const { InventoryBatch, InventoryItem } = models;
    const nearExpiryDays = Math.max(7, Math.min(365, parseInt(req.query.near_expiry_days, 10) || 90));
    const deadStockDays = Math.max(15, Math.min(730, parseInt(req.query.dead_stock_days, 10) || 90));

    const todayStr = getTodayIST();
    const todayMs = Date.parse(`${todayStr}T00:00:00Z`);

    const [batches, inventoryItems] = await Promise.all([
      InventoryBatch.findAll({
        where: { is_active: true },
        order: [['expiry_date', 'ASC'], ['item_name', 'ASC']],
        raw: true
      }),
      InventoryItem
        ? InventoryItem.findAll({
            where: { is_active: true },
            attributes: ['id', 'name', 'total_stock'],
            raw: true
          }).catch(() => [])
        : Promise.resolve([])
    ]);

    const batchedItemIds = new Set();
    const summary = {
      total_batches: batches.length,
      in_stock_batches: 0,
      total_units: 0,
      expired_count: 0,
      expired_units: 0,
      expired_value: 0,
      expiring_30_count: 0,
      expiring_30_units: 0,
      expiring_30_value: 0,
      expiring_90_count: 0,
      expiring_90_units: 0,
      expiring_90_value: 0,
      dead_stock_count: 0,
      dead_stock_units: 0,
      dead_stock_value: 0,
      healthy_count: 0,
      healthy_units: 0,
      total_risk_value: 0,
      total_inventory_items: inventoryItems.length,
      unbatched_items_count: 0
    };

    const enrichedBatches = batches.map((b) => {
      if (b.inventory_item_id) batchedItemIds.add(String(b.inventory_item_id));
      const qty = Math.max(0, parseInt(b.quantity, 10) || 0);
      const unitRate = b.purchase_rate !== null && b.purchase_rate !== undefined
        ? Number(b.purchase_rate)
        : b.mrp !== null && b.mrp !== undefined
          ? Number(b.mrp)
          : 0;
      const stockValue = parseFloat((qty * unitRate).toFixed(2));
      const daysToExpiry = diffDaysFrom(b.expiry_date, todayMs);

      const movementRefDate = b.last_sold_date || b.mfg_date || (b.created_at ? String(b.created_at).slice(0, 10) : null);
      const daysSinceMovement = movementRefDate ? Math.max(0, -diffDaysFrom(movementRefDate, todayMs)) : 0;
      const movementBasis = b.last_sold_date ? 'last_sold_date' : b.mfg_date ? 'mfg_date' : 'created_at';

      let riskCategory = 'healthy';
      let isDeadStock = false;

      if (qty > 0) {
        summary.in_stock_batches += 1;
        summary.total_units += qty;

        isDeadStock = daysSinceMovement >= deadStockDays;

        if (daysToExpiry !== null && daysToExpiry < 0) {
          riskCategory = 'expired';
          summary.expired_count += 1;
          summary.expired_units += qty;
          summary.expired_value += stockValue;
        } else if (daysToExpiry !== null && daysToExpiry <= 30) {
          riskCategory = 'expiring_30';
          summary.expiring_30_count += 1;
          summary.expiring_30_units += qty;
          summary.expiring_30_value += stockValue;
        } else if (daysToExpiry !== null && daysToExpiry <= nearExpiryDays) {
          riskCategory = 'expiring_90';
          summary.expiring_90_count += 1;
          summary.expiring_90_units += qty;
          summary.expiring_90_value += stockValue;
        } else if (isDeadStock) {
          riskCategory = 'dead_stock';
        } else {
          summary.healthy_count += 1;
          summary.healthy_units += qty;
        }

        if (isDeadStock) {
          summary.dead_stock_count += 1;
          summary.dead_stock_units += qty;
          summary.dead_stock_value += stockValue;
        }

        if (riskCategory !== 'healthy') {
          summary.total_risk_value += stockValue;
        }
      } else {
        riskCategory = 'out_of_stock';
      }

      return {
        ...b,
        quantity: qty,
        mrp: b.mrp !== null && b.mrp !== undefined ? Number(b.mrp) : null,
        purchase_rate: b.purchase_rate !== null && b.purchase_rate !== undefined ? Number(b.purchase_rate) : null,
        unit_rate: unitRate,
        stock_value: stockValue,
        days_to_expiry: daysToExpiry,
        days_since_movement: daysSinceMovement,
        movement_basis: movementBasis,
        is_dead_stock: isDeadStock && qty > 0,
        risk_category: riskCategory
      };
    });

    summary.unbatched_items_count = inventoryItems.filter(
      (item) => (parseInt(item.total_stock, 10) || 0) > 0 && !batchedItemIds.has(String(item.id))
    ).length;

    ['expired_value', 'expiring_30_value', 'expiring_90_value', 'dead_stock_value', 'total_risk_value'].forEach((k) => {
      summary[k] = parseFloat(summary[k].toFixed(2));
    });

    return res.json({
      success: true,
      as_of_date: todayStr,
      thresholds: {
        near_expiry_days: nearExpiryDays,
        dead_stock_days: deadStockDays
      },
      summary,
      batches: enrichedBatches
    });
  } catch (error) {
    console.error('Error computing stock risk summary:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// GET /api/inventory/batches
exports.getInventoryBatches = async (req, res) => {
  try {
    const { models, sequelize } = getModels(req);
    await ensureInventoryBatchTable(sequelize);
    const { InventoryBatch } = models;

    const where = { is_active: true };
    if (req.query.inventory_item_id) {
      where.inventory_item_id = req.query.inventory_item_id;
    }
    if (req.query.search && req.query.search.trim()) {
      const pattern = `%${req.query.search.trim()}%`;
      where[Op.or] = [
        { item_name: { [Op.iLike]: pattern } },
        { batch_no: { [Op.iLike]: pattern } },
        { rack_location: { [Op.iLike]: pattern } }
      ];
    }

    const batches = await InventoryBatch.findAll({
      where,
      order: [['expiry_date', 'ASC'], ['created_at', 'DESC']]
    });

    return res.json({ success: true, data: batches });
  } catch (error) {
    console.error('Error listing inventory batches:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// POST /api/inventory/batches
exports.createInventoryBatch = async (req, res) => {
  try {
    const { models, sequelize } = getModels(req);
    await ensureInventoryBatchTable(sequelize);
    const { InventoryBatch, InventoryItem, Product } = models;

    const {
      inventory_item_id,
      product_id,
      item_name,
      batch_no,
      mfg_date,
      expiry_date,
      quantity,
      mrp,
      purchase_rate,
      last_sold_date,
      rack_location,
      notes
    } = req.body;

    const normalizedBatchNo = String(batch_no || '').trim();
    const normalizedExpiry = parseNullableDate(expiry_date);
    const qty = Number.parseInt(quantity, 10);

    if (!normalizedBatchNo) {
      return res.status(400).json({ success: false, message: 'Batch number is required' });
    }
    if (!normalizedExpiry) {
      return res.status(400).json({ success: false, message: 'Valid expiry date (YYYY-MM-DD) is required' });
    }
    if (!Number.isInteger(qty) || qty < 0) {
      return res.status(400).json({ success: false, message: 'Quantity must be a non-negative integer' });
    }

    let resolvedName = String(item_name || '').trim();
    let resolvedProductId = product_id || null;
    let resolvedItemId = inventory_item_id || null;

    if (resolvedItemId && InventoryItem) {
      const invItem = await InventoryItem.findByPk(resolvedItemId);
      if (invItem) {
        if (!resolvedName) resolvedName = invItem.name;
        if (!resolvedProductId && invItem.product_id) resolvedProductId = invItem.product_id;
      } else {
        resolvedItemId = null;
      }
    }

    if (!resolvedName && resolvedProductId && Product) {
      const product = await Product.findByPk(resolvedProductId);
      if (product) resolvedName = product.name;
    }

    if (!resolvedName) {
      return res.status(400).json({ success: false, message: 'Medicine / item name is required' });
    }

    const batch = await InventoryBatch.create({
      inventory_item_id: resolvedItemId,
      product_id: resolvedProductId,
      item_name: resolvedName,
      batch_no: normalizedBatchNo,
      mfg_date: parseNullableDate(mfg_date),
      expiry_date: normalizedExpiry,
      quantity: qty,
      mrp: parseNullableNumber(mrp),
      purchase_rate: parseNullableNumber(purchase_rate),
      last_sold_date: parseNullableDate(last_sold_date),
      rack_location: rack_location ? String(rack_location).trim() : null,
      notes: notes ? String(notes).trim() : null,
      created_by: req.user?.id || null,
      updated_by: req.user?.id || null
    });

    return res.status(201).json({ success: true, data: batch });
  } catch (error) {
    console.error('Error creating inventory batch:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// PUT /api/inventory/batches/:id
exports.updateInventoryBatch = async (req, res) => {
  try {
    const { models, sequelize } = getModels(req);
    await ensureInventoryBatchTable(sequelize);
    const { InventoryBatch } = models;

    const batch = await InventoryBatch.findByPk(req.params.id);
    if (!batch || !batch.is_active) {
      return res.status(404).json({ success: false, message: 'Batch not found' });
    }

    const {
      item_name,
      batch_no,
      mfg_date,
      expiry_date,
      quantity,
      mrp,
      purchase_rate,
      last_sold_date,
      rack_location,
      notes
    } = req.body;

    if (item_name !== undefined && String(item_name).trim()) {
      batch.item_name = String(item_name).trim();
    }
    if (batch_no !== undefined && String(batch_no).trim()) {
      batch.batch_no = String(batch_no).trim();
    }
    if (mfg_date !== undefined) {
      batch.mfg_date = parseNullableDate(mfg_date);
    }
    if (expiry_date !== undefined) {
      const parsedExp = parseNullableDate(expiry_date);
      if (!parsedExp) {
        return res.status(400).json({ success: false, message: 'Valid expiry date (YYYY-MM-DD) is required' });
      }
      batch.expiry_date = parsedExp;
    }
    if (quantity !== undefined) {
      const qty = Number.parseInt(quantity, 10);
      if (!Number.isInteger(qty) || qty < 0) {
        return res.status(400).json({ success: false, message: 'Quantity must be a non-negative integer' });
      }
      batch.quantity = qty;
    }
    if (mrp !== undefined) batch.mrp = parseNullableNumber(mrp);
    if (purchase_rate !== undefined) batch.purchase_rate = parseNullableNumber(purchase_rate);
    if (last_sold_date !== undefined) batch.last_sold_date = parseNullableDate(last_sold_date);
    if (rack_location !== undefined) batch.rack_location = rack_location ? String(rack_location).trim() : null;
    if (notes !== undefined) batch.notes = notes ? String(notes).trim() : null;
    batch.updated_by = req.user?.id || null;

    await batch.save();
    return res.json({ success: true, data: batch });
  } catch (error) {
    console.error('Error updating inventory batch:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// DELETE /api/inventory/batches/:id
exports.deleteInventoryBatch = async (req, res) => {
  try {
    const { models, sequelize } = getModels(req);
    await ensureInventoryBatchTable(sequelize);
    const { InventoryBatch } = models;

    const batch = await InventoryBatch.findByPk(req.params.id);
    if (!batch || !batch.is_active) {
      return res.status(404).json({ success: false, message: 'Batch not found' });
    }

    batch.is_active = false;
    batch.updated_by = req.user?.id || null;
    await batch.save();

    return res.json({ success: true, message: 'Batch removed successfully' });
  } catch (error) {
    console.error('Error deleting inventory batch:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};
