const defaultDb = require('../config/database');
const { Op } = require('sequelize');

const getModels = (req) => req?.db || (req?.app && req?.app.get('models')) || defaultDb;
const getSequelize = (req) => req?.tenantSequelize || (req?.app && req?.app.get('sequelize')) || defaultDb.sequelize;

const isTargetAdmin = (req) => ['Admin', 'Super Admin'].includes(req.user?.role);

const normalizeSecondaryItems = async (items, models, transaction) => {
  if (!Array.isArray(items) || items.length === 0) {
    throw new Error('Add at least one product to the secondary target');
  }

  const productIds = items.map(item => item?.productId).filter(Boolean);
  if (productIds.length !== items.length || new Set(productIds).size !== productIds.length) {
    throw new Error('Each secondary target product must be selected only once');
  }

  const products = await models.Product.findAll({
    where: { id: productIds },
    attributes: ['id', 'name'],
    transaction
  });
  const productsById = new Map(products.map(product => [product.id, product]));

  if (productsById.size !== productIds.length) {
    throw new Error('One or more selected products no longer exist');
  }

  return items.map(item => {
    const quantity = Number(item.quantity);
    const targetAmount = Number(item.targetAmount);
    if (!Number.isFinite(quantity) || quantity <= 0 || !Number.isFinite(targetAmount) || targetAmount <= 0) {
      throw new Error('Every product needs a quantity and target amount greater than zero');
    }
    const product = productsById.get(item.productId);
    return {
      productId: product.id,
      productName: product.name,
      quantity,
      targetAmount
    };
  });
};

/** GET product-wise secondary targets. */
const getSecondarySalesTargets = async (req, res) => {
  try {
    const models = getModels(req);
    const { targetMonth, targetYear = new Date().getFullYear(), userId, search } = req.query;
    const where = {};
    if (targetMonth) where.target_month = parseInt(targetMonth, 10);
    if (targetYear) where.target_year = parseInt(targetYear, 10);
    if (userId) where.user_id = userId;

    const records = await models.SecondarySalesTarget.findAll({
      where,
      include: [{
        model: models.User,
        as: 'secondarySalesTargetUser',
        attributes: ['id', 'name', 'employee_code', 'role']
      }],
      order: [['target_year', 'DESC'], ['target_month', 'DESC'], ['created_at', 'DESC']]
    });

    const normalizedSearch = String(search || '').trim().toLowerCase();
    const data = records.map(record => {
      const row = record.toJSON();
      return {
        id: row.id,
        userId: row.user_id,
        user: row.secondarySalesTargetUser ? {
          id: row.secondarySalesTargetUser.id,
          name: row.secondarySalesTargetUser.name,
          employeeCode: row.secondarySalesTargetUser.employee_code,
          role: row.secondarySalesTargetUser.role
        } : null,
        targetMonth: row.target_month,
        targetYear: row.target_year,
        completionDeadline: row.completion_deadline,
        items: row.items || [],
        totalQuantity: Number(row.total_quantity || 0),
        targetAmount: Number(row.target_amount || 0),
        notes: row.notes || ''
      };
    }).filter(row => !normalizedSearch || [
      row.user?.name,
      row.user?.employeeCode,
      row.user?.role,
      ...row.items.map(item => item.productName)
    ].some(value => String(value || '').toLowerCase().includes(normalizedSearch)));

    res.json({ success: true, data });
  } catch (error) {
    console.error('Get secondary sales targets error:', error);
    res.status(500).json({ success: false, message: error.message || 'Unable to load secondary targets' });
  }
};

/** GET product-wise secondary targets for the currently logged-in user only. */
const getMySecondarySalesTargets = async (req, res) => {
  try {
    const models = getModels(req);
    const { targetMonth, targetYear = new Date().getFullYear() } = req.query;
    const where = { user_id: req.user.id };
    if (targetMonth) where.target_month = parseInt(targetMonth, 10);
    if (targetYear) where.target_year = parseInt(targetYear, 10);

    const records = await models.SecondarySalesTarget.findAll({
      where,
      attributes: ['id', 'target_month', 'target_year', 'completion_deadline', 'items', 'total_quantity', 'target_amount', 'notes', 'created_at'],
      order: [['target_year', 'DESC'], ['target_month', 'DESC']]
    });

    res.json({
      success: true,
      data: records.map(record => {
        const row = record.toJSON();
        return {
          id: row.id,
          targetMonth: row.target_month,
          targetYear: row.target_year,
          completionDeadline: row.completion_deadline,
          items: row.items || [],
          totalQuantity: Number(row.total_quantity || 0),
          targetAmount: Number(row.target_amount || 0),
          notes: row.notes || '',
          createdAt: row.created_at
        };
      })
    });
  } catch (error) {
    console.error('Get my secondary sales targets error:', error);
    res.status(500).json({ success: false, message: error.message || 'Unable to load your secondary targets' });
  }
};

/** Create (or replace the same user's same-period) product-wise secondary target. */
const createSecondarySalesTarget = async (req, res) => {
  const sequelize = getSequelize(req);
  const models = getModels(req);
  const transaction = await sequelize.transaction();
  try {
    if (!isTargetAdmin(req)) {
      await transaction.rollback();
      return res.status(403).json({ success: false, message: 'Access denied. Only Admin can assign secondary targets' });
    }
    const { userId, targetMonth, targetYear, completionDeadline, items, notes } = req.body;
    const month = Number(targetMonth);
    const year = Number(targetYear);
    if (!userId || !Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2020 || !completionDeadline) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'User, month, year and deadline are required' });
    }
    const user = await models.User.findByPk(userId, { transaction });
    if (!user) {
      await transaction.rollback();
      return res.status(400).json({ success: false, message: 'Selected user does not exist' });
    }
    const normalizedItems = await normalizeSecondaryItems(items, models, transaction);
    const totalQuantity = normalizedItems.reduce((sum, item) => sum + item.quantity, 0);
    const targetAmount = normalizedItems.reduce((sum, item) => sum + item.targetAmount, 0);
    const existing = await models.SecondarySalesTarget.findOne({
      where: { user_id: userId, target_month: month, target_year: year },
      transaction
    });
    const values = {
      completion_deadline: new Date(completionDeadline), items: normalizedItems,
      total_quantity: totalQuantity, target_amount: targetAmount, notes: notes || '', updated_by: req.user.id
    };
    let target;
    if (existing) {
      await existing.update(values, { transaction });
      target = existing;
    } else {
      target = await models.SecondarySalesTarget.create({
        user_id: userId, target_month: month, target_year: year, created_by: req.user.id, ...values
      }, { transaction });
    }
    await transaction.commit();
    res.status(existing ? 200 : 201).json({ success: true, message: existing ? 'Secondary target updated successfully' : 'Secondary target assigned successfully', data: target });
  } catch (error) {
    await transaction.rollback();
    console.error('Create secondary sales target error:', error);
    res.status(400).json({ success: false, message: error.message || 'Unable to save secondary target' });
  }
};

/** Edit a selected product-wise secondary target. */
const updateSecondarySalesTarget = async (req, res) => {
  const sequelize = getSequelize(req);
  const models = getModels(req);
  const transaction = await sequelize.transaction();
  try {
    if (!isTargetAdmin(req)) {
      await transaction.rollback();
      return res.status(403).json({ success: false, message: 'Access denied' });
    }
    const target = await models.SecondarySalesTarget.findByPk(req.params.id, { transaction });
    if (!target) {
      await transaction.rollback();
      return res.status(404).json({ success: false, message: 'Secondary target not found' });
    }
    const { completionDeadline, items, notes } = req.body;
    const values = { updated_by: req.user.id };
    if (completionDeadline) values.completion_deadline = new Date(completionDeadline);
    if (notes !== undefined) values.notes = notes;
    if (items !== undefined) {
      const normalizedItems = await normalizeSecondaryItems(items, models, transaction);
      values.items = normalizedItems;
      values.total_quantity = normalizedItems.reduce((sum, item) => sum + item.quantity, 0);
      values.target_amount = normalizedItems.reduce((sum, item) => sum + item.targetAmount, 0);
    }
    await target.update(values, { transaction });
    await transaction.commit();
    res.json({ success: true, message: 'Secondary target updated successfully', data: target });
  } catch (error) {
    await transaction.rollback();
    console.error('Update secondary sales target error:', error);
    res.status(400).json({ success: false, message: error.message || 'Unable to update secondary target' });
  }
};

