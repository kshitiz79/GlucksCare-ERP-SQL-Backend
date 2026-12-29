// Holiday Controller - PostgreSQL version adapted from MongoDB
const { Op } = require('sequelize');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const sanitizeStateIds = (input) => {
  if (!Array.isArray(input)) return [];
  return [...new Set(input.map((v) => String(v || '').trim()).filter((v) => UUID_RE.test(v)))];
};

const pad2 = (n) => String(n).padStart(2, '0');
const getDateRange = (year, month) => {
  const y = parseInt(year, 10);
  if (month) {
    const m = parseInt(month, 10);
    const lastDay = new Date(y, m, 0).getDate();
    return [`${y}-${pad2(m)}-01`, `${y}-${pad2(m)}-${pad2(lastDay)}`];
  }
  return [`${y}-01-01`, `${y}-12-31`];
};

/**
 * Get all holidays
 * GET /api/holidays
 */
const getAllHolidays = async (req, res) => {
  try {
    const { Holiday, User } = req.app.get('models');
    const { 
      year, 
      month, 
      type, 
      startDate, 
      endDate, 
      isActive,
      religion,
      userState,
      state,
      all
    } = req.query;
    
    let whereClause = {};
    const andConditions = [];
    
    if (isActive !== undefined) {
      whereClause.is_active = isActive === 'true';
    }
    
    if (type) {
      whereClause.type = type;
    }
    
    // Date filtering (DATEONLY strings prevent UTC/IST day-shift bugs)
    if (month && year) {
      whereClause.date = { [Op.between]: getDateRange(year, month) };
    } else if (year) {
      whereClause.date = { [Op.between]: getDateRange(year) };
    } else if (startDate && endDate) {
      whereClause.date = {
        [Op.between]: [String(startDate).slice(0, 10), String(endDate).slice(0, 10)]
      };
    }

    // Filter by state (matches empty applicable_states = Pan-India OR contains state UUID)
    const targetState = userState || state;
    if (all !== 'true' && targetState && UUID_RE.test(String(targetState))) {
      andConditions.push({
        [Op.or]: [
          { applicable_states: { [Op.eq]: [] } },
          { applicable_states: { [Op.is]: null } },
          { applicable_states: { [Op.contains]: [String(targetState)] } }
        ]
      });
    }
    
    // Filter by religion based on user token or query parameter
    const targetReligion = religion || (req.user ? req.user.religion : null);
    if (all !== 'true' && targetReligion && targetReligion.toLowerCase() !== 'all') {
      andConditions.push({
        [Op.or]: [
          { religion: 'All' },
          { religion: null },
          { religion: '' },
          { religion: { [Op.iLike]: targetReligion } }
        ]
      });
    }

    if (andConditions.length > 0) {
      whereClause[Op.and] = andConditions;
    }
    
    const holidays = await Holiday.findAll({
      where: whereClause,
      include: [
        {
          model: User,
          as: 'Creator',
          attributes: ['id', 'name', 'email']
        },
        {
          model: User,
          as: 'Updater',
          attributes: ['id', 'name', 'email']
        }
      ],
      order: [['date', 'ASC']]
    });
    
    res.json({
      success: true,
      data: holidays
    });
  } catch (error) {
    console.error('Get holidays error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * Get holiday by ID
 * GET /api/holidays/:id
 */
const getHolidayById = async (req, res) => {
  try {
    const { Holiday, User } = req.app.get('models');
    
    const holiday = await Holiday.findByPk(req.params.id, {
      include: [
        {
          model: User,
          as: 'Creator',
          attributes: ['id', 'name', 'email']
        },
        {
          model: User,
          as: 'Updater',
          attributes: ['id', 'name', 'email']
        }
      ]
    });
    
    if (!holiday) {
      return res.status(404).json({
        success: false,
        message: 'Holiday not found'
      });
    }
    
    res.json({
      success: true,
      data: holiday
    });
  } catch (error) {
    console.error('Get holiday by ID error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * Create new holiday
 * POST /api/holidays
 */
const createHoliday = async (req, res) => {
  try {
    const { Holiday } = req.app.get('models');
    
    // Only Admin and Super Admin can create holidays
    if (!['Admin', 'Super Admin'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. Only Admin can create holidays'
      });
    }
    
    const holidayData = {
      ...req.body,
      created_by: req.user.id
    };
    
    // Handle empty string for recurring_type - convert to null
    if (holidayData.recurringType === '' || holidayData.recurringType === null) {
      holidayData.recurring_type = null;
    } else {
      holidayData.recurring_type = holidayData.recurringType;
    }
    
    // If not recurring, ensure recurring_type is null
    if (!holidayData.isRecurring) {
      holidayData.recurring_type = null;
    }
    
    // Map frontend field names to database field names
    holidayData.is_recurring = holidayData.isRecurring;
    holidayData.is_optional = holidayData.isOptional;
    holidayData.max_optional_takers = holidayData.maxOptionalTakers;
    holidayData.is_active = holidayData.isActive !== undefined ? holidayData.isActive : true;
    holidayData.applicable_states = sanitizeStateIds(holidayData.applicableStates ?? holidayData.applicable_states);
    holidayData.applicable_roles = Array.isArray(holidayData.applicableRoles ?? holidayData.applicable_roles)
      ? (holidayData.applicableRoles ?? holidayData.applicable_roles)
      : [];
    holidayData.religion = holidayData.religion || 'All';
    
    const holiday = await Holiday.create(holidayData);
    
    // Fetch the created holiday with associations
    const populatedHoliday = await Holiday.findByPk(holiday.id, {
      include: [
        {
          model: req.app.get('models').User,
          as: 'Creator',
          attributes: ['id', 'name', 'email']
        }
      ]
    });
    
    res.status(201).json({
      success: true,
      message: 'Holiday created successfully',
      data: populatedHoliday
    });
  } catch (error) {
    console.error('Create holiday error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * Update holiday
 * PUT /api/holidays/:id
 */
const updateHoliday = async (req, res) => {
  try {
    const { Holiday, User } = req.app.get('models');
    
    // Only Admin and Super Admin can update holidays
    if (!['Admin', 'Super Admin'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. Only Admin can update holidays'
      });
    }
    
    const updateData = {
      ...req.body,
      updated_by: req.user.id
    };
    
    // Handle empty string for recurring_type - convert to null
    if (updateData.recurringType === '' || updateData.recurringType === null) {
      updateData.recurring_type = null;
    } else {
      updateData.recurring_type = updateData.recurringType;
    }
    
    // If not recurring, ensure recurring_type is null
    if (!updateData.isRecurring) {
      updateData.recurring_type = null;
    }
    
    // Map frontend field names to database field names
    if (updateData.isRecurring !== undefined) updateData.is_recurring = updateData.isRecurring;
    if (updateData.isOptional !== undefined) updateData.is_optional = updateData.isOptional;
    if (updateData.maxOptionalTakers !== undefined) updateData.max_optional_takers = updateData.maxOptionalTakers;
    if (updateData.isActive !== undefined) updateData.is_active = updateData.isActive;
    if (updateData.applicableStates !== undefined || updateData.applicable_states !== undefined) {
      updateData.applicable_states = sanitizeStateIds(updateData.applicableStates ?? updateData.applicable_states);
    }
    if (updateData.applicableRoles !== undefined) updateData.applicable_roles = updateData.applicableRoles;
    if (updateData.religion !== undefined) updateData.religion = updateData.religion || 'All';
    
    const [updatedCount] = await Holiday.update(updateData, {
      where: { id: req.params.id }
    });
    
    if (updatedCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Holiday not found'
      });
    }
    
    const holiday = await Holiday.findByPk(req.params.id, {
      include: [
        {
          model: User,
          as: 'Creator',
          attributes: ['id', 'name', 'email']
        },
        {
          model: User,
          as: 'Updater',
          attributes: ['id', 'name', 'email']
        }
      ]
    });
    
    res.json({
      success: true,
      message: 'Holiday updated successfully',
      data: holiday
    });
  } catch (error) {
    console.error('Update holiday error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * Delete holiday
 * DELETE /api/holidays/:id
 */
const deleteHoliday = async (req, res) => {
  try {
    const { Holiday } = req.app.get('models');
    
    // Only Admin and Super Admin can delete holidays
    if (!['Admin', 'Super Admin'].includes(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied. Only Admin can delete holidays'
      });
    }
    
    const deletedCount = await Holiday.destroy({
      where: { id: req.params.id }
    });
    
    if (deletedCount === 0) {
      return res.status(404).json({
        success: false,
        message: 'Holiday not found'
      });
    }
    
    res.json({
      success: true,
      message: 'Holiday deleted successfully'
    });
  } catch (error) {
    console.error('Delete holiday error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * Get holidays for calendar view
 * GET /api/holidays/calendar
 */
const getHolidaysForCalendar = async (req, res) => {
  try {
    const { Holiday } = req.app.get('models');
    const { 
      year = new Date().getFullYear(),
      userState,
      state,
      userRole,
      type,
      religion,
      all
    } = req.query;
    
    let whereClause = {
      date: {
        [Op.between]: getDateRange(year)
      },
      is_active: true
    };
    const andConditions = [];
    
    // Add type filter if provided
    if (type) {
      whereClause.type = type;
    }
    
    // Add state filter (empty/null applicable_states = Pan-India / All States)
    const targetState = userState || state;
    if (all !== 'true' && targetState && UUID_RE.test(String(targetState))) {
      andConditions.push({
        [Op.or]: [
          { applicable_states: { [Op.eq]: [] } },
          { applicable_states: { [Op.is]: null } },
          { applicable_states: { [Op.contains]: [String(targetState)] } }
        ]
      });
    }
    
    // Add role filter (combined with AND against state & religion)
    if (all !== 'true' && userRole) {
      andConditions.push({
        [Op.or]: [
          { applicable_roles: { [Op.eq]: [] } },
          { applicable_roles: { [Op.is]: null } },
          { applicable_roles: { [Op.contains]: [userRole] } }
        ]
      });
    }

    // Filter by religion based on query parameter or user token
    const targetReligion = religion || (req.user ? req.user.religion : null);
    if (all !== 'true' && targetReligion && targetReligion.toLowerCase() !== 'all') {
      andConditions.push({
        [Op.or]: [
          { religion: 'All' },
          { religion: null },
          { religion: '' },
          { religion: { [Op.iLike]: targetReligion } }
        ]
      });
    }

    if (andConditions.length > 0) {
      whereClause[Op.and] = andConditions;
    }
    
    const holidays = await Holiday.findAll({
      where: whereClause,
      order: [['date', 'ASC']]
    });
    
    // Format for calendar
    const calendarEvents = holidays.map(holiday => ({
      id: holiday.id,
      title: holiday.name,
      date: holiday.date,
      type: holiday.type,
      religion: holiday.religion || 'All',
      applicableStates: Array.isArray(holiday.applicable_states) ? holiday.applicable_states : [],
      applicableRoles: Array.isArray(holiday.applicable_roles) ? holiday.applicable_roles : [],
      description: holiday.description,
      color: holiday.color,
      isOptional: holiday.is_optional,
      isRecurring: holiday.is_recurring,
      recurringType: holiday.recurring_type || null
    }));
    
    res.json({
      success: true,
      data: calendarEvents
    });
  } catch (error) {
    console.error('Get holidays for calendar error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * Get current user info (for debugging)
 * GET /api/holidays/debug/user
 */
const getCurrentUser = async (req, res) => {
  try {
    res.json({
      success: true,
      data: {
        id: req.user.id,
        name: req.user.name,
        role: req.user.role,
        email: req.user.email
      }
    });
  } catch (error) {
    console.error('Get current user error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

/**
 * Check if date is holiday
 * GET /api/holidays/check/:date
 */
const checkHoliday = async (req, res) => {
  try {
    const { Holiday } = req.app.get('models');
    const { date } = req.params;
    const { userState, userRole, religion, all } = req.query;
    
    const checkDateStr = String(date).slice(0, 10);
    let whereClause = {
      date: checkDateStr,
      is_active: true
    };
    const andConditions = [];
    
    // Add state filter (combined with AND)
    if (all !== 'true' && userState && UUID_RE.test(String(userState))) {
      andConditions.push({
        [Op.or]: [
          { applicable_states: { [Op.eq]: [] } },
          { applicable_states: { [Op.is]: null } },
          { applicable_states: { [Op.contains]: [String(userState)] } }
        ]
      });
    }
    
    // Add role filter (combined with AND)
    if (all !== 'true' && userRole) {
      andConditions.push({
        [Op.or]: [
          { applicable_roles: { [Op.eq]: [] } },
          { applicable_roles: { [Op.is]: null } },
          { applicable_roles: { [Op.contains]: [userRole] } }
        ]
      });
    }

    // Filter by religion based on user token or query parameter
    const targetReligion = religion || (req.user ? req.user.religion : null);
    if (all !== 'true' && targetReligion && targetReligion.toLowerCase() !== 'all') {
      andConditions.push({
        [Op.or]: [
          { religion: 'All' },
          { religion: null },
          { religion: '' },
          { religion: { [Op.iLike]: targetReligion } }
        ]
      });
    }

    if (andConditions.length > 0) {
      whereClause[Op.and] = andConditions;
    }
    
    const holidays = await Holiday.findAll({
      where: whereClause
    });
    
    res.json({
      success: true,
      data: {
        date: checkDateStr,
        isHoliday: holidays.length > 0,
        holidays: holidays.map(h => ({
          id: h.id,
          name: h.name,
          type: h.type,
          religion: h.religion || 'All',
          applicableStates: Array.isArray(h.applicable_states) ? h.applicable_states : [],
          isOptional: h.is_optional
        }))
      }
    });
  } catch (error) {
    console.error('Check holiday error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

module.exports = {
  getAllHolidays,
  getHolidayById,
  createHoliday,
  updateHoliday,
  deleteHoliday,
  getHolidaysForCalendar,
  checkHoliday,
  getCurrentUser
};