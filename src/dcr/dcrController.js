const { Op } = require('sequelize');
const {
  getActiveRules,
  resolveRuleForUser,
  evaluateFirstCallCompliance
} = require('../firstCallRule/firstCallRuleService');

/**
 * Helper to get date string formatted in Indian Standard Time (Asia/Kolkata) as YYYY-MM-DD
 */
const getISTDateString = (d = new Date()) => {
  return new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(d);
};

/**
 * Helper to compute date range based on filter string ('today', 'weekly', 'monthly', 'custom') in IST
 */
const getDateRange = (filter, startDate, endDate) => {
  const todayISTStr = getISTDateString();

  if (startDate) {
    return {
      start: startDate,
      end: endDate || startDate
    };
  }

  if (filter && /^\d{4}-\d{2}-\d{2}$/.test(filter)) {
    return {
      start: filter,
      end: filter
    };
  }

  const [yearStr, monthStr, dayStr] = todayISTStr.split('-');
  const year = parseInt(yearStr, 10);
  const month = parseInt(monthStr, 10) - 1;
  const day = parseInt(dayStr, 10);

  const formatDate = (d) => {
    const y = d.getFullYear();
    const m = String(d.getMonth() + 1).padStart(2, '0');
    const dd = String(d.getDate()).padStart(2, '0');
    return `${y}-${m}-${dd}`;
  };

  if (filter === 'yesterday') {
    const yesterday = new Date(year, month, day - 1);
    const yStr = formatDate(yesterday);
    return {
      start: yStr,
      end: yStr
    };
  }

  if (filter === 'weekly' || filter === 'week' || filter === 'thisweek') {
    const nowIST = new Date(year, month, day);
    const currentDay = nowIST.getDay();
    const distanceToMonday = (currentDay === 0 ? -6 : 1) - currentDay;
    const monday = new Date(nowIST);
    monday.setDate(nowIST.getDate() + distanceToMonday);

    const sunday = new Date(monday);
    sunday.setDate(monday.getDate() + 6);

    return {
      start: formatDate(monday),
      end: formatDate(sunday)
    };
  }

  if (filter === 'last7days') {
    const past7 = new Date(year, month, day - 7);
    return {
      start: formatDate(past7),
      end: todayISTStr
    };
  }

  if (filter === 'last30days') {
    const past30 = new Date(year, month, day - 30);
    return {
      start: formatDate(past30),
      end: todayISTStr
    };
  }

  if (filter === 'monthly' || filter === 'month' || filter === 'thismonth') {
    const firstDayStr = `${yearStr}-${monthStr}-01`;
    const lastDayNum = new Date(year, month + 1, 0).getDate();
    const lastDayStr = `${yearStr}-${monthStr}-${String(lastDayNum).padStart(2, '0')}`;

    return {
      start: firstDayStr,
      end: lastDayStr
    };
  }

  if (filter === 'lastmonth') {
    const firstDayLastMonth = new Date(year, month - 1, 1);
    const lastDayLastMonth = new Date(year, month, 0);
    return {
      start: formatDate(firstDayLastMonth),
      end: formatDate(lastDayLastMonth)
    };
  }

  // Default: 'today' in IST
  return {
    start: todayISTStr,
    end: todayISTStr
  };
};

/**
 * GET DCR Mobile API for State Head & Managers
 * Combines DoctorVisits, ChemistVisits, and StockistVisits for users in the State Head's jurisdiction.
 */
