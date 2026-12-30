// src/webDashboard/dualPeriodKpiController.js
// Dedicated SQL-aggregated dual-period KPI endpoint for Admin Dashboard:
// Calculates current reporting month (MTD / monthly average) and all-time metrics separately.

const getSequelize = (req) =>
  req.tenantSequelize ||
  (req.app && req.app.get('sequelize')) ||
  require('../config/database').sequelize;

const EXCLUDED_ROLES = [
  'super admin',
  'admin',
  'super_admin',
  'superadmin',
  'administrator',
  'opps team',
  'opps_team',
  'accounts',
  'logistics'
];

const getIstNowParts = () => {
  const formatted = new Intl.DateTimeFormat('en-CA', {
    timeZone: 'Asia/Kolkata',
    year: 'numeric',
    month: '2-digit',
    day: '2-digit'
  }).format(new Date());
  const [y, m, d] = formatted.split('-').map(Number);
  return { year: y, month: m, day: d, dateStr: formatted };
};

const pad2 = (n) => String(n).padStart(2, '0');

const isUuid = (val) =>
  typeof val === 'string' &&
  /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(val.trim());

const toNumber = (val, fallback = 0) => {
  const n = Number(val);
  return Number.isFinite(n) ? n : fallback;
};

const round2 = (val) => parseFloat(toNumber(val, 0).toFixed(2));
const round1 = (val) => parseFloat(toNumber(val, 0).toFixed(1));

/**
 * Resolves optional headOffice & manager query filters into arrays of UUIDs.
 * Returns null when unfiltered (company-wide).
 */
const resolveFilterScope = async (sequelize, headOfficeParam, managerParam) => {
  const hasHo = headOfficeParam && String(headOfficeParam).trim().toLowerCase() !== 'all';
  const hasMgr = managerParam && String(managerParam).trim().toLowerCase() !== 'all';

  if (!hasHo && !hasMgr) {
    return {
      isFiltered: false,
      headOfficeIds: null,
      userIds: null
    };
  }

  let headOfficeIds = null;
  let userIds = null;

  if (hasHo) {
    const rawHo = String(headOfficeParam).trim();
    const hoRows = await sequelize.query(
      isUuid(rawHo)
        ? `SELECT id FROM head_offices WHERE id = :val`
        : `SELECT id FROM head_offices WHERE LOWER(TRIM(name)) = LOWER(TRIM(:val))`,
      { replacements: { val: rawHo }, type: sequelize.QueryTypes.SELECT }
    );
    headOfficeIds = hoRows.map((r) => String(r.id));

    if (headOfficeIds.length > 0) {
      const hoUserRows = await sequelize.query(
        `
        SELECT DISTINCT u.id
        FROM users u
        LEFT JOIN user_head_offices uho ON u.id = uho.user_id
        WHERE u.head_office_id IN (:hoIds) OR uho.head_office_id IN (:hoIds)
        `,
        { replacements: { hoIds: headOfficeIds }, type: sequelize.QueryTypes.SELECT }
      );
      userIds = hoUserRows.map((r) => String(r.id));
    } else {
      userIds = [];
    }
  }

  if (hasMgr) {
    const rawMgr = String(managerParam).trim();
    const mgrRows = await sequelize.query(
      isUuid(rawMgr)
        ? `SELECT id FROM users WHERE id = :val LIMIT 1`
        : `SELECT id FROM users WHERE LOWER(TRIM(name)) = LOWER(TRIM(:val)) LIMIT 1`,
      { replacements: { val: rawMgr }, type: sequelize.QueryTypes.SELECT }
    );

    if (mgrRows.length === 0) {
      return { isFiltered: true, headOfficeIds: [], userIds: [] };
    }

    const mgrId = String(mgrRows[0].id);

    // Traverse hierarchy tree downward via recursive CTE (max depth 6)
    const teamRows = await sequelize.query(
      `
      WITH RECURSIVE team AS (
        SELECT :mgrId::uuid AS uid, 0 AS depth
        UNION
        SELECT um.user_id::uuid, t.depth + 1
        FROM user_managers um
        JOIN team t ON um.manager_id = t.uid
        WHERE t.depth < 6
      )
      SELECT DISTINCT uid::text AS id FROM team
      `,
      { replacements: { mgrId }, type: sequelize.QueryTypes.SELECT }
    ).catch(() => [{ id: mgrId }]);

    const mgrTeamIds = teamRows.map((r) => String(r.id));
    if (userIds === null) {
      userIds = mgrTeamIds;
    } else {
      const teamSet = new Set(mgrTeamIds);
      userIds = userIds.filter((id) => teamSet.has(id));
    }

    // Resolve head offices tied to the manager's team (intersecting with HO filter if present)
    if (mgrTeamIds.length > 0) {
      const mgrHoRows = await sequelize.query(
        `
        SELECT DISTINCT ho_id::text AS id FROM (
          SELECT head_office_id AS ho_id FROM users WHERE id IN (:teamIds) AND head_office_id IS NOT NULL
          UNION
          SELECT head_office_id AS ho_id FROM user_head_offices WHERE user_id IN (:teamIds) AND head_office_id IS NOT NULL
        ) t
        `,
        { replacements: { teamIds: mgrTeamIds }, type: sequelize.QueryTypes.SELECT }
      ).catch(() => []);

      const mgrHoIds = mgrHoRows.map((r) => String(r.id));
      if (headOfficeIds === null) {
        headOfficeIds = mgrHoIds;
      } else {
        const mgrHoSet = new Set(mgrHoIds);
        headOfficeIds = headOfficeIds.filter((id) => mgrHoSet.has(id));
      }
    } else {
      headOfficeIds = [];
    }
  }

  return {
    isFiltered: true,
    headOfficeIds: Array.isArray(headOfficeIds) ? headOfficeIds : null,
    userIds: Array.isArray(userIds) ? userIds : null
  };
};

