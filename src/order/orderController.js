// src/order/orderController.js
const { Op } = require('sequelize');
const defaultDb = require('../config/database');
const { ensureOrderTables } = require('../config/ensureSyncSchema');
const { isMsrRole } = require('../constants/roles');

const getModels = (req) => req.db || (req.app && req.app.get('models')) || defaultDb;
const getSequelize = (req) => req.tenantSequelize || (req.app && req.app.get('sequelize')) || defaultDb.sequelize;

const ALLOWED_STATUSES = ['pending', 'approved', 'dispatched', 'delivered', 'cancelled'];
const ALLOWED_PARTY_TYPES = ['none', 'doctor', 'chemist', 'stockist'];

const isFullAccessUser = (user) => {
  if (!user || !user.role) return false;
  const r = String(user.role).trim().toLowerCase();
  return [
    'super admin', 'superadmin', 'super_admin',
    'admin', 'administrator',
    'opps team', 'opps_team',
    'accounts', 'logistics',
    'national head', 'state head', 'zonal manager', 'area manager', 'manager'
  ].includes(r) || r.includes('admin');
};

const isAdminLevelUser = (user) => {
  if (!user || !user.role) return false;
  const r = String(user.role).trim().toLowerCase();
  return [
    'super admin', 'superadmin', 'super_admin',
    'admin', 'administrator',
    'opps team', 'opps_team',
    'accounts', 'logistics'
  ].includes(r) || r.includes('admin');
};

