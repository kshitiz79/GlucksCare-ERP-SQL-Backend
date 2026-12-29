const ensuredDatabases = new WeakSet();

const ensureRoleAllowancesColumn = async (sequelize) => {
  if (!sequelize || ensuredDatabases.has(sequelize)) return;
  try {
    await sequelize.query(
      `ALTER TABLE expense_settings ADD COLUMN IF NOT EXISTS role_allowances JSONB NOT NULL DEFAULT '{}'::jsonb;`
    );
    ensuredDatabases.add(sequelize);
  } catch (err) {
    console.warn('Could not ensure role_allowances column:', err.message);
  }
};

const ALLOWED_RATE_KEYS = [
  'rate_per_km',
  'head_office_amount',
  'ex_headquarters_amount',
  'outside_head_office_amount'
];

const sanitizeRoleAllowances = (raw) => {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const clean = {};
  Object.entries(raw).forEach(([role, vals]) => {
    const roleName = String(role || '').trim();
    if (!roleName || !vals || typeof vals !== 'object' || Array.isArray(vals)) return;
    const entry = {};
    ALLOWED_RATE_KEYS.forEach((key) => {
      const v = vals[key];
      if (v === undefined || v === null || v === '') return;
      const num = Number(v);
      if (Number.isFinite(num) && num >= 0) {
        entry[key] = parseFloat(num.toFixed(2));
      }
    });
    if (Object.keys(entry).length > 0) {
      clean[roleName] = entry;
    }
  });
  return clean;
};

const getAllExpenseSettings = async (req, res) => {
  try {
    const { ExpenseSetting } = req.app.get('models');
    await ensureRoleAllowancesColumn(req.app.get('sequelize'));
    const expenseSettings = await ExpenseSetting.findAll({ order: [['effective_date', 'DESC']] });
    res.json({
      success: true,
      count: expenseSettings.length,
      data: expenseSettings
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET expense setting by ID
const getExpenseSettingById = async (req, res) => {
  try {
    const { ExpenseSetting } = req.app.get('models');
    await ensureRoleAllowancesColumn(req.app.get('sequelize'));
    const expenseSetting = await ExpenseSetting.findByPk(req.params.id);
    if (!expenseSetting) {
      return res.status(404).json({
        success: false,
        message: 'Expense setting not found'
      });
    }
    res.json({
      success: true,
      data: expenseSetting
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// CREATE a new expense setting
const createExpenseSetting = async (req, res) => {
  try {
    const { ExpenseSetting } = req.app.get('models');
    await ensureRoleAllowancesColumn(req.app.get('sequelize'));
    const payload = { ...req.body };
    if (payload.role_allowances !== undefined || payload.roleAllowances !== undefined) {
      payload.role_allowances = sanitizeRoleAllowances(payload.role_allowances ?? payload.roleAllowances);
    }
    const expenseSetting = await ExpenseSetting.create(payload);
    res.status(201).json({
      success: true,
      data: expenseSetting
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};

// UPDATE an expense setting
const updateExpenseSetting = async (req, res) => {
  try {
    const { ExpenseSetting } = req.app.get('models');
    await ensureRoleAllowancesColumn(req.app.get('sequelize'));
    const expenseSetting = await ExpenseSetting.findByPk(req.params.id);
    if (!expenseSetting) {
      return res.status(404).json({
        success: false,
        message: 'Expense setting not found'
      });
    }
    
    const payload = { ...req.body };
    if (payload.role_allowances !== undefined || payload.roleAllowances !== undefined) {
      payload.role_allowances = sanitizeRoleAllowances(payload.role_allowances ?? payload.roleAllowances);
    }
    await expenseSetting.update(payload);
    res.json({
      success: true,
      data: expenseSetting
    });
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};

// DELETE an expense setting
const deleteExpenseSetting = async (req, res) => {
  try {
    const { ExpenseSetting } = req.app.get('models');
    const expenseSetting = await ExpenseSetting.findByPk(req.params.id);
    if (!expenseSetting) {
      return res.status(404).json({
        success: false,
        message: 'Expense setting not found'
      });
    }
    
    await expenseSetting.destroy();
    res.json({
      success: true,
      message: 'Expense setting deleted successfully'
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

module.exports = {
  getAllExpenseSettings,
  getExpenseSettingById,
  createExpenseSetting,
  updateExpenseSetting,
  deleteExpenseSetting
};