const deleteSecondarySalesTarget = async (req, res) => {
  try {
    if (!isTargetAdmin(req)) return res.status(403).json({ success: false, message: 'Access denied' });
    const models = getModels(req);
    const target = await models.SecondarySalesTarget.findByPk(req.params.id);
    if (!target) return res.status(404).json({ success: false, message: 'Secondary target not found' });
    await target.destroy();
    res.json({ success: true, message: 'Secondary target deleted successfully' });
  } catch (error) {
    console.error('Delete secondary sales target error:', error);
    res.status(500).json({ success: false, message: error.message || 'Unable to delete secondary target' });
  }
};

/**
 * Build sargable date range predicate on invoice_tracking.invoice_date so
 * PostgreSQL can use idx_invoice_tracking_date_status instead of scanning all rows.
 */
const buildInvoiceDateCondition = (monthInt, yearInt, replacements) => {
  const pad = (n) => String(n).padStart(2, '0');
  if (monthInt) {
    const nextYear = monthInt === 12 ? yearInt + 1 : yearInt;
    const nextMonth = monthInt === 12 ? 1 : monthInt + 1;
    replacements.invStart = `${yearInt}-${pad(monthInt)}-01`;
    replacements.invNextStart = `${nextYear}-${pad(nextMonth)}-01`;
  } else {
    replacements.invStart = `${yearInt}-01-01`;
    replacements.invNextStart = `${yearInt + 1}-01-01`;
  }
  return 'it.invoice_date >= :invStart AND it.invoice_date < :invNextStart';
};

/**
 * GET all sales targets (supports By Head Office and By User views)
 */
