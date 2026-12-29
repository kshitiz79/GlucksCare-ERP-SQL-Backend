const cloudinary = require('../config/cloudinary');
const nodemailer = require('nodemailer');
const jwt = require('jsonwebtoken');
const { isMsrRole } = require('../constants/roles');

// Helper function to upload image to Cloudinary
const uploadToCloudinary = async (imageData, isBase64 = true) => {
  try {
    let uploadData;

    if (isBase64) {
      // Handle base64 data
      uploadData = imageData;
    } else {
      // Handle buffer data from multer
      uploadData = `data:${imageData.mimetype};base64,${imageData.buffer.toString('base64')}`;
    }

    const result = await cloudinary.uploader.upload(uploadData, {
      folder: 'expenses',
      resource_type: 'auto'
    });

    return result.secure_url;
  } catch (error) {
    console.error('Cloudinary upload error:', error);
    throw new Error('Failed to upload image to Cloudinary');
  }
};

// GET all expenses
const getAllExpenses = async (req, res) => {
  try {
    const { Expense, User } = req.app.get('models');
    const { Op } = require('sequelize');
    const { userId, lean, includeInactive, startDate, endDate, status, category, paymentStatus, limit } = req.query;

    let whereClause = {};

    // Role-based scoping:
    // Regular users (MRs) can only view their own expenses
    const loggedInUser = req.user;
    const isFullAccessRole = loggedInUser && (
      ['Super Admin', 'Admin', 'admin', 'super admin', 'superadmin', 'Opps Team', 'Accounts'].includes(loggedInUser.role) ||
      (typeof loggedInUser.role === 'string' && loggedInUser.role.toLowerCase().includes('admin'))
    );

    if (!isFullAccessRole && isMsrRole(loggedInUser?.role)) {
      whereClause.user_id = loggedInUser.id;
    } else if (userId) {
      whereClause.user_id = userId;
    }

    // Server-side date window filtering (prevents scanning whole year unnecessarily)
    if (startDate && endDate) {
      whereClause.date = { [Op.between]: [startDate, endDate] };
    } else if (startDate) {
      whereClause.date = { [Op.gte]: startDate };
    } else if (endDate) {
      whereClause.date = { [Op.lte]: endDate };
    }

    if (status && status !== 'all') {
      whereClause.status = status;
    }
    if (category && category !== 'all') {
      whereClause.category = category;
    }
    if (paymentStatus && paymentStatus !== 'all') {
      whereClause.payment_status = paymentStatus;
    }

    const isLean = lean === 'true' || (lean !== 'false' && !userId && isFullAccessRole);

    const findOptions = {
      where: whereClause,
      order: [['date', 'DESC'], ['created_at', 'DESC']]
    };
    if (limit && parseInt(limit, 10) > 0) {
      findOptions.limit = Math.min(parseInt(limit, 10), 10000);
    }

    // By default, filter out expenses from inactive users when viewing overall expenses dashboard
    const shouldFilterActiveOnly = !userId && includeInactive !== 'true';

    const userInclude = {
      model: User,
      as: 'UserInfo',
      attributes: ['id', 'name', 'email', 'role', 'head_office_id', 'is_active']
    };

    if (shouldFilterActiveOnly) {
      userInclude.where = { is_active: true };
      userInclude.required = true;
    }

    if (isLean) {
      findOptions.attributes = [
        'id', 'user_id', 'user_name', 'category', 'status', 'amount',
        'date', 'end_date', 'payment_status', 'payment_date', 'payment_month_year',
        'created_at'
      ];
    }

    findOptions.include = [userInclude];
    findOptions.raw = true;
    findOptions.nest = true;

    const expenses = await Expense.findAll(findOptions);

    // Gather unique user_ids and dates from expenses to attach confirmed visit counts and Head Office names
    const userIds = [...new Set(expenses.map(e => e.user_id).filter(Boolean))];
    const dates = [...new Set(expenses.map(e => {
      if (!e.date) return null;
      if (typeof e.date === 'string') return e.date.split('T')[0];
      try { return new Date(e.date).toISOString().split('T')[0]; } catch(err) { return null; }
    }).filter(Boolean))];

    const visitMap = {};
    const userHqMap = {};
    const sequelize = req.app.get('sequelize');
    const shouldFetchVisits = req.query.includeVisits === 'true' || !isLean;

    if (userIds.length > 0 && sequelize) {
      const sortedDates = dates.slice().sort();
      const minDate = sortedDates[0];
      const maxDate = sortedDates[sortedDates.length - 1];
      const userIdList = userIds.map(String);
      const userIdSet = new Set(userIdList);

      const hqPromise = sequelize.query(
        `
        SELECT uho.user_id::text AS user_id, ho.id::text AS hq_id, ho.name AS hq_name
        FROM user_head_offices uho
        JOIN head_offices ho ON uho.head_office_id = ho.id
        WHERE uho.user_id IN (:userIds)
        UNION
        SELECT u.id::text AS user_id, ho.id::text AS hq_id, ho.name AS hq_name
        FROM users u
        JOIN head_offices ho ON u.head_office_id = ho.id
        WHERE u.id IN (:userIds)
        `,
        {
          replacements: { userIds: userIdList },
          type: sequelize.QueryTypes.SELECT
        }
      ).catch(hqErr => {
        console.warn('Error fetching user head offices in getAllExpenses:', hqErr.message);
        return [];
      });

      // Use index-friendly UUID + date range predicates instead of scanning all users
      const visitPromise = (shouldFetchVisits && minDate && maxDate) ? sequelize.query(
        `
        SELECT 'doctor' AS type, user_id::text AS user_id, date::text, COUNT(*)::int AS count
        FROM doctor_visits
        WHERE user_id IN (:userIds) AND date >= :minDate AND date <= :maxDate AND confirmed = true
        GROUP BY user_id, date
        UNION ALL
        SELECT 'chemist' AS type, user_id::text AS user_id, date::text, COUNT(*)::int AS count
        FROM chemist_visits
        WHERE user_id IN (:userIds) AND date >= :minDate AND date <= :maxDate AND confirmed = true
        GROUP BY user_id, date
        UNION ALL
        SELECT 'stockist' AS type, user_id::text AS user_id, date::text, COUNT(*)::int AS count
        FROM stockist_visits
        WHERE user_id IN (:userIds) AND date >= :minDate AND date <= :maxDate AND confirmed = true
        GROUP BY user_id, date;
        `,
        {
          replacements: { userIds: userIdList, minDate, maxDate },
          type: sequelize.QueryTypes.SELECT
        }
      ).catch(err => {
        console.error('Error fetching batch visits for expenses in getAllExpenses:', err);
        return [];
      }) : Promise.resolve([]);

      const [hqRows, vRows] = await Promise.all([hqPromise, visitPromise]);

      hqRows.forEach(r => {
        const uid = String(r.user_id);
        if (!userHqMap[uid]) userHqMap[uid] = [];
        if (r.hq_name && !userHqMap[uid].includes(r.hq_name)) {
          userHqMap[uid].push(r.hq_name);
        }
      });

      vRows.forEach(r => {
        if (!userIdSet.has(String(r.user_id))) return;
        const d = r.date ? r.date.split('T')[0] : '';
        const key = `${r.user_id}_${d}`;
        if (!visitMap[key]) {
          visitMap[key] = { doctor: 0, chemist: 0, stockist: 0, total: 0 };
        }
        const cnt = Number(r.count) || 0;
        if (r.type === 'doctor') visitMap[key].doctor += cnt;
        else if (r.type === 'chemist') visitMap[key].chemist += cnt;
        else if (r.type === 'stockist') visitMap[key].stockist += cnt;
        visitMap[key].total += cnt;
      });
    }

    // Transform the response to match frontend expectations
    const transformedExpenses = expenses.map(expenseObj => {
      const dStr = expenseObj.date ? (typeof expenseObj.date === 'string' ? expenseObj.date.split('T')[0] : new Date(expenseObj.date).toISOString().split('T')[0]) : '';
      const vKey = `${expenseObj.user_id}_${dStr}`;
      const visits = visitMap[vKey] || { doctor: 0, chemist: 0, stockist: 0, total: 0 };
      const hqNames = userHqMap[String(expenseObj.user_id)] || [];

      const travelDetails = Array.isArray(expenseObj.travel_details)
        ? expenseObj.travel_details.map(leg => ({ ...leg, km: Number(leg.km) || 0 }))
        : (typeof expenseObj.travel_details === 'string'
            ? (() => { try { const parsed = JSON.parse(expenseObj.travel_details); return Array.isArray(parsed) ? parsed.map(leg => ({ ...leg, km: Number(leg.km) || 0 })) : []; } catch(e) { return []; } })()
            : []);

      const calculatedKm = travelDetails.reduce((sum, leg) => sum + (Number(leg.km) || 0), 0);
      const totalDistanceKm = Number(expenseObj.total_distance_km) || calculatedKm || 0;
      const hasUserInfo = expenseObj.UserInfo && expenseObj.UserInfo.id;

      return {
        ...expenseObj,
        _id: expenseObj.id, // For compatibility with frontend
        user: expenseObj.user_id,
        userName: expenseObj.user_name || (hasUserInfo ? expenseObj.UserInfo.name : 'Unknown User'),
        userIsActive: hasUserInfo ? expenseObj.UserInfo.is_active : true,
        totalDistanceKm: totalDistanceKm,
        total_distance_km: totalDistanceKm,
        ratePerKm: expenseObj.rate_per_km,
        amount: expenseObj.amount,
        travelDetails: travelDetails,
        travel_details: travelDetails,
        dailyAllowanceType: expenseObj.daily_allowance_type,
        visits: visits,
        UserInfo: hasUserInfo ? {
          id: expenseObj.UserInfo.id,
          name: expenseObj.UserInfo.name,
          role: expenseObj.UserInfo.role,
          headOfficeName: expenseObj.UserInfo.headOfficeName || expenseObj.UserInfo.head_office_name || hqNames[0] || undefined,
          headOffices: hqNames,
          is_active: expenseObj.UserInfo.is_active
        } : undefined
      };
    });

    res.json(transformedExpenses);
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET fast aggregated confirmed visits summary by date for an employee (Doctor, Chemist, Stockist)
const getUserVisitsSummary = async (req, res) => {
  try {
    const { userId } = req.params;
    const { startDate, endDate } = req.query;
    const sequelize = req.app.get('sequelize');

    if (!userId) {
      return res.status(400).json({ success: false, message: 'User ID is required' });
    }

    let dateWhere = '';
    const replacements = { userId };
    if (startDate) {
      dateWhere += ' AND date >= :startDate';
      replacements.startDate = startDate;
    }
    if (endDate) {
      dateWhere += ' AND date <= :endDate';
      replacements.endDate = endDate;
    }

    const query = `
      SELECT 'doctor' AS type, date::text, COUNT(*)::int AS count
      FROM doctor_visits
      WHERE user_id::text = :userId AND confirmed = true ${dateWhere}
      GROUP BY date
      UNION ALL
      SELECT 'chemist' AS type, date::text, COUNT(*)::int AS count
      FROM chemist_visits
      WHERE user_id::text = :userId AND confirmed = true ${dateWhere}
      GROUP BY date
      UNION ALL
      SELECT 'stockist' AS type, date::text, COUNT(*)::int AS count
      FROM stockist_visits
      WHERE user_id::text = :userId AND confirmed = true ${dateWhere}
      GROUP BY date;
    `;

    const rows = await sequelize.query(query, {
      replacements,
      type: sequelize.QueryTypes.SELECT
    });

    const dateMap = {};
    rows.forEach(r => {
      const d = r.date ? r.date.split('T')[0] : '';
      if (!d) return;
      if (!dateMap[d]) {
        dateMap[d] = { doctorConfirmed: 0, chemistConfirmed: 0, stockistConfirmed: 0, totalConfirmed: 0 };
      }
      const count = Number(r.count) || 0;
      if (r.type === 'doctor') dateMap[d].doctorConfirmed += count;
      else if (r.type === 'chemist') dateMap[d].chemistConfirmed += count;
      else if (r.type === 'stockist') dateMap[d].stockistConfirmed += count;
      dateMap[d].totalConfirmed += count;
    });

    res.json({
      success: true,
      data: dateMap
    });
  } catch (error) {
    console.error('Error in getUserVisitsSummary:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// GET expense by ID
const getExpenseById = async (req, res) => {
  try {
    const { Expense, User } = req.app.get('models');
    const expense = await Expense.findByPk(req.params.id, {
      include: [{
        model: User,
        as: 'UserInfo',
        attributes: ['id', 'name', 'email']
      }]
    });

    if (!expense) {
      return res.status(404).json({
        success: false,
        message: 'Expense record not found'
      });
    }

    // Role-based authorization: regular users (MSR) can only view their own expense
    if (req.user && isMsrRole(req.user.role) && expense.user_id !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Access denied - you can only view your own expenses'
      });
    }

    // Transform the response
    const expenseObj = expense.toJSON();
    const transformedExpense = {
      ...expenseObj,
      _id: expenseObj.id,
      user: expenseObj.user_id,
      userName: expenseObj.user_name || (expenseObj.UserInfo ? expenseObj.UserInfo.name : 'Unknown User'),
      totalDistanceKm: expenseObj.total_distance_km,
      ratePerKm: expenseObj.rate_per_km,
      amount: expenseObj.amount,
      travelDetails: expenseObj.travel_details ? expenseObj.travel_details.map(leg => ({ ...leg, km: Number(leg.km) || 0 })) : [],
      dailyAllowanceType: expenseObj.daily_allowance_type,
      UserInfo: undefined
    };

    res.json({
      success: true,
      data: transformedExpense
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// CREATE a new expense
const createExpense = async (req, res) => {
  try {
    const { Expense, User, ExpenseSetting } = req.app.get('models');
    const {
      userId,
      category,
      description,
      bill,
      status = 'pending',
      travelDetails,
      dailyAllowanceType,
      date,
      endDate
    } = req.body;

    // Get user info
    const user = await User.findByPk(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Get active expense settings for this date
    const { Op } = require('sequelize');
    const expenseDate = date || new Date().toISOString().split('T')[0];

    // Check if a Travel Allowance (TA) or Daily Allowance (DA) already exists for this date and is not rejected
    if (category === 'travel' || category === 'daily') {
      const existingExpense = await Expense.findOne({
        where: {
          user_id: userId,
          category,
          date: expenseDate,
          status: { [Op.ne]: 'rejected' }
        }
      });
      if (existingExpense) {
        const categoryLabel = category === 'travel' ? 'Travel Allowance (TA)' : 'Daily Allowance (DA)';
        return res.status(400).json({
          success: false,
          message: `You have already submitted a ${categoryLabel} expense for this date.`
        });
      }
    }

    // Cross validation for tA and DA HO
    if (category === 'travel') {
      const existingHeadOfficeDA = await Expense.findOne({
        where: {
          user_id: userId,
          category: 'daily',
          daily_allowance_type: 'headoffice',
          date: expenseDate,
          status: { [Op.ne]: 'rejected' }
        }
      });
      if (existingHeadOfficeDA) {
        return res.status(400).json({
          success: false,
          message: 'You cannot submit a Travel Allowance (TA) because you have already submitted a Head Office Daily Allowance (DA) for this date. TA can be only add in ex and out of station'
        });
      }
    }

    if (category === 'daily' && dailyAllowanceType === 'headoffice') {
      const existingTA = await Expense.findOne({
        where: {
          user_id: userId,
          category: 'travel',
          date: expenseDate,
          status: { [Op.ne]: 'rejected' }
        }
      });
      if (existingTA) {
        return res.status(400).json({
          success: false,
          message: 'You cannot submit a Head Office Daily Allowance (DA) because you have already submitted a Travel Allowance (TA) for this date.'
        });
      }
    }

    const settings = await ExpenseSetting.findOne({
      where: {
        effective_date: {
          [Op.lte]: expenseDate
        }
      },
      order: [['effective_date', 'DESC']]
    }) || {
      rate_per_km: 2.40,
      head_office_amount: 150,
      ex_headquarters_amount: 175,
      outside_head_office_amount: 175
    };

    // Handle bill upload to Cloudinary
    let billUrl = '';
    if (bill) {
      try {
        billUrl = await uploadToCloudinary(bill, true);
      } catch (uploadError) {
        return res.status(400).json({
          success: false,
          message: uploadError.message
        });
      }
    }

    // Handle file upload from multer (if file is uploaded via form-data)
    if (req.file) {
      try {
        billUrl = await uploadToCloudinary(req.file, false);
      } catch (uploadError) {
        return res.status(400).json({
          success: false,
          message: uploadError.message
        });
      }
    }

    // Enforce bill upload requirement for extra category
    if (category === 'extra' && !billUrl) {
      return res.status(400).json({
        success: false,
        message: 'Bill upload is required for Extra expenses (gifts/materialistic items).'
      });
    }

const resolveRoleRates = (settings, userRole) => {
  const base = {
    rate_per_km: Number(settings?.rate_per_km ?? 2.40),
    head_office_amount: Number(settings?.head_office_amount ?? 150),
    ex_headquarters_amount: Number(settings?.ex_headquarters_amount ?? 175),
    outside_head_office_amount: Number(settings?.outside_head_office_amount ?? 175)
  };
  const roleMap = settings?.role_allowances;
  if (!roleMap || typeof roleMap !== 'object' || !userRole) return base;

  const normalized = String(userRole).trim().toLowerCase();
  const lookupCandidates = [String(userRole).trim()];
  if (normalized === 'user') lookupCandidates.push('MSR');
  if (normalized === 'area manager') lookupCandidates.push('ASM');
  if (normalized === 'zonal manager') lookupCandidates.push('RSM');
  if (normalized === 'state head') lookupCandidates.push('RSM');

  const keyByLower = {};
  Object.keys(roleMap).forEach((k) => {
    keyByLower[String(k).trim().toLowerCase()] = k;
  });

  for (const cand of lookupCandidates) {
    const matchedKey = keyByLower[cand.toLowerCase()];
    if (matchedKey && roleMap[matchedKey] && typeof roleMap[matchedKey] === 'object') {
      const override = roleMap[matchedKey];
      return {
        rate_per_km: override.rate_per_km !== undefined && override.rate_per_km !== null && override.rate_per_km !== '' ? Number(override.rate_per_km) : base.rate_per_km,
        head_office_amount: override.head_office_amount !== undefined && override.head_office_amount !== null && override.head_office_amount !== '' ? Number(override.head_office_amount) : base.head_office_amount,
        ex_headquarters_amount: override.ex_headquarters_amount !== undefined && override.ex_headquarters_amount !== null && override.ex_headquarters_amount !== '' ? Number(override.ex_headquarters_amount) : base.ex_headquarters_amount,
        outside_head_office_amount: override.outside_head_office_amount !== undefined && override.outside_head_office_amount !== null && override.outside_head_office_amount !== '' ? Number(override.outside_head_office_amount) : base.outside_head_office_amount
      };
    }
  }
  return base;
};

    // Calculate amount based on category
    const effectiveRates = resolveRoleRates(settings, user?.role);
    let computedAmount = 0;
    let totalDistance = 0;
    let ratePerKm = effectiveRates.rate_per_km;

    // Check if client explicitly provided an amount (trust client side value for all expenses, including 0.0)
    const hasExplicitAmount = req.body.amount !== undefined &&
                              req.body.amount !== null &&
                              req.body.amount !== '' &&
                              !isNaN(Number(req.body.amount));

    if (hasExplicitAmount) {
      // Trust client side value when explicitly provided (for all expense categories, including 0.0)
      computedAmount = Number(req.body.amount);
      if (category === 'travel' && Array.isArray(travelDetails) && travelDetails.length > 0) {
        totalDistance = travelDetails.reduce((sum, leg) => sum + (Number(leg.km) || 0), 0);
      }
    } else if (category === 'extra') {
      computedAmount = 0;
    } else if (category === 'travel' && Array.isArray(travelDetails) && travelDetails.length > 0) {
      // Auto-calculate for Standard Travel Expense
      totalDistance = travelDetails.reduce((sum, leg) => sum + (Number(leg.km) || 0), 0);
      computedAmount = totalDistance * ratePerKm;
    } else if (category === 'daily') {
      // Auto-calculate for Daily Allowance (role-based override with default fallback)
      if (dailyAllowanceType === 'headoffice') {
        computedAmount = effectiveRates.head_office_amount;
      } else if (dailyAllowanceType === 'ex-headquarters') {
        computedAmount = effectiveRates.ex_headquarters_amount;
      } else {
        computedAmount = effectiveRates.outside_head_office_amount;
      }
    }

    const expenseData = {
      user_id: userId,
      user_name: user.name,
      category,
      description,
      bill: billUrl,
      status,
      amount: computedAmount,
      travel_details: category === 'travel' ? travelDetails.map(leg => ({ ...leg, km: parseInt(leg.km, 10) || 0 })) : [],
      rate_per_km: ratePerKm,
      total_distance_km: totalDistance,
      daily_allowance_type: category === 'daily' ? dailyAllowanceType : null,
      date: date || new Date().toISOString().split('T')[0],
      end_date: endDate || null,
      edit_count: 0
    };

    const expense = await Expense.create(expenseData);

    // Transform response
    const expenseObj = expense.toJSON();
    const transformedExpense = {
      ...expenseObj,
      _id: expenseObj.id,
      user: expenseObj.user_id,
      userName: expenseObj.user_name,
      totalDistanceKm: expenseObj.total_distance_km,
      ratePerKm: expenseObj.rate_per_km,
      amount: expenseObj.amount,
      travelDetails: expenseObj.travel_details ? expenseObj.travel_details.map(leg => ({ ...leg, km: Number(leg.km) || 0 })) : [],
      dailyAllowanceType: expenseObj.daily_allowance_type
    };

    res.status(201).json(transformedExpense);
  } catch (error) {
    console.error('Create expense error:', error);
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};

// UPDATE an expense
const updateExpense = async (req, res) => {
  try {
    const { Expense, ExpenseSetting, User } = req.app.get('models');
    const {
      userId,
      category,
      description,
      bill,
      travelDetails,
      dailyAllowanceType,
      amount
    } = req.body;

    const expense = await Expense.findByPk(req.params.id);
    if (!expense) {
      return res.status(404).json({
        success: false,
        message: 'Expense record not found'
      });
    }

    // Role-based authorization: regular users (MSR) can only edit their own pending expense
    if (req.user && isMsrRole(req.user.role)) {
      if (expense.user_id !== req.user.id) {
        return res.status(403).json({
          success: false,
          message: 'Access denied - you can only edit your own expenses'
        });
      }
      if (expense.status !== 'pending') {
        return res.status(400).json({
          success: false,
          message: 'Cannot edit an expense that has already been approved or rejected'
        });
      }
    }

    // Determine if requester is an Admin or Super Admin
    let isAdmin = false;
    const authHeader = req.headers.authorization || req.header('Authorization');
    if (authHeader && authHeader.startsWith('Bearer ')) {
      try {
        const token = authHeader.replace('Bearer ', '').trim();
        const decoded = jwt.verify(token, process.env.JWT_SECRET);
        if (decoded && decoded.id) {
          const reqUser = await User.findByPk(decoded.id);
          if (reqUser && (['Admin', 'Super Admin', 'admin', 'super admin', 'superadmin', 'Opps Team', 'Accounts'].includes(reqUser.role) || (typeof reqUser.role === 'string' && reqUser.role.toLowerCase().includes('admin')))) {
            isAdmin = true;
          }
        }
      } catch (jwtErr) {
        console.warn('JWT verification in updateExpense:', jwtErr.message);
      }
    }

    if (req.user && (['Admin', 'Super Admin', 'admin', 'super admin', 'superadmin', 'Opps Team', 'Accounts'].includes(req.user.role) || (typeof req.user.role === 'string' && req.user.role.toLowerCase().includes('admin')))) {
      isAdmin = true;
    }

    // Check if expense can be edited
    // Regular users can only edit once. Admin / Super Admin can edit unlimited times.
    const wasApprovedOrRejected = expense.status === 'approved' || expense.status === 'rejected';

    if (!isAdmin && expense.edit_count >= 1) {
      return res.status(400).json({
        success: false,
        message: 'Expense can only be edited once'
      });
    }

    if (!isAdmin && userId && expense.user_id !== userId) {
      return res.status(403).json({
        success: false,
        message: 'Unauthorized to edit this expense'
      });
    }

    // Get active expense settings for this date
    const { Op } = require('sequelize');

    const targetCategory = category || expense.category;
    const targetDailyAllowanceType = dailyAllowanceType || expense.daily_allowance_type;

    if (targetCategory === 'travel' || targetCategory === 'daily') {
      const existingExpense = await Expense.findOne({
        where: {
          user_id: expense.user_id,
          category: targetCategory,
          date: expense.date,
          id: { [Op.ne]: expense.id },
          status: { [Op.ne]: 'rejected' }
        }
      });
      if (existingExpense) {
        const categoryLabel = targetCategory === 'travel' ? 'Travel Allowance (TA)' : 'Daily Allowance (DA)';
        return res.status(400).json({
          success: false,
          message: `A ${categoryLabel} expense already exists for this date.`
        });
      }
    }

    // Cross-validation: Cannot submit TA if Head Office DA is submitted on the same date, and vice versa
    if (targetCategory === 'travel') {
      const existingHeadOfficeDA = await Expense.findOne({
        where: {
          user_id: expense.user_id,
          category: 'daily',
          daily_allowance_type: 'headoffice',
          date: expense.date,
          id: { [Op.ne]: expense.id },
          status: { [Op.ne]: 'rejected' }
        }
      });
      if (existingHeadOfficeDA) {
        return res.status(400).json({
          success: false,
          message: 'You cannot submit a Travel Allowance (TA) because you have already submitted a Head Office Daily Allowance (DA) for this date.'
        });
      }
    }

    if (targetCategory === 'daily' && targetDailyAllowanceType === 'headoffice') {
      const existingTA = await Expense.findOne({
        where: {
          user_id: expense.user_id,
          category: 'travel',
          date: expense.date,
          id: { [Op.ne]: expense.id },
          status: { [Op.ne]: 'rejected' }
        }
      });
      if (existingTA) {
        return res.status(400).json({
          success: false,
          message: 'You cannot submit a Head Office Daily Allowance (DA) because you have already submitted a Travel Allowance (TA) for this date.'
        });
      }
    }

    const settings = await ExpenseSetting.findOne({
      where: {
        effective_date: {
          [Op.lte]: expense.date
        }
      },
      order: [['effective_date', 'DESC']]
    }) || {
      rate_per_km: 2.40,
      head_office_amount: 150,
      ex_headquarters_amount: 175,
      outside_head_office_amount: 175
    };

    // Handle bill upload to Cloudinary if new bill provided
    let billUrl = expense.bill;
    if (bill && bill !== expense.bill) {
      try {
        billUrl = await uploadToCloudinary(bill, true);
      } catch (uploadError) {
        return res.status(400).json({
          success: false,
          message: uploadError.message
        });
      }
    }

    // Handle file upload from multer (if file is uploaded via form-data)
    if (req.file) {
      try {
        billUrl = await uploadToCloudinary(req.file, false);
      } catch (uploadError) {
        return res.status(400).json({
          success: false,
          message: uploadError.message
        });
      }
    }

    // Enforce bill upload requirement for extra category
    if (category === 'extra' && !billUrl) {
      return res.status(400).json({
        success: false,
        message: 'Bill upload is required for Extra expenses (gifts/materialistic items).'
      });
    }

    // Calculate amount based on category
    let computedAmount = 0;
    let totalDistance = 0;
    let ratePerKm = settings.rate_per_km || 2.40;

    const hasExplicitAmount = amount !== undefined &&
                              amount !== null &&
                              amount !== '' &&
                              !isNaN(Number(amount));

    if (hasExplicitAmount) {
      // Trust client side value when explicitly provided (for all expense categories, including 0.0)
      computedAmount = Number(amount);
      if (category === 'travel' && Array.isArray(travelDetails) && travelDetails.length > 0) {
        totalDistance = travelDetails.reduce((sum, leg) => sum + (Number(leg.km) || 0), 0);
      } else if (category === 'travel') {
        totalDistance = expense.total_distance_km || 0;
      }
    } else if (category === 'travel' && Array.isArray(travelDetails) && travelDetails.length > 0) {
      totalDistance = travelDetails.reduce((sum, leg) => sum + (Number(leg.km) || 0), 0);
      computedAmount = totalDistance * ratePerKm;
    } else if (category === 'daily') {
      if (dailyAllowanceType && dailyAllowanceType !== expense.daily_allowance_type) {
        if (dailyAllowanceType === 'headoffice') {
          computedAmount = settings.head_office_amount || 150;
        } else if (dailyAllowanceType === 'ex-headquarters') {
          computedAmount = settings.ex_headquarters_amount || 175;
        } else {
          computedAmount = settings.outside_head_office_amount || 175;
        }
      } else {
        computedAmount = expense.amount !== undefined && expense.amount !== null ? Number(expense.amount) : (settings.head_office_amount || 150);
      }
    } else if (category === 'extra') {
      computedAmount = expense.amount;
    } else {
      computedAmount = expense.amount;
    }

    // Update expense data
    const updateData = {
      category,
      description,
      bill: billUrl,
      amount: computedAmount,
      travel_details: category === 'travel' ? (Array.isArray(travelDetails) ? travelDetails.map(leg => ({ ...leg, km: parseInt(leg.km, 10) || 0 })) : (expense.travel_details || [])) : [],
      rate_per_km: ratePerKm,
      total_distance_km: totalDistance,
      daily_allowance_type: category === 'daily' ? dailyAllowanceType : null,
      edit_count: (expense.edit_count || 0) + 1,
      // For non-admin, reset to pending if approved/rejected. For admin, preserve or keep status
      status: wasApprovedOrRejected && !isAdmin ? 'pending' : expense.status
    };

    await expense.update(updateData);

    // Transform response
    const expenseObj = expense.toJSON();
    const transformedExpense = {
      ...expenseObj,
      _id: expenseObj.id,
      user: expenseObj.user_id,
      userName: expenseObj.user_name,
      totalDistanceKm: expenseObj.total_distance_km,
      ratePerKm: expenseObj.rate_per_km,
      amount: expenseObj.amount,
      travelDetails: expenseObj.travel_details ? expenseObj.travel_details.map(leg => ({ ...leg, km: Number(leg.km) || 0 })) : [],
      dailyAllowanceType: expenseObj.daily_allowance_type
    };

    res.json(transformedExpense);
  } catch (error) {
    console.error('Update expense error:', error);
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};

// DELETE an expense
const deleteExpense = async (req, res) => {
  try {
    const { Expense } = req.app.get('models');
    const expense = await Expense.findByPk(req.params.id);
    if (!expense) {
      return res.status(404).json({
        success: false,
        message: 'Expense record not found'
      });
    }

    // Role-based authorization: regular users (MSR) can only delete their own pending expense
    if (req.user && isMsrRole(req.user.role)) {
      if (expense.user_id !== req.user.id) {
        return res.status(403).json({
          success: false,
          message: 'Access denied - you can only delete your own expenses'
        });
      }
      if (expense.status !== 'pending') {
        return res.status(400).json({
          success: false,
          message: 'Cannot delete an expense that has already been approved or rejected'
        });
      }
    }

    await expense.destroy();
    res.json({
      success: true,
      message: 'Expense record deleted successfully'
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// APPROVE an expense
const approveExpense = async (req, res) => {
  try {
    const { Expense } = req.app.get('models');
    const expense = await Expense.findByPk(req.params.id);
    if (!expense) {
      return res.status(404).json({
        success: false,
        message: 'Expense record not found'
      });
    }

    // Role-based authorization: only admins and managers can approve expenses
    if (req.user && isMsrRole(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied - only admins and managers can approve expenses'
      });
    }

    await expense.update({ status: 'approved' });

    // Transform response
    const expenseObj = expense.toJSON();
    const transformedExpense = {
      ...expenseObj,
      _id: expenseObj.id,
      user: expenseObj.user_id,
      userName: expenseObj.user_name,
      totalDistanceKm: expenseObj.total_distance_km,
      ratePerKm: expenseObj.rate_per_km,
      amount: expenseObj.amount,
      travelDetails: expenseObj.travel_details ? expenseObj.travel_details.map(leg => ({ ...leg, km: Number(leg.km) || 0 })) : [],
      dailyAllowanceType: expenseObj.daily_allowance_type
    };

    res.json(transformedExpense);
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};

// REJECT an expense
const rejectExpense = async (req, res) => {
  try {
    const { Expense } = req.app.get('models');
    const expense = await Expense.findByPk(req.params.id);
    if (!expense) {
      return res.status(404).json({
        success: false,
        message: 'Expense record not found'
      });
    }

    // Role-based authorization: only admins and managers can reject expenses
    if (req.user && isMsrRole(req.user.role)) {
      return res.status(403).json({
        success: false,
        message: 'Access denied - only admins and managers can reject expenses'
      });
    }

    await expense.update({ status: 'rejected' });

    // Transform response
    const expenseObj = expense.toJSON();
    const transformedExpense = {
      ...expenseObj,
      _id: expenseObj.id,
      user: expenseObj.user_id,
      userName: expenseObj.user_name,
      totalDistanceKm: expenseObj.total_distance_km,
      ratePerKm: expenseObj.rate_per_km,
      amount: expenseObj.amount,
      travelDetails: expenseObj.travel_details ? expenseObj.travel_details.map(leg => ({ ...leg, km: Number(leg.km) || 0 })) : [],
      dailyAllowanceType: expenseObj.daily_allowance_type
    };

    res.json(transformedExpense);
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};

// GET expense settings
const getExpenseSettings = async (req, res) => {
  try {
    const { ExpenseSetting } = req.app.get('models');
    const { Op } = require('sequelize');
    const today = new Date().toISOString().split('T')[0];
    const settings = await ExpenseSetting.findOne({
      where: {
        effective_date: {
          [Op.lte]: today
        }
      },
      order: [['effective_date', 'DESC']]
    });

    if (!settings) {
      return res.json({
        ratePerKm: 2.40,
        headOfficeAmount: 150,
        exHeadquartersAmount: 175,
        outsideHeadOfficeAmount: 175,
        effectiveDate: '2000-01-01'
      });
    }

    // Transform response to match frontend expectations (include role overrides)
    const userRoleForRate = req.query.role || req.user?.role || null;
    const rawRoleAllowances = settings.role_allowances || {};
    const effective = userRoleForRate && rawRoleAllowances && typeof rawRoleAllowances === 'object'
      ? (() => {
          const norm = String(userRoleForRate).trim().toLowerCase();
          const cands = [String(userRoleForRate).trim()];
          if (norm === 'user') cands.push('MSR');
          if (norm === 'area manager') cands.push('ASM');
          if (norm === 'zonal manager' || norm === 'state head') cands.push('RSM');
          const keyByLower = {};
          Object.keys(rawRoleAllowances).forEach((k) => { keyByLower[String(k).trim().toLowerCase()] = k; });
          for (const c of cands) {
            const mk = keyByLower[c.toLowerCase()];
            if (mk && rawRoleAllowances[mk]) return rawRoleAllowances[mk];
          }
          return null;
        })()
      : null;

    const transformedSettings = {
      ratePerKm: effective?.rate_per_km ?? settings.rate_per_km,
      headOfficeAmount: effective?.head_office_amount ?? settings.head_office_amount,
      exHeadquartersAmount: effective?.ex_headquarters_amount ?? (settings.ex_headquarters_amount || 175),
      outsideHeadOfficeAmount: effective?.outside_head_office_amount ?? settings.outside_head_office_amount,
      roleAllowances: rawRoleAllowances,
      effectiveDate: settings.effective_date
    };

    res.json(transformedSettings);
  } catch (error) {
    console.error('Get expense settings error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// UPDATE expense settings
const updateExpenseSettings = async (req, res) => {
  try {
    const { ExpenseSetting } = req.app.get('models');
    const { ratePerKm, headOfficeAmount, exHeadquartersAmount, outsideHeadOfficeAmount } = req.body;
    const today = new Date().toISOString().split('T')[0];

    let settings = await ExpenseSetting.findOne({
      where: {
        effective_date: today
      }
    });

    if (!settings) {
      settings = await ExpenseSetting.create({
        rate_per_km: ratePerKm,
        head_office_amount: headOfficeAmount,
        ex_headquarters_amount: exHeadquartersAmount,
        outside_head_office_amount: outsideHeadOfficeAmount,
        effective_date: today
      });
    } else {
      await settings.update({
        rate_per_km: ratePerKm,
        head_office_amount: headOfficeAmount,
        ex_headquarters_amount: exHeadquartersAmount,
        outside_head_office_amount: outsideHeadOfficeAmount
      });
    }

    // Transform response to match frontend expectations
    const transformedSettings = {
      ratePerKm: settings.rate_per_km,
      headOfficeAmount: settings.head_office_amount,
      exHeadquartersAmount: settings.ex_headquarters_amount || 175,
      outsideHeadOfficeAmount: settings.outside_head_office_amount,
    };

    res.json(transformedSettings);
  } catch (error) {
    console.error('Update expense settings error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// UPLOAD bill image
const uploadBillImage = async (req, res) => {
  try {
    if (!req.file) {
      return res.status(400).json({
        success: false,
        message: 'No file uploaded'
      });
    }

    const imageUrl = await uploadToCloudinary(req.file, false);

    res.json({
      success: true,
      imageUrl: imageUrl,
      message: 'Image uploaded successfully'
    });
  } catch (error) {
    console.error('Upload bill image error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// Finalize payment for a month (mark all approved expenses as paid)
const finalizeMonthPayment = async (req, res) => {
  try {
    const models = req.db || (req.app && req.app.get('models'));
    const { Expense } = models;
    const { Op } = require('sequelize');

    const userId = req.params.userId || req.body.userId;
    const transactionId = (req.body.transactionId || '').trim();
    const paymentNote = req.body.paymentNote ? req.body.paymentNote.trim() : null;

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: 'userId is required'
      });
    }

    if (!transactionId) {
      return res.status(400).json({
        success: false,
        message: 'transactionId is required'
      });
    }

    const MONTH_MAP = {
      january: 1, jan: 1,
      february: 2, feb: 2,
      march: 3, mar: 3,
      april: 4, apr: 4,
      may: 5,
      june: 6, jun: 6,
      july: 7, jul: 7,
      august: 8, aug: 8,
      september: 9, sep: 9, sept: 9,
      october: 10, oct: 10,
      november: 11, nov: 11,
      december: 12, dec: 12
    };

    let targetYear = null;
    let targetMonth = null;

    if (req.body.monthYear && typeof req.body.monthYear === 'string') {
      const myStr = req.body.monthYear.trim();
      if (/^\d{4}-\d{2}$/.test(myStr)) {
        const [y, m] = myStr.split('-');
        targetYear = parseInt(y, 10);
        targetMonth = parseInt(m, 10);
      } else {
        const parts = myStr.split(/[\s-]+/);
        for (const part of parts) {
          const cleanPart = part.toLowerCase();
          if (MONTH_MAP[cleanPart]) {
            targetMonth = MONTH_MAP[cleanPart];
          } else if (/^\d{4}$/.test(cleanPart)) {
            targetYear = parseInt(cleanPart, 10);
          }
        }
      }
    }

    if (!targetYear && req.body.year) {
      targetYear = parseInt(req.body.year, 10);
    }

    if (!targetMonth && req.body.month !== undefined && req.body.month !== null) {
      const rawM = parseInt(req.body.month, 10);
      // If 0-11 (JavaScript 0-indexed month from frontend)
      if (rawM >= 0 && rawM <= 11) {
        targetMonth = rawM + 1;
      } else if (rawM >= 1 && rawM <= 12) {
        targetMonth = rawM;
      }
    }

    if (!targetYear) {
      targetYear = new Date().getFullYear();
    }
    if (!targetMonth) {
      targetMonth = new Date().getMonth() + 1;
    }

    const paddedMonth = String(targetMonth).padStart(2, '0');
    const stdMonthYear = `${targetYear}-${paddedMonth}`;
    const startDate = `${targetYear}-${paddedMonth}-01`;
    const lastDay = new Date(targetYear, targetMonth, 0).getDate();
    const endDate = `${targetYear}-${paddedMonth}-${String(lastDay).padStart(2, '0')}`;

    // Find all approved and unpaid expenses for the user in that month
    const expenses = await Expense.findAll({
      where: {
        user_id: userId,
        status: 'approved',
        payment_status: {
          [Op.or]: ['unpaid', null]
        },
        [Op.or]: [
          // Case 1: date is within the month
          {
            date: {
              [Op.between]: [startDate, endDate]
            }
          },
          // Case 2: date range overlaps with the month
          {
            [Op.and]: [
              { date: { [Op.lte]: endDate } },
              { end_date: { [Op.gte]: startDate } }
            ]
          }
        ]
      }
    });

    if (expenses.length === 0) {
      return res.status(400).json({
        success: false,
        message: `No approved unpaid expenses found for ${stdMonthYear}`
      });
    }

    // Update all expenses to paid
    const expenseIds = expenses.map(exp => exp.id);
    await Expense.update(
      {
        payment_status: 'paid',
        payment_date: new Date(),
        payment_month_year: stdMonthYear,
        transaction_id: transactionId,
        payment_note: paymentNote || null
      },
      {
        where: {
          id: expenseIds
        }
      }
    );

    const totalAmount = expenses.reduce((sum, exp) => sum + parseFloat(exp.amount || 0), 0);

    res.json({
      success: true,
      message: `Payment finalized for ${expenses.length} expenses`,
      updatedCount: expenses.length,
      data: {
        count: expenses.length,
        totalAmount,
        monthYear: stdMonthYear,
        paidDate: new Date(),
        expenseIds
      }
    });
  } catch (error) {
    console.error('Finalize payment error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// Get payment summary by month
const getPaymentSummary = async (req, res) => {
  try {
    const { Expense } = req.app.get('models');
    const { userId } = req.query;

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: 'userId is required'
      });
    }

    const expenses = await Expense.findAll({
      where: {
        user_id: userId,
        status: 'approved'
      },
      order: [['date', 'DESC']]
    });

    // Group by month
    const summary = {};
    expenses.forEach(expense => {
      const date = new Date(expense.date);
      const monthYear = `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, '0')}`;

      if (!summary[monthYear]) {
        summary[monthYear] = {
          monthYear,
          totalAmount: 0,
          paidAmount: 0,
          unpaidAmount: 0,
          paidCount: 0,
          unpaidCount: 0,
          paymentStatus: 'unpaid',
          paymentDate: null
        };
      }

      const amount = parseFloat(expense.amount);
      summary[monthYear].totalAmount += amount;

      if (expense.payment_status === 'paid') {
        summary[monthYear].paidAmount += amount;
        summary[monthYear].paidCount += 1;
        summary[monthYear].paymentDate = expense.payment_date;
        if (summary[monthYear].unpaidCount === 0) {
          summary[monthYear].paymentStatus = 'paid';
        } else {
          summary[monthYear].paymentStatus = 'partial';
        }
      } else {
        summary[monthYear].unpaidAmount += amount;
        summary[monthYear].unpaidCount += 1;
        if (summary[monthYear].paidCount > 0) {
          summary[monthYear].paymentStatus = 'partial';
        }
      }
    });

    res.json({
      success: true,
      data: Object.values(summary).sort((a, b) => b.monthYear.localeCompare(a.monthYear))
    });
  } catch (error) {
    console.error('Get payment summary error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// SEND expense report via email
const sendExpenseReportEmail = async (req, res) => {
  try {
    const { userId, monthYear, pdfData, excelData } = req.body;

    if (!userId) {
      return res.status(400).json({
        success: false,
        message: 'userId is required'
      });
    }

    // Get user info
    const { User } = req.app.get('models');
    const user = await User.findByPk(userId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    if (!user.email) {
      return res.status(400).json({
        success: false,
        message: 'User email not found'
      });
    }

    // Configure Nodemailer dynamically
    const EmailService = require('../services/email.service');
    const { transporter, config } = await EmailService.getTransporter(req.app.get('models'));

    // Prepare attachments
    const attachments = [];

    if (pdfData) {
      // Convert base64 PDF to buffer
      const pdfBuffer = Buffer.from(pdfData.split(',')[1] || pdfData, 'base64');
      attachments.push({
        filename: `Expense_Report_${user.name}_${monthYear || 'All'}.pdf`,
        content: pdfBuffer,
        contentType: 'application/pdf'
      });
    }

    if (excelData) {
      // Convert base64 Excel to buffer
      const excelBuffer = Buffer.from(excelData.split(',')[1] || excelData, 'base64');
      attachments.push({
        filename: `Expense_Report_${user.name}_${monthYear || 'All'}.xlsx`,
        content: excelBuffer,
        contentType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet'
      });
    }

    if (attachments.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No report data provided'
      });
    }

    // Send email
    const mailOptions = {
      from: `"${config.fromName}" <${config.fromEmail || config.user}>`,
      to: user.email,
      subject: `Expense Report - ${user.name} ${monthYear ? `(${monthYear})` : ''}`,
      html: `
        <div style="font-family: Arial, sans-serif; max-width: 600px; margin: 0 auto; padding: 20px; background-color: #f9f9f9;">
          <div style="background-color: #ffffff; padding: 30px; border-radius: 10px; box-shadow: 0 2px 10px rgba(0,0,0,0.1);">
            <div style="text-align: center; margin-bottom: 30px;">
              <h2 style="color: #4F46E5; margin-bottom: 10px;">Expense Report</h2>
            </div>
            <p style="color: #333; font-size: 16px; line-height: 1.6;">Dear ${user.name},</p>
            <p style="color: #333; font-size: 16px; line-height: 1.6;">
              Please find attached your expense report${monthYear ? ` for ${monthYear}` : ''}.
            </p>
            <div style="background-color: #f8f9fa; border-left: 4px solid #4F46E5; padding: 15px; margin: 20px 0;">
              <p style="color: #666; font-size: 14px; margin: 0;">
                <strong>Attachments:</strong><br>
                ${pdfData ? '📄 PDF Report<br>' : ''}
                ${excelData ? '📊 Excel Report' : ''}
              </p>
            </div>
            <p style="color: #666; font-size: 14px; line-height: 1.6;">
              If you have any questions regarding this report, please contact your administrator.
            </p>
            <hr style="border: 1px solid #eee; margin: 30px 0;">
            <p style="color: #999; font-size: 12px; text-align: center;">
              © 2025 GlucksCare Pharmaceuticals. All rights reserved.
            </p>
          </div>
        </div>
      `,
      attachments: attachments
    };

    try {
      const info = await transporter.sendMail(mailOptions);
      console.log('📧 Expense report email sent:', info.response);

      res.json({
        success: true,
        message: `Expense report sent successfully to ${user.email}`,
        data: {
          email: user.email,
          attachmentCount: attachments.length
        }
      });
    } catch (emailError) {
      console.error('❌ Error sending expense report email:', emailError);
      return res.status(500).json({
        success: false,
        message: 'Failed to send email',
        error: emailError.message
      });
    }
  } catch (error) {
    console.error('Send expense report email error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

module.exports = {
  getAllExpenses,
  getExpenseById,
  createExpense,
  updateExpense,
  deleteExpense,
  approveExpense,
  rejectExpense,
  getExpenseSettings,
  updateExpenseSettings,
  uploadBillImage,
  finalizeMonthPayment,
  getPaymentSummary,
  sendExpenseReportEmail,
  getUserVisitsSummary
};