const generateOrderNumber = async (Order) => {
  const now = new Date();
  const ymd = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(now.getDate()).padStart(2, '0')}`;
  const prefix = `ORD-${ymd}-`;
  const countToday = await Order.count({
    where: {
      order_number: { [Op.like]: `${prefix}%` }
    }
  });
  const randSuffix = Math.floor(100 + Math.random() * 900);
  const seq = String(countToday + 1).padStart(3, '0');
  return `${prefix}${seq}${randSuffix}`;
};

// Resolve party details if party_type is doctor/chemist/stockist and party_id is provided
const resolvePartyInfo = async (models, partyType, partyId, fallbackName) => {
  const cleanType = ALLOWED_PARTY_TYPES.includes(String(partyType || 'none').toLowerCase())
    ? String(partyType || 'none').toLowerCase()
    : 'none';

  if (cleanType === 'none' || !partyId) {
    return {
      party_type: cleanType,
      party_id: null,
      party_name: fallbackName ? String(fallbackName).trim() : null
    };
  }

  let foundName = fallbackName || null;
  try {
    if (cleanType === 'doctor' && models.Doctor) {
      const doc = await models.Doctor.findByPk(partyId, { attributes: ['id', 'name', 'clinic_name'] });
      if (doc) foundName = doc.name || doc.clinic_name || foundName;
    } else if (cleanType === 'chemist' && models.Chemist) {
      const chem = await models.Chemist.findByPk(partyId, { attributes: ['id', 'firm_name', 'contact_person_name'] });
      if (chem) foundName = chem.firm_name || chem.contact_person_name || foundName;
    } else if (cleanType === 'stockist' && models.Stockist) {
      const stock = await models.Stockist.findByPk(partyId, { attributes: ['id', 'firm_name', 'registered_business_name'] });
      if (stock) foundName = stock.firm_name || stock.registered_business_name || foundName;
    }
  } catch (err) {
    console.warn('resolvePartyInfo warning:', err.message);
  }

  return {
    party_type: cleanType,
    party_id: partyId,
    party_name: foundName ? String(foundName).trim() : null
  };
};

// GET /api/orders
const getAllOrders = async (req, res) => {
  try {
    const models = getModels(req);
    const sequelize = getSequelize(req);
    await ensureOrderTables(sequelize, models);
    const { Order, OrderItem, User, Product, Salt, Unit, PackSize } = models;
    const { status, partyType, userId, startDate, endDate, search } = req.query;

    const whereClause = {};

    // Regular field MRs see only their own orders; Admin-level users see all (or filtered by userId)
    if (!isFullAccessUser(req.user) || isMsrRole(req.user?.role)) {
      whereClause.user_id = req.user.id;
    } else if (userId && userId !== 'all') {
      whereClause.user_id = userId;
    }

    if (status && status !== 'all') {
      whereClause.status = status.toLowerCase();
    }

    if (partyType && partyType !== 'all') {
      whereClause.party_type = partyType.toLowerCase();
    }

    if (startDate && endDate) {
      whereClause.order_date = { [Op.between]: [startDate, endDate] };
    } else if (startDate) {
      whereClause.order_date = { [Op.gte]: startDate };
    } else if (endDate) {
      whereClause.order_date = { [Op.lte]: endDate };
    }

    if (search && search.trim()) {
      const term = `%${search.trim()}%`;
      whereClause[Op.or] = [
        { order_number: { [Op.iLike]: term } },
        { party_name: { [Op.iLike]: term } },
        { user_name: { [Op.iLike]: term } },
        { remarks: { [Op.iLike]: term } }
      ];
    }

    const itemInclude = {
      model: OrderItem,
      as: 'items',
      include: Product ? [{
        model: Product,
        as: 'product',
        attributes: ['id', 'name', 'image', 'dosage'],
        include: [
          ...(Salt ? [{ model: Salt, as: 'saltMaster', attributes: ['id', 'name'] }] : []),
          ...(Unit ? [{ model: Unit, as: 'unitMaster', attributes: ['id', 'name'] }] : []),
          ...(PackSize ? [{ model: PackSize, as: 'packSizeMaster', attributes: ['id', 'name'] }] : [])
        ],
        required: false
      }] : []
    };

    const includes = [itemInclude];
    if (User) {
      includes.push({
        model: User,
        as: 'user',
        attributes: ['id', 'name', 'email', 'role', 'employee_code'],
        required: false
      });
    }

    const orders = await Order.findAll({
      where: whereClause,
      include: includes,
      order: [['created_at', 'DESC']]
    });

    res.json({
      success: true,
      count: orders.length,
      data: orders
    });
  } catch (error) {
    console.error('Error in getAllOrders:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET /api/orders/:id
const getOrderById = async (req, res) => {
  try {
    const models = getModels(req);
    const sequelize = getSequelize(req);
    await ensureOrderTables(sequelize, models);
    const { Order, OrderItem, User, Product } = models;

    const order = await Order.findByPk(req.params.id, {
      include: [
        {
          model: OrderItem,
          as: 'items',
          include: Product ? [{ model: Product, as: 'product', attributes: ['id', 'name', 'image', 'dosage'], required: false }] : []
        },
        ...(User ? [{ model: User, as: 'user', attributes: ['id', 'name', 'email', 'role', 'employee_code'], required: false }] : [])
      ]
    });

    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    if (!isFullAccessUser(req.user) && String(order.user_id) !== String(req.user.id)) {
      return res.status(403).json({ success: false, message: 'Access denied' });
    }

    res.json({ success: true, data: order });
  } catch (error) {
    console.error('Error in getOrderById:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// POST /api/orders
const createOrder = async (req, res) => {
  const models = getModels(req);
  const sequelize = getSequelize(req);
  try {
    await ensureOrderTables(sequelize, models);
  } catch (schemaErr) {
    return res.status(500).json({ success: false, message: schemaErr.message });
  }
  const t = await sequelize.transaction();

  try {
    const { Order, OrderItem, Product, Salt, Unit, PackSize, User } = models;
    const orderDate = req.body.orderDate ?? req.body.order_date;
    const userId = req.body.userId ?? req.body.user_id;
    const partyType = req.body.partyType ?? req.body.party_type ?? 'none';
    const partyId = req.body.partyId ?? req.body.party_id ?? null;
    const partyName = req.body.partyName ?? req.body.party_name ?? '';
    const remarks = req.body.remarks ?? '';
    const items = req.body.items ?? [];

    if (!Array.isArray(items) || items.length === 0) {
      await t.rollback();
      return res.status(400).json({ success: false, message: 'Please select at least one product for the order.' });
    }

    const targetUserId = (isAdminLevelUser(req.user) && userId) ? userId : req.user.id;
    let targetUserName = req.user.name || '';
    if (User && targetUserId) {
      const targetUser = await User.findByPk(targetUserId, { attributes: ['id', 'name'], transaction: t });
      if (targetUser) targetUserName = targetUser.name;
    }

    // Fetch selected products to snapshot accurate names/salts/units/packs
    const productIds = [...new Set(items.map(i => i.productId || i.product_id).filter(Boolean))];
    if (productIds.length === 0) {
      await t.rollback();
      return res.status(400).json({ success: false, message: 'Valid products are required.' });
    }

    const dbProducts = await Product.findAll({
      where: { id: { [Op.in]: productIds } },
      include: [
        ...(Salt ? [{ model: Salt, as: 'saltMaster', attributes: ['id', 'name'] }] : []),
        ...(Unit ? [{ model: Unit, as: 'unitMaster', attributes: ['id', 'name'] }] : []),
        ...(PackSize ? [{ model: PackSize, as: 'packSizeMaster', attributes: ['id', 'name'] }] : [])
      ],
      transaction: t
    });
    const productMap = {};
    dbProducts.forEach(p => { productMap[String(p.id)] = p; });

    let totalItems = 0;
    let totalQuantity = 0;
    let totalAmount = 0;
    const preparedItems = [];

    for (const rawItem of items) {
      const pid = rawItem.productId || rawItem.product_id;
      const qty = parseInt(rawItem.quantity ?? rawItem.qty ?? 0, 10);
      const freeQty = parseInt(rawItem.freeQuantity ?? rawItem.free_quantity ?? 0, 10) || 0;
      const rate = parseFloat(rawItem.rate ?? 0) || 0;
      const discPct = parseFloat(rawItem.discountPercent ?? rawItem.discount_percent ?? 0) || 0;

      if (!pid || qty <= 0) continue;

      const prod = productMap[String(pid)];
      if (!prod) {
        await t.rollback();
        return res.status(400).json({ success: false, message: `Selected product (${pid}) was not found.` });
      }

      const gross = qty * rate;
      const lineTotal = Number((gross - (gross * discPct) / 100).toFixed(2));

      totalItems += 1;
      totalQuantity += qty + freeQty;
      totalAmount += lineTotal;

      preparedItems.push({
        product_id: prod.id,
        product_name: prod.name,
        salt_name: prod.saltMaster?.name || prod.salt || null,
        pack_size: prod.packSizeMaster?.name || null,
        unit_name: prod.unitMaster?.name || null,
        quantity: qty,
        free_quantity: freeQty,
        rate,
        discount_percent: discPct,
        line_total: lineTotal,
        notes: rawItem.notes ? String(rawItem.notes).trim() : null
      });
    }

    if (preparedItems.length === 0) {
      await t.rollback();
      return res.status(400).json({ success: false, message: 'At least one item with quantity > 0 is required.' });
    }

    const partyInfo = await resolvePartyInfo(models, partyType, partyId, partyName);
    const orderNumber = await generateOrderNumber(Order);

    const order = await Order.create({
      order_number: orderNumber,
      order_date: orderDate || new Date().toISOString().split('T')[0],
      user_id: targetUserId,
      user_name: targetUserName,
      party_type: partyInfo.party_type,
      party_id: partyInfo.party_id,
      party_name: partyInfo.party_name,
      total_items: totalItems,
      total_quantity: totalQuantity,
      total_amount: Number(totalAmount.toFixed(2)),
      status: 'pending',
      remarks: remarks ? String(remarks).trim() : null,
      created_by: req.user.id,
      updated_by: req.user.id
    }, { transaction: t });

    await OrderItem.bulkCreate(
      preparedItems.map(item => ({ ...item, order_id: order.id })),
      { transaction: t }
    );

    await t.commit();

    const fullOrder = await Order.findByPk(order.id, {
      include: [
        { model: OrderItem, as: 'items' },
        ...(User ? [{ model: User, as: 'user', attributes: ['id', 'name', 'email', 'role', 'employee_code'], required: false }] : [])
      ]
    });

    res.status(201).json({
      success: true,
      message: 'Order created successfully!',
      data: fullOrder
    });
  } catch (error) {
    await t.rollback();
    console.error('Error in createOrder:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// PUT /api/orders/:id
const updateOrder = async (req, res) => {
  const models = getModels(req);
  const sequelize = getSequelize(req);
  try {
    await ensureOrderTables(sequelize, models);
  } catch (schemaErr) {
    return res.status(500).json({ success: false, message: schemaErr.message });
  }
  const t = await sequelize.transaction();

  try {
    const { Order, OrderItem, Product, Salt, Unit, PackSize, User } = models;
    const order = await Order.findByPk(req.params.id, { transaction: t });

    if (!order) {
      await t.rollback();
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const isAdmin = isAdminLevelUser(req.user);
    if (!isAdmin) {
      if (String(order.user_id) !== String(req.user.id)) {
        await t.rollback();
        return res.status(403).json({ success: false, message: 'Access denied' });
      }
      if (order.status !== 'pending') {
        await t.rollback();
        return res.status(400).json({ success: false, message: 'Only pending orders can be edited.' });
      }
    }

    const orderDate = req.body.orderDate !== undefined ? req.body.orderDate : req.body.order_date;
    const partyType = req.body.partyType !== undefined ? req.body.partyType : req.body.party_type;
    const partyId = req.body.partyId !== undefined ? req.body.partyId : req.body.party_id;
    const partyName = req.body.partyName !== undefined ? req.body.partyName : req.body.party_name;
    const { remarks, items } = req.body;

    const updates = { updated_by: req.user.id };
    if (orderDate !== undefined) updates.order_date = orderDate;
    if (remarks !== undefined) updates.remarks = remarks ? String(remarks).trim() : null;

    if (partyType !== undefined || partyId !== undefined || partyName !== undefined) {
      const partyInfo = await resolvePartyInfo(
        models,
        partyType !== undefined ? partyType : order.party_type,
        partyId !== undefined ? partyId : order.party_id,
        partyName !== undefined ? partyName : order.party_name
      );
      updates.party_type = partyInfo.party_type;
      updates.party_id = partyInfo.party_id;
      updates.party_name = partyInfo.party_name;
    }

    if (Array.isArray(items)) {
      const productIds = [...new Set(items.map(i => i.productId || i.product_id).filter(Boolean))];
      if (productIds.length === 0) {
        await t.rollback();
        return res.status(400).json({ success: false, message: 'Order must contain at least one valid product.' });
      }

      const dbProducts = await Product.findAll({
        where: { id: { [Op.in]: productIds } },
        include: [
          ...(Salt ? [{ model: Salt, as: 'saltMaster', attributes: ['id', 'name'] }] : []),
          ...(Unit ? [{ model: Unit, as: 'unitMaster', attributes: ['id', 'name'] }] : []),
          ...(PackSize ? [{ model: PackSize, as: 'packSizeMaster', attributes: ['id', 'name'] }] : [])
        ],
        transaction: t
      });
      const productMap = {};
      dbProducts.forEach(p => { productMap[String(p.id)] = p; });

      let totalItems = 0;
      let totalQuantity = 0;
      let totalAmount = 0;
      const preparedItems = [];

      for (const rawItem of items) {
        const pid = rawItem.productId || rawItem.product_id;
        const qty = parseInt(rawItem.quantity ?? rawItem.qty ?? 0, 10);
        const freeQty = parseInt(rawItem.freeQuantity ?? rawItem.free_quantity ?? 0, 10) || 0;
        const rate = parseFloat(rawItem.rate ?? 0) || 0;
        const discPct = parseFloat(rawItem.discountPercent ?? rawItem.discount_percent ?? 0) || 0;

        if (!pid || qty <= 0) continue;
        const prod = productMap[String(pid)];
        if (!prod) continue;

        const gross = qty * rate;
        const lineTotal = Number((gross - (gross * discPct) / 100).toFixed(2));
        totalItems += 1;
        totalQuantity += qty + freeQty;
        totalAmount += lineTotal;

        preparedItems.push({
          order_id: order.id,
          product_id: prod.id,
          product_name: prod.name,
          salt_name: prod.saltMaster?.name || prod.salt || null,
          pack_size: prod.packSizeMaster?.name || null,
          unit_name: prod.unitMaster?.name || null,
          quantity: qty,
          free_quantity: freeQty,
          rate,
          discount_percent: discPct,
          line_total: lineTotal,
          notes: rawItem.notes ? String(rawItem.notes).trim() : null
        });
      }

      if (preparedItems.length === 0) {
        await t.rollback();
        return res.status(400).json({ success: false, message: 'At least one item with quantity > 0 is required.' });
      }

      await OrderItem.destroy({ where: { order_id: order.id }, transaction: t });
      await OrderItem.bulkCreate(preparedItems, { transaction: t });

      updates.total_items = totalItems;
      updates.total_quantity = totalQuantity;
      updates.total_amount = Number(totalAmount.toFixed(2));
    }

    await order.update(updates, { transaction: t });
    await t.commit();

    const updatedOrder = await Order.findByPk(order.id, {
      include: [
        { model: OrderItem, as: 'items' },
        ...(User ? [{ model: User, as: 'user', attributes: ['id', 'name', 'email', 'role', 'employee_code'], required: false }] : [])
      ]
    });

    res.json({ success: true, message: 'Order updated successfully!', data: updatedOrder });
  } catch (error) {
    await t.rollback();
    console.error('Error in updateOrder:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// PUT /api/orders/:id/status
const updateOrderStatus = async (req, res) => {
  try {
    const models = getModels(req);
    const sequelize = getSequelize(req);
    await ensureOrderTables(sequelize, models);
    const { Order } = models;
    const { status, remarks } = req.body;

    const cleanStatus = String(status || '').toLowerCase();
    if (!ALLOWED_STATUSES.includes(cleanStatus)) {
      return res.status(400).json({ success: false, message: 'Invalid order status.' });
    }

    const order = await Order.findByPk(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const isAdmin = isAdminLevelUser(req.user);
    if (!isAdmin) {
      // MRs can only cancel their own pending orders
      if (String(order.user_id) !== String(req.user.id) || cleanStatus !== 'cancelled' || order.status !== 'pending') {
        return res.status(403).json({ success: false, message: 'Only Admins can update order status.' });
      }
    }

    const updates = {
      status: cleanStatus,
      updated_by: req.user.id
    };
    if (remarks !== undefined) {
      updates.remarks = remarks ? String(remarks).trim() : order.remarks;
    }

    await order.update(updates);
    res.json({ success: true, message: `Order marked as ${cleanStatus}`, data: order });
  } catch (error) {
    console.error('Error in updateOrderStatus:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// DELETE /api/orders/:id
const deleteOrder = async (req, res) => {
  try {
    const models = getModels(req);
    const sequelize = getSequelize(req);
    await ensureOrderTables(sequelize, models);
    const { Order, OrderItem } = models;

    const order = await Order.findByPk(req.params.id);
    if (!order) {
      return res.status(404).json({ success: false, message: 'Order not found' });
    }

    const isAdmin = isAdminLevelUser(req.user);
    if (!isAdmin) {
      if (String(order.user_id) !== String(req.user.id)) {
        return res.status(403).json({ success: false, message: 'Access denied' });
      }
      if (order.status !== 'pending') {
        return res.status(400).json({ success: false, message: 'Only pending orders can be deleted.' });
      }
    }

    await OrderItem.destroy({ where: { order_id: order.id } });
    await order.destroy();

    res.json({ success: true, message: 'Order deleted successfully!' });
  } catch (error) {
    console.error('Error in deleteOrder:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = {
  getAllOrders,
  getOrderById,
  createOrder,
  updateOrder,
  updateOrderStatus,
  deleteOrder
};