const getAllSalesTargets = async (req, res) => {
  try {
    const sequelize = getSequelize(req);
    const {
      viewMode = 'headoffice', // 'headoffice' | 'user'
      targetMonth,
      targetYear = new Date().getFullYear(),
      status,
      headOfficeId,
      stateId,
      userId,
      search,
      page = 1,
      limit = 100
    } = req.query;

    const monthInt = targetMonth ? parseInt(targetMonth) : null;
    const yearInt = parseInt(targetYear) || new Date().getFullYear();

    // ==========================================
    // 1. HEAD OFFICE VIEW
    // ==========================================
    if (viewMode === 'headoffice') {
      let hoWhere = 'WHERE ho.is_active = true';
      const replacements = { year: yearInt };

      if (monthInt) {
        replacements.month = monthInt;
      }
      if (stateId) {
        hoWhere += ' AND ho.state_id = :stateId';
        replacements.stateId = stateId;
      }
      if (headOfficeId) {
        hoWhere += ' AND ho.id = :headOfficeId';
        replacements.headOfficeId = headOfficeId;
      }
      if (search && search.trim()) {
        hoWhere += ' AND (ho.name ILIKE :searchPattern OR s.name ILIKE :searchPattern)';
        replacements.searchPattern = `%${search.trim()}%`;
      }

      const targetJoin = monthInt
        ? `LEFT JOIN (
            SELECT DISTINCT ON (head_office_id, target_month, target_year) *
            FROM sales_targets
            WHERE head_office_id IS NOT NULL
            ORDER BY head_office_id, target_month, target_year, (user_id IS NULL) DESC, created_at DESC
          ) st ON st.head_office_id = ho.id AND st.target_month = :month AND st.target_year = :year`
        : `LEFT JOIN (
            SELECT DISTINCT ON (head_office_id, target_year) *
            FROM sales_targets
            WHERE head_office_id IS NOT NULL
            ORDER BY head_office_id, target_year, (user_id IS NULL) DESC, created_at DESC
          ) st ON st.head_office_id = ho.id AND st.target_year = :year`;

      const invoiceDateCond = buildInvoiceDateCondition(monthInt, yearInt, replacements);
      const invoiceJoin = `LEFT JOIN (
            SELECT 
              s.head_office_id,
              SUM(GREATEST(0, COALESCE(it.taxable_amount, it.amount, 0) - COALESCE(it.discount_amount, 0))) as invoice_achieved_amount
            FROM invoice_tracking it
            JOIN stockists s ON it.stockist_id = s.id
            WHERE it.status != 'cancelled'
              AND ${invoiceDateCond}
            GROUP BY s.head_office_id
          ) inv ON inv.head_office_id = ho.id`;

      const hoQuery = `
        SELECT 
          ho.id as head_office_id,
          ho.name as head_office_name,
          ho.pincode,
          s.id as state_id,
          s.name as state_name,
          st.id as target_id,
          st.target_amount,
          COALESCE(inv.invoice_achieved_amount, st.achieved_amount, 0) as achieved_amount,
          st.achievement_percentage,
          st.completion_deadline,
          st.status as target_status,
          st.notes,
          st.target_month,
          st.target_year
        FROM head_offices ho
        LEFT JOIN states s ON ho.state_id = s.id
        ${targetJoin}
        ${invoiceJoin}
        ${hoWhere}
        ORDER BY ho.name ASC
      `;

      // Run HO query and active user-HO mapping query concurrently
      const [hoRows, userMappings] = await Promise.all([
        sequelize.query(hoQuery, {
          replacements,
          type: sequelize.QueryTypes.SELECT
        }),
        sequelize.query(`
          SELECT DISTINCT
            uho.head_office_id,
            u.id as user_id,
            u.name,
            u.employee_code,
            u.role,
            u.email
          FROM user_head_offices uho
          JOIN users u ON uho.user_id = u.id
          WHERE u.is_active = true
          UNION
          SELECT DISTINCT
            u.head_office_id,
            u.id as user_id,
            u.name,
            u.employee_code,
            u.role,
            u.email
          FROM users u
          WHERE u.head_office_id IS NOT NULL AND u.is_active = true
        `, {
          type: sequelize.QueryTypes.SELECT
        })
      ]);

      const hoUsersMap = {};
      userMappings.forEach(um => {
        if (!um.head_office_id) return;
        if (!hoUsersMap[um.head_office_id]) {
          hoUsersMap[um.head_office_id] = [];
        }
        if (!hoUsersMap[um.head_office_id].some(u => u.user_id === um.user_id)) {
          hoUsersMap[um.head_office_id].push({
            id: um.user_id,
            _id: um.user_id,
            name: um.name,
            employeeCode: um.employee_code,
            role: um.role,
            email: um.email
          });
        }
      });

      let transformedData = hoRows.map(row => {
        const assignedUsers = hoUsersMap[row.head_office_id] || [];
        const targetAmount = parseFloat(row.target_amount) || 0;
        const achievedAmount = parseFloat(row.achieved_amount) || 0;
        const remainingAmount = Math.max(0, targetAmount - achievedAmount);
        const achievementPercentage = targetAmount > 0 
          ? Math.round((achievedAmount / targetAmount) * 100)
          : 0;

        let status = 'Unassigned';
        if (row.target_id) {
          status = achievementPercentage >= 100 ? 'Completed' : (row.target_status || 'Active');
        }

        return {
          _id: row.target_id || row.head_office_id,
          targetId: row.target_id,
          headOfficeId: row.head_office_id,
          headOfficeName: row.head_office_name,
          pincode: row.pincode,
          stateId: row.state_id,
          stateName: row.state_name || 'N/A',
          assignedUsers,
          userCount: assignedUsers.length,
          targetAmount,
          achievedAmount,
          remainingAmount,
          achievementPercentage,
          targetMonth: row.target_month || monthInt || (new Date().getMonth() + 1),
          targetYear: row.target_year || yearInt,
          completionDeadline: row.completion_deadline,
          status,
          notes: row.notes || '',
          hasTarget: !!row.target_id
        };
      });

      // Calculate summary over all assigned targets
      const assignedTargets = transformedData.filter(d => d.hasTarget);
      const totalTargetAmount = assignedTargets.reduce((sum, t) => sum + t.targetAmount, 0);
      const totalAchievedAmount = assignedTargets.reduce((sum, t) => sum + t.achievedAmount, 0);
      const overallPercentage = totalTargetAmount > 0 ? Math.round((totalAchievedAmount / totalTargetAmount) * 100) : 0;
      const completedCount = assignedTargets.filter(t => t.status === 'Completed').length;
      const activeCount = assignedTargets.filter(t => t.status === 'Active').length;
      const overdueCount = assignedTargets.filter(t => t.status === 'Overdue').length;

      // Filter by status if provided, else default to only assigned targets
      if (status) {
        transformedData = transformedData.filter(item => item.status === status);
      } else if (req.query.includeUnassigned !== 'true') {
        transformedData = transformedData.filter(item => item.hasTarget);
      }

      return res.json({
        success: true,
        viewMode: 'headoffice',
        data: transformedData,
        summary: {
          totalHeadOffices: transformedData.length,
          totalAssignedHeadOffices: assignedTargets.length,
          totalTargetAmount,
          totalAchievedAmount,
          overallAchievementPercentage: overallPercentage,
          completedTargets: completedCount,
          activeTargets: activeCount,
          overdueTargets: overdueCount
        },
        pagination: {
          current: parseInt(page),
          pages: 1,
          total: transformedData.length
        }
      });
    }

    // ==========================================
    // 2. USER VIEW
    // ==========================================
    let userWhere = 'WHERE u.is_active = true';
    const userReplacements = { year: yearInt };

    if (monthInt) {
      userReplacements.month = monthInt;
    }
    if (userId) {
      userWhere += ' AND u.id = :userId';
      userReplacements.userId = userId;
    }
    if (stateId) {
      userWhere += ' AND u.state_id = :stateId';
      userReplacements.stateId = stateId;
    }
    if (search && search.trim()) {
      userWhere += ' AND (u.name ILIKE :searchPattern OR u.employee_code ILIKE :searchPattern OR u.email ILIKE :searchPattern)';
      userReplacements.searchPattern = `%${search.trim()}%`;
    }

    const usersQuery = `
      SELECT 
        u.id as user_id,
        u.name,
        u.email,
        u.employee_code,
        u.role,
        u.state_id,
        s.name as state_name,
        u.head_office_id as primary_ho_id
      FROM users u
      LEFT JOIN states s ON u.state_id = s.id
      ${userWhere}
      ORDER BY u.name ASC
    `;

    // Fetch all head office targets for this period with live invoice billing deduction/achievement
    const targetJoin = monthInt
      ? `LEFT JOIN (
          SELECT DISTINCT ON (head_office_id, target_month, target_year) *
          FROM sales_targets
          WHERE head_office_id IS NOT NULL
          ORDER BY head_office_id, target_month, target_year, (user_id IS NULL) DESC, created_at DESC
        ) st ON st.head_office_id = ho.id AND st.target_month = :month AND st.target_year = :year`
      : `LEFT JOIN (
          SELECT DISTINCT ON (head_office_id, target_year) *
          FROM sales_targets
          WHERE head_office_id IS NOT NULL
          ORDER BY head_office_id, target_year, (user_id IS NULL) DESC, created_at DESC
        ) st ON st.head_office_id = ho.id AND st.target_year = :year`;

    const userInvoiceDateCond = buildInvoiceDateCondition(monthInt, yearInt, userReplacements);
    const invoiceJoin = `LEFT JOIN (
          SELECT 
            s.head_office_id,
            SUM(GREATEST(0, COALESCE(it.taxable_amount, it.amount, 0) - COALESCE(it.discount_amount, 0))) as invoice_achieved_amount
          FROM invoice_tracking it
          JOIN stockists s ON it.stockist_id = s.id
          WHERE it.status != 'cancelled'
            AND ${userInvoiceDateCond}
          GROUP BY s.head_office_id
        ) inv ON inv.head_office_id = ho.id`;

    // Run independent queries concurrently to minimize response latency
    const [activeUsers, uhoRows, hoTargets, allHeadOffices, managerLinks] = await Promise.all([
      sequelize.query(usersQuery, {
        replacements: userReplacements,
        type: sequelize.QueryTypes.SELECT
      }),
      sequelize.query(`
        SELECT 
          uho.user_id,
          ho.id as head_office_id,
          ho.name as head_office_name,
          ho.state_id,
          s.name as state_name
        FROM user_head_offices uho
        JOIN head_offices ho ON uho.head_office_id = ho.id
        LEFT JOIN states s ON ho.state_id = s.id
        WHERE ho.is_active = true
        UNION
        SELECT 
          u.id as user_id,
          ho.id as head_office_id,
          ho.name as head_office_name,
          ho.state_id,
          s.name as state_name
        FROM users u
        JOIN head_offices ho ON u.head_office_id = ho.id
        LEFT JOIN states s ON ho.state_id = s.id
        WHERE u.head_office_id IS NOT NULL AND ho.is_active = true
      `, {
        type: sequelize.QueryTypes.SELECT
      }),
      sequelize.query(`
        SELECT 
          ho.id as head_office_id,
          st.id,
          st.id as target_id,
          COALESCE(st.target_amount, 0) as target_amount,
          COALESCE(inv.invoice_achieved_amount, st.achieved_amount, 0) as achieved_amount,
          st.completion_deadline,
          st.status,
          st.notes
        FROM head_offices ho
        ${targetJoin}
        ${invoiceJoin}
        WHERE ho.is_active = true
      `, {
        replacements: userReplacements,
        type: sequelize.QueryTypes.SELECT
      }),
      sequelize.query(`
        SELECT id, name, state_id FROM head_offices WHERE is_active = true
      `, {
        type: sequelize.QueryTypes.SELECT
      }),
      sequelize.query(`
        SELECT user_id, manager_id FROM user_managers
      `, {
        type: sequelize.QueryTypes.SELECT
      }).catch(() => [])
    ]);

    const userToManagerIds = {};
    const managerToSubIds = {};
    managerLinks.forEach(({ user_id, manager_id }) => {
      if (!userToManagerIds[user_id]) userToManagerIds[user_id] = [];
      if (!userToManagerIds[user_id].includes(manager_id)) userToManagerIds[user_id].push(manager_id);
      if (!managerToSubIds[manager_id]) managerToSubIds[manager_id] = [];
      if (!managerToSubIds[manager_id].includes(user_id)) managerToSubIds[manager_id].push(user_id);
    });

    const userHoMap = {};
    uhoRows.forEach(row => {
      if (!userHoMap[row.user_id]) userHoMap[row.user_id] = [];
      if (!userHoMap[row.user_id].some(h => h.headOfficeId === row.head_office_id)) {
        userHoMap[row.user_id].push({
          headOfficeId: row.head_office_id,
          headOfficeName: row.head_office_name,
          stateId: row.state_id,
          stateName: row.state_name
        });
      }
    });

    const hoTargetMap = {};
    let totalHoTargetSum = 0;
    let totalHoAchievedSum = 0;

    hoTargets.forEach(st => {
      hoTargetMap[st.head_office_id] = st;
      if (st.id && parseFloat(st.target_amount || 0) > 0) {
        totalHoTargetSum += parseFloat(st.target_amount || 0);
        totalHoAchievedSum += parseFloat(st.achieved_amount || 0);
      }
    });

    const hoOverallPercentage = totalHoTargetSum > 0 ? Math.round((totalHoAchievedSum / totalHoTargetSum) * 100) : 0;

    const transformedUserTargets = activeUsers.map(user => {
      const assignedHos = userHoMap[user.user_id] || [];
      const userRole = user.role;

      // 1. Calculate Own Target (Sum of directly assigned Head Offices)
      let ownTargetAmount = 0;
      let ownAchievedAmount = 0;
      let deadline = null;
      let targetStatus = 'Unassigned';
      let primaryTargetId = null;

      assignedHos.forEach(ho => {
        const target = hoTargetMap[ho.headOfficeId];
        if (target) {
          ownTargetAmount += parseFloat(target.target_amount || 0);
          ownAchievedAmount += parseFloat(target.achieved_amount || 0);
          if (!deadline || (target.completion_deadline && new Date(target.completion_deadline) < new Date(deadline))) {
            deadline = target.completion_deadline;
          }
          if (!primaryTargetId) primaryTargetId = target.id;
        }
      });

      // 2. Calculate Team / Hierarchical Target
      let teamTargetAmount = ownTargetAmount;
      let teamAchievedAmount = ownAchievedAmount;

      if (userRole === 'State Head' && user.state_id) {
        // State Head: Sum of ALL head offices in this State
        const stateHos = allHeadOffices.filter(ho => ho.state_id === user.state_id);
        let stateTargetSum = 0;
        let stateAchievedSum = 0;
        stateHos.forEach(ho => {
          const target = hoTargetMap[ho.id];
          if (target) {
            stateTargetSum += parseFloat(target.target_amount || 0);
            stateAchievedSum += parseFloat(target.achieved_amount || 0);
            if (!primaryTargetId) primaryTargetId = target.id;
          }
        });
        teamTargetAmount = stateTargetSum;
        teamAchievedAmount = stateAchievedSum;
      } else if (['Admin', 'Super Admin', 'National Head'].includes(userRole)) {
        // Admin / Super Admin / National Head: Sum of all Head Offices
        let totalSum = 0;
        let totalAchieved = 0;
        allHeadOffices.forEach(ho => {
          const target = hoTargetMap[ho.id];
          if (target) {
            totalSum += parseFloat(target.target_amount || 0);
            totalAchieved += parseFloat(target.achieved_amount || 0);
          }
        });
        teamTargetAmount = totalSum;
        teamAchievedAmount = totalAchieved;
      } else if (userRole === 'Manager' || userRole === 'Area Manager' || userRole === 'Zonal Manager') {
        // Managers: Sum of assigned Head Offices
        teamTargetAmount = ownTargetAmount;
        teamAchievedAmount = ownAchievedAmount;
      }

      const ownPercentage = ownTargetAmount > 0 ? Math.round((ownAchievedAmount / ownTargetAmount) * 100) : 0;
      const teamPercentage = teamTargetAmount > 0 ? Math.round((teamAchievedAmount / teamTargetAmount) * 100) : 0;

      if (teamTargetAmount > 0) {
        targetStatus = teamPercentage >= 100 ? 'Completed' : 'Active';
      }

      const mgrIds = userToManagerIds[user.user_id] || [];
      return {
        _id: primaryTargetId || user.user_id,
        targetId: primaryTargetId,
        managerId: mgrIds[0] || null,
        managerIds: mgrIds,
        subordinateIds: managerToSubIds[user.user_id] || [],
        userId: {
          _id: user.user_id,
          id: user.user_id,
          name: user.name,
          employeeCode: user.employee_code,
          role: user.role,
          email: user.email
        },
        stateId: user.state_id,
        stateName: user.state_name || 'N/A',
        headOffices: assignedHos,
        headOfficeCount: assignedHos.length,
        targetMonth: monthInt || (new Date().getMonth() + 1),
        targetYear: yearInt,
        // Individual / Own HO Target
        targetAmount: ownTargetAmount,
        achievedAmount: ownAchievedAmount,
        achievementPercentage: ownPercentage,
        // Aggregated / Team / State Target
        aggregatedTargetAmount: teamTargetAmount,
        aggregatedAchievedAmount: teamAchievedAmount,
        aggregatedPercentage: teamPercentage,
        completionDeadline: deadline,
        status: targetStatus,
        hasTarget: teamTargetAmount > 0
      };
    });

    const allAssignedUsers = transformedUserTargets.filter(u => u.hasTarget && (u.targetAmount > 0 || u.aggregatedTargetAmount > 0));
    const completedCount = allAssignedUsers.filter(u => u.status === 'Completed').length;
    const activeCount = allAssignedUsers.filter(u => u.status === 'Active').length;
    const overdueCount = allAssignedUsers.filter(u => u.status === 'Overdue').length;

    let filteredUsers = transformedUserTargets;
    if (status) {
      filteredUsers = filteredUsers.filter(u => u.status === status);
    } else if (req.query.includeUnassigned !== 'true') {
      filteredUsers = filteredUsers.filter(u => u.hasTarget && (u.targetAmount > 0 || u.aggregatedTargetAmount > 0));
    }

    return res.json({
      success: true,
      viewMode: 'user',
      data: filteredUsers,
      summary: {
        totalUsers: filteredUsers.length,
        totalAssignedUsers: allAssignedUsers.length,
        totalTargetAmount: totalHoTargetSum,
        totalAchievedAmount: totalHoAchievedSum,
        overallAchievementPercentage: hoOverallPercentage,
        completedTargets: completedCount,
        activeTargets: activeCount,
        overdueTargets: overdueCount
      },
      pagination: {
        current: parseInt(page),
        pages: 1,
        total: filteredUsers.length
      }
    });
  } catch (error) {
    console.error('Get all sales targets error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * CREATE a new sales target (by Head Office or User)
 */
const createSalesTarget = async (req, res) => {
  const sequelize = getSequelize(req);
  const models = getModels(req);
  const transaction = await sequelize.transaction();

  try {
    if (!['Admin', 'Super Admin'].includes(req.user.role)) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: 'Access denied. Only Admin can assign targets'
      });
    }

    const {
      headOfficeId,
      userId,
      targetAmount,
      targetMonth,
      targetYear,
      completionDeadline,
      notes
    } = req.body;

    if ((!headOfficeId && !userId) || !targetAmount || !targetMonth || !targetYear || !completionDeadline) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: 'Head Office or User, Target Amount, Month, Year, and Deadline are required'
      });
    }

    const monthInt = parseInt(targetMonth);
    const yearInt = parseInt(targetYear);
    const amountFloat = parseFloat(targetAmount);

    let targetRecord;

    if (headOfficeId) {
      // 1. Check if target exists for this Head Office and Period
      const existingHoTarget = await models.SalesTarget.findOne({
        where: {
          head_office_id: headOfficeId,
          target_month: monthInt,
          target_year: yearInt
        },
        transaction
      });

      if (existingHoTarget) {
        // Update existing HO target
        existingHoTarget.target_amount = amountFloat;
        existingHoTarget.completion_deadline = new Date(completionDeadline);
        if (notes !== undefined) existingHoTarget.notes = notes;
        existingHoTarget.updated_by = req.user.id;
        await existingHoTarget.save({ transaction });
        targetRecord = existingHoTarget;
      } else {
        // Create new HO target
        targetRecord = await models.SalesTarget.create({
          head_office_id: headOfficeId,
          target_amount: amountFloat,
          target_month: monthInt,
          target_year: yearInt,
          completion_deadline: new Date(completionDeadline),
          notes,
          created_by: req.user.id,
          updated_by: req.user.id
        }, { transaction });
      }

      // 2. Clean up any redundant duplicate user records for this Head Office and Period
      await models.SalesTarget.destroy({
        where: {
          head_office_id: headOfficeId,
          user_id: { [Op.ne]: null },
          target_month: monthInt,
          target_year: yearInt
        },
        transaction
      });
    } else if (userId) {
      // Single user direct assignment
      const existingUserTarget = await models.SalesTarget.findOne({
        where: {
          user_id: userId,
          target_month: monthInt,
          target_year: yearInt
        },
        transaction
      });

      if (existingUserTarget) {
        await transaction.rollback();
        return res.status(400).json({
          success: false,
          message: `Target already exists for this user for ${targetMonth}/${targetYear}`
        });
      }

      targetRecord = await models.SalesTarget.create({
        user_id: userId,
        target_amount: amountFloat,
        target_month: monthInt,
        target_year: yearInt,
        completion_deadline: new Date(completionDeadline),
        notes,
        created_by: req.user.id,
        updated_by: req.user.id
      }, { transaction });
    }

    await transaction.commit();

    res.status(201).json({
      success: true,
      message: 'Sales target assigned successfully',
      data: targetRecord
    });
  } catch (error) {
    await transaction.rollback();
    console.error('Create sales target error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * UPDATE a sales target
 */
const updateSalesTarget = async (req, res) => {
  const sequelize = getSequelize(req);
  const models = getModels(req);
  const transaction = await sequelize.transaction();

  try {
    if (!['Admin', 'Super Admin'].includes(req.user.role)) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    const { targetAmount, completionDeadline, notes, achievedAmount, status } = req.body;
    const target = await models.SalesTarget.findByPk(req.params.id, { transaction });

    if (!target) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: 'Sales target not found'
      });
    }

    if (targetAmount !== undefined) target.target_amount = parseFloat(targetAmount);
    if (completionDeadline) target.completion_deadline = new Date(completionDeadline);
    if (notes !== undefined) target.notes = notes;
    if (achievedAmount !== undefined) target.achieved_amount = parseFloat(achievedAmount);
    if (status) target.status = status;

    if (target.target_amount > 0 && target.achieved_amount !== undefined) {
      target.achievement_percentage = Math.round((target.achieved_amount / target.target_amount) * 100);
      if (target.achievement_percentage >= 100) target.status = 'Completed';
    }

    target.updated_by = req.user.id;
    await target.save({ transaction });

    // If this is a Head Office target, sync target_amount and deadline to linked user records
    if (target.head_office_id) {
      await models.SalesTarget.update({
        target_amount: target.target_amount,
        completion_deadline: target.completion_deadline,
        updated_by: req.user.id
      }, {
        where: {
          head_office_id: target.head_office_id,
          target_month: target.target_month,
          target_year: target.target_year
        },
        transaction
      });
    }

    await transaction.commit();

    res.json({
      success: true,
      message: 'Sales target updated successfully',
      data: target
    });
  } catch (error) {
    await transaction.rollback();
    console.error('Update sales target error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * DELETE a sales target
 */
const deleteSalesTarget = async (req, res) => {
  const models = getModels(req);
  const sequelize = getSequelize(req);
  const transaction = await sequelize.transaction();

  try {
    if (!['Admin', 'Super Admin'].includes(req.user.role)) {
      await transaction.rollback();
      return res.status(403).json({
        success: false,
        message: 'Access denied'
      });
    }

    const target = await models.SalesTarget.findByPk(req.params.id, { transaction });
    if (!target) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: 'Sales target not found'
      });
    }

    // If it's an HO target, delete all linked records for that HO/month/year
    if (target.head_office_id) {
      await models.SalesTarget.destroy({
        where: {
          head_office_id: target.head_office_id,
          target_month: target.target_month,
          target_year: target.target_year
        },
        transaction
      });
    } else {
      await target.destroy({ transaction });
    }

    await transaction.commit();

    res.json({
      success: true,
      message: 'Sales target deleted successfully'
    });
  } catch (error) {
    await transaction.rollback();
    console.error('Delete sales target error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * UPDATE achievement amount on a target
 */
const updateTargetAchievement = async (req, res) => {
  const models = getModels(req);
  const sequelize = getSequelize(req);
  const transaction = await sequelize.transaction();

  try {
    const { achievedAmount } = req.body;
    if (achievedAmount === undefined || achievedAmount < 0) {
      await transaction.rollback();
      return res.status(400).json({
        success: false,
        message: 'Valid achieved amount is required'
      });
    }

    const target = await models.SalesTarget.findByPk(req.params.id, { transaction });
    if (!target) {
      await transaction.rollback();
      return res.status(404).json({
        success: false,
        message: 'Sales target not found'
      });
    }

    target.achieved_amount = parseFloat(achievedAmount);
    if (target.target_amount > 0) {
      target.achievement_percentage = Math.round((target.achieved_amount / target.target_amount) * 100);
    }

    const now = new Date();
    if (target.achievement_percentage >= 100) {
      target.status = 'Completed';
    } else if (now > new Date(target.completion_deadline)) {
      target.status = 'Overdue';
    } else {
      target.status = 'Active';
    }

    target.updated_by = req.user.id;
    await target.save({ transaction });

    // If Head Office target, update linked records
    if (target.head_office_id) {
      await models.SalesTarget.update({
        achieved_amount: target.achieved_amount,
        achievement_percentage: target.achievement_percentage,
        status: target.status,
        updated_by: req.user.id
      }, {
        where: {
          head_office_id: target.head_office_id,
          target_month: target.target_month,
          target_year: target.target_year
        },
        transaction
      });
    }

    await transaction.commit();

    res.json({
      success: true,
      message: 'Achievement updated successfully',
      data: target
    });
  } catch (error) {
    await transaction.rollback();
    console.error('Update achievement error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * GET current logged-in user's sales targets (My Targets)
 */
const getMyTargets = async (req, res) => {
  try {
    const sequelize = getSequelize(req);
    const userId = req.user.id;
    const userRole = req.user.role;
    const { year = new Date().getFullYear() } = req.query;
    const yearInt = parseInt(year);

    let targets = [];

    if (userRole === 'State Head') {
      // Find State Head's state_id
      const [u] = await sequelize.query(`SELECT state_id FROM users WHERE id = :userId`, {
        replacements: { userId },
        type: sequelize.QueryTypes.SELECT
      });

      if (u && u.state_id) {
        // Aggregate all HO targets in this state by month
        targets = await sequelize.query(`
          SELECT 
            st.target_month,
            st.target_year,
            SUM(st.target_amount) as target_amount,
            SUM(st.achieved_amount) as achieved_amount,
            MAX(st.completion_deadline) as completion_deadline,
            MAX(st.id) as _id,
            MAX(st.id) as id
          FROM sales_targets st
          JOIN head_offices ho ON st.head_office_id = ho.id
          WHERE ho.state_id = :stateId AND st.target_year = :year
          GROUP BY st.target_month, st.target_year
          ORDER BY st.target_month ASC
        `, {
          replacements: { stateId: u.state_id, year: yearInt },
          type: sequelize.QueryTypes.SELECT
        });
      }
    } else {
      // Regular user or Manager: get targets for assigned Head Offices or direct user targets
      targets = await sequelize.query(`
        SELECT DISTINCT
          st.id as _id,
          st.id,
          st.target_month,
          st.target_year,
          st.target_amount,
          st.achieved_amount,
          st.achievement_percentage,
          st.completion_deadline,
          st.status,
          st.notes,
          ho.name as head_office_name
        FROM sales_targets st
        LEFT JOIN head_offices ho ON st.head_office_id = ho.id
        WHERE (
          st.user_id = :userId 
          OR st.head_office_id IN (
            SELECT head_office_id FROM user_head_offices WHERE user_id = :userId
            UNION
            SELECT head_office_id FROM users WHERE id = :userId AND head_office_id IS NOT NULL
          )
        )
        AND st.target_year = :year
        ORDER BY st.target_month ASC
      `, {
        replacements: { userId, year: yearInt },
        type: sequelize.QueryTypes.SELECT
      });
    }

    const transformed = targets.map(t => {
      const targetAmount = parseFloat(t.target_amount) || 0;
      const achievedAmount = parseFloat(t.achieved_amount) || 0;
      const percentage = targetAmount > 0 ? Math.round((achievedAmount / targetAmount) * 100) : 0;
      let status = t.status || (percentage >= 100 ? 'Completed' : 'Active');

      return {
        _id: t._id || t.id,
        targetMonth: parseInt(t.target_month),
        targetYear: parseInt(t.target_year),
        targetAmount,
        achievedAmount,
        achievementPercentage: percentage,
        completionDeadline: t.completion_deadline,
        status,
        headOfficeName: t.head_office_name || '',
        notes: t.notes || ''
      };
    });

    res.json({
      success: true,
      data: transformed
    });
  } catch (error) {
    console.error('Get my targets error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * GET Sales Targets Dashboard Data (Summary Cards & Widgets)
 */
const getDashboardData = async (req, res) => {
  try {
    const sequelize = getSequelize(req);
    const currentDate = new Date();
    const currentMonth = currentDate.getMonth() + 1;
    const currentYear = currentDate.getFullYear();

    const targets = await sequelize.query(`
      SELECT 
        st.id,
        st.target_amount,
        st.achieved_amount,
        st.achievement_percentage,
        st.status,
        ho.name as head_office_name,
        s.name as state_name
      FROM sales_targets st
      LEFT JOIN head_offices ho ON st.head_office_id = ho.id
      LEFT JOIN states s ON ho.state_id = s.id
      WHERE st.target_month = :currentMonth AND st.target_year = :currentYear
    `, {
      replacements: { currentMonth, currentYear },
      type: sequelize.QueryTypes.SELECT
    });

    const totalTargets = targets.length;
    const totalTargetAmount = targets.reduce((sum, t) => sum + parseFloat(t.target_amount || 0), 0);
    const totalAchievedAmount = targets.reduce((sum, t) => sum + parseFloat(t.achieved_amount || 0), 0);
    const overallAchievementPercentage = totalTargetAmount > 0 
      ? Math.round((totalAchievedAmount / totalTargetAmount) * 100)
      : 0;

    const completedTargets = targets.filter(t => t.status === 'Completed').length;
    const activeTargets = targets.filter(t => t.status === 'Active' || !t.status).length;
    const overdueTargets = targets.filter(t => t.status === 'Overdue').length;

    res.json({
      success: true,
      data: {
        summary: {
          totalTargets,
          completedTargets,
          overdueTargets,
          activeTargets,
          totalTargetAmount,
          totalAchievedAmount,
          overallAchievementPercentage
        },
        currentMonthTargets: targets
      }
    });
  } catch (error) {
    console.error('Get dashboard data error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * GET target by ID
 */
const getSalesTargetById = async (req, res) => {
  try {
    const models = getModels(req);
    const target = await models.SalesTarget.findByPk(req.params.id, {
      include: [
        { model: models.User, as: 'salesTargetUser', attributes: ['id', 'name', 'email', 'employee_code', 'role'] },
        { model: models.HeadOffice, as: 'salesTargetHeadOffice', attributes: ['id', 'name', 'state_id'] }
      ]
    });

    if (!target) {
      return res.status(404).json({ success: false, message: 'Sales target not found' });
    }

    res.json({ success: true, data: target });
  } catch (error) {
    console.error('Get sales target by ID error:', error);
    res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
};

/**
 * GET targets for a specific user
 */
const getTargetsByUser = async (req, res) => {
  try {
    const { userId } = req.params;
    const { year = new Date().getFullYear() } = req.query;
    const sequelize = getSequelize(req);

    const targets = await sequelize.query(`
      SELECT 
        st.*,
        ho.name as head_office_name
      FROM sales_targets st
      LEFT JOIN head_offices ho ON st.head_office_id = ho.id
      WHERE (
        st.user_id = :userId
        OR st.head_office_id IN (
          SELECT head_office_id FROM user_head_offices WHERE user_id = :userId
          UNION
          SELECT head_office_id FROM users WHERE id = :userId AND head_office_id IS NOT NULL
        )
      )
      AND st.target_year = :year
      ORDER BY st.target_month ASC
    `, {
      replacements: { userId, year: parseInt(year) },
      type: sequelize.QueryTypes.SELECT
    });

    res.json({ success: true, data: targets });
  } catch (error) {
    console.error('Get targets by user error:', error);
    res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
};

/**
 * GET Sales Targets Hierarchy Tree
 * Returns a tree: State Head -> Area Managers -> MSR/MRs
 * with target/achievement data per user aggregated from their HOs
 */
const getSalesTargetHierarchy = async (req, res) => {
  try {
    const sequelize = getSequelize(req);
    const {
      targetMonth,
      targetYear = new Date().getFullYear(),
      stateId,
    } = req.query;

    const monthInt = targetMonth ? parseInt(targetMonth) : null;
    const yearInt = parseInt(targetYear) || new Date().getFullYear();

    // 1. Fetch all active users with state info
    let userWhere = 'WHERE u.is_active = true';
    const reps = { year: yearInt };
    if (stateId) {
      userWhere += ' AND u.state_id = :stateId';
      reps.stateId = stateId;
    }
    if (monthInt) reps.month = monthInt;

    const targetJoin = monthInt
      ? `LEFT JOIN (
          SELECT DISTINCT ON (head_office_id, target_month, target_year) *
          FROM sales_targets WHERE head_office_id IS NOT NULL
          ORDER BY head_office_id, target_month, target_year, (user_id IS NULL) DESC, created_at DESC
        ) st ON st.head_office_id = ho.id AND st.target_month = :month AND st.target_year = :year`
      : `LEFT JOIN (
          SELECT DISTINCT ON (head_office_id, target_year) *
          FROM sales_targets WHERE head_office_id IS NOT NULL
          ORDER BY head_office_id, target_year, (user_id IS NULL) DESC, created_at DESC
        ) st ON st.head_office_id = ho.id AND st.target_year = :year`;

    const hierInvoiceDateCond = buildInvoiceDateCondition(monthInt, yearInt, reps);
    const invoiceJoin = `LEFT JOIN (
          SELECT s.head_office_id,
            SUM(GREATEST(0, COALESCE(it.taxable_amount, it.amount, 0) - COALESCE(it.discount_amount, 0))) as achieved
          FROM invoice_tracking it
          JOIN stockists s ON it.stockist_id = s.id
          WHERE it.status != 'cancelled'
            AND ${hierInvoiceDateCond}
          GROUP BY s.head_office_id
        ) inv ON inv.head_office_id = ho.id`;

    // Execute all 4 hierarchy queries concurrently
    const [allUsers, managerLinks, hoTargetRows, uhoRows] = await Promise.all([
      sequelize.query(`
        SELECT 
          u.id, u.name, u.employee_code, u.role, u.state_id, u.head_office_id,
          s.name as state_name
        FROM users u
        LEFT JOIN states s ON u.state_id = s.id
        ${userWhere}
          AND u.role IN ('State Head','Area Manager','Zonal Manager','Manager','MSR','MR','User')
        ORDER BY u.name ASC
      `, { replacements: reps, type: sequelize.QueryTypes.SELECT }),
      sequelize.query(`
        SELECT user_id, manager_id, manager_type FROM user_managers
      `, { type: sequelize.QueryTypes.SELECT }),
      sequelize.query(`
        SELECT
          ho.id as head_office_id,
          ho.name as head_office_name,
          ho.state_id,
          COALESCE(st.target_amount, 0) as target_amount,
          COALESCE(inv.achieved, st.achieved_amount, 0) as achieved_amount,
          st.id as target_id,
          st.status,
          st.completion_deadline
        FROM head_offices ho
        ${targetJoin}
        ${invoiceJoin}
        WHERE ho.is_active = true
      `, { replacements: reps, type: sequelize.QueryTypes.SELECT }),
      sequelize.query(`
        SELECT uho.user_id, uho.head_office_id FROM user_head_offices uho
        JOIN head_offices ho ON uho.head_office_id = ho.id WHERE ho.is_active = true
        UNION
        SELECT u.id as user_id, u.head_office_id
        FROM users u WHERE u.head_office_id IS NOT NULL AND u.is_active = true
      `, { type: sequelize.QueryTypes.SELECT })
    ]);

    // user_id -> array of manager_ids
    const userToManagers = {};
    // manager_id -> array of user_ids (subordinates)
    const managerToUsers = {};
    managerLinks.forEach(({ user_id, manager_id }) => {
      if (!userToManagers[user_id]) userToManagers[user_id] = [];
      userToManagers[user_id].push(manager_id);
      if (!managerToUsers[manager_id]) managerToUsers[manager_id] = [];
      managerToUsers[manager_id].push(user_id);
    });

    // ho_id -> target info
    const hoTargetMap = {};
    hoTargetRows.forEach(r => {
      hoTargetMap[r.head_office_id] = {
        headOfficeId: r.head_office_id,
        headOfficeName: r.head_office_name,
        stateId: r.state_id,
        targetAmount: parseFloat(r.target_amount) || 0,
        achievedAmount: parseFloat(r.achieved_amount) || 0,
        targetId: r.target_id,
        status: r.status,
        completionDeadline: r.completion_deadline,
        hasTarget: !!r.target_id && parseFloat(r.target_amount) > 0
      };
    });

    const userHoMap = {};
    uhoRows.forEach(r => {
      if (!userHoMap[r.user_id]) userHoMap[r.user_id] = [];
      if (!userHoMap[r.user_id].includes(r.head_office_id)) {
        userHoMap[r.user_id].push(r.head_office_id);
      }
    });

    // 5. Helper: compute target/achieved for a user from their HOs
    const computeUserTarget = (userId) => {
      const hoIds = userHoMap[userId] || [];
      let target = 0, achieved = 0, hoList = [];
      hoIds.forEach(hid => {
        const h = hoTargetMap[hid];
        if (h) {
          target += h.targetAmount;
          achieved += h.achievedAmount;
          hoList.push({ headOfficeId: hid, headOfficeName: h.headOfficeName });
        }
      });
      return { targetAmount: target, achievedAmount: achieved, hoCount: hoIds.length, headOffices: hoList };
    };

    // 6. Build indexed user map
    const userMap = {};
    allUsers.forEach(u => { userMap[u.id] = u; });

    // 7. Build tree nodes
    const makeNode = (u) => {
      const { targetAmount, achievedAmount, hoCount, headOffices } = computeUserTarget(u.id);
      const pct = targetAmount > 0 ? Math.round((achievedAmount / targetAmount) * 100) : 0;
      const children = (managerToUsers[u.id] || [])
        .map(subId => userMap[subId])
        .filter(Boolean)
        .map(makeNode);

      return {
        id: u.id,
        name: u.name,
        employeeCode: u.employee_code,
        role: u.role,
        stateId: u.state_id,
        stateName: u.state_name || '',
        targetAmount,
        achievedAmount,
        achievementPercentage: pct,
        hoCount,
        headOffices,
        children,
        status: targetAmount > 0 ? (pct >= 100 ? 'Completed' : 'Active') : 'Unassigned',
      };
    };

    // 8. Find root nodes (users who are NOT a subordinate of anyone in the set, or are State Heads)
    const allSubordinateIds = new Set(Object.values(managerToUsers).flat());
    const rootUsers = allUsers.filter(u => !allSubordinateIds.has(u.id));
    const tree = rootUsers.map(makeNode).filter(n => n.children.length > 0 || n.targetAmount > 0);

    res.json({ success: true, data: tree });
  } catch (error) {
    console.error('Get sales target hierarchy error:', error);
    res.status(500).json({ success: false, message: error.message || 'Server error' });
  }
};

const MONTH_NAMES = [
  'January', 'February', 'March', 'April', 'May', 'June',
  'July', 'August', 'September', 'October', 'November', 'December'
];

const fmtInr = (val) =>
  new Intl.NumberFormat('en-IN', {
    style: 'currency',
    currency: 'INR',
    maximumFractionDigits: 0
  }).format(Number(val) || 0);

const escapeHtml = (str) =>
  String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;');

const extractHoText = (headOffices = [], fallbackState = '') => {
  if (!Array.isArray(headOffices) || headOffices.length === 0) {
    return fallbackState || 'N/A';
  }
  const names = headOffices.map(h => h.headOfficeName || h.name).filter(Boolean);
  if (names.length === 0) return fallbackState || 'N/A';
  if (names.length <= 3) return names.join(', ');
  return `${names.slice(0, 3).join(', ')} (+${names.length - 3} more)`;
};

const flattenHierarchyChildren = (children = [], depth = 0, out = [], visited = new Set()) => {
  if (!Array.isArray(children)) return out;
  for (const child of children) {
    const cid = child?.id || child?._id;
    if (cid && visited.has(cid)) continue;
    if (cid) visited.add(cid);
    const tgt = Number(child?.targetAmount || 0);
    const ach = Number(child?.achievedAmount || 0);
    const pct = child?.achievementPercentage ?? (tgt > 0 ? Math.round((ach / tgt) * 100) : 0);
    out.push({
      id: cid,
      depth,
      name: (child?.name || 'Team Member').trim(),
      employeeCode: child?.employeeCode || '',
      role: child?.role || 'MSR',
      hqText: extractHoText(child?.headOffices, child?.stateName),
      targetAmount: tgt,
      achievedAmount: ach,
      achievementPercentage: pct,
      status: child?.status || (tgt > 0 ? (pct >= 100 ? 'Completed' : 'Active') : 'Not Set'),
      deadlineLabel: child?.completionDeadline ? new Date(child.completionDeadline).toLocaleDateString('en-IN') : '—'
    });
    if (Array.isArray(child?.children) && child.children.length > 0) {
      flattenHierarchyChildren(child.children, depth + 1, out, visited);
    }
  }
  return out;
};

const formatLongDate = (d) => {
  if (!d) return null;
  const parsed = new Date(d);
  if (isNaN(parsed.getTime())) return null;
  return parsed.toLocaleDateString('en-IN', {
    day: '2-digit',
    month: 'long',
    year: 'numeric',
    timeZone: 'Asia/Kolkata'
  });
};

/**
 * Shared context builder for sending Sales Target Email / WhatsApp notifications.
 */
const buildTargetNotificationContext = async (sequelize, body = {}) => {
  const { userId, targetMonth, targetYear, node = {} } = body;
  const resolvedUserId = userId || node?.id || node?._id;
  if (!resolvedUserId) {
    throw new Error('userId is required');
  }

  const [userRow] = await sequelize.query(
    `SELECT id, name, email, mobile_number, employee_code, role FROM users WHERE id = :userId LIMIT 1`,
    { replacements: { userId: resolvedUserId }, type: sequelize.QueryTypes.SELECT }
  );

  if (!userRow) {
    throw new Error('Employee not found');
  }

  const monthNum = parseInt(node?.targetMonth || targetMonth, 10);
  const yearNum = parseInt(node?.targetYear || targetYear, 10) || new Date().getFullYear();
  const hasMonth = monthNum >= 1 && monthNum <= 12;
  const periodLabel = hasMonth
    ? `${MONTH_NAMES[monthNum - 1]} ${yearNum}`
    : `${yearNum} (Full Year)`;

  const monthLastDay = hasMonth ? new Date(yearNum, monthNum, 0) : new Date(yearNum, 11, 31);
  const periodRangeText = hasMonth
    ? `01 ${MONTH_NAMES[monthNum - 1]} – ${String(monthLastDay.getDate()).padStart(2, '0')} ${MONTH_NAMES[monthNum - 1]} ${yearNum}`
    : `01 January – 31 December ${yearNum}`;

  // Look up target notes / deadline from DB if not already supplied on node
  let dbNotes = '';
  let dbDeadline = null;
  try {
    const targetParams = { userId: resolvedUserId, yearNum };
    const monthFilterSql = hasMonth ? 'AND target_month = :monthNum' : '';
    if (hasMonth) targetParams.monthNum = monthNum;
    const dbTargets = await sequelize.query(
      `SELECT notes, completion_deadline FROM sales_targets WHERE user_id = :userId AND target_year = :yearNum ${monthFilterSql} ORDER BY updated_at DESC LIMIT 5`,
      { replacements: targetParams, type: sequelize.QueryTypes.SELECT }
    );
    if (Array.isArray(dbTargets) && dbTargets.length > 0) {
      dbDeadline = dbTargets.find(t => t.completion_deadline)?.completion_deadline || null;
      dbNotes = dbTargets.map(t => (t.notes || '').trim()).filter(Boolean).join(' | ');
    }
  } catch (noteErr) {
    console.warn('[SalesTarget Notify] notes lookup skipped:', noteErr.message);
  }

  const targetNotes = (node?.notes || dbNotes || '').trim();
  const targetAmount = Number(node?.targetAmount || 0);
  const achievedAmount = Number(node?.achievedAmount || 0);
  const achievementPercentage = node?.achievementPercentage ?? (targetAmount > 0 ? Math.round((achievedAmount / targetAmount) * 100) : 0);
  const status = node?.status || (targetAmount > 0 ? (achievementPercentage >= 100 ? 'Completed' : 'Active') : 'Not Set');
  const deadlineLabel = formatLongDate(node?.completionDeadline || dbDeadline) || formatLongDate(monthLastDay) || 'Not Set';
  const hqSummary = extractHoText(node?.headOffices, node?.stateName);

  const visited = new Set([resolvedUserId]);
  const teamRows = flattenHierarchyChildren(node?.children || [], 0, [], visited);
  const isTeamLead = teamRows.length > 0;
  const isStateRole = (userRow.role || '').toLowerCase().includes('state');
  const scopeLabel = isTeamLead
    ? `${periodLabel} | ${isStateRole ? 'State' : 'Team'} Target (${teamRows.length} Member${teamRows.length > 1 ? 's' : ''})`
    : `${periodLabel} | Individual Target`;

  // WhatsApp 8-variable payload mapped directly to the approved
  // sales_target_assignment template:
  // Hello {{1}},
  // Your sales target for *{{2}}* is assigned.
  // Territory / HQ: {{3}}
  // Sales Target: ₹{{4}}
  // Target Type: {{5}}
  // Target Period: {{6}}
  // Deadline: {{7}}
  // Status: {{8}}
  let breakdownVar = '';
  if (isTeamLead) {
    const items = [];
    let currentLen = 0;
    for (let i = 0; i < teamRows.length; i++) {
      const m = teamRows[i];
      const entry = `${i + 1}. ${m.name} (${m.role}, ${m.hqText}) - ${fmtInr(m.targetAmount)} (Ach ${fmtInr(m.achievedAmount)}, ${m.achievementPercentage}%)`;
      const sepLen = items.length > 0 ? 3 : 0;
      if (currentLen + sepLen + entry.length > 880) {
        const remaining = teamRows.length - i;
        items.push(`+${remaining} more team member${remaining > 1 ? 's' : ''}`);
        break;
      }
      items.push(entry);
      currentLen += sepLen + entry.length;
    }
    breakdownVar = `Team Summary (${teamRows.length} Members, Period: ${periodRangeText}): ${items.join(' • ')}`;
  } else if (targetNotes) {
    breakdownVar = `${targetNotes} | Period: ${periodRangeText} | Expected Achievement: 100%`;
  } else {
    breakdownVar = `Overall Sales Target across all products (${periodRangeText}) | Total Target Value: ${fmtInr(targetAmount)} | Expected Achievement: 100%`;
  }

  const targetAmountLabel = new Intl.NumberFormat('en-IN', {
    maximumFractionDigits: 0
  }).format(targetAmount);
  const targetType = isTeamLead
    ? `${isStateRole ? 'State' : 'Team'} Sales Target`
    : 'Individual Sales Target';

  const bodyVariables = [
    userRow.name,
    periodLabel,
    hqSummary,
    targetAmountLabel,
    targetType,
    periodLabel,
    deadlineLabel,
    status
  ];

  // Rich HTML email
  const teamTableHtml = isTeamLead
    ? `
      <h3 style="margin:24px 0 10px;font-size:15px;color:#111827;">Team Hierarchy Breakdown (${teamRows.length} Employees)</h3>
      <table style="width:100%;border-collapse:collapse;font-size:12px;border:1px solid #e5e7eb;">
        <thead>
          <tr style="background:#f3f4f6;color:#374151;text-align:left;">
            <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">Employee</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">Role</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">HQ(s)</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:right;">Target</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:right;">Achieved</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;text-align:right;">Progress</th>
            <th style="padding:8px 10px;border-bottom:1px solid #e5e7eb;">Status</th>
          </tr>
        </thead>
        <tbody>
          ${teamRows.map(m => {
            const indentPx = m.depth * 14;
            const prefix = m.depth > 0 ? '↳ ' : '';
            return `
              <tr style="border-bottom:1px solid #f3f4f6;">
                <td style="padding:8px 10px;padding-left:${10 + indentPx}px;font-weight:600;color:#111827;">
                  ${prefix}${escapeHtml(m.name)}${m.employeeCode ? ` <span style="color:#6b7280;font-weight:400;">(${escapeHtml(m.employeeCode)})</span>` : ''}
                </td>
                <td style="padding:8px 10px;color:#4b5563;">${escapeHtml(m.role)}</td>
                <td style="padding:8px 10px;color:#4b5563;">${escapeHtml(m.hqText)}</td>
                <td style="padding:8px 10px;text-align:right;font-weight:600;">${escapeHtml(fmtInr(m.targetAmount))}</td>
                <td style="padding:8px 10px;text-align:right;color:#047857;font-weight:600;">${escapeHtml(fmtInr(m.achievedAmount))}</td>
                <td style="padding:8px 10px;text-align:right;">${m.achievementPercentage}%</td>
                <td style="padding:8px 10px;">${escapeHtml(m.status)}</td>
              </tr>
            `;
          }).join('')}
        </tbody>
      </table>
    `
    : '';

  const html = `
    <div style="font-family:Arial,Helvetica,sans-serif;max-width:720px;margin:0 auto;border:1px solid #e5e7eb;border-radius:10px;overflow:hidden;background:#ffffff;">
      <div style="background:linear-gradient(135deg,#1e3a8a,#2563eb);padding:20px 24px;color:#ffffff;">
        <h2 style="margin:0;font-size:18px;">Sales Target Summary — ${escapeHtml(periodLabel)}</h2>
        <p style="margin:4px 0 0;font-size:13px;opacity:0.9;">${escapeHtml(userRow.name)} (${escapeHtml(userRow.role || 'Team Member')})${userRow.employee_code ? ` • Code: ${escapeHtml(userRow.employee_code)}` : ''}</p>
      </div>
      <div style="padding:20px 24px;color:#1f2937;">
        <p style="margin:0 0 14px;font-size:13px;">Hello <strong>${escapeHtml(userRow.name)}</strong>,</p>
        <p style="margin:0 0 16px;font-size:13px;">Here is your ${isTeamLead ? (isStateRole ? '<strong>State / Team Hierarchy</strong>' : '<strong>Team Hierarchy</strong>') : '<strong>Individual</strong>'} sales target report for <strong>${escapeHtml(periodLabel)}</strong>:</p>
        <table style="width:100%;border-collapse:collapse;background:#f9fafb;border:1px solid #e5e7eb;border-radius:8px;font-size:13px;">
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #e5e7eb;"><strong>Target Amount:</strong> ${escapeHtml(fmtInr(targetAmount))}</td>
            <td style="padding:10px 14px;border-bottom:1px solid #e5e7eb;"><strong>Achieved Amount:</strong> <span style="color:#047857;font-weight:700;">${escapeHtml(fmtInr(achievedAmount))}</span></td>
          </tr>
          <tr>
            <td style="padding:10px 14px;border-bottom:1px solid #e5e7eb;"><strong>Achievement %:</strong> ${achievementPercentage}%</td>
            <td style="padding:10px 14px;border-bottom:1px solid #e5e7eb;"><strong>Status:</strong> ${escapeHtml(status)}</td>
          </tr>
          <tr>
            <td style="padding:10px 14px;"><strong>Territory / HQ:</strong> ${escapeHtml(hqSummary)}</td>
            <td style="padding:10px 14px;"><strong>Deadline:</strong> ${escapeHtml(deadlineLabel)}</td>
          </tr>
        </table>
        ${teamTableHtml}
        <p style="margin:20px 0 0;font-size:12px;color:#6b7280;">Please review and plan your field activities accordingly to achieve 100% target.</p>
      </div>
    </div>
  `;

  const textLines = [
    `Sales Target Summary - ${scopeLabel}`,
    `Employee: ${userRow.name} (${userRow.role || 'Team Member'})`,
    `Territory / HQ: ${hqSummary}`,
    `Target: ${fmtInr(targetAmount)} | Achieved: ${fmtInr(achievedAmount)} (${achievementPercentage}%)`,
    `Deadline: ${deadlineLabel} | Status: ${status}`
  ];
  if (isTeamLead) {
    textLines.push('', `Team Breakdown (${teamRows.length} Members):`);
    teamRows.forEach((m, i) => {
      textLines.push(`${i + 1}. ${m.name} (${m.role}) [${m.hqText}]: Target ${fmtInr(m.targetAmount)} | Achieved ${fmtInr(m.achievedAmount)} (${m.achievementPercentage}%)`);
    });
  }

  return {
    user: userRow,
    periodLabel,
    scopeLabel,
    isTeamLead,
    teamCount: teamRows.length,
    subject: `Sales Target Summary (${periodLabel}) - ${userRow.name}${isTeamLead ? ' & Team' : ''}`,
    html,
    text: textLines.join('\n'),
    bodyVariables
  };
};

/**
 * POST /api/sales-targets/send-email
 * Sends individual or full hierarchy sales target summary using configured SMTP.
 */
const sendSalesTargetEmail = async (req, res) => {
  try {
    const sequelize = getSequelize(req);
    const models = getModels(req);
    const EmailService = require('../services/email.service');

    const ctx = await buildTargetNotificationContext(sequelize, req.body);
    const recipientEmail = (req.body.email || ctx.user.email || '').trim();
    if (!recipientEmail || !recipientEmail.includes('@')) {
      return res.status(400).json({
        success: false,
        message: `Valid email address is missing for ${ctx.user.name}`
      });
    }

    await EmailService.sendMail({
      to: recipientEmail,
      subject: ctx.subject,
      text: ctx.text,
      html: ctx.html,
      models
    });

    return res.json({
      success: true,
      message: `Target summary email sent to ${ctx.user.name} (${recipientEmail})`,
      data: {
        email: recipientEmail,
        teamCount: ctx.teamCount
      }
    });
  } catch (error) {
    console.error('Send sales target email error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to send sales target email'
    });
  }
};

/**
 * POST /api/sales-targets/send-whatsapp
 * Sends individual or full hierarchy sales target summary via configured WhatsApp API tool.
 */
const sendSalesTargetWhatsApp = async (req, res) => {
  try {
    const sequelize = getSequelize(req);
    const { sendTemplateNotification, getSettings } = require('../services/whatsappService');

    const ctx = await buildTargetNotificationContext(sequelize, req.body);
    const recipientPhone = (req.body.mobileNumber || ctx.user.mobile_number || '').trim();
    if (!recipientPhone) {
      return res.status(400).json({
        success: false,
        message: `Mobile number is missing for ${ctx.user.name}`
      });
    }

    const waSettings = getSettings();
    const campaignName =
      req.body.campaignName ||
      waSettings?.salesTarget?.campaignName ||
      process.env.WHATSAPP_SALES_TARGET_CAMPAIGN_NAME ||
      'sales_target_summary';
    const templateId =
      req.body.templateId ||
      waSettings?.salesTarget?.templateId ||
      process.env.WHATSAPP_SALES_TARGET_TEMPLATE_ID ||
      '';

    if (!templateId && !campaignName) {
      return res.status(400).json({
        success: false,
        message: 'Sales Target WhatsApp template is not configured. Configure it under WhatsApp -> Settings.'
      });
    }

    const waResult = await sendTemplateNotification({
      mobileNumber: recipientPhone,
      customerName: ctx.user.name,
      campaignName,
      templateId,
      bodyVariables: ctx.bodyVariables
    });

    return res.json({
      success: true,
      message: `Target summary sent on WhatsApp to ${ctx.user.name} (${waResult.phone})`,
      data: {
        phone: waResult.phone,
        provider: waResult.provider,
        teamCount: ctx.teamCount,
        variablesSent: ctx.bodyVariables
      }
    });
  } catch (error) {
    console.error('Send sales target WhatsApp error:', error);
    return res.status(error.message?.includes('not configured') ? 400 : 500).json({
      success: false,
      message: error.message || 'Failed to send sales target WhatsApp message'
    });
  }
};

module.exports = {
  getSecondarySalesTargets,
  getMySecondarySalesTargets,
  createSecondarySalesTarget,
  updateSecondarySalesTarget,
  deleteSecondarySalesTarget,
  getAllSalesTargets,
  getSalesTargetById,
  createSalesTarget,
  updateSalesTarget,
  deleteSalesTarget,
  getTargetsByUser,
  getMyTargets,
  updateTargetAchievement,
  getDashboardData,
  getSalesTargetHierarchy,
  sendSalesTargetEmail,
  sendSalesTargetWhatsApp
};