const getStateHeadMobileDcr = async (req, res) => {
  try {
    const models = req.app.get('models');
    const sequelize = req.app.get('sequelize');

    if (!models) {
      return res.status(500).json({
        success: false,
        message: 'Database models not initialized'
      });
    }

    const {
      DoctorVisit,
      ChemistVisit,
      StockistVisit,
      Doctor,
      Chemist,
      Stockist,
      User,
      State
    } = models;

    const loggedInUser = req.user;
    const { filter = 'today', startDate, endDate, visit_type = 'all', user_id, page = 1, limit = 100 } = req.query;

    // 1. Calculate Date Range
    const { start: dateStart, end: dateEnd } = getDateRange(filter, startDate, endDate);

    // 2. Determine target user IDs under State Head jurisdiction
    let targetUserIds = [];

    if (user_id) {
      targetUserIds = [user_id];
    } else {
      // Always include logged in user
      targetUserIds.push(loggedInUser.id);

      if (['State Head', 'National Head', 'Admin', 'Super Admin'].includes(loggedInUser.role)) {
        if (loggedInUser.role === 'State Head' && loggedInUser.state_id) {
          // Fetch users belonging to head offices in State Head's state
          const stateUsers = await sequelize.query(`
            SELECT DISTINCT u.id
            FROM users u
            LEFT JOIN user_head_offices uho ON u.id = uho.user_id
            LEFT JOIN head_offices ho ON uho.head_office_id = ho.id
            WHERE (ho.state_id = :stateId OR u.state_id = :stateId)
            AND u.is_active = true
          `, {
            replacements: { stateId: loggedInUser.state_id },
            type: sequelize.QueryTypes.SELECT
          });

          const foundIds = (stateUsers || []).map(u => u.id);
          targetUserIds = Array.from(new Set([...targetUserIds, ...foundIds]));
        } else {
          // If no state assigned or Super Admin/Admin/National Head, fetch all active users or subordinates
          const allUsers = await User.findAll({
            where: { is_active: true },
            attributes: ['id']
          });
          const foundIds = (allUsers || []).map(u => u.id);
          targetUserIds = Array.from(new Set([...targetUserIds, ...foundIds]));
        }
      }
    }

    // Common date filter condition
    const dateWhere = {
      date: {
        [Op.between]: [dateStart, dateEnd]
      },
      user_id: {
        [Op.in]: targetUserIds
      }
    };

    // User attributes for includes
    const userAttributes = ['id', 'name', 'employee_code', 'email', 'mobile_number', 'role', 'head_office_id', 'state_id'];

    // 3. Fetch Visits in Parallel
    const fetchPromises = [];

    // Doctor Visits
    if (visit_type === 'all' || visit_type === 'doctor') {
      fetchPromises.push(
        DoctorVisit.findAll({
          where: dateWhere,
          include: [
            {
              model: Doctor,
              as: 'DoctorInfo',
              attributes: ['id', 'name', 'email', 'phone', 'clinic_name', 'clinic_address', 'location', 'qualification', 'specialization']
            },
            {
              model: User,
              as: 'UserInfo',
              attributes: userAttributes
            }
          ],
          order: [['date', 'DESC']]
        }).then(visits => visits.map(v => {
          const obj = v.toJSON();
          obj.User = obj.UserInfo || null;
          delete obj.UserInfo;
          return { visit_type: 'doctor', ...obj };
        }))
      );
    } else {
      fetchPromises.push(Promise.resolve([]));
    }

    // Chemist Visits
    if (visit_type === 'all' || visit_type === 'chemist') {
      fetchPromises.push(
        ChemistVisit.findAll({
          where: dateWhere,
          include: [
            {
              model: Chemist,
              as: 'Chemist',
              attributes: ['id', 'firm_name', 'contact_person_name', 'mobile_no', 'email_id', 'address', 'designation']
            },
            {
              model: User,
              as: 'User',
              attributes: userAttributes
            }
          ],
          order: [['date', 'DESC']]
        }).then(visits => visits.map(v => ({
          visit_type: 'chemist',
          ...v.toJSON()
        })))
      );
    } else {
      fetchPromises.push(Promise.resolve([]));
    }

    // Stockist Visits
    if (visit_type === 'all' || visit_type === 'stockist') {
      fetchPromises.push(
        StockistVisit.findAll({
          where: dateWhere,
          include: [
            {
              model: Stockist,
              as: 'Stockist',
              attributes: ['id', 'firm_name', 'registered_business_name', 'contact_person', 'mobile_number', 'email_address', 'registered_office_address', 'designation']
            },
            {
              model: User,
              as: 'User',
              attributes: userAttributes
            }
          ],
          order: [['date', 'DESC']]
        }).then(visits => visits.map(v => ({
          visit_type: 'stockist',
          ...v.toJSON()
        })))
      );
    } else {
      fetchPromises.push(Promise.resolve([]));
    }

    const [doctorVisits, chemistVisits, stockistVisits] = await Promise.all(fetchPromises);

    // 4. Combine & Sort All Visits
    const combinedVisits = [...doctorVisits, ...chemistVisits, ...stockistVisits];
    combinedVisits.sort((a, b) => {
      const timeA = a.created_at || a.createdAt || a.date;
      const timeB = b.created_at || b.createdAt || b.date;
      return new Date(timeB) - new Date(timeA);
    });

    // 5. Pagination
    const pageNum = Math.max(1, parseInt(page, 10));
    const limitNum = Math.max(1, parseInt(limit, 10));
    const startIndex = (pageNum - 1) * limitNum;
    const paginatedVisits = combinedVisits.slice(startIndex, startIndex + limitNum);

    // 6. Summary Statistics
    const uniqueUserIds = new Set(combinedVisits.map(v => v.user_id));

    // Optional State Info if available
    let stateInfo = null;
    if (loggedInUser.state_id && State) {
      stateInfo = await State.findByPk(loggedInUser.state_id, {
        attributes: ['id', 'name', 'code']
      });
    }

    res.json({
      success: true,
      message: 'State Head Mobile DCR data retrieved successfully',
      filter: {
        applied: filter,
        startDate: dateStart,
        endDate: dateEnd,
        visit_type: visit_type,
        state: stateInfo
      },
      summary: {
        total_visits: combinedVisits.length,
        doctor_visits_count: doctorVisits.length,
        chemist_visits_count: chemistVisits.length,
        stockist_visits_count: stockistVisits.length,
        total_active_users: uniqueUserIds.size,
        total_jurisdiction_users: targetUserIds.length
      },
      pagination: {
        total: combinedVisits.length,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(combinedVisits.length / limitNum)
      },
      data: paginatedVisits
    });

  } catch (error) {
    console.error('Get State Head Mobile DCR error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch DCR data'
    });
  }
};

/**
 * GET User-Wise Visit List API
 * Groups all 3 visit types (Doctor, Chemist, Stockist) by User / Field Force Executive
 */
