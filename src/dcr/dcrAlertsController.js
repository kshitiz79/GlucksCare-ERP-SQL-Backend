const { Op } = require('sequelize');

/**
 * GET /api/dcr/alerts
 * Smart Alerts / Anomaly Detection System
 * Detects: no activity 2+ hrs, GPS mismatches, low call targets, static GPS, ultra-short visits, late DCR submissions
 */
const getDcrAlerts = async (req, res) => {
  try {
    const models = req.app.get('models');
    const sequelize = req.app.get('sequelize');

    if (!models) {
      return res.status(500).json({
        success: false,
        message: 'Database models not initialized'
      });
    }

    const { type, limit = 20, date } = req.query;
    const targetDate = date || new Date().toISOString().substring(0, 10);

    const alerts = [];
    const {
      DoctorVisit,
      ChemistVisit,
      StockistVisit,
      User,
      HeadOffice
    } = models;

    // Helper to format IST time
    const getISTDateString = (d = new Date()) => {
      return new Intl.DateTimeFormat('en-CA', {
        timeZone: 'Asia/Kolkata',
        year: 'numeric',
        month: '2-digit',
        day: '2-digit'
      }).format(d);
    };

    const todayIST = getISTDateString();
    const checkDate = date || todayIST;

    // Roles that do not do field work — same exclusion list as getUserWiseVisits
    const EXCLUDED_ROLES = ['super admin', 'admin', 'super_admin', 'superadmin', 'opps team', 'opps_team', 'accounts', 'logistics'];
    const isExcludedRole = (roleStr) => {
      if (!roleStr || typeof roleStr !== 'string') return false;
      return EXCLUDED_ROLES.includes(roleStr.trim().toLowerCase());
    };

    // Get all active field users (exclude admin/ops/accounts/logistics)
    const allActiveUsers = await User.findAll({
      where: { is_active: true },
      attributes: ['id', 'name', 'employee_code', 'role', 'head_office_id'],
      include: [
        {
          model: HeadOffice,
          as: 'headOffices',
          attributes: ['name'],
          through: { attributes: [] },
          required: false
        }
      ]
    });
    const activeUsers = allActiveUsers.filter(u => !isExcludedRole(u.role));

    // Fetch all visits for today
    const dateWhere = {
      date: {
        [Op.between]: [checkDate, checkDate]
      }
    };

    const [doctorVisits, chemistVisits, stockistVisits] = await Promise.all([
      DoctorVisit.findAll({
        where: dateWhere,
        attributes: ['id', 'user_id', 'created_at', 'createdAt', 'confirmed', 'visit_confirmed', 'latitude', 'longitude', 'visit_duration']
      }),
      ChemistVisit.findAll({
        where: dateWhere,
        attributes: ['id', 'user_id', 'created_at', 'createdAt', 'confirmed', 'visit_confirmed', 'latitude', 'longitude', 'visit_duration']
      }),
      StockistVisit.findAll({
        where: dateWhere,
        attributes: ['id', 'user_id', 'created_at', 'createdAt', 'confirmed', 'visit_confirmed', 'latitude', 'longitude', 'visit_duration']
      })
    ]);

    const allVisits = [...doctorVisits, ...chemistVisits, ...stockistVisits];
    const visitsByUser = new Map();

    allVisits.forEach(v => {
      if (!visitsByUser.has(v.user_id)) {
        visitsByUser.set(v.user_id, []);
      }
      visitsByUser.get(v.user_id).push(v);
    });

    // ALERT 1: No activity for 2+ hours (users with no recent visits)
    const twoHoursAgo = new Date(Date.now() - 2 * 60 * 60 * 1000);
    const morningCutoff = new Date();
    morningCutoff.setHours(9, 0, 0, 0); // 9 AM

    if (!type || type === 'danger') {
      activeUsers.forEach(user => {
        const userVisits = visitsByUser.get(user.id) || [];
        const confirmedVisits = userVisits.filter(v => v.confirmed || v.visit_confirmed);
        
        if (confirmedVisits.length === 0 && new Date() > morningCutoff) {
          const hqName = user.headOffices && user.headOffices.length > 0 
            ? user.headOffices[0].name 
            : 'Unknown HQ';

          alerts.push({
            id: `no-activity-${user.id}`,
            type: 'danger',
            severity: 'high',
            title: 'No activity 2+ hrs',
            description: `${user.name} (${hqName}) has not punched or synced since morning.`,
            user_id: user.id,
            user_name: user.name,
            hq: hqName,
            timestamp: new Date().toISOString(),
            metadata: {
              last_activity: null,
              hours_inactive: ((new Date() - morningCutoff) / (1000 * 60 * 60)).toFixed(2)
            }
          });
        } else if (confirmedVisits.length > 0) {
          const sortedVisits = confirmedVisits.sort((a, b) => {
            const timeA = new Date(a.created_at || a.createdAt);
            const timeB = new Date(b.created_at || b.createdAt);
            return timeB - timeA;
          });

          const lastVisit = sortedVisits[0];
          const lastVisitTime = new Date(lastVisit.created_at || lastVisit.createdAt);

          if (lastVisitTime < twoHoursAgo) {
            const hqName = user.headOffices && user.headOffices.length > 0 
              ? user.headOffices[0].name 
              : 'Unknown HQ';

            const hoursInactive = ((new Date() - lastVisitTime) / (1000 * 60 * 60)).toFixed(1);

            alerts.push({
              id: `no-activity-${user.id}`,
              type: 'danger',
              severity: 'high',
              title: 'No activity 2+ hrs',
              description: `${user.name} (${hqName}) last activity was ${hoursInactive} hours ago.`,
              user_id: user.id,
              user_name: user.name,
              hq: hqName,
              timestamp: new Date().toISOString(),
              metadata: {
                last_activity: lastVisitTime.toISOString(),
                hours_inactive: hoursInactive
              }
            });
          }
        }
      });
    }

    // ALERT 2: GPS Mismatch Detected — one alert per user (deduplicated)
    if (!type || type === 'warning') {
      // Group bad-GPS visits by user so a single user with many null-GPS visits
      // produces exactly one alert (with a count in the description).
      const gpsBadByUser = new Map(); // user_id -> { user, count, firstVisitTime }

      allVisits.forEach(visit => {
        if ((visit.latitude === 0 && visit.longitude === 0) ||
            (visit.latitude === null || visit.longitude === null)) {
          const user = activeUsers.find(u => u.id === visit.user_id);
          if (!user) return;

          if (!gpsBadByUser.has(user.id)) {
            gpsBadByUser.set(user.id, { user, count: 0, firstVisitTime: visit.created_at || visit.createdAt });
          }
          gpsBadByUser.get(user.id).count += 1;
        }
      });

      gpsBadByUser.forEach(({ user, count, firstVisitTime }) => {
        const hqName = user.headOffices && user.headOffices.length > 0
          ? user.headOffices[0].name
          : 'Unknown HQ';

        const visitTime = new Date(firstVisitTime);
        const timeStr = visitTime.toLocaleTimeString('en-IN', {
          hour: '2-digit',
          minute: '2-digit',
          timeZone: 'Asia/Kolkata'
        });

        const countLabel = count > 1 ? ` (${count} visits affected)` : '';

        alerts.push({
          id: `gps-mismatch-${user.id}`,
          type: 'warning',
          severity: 'medium',
          title: 'GPS Mismatch Detected',
          description: `${user.name} (${hqName}) at ${timeStr} — Invalid GPS coordinates detected${countLabel}.`,
          user_id: user.id,
          user_name: user.name,
          hq: hqName,
          timestamp: visitTime.toISOString(),
          metadata: {
            affected_visits_count: count
          }
        });
      });
    }

    // ALERT 3: Low Call Target (users with < 50% of expected calls by noon)
    if (!type || type === 'info') {
      const noonTime = new Date();
      noonTime.setHours(12, 0, 0, 0);

      if (new Date() > noonTime) {
        const lowTargetUsers = activeUsers.filter(user => {
          const userVisits = visitsByUser.get(user.id) || [];
          const confirmedVisits = userVisits.filter(v => v.confirmed || v.visit_confirmed);
          return confirmedVisits.length < 5; // Assuming target is 10, 50% = 5
        });

        if (lowTargetUsers.length > 0) {
          alerts.push({
            id: `low-call-target-${Date.now()}`,
            type: 'info',
            severity: 'low',
            title: 'Low Call Target',
            description: `${lowTargetUsers.length} MRs currently have fewer than 10 doctor calls completed.`,
            user_id: null,
            user_name: 'Multiple Users',
            hq: 'Various HQs',
            timestamp: new Date().toISOString(),
            metadata: {
              affected_users_count: lowTargetUsers.length,
              threshold: 10
            }
          });
        }
      }
    }

    // ALERT 4: Static GPS (same coordinates for 3+ consecutive calls)
    if (!type || type === 'danger') {
      visitsByUser.forEach((visits, userId) => {
        const confirmedVisits = visits
          .filter(v => v.confirmed || v.visit_confirmed)
          .sort((a, b) => {
            const timeA = new Date(a.created_at || a.createdAt);
            const timeB = new Date(b.created_at || b.createdAt);
            return timeA - timeB;
          });

        if (confirmedVisits.length >= 3) {
          let staticCount = 1;
          for (let i = 1; i < confirmedVisits.length; i++) {
            const prev = confirmedVisits[i - 1];
            const curr = confirmedVisits[i];

            if (prev.latitude === curr.latitude && 
                prev.longitude === curr.longitude &&
                prev.latitude !== null && prev.longitude !== null) {
              staticCount++;
              if (staticCount >= 3) {
                const user = activeUsers.find(u => u.id === userId);
                if (user) {
                  const hqName = user.headOffices && user.headOffices.length > 0 
                    ? user.headOffices[0].name 
                    : 'Unknown HQ';

                  alerts.push({
                    id: `static-gps-${userId}`,
                    type: 'danger',
                    severity: 'high',
                    title: 'Repeated Static GPS',
                    description: `${user.name} (${hqName}) location static for ${staticCount} consecutive calls.`,
                    user_id: user.id,
                    user_name: user.name,
                    hq: hqName,
                    timestamp: new Date().toISOString(),
                    metadata: {
                      consecutive_static_calls: staticCount
                    }
                  });
                }
                break;
              }
            } else {
              staticCount = 1;
            }
          }
        }
      });
    }

    // ALERT 5: Ultra-Short Visit (visits under 2 minutes)
    if (!type || type === 'warning') {
      const shortVisits = allVisits.filter(v => {
        const duration = v.visit_duration || 0;
        return (v.confirmed || v.visit_confirmed) && duration > 0 && duration < 2;
      });

      if (shortVisits.length > 0) {
        const userIds = [...new Set(shortVisits.map(v => v.user_id))];
        const affectedUsers = activeUsers.filter(u => userIds.includes(u.id));
        const userNames = affectedUsers.slice(0, 2).map(u => u.name).join(', ');

        alerts.push({
          id: `ultra-short-visit-${Date.now()}`,
          type: 'warning',
          severity: 'medium',
          title: 'Ultra-Short Visit',
          description: `${shortVisits.length} visits under 2 minutes recorded (${userNames}${affectedUsers.length > 2 ? ' and others' : ''}).`,
          user_id: null,
          user_name: 'Multiple Users',
          hq: 'Various HQs',
          timestamp: new Date().toISOString(),
          metadata: {
            short_visits_count: shortVisits.length,
            affected_users_count: affectedUsers.length
          }
        });
      }
    }

    // ALERT 6: Late Cutoff DCR (visits confirmed after 7:00 PM)
    if (!type || type === 'info') {
      const cutoffTime = new Date(checkDate + 'T19:00:00');
      
      const lateVisits = allVisits.filter(v => {
        if (v.confirmed || v.visit_confirmed) {
          const visitTime = new Date(v.created_at || v.createdAt);
          return visitTime > cutoffTime;
        }
        return false;
      });

      if (lateVisits.length > 0) {
        const userIds = [...new Set(lateVisits.map(v => v.user_id))];
        
        alerts.push({
          id: `late-cutoff-dcr-${Date.now()}`,
          type: 'info',
          severity: 'low',
          title: 'Late Cutoff DCR',
          description: `${userIds.length} MRs submitted DCR past the standard 7:00 PM cutoff time.`,
          user_id: null,
          user_name: 'Multiple Users',
          hq: 'Various HQs',
          timestamp: new Date().toISOString(),
          metadata: {
            late_dcr_users_count: userIds.length,
            cutoff_time: '19:00'
          }
        });
      }
    }

    // Apply limit
    const limitedAlerts = alerts.slice(0, parseInt(limit, 10));

    res.json({
      success: true,
      date: checkDate,
      count: limitedAlerts.length,
      total_detected: alerts.length,
      data: limitedAlerts
    });

  } catch (error) {
    console.error('Get DCR alerts error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to fetch DCR alerts'
    });
  }
};

module.exports = {
  getDcrAlerts
};