/**
 * GET /api/web-dashboard/dual-period-kpi
 * Query params:
 *   - month (1-12, defaults to current IST month)
 *   - year (YYYY, defaults to current IST year)
 *   - headOffice (optional name or UUID)
 *   - manager (optional name or UUID)
 */
const getDualPeriodKpi = async (req, res) => {
  try {
    const sequelize = getSequelize(req);
    const istNow = getIstNowParts();

    const parsedMonth = parseInt(req.query.month, 10);
    const parsedYear = parseInt(req.query.year, 10);
    const month = parsedMonth >= 1 && parsedMonth <= 12 ? parsedMonth : istNow.month;
    const year = parsedYear >= 2020 && parsedYear <= 2100 ? parsedYear : istNow.year;

    const daysInMonth = new Date(year, month, 0).getDate();
    const monthStart = `${year}-${pad2(month)}-01`;
    const monthEnd = `${year}-${pad2(month)}-${pad2(daysInMonth)}`;

    const isCurrentMonth = year === istNow.year && month === istNow.month;
    const isPastMonth = year < istNow.year || (year === istNow.year && month < istNow.month);
    const daysRemaining = isCurrentMonth
      ? Math.max(0, daysInMonth - istNow.day)
      : isPastMonth
        ? 0
        : daysInMonth;

    // For MTD averages, never count future dates beyond today in the current month
    const dcrMonthEnd = isCurrentMonth ? istNow.dateStr : monthEnd;

    const periodLabel = new Date(year, month - 1, 1).toLocaleDateString('en-IN', {
      month: 'long',
      year: 'numeric'
    });

    const scope = await resolveFilterScope(
      sequelize,
      req.query.headOffice,
      req.query.manager
    );

    const hasHoScope = scope.isFiltered && Array.isArray(scope.headOfficeIds);
    const hasUserScope = scope.isFiltered && Array.isArray(scope.userIds);
    const emptyHoScope = hasHoScope && scope.headOfficeIds.length === 0;
    const emptyUserScope = hasUserScope && scope.userIds.length === 0;

    // Shared filter clauses
    const hoTargetWhere = hasHoScope ? 'AND st.head_office_id IN (:hoIds)' : '';
    const invStockistJoin = hasHoScope ? 'JOIN stockists s ON it.stockist_id = s.id' : '';
    const invHoWhere = hasHoScope ? 'AND s.head_office_id IN (:hoIds)' : '';
    const vchStockistJoin = hasHoScope ? 'JOIN stockists s ON v.stockist_id = s.id' : '';
    const vchHoWhere = hasHoScope ? 'AND s.head_office_id IN (:hoIds)' : '';

    const expUserWhere = hasUserScope ? 'AND e.user_id IN (:userIds)' : '';
    const tpUserWhere = hasUserScope ? 'AND tp.user_id IN (:userIds)' : '';
    const leaveUserWhere = hasUserScope ? 'AND l.employee_id IN (:userIds)' : '';
    const crUserWhere = hasUserScope ? 'AND tp.user_id IN (:userIds)' : '';
    const dvUserWhere = hasUserScope ? 'AND dv.user_id IN (:userIds)' : '';

    const replacements = {
      month,
      year,
      monthStart,
      monthEnd,
      dcrMonthEnd,
      excludedRoles: EXCLUDED_ROLES,
      ...(hasHoScope && !emptyHoScope ? { hoIds: scope.headOfficeIds } : {}),
      ...(hasUserScope && !emptyUserScope ? { userIds: scope.userIds } : {})
    };

    const runSafe = (promise, fallback) =>
      promise.catch((err) => {
        console.warn('[dualPeriodKpi] query warning:', err.message);
        return fallback;
      });

    // Run all period-separated SQL aggregates in parallel
    const [
      salesTargetRows,
      salesInvoiceRows,
      collectionRows,
      expenseRows,
      tourPlanRows,
      leaveRows,
      changeReqRows,
      dcrSettingRows,
      dcrMonthlyRows,
      dcrAllTimeRows
    ] = await Promise.all([
      // 1A. Monthly HO sales target
      emptyHoScope
        ? Promise.resolve([{ total_target: 0 }])
        : runSafe(
            sequelize.query(
              `
              SELECT COALESCE(SUM(st.target_amount), 0) AS total_target
              FROM sales_targets st
              WHERE st.target_month = :month
                AND st.target_year = :year
                AND st.user_id IS NULL
                ${hoTargetWhere}
              `,
              { replacements, type: sequelize.QueryTypes.SELECT }
            ),
            [{ total_target: 0 }]
          ),

      // 1B. Monthly & all-time sales (canonical invoice value: taxable - discount)
      emptyHoScope
        ? Promise.resolve([{ monthly_sales: 0, monthly_count: 0, all_time_sales: 0, all_time_count: 0, earliest_date: null }])
        : runSafe(
            sequelize.query(
              `
              SELECT
                COALESCE(SUM(CASE
                  WHEN it.invoice_date >= :monthStart AND it.invoice_date <= :monthEnd
                  THEN GREATEST(0, COALESCE(it.taxable_amount, it.amount, 0) - COALESCE(it.discount_amount, 0))
                  ELSE 0
                END), 0) AS monthly_sales,
                COUNT(*) FILTER (
                  WHERE it.invoice_date >= :monthStart AND it.invoice_date <= :monthEnd
                )::int AS monthly_count,
                COALESCE(SUM(
                  GREATEST(0, COALESCE(it.taxable_amount, it.amount, 0) - COALESCE(it.discount_amount, 0))
                ), 0) AS all_time_sales,
                COUNT(*)::int AS all_time_count,
                MIN(it.invoice_date)::text AS earliest_date
              FROM invoice_tracking it
              ${invStockistJoin}
              WHERE (it.status IS NULL OR it.status != 'cancelled')
                ${invHoWhere}
              `,
              { replacements, type: sequelize.QueryTypes.SELECT }
            ),
            [{ monthly_sales: 0, monthly_count: 0, all_time_sales: 0, all_time_count: 0, earliest_date: null }]
          ),

      // 2. Monthly & all-time collection from non-cancelled receipt vouchers
      emptyHoScope
        ? Promise.resolve([{ monthly_collected: 0, monthly_count: 0, all_time_collected: 0, all_time_count: 0, earliest_date: null }])
        : runSafe(
            sequelize.query(
              `
              SELECT
                COALESCE(SUM(CASE
                  WHEN v.voucher_date >= :monthStart AND v.voucher_date <= :monthEnd
                  THEN COALESCE(v.amount, 0)
                  ELSE 0
                END), 0) AS monthly_collected,
                COUNT(*) FILTER (
                  WHERE v.voucher_date >= :monthStart AND v.voucher_date <= :monthEnd
                )::int AS monthly_count,
                COALESCE(SUM(COALESCE(v.amount, 0)), 0) AS all_time_collected,
                COUNT(*)::int AS all_time_count,
                MIN(v.voucher_date)::text AS earliest_date
              FROM vouchers v
              ${vchStockistJoin}
              WHERE (v.status IS NULL OR v.status != 'cancelled')
                ${vchHoWhere}
              `,
              { replacements, type: sequelize.QueryTypes.SELECT }
            ),
            [{ monthly_collected: 0, monthly_count: 0, all_time_collected: 0, all_time_count: 0, earliest_date: null }]
          ),

      // 3A. Pending expenses split by reporting month / previous / all-time
      emptyUserScope
        ? Promise.resolve([{ monthly_cnt: 0, prev_cnt: 0, all_cnt: 0, oldest_at: null }])
        : runSafe(
            sequelize.query(
              `
              SELECT
                COUNT(*) FILTER (
                  WHERE (e.created_at AT TIME ZONE 'Asia/Kolkata')::date >= :monthStart
                    AND (e.created_at AT TIME ZONE 'Asia/Kolkata')::date <= :monthEnd
                )::int AS monthly_cnt,
                COUNT(*) FILTER (
                  WHERE (e.created_at AT TIME ZONE 'Asia/Kolkata')::date < :monthStart
                )::int AS prev_cnt,
                COUNT(*)::int AS all_cnt,
                MIN(e.created_at)::text AS oldest_at
              FROM expenses e
              WHERE LOWER(e.status::text) = 'pending'
                ${expUserWhere}
              `,
              { replacements, type: sequelize.QueryTypes.SELECT }
            ),
            [{ monthly_cnt: 0, prev_cnt: 0, all_cnt: 0, oldest_at: null }]
          ),

      // 3B. Pending tour plans (status = 'Submitted')
      emptyUserScope
        ? Promise.resolve([{ monthly_cnt: 0, prev_cnt: 0, all_cnt: 0, oldest_at: null }])
        : runSafe(
            sequelize.query(
              `
              SELECT
                COUNT(*) FILTER (
                  WHERE (tp.created_at AT TIME ZONE 'Asia/Kolkata')::date >= :monthStart
                    AND (tp.created_at AT TIME ZONE 'Asia/Kolkata')::date <= :monthEnd
                )::int AS monthly_cnt,
                COUNT(*) FILTER (
                  WHERE (tp.created_at AT TIME ZONE 'Asia/Kolkata')::date < :monthStart
                )::int AS prev_cnt,
                COUNT(*)::int AS all_cnt,
                MIN(tp.created_at)::text AS oldest_at
              FROM tour_plans tp
              WHERE LOWER(tp.status) = 'submitted'
                ${tpUserWhere}
              `,
              { replacements, type: sequelize.QueryTypes.SELECT }
            ),
            [{ monthly_cnt: 0, prev_cnt: 0, all_cnt: 0, oldest_at: null }]
          ),

      // 3C. Pending leaves
      emptyUserScope
        ? Promise.resolve([{ monthly_cnt: 0, prev_cnt: 0, all_cnt: 0, oldest_at: null }])
        : runSafe(
            sequelize.query(
              `
              SELECT
                COUNT(*) FILTER (
                  WHERE (COALESCE(l.applied_date, l.created_at) AT TIME ZONE 'Asia/Kolkata')::date >= :monthStart
                    AND (COALESCE(l.applied_date, l.created_at) AT TIME ZONE 'Asia/Kolkata')::date <= :monthEnd
                )::int AS monthly_cnt,
                COUNT(*) FILTER (
                  WHERE (COALESCE(l.applied_date, l.created_at) AT TIME ZONE 'Asia/Kolkata')::date < :monthStart
                )::int AS prev_cnt,
                COUNT(*)::int AS all_cnt,
                MIN(COALESCE(l.applied_date, l.created_at))::text AS oldest_at
              FROM leaves l
              WHERE LOWER(l.status::text) = 'pending'
                ${leaveUserWhere}
              `,
              { replacements, type: sequelize.QueryTypes.SELECT }
            ),
            [{ monthly_cnt: 0, prev_cnt: 0, all_cnt: 0, oldest_at: null }]
          ),

      // 3D. Pending tour plan day change requests
      emptyUserScope
        ? Promise.resolve([{ monthly_cnt: 0, prev_cnt: 0, all_cnt: 0, oldest_at: null }])
        : runSafe(
            sequelize.query(
              `
              SELECT
                COUNT(*) FILTER (
                  WHERE (COALESCE(tpd.updated_at, tpd.created_at) AT TIME ZONE 'Asia/Kolkata')::date >= :monthStart
                    AND (COALESCE(tpd.updated_at, tpd.created_at) AT TIME ZONE 'Asia/Kolkata')::date <= :monthEnd
                )::int AS monthly_cnt,
                COUNT(*) FILTER (
                  WHERE (COALESCE(tpd.updated_at, tpd.created_at) AT TIME ZONE 'Asia/Kolkata')::date < :monthStart
                )::int AS prev_cnt,
                COUNT(*)::int AS all_cnt,
                MIN(COALESCE(tpd.updated_at, tpd.created_at))::text AS oldest_at
              FROM tour_plan_days tpd
              JOIN tour_plans tp ON tpd.tour_plan_id = tp.id
              WHERE LOWER(tpd.change_request_status) = 'pending'
                ${crUserWhere}
              `,
              { replacements, type: sequelize.QueryTypes.SELECT }
            ),
            [{ monthly_cnt: 0, prev_cnt: 0, all_cnt: 0, oldest_at: null }]
          ),

      // 4A. Active doctor call target per working day
      runSafe(
        sequelize.query(
          `SELECT doctor_target FROM dcr_settings ORDER BY created_at DESC LIMIT 1`,
          { type: sequelize.QueryTypes.SELECT }
        ),
        []
      ),

      // 4B. Current reporting month avg confirmed doctor calls per active working user-day
      emptyUserScope
        ? Promise.resolve([{ total_calls: 0, working_user_days: 0 }])
        : runSafe(
            sequelize.query(
              `
              SELECT
                COUNT(*)::int AS total_calls,
                COUNT(DISTINCT (dv.user_id::text || '|' || dv.date::text))::int AS working_user_days
              FROM doctor_visits dv
              JOIN users u ON dv.user_id = u.id
              WHERE dv.confirmed = true
                AND dv.date >= :monthStart
                AND dv.date <= :dcrMonthEnd
                AND LOWER(TRIM(COALESCE(u.role, ''))) NOT IN (:excludedRoles)
                ${dvUserWhere}
              `,
              { replacements, type: sequelize.QueryTypes.SELECT }
            ),
            [{ total_calls: 0, working_user_days: 0 }]
          ),

      // 4C. All-time avg confirmed doctor calls per active working user-day
      emptyUserScope
        ? Promise.resolve([{ total_calls: 0, working_user_days: 0, earliest_date: null }])
        : runSafe(
            sequelize.query(
              `
              SELECT
                COUNT(*)::int AS total_calls,
                COUNT(DISTINCT (dv.user_id::text || '|' || dv.date::text))::int AS working_user_days,
                MIN(dv.date)::text AS earliest_date
              FROM doctor_visits dv
              JOIN users u ON dv.user_id = u.id
              WHERE dv.confirmed = true
                AND LOWER(TRIM(COALESCE(u.role, ''))) NOT IN (:excludedRoles)
                ${dvUserWhere}
              `,
              { replacements, type: sequelize.QueryTypes.SELECT }
            ),
            [{ total_calls: 0, working_user_days: 0, earliest_date: null }]
          )
    ]);

    // Assemble Sales
    const targetAmt = round2(salesTargetRows?.[0]?.total_target);
    const invRow = salesInvoiceRows?.[0] || {};
    const monthlySales = round2(invRow.monthly_sales);
    const allTimeSales = round2(invRow.all_time_sales);
    const salesPct = targetAmt > 0 ? Math.round((monthlySales / targetAmt) * 100) : 0;
    const salesGap = round2(Math.max(0, targetAmt - monthlySales));
    const reqPerDay = daysRemaining > 0 ? round2(salesGap / daysRemaining) : salesGap;

    // Assemble Collection
    const vchRow = collectionRows?.[0] || {};
    const monthlyCollected = round2(vchRow.monthly_collected);
    const allTimeCollected = round2(vchRow.all_time_collected);

    // Assemble Approvals
    const expRow = expenseRows?.[0] || {};
    const tpRow = tourPlanRows?.[0] || {};
    const lvRow = leaveRows?.[0] || {};
    const crRow = changeReqRows?.[0] || {};

    const apprMonthly = {
      expenses: toNumber(expRow.monthly_cnt),
      tourPlans: toNumber(tpRow.monthly_cnt),
      leaves: toNumber(lvRow.monthly_cnt),
      changeRequests: toNumber(crRow.monthly_cnt)
    };
    apprMonthly.total =
      apprMonthly.expenses +
      apprMonthly.tourPlans +
      apprMonthly.leaves +
      apprMonthly.changeRequests;

    const apprPrevious = {
      expenses: toNumber(expRow.prev_cnt),
      tourPlans: toNumber(tpRow.prev_cnt),
      leaves: toNumber(lvRow.prev_cnt),
      changeRequests: toNumber(crRow.prev_cnt)
    };
    apprPrevious.total =
      apprPrevious.expenses +
      apprPrevious.tourPlans +
      apprPrevious.leaves +
      apprPrevious.changeRequests;

    const apprAllTime = {
      expenses: toNumber(expRow.all_cnt),
      tourPlans: toNumber(tpRow.all_cnt),
      leaves: toNumber(lvRow.all_cnt),
      changeRequests: toNumber(crRow.all_cnt)
    };
    apprAllTime.total =
      apprAllTime.expenses +
      apprAllTime.tourPlans +
      apprAllTime.leaves +
      apprAllTime.changeRequests;

    const oldestCandidates = [expRow.oldest_at, tpRow.oldest_at, lvRow.oldest_at, crRow.oldest_at]
      .filter(Boolean)
      .map((s) => ({ raw: s, ts: Date.parse(s) }))
      .filter((o) => !Number.isNaN(o.ts))
      .sort((a, b) => a.ts - b.ts);
    apprAllTime.oldestDate = oldestCandidates.length > 0 ? new Date(oldestCandidates[0].ts).toISOString() : null;

    // Assemble Field Discipline (DCR avg confirmed doctor calls per working day)
    const doctorTarget = Math.max(1, parseInt(dcrSettingRows?.[0]?.doctor_target, 10) || 10);
    const dcrM = dcrMonthlyRows?.[0] || {};
    const dcrA = dcrAllTimeRows?.[0] || {};
    const mCalls = toNumber(dcrM.total_calls);
    const mDays = toNumber(dcrM.working_user_days);
    const aCalls = toNumber(dcrA.total_calls);
    const aDays = toNumber(dcrA.working_user_days);
    const monthlyAvgDcr = mDays > 0 ? round1(mCalls / mDays) : 0;
    const allTimeAvgDcr = aDays > 0 ? round1(aCalls / aDays) : 0;
    const monthlyDcrPct = Math.round((monthlyAvgDcr / doctorTarget) * 100);

    return res.json({
      success: true,
      period: {
        month,
        year,
        label: periodLabel,
        monthStart,
        monthEnd,
        daysInMonth,
        daysRemaining,
        isCurrentMonth,
        isPastMonth,
        todayIst: istNow.dateStr
      },
      filters: {
        headOffice: req.query.headOffice || 'all',
        manager: req.query.manager || 'all',
        isFiltered: scope.isFiltered
      },
      sales: {
        monthly: {
          target: targetAmt,
          achieved: monthlySales,
          percentage: salesPct,
          gap: salesGap,
          requiredPerDay: reqPerDay,
          invoiceCount: toNumber(invRow.monthly_count)
        },
        allTime: {
          sales: allTimeSales,
          invoiceCount: toNumber(invRow.all_time_count),
          earliestDate: invRow.earliest_date || null
        }
      },
      collection: {
        monthly: {
          collected: monthlyCollected,
          voucherCount: toNumber(vchRow.monthly_count)
        },
        allTime: {
          collected: allTimeCollected,
          voucherCount: toNumber(vchRow.all_time_count),
          earliestDate: vchRow.earliest_date || null
        }
      },
      approvals: {
        monthly: apprMonthly,
        previousMonths: apprPrevious,
        allTime: apprAllTime
      },
      fieldDiscipline: {
        doctorTarget,
        monthly: {
          avgDoctorCalls: monthlyAvgDcr,
          percentage: monthlyDcrPct,
          totalDoctorCalls: mCalls,
          workingUserDays: mDays
        },
        allTime: {
          avgDoctorCalls: allTimeAvgDcr,
          totalDoctorCalls: aCalls,
          workingUserDays: aDays,
          earliestDate: dcrA.earliest_date || null
        }
      },
      calculatedAt: new Date().toISOString()
    });
  } catch (error) {
    console.error('[dualPeriodKpi] error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Failed to compute dual-period dashboard KPIs'
    });
  }
};

module.exports = { getDualPeriodKpi };