const getUserWiseVisits = async (req, res) => {
  try {
    const models = req.app.get('models');
    const sequelize = req.app.get('sequelize');

    if (!models) {
      return res.status(500).json({
        success: false,
        message: 'Database models not initialized'
      });
    }

    const {
      DoctorVisit,
      ChemistVisit,
      StockistVisit,
      Doctor,
      Chemist,
      Stockist,
      Product,
      User
    } = models;

    const loggedInUser = req.user;
    const { filter = 'today', startDate, endDate, visit_type = 'all', user_id, role, state_id, head_office_id, page = 1, limit = 50 } = req.query;

    // 1. Calculate Date Range
    const { start: dateStart, end: dateEnd } = getDateRange(filter, startDate, endDate);

    // 2. Determine target user IDs
    let targetUserIds = [];

    if (user_id) {
      targetUserIds = [user_id];
    } else {
      const userWhere = { is_active: true };
      if (state_id || (loggedInUser.role === 'State Head' && loggedInUser.state_id)) {
        userWhere.state_id = state_id || loggedInUser.state_id;
      }
      if (role) {
        userWhere.role = role;
      }

      let usersQuery;
      if (head_office_id) {
        // Filter by head office via both users.head_office_id and user_head_offices join table
        const hoUsers = await sequelize.query(
          `SELECT DISTINCT u.id FROM users u
           LEFT JOIN user_head_offices uho ON u.id = uho.user_id
           WHERE u.is_active = true
             AND (u.head_office_id = :hoId OR uho.head_office_id = :hoId)
             ${state_id ? 'AND u.state_id = :stateId' : ''}
             ${role ? "AND u.role = :roleVal" : ''}`,
          {
            replacements: {
              hoId: head_office_id,
              ...(state_id ? { stateId: state_id } : {}),
              ...(role ? { roleVal: role } : {})
            },
            type: sequelize.QueryTypes.SELECT
          }
        );
        const foundIds = (hoUsers || []).map(u => u.id);
        targetUserIds = Array.from(new Set([loggedInUser.id, ...foundIds]));
      } else {
        const usersList = await User.findAll({
          where: userWhere,
          attributes: ['id']
        });
        const foundIds = usersList.map(u => u.id);
        targetUserIds = Array.from(new Set([loggedInUser.id, ...foundIds]));
      }
    }

    // Date filter condition
    const dateWhere = {
      date: {
        [Op.between]: [dateStart, dateEnd]
      },
      user_id: {
        [Op.in]: targetUserIds
      }
    };

    const userAttributes = ['id', 'name', 'employee_code', 'email', 'mobile_number', 'role', 'head_office_id', 'state_id'];

    // 3. Fetch Visits in Parallel
    const fetchPromises = [];

    // Doctor Visits
    // DoctorVisit.js defines the User association as alias 'UserInfo' — must use that here
    if (visit_type === 'all' || visit_type === 'doctor') {
      fetchPromises.push(
        DoctorVisit.findAll({
          where: dateWhere,
          include: [
            {
              model: Doctor,
              as: 'DoctorInfo',
              attributes: ['id', 'name', 'email', 'phone', 'clinic_name', 'clinic_address', 'location', 'qualification', 'specialization']
            },
            {
              model: User,
              as: 'UserInfo',
              attributes: userAttributes
            }
          ],
          order: [['date', 'DESC']]
        }).then(visits => visits.map(v => {
          const obj = v.toJSON();
          // Normalise to 'User' key so grouping logic below works uniformly
          obj.User = obj.UserInfo || null;
          delete obj.UserInfo;
          return { visit_type: 'doctor', ...obj };
        }))
      );
    } else {
      fetchPromises.push(Promise.resolve([]));
    }

    // Chemist Visits — ChemistVisit.js defines alias 'User' ✓
    if (visit_type === 'all' || visit_type === 'chemist') {
      fetchPromises.push(
        ChemistVisit.findAll({
          where: dateWhere,
          include: [
            {
              model: Chemist,
              as: 'Chemist',
              attributes: ['id', 'firm_name', 'contact_person_name', 'mobile_no', 'email_id', 'address', 'designation']
            },
            {
              model: User,
              as: 'User',
              attributes: userAttributes
            }
          ],
          order: [['date', 'DESC']]
        }).then(visits => visits.map(v => ({ visit_type: 'chemist', ...v.toJSON() })))
      );
    } else {
      fetchPromises.push(Promise.resolve([]));
    }

    // Stockist Visits — StockistVisit.js defines alias 'User' ✓
    if (visit_type === 'all' || visit_type === 'stockist') {
      fetchPromises.push(
        StockistVisit.findAll({
          where: dateWhere,
          include: [
            {
              model: Stockist,
              as: 'Stockist',
              attributes: ['id', 'firm_name', 'registered_business_name', 'contact_person', 'mobile_number', 'email_address', 'registered_office_address', 'designation']
            },
            {
              model: User,
              as: 'User',
              attributes: userAttributes
            }
          ],
          order: [['date', 'DESC']]
        }).then(visits => visits.map(v => ({ visit_type: 'stockist', ...v.toJSON() })))
      );
    } else {
      fetchPromises.push(Promise.resolve([]));
    }

    const [doctorVisits, chemistVisits, stockistVisits] = await Promise.all(fetchPromises);
    const combinedVisits = [...doctorVisits, ...chemistVisits, ...stockistVisits];

    // 4. Group Visits by User
    const userVisitMap = new Map();

    const { State, HeadOffice } = models;

    const allUsersData = await User.findAll({
      where: { id: targetUserIds },
      attributes: userAttributes,
      include: [
        ...(State ? [{ model: State, as: 'State', attributes: ['id', 'name', 'code'], required: false }] : []),
        ...(HeadOffice ? [{ model: HeadOffice, as: 'headOffices', attributes: ['id', 'name'], through: { attributes: [] }, required: false }] : [])
      ]
    });

    allUsersData.forEach(u => {
      const uJson = u.toJSON();
      if (uJson.State) {
        uJson.state_name = uJson.State.name;
      }
      if (uJson.headOffices && uJson.headOffices.length > 0) {
        uJson.head_office_name = uJson.headOffices[0].name;
      }

      userVisitMap.set(u.id, {
        user: uJson,
        stats: {
          total_visits: 0,
          confirmed_visits: 0,
          scheduled_visits: 0,
          doctor_visits_count: 0,
          doctor_confirmed_count: 0,
          doctor_scheduled_count: 0,
          chemist_visits_count: 0,
          chemist_confirmed_count: 0,
          chemist_scheduled_count: 0,
          stockist_visits_count: 0,
          stockist_confirmed_count: 0,
          stockist_scheduled_count: 0,
          total_all_visits: 0
        },
        visits: []
      });
    });

    combinedVisits.forEach(v => {
      let userEntry = userVisitMap.get(v.user_id);
      if (!userEntry) {
        userEntry = {
          user: v.User || { id: v.user_id },
          stats: {
            total_visits: 0,
            confirmed_visits: 0,
            scheduled_visits: 0,
            doctor_visits_count: 0,
            doctor_confirmed_count: 0,
            doctor_scheduled_count: 0,
            chemist_visits_count: 0,
            chemist_confirmed_count: 0,
            chemist_scheduled_count: 0,
            stockist_visits_count: 0,
            stockist_confirmed_count: 0,
            stockist_scheduled_count: 0,
            total_all_visits: 0
          },
          visits: []
        };
        userVisitMap.set(v.user_id, userEntry);
      }

      userEntry.visits.push(v);
      const isConfirmed = Boolean(v.confirmed || v.visit_confirmed);
      userEntry.stats.total_all_visits += 1;

      if (isConfirmed) {
        userEntry.stats.confirmed_visits += 1;
        userEntry.stats.total_visits += 1; // Prioritize confirmed calls done as primary total_visits
        if (v.visit_type === 'doctor') {
          userEntry.stats.doctor_confirmed_count += 1;
          userEntry.stats.doctor_visits_count += 1;
        }
        if (v.visit_type === 'chemist') {
          userEntry.stats.chemist_confirmed_count += 1;
          userEntry.stats.chemist_visits_count += 1;
        }
        if (v.visit_type === 'stockist') {
          userEntry.stats.stockist_confirmed_count += 1;
          userEntry.stats.stockist_visits_count += 1;
        }
      } else {
        userEntry.stats.scheduled_visits += 1;
        if (v.visit_type === 'doctor') userEntry.stats.doctor_scheduled_count += 1;
        if (v.visit_type === 'chemist') userEntry.stats.chemist_scheduled_count += 1;
        if (v.visit_type === 'stockist') userEntry.stats.stockist_scheduled_count += 1;
      }
    });

    const excludedRolesSet = new Set([
      'super admin', 'admin', 'super_admin', 'superadmin',
      'administrator', 'opps team', 'opps_team', 'accounts', 'logistics'
    ]);
    const includeAllRoles = String(req.query.includeAllRoles || '').toLowerCase() === 'true';

    let userWiseList = Array.from(userVisitMap.values());
    if (!includeAllRoles && !user_id) {
      userWiseList = userWiseList.filter((entry) => {
        const roleNorm = String(entry.user?.role || '').trim().toLowerCase();
        return !excludedRolesSet.has(roleNorm);
      });
    }
    userWiseList.sort((a, b) => {
      if (b.stats.confirmed_visits !== a.stats.confirmed_visits) {
        return b.stats.confirmed_visits - a.stats.confirmed_visits;
      }
      return b.stats.total_all_visits - a.stats.total_all_visits;
    });

    // Evaluate First Call Condition compliance per employee on the backend
    const activeFirstCallRules = await getActiveRules(sequelize).catch((err) => {
      console.warn('FirstCallRule load warning:', err.message);
      return null;
    });
    const complianceTargetDate = dateEnd || dateStart;

    const fieldUserIds = userWiseList.map((u) => u.user?.id).filter(Boolean);
    const realOrdersByUser = new Map();
    if (models.Order && fieldUserIds.length > 0) {
      try {
        const orderRows = await models.Order.findAll({
          where: {
            user_id: { [Op.in]: fieldUserIds },
            order_date: { [Op.between]: [dateStart, dateEnd] },
            status: { [Op.ne]: 'cancelled' }
          },
          attributes: ['user_id', 'total_amount'],
          raw: true
        });
        orderRows.forEach((o) => {
          const uid = String(o.user_id);
          const prev = realOrdersByUser.get(uid) || { count: 0, value: 0 };
          prev.count += 1;
          prev.value += Number(o.total_amount) || 0;
          realOrdersByUser.set(uid, prev);
        });
      } catch (ordErr) {
        console.warn('Real orders lookup warning in getUserWiseVisits:', ordErr.message);
      }
    }

    userWiseList.forEach(item => {
      item.visits.sort((a, b) => {
        const timeA = a.created_at || a.createdAt || a.date;
        const timeB = b.created_at || b.createdAt || b.date;
        return new Date(timeB) - new Date(timeA);
      });

      const effectiveRule = resolveRuleForUser(item.user?.id, activeFirstCallRules);
      item.first_call_compliance = evaluateFirstCallCompliance({
        rule: effectiveRule,
        visits: item.visits,
        targetDate: complianceTargetDate
      });

      // GPS accuracy: percentage of confirmed visits with valid numeric non-zero coordinates
      const confirmedVisits = item.visits.filter(v => v.confirmed || v.visit_confirmed);
      const totalConfirmed = confirmedVisits.length;
      if (totalConfirmed > 0) {
        const validGpsCount = confirmedVisits.filter((v) => {
          const lat = Number(v.latitude);
          const lng = Number(v.longitude);
          return Number.isFinite(lat) && Number.isFinite(lng) && !(lat === 0 && lng === 0);
        }).length;
        item.gps_tracked_count = validGpsCount;
        item.gps_total_confirmed = totalConfirmed;
        item.gps_accuracy = Math.round((validGpsCount / totalConfirmed) * 100);
        item.fake_gps_count = totalConfirmed - validGpsCount;
      } else {
        item.gps_tracked_count = 0;
        item.gps_total_confirmed = 0;
        item.gps_accuracy = null;
        item.fake_gps_count = 0;
      }

      // Working hours: difference between earliest and latest confirmed visit timestamp
      if (confirmedVisits.length > 0) {
        const times = confirmedVisits
          .map(v => v.created_at || v.createdAt)
          .filter(Boolean)
          .map(t => new Date(t).getTime())
          .filter(t => !isNaN(t));
        if (times.length > 0) {
          const minTime = Math.min(...times);
          const maxTime = Math.max(...times);
          const diffMs = maxTime - minTime;
          const diffMins = Math.round(diffMs / 60000);
          if (diffMins >= 60) {
            const hrs = Math.floor(diffMins / 60);
            const mins = diffMins % 60;
            item.working_hours_formatted = mins > 0 ? `${hrs}h ${mins}m` : `${hrs}h`;
          } else if (diffMins > 0) {
            item.working_hours_formatted = `${diffMins}m`;
          } else {
            // Single visit — show it as 1 call with no spread
            item.working_hours_formatted = '< 1h';
          }
        } else {
          item.working_hours_formatted = null;
        }
      } else {
        item.working_hours_formatted = null;
      }

      // Real orders come strictly from the `orders` table (NOT doctor product-detailing visits)
      const ordAgg = realOrdersByUser.get(String(item.user?.id)) || { count: 0, value: 0 };
      item.orders_count = ordAgg.count;
      item.order_value_total = ordAgg.value > 0
        ? `₹${ordAgg.value.toLocaleString('en-IN', { maximumFractionDigits: 2 })}`
        : null;
      item.detailed_products_count = confirmedVisits.filter(
        (v) => v.visit_type === 'doctor' && (v.product_id || (Array.isArray(v.products_detailed) && v.products_detailed.length > 0))
      ).length;
    });

    const firstCallSummary = {
      enabled: activeFirstCallRules?.companyRule?.is_enabled ?? true,
      company_rule: activeFirstCallRules?.companyRule || null,
      satisfied: userWiseList.filter(u => u.first_call_compliance?.status === 'satisfied').length,
      failed: userWiseList.filter(u => u.first_call_compliance?.status === 'failed').length,
      pending: userWiseList.filter(u => u.first_call_compliance?.status === 'pending').length,
      disabled: userWiseList.filter(u => u.first_call_compliance?.status === 'disabled').length
    };

    const pageNum = Math.max(1, parseInt(page, 10));
    const limitNum = Math.max(1, parseInt(limit, 10));
    const startIndex = (pageNum - 1) * limitNum;
    const paginatedUserList = userWiseList.slice(startIndex, startIndex + limitNum);

    const activeUsersCount = userWiseList.filter(u => u.stats.confirmed_visits > 0).length;

    // Aggregate summary strictly over filtered userWiseList (consistent with total_users & rows)
    let confirmedDocCount = 0;
    let scheduledDocCount = 0;
    let confirmedChemCount = 0;
    let scheduledChemCount = 0;
    let confirmedStkCount = 0;
    let scheduledStkCount = 0;
    let totalGpsTracked = 0;
    let totalOrdersCount = 0;

    userWiseList.forEach((u) => {
      confirmedDocCount += u.stats.doctor_confirmed_count || 0;
      scheduledDocCount += u.stats.doctor_scheduled_count || 0;
      confirmedChemCount += u.stats.chemist_confirmed_count || 0;
      scheduledChemCount += u.stats.chemist_scheduled_count || 0;
      confirmedStkCount += u.stats.stockist_confirmed_count || 0;
      scheduledStkCount += u.stats.stockist_scheduled_count || 0;
      totalGpsTracked += u.gps_tracked_count || 0;
      totalOrdersCount += u.orders_count || 0;
    });

    const totalConfirmedVisits = confirmedDocCount + confirmedChemCount + confirmedStkCount;
    const totalScheduledVisits = scheduledDocCount + scheduledChemCount + scheduledStkCount;
    const totalAllVisits = totalConfirmedVisits + totalScheduledVisits;
    const gpsAccuracyPct = totalConfirmedVisits > 0
      ? Math.round((totalGpsTracked / totalConfirmedVisits) * 100)
      : null;

    res.json({
      success: true,
      message: 'User-wise visit list retrieved successfully',
      filter: {
        applied: filter,
        startDate: dateStart,
        endDate: dateEnd,
        visit_type: visit_type
      },
      first_call_summary: firstCallSummary,
      summary: {
        total_users: userWiseList.length,
        active_users_with_visits: activeUsersCount,
        total_visits: totalConfirmedVisits,
        total_confirmed_visits: totalConfirmedVisits,
        total_scheduled_visits: totalScheduledVisits,
        total_all_visits: totalAllVisits,
        total_doctor_visits: confirmedDocCount,
        total_doctor_confirmed: confirmedDocCount,
        total_doctor_scheduled: scheduledDocCount,
        total_chemist_visits: confirmedChemCount,
        total_chemist_confirmed: confirmedChemCount,
        total_chemist_scheduled: scheduledChemCount,
        total_stockist_visits: confirmedStkCount,
        total_stockist_confirmed: confirmedStkCount,
        total_stockist_scheduled: scheduledStkCount,
        total_gps_tracked: totalGpsTracked,
        gps_accuracy_pct: gpsAccuracyPct,
        total_orders: totalOrdersCount
      },
      pagination: {
        total_users: userWiseList.length,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(userWiseList.length / limitNum)
      },
      data: paginatedUserList
    });

  } catch (error) {
    console.error('Get user-wise visits error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch user-wise visit list'
    });
  }
};

