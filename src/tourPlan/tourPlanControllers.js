const ROLE_HIERARCHY = {
  'MSR': 1,
  'User': 1,
  'MR': 1,
  'Manager': 2,
  'Area Manager': 3,
  'Zonal Manager': 4,
  'State Head': 5,
  'National Head': 6,
  'Admin': 7,
  'Super Admin': 8
};

const { ensureTourPlanSchema } = require('./ensureTourPlanSchema');

const getModels = (req) => req?.db || (req?.app && typeof req.app.get === 'function' && req.app.get('models')) || require('../config/database');
const getSequelize = (req) => req?.tenantSequelize || (req?.app && typeof req.app.get === 'function' && req.app.get('sequelize')) || require('../config/database').sequelize;

/**
 * Helper to enrich tour plan days with full joint work user objects (id, name, role, employee_code)
 */
const enrichTourPlanDaysWithJointUsers = async (daysOrDay, User) => {
  if (!daysOrDay) return daysOrDay;
  const isArray = Array.isArray(daysOrDay);
  const rawDays = isArray ? daysOrDay : [daysOrDay];

  const plainDays = rawDays.map(d => (d && typeof d.toJSON === 'function' ? d.toJSON() : JSON.parse(JSON.stringify(d))));

  const userIds = new Set();
  plainDays.forEach(day => {
    if (day) {
      if (Array.isArray(day.joint_work_user_ids)) {
        day.joint_work_user_ids.forEach(id => {
          if (id) userIds.add(id);
        });
      }
      if (day.joint_work_with_user_id) {
        userIds.add(day.joint_work_with_user_id);
      }
    }
  });

  const userMap = new Map();
  if (userIds.size > 0 && User) {
    const users = await User.findAll({
      where: { id: Array.from(userIds) },
      attributes: ['id', 'name', 'role', 'employee_code']
    });
    users.forEach(u => {
      userMap.set(u.id, {
        id: u.id,
        name: u.name,
        role: u.role,
        employee_code: u.employee_code || null
      });
    });
  }

  plainDays.forEach(day => {
    if (day) {
      const ids = Array.isArray(day.joint_work_user_ids) && day.joint_work_user_ids.length > 0
        ? day.joint_work_user_ids
        : (day.joint_work_with_user_id ? [day.joint_work_with_user_id] : []);

      const statuses = day.collaboration_statuses || {};

      const jointUsers = ids.map(id => {
        let baseObj = userMap.has(id) ? userMap.get(id) : null;
        if (!baseObj && day.jointWorkWith && day.jointWorkWith.id === id) {
          baseObj = {
            id: day.jointWorkWith.id,
            name: day.jointWorkWith.name,
            role: day.jointWorkWith.role,
            employee_code: day.jointWorkWith.employee_code || null
          };
        }
        if (!baseObj) {
          baseObj = { id, name: 'Colleague', role: '-' };
        }
        return {
          ...baseObj,
          status: statuses[id] || (day.collaboration_status === 'Accepted' && ids.length === 1 ? 'Accepted' : 'Pending')
        };
      });

      day.joint_work_users = jointUsers;
      day.jointWorkUsers = jointUsers;
      if (!day.joint_work_user_ids || !Array.isArray(day.joint_work_user_ids)) {
        day.joint_work_user_ids = ids;
      }

      // Populate beats array from beat1 and beat2 on every day
      const dayBeats = [];
      if (day.beat1) {
        dayBeats.push({
          beat_id: day.beat1.id,
          beat_name: day.beat1.name,
          id: day.beat1.id,
          name: day.beat1.name,
          color: day.beat1.color || null,
          areas: day.beat1.areas || []
        });
      }
      if (day.beat2) {
        dayBeats.push({
          beat_id: day.beat2.id,
          beat_name: day.beat2.name,
          id: day.beat2.id,
          name: day.beat2.name,
          color: day.beat2.color || null,
          areas: day.beat2.areas || []
        });
      }
      day.beats = dayBeats;
      day.total_beats = dayBeats.length;
    }
  });

  return isArray ? plainDays : plainDays[0];
};

/**
 * Helper to enrich tour plan(s) and their nested days with full joint work user objects
 */
const enrichTourPlansWithJointUsers = async (plansOrPlan, User, models = null) => {
  if (!plansOrPlan) return plansOrPlan;
  const isArray = Array.isArray(plansOrPlan);
  const rawPlans = isArray ? plansOrPlan : [plansOrPlan];

  const plainPlans = rawPlans.map(p => (p && typeof p.toJSON === 'function' ? p.toJSON() : JSON.parse(JSON.stringify(p))));

  // Optional rich enrichment: managers, headOffices, selectedAsm, handshakeVerifiedBy, day headOffice & CR beats
  const userIdsForManagers = new Set();
  const extraUserIds = new Set();
  const extraHoIds = new Set();
  const extraBeatIds = new Set();

  for (const plan of plainPlans) {
    if (!plan) continue;
    const ownerId = plan.user?.id || plan.user_id;
    if (ownerId) userIdsForManagers.add(String(ownerId));
    if (Array.isArray(plan.days) && plan.days.length > 0) {
      plan.days = await enrichTourPlanDaysWithJointUsers(plan.days, User);
      plan.days.forEach((d) => {
        if (d.selected_asm_id) extraUserIds.add(String(d.selected_asm_id));
        if (d.handshake_verified_by_user_id) extraUserIds.add(String(d.handshake_verified_by_user_id));
        if (d.head_office_id) extraHoIds.add(String(d.head_office_id));
        if (d.change_request_beat_id_1) extraBeatIds.add(String(d.change_request_beat_id_1));
        if (d.change_request_beat_id_2) extraBeatIds.add(String(d.change_request_beat_id_2));
      });
    }
  }

  if (models && User) {
    const { Op } = require('sequelize');
    const { UserManager, UserHeadOffice, HeadOffice, Beat } = models;
    const userIdArr = Array.from(userIdsForManagers);

    const [extraUsers, hoRows, beatRows, mgrEdges, uhoRows] = await Promise.all([
      extraUserIds.size > 0
        ? User.findAll({
            where: { id: { [Op.in]: Array.from(extraUserIds) } },
            attributes: ['id', 'name', 'role', 'employee_code'],
            raw: true
          }).catch(() => [])
        : Promise.resolve([]),
      HeadOffice && extraHoIds.size > 0
        ? HeadOffice.findAll({
            where: { id: { [Op.in]: Array.from(extraHoIds) } },
            attributes: ['id', 'name'],
            raw: true
          }).catch(() => [])
        : Promise.resolve([]),
      Beat && extraBeatIds.size > 0
        ? Beat.findAll({
            where: { id: { [Op.in]: Array.from(extraBeatIds) } },
            attributes: ['id', 'name'],
            raw: true
          }).catch(() => [])
        : Promise.resolve([]),
      UserManager && userIdArr.length > 0
        ? UserManager.findAll({
            where: { user_id: { [Op.in]: userIdArr } },
            attributes: ['user_id', 'manager_id', 'manager_type'],
            raw: true
          }).catch(() => [])
        : Promise.resolve([]),
      UserHeadOffice && userIdArr.length > 0
        ? UserHeadOffice.findAll({
            where: { user_id: { [Op.in]: userIdArr } },
            attributes: ['user_id', 'head_office_id'],
            raw: true
          }).catch(() => [])
        : Promise.resolve([])
    ]);

    const mgrIds = Array.from(new Set(mgrEdges.map((e) => e.manager_id).filter(Boolean).map(String)));
    const ownerHoIds = Array.from(new Set(uhoRows.map((e) => e.head_office_id).filter(Boolean).map(String)));

    const [mgrUsers, ownerHoRows] = await Promise.all([
      mgrIds.length > 0
        ? User.findAll({
            where: { id: { [Op.in]: mgrIds } },
            attributes: ['id', 'name', 'role', 'employee_code'],
            raw: true
          }).catch(() => [])
        : Promise.resolve([]),
      HeadOffice && ownerHoIds.length > 0
        ? HeadOffice.findAll({
            where: { id: { [Op.in]: ownerHoIds } },
            attributes: ['id', 'name'],
            raw: true
          }).catch(() => [])
        : Promise.resolve([])
    ]);

    const extraUserMap = new Map(extraUsers.map((u) => [String(u.id), u]));
    const mgrUserMap = new Map(mgrUsers.map((u) => [String(u.id), u]));
    const hoMap = new Map([...hoRows, ...ownerHoRows].map((h) => [String(h.id), h]));
    const beatMap = new Map(beatRows.map((b) => [String(b.id), b]));

    const managersByUser = new Map();
    mgrEdges.forEach((e) => {
      const m = mgrUserMap.get(String(e.manager_id));
      if (!m) return;
      const key = String(e.user_id);
      if (!managersByUser.has(key)) managersByUser.set(key, []);
      if (!managersByUser.get(key).some((x) => String(x.id) === String(m.id))) {
        managersByUser.get(key).push({ ...m, manager_type: e.manager_type || 'manager' });
      }
    });

    const hosByUser = new Map();
    uhoRows.forEach((e) => {
      const h = hoMap.get(String(e.head_office_id));
      if (!h) return;
      const key = String(e.user_id);
      if (!hosByUser.has(key)) hosByUser.set(key, []);
      if (!hosByUser.get(key).some((x) => String(x.id) === String(h.id))) {
        hosByUser.get(key).push(h);
      }
    });

    plainPlans.forEach((plan) => {
      if (!plan) return;
      const ownerId = String(plan.user?.id || plan.user_id || '');
      const mgrs = managersByUser.get(ownerId) || [];
      const hos = hosByUser.get(ownerId) || [];
      if (plan.user) {
        plan.user.managers = mgrs;
        plan.user.headOffices = hos;
      }
      plan.managers = mgrs;
      plan.headOffices = hos;

      if (Array.isArray(plan.days)) {
        plan.days.forEach((d) => {
          if (d.selected_asm_id && extraUserMap.has(String(d.selected_asm_id))) {
            d.selectedAsm = extraUserMap.get(String(d.selected_asm_id));
          }
          if (d.handshake_verified_by_user_id && extraUserMap.has(String(d.handshake_verified_by_user_id))) {
            d.handshakeVerifiedBy = extraUserMap.get(String(d.handshake_verified_by_user_id));
          }
          if (d.head_office_id && hoMap.has(String(d.head_office_id))) {
            d.headOffice = hoMap.get(String(d.head_office_id));
          }
          if (d.change_request_beat_id_1 && beatMap.has(String(d.change_request_beat_id_1))) {
            d.changeRequestBeat1 = beatMap.get(String(d.change_request_beat_id_1));
          }
          if (d.change_request_beat_id_2 && beatMap.has(String(d.change_request_beat_id_2))) {
            d.changeRequestBeat2 = beatMap.get(String(d.change_request_beat_id_2));
          }
        });
      }
    });
  }

  return isArray ? plainPlans : plainPlans[0];
};