/**
 * GET DCR Visits for a Specific User ID
 * Endpoint: GET /api/dcr/user/:userId
 */
const getUserDcrById = async (req, res) => {
  try {
    const models = req.db || req.app.get('models');

    if (!models) {
      return res.status(500).json({
        success: false,
        message: 'Database models not initialized'
      });
    }

    const {
      DoctorVisit,
      ChemistVisit,
      StockistVisit,
      Doctor,
      Chemist,
      Stockist,
      Product,
      User
    } = models;

    const { userId } = req.params;
    const { filter = 'today', startDate, endDate, visit_type = 'all', page = 1, limit = 100 } = req.query;

    // 1. Verify target user exists
    const targetUser = await User.findByPk(userId, {
      attributes: ['id', 'name', 'employee_code', 'email', 'mobile_number', 'role', 'head_office_id', 'state_id']
    });

    if (!targetUser) {
      return res.status(404).json({
        success: false,
        message: `User with ID ${userId} not found`
      });
    }

    // 2. Calculate Date Range
    const { start: dateStart, end: dateEnd } = getDateRange(filter, startDate, endDate);

    const dateWhere = {
      user_id: userId,
      date: {
        [Op.between]: [dateStart, dateEnd]
      }
    };

    const userAttributes = ['id', 'name', 'employee_code', 'email', 'mobile_number', 'role', 'head_office_id', 'state_id'];

    // 3. Fetch Visits in Parallel
    const fetchPromises = [];

    // Doctor Visits
    if (visit_type === 'all' || visit_type === 'doctor') {
      const doctorInclude = [
        {
          model: Doctor,
          as: 'DoctorInfo',
          attributes: ['id', 'name', 'email', 'phone', 'clinic_name', 'clinic_address', 'location', 'qualification', 'specialization']
        },
        {
          model: User,
          as: 'UserInfo',
          attributes: userAttributes
        }
      ];
      if (Product && DoctorVisit.associations?.ProductInfo) {
        doctorInclude.push({
          model: Product,
          as: 'ProductInfo',
          attributes: ['id', 'name', 'dosage'],
          required: false
        });
      }
      fetchPromises.push(
        DoctorVisit.findAll({
          where: dateWhere,
          include: doctorInclude,
          order: [['date', 'DESC']]
        }).then(visits => visits.map(v => {
          const obj = v.toJSON();
          obj.User = obj.UserInfo || null;
          delete obj.UserInfo;
          if (obj.DoctorInfo) {
            obj.doctor_name = obj.doctor_name || obj.DoctorInfo.name || null;
            obj.specialization = obj.specialization || obj.DoctorInfo.specialization || null;
            obj.clinic_name = obj.clinic_name || obj.DoctorInfo.clinic_name || null;
          }
          if (obj.ProductInfo) {
            obj.product_name = obj.product_name || obj.ProductInfo.name || null;
          }
          return { visit_type: 'doctor', ...obj };
        }))
      );
    } else {
      fetchPromises.push(Promise.resolve([]));
    }

    // Chemist Visits
    if (visit_type === 'all' || visit_type === 'chemist') {
      fetchPromises.push(
        ChemistVisit.findAll({
          where: dateWhere,
          include: [
            {
              model: Chemist,
              as: 'Chemist',
              attributes: ['id', 'firm_name', 'contact_person_name', 'mobile_no', 'email_id', 'address', 'designation']
            },
            {
              model: User,
              as: 'User',
              attributes: userAttributes
            }
          ],
          order: [['date', 'DESC']]
        }).then(visits => visits.map(v => {
          const obj = v.toJSON();
          if (obj.Chemist) {
            obj.firm_name = obj.firm_name || obj.Chemist.firm_name || obj.Chemist.contact_person_name || null;
          }
          return { visit_type: 'chemist', ...obj };
        }))
      );
    } else {
      fetchPromises.push(Promise.resolve([]));
    }

    // Stockist Visits
    if (visit_type === 'all' || visit_type === 'stockist') {
      fetchPromises.push(
        StockistVisit.findAll({
          where: dateWhere,
          include: [
            {
              model: Stockist,
              as: 'Stockist',
              attributes: ['id', 'firm_name', 'registered_business_name', 'contact_person', 'mobile_number', 'email_address', 'registered_office_address', 'designation']
            },
            {
              model: User,
              as: 'User',
              attributes: userAttributes
            }
          ],
          order: [['date', 'DESC']]
        }).then(visits => visits.map(v => {
          const obj = v.toJSON();
          if (obj.Stockist) {
            obj.firm_name = obj.firm_name || obj.Stockist.firm_name || obj.Stockist.registered_business_name || obj.Stockist.contact_person || null;
          }
          return { visit_type: 'stockist', ...obj };
        }))
      );
    } else {
      fetchPromises.push(Promise.resolve([]));
    }

    const [doctorVisits, chemistVisits, stockistVisits] = await Promise.all(fetchPromises);

    // 3b. Hydrate product names inside products_detailed / product_id if missing
    if (Product && doctorVisits.length > 0) {
      const missingProductIds = new Set();
      doctorVisits.forEach(v => {
        if (v.product_id && !v.product_name) {
          missingProductIds.add(String(v.product_id));
        }
        let pd = v.products_detailed;
        if (typeof pd === 'string') {
          try { pd = JSON.parse(pd); } catch { pd = []; }
        }
        if (Array.isArray(pd)) {
          pd.forEach(item => {
            if (typeof item === 'string') {
              missingProductIds.add(item);
              return;
            }
            const pid = item?.product_id || item?.productId || item?.id;
            if (pid && !item?.product_name && !item?.name) {
              missingProductIds.add(String(pid));
            }
          });
        }
      });
      if (missingProductIds.size > 0) {
        try {
          const foundProducts = await Product.findAll({
            where: { id: { [Op.in]: Array.from(missingProductIds) } },
            attributes: ['id', 'name']
          });
          const productNameMap = {};
          foundProducts.forEach(p => {
            productNameMap[String(p.id).toLowerCase()] = p.name;
          });
          doctorVisits.forEach(v => {
            if (v.product_id && !v.product_name) {
              v.product_name = productNameMap[String(v.product_id).toLowerCase()] || null;
            }
            let pd = v.products_detailed;
            if (typeof pd === 'string') {
              try { pd = JSON.parse(pd); } catch { pd = null; }
            }
            if (Array.isArray(pd)) {
              v.products_detailed = pd.map(item => {
                if (typeof item === 'string') {
                  const pname = productNameMap[item.toLowerCase()];
                  return pname ? { product_id: item, product_name: pname, name: pname } : { product_id: item };
                }
                if (!item || typeof item !== 'object') return item;
                const pid = item.product_id || item.productId || item.id;
                const pname = pid ? productNameMap[String(pid).toLowerCase()] : null;
                if (pname && !item.product_name && !item.name) {
                  return { ...item, product_name: pname, name: pname };
                }
                return item;
              });
            }
          });
        } catch (prodLookupErr) {
          console.warn('Product name hydration skipped in getUserDcrById:', prodLookupErr.message);
        }
      }
    }

    // 4. Combine & Sort All Visits for this user
    const combinedVisits = [...doctorVisits, ...chemistVisits, ...stockistVisits];
    combinedVisits.sort((a, b) => {
      const timeA = a.created_at || a.createdAt || a.date;
      const timeB = b.created_at || b.createdAt || b.date;
      return new Date(timeB) - new Date(timeA);
    });

    // 5. Pagination
    const pageNum = Math.max(1, parseInt(page, 10));
    const limitNum = Math.max(1, parseInt(limit, 10));
    const startIndex = (pageNum - 1) * limitNum;
    const paginatedVisits = combinedVisits.slice(startIndex, startIndex + limitNum);

    res.json({
      success: true,
      message: `DCR visits for user ${targetUser.name} retrieved successfully`,
      user: targetUser,
      filter: {
        applied: filter,
        startDate: dateStart,
        endDate: dateEnd,
        visit_type: visit_type
      },
      stats: {
        total_visits: doctorVisits.filter(v => v.confirmed || v.visit_confirmed).length + chemistVisits.filter(v => v.confirmed || v.visit_confirmed).length + stockistVisits.filter(v => v.confirmed || v.visit_confirmed).length,
        confirmed_visits: doctorVisits.filter(v => v.confirmed || v.visit_confirmed).length + chemistVisits.filter(v => v.confirmed || v.visit_confirmed).length + stockistVisits.filter(v => v.confirmed || v.visit_confirmed).length,
        scheduled_visits: combinedVisits.filter(v => !v.confirmed && !v.visit_confirmed).length,
        total_all_visits: combinedVisits.length,
        doctor_visits_count: doctorVisits.filter(v => v.confirmed || v.visit_confirmed).length,
        doctor_confirmed_count: doctorVisits.filter(v => v.confirmed || v.visit_confirmed).length,
        doctor_scheduled_count: doctorVisits.filter(v => !v.confirmed && !v.visit_confirmed).length,
        chemist_visits_count: chemistVisits.filter(v => v.confirmed || v.visit_confirmed).length,
        chemist_confirmed_count: chemistVisits.filter(v => v.confirmed || v.visit_confirmed).length,
        chemist_scheduled_count: chemistVisits.filter(v => !v.confirmed && !v.visit_confirmed).length,
        stockist_visits_count: stockistVisits.filter(v => v.confirmed || v.visit_confirmed).length,
        stockist_confirmed_count: stockistVisits.filter(v => v.confirmed || v.visit_confirmed).length,
        stockist_scheduled_count: stockistVisits.filter(v => !v.confirmed && !v.visit_confirmed).length
      },
      pagination: {
        total: combinedVisits.length,
        page: pageNum,
        limit: limitNum,
        totalPages: Math.ceil(combinedVisits.length / limitNum)
      },
      data: paginatedVisits
    });

  } catch (error) {
    console.error('Get user DCR by ID error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch user DCR visits'
    });
  }
};