// GET my tour plans (or subordinate tour plans by user_id/email)
const getMyPlans = async (req, res) => {
  try {
    const sequelize = getSequelize(req);
    const models = getModels(req);
    if (!models || !models.TourPlan) {
      throw new Error('Required models are not available');
    }
    await ensureTourPlanSchema(sequelize);
    const { TourPlan, TourPlanDay, Beat, Area, User } = models;

    let targetUserId = req.user.id;
    if (req.query.user_id) {
      targetUserId = req.query.user_id;
    } else if (req.query.email) {
      const targetUser = await User.findOne({ where: { email: req.query.email } });
      if (targetUser) targetUserId = targetUser.id;
    }

    const whereClause = { user_id: targetUserId };
    if (req.query.month) whereClause.month = parseInt(req.query.month, 10);
    if (req.query.year) whereClause.year = parseInt(req.query.year, 10);

    const plans = await TourPlan.findAll({
      where: whereClause,
      include: [
        {
          model: TourPlanDay,
          as: 'days',
          include: [
            {
              model: Beat,
              as: 'beat1',
              attributes: ['id', 'name', 'color'],
              include: Area ? [{ model: Area, as: 'areas', attributes: ['id', 'name', 'pincode'], through: { attributes: [] } }] : []
            },
            {
              model: Beat,
              as: 'beat2',
              attributes: ['id', 'name', 'color'],
              include: Area ? [{ model: Area, as: 'areas', attributes: ['id', 'name', 'pincode'], through: { attributes: [] } }] : []
            },
            { model: User, as: 'jointWorkWith', attributes: ['id', 'name', 'role'] }
          ]
        }
      ],
      order: [
        ['year', 'DESC'],
        ['month', 'DESC'],
        [{ model: TourPlanDay, as: 'days' }, 'date', 'ASC']
      ]
    });

    const enrichedPlans = await enrichTourPlansWithJointUsers(plans, User, models);

    res.json({
      success: true,
      data: enrichedPlans
    });
  } catch (error) {
    console.error('Get my plans error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET a specific tour plan by ID
const getPlanById = async (req, res) => {
  try {
    const models = req.app.get('models');
    if (!models || !models.TourPlan) {
      throw new Error('Required models are not available');
    }
    const { TourPlan, TourPlanDay, User, Beat, Area } = models;

    const plan = await TourPlan.findByPk(req.params.id, {
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'name', 'role', 'employee_code']
        },
        {
          model: TourPlanDay,
          as: 'days',
          include: [
            {
              model: Beat,
              as: 'beat1',
              attributes: ['id', 'name', 'color'],
              include: Area ? [{ model: Area, as: 'areas', attributes: ['id', 'name', 'pincode'], through: { attributes: [] } }] : []
            },
            {
              model: Beat,
              as: 'beat2',
              attributes: ['id', 'name', 'color'],
              include: Area ? [{ model: Area, as: 'areas', attributes: ['id', 'name', 'pincode'], through: { attributes: [] } }] : []
            },
            { model: User, as: 'jointWorkWith', attributes: ['id', 'name', 'role'] }
          ]
        }
      ],
      order: [
        [{ model: TourPlanDay, as: 'days' }, 'date', 'ASC']
      ]
    });

    if (!plan) {
      return res.status(404).json({
        success: false,
        message: 'Tour plan not found'
      });
    }

    const enrichedPlan = await enrichTourPlansWithJointUsers(plan, User, models);

    res.json({
      success: true,
      data: enrichedPlan
    });
  } catch (error) {
    console.error('Get plan by ID error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// SAVE draft monthly tour plan
const saveDraft = async (req, res) => {
  const sequelize = getSequelize(req);
  const models = getModels(req);
  if (!models || !models.TourPlan || !models.TourPlanDay || !sequelize) {
    return res.status(500).json({
      success: false,
      message: 'Database models or instance not initialized'
    });
  }

  await ensureTourPlanSchema(sequelize);

  const { TourPlan, TourPlanDay, Beat, User } = models;
  const { month, year, days } = req.body;

  if (!month || !year) {
    return res.status(400).json({
      success: false,
      message: 'Month and year are required'
    });
  }

  const transaction = await sequelize.transaction();

  try {
    // Check if plan already exists for the month and year
    let plan = await TourPlan.findOne({
      where: {
        user_id: req.user.id,
        month,
        year
      },
      transaction
    });

    if (plan) {
      // Cannot modify submitted or approved plans
      if (['Submitted', 'Approved'].includes(plan.status)) {
        throw new Error(`Cannot modify plan that is already ${plan.status}`);
      }
      // Keep comments and draft/returned status intact (except reset comments on re-save)
      if (plan.status === 'Returned') {
        plan.status = 'Draft';
      }
      await plan.save({ transaction });
    } else {
      // Create new plan
      plan = await TourPlan.create({
        user_id: req.user.id,
        month,
        year,
        status: 'Draft'
      }, { transaction });
    }

    // Delete old day entries
    await TourPlanDay.destroy({
      where: { tour_plan_id: plan.id },
      transaction
    });

    // Bulk create new day entries
    if (days && Array.isArray(days) && days.length > 0) {
      const dayRecords = days.map(d => {
        const userIds = d.day_type === 'Joint work'
          ? (Array.isArray(d.joint_work_user_ids) && d.joint_work_user_ids.length > 0
            ? d.joint_work_user_ids
            : (d.joint_work_with_user_id ? [d.joint_work_with_user_id] : []))
          : [];

        const statuses = {};
        userIds.forEach(id => {
          statuses[id] = (d.collaboration_statuses && d.collaboration_statuses[id]) || 'Pending';
        });

        return {
          tour_plan_id: plan.id,
          date: d.date,
          day_type: d.day_type || 'Field',
          beat_id_1: d.beat_id_1 || null,
          beat_id_2: d.beat_id_2 || null,
          joint_work_with_user_id: userIds[0] || null,
          joint_work_user_ids: userIds,
          collaboration_statuses: d.day_type === 'Joint work' ? statuses : {},
          collaboration_status: d.day_type === 'Joint work' && userIds.length > 0 ? (d.collaboration_status && d.collaboration_status !== 'None' ? d.collaboration_status : 'Pending') : 'None',
          notes: d.notes || null
        };
      });

      await TourPlanDay.bulkCreate(dayRecords, { transaction });
    }

    await transaction.commit();

    // Fetch the updated plan with days to return
    const updatedPlan = await TourPlan.findByPk(plan.id, {
      include: [
        {
          model: TourPlanDay,
          as: 'days',
          include: [
            { model: Beat, as: 'beat1', attributes: ['id', 'name'] },
            { model: Beat, as: 'beat2', attributes: ['id', 'name'] },
            { model: User, as: 'jointWorkWith', attributes: ['id', 'name', 'role'] }
          ]
        }
      ],
      order: [
        [{ model: TourPlanDay, as: 'days' }, 'date', 'ASC']
      ]
    });

    const enrichedPlan = await enrichTourPlansWithJointUsers(updatedPlan, User);

    res.json({
      success: true,
      message: 'Draft saved successfully',
      data: enrichedPlan
    });
  } catch (error) {
    await transaction.rollback();
    console.error('Save draft error:', error);
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};

// SUBMIT tour plan for approval
const submitPlan = async (req, res) => {
  try {
    const { TourPlan } = req.app.get('models');
    const plan = await TourPlan.findByPk(req.params.id);

    if (!plan) {
      return res.status(404).json({
        success: false,
        message: 'Tour plan not found'
      });
    }

    if (plan.user_id !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'You are not authorized to submit this plan'
      });
    }

    if (['Submitted', 'Approved'].includes(plan.status)) {
      return res.status(400).json({
        success: false,
        message: `Plan is already ${plan.status}`
      });
    }

    plan.status = 'Submitted';
    await plan.save();

    res.json({
      success: true,
      message: 'Plan submitted successfully for approval',
      data: plan
    });
  } catch (error) {
    console.error('Submit plan error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// APPROVE monthly tour plan (manager hierarchy check)
const approvePlan = async (req, res) => {
  try {
    const models = req.app.get('models');
    const { TourPlan, User } = models;
    const plan = await TourPlan.findByPk(req.params.id, {
      include: [{ model: User, as: 'user', attributes: ['id', 'name', 'role'] }]
    });

    if (!plan) {
      return res.status(404).json({
        success: false,
        message: 'Tour plan not found'
      });
    }

    if (plan.status !== 'Submitted') {
      return res.status(400).json({
        success: false,
        message: `Plan status is ${plan.status}, must be Submitted to approve.`
      });
    }

    // Check role hierarchy: approver must be strictly higher than creator
    const creatorRank = ROLE_HIERARCHY[plan.user.role] || 0;
    const approverRank = ROLE_HIERARCHY[req.user.role] || 0;

    if (approverRank <= creatorRank) {
      return res.status(403).json({
        success: false,
        message: `Permission denied. Your role (${req.user.role}) is not authorized to approve plans for a ${plan.user.role}.`
      });
    }

    plan.status = 'Approved';
    plan.approved_by_id = req.user.id;
    plan.approved_by_name = req.user.name;
    plan.approved_by_role = req.user.role;
    plan.comments = req.body.comments || null;

    const sequelize = req.app.get('sequelize');
    const transaction = await sequelize.transaction();

    try {
      await plan.save({ transaction });

      // Update collaboration_status to 'Pending' for all 'Joint work' days with a collaborator
      const { TourPlanDay } = req.app.get('models');
      const { Op } = require('sequelize');
      await TourPlanDay.update(
        { collaboration_status: 'Pending' },
        {
          where: {
            tour_plan_id: plan.id,
            day_type: 'Joint work',
            joint_work_with_user_id: { [Op.ne]: null }
          },
          transaction
        }
      );

      await transaction.commit();

      // Trigger auto-scheduling of visits for the approved tour plan
      try {
        const { autoScheduleForApprovedPlan } = require('../utils/autoScheduler');
        autoScheduleForApprovedPlan(sequelize, models, plan).catch(err => {
          console.error('Error auto-scheduling visits for approved plan:', err);
        });
      } catch (schedErr) {
        console.error('Failed to load auto-scheduler after plan approval:', schedErr);
      }
    } catch (saveError) {
      await transaction.rollback();
      throw saveError;
    }

    res.json({
      success: true,
      message: 'Tour plan approved successfully',
      data: plan
    });
  } catch (error) {
    console.error('Approve plan error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// RETURN monthly tour plan for correction
const returnPlan = async (req, res) => {
  try {
    const models = req.app.get('models');
    const { TourPlan, User } = models;
    const plan = await TourPlan.findByPk(req.params.id, {
      include: [{ model: User, as: 'user', attributes: ['id', 'name', 'role'] }]
    });

    if (!plan) {
      return res.status(404).json({
        success: false,
        message: 'Tour plan not found'
      });
    }

    if (plan.status !== 'Submitted') {
      return res.status(400).json({
        success: false,
        message: `Plan status is ${plan.status}, must be Submitted to return.`
      });
    }

    const { comments } = req.body;
    if (!comments || comments.trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Comments/reason are required when returning a plan.'
      });
    }

    // Check role hierarchy
    const creatorRank = ROLE_HIERARCHY[plan.user.role] || 0;
    const approverRank = ROLE_HIERARCHY[req.user.role] || 0;

    if (approverRank <= creatorRank) {
      return res.status(403).json({
        success: false,
        message: `Permission denied. Your role (${req.user.role}) is not authorized to return plans for a ${plan.user.role}.`
      });
    }

    plan.status = 'Returned';
    plan.comments = comments;
    await plan.save();

    res.json({
      success: true,
      message: 'Tour plan returned for correction successfully',
      data: plan
    });
  } catch (error) {
    console.error('Return plan error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET pending approvals:
// - Admin / Super Admin / Opps Team: ALL users' Submitted tour plans
// - All other roles: ONLY direct & indirect subordinates under req.user.id
//   in the Role Management hierarchy tree (user_managers table)
const getPendingApprovals = async (req, res) => {
  try {
    const models = getModels(req);
    const sequelize = getSequelize(req);
    if (!models || !models.TourPlan) {
      throw new Error('Required models are not available');
    }
    const { TourPlan, TourPlanDay, User, Beat, UserManager } = models;
    const { Op } = require('sequelize');

    const normalizedRole = String(req.user?.role || '').trim().toLowerCase();
    const isAdminViewer = ['admin', 'super admin', 'super_admin', 'superadmin', 'opps team', 'opps_team'].includes(normalizedRole);

    const planWhere = { status: 'Submitted' };

    if (!isAdminViewer) {
      const currentUserId = String(req.user?.id || '');
      if (!currentUserId) {
        return res.json({ success: true, data: [] });
      }

      // Load reporting edges from user_managers (source of truth for /admin-dashboard/role-management)
      let edges = [];
      if (UserManager) {
        edges = await UserManager.findAll({
          attributes: ['user_id', 'manager_id'],
          raw: true
        });
      } else if (sequelize) {
        edges = await sequelize.query(
          'SELECT user_id, manager_id FROM user_managers',
          { type: sequelize.QueryTypes.SELECT }
        );
      }

      const childrenByManager = new Map();
      edges.forEach((edge) => {
        if (!edge.manager_id || !edge.user_id) return;
        const mgrId = String(edge.manager_id);
        const subId = String(edge.user_id);
        if (!childrenByManager.has(mgrId)) childrenByManager.set(mgrId, []);
        childrenByManager.get(mgrId).push(subId);
      });

      // BFS to gather all direct & indirect subordinates (cycle-safe)
      const visited = new Set([currentUserId]);
      const queue = [currentUserId];
      const subordinateIds = [];

      while (queue.length > 0) {
        const mgrId = queue.shift();
        const children = childrenByManager.get(mgrId) || [];
        for (const childId of children) {
          if (!visited.has(childId)) {
            visited.add(childId);
            subordinateIds.push(childId);
            queue.push(childId);
          }
        }
      }

      if (subordinateIds.length === 0) {
        return res.json({ success: true, data: [] });
      }

      planWhere.user_id = { [Op.in]: subordinateIds };
    }

    const plans = await TourPlan.findAll({
      where: planWhere,
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'name', 'role', 'employee_code']
        },
        {
          model: TourPlanDay,
          as: 'days',
          include: [
            { model: Beat, as: 'beat1', attributes: ['id', 'name'] },
            { model: Beat, as: 'beat2', attributes: ['id', 'name'] },
            { model: User, as: 'jointWorkWith', attributes: ['id', 'name', 'role'] }
          ]
        }
      ],
      order: [
        ['year', 'DESC'],
        ['month', 'DESC'],
        [{ model: TourPlanDay, as: 'days' }, 'date', 'ASC']
      ]
    });

    const enrichedPlans = await enrichTourPlansWithJointUsers(plans, User, models);

    res.json({
      success: true,
      data: enrichedPlans
    });
  } catch (error) {
    console.error('Get pending approvals error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET all tour plans (Admin only) — supports optional ?lean=true&month=&year= for fast dashboard views
const getAllPlansAdmin = async (req, res) => {
  try {
    const models = getModels(req);
    if (!models || !models.TourPlan) {
      throw new Error('Required models are not available');
    }
    const { TourPlan, TourPlanDay, User, Beat } = models;
    const isLean = req.query.lean === 'true';
    const where = {};
    const month = parseInt(req.query.month, 10);
    const year = parseInt(req.query.year, 10);
    if (Number.isInteger(month) && month >= 1 && month <= 12) where.month = month;
    if (Number.isInteger(year) && year >= 2020) where.year = year;

    if (isLean) {
      const plans = await TourPlan.findAll({
        where,
        attributes: ['id', 'user_id', 'month', 'year', 'status', 'created_at', 'updated_at'],
        include: [
          {
            model: User,
            as: 'user',
            attributes: ['id', 'name', 'role', 'employee_code', 'email']
          }
        ],
        order: [
          ['year', 'DESC'],
          ['month', 'DESC'],
          ['updated_at', 'DESC']
        ]
      });

      const daysCountByPlan = {};
      if (plans.length > 0 && TourPlanDay) {
        try {
          const sequelize = TourPlanDay.sequelize;
          const planIds = plans.map((p) => p.id);
          const counts = await TourPlanDay.findAll({
            where: { tour_plan_id: planIds },
            attributes: ['tour_plan_id', [sequelize.fn('COUNT', sequelize.col('id')), 'days_count']],
            group: ['tour_plan_id'],
            raw: true
          });
          counts.forEach((c) => {
            daysCountByPlan[c.tour_plan_id] = parseInt(c.days_count, 10) || 0;
          });
        } catch {
          // Non-critical count optimization
        }
      }

      const leanData = plans.map((p) => {
        const row = p.toJSON();
        row.daysCount = daysCountByPlan[row.id] || 0;
        return row;
      });

      return res.json({
        success: true,
        lean: true,
        data: leanData
      });
    }

    const plans = await TourPlan.findAll({
      where,
      include: [
        {
          model: User,
          as: 'user',
          attributes: ['id', 'name', 'role', 'employee_code']
        },
        {
          model: TourPlanDay,
          as: 'days',
          include: [
            { model: Beat, as: 'beat1', attributes: ['id', 'name'] },
            { model: Beat, as: 'beat2', attributes: ['id', 'name'] },
            { model: User, as: 'jointWorkWith', attributes: ['id', 'name', 'role'] }
          ]
        }
      ],
      order: [
        ['year', 'DESC'],
        ['month', 'DESC'],
        [{ model: TourPlanDay, as: 'days' }, 'date', 'ASC']
      ]
    });

    const enrichedPlans = await enrichTourPlansWithJointUsers(plans, User, models);

    res.json({
      success: true,
      data: enrichedPlans
    });
  } catch (error) {
    console.error('Get all plans admin error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

const getTourPlanLevel = (roleStr) => {
  const r = String(roleStr || '').trim().toLowerCase();
  if (['national head', 'state head', 'zonal manager'].includes(r)) return 'RSM';
  if (['area manager', 'manager'].includes(r)) return 'ASM';
  return 'MSR';
};

// GET active users who have not submitted a tour plan for a selected month.
// Draft and returned plans are intentionally included: neither has been submitted.
const getNonSubmittingUsersAdmin = async (req, res) => {
  try {
    const models = getModels(req);
    const sequelize = getSequelize(req);
    const { User, TourPlan, UserManager } = models;
    const month = Number(req.query.month || new Date().getMonth() + 1);
    const year = Number(req.query.year || new Date().getFullYear());
    if (!Number.isInteger(month) || month < 1 || month > 12 || !Number.isInteger(year) || year < 2020) {
      return res.status(400).json({ success: false, message: 'A valid month (1-12) and year are required' });
    }

    const { Op } = require('sequelize');
    const eligibleRoles = [
      'National Head',
      'State Head',
      'Zonal Manager',
      'Area Manager',
      'Manager',
      'MSR',
      'User'
    ];
    const [activeUsers, plans, allUsersForMgr, managerLinks] = await Promise.all([
      User.findAll({
        where: { is_active: true, role: { [Op.in]: eligibleRoles } },
        attributes: ['id', 'name', 'email', 'role', 'employee_code'],
        order: [['name', 'ASC']]
      }),
      TourPlan.findAll({
        where: { month, year },
        attributes: ['user_id', 'status', 'updated_at', 'created_at']
      }),
      User.findAll({
        attributes: ['id', 'name', 'role'],
        raw: true
      }).catch(() => []),
      UserManager
        ? UserManager.findAll({ attributes: ['user_id', 'manager_id'], raw: true }).catch(() => [])
        : sequelize
          ? sequelize.query('SELECT user_id, manager_id FROM user_managers', { type: sequelize.QueryTypes.SELECT }).catch(() => [])
          : Promise.resolve([])
    ]);

    const userLookup = new Map();
    allUsersForMgr.forEach((u) => {
      userLookup.set(String(u.id), { name: u.name, role: u.role });
    });

    const primaryManagerByUser = new Map();
    managerLinks.forEach((link) => {
      const uid = String(link.user_id);
      const mgr = userLookup.get(String(link.manager_id));
      if (mgr && !primaryManagerByUser.has(uid)) {
        primaryManagerByUser.set(uid, mgr);
      }
    });

    // A user is counted as submitted when any plan for this period is Submitted or Approved.
    const plansByUser = new Map();
    plans.forEach(plan => {
      const row = plan.toJSON();
      const current = plansByUser.get(row.user_id) || [];
      current.push(row);
      plansByUser.set(row.user_id, current);
    });

    let pendingApprovalUsers = 0;
    let approvedUsers = 0;
    const complianceByLevel = {
      MSR: { expected: 0, submitted: 0, pendingApproval: 0, approved: 0, defaulters: 0 },
      ASM: { expected: 0, submitted: 0, pendingApproval: 0, approved: 0, defaulters: 0 },
      RSM: { expected: 0, submitted: 0, pendingApproval: 0, approved: 0, defaulters: 0 }
    };

    const data = activeUsers.map(user => {
      const level = getTourPlanLevel(user.role);
      complianceByLevel[level].expected += 1;

      const userPlans = plansByUser.get(user.id) || [];
      const isApproved = userPlans.some(plan => plan.status === 'Approved');
      const isPendingApproval = !isApproved && userPlans.some(plan => plan.status === 'Submitted');
      if (isApproved) {
        approvedUsers += 1;
        complianceByLevel[level].submitted += 1;
        complianceByLevel[level].approved += 1;
        return null;
      }
      if (isPendingApproval) {
        pendingApprovalUsers += 1;
        complianceByLevel[level].submitted += 1;
        complianceByLevel[level].pendingApproval += 1;
        return null;
      }

      complianceByLevel[level].defaulters += 1;
      const mostRecentPlan = [...userPlans].sort((a, b) => new Date(b.updatedAt || b.updated_at || b.createdAt || b.created_at) - new Date(a.updatedAt || a.updated_at || a.createdAt || a.created_at))[0];
      const mgr = primaryManagerByUser.get(String(user.id)) || null;
      return {
        id: user.id,
        name: user.name,
        email: user.email,
        role: user.role,
        level,
        employeeCode: user.employee_code,
        managerName: mgr?.name || null,
        managerRole: mgr?.role || null,
        planStatus: mostRecentPlan?.status || 'Not Created',
        lastUpdatedAt: mostRecentPlan?.updatedAt || mostRecentPlan?.updated_at || mostRecentPlan?.createdAt || mostRecentPlan?.created_at || null
      };
    }).filter(Boolean);

    res.json({
      success: true,
      month,
      year,
      summary: {
        activeUsers: activeUsers.length,
        submittedUsers: activeUsers.length - data.length,
        pendingApprovalUsers,
        approvedUsers,
        notSubmittedUsers: data.length,
        complianceByLevel
      },
      data
    });
  } catch (error) {
    console.error('Get non-submitting tour-plan users error:', error);
    res.status(500).json({ success: false, message: error.message || 'Unable to load non-submitting users' });
  }
};

// GET users availability for a date
const getUsersAvailability = async (req, res) => {
  try {
    const { date } = req.query;
    if (!date) {
      return res.status(400).json({
        success: false,
        message: 'Date parameter (?date=YYYY-MM-DD) is required'
      });
    }

    const models = req.app.get('models');
    const { User, TourPlan, TourPlanDay } = models;
    const { Op } = require('sequelize');

    // 1. Fetch all active users across all levels who can participate in joint work
    const users = await User.findAll({
      where: {
        role: ['Super Admin', 'Admin', 'National Head', 'State Head', 'Zonal Manager', 'Area Manager', 'Manager', 'MSR', 'User', 'MR'],
        id: { [Op.ne]: req.user.id },
        is_active: true
      },
      attributes: ['id', 'name', 'role', 'employee_code'],
      order: [['name', 'ASC']]
    });

    const userIds = users.map(u => u.id);

    // 2. Query busy days on this specific date
    const busyDays = await TourPlanDay.findAll({
      where: {
        date,
        [Op.or]: [
          // Case A: User has their own approved plan day with busy types
          {
            day_type: ['Leave', 'Weekly off', 'Holiday', 'Meeting'],
            '$tourPlan.status$': 'Approved'
          },
          // Case B: User has accepted joint work as the creator
          {
            day_type: 'Joint work',
            collaboration_status: 'Accepted',
            '$tourPlan.status$': 'Approved'
          },
          // Case C: User is the collaborator in an accepted joint work
          {
            joint_work_with_user_id: { [Op.in]: userIds },
            collaboration_status: 'Accepted'
          }
        ]
      },
      include: [
        {
          model: TourPlan,
          as: 'tourPlan',
          attributes: ['user_id', 'status']
        }
      ]
    });

    // Determine busy user IDs
    const busyUserIds = new Set();
    busyDays.forEach(day => {
      if (day.tourPlan && day.tourPlan.status === 'Approved' && day.tourPlan.user_id) {
        busyUserIds.add(day.tourPlan.user_id);
      }
      if (day.collaboration_status === 'Accepted' && day.joint_work_with_user_id) {
        busyUserIds.add(day.joint_work_with_user_id);
      }
    });

    // Also check joint_work_user_ids and collaboration_statuses for any accepted collaborations on that date
    const jsonbAcceptedDays = await TourPlanDay.findAll({
      where: {
        date,
        [Op.or]: [
          { collaboration_status: 'Accepted' },
          { collaboration_status: 'Partially Accepted' }
        ]
      },
      attributes: ['joint_work_user_ids', 'collaboration_statuses', 'collaboration_status']
    });

    jsonbAcceptedDays.forEach(day => {
      const statuses = day.collaboration_statuses || {};
      if (Array.isArray(day.joint_work_user_ids)) {
        day.joint_work_user_ids.forEach(id => {
          if (id && (statuses[id] === 'Accepted' || (day.collaboration_status === 'Accepted' && !statuses[id]))) {
            busyUserIds.add(id);
          }
        });
      }
    });

    const result = users.map(u => ({
      id: u.id,
      _id: u.id,
      name: u.name,
      role: u.role,
      employeeCode: u.employee_code,
      available: !busyUserIds.has(u.id)
    }));

    res.json({
      success: true,
      data: result
    });
  } catch (error) {
    console.error('Get users availability error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET incoming pending collaboration requests
const getIncomingCollaborations = async (req, res) => {
  try {
    const models = req.app.get('models');
    const sequelize = req.app.get('sequelize');
    const { TourPlan, TourPlanDay, User } = models;
    const { Op } = require('sequelize');

    const incoming = await TourPlanDay.findAll({
      where: {
        day_type: 'Joint work',
        [Op.or]: [
          { joint_work_with_user_id: req.user.id },
          sequelize.literal(`COALESCE(joint_work_user_ids, '[]'::jsonb)::jsonb @> '"${req.user.id}"'::jsonb`)
        ],
        [Op.and]: [
          sequelize.literal(`COALESCE(collaboration_statuses->>'${req.user.id}', collaboration_status) = 'Pending'`)
        ]
      },
      include: [
        {
          model: TourPlan,
          as: 'tourPlan',
          include: [
            {
              model: User,
              as: 'user',
              attributes: ['id', 'name', 'role', 'employee_code']
            }
          ]
        }
      ],
      order: [['date', 'ASC']]
    });

    const enrichedIncoming = await enrichTourPlanDaysWithJointUsers(incoming, User);

    res.json({
      success: true,
      data: enrichedIncoming
    });
  } catch (error) {
    console.error('Get incoming collaborations error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET accepted collaborations for the logged-in user
const getAcceptedCollaborations = async (req, res) => {
  try {
    const models = req.app.get('models');
    const sequelize = req.app.get('sequelize');
    const { TourPlan, TourPlanDay, User } = models;
    const { Op } = require('sequelize');

    const accepted = await TourPlanDay.findAll({
      where: {
        day_type: 'Joint work',
        [Op.or]: [
          { joint_work_with_user_id: req.user.id },
          sequelize.literal(`COALESCE(joint_work_user_ids, '[]'::jsonb)::jsonb @> '"${req.user.id}"'::jsonb`)
        ],
        [Op.and]: [
          sequelize.literal(`COALESCE(collaboration_statuses->>'${req.user.id}', collaboration_status) = 'Accepted'`)
        ]
      },
      include: [
        {
          model: TourPlan,
          as: 'tourPlan',
          include: [
            {
              model: User,
              as: 'user',
              attributes: ['id', 'name', 'role', 'employee_code']
            }
          ]
        }
      ],
      order: [['date', 'ASC']]
    });

    const enrichedAccepted = await enrichTourPlanDaysWithJointUsers(accepted, User);

    res.json({
      success: true,
      data: enrichedAccepted
    });
  } catch (error) {
    console.error('Get accepted collaborations error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// POST send a collaboration request to a target user (defaults to current date if date omitted)
const sendCollaborationRequest = async (req, res) => {
  try {
    const { target_user_id, target_user_ids, date, notes } = req.body;

    const recipientIds = Array.isArray(target_user_ids) && target_user_ids.length > 0
      ? target_user_ids
      : (target_user_id ? [target_user_id] : []);

    if (recipientIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'target_user_id or target_user_ids is required'
      });
    }

    const models = req.app.get('models');
    const { TourPlan, TourPlanDay, User, Beat } = models;

    // Verify recipient user(s) exist in the database
    const validUsers = await User.findAll({
      where: { id: recipientIds },
      attributes: ['id']
    });

    if (validUsers.length === 0) {
      return res.status(404).json({
        success: false,
        message: 'Invalid target_user_id or target_user_ids. User(s) not found in the database.'
      });
    }

    const validUserIds = validUsers.map(u => u.id);

    // Use provided date or default to current date (today) in YYYY-MM-DD format
    let targetDateStr = date;
    if (!targetDateStr) {
      const currentDate = new Date();
      const year = currentDate.getFullYear();
      const monthNum = currentDate.getMonth() + 1;
      const day = String(currentDate.getDate()).padStart(2, '0');
      const monthStr = String(monthNum).padStart(2, '0');
      targetDateStr = `${year}-${monthStr}-${day}`;
    }

    const [yearStr, monthStr] = targetDateStr.split('-');
    const year = parseInt(yearStr, 10);
    const month = parseInt(monthStr, 10);

    // 1. Find or create TourPlan for logged in user for this month/year
    const [tourPlan] = await TourPlan.findOrCreate({
      where: {
        user_id: req.user.id,
        month: month,
        year: year
      },
      defaults: {
        user_id: req.user.id,
        month: month,
        year: year,
        status: 'Approved'
      }
    });

    // 2. Find or create TourPlanDay for logged in user for targetDateStr
    let [planDay] = await TourPlanDay.findOrCreate({
      where: {
        tour_plan_id: tourPlan.id,
        date: targetDateStr
      },
      defaults: {
        tour_plan_id: tourPlan.id,
        date: targetDateStr,
        day_type: 'Joint work',
        joint_work_with_user_id: validUserIds[0],
        joint_work_user_ids: validUserIds,
        collaboration_status: 'Pending',
        handshake_status: 'None'
      }
    });

    // 3. Update day record with joint work details
    const initialStatuses = {};
    validUserIds.forEach(id => {
      initialStatuses[id] = 'Pending';
    });
    planDay.day_type = 'Joint work';
    planDay.joint_work_with_user_id = validUserIds[0];
    planDay.joint_work_user_ids = validUserIds;
    planDay.collaboration_statuses = initialStatuses;
    planDay.collaboration_status = 'Pending';
    planDay.handshake_status = 'None';
    if (notes !== undefined) {
      planDay.notes = notes;
    }
    await planDay.save();

    // 4. Fetch populated day details with partner user and all target users
    const updatedDay = await TourPlanDay.findByPk(planDay.id, {
      include: [
        {
          model: User,
          as: 'jointWorkWith',
          attributes: ['id', 'name', 'employee_code', 'email', 'mobile_number', 'role']
        },
        {
          model: Beat,
          as: 'beat1',
          attributes: ['id', 'name', 'color']
        }
      ]
    });

    const targetUsers = await User.findAll({
      where: { id: validUserIds },
      attributes: ['id', 'name', 'employee_code', 'email', 'mobile_number', 'role']
    });

    const responseData = {
      ...updatedDay.toJSON(),
      target_users: targetUsers
    };

    res.json({
      success: true,
      message: `Collaboration request sent successfully for ${targetDateStr}`,
      data: responseData
    });
  } catch (error) {
    console.error('Send collaboration request error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to send collaboration request'
    });
  }
};

// POST respond to a collaboration request (accept/reject)
// In multi-coworker joint work, only the responding user's status is updated!
const respondToCollaboration = async (req, res) => {
  try {
    const { dayId } = req.params;
    const { action } = req.body; // 'accept' or 'reject'

    if (!['accept', 'reject'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: 'Action must be either accept or reject'
      });
    }

    const models = getModels(req);
    const sequelize = getSequelize(req);
    const { TourPlanDay, TourPlan, User } = models;
    const { Op } = require('sequelize');

    const day = await TourPlanDay.findOne({
      where: {
        id: dayId,
        day_type: 'Joint work',
        [Op.or]: [
          { joint_work_with_user_id: req.user.id },
          sequelize.literal(`COALESCE(joint_work_user_ids, '[]'::jsonb)::jsonb @> '"${req.user.id}"'::jsonb`)
        ]
      },
      include: [
        {
          model: TourPlan,
          as: 'tourPlan'
        }
      ]
    });

    if (!day) {
      return res.status(404).json({
        success: false,
        message: 'Collaboration request not found for this day'
      });
    }

    const targetDate = day.date;
    const senderUserId = day.tourPlan.user_id;
    const acceptorUserId = req.user.id;

    // 1. Update ONLY this responding user's status in collaboration_statuses
    const currentStatuses = { ...(day.collaboration_statuses || {}) };
    currentStatuses[acceptorUserId] = action === 'accept' ? 'Accepted' : 'Rejected';
    day.collaboration_statuses = currentStatuses;

    // 2. Compute overall collaboration_status for the day based on all participants
    const userIds = Array.isArray(day.joint_work_user_ids) && day.joint_work_user_ids.length > 0
      ? day.joint_work_user_ids
      : (day.joint_work_with_user_id ? [day.joint_work_with_user_id] : []);

    const totalCount = userIds.length;
    const acceptedCount = userIds.filter(id => currentStatuses[id] === 'Accepted').length;
    const rejectedCount = userIds.filter(id => currentStatuses[id] === 'Rejected').length;

    if (totalCount === 0) {
      day.collaboration_status = 'None';
    } else if (acceptedCount === totalCount) {
      day.collaboration_status = 'Accepted';
    } else if (acceptedCount > 0) {
      day.collaboration_status = 'Partially Accepted';
    } else if (rejectedCount === totalCount) {
      day.collaboration_status = 'Rejected';
    } else {
      day.collaboration_status = 'Pending';
    }

    day.handshake_status = 'None';
    await day.save();

    // 3. If accepted, synchronize ONLY this acceptor's (User B) own TourPlanDay on targetDate
    if (action === 'accept') {
      const [yearStr, monthStr] = targetDate.split('-');
      const year = parseInt(yearStr, 10);
      const month = parseInt(monthStr, 10);

      const acceptorPlan = await TourPlan.findOne({
        where: { user_id: acceptorUserId, month, year }
      });

      if (acceptorPlan) {
        const acceptorDay = await TourPlanDay.findOne({
          where: { tour_plan_id: acceptorPlan.id, date: targetDate }
        });
        if (acceptorDay) {
          acceptorDay.day_type = 'Joint work';
          acceptorDay.joint_work_with_user_id = senderUserId;
          acceptorDay.joint_work_user_ids = [senderUserId];
          acceptorDay.collaboration_status = 'Accepted';
          acceptorDay.collaboration_statuses = { [senderUserId]: 'Accepted' };
          acceptorDay.handshake_status = 'None';
          await acceptorDay.save();
        }
      }
    }

    const enrichedDay = await enrichTourPlanDaysWithJointUsers(day, User);

    res.json({
      success: true,
      message: `Collaboration request successfully ${action}ed for your schedule!`,
      data: enrichedDay
    });
  } catch (error) {
    console.error('Respond to collaboration error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// POST send/update day schedule and joint work collaboration request directly
// Users can edit anything except beat on any day, and add operation of co-work with available colleagues
const updateDayCollaboration = async (req, res) => {
  try {
    const { dayId } = req.params;
    const { joint_work_user_ids, notes, day_type } = req.body;

    const models = req.app.get('models');
    const { TourPlanDay, TourPlan, User } = models;
    const { Op } = require('sequelize');

    const day = await TourPlanDay.findByPk(dayId, {
      include: [{
        model: TourPlan,
        as: 'tourPlan'
      }]
    });

    if (!day) {
      return res.status(404).json({
        success: false,
        message: 'Tour plan day not found'
      });
    }

    const isOwner = day.tourPlan && day.tourPlan.user_id === req.user.id;
    const isAdmin = req.user && ['Super Admin', 'Admin', 'Opps Team'].includes(req.user.role);

    if (!isOwner && !isAdmin) {
      return res.status(403).json({
        success: false,
        message: 'Permission denied. You can only manage your own tour plan.'
      });
    }

    const userIds = Array.isArray(joint_work_user_ids) ? joint_work_user_ids.filter(Boolean) : [];

    // If joint work colleagues are selected, verify they are actually available on this date
    if (userIds.length > 0) {
      const busyDays = await TourPlanDay.findAll({
        where: {
          date: day.date,
          [Op.or]: [
            {
              day_type: ['Leave', 'Weekly off', 'Holiday', 'Meeting'],
              '$tourPlan.status$': 'Approved',
              '$tourPlan.user_id$': { [Op.in]: userIds }
            },
            {
              day_type: 'Joint work',
              collaboration_status: 'Accepted',
              '$tourPlan.status$': 'Approved',
              '$tourPlan.user_id$': { [Op.in]: userIds }
            },
            {
              joint_work_with_user_id: { [Op.in]: userIds },
              collaboration_status: 'Accepted'
            }
          ]
        },
        include: [{ model: TourPlan, as: 'tourPlan', attributes: ['user_id', 'status'] }]
      });

      const busyUserIds = new Set();
      busyDays.forEach(b => {
        if (b.tourPlan && userIds.includes(b.tourPlan.user_id)) {
          busyUserIds.add(b.tourPlan.user_id);
        }
        if (b.joint_work_with_user_id && userIds.includes(b.joint_work_with_user_id)) {
          busyUserIds.add(b.joint_work_with_user_id);
        }
      });

      const jsonbAccepted = await TourPlanDay.findAll({
        where: {
          date: day.date,
          collaboration_status: 'Accepted'
        },
        attributes: ['joint_work_user_ids']
      });
      jsonbAccepted.forEach(j => {
        if (Array.isArray(j.joint_work_user_ids)) {
          j.joint_work_user_ids.forEach(id => {
            if (userIds.includes(id)) busyUserIds.add(id);
          });
        }
      });

      if (busyUserIds.size > 0) {
        const busyUsers = await User.findAll({
          where: { id: Array.from(busyUserIds) },
          attributes: ['name']
        });
        const busyNames = busyUsers.map(u => u.name).join(', ');
        return res.status(400).json({
          success: false,
          message: `Cannot add coworker(s): ${busyNames} is not available on ${day.date}. Only available coworkers can be added.`
        });
      }
    }

    // Update day_type: user can edit day type to any valid type
    if (day_type) {
      day.day_type = day_type;
    } else if (userIds.length > 0) {
      day.day_type = 'Joint work';
    }

    // Co-work / Joint work handling
    if (day.day_type === 'Joint work') {
      day.joint_work_user_ids = userIds;
      day.joint_work_with_user_id = userIds[0] || null;

      const prevStatuses = day.collaboration_statuses || {};
      const newStatuses = {};
      userIds.forEach(id => {
        newStatuses[id] = prevStatuses[id] || 'Pending';
      });
      day.collaboration_statuses = newStatuses;

      const acceptedCount = userIds.filter(id => newStatuses[id] === 'Accepted').length;
      const rejectedCount = userIds.filter(id => newStatuses[id] === 'Rejected').length;

      if (userIds.length === 0) {
        day.collaboration_status = 'None';
      } else if (acceptedCount === userIds.length) {
        day.collaboration_status = 'Accepted';
      } else if (acceptedCount > 0) {
        day.collaboration_status = 'Partially Accepted';
      } else if (rejectedCount === userIds.length) {
        day.collaboration_status = 'Rejected';
      } else {
        day.collaboration_status = 'Pending';
      }
    } else {
      // If switched away from Joint work, clear collaboration
      day.joint_work_user_ids = [];
      day.joint_work_with_user_id = null;
      day.collaboration_statuses = {};
      day.collaboration_status = 'None';
    }

    // Notes can be edited on any day
    if (notes !== undefined) {
      day.notes = notes;
    }

    // NOTE: beat_id_1 and beat_id_2 are intentionally NOT updated! Beat is locked on any day.

    await day.save();

    const enrichedDay = await enrichTourPlanDaysWithJointUsers(day, User);

    res.json({
      success: true,
      message: day.day_type === 'Joint work' && userIds.length > 0
        ? 'Day updated and joint work collaboration request sent!'
        : 'Day schedule updated successfully!',
      data: enrichedDay
    });
  } catch (error) {
    console.error('Update day collaboration error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// POST send same-day change request
const requestDayChange = async (req, res) => {
  try {
    const { dayId } = req.params;
    const { reason, beat_id_1, beat_id_2, day_type } = req.body;

    if (!reason) {
      return res.status(400).json({
        success: false,
        message: 'Reason is required for a change request'
      });
    }

    const models = req.app.get('models');
    const { TourPlanDay, TourPlan, Beat, DoctorVisit, ChemistVisit, StockistVisit } = models;
    const sequelize = req.app.get('sequelize');

    // Find the day and verify ownership
    const day = await TourPlanDay.findByPk(dayId, {
      include: [{
        model: TourPlan,
        as: 'tourPlan'
      }]
    });

    if (!day) {
      return res.status(404).json({
        success: false,
        message: 'Tour plan day not found'
      });
    }

    if (day.tourPlan.user_id !== req.user.id) {
      return res.status(403).json({
        success: false,
        message: 'Permission denied. You can only request changes for your own tour plan.'
      });
    }

    if (day.tourPlan.status !== 'Approved') {
      return res.status(400).json({
        success: false,
        message: 'Cannot request changes on a plan that is not Approved'
      });
    }

    // Validate that date is not in the past
    const todayStr = new Date().toISOString().split('T')[0];
    if (day.date < todayStr) {
      return res.status(400).json({
        success: false,
        message: 'Cannot request changes for past dates'
      });
    }

    // Optional validations for beats if provided
    if (beat_id_1) {
      const beat1 = await Beat.findByPk(beat_id_1);
      if (!beat1) {
        return res.status(404).json({ success: false, message: 'Requested Beat 1 not found' });
      }
    }
    if (beat_id_2) {
      const beat2 = await Beat.findByPk(beat_id_2);
      if (!beat2) {
        return res.status(404).json({ success: false, message: 'Requested Beat 2 not found' });
      }
    }

    const currentDirectCount = day.tourPlan.direct_changes_count || 0;

    if (currentDirectCount < 3) {
      // Direct Change Allowed (Auto-Approved)
      day.beat_id_1 = beat_id_1 || null;
      day.beat_id_2 = beat_id_2 || null;
      day.day_type = day_type || 'Field';
      day.change_request_status = 'Approved';
      day.change_request_reason = reason;
      day.change_request_beat_id_1 = beat_id_1 || null;
      day.change_request_beat_id_2 = beat_id_2 || null;
      day.change_request_day_type = day_type || 'Field';
      day.change_request_comments = 'Auto-approved (Direct monthly change allowance)';

      await day.save();

      // Increment direct_changes_count on tourPlan
      day.tourPlan.direct_changes_count = currentDirectCount + 1;
      await day.tourPlan.save();

      // Reschedule auto-visits for this date
      try {
        await DoctorVisit.destroy({ where: { user_id: day.tourPlan.user_id, date: day.date, confirmed: false } });
        await ChemistVisit.destroy({ where: { user_id: day.tourPlan.user_id, date: day.date, confirmed: false } });
        await StockistVisit.destroy({ where: { user_id: day.tourPlan.user_id, date: day.date, confirmed: false } });

        const autoScheduler = require('../utils/autoScheduler');
        if (autoScheduler && autoScheduler.autoScheduleVisits) {
          await autoScheduler.autoScheduleVisits(sequelize, models, day.tourPlan.user_id, day.date, day.date, 'all');
        }
      } catch (schedErr) {
        console.error('Error auto-scheduling visits on direct change:', schedErr);
      }

      return res.json({
        success: true,
        autoApproved: true,
        directChangesUsed: currentDirectCount + 1,
        message: `Beat updated directly! (${currentDirectCount + 1}/3 free monthly changes used)`,
        data: day
      });
    } else {
      // 4th Change Onwards -> Pending Approval Request
      day.change_request_status = 'Pending';
      day.change_request_reason = reason;
      day.change_request_beat_id_1 = beat_id_1 || null;
      day.change_request_beat_id_2 = beat_id_2 || null;
      day.change_request_day_type = day_type || 'Field';
      day.change_request_comments = null;

      await day.save();

      return res.json({
        success: true,
        autoApproved: false,
        directChangesUsed: currentDirectCount,
        message: 'Monthly 3 direct change limit reached. Approval request submitted to ASM/Manager.',
        data: day
      });
    }
  } catch (error) {
    console.error('Request day change error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET pending same-day change requests for juniors
const getPendingChangeRequests = async (req, res) => {
  try {
    const models = req.app.get('models');
    const { TourPlanDay, TourPlan, User, Beat } = models;

    let userWhere = {};
    if (!['Super Admin', 'Admin', 'Opps Team'].includes(req.user.role)) {
      const approverRank = ROLE_HIERARCHY[req.user.role] || 0;
      const juniorRolesList = Object.keys(ROLE_HIERARCHY).filter(role => ROLE_HIERARCHY[role] < approverRank);
      userWhere = { role: juniorRolesList };
    }

    const pendingRequests = await TourPlanDay.findAll({
      where: {
        change_request_status: 'Pending'
      },
      include: [
        {
          model: TourPlan,
          as: 'tourPlan',
          required: true,
          include: [{
            model: User,
            as: 'user',
            where: userWhere,
            attributes: ['id', 'name', 'role', 'employee_code']
          }]
        },
        { model: Beat, as: 'beat1', attributes: ['id', 'name'] },
        { model: Beat, as: 'beat2', attributes: ['id', 'name'] },
        { model: Beat, as: 'changeRequestBeat1', attributes: ['id', 'name'] },
        { model: Beat, as: 'changeRequestBeat2', attributes: ['id', 'name'] }
      ],
      order: [['date', 'ASC']]
    });

    res.json({
      success: true,
      data: pendingRequests
    });
  } catch (error) {
    console.error('Get pending change requests error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// POST respond to a pending same-day change request
const respondToDayChangeRequest = async (req, res) => {
  const sequelize = req.app.get('sequelize');
  const transaction = await sequelize.transaction();
  let committed = false;

  try {
    const { dayId } = req.params;
    const { action, comments } = req.body; // 'approve' or 'reject'

    if (!['approve', 'reject'].includes(action)) {
      return res.status(400).json({
        success: false,
        message: 'Action must be either approve or reject'
      });
    }

    const models = req.app.get('models');
    const { TourPlanDay, TourPlan, User, DoctorVisit, ChemistVisit, StockistVisit } = models;

    const day = await TourPlanDay.findByPk(dayId, {
      include: [{
        model: TourPlan,
        as: 'tourPlan',
        include: [{
          model: User,
          as: 'user',
          attributes: ['id', 'name', 'role']
        }]
      }],
      transaction
    });

    if (!day || day.change_request_status !== 'Pending') {
      return res.status(404).json({
        success: false,
        message: 'Pending change request not found'
      });
    }

    // Verify role hierarchy: approver must be strictly higher rank than creator (unless Admin / Super Admin / Opps Team)
    if (!['Super Admin', 'Admin', 'Opps Team'].includes(req.user.role)) {
      const creatorRank = ROLE_HIERARCHY[day.tourPlan.user.role] || 0;
      const approverRank = ROLE_HIERARCHY[req.user.role] || 0;

      if (approverRank <= creatorRank) {
        return res.status(403).json({
          success: false,
          message: `Permission denied. Your role (${req.user.role}) is not authorized to approve requests for a ${day.tourPlan.user.role}.`
        });
      }
    }

    if (action === 'approve') {
      // 1. Update the actual tour plan day's beats and day_type
      day.beat_id_1 = day.change_request_beat_id_1;
      day.beat_id_2 = day.change_request_beat_id_2;
      day.day_type = day.change_request_day_type;
      day.change_request_status = 'Approved';
      day.change_request_comments = comments || null;
      await day.save({ transaction });

      // Commit the transaction first so the new day beats are visible to auto-scheduling
      await transaction.commit();
      committed = true;

      // 2. Perform rescheduling of visits for today
      try {
        console.log(`Rescheduling auto-visits for user ${day.tourPlan.user_id} on date ${day.date}...`);

        // Delete all unconfirmed visits for today
        await DoctorVisit.destroy({ where: { user_id: day.tourPlan.user_id, date: day.date, confirmed: false } });
        await ChemistVisit.destroy({ where: { user_id: day.tourPlan.user_id, date: day.date, confirmed: false } });
        await StockistVisit.destroy({ where: { user_id: day.tourPlan.user_id, date: day.date, confirmed: false } });

        // Trigger new auto-scheduling
        const { autoScheduleVisits } = require('../utils/autoScheduler');
        await autoScheduleVisits(sequelize, models, day.tourPlan.user_id, day.date, day.date, 'all');
      } catch (scheduleErr) {
        console.error('Failed to reschedule visits after change request approval:', scheduleErr);
      }
    } else {
      // Reject change request
      day.change_request_status = 'Rejected';
      day.change_request_comments = comments || null;
      await day.save({ transaction });
      await transaction.commit();
      committed = true;
    }

    res.json({
      success: true,
      message: `Change request successfully ${action}d`,
      data: day
    });
  } catch (error) {
    if (!committed) {
      await transaction.rollback();
    }
    console.error('Respond to day change error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// DELETE a tour plan by ID
const deletePlan = async (req, res) => {
  try {
    const { id } = req.params;
    const models = req.app.get('models');
    const { TourPlan, TourPlanDay, DoctorVisit, ChemistVisit, StockistVisit } = models;

    const plan = await TourPlan.findByPk(id);

    if (!plan) {
      return res.status(404).json({
        success: false,
        message: 'Tour plan not found'
      });
    }

    // Authorization checks:
    // 1. User can delete their own plan. Admins can delete any plan.
    if (plan.user_id !== req.user.id && req.user.role !== 'Admin') {
      return res.status(403).json({
        success: false,
        message: 'Permission denied. You can only delete your own tour plans.'
      });
    }

    // Status checks for non-admins:
    // Only Draft or Returned plans can be deleted by standard users.
    if (req.user.role !== 'Admin' && !['Draft', 'Returned'].includes(plan.status)) {
      return res.status(400).json({
        success: false,
        message: `Cannot delete a tour plan that is ${plan.status}. Please contact an administrator.`
      });
    }

    // If the plan was approved, clean up any unconfirmed visits generated from it
    if (plan.status === 'Approved') {
      const days = await TourPlanDay.findAll({
        where: { tour_plan_id: plan.id }
      });
      const dates = days.map(d => d.date);

      if (dates.length > 0) {
        await DoctorVisit.destroy({
          where: {
            user_id: plan.user_id,
            date: { [require('sequelize').Op.in]: dates },
            confirmed: false
          }
        });
        await ChemistVisit.destroy({
          where: {
            user_id: plan.user_id,
            date: { [require('sequelize').Op.in]: dates },
            confirmed: false
          }
        });
        await StockistVisit.destroy({
          where: {
            user_id: plan.user_id,
            date: { [require('sequelize').Op.in]: dates },
            confirmed: false
          }
        });
      }
    }

    await plan.destroy();

    res.json({
      success: true,
      message: 'Tour plan deleted successfully'
    });
  } catch (error) {
    console.error('Delete tour plan error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// POST perform joint work handshake verification with 200m geo-fence check
const performJointWorkHandshake = async (req, res) => {
  try {
    const { dayId } = req.params;
    const { latitude, longitude, partner_latitude, partner_longitude } = req.body;

    if (!latitude || !longitude) {
      return res.status(400).json({
        success: false,
        message: 'Current GPS location (latitude and longitude) is required'
      });
    }

    const models = getModels(req);
    const sequelize = getSequelize(req);
    const { TourPlanDay, TourPlan, User } = models;

    const day = await TourPlanDay.findByPk(dayId, {
      include: [
        {
          model: TourPlan,
          as: 'tourPlan',
          include: [{ model: User, as: 'user', attributes: ['id', 'name', 'role'] }]
        },
        { model: User, as: 'jointWorkWith', attributes: ['id', 'name', 'role'] }
      ]
    });

    if (!day) {
      return res.status(404).json({
        success: false,
        message: 'Tour plan day not found'
      });
    }

    const isCreator = day.tourPlan.user_id === req.user.id;
    let partnerId = null;
    let partnerName = 'Colleague';

    if (isCreator) {
      partnerId = day.joint_work_with_user_id || (Array.isArray(day.joint_work_user_ids) ? day.joint_work_user_ids[0] : null);
      partnerName = day.jointWorkWith ? day.jointWorkWith.name : 'Colleague';
    } else {
      partnerId = day.tourPlan.user_id;
      partnerName = day.tourPlan.user ? day.tourPlan.user.name : 'MR';
    }

    let partnerLat = partner_latitude ? parseFloat(partner_latitude) : null;
    let partnerLng = partner_longitude ? parseFloat(partner_longitude) : null;

    if ((!partnerLat || !partnerLng) && partnerId) {
      try {
        const [latestLocation] = await sequelize.query(`
          SELECT 
            (payload->>'latitude')::numeric as lat, 
            (payload->>'longitude')::numeric as lng 
          FROM offline_bg_trackings 
          WHERE user_id = :partnerId 
            AND payload->>'latitude' IS NOT NULL 
            AND payload->>'longitude' IS NOT NULL 
          ORDER BY created_at_utc DESC 
          LIMIT 1
        `, {
          replacements: { partnerId },
          type: sequelize.QueryTypes.SELECT
        });

        if (latestLocation && latestLocation.lat && latestLocation.lng) {
          partnerLat = parseFloat(latestLocation.lat);
          partnerLng = parseFloat(latestLocation.lng);
        }
      } catch (locErr) {
        console.error('Error fetching partner location from tracking:', locErr);
      }
    }

    if (!partnerLat || !partnerLng) {
      partnerLat = parseFloat(latitude);
      partnerLng = parseFloat(longitude);
    }

    const userLat = parseFloat(latitude);
    const userLng = parseFloat(longitude);

    const getDistance = (lat1, lon1, lat2, lon2) => {
      const R = 6371e3;
      const φ1 = (lat1 * Math.PI) / 180;
      const φ2 = (lat2 * Math.PI) / 180;
      const Δφ = ((lat2 - lat1) * Math.PI) / 180;
      const Δλ = ((lon2 - lon1) * Math.PI) / 180;
      const a = Math.sin(Δφ / 2) * Math.sin(Δφ / 2) + Math.cos(φ1) * Math.cos(φ2) * Math.sin(Δλ / 2) * Math.sin(Δλ / 2);
      const c = 2 * Math.atan2(Math.sqrt(a), Math.sqrt(1 - a));
      return R * c;
    };

    const distanceMeters = getDistance(userLat, userLng, partnerLat, partnerLng);
    const roundedDistance = Math.round(distanceMeters);

    day.handshake_time = new Date();
    day.handshake_user_lat = userLat;
    day.handshake_user_lng = userLng;
    day.handshake_partner_lat = partnerLat;
    day.handshake_partner_lng = partnerLng;
    day.handshake_distance_meters = roundedDistance;
    day.handshake_verified_by_user_id = req.user.id;

    if (distanceMeters <= 200) {
      day.handshake_status = 'Completed';
      await day.save();

      return res.json({
        success: true,
        verified: true,
        distanceMeters: roundedDistance,
        message: `Handshake verified! You are working together with ${partnerName} (Distance: ${roundedDistance}m).`,
        data: day
      });
    } else {
      day.handshake_status = 'Failed';
      await day.save();

      return res.status(400).json({
        success: false,
        verified: false,
        distanceMeters: roundedDistance,
        message: `Handshake refused! You are currently ${roundedDistance} meters away from ${partnerName}. You must be within 200 meters of each other to verify Joint Work.`,
        data: day
      });
    }
  } catch (error) {
    console.error('Perform joint work handshake error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET all joint work handshake data for Admin Panel
const getAdminHandshakeData = async (req, res) => {
  try {
    const models = req.app.get('models');
    const { TourPlan, TourPlanDay, User, Beat } = models;
    const { Op } = require('sequelize');

    const handshakes = await TourPlanDay.findAll({
      where: {
        [Op.or]: [
          { day_type: 'Joint work' },
          { joint_work_with_user_id: { [Op.ne]: null } },
          { handshake_status: { [Op.ne]: 'None' } }
        ]
      },
      include: [
        {
          model: TourPlan,
          as: 'tourPlan',
          required: true,
          include: [
            {
              model: User,
              as: 'user',
              attributes: ['id', 'name', 'role', 'employee_code']
            }
          ]
        },
        { model: User, as: 'jointWorkWith', attributes: ['id', 'name', 'role', 'employee_code'] },
        { model: Beat, as: 'beat1', attributes: ['id', 'name'] },
        { model: Beat, as: 'beat2', attributes: ['id', 'name'] }
      ],
      order: [['date', 'DESC']]
    });

    const enrichedHandshakes = await enrichTourPlanDaysWithJointUsers(handshakes, User);

    res.json({
      success: true,
      data: enrichedHandshakes
    });
  } catch (error) {
    console.error('Get admin handshake data error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

module.exports = {
  getMyPlans,
  getPlanById,
  saveDraft,
  submitPlan,
  approvePlan,
  returnPlan,
  getPendingApprovals,
  getAllPlansAdmin,
  getNonSubmittingUsersAdmin,
  getUsersAvailability,
  getIncomingCollaborations,
  getAcceptedCollaborations,
  sendCollaborationRequest,
  respondToCollaboration,
  updateDayCollaboration,
  performJointWorkHandshake,
  getAdminHandshakeData,
  requestDayChange,
  getPendingChangeRequests,
  respondToDayChangeRequest,
  deletePlan
};