// Fast SQL-aggregated Field Operations Summary for Admin FieldOperationsTabs
const getFieldOperationsSummary = async (req, res) => {
  try {
    const models = req.db || req.app.get('models');
    const sequelize = req.tenantSequelize || req.app.get('sequelize');
    const { User, Holiday } = models;
    const { startDate, endDate, range } = req.query;

    const now = new Date();
    const istOffsetMs = 5.5 * 60 * 60 * 1000;
    const nowIST = new Date(now.getTime() + istOffsetMs);
    const fmt = (d) => `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, '0')}-${String(d.getUTCDate()).padStart(2, '0')}`;
    const today = fmt(nowIST);

    let filterStart = null;
    let filterEnd = null;
    const activeRange = range || (!startDate && !endDate ? 'today' : null);

    if (startDate && endDate) {
      filterStart = startDate;
      filterEnd = endDate;
    } else if (startDate) {
      filterStart = startDate;
      filterEnd = startDate;
    } else if (activeRange === 'today') {
      filterStart = today;
      filterEnd = today;
    } else if (activeRange === 'yesterday') {
      const y = fmt(new Date(nowIST.getTime() - 86400000));
      filterStart = y;
      filterEnd = y;
    } else if (activeRange === 'last7days') {
      filterStart = fmt(new Date(nowIST.getTime() - 7 * 86400000));
      filterEnd = today;
    } else if (activeRange === 'thisweek' || activeRange === 'week') {
      const dow = nowIST.getUTCDay();
      const diff = nowIST.getUTCDate() - dow + (dow === 0 ? -6 : 1);
      const mon = new Date(Date.UTC(nowIST.getUTCFullYear(), nowIST.getUTCMonth(), diff));
      filterStart = fmt(mon);
      filterEnd = today;
    } else if (activeRange === 'last30days') {
      filterStart = fmt(new Date(nowIST.getTime() - 30 * 86400000));
      filterEnd = today;
    } else if (activeRange === 'thismonth' || activeRange === 'month') {
      filterStart = `${nowIST.getUTCFullYear()}-${String(nowIST.getUTCMonth() + 1).padStart(2, '0')}-01`;
      filterEnd = today;
    } else if (activeRange === 'lastmonth') {
      const firstLast = new Date(Date.UTC(nowIST.getUTCFullYear(), nowIST.getUTCMonth() - 1, 1));
      const lastLast = new Date(Date.UTC(nowIST.getUTCFullYear(), nowIST.getUTCMonth(), 0));
      filterStart = fmt(firstLast);
      filterEnd = fmt(lastLast);
    }

    const excludedRoles = new Set([
      'super admin', 'admin', 'super_admin', 'superadmin',
      'administrator', 'opps team', 'opps_team', 'accounts', 'logistics'
    ]);

    const dateClause = filterStart && filterEnd
      ? 'WHERE date >= :filterStart AND date <= :filterEnd'
      : '';
    const replacements = filterStart && filterEnd ? { filterStart, filterEnd } : {};

    const aggSql = `
      SELECT 'doctor' AS type, user_id::text AS user_id, COUNT(*)::int AS total,
             SUM(CASE WHEN confirmed = true THEN 1 ELSE 0 END)::int AS confirmed,
             MIN(date)::text AS min_date
      FROM doctor_visits ${dateClause}
      GROUP BY user_id
      UNION ALL
      SELECT 'chemist' AS type, user_id::text AS user_id, COUNT(*)::int AS total,
             SUM(CASE WHEN confirmed = true THEN 1 ELSE 0 END)::int AS confirmed,
             MIN(date)::text AS min_date
      FROM chemist_visits ${dateClause}
      GROUP BY user_id
      UNION ALL
      SELECT 'stockist' AS type, user_id::text AS user_id, COUNT(*)::int AS total,
             SUM(CASE WHEN confirmed = true THEN 1 ELSE 0 END)::int AS confirmed,
             MIN(date)::text AS min_date
      FROM stockist_visits ${dateClause}
      GROUP BY user_id;
    `;

    const [users, holidays, aggRows] = await Promise.all([
      User.findAll({
        where: { is_active: true },
        attributes: ['id', 'name', 'role', 'employee_code'],
        order: [['name', 'ASC']],
        raw: true
      }),
      Holiday ? Holiday.findAll({
        where: { is_active: true },
        attributes: ['id', 'date', 'is_active', 'is_optional', 'is_recurring', 'recurring_type'],
        raw: true
      }).catch(() => []) : [],
      sequelize.query(aggSql, { replacements, type: sequelize.QueryTypes.SELECT })
    ]);

    const userMap = {};
    users.forEach((u) => {
      const roleNorm = String(u.role || '').trim().toLowerCase();
      if (excludedRoles.has(roleNorm)) return;
      const uid = String(u.id);
      userMap[uid] = {
        userId: uid,
        userName: u.name || 'Unknown User',
        role: u.role || '',
        doctor: { total: 0, confirmed: 0 },
        chemist: { total: 0, confirmed: 0 },
        stockist: { total: 0, confirmed: 0 }
      };
    });

    let minVisitDate = null;
    aggRows.forEach((r) => {
      const uid = String(r.user_id);
      if (r.min_date && (!minVisitDate || r.min_date < minVisitDate)) {
        minVisitDate = r.min_date;
      }
      if (!userMap[uid]) return; // skips inactive/excluded roles cleanly
      if (r.type === 'doctor') {
        userMap[uid].doctor = { total: Number(r.total) || 0, confirmed: Number(r.confirmed) || 0 };
      } else if (r.type === 'chemist') {
        userMap[uid].chemist = { total: Number(r.total) || 0, confirmed: Number(r.confirmed) || 0 };
      } else if (r.type === 'stockist') {
        userMap[uid].stockist = { total: Number(r.total) || 0, confirmed: Number(r.confirmed) || 0 };
      }
    });

    return res.json({
      success: true,
      range: activeRange || 'custom',
      startDate: filterStart,
      endDate: filterEnd,
      minVisitDate,
      users: Object.values(userMap),
      holidays
    });
  } catch (error) {
    console.error('Get field operations summary error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch field operations summary'
    });
  }
};

module.exports = {
  getStateHeadMobileDcr,
  getUserWiseVisits,
  getUserDcrById,
  getFieldOperationsSummary
};
