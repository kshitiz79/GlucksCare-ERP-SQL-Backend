// src/userActivityLog/userActivityLogController.js

const defaultDb = require('../config/database');
const { Op, fn, col } = require('sequelize');
const UserActivityLogService = require('./userActivityLogService');

const getModels = (req) => req.db || (req.app && req.app.get('models')) || defaultDb;
const getSequelize = (req) => req.tenantSequelize || (req.app && req.app.get('sequelize')) || defaultDb.sequelize;

const LEGACY_ATTRIBUTES = [
    'id', 'user_id', 'email', 'action', 'ip_address',
    'user_agent', 'device_id', 'details', 'created_at', 'updated_at'
];

const isAllowedLogViewer = (user) => {
    if (!user || !user.role) return false;
    const r = String(user.role).trim().toLowerCase();
    return ['super admin', 'superadmin', 'super_admin', 'admin', 'administrator', 'opps team', 'opps_team'].includes(r) || r.includes('admin');
};

const getActivityLogs = async (req, res) => {
    try {
        const models = getModels(req);
        const { UserActivityLog, User } = models;
        if (!isAllowedLogViewer(req.user)) {
            return res.status(403).json({
                success: false,
                msg: 'Access denied. Admin privileges required.'
            });
        }

        const sequelize = UserActivityLog?.sequelize || getSequelize(req);
        const hasExtendedCols = await UserActivityLogService.ensureActivityLogSchema(sequelize);

        const {
            search,
            action,
            level,
            category,
            module: moduleFilter,
            method,
            errorsOnly,
            startDate,
            endDate,
            page = 1,
            limit = 50
        } = req.query;

        const parsedLimit = Math.min(Math.max(parseInt(limit, 10) || 50, 1), 200);
        const parsedPage = Math.max(parseInt(page, 10) || 1, 1);
        const offset = (parsedPage - 1) * parsedLimit;

        const hasUserAssoc = !!(User && UserActivityLog?.associations?.user);
        const userInclude = hasUserAssoc ? [
            {
                model: User,
                as: 'user',
                attributes: ['id', 'name', 'email', 'employee_code', 'role'],
                required: false
            }
        ] : [];

        // If extended columns are unavailable in DB (e.g. restricted ALTER privileges), cleanly query legacy schema
        if (!hasExtendedCols) {
            const legacyWhere = {};
            if (action && action !== 'all') legacyWhere.action = action;
            if (search && search.trim()) {
                const term = `%${search.trim()}%`;
                legacyWhere[Op.or] = [
                    { email: { [Op.iLike]: term } },
                    { action: { [Op.iLike]: term } },
                    { device_id: { [Op.iLike]: term } }
                ];
            }

            const { count, rows: logs } = await UserActivityLog.findAndCountAll({
                attributes: LEGACY_ATTRIBUTES,
                where: legacyWhere,
                limit: parsedLimit,
                offset,
                order: [['created_at', 'DESC']],
                include: userInclude
            });

            return res.json({
                success: true,
                data: logs,
                stats: { total: count, errors: 0, warnings: 0, auth: count, api: 0, frontendErrors: 0 },
                filters: { modules: ['Auth'], actions: [] },
                pagination: {
                    total: count,
                    page: parsedPage,
                    limit: parsedLimit,
                    totalPages: Math.max(Math.ceil(count / parsedLimit), 1)
                }
            });
        }

        const andConditions = [];

        if (action && action !== 'all') {
            andConditions.push({ action });
        }
        if (level && level !== 'all') {
            andConditions.push({ level: String(level).toUpperCase() });
        }
        if (category && category !== 'all') {
            andConditions.push({ category: String(category).toUpperCase() });
        }
        if (moduleFilter && moduleFilter !== 'all') {
            andConditions.push({ module: moduleFilter });
        }
        if (method && method !== 'all') {
            andConditions.push({ method: String(method).toUpperCase() });
        }
        if (errorsOnly === 'true') {
            andConditions.push({
                [Op.or]: [
                    { level: { [Op.in]: ['ERROR', 'CRITICAL', 'WARN'] } },
                    { status_code: { [Op.gte]: 400 } },
                    { category: 'FRONTEND_ERROR' }
                ]
            });
        }
        if (startDate || endDate) {
            const range = {};
            if (startDate) range[Op.gte] = new Date(`${startDate}T00:00:00.000Z`);
            if (endDate) range[Op.lte] = new Date(`${endDate}T23:59:59.999Z`);
            andConditions.push({ created_at: range });
        }
        if (search && search.trim()) {
            const term = `%${search.trim()}%`;
            const searchOr = [
                { email: { [Op.iLike]: term } },
                { action: { [Op.iLike]: term } },
                { message: { [Op.iLike]: term } },
                { endpoint: { [Op.iLike]: term } },
                { module: { [Op.iLike]: term } },
                { device_id: { [Op.iLike]: term } },
                { ip_address: { [Op.iLike]: term } }
            ];
            if (hasUserAssoc) {
                searchOr.push({ '$user.name$': { [Op.iLike]: term } });
            }
            andConditions.push({ [Op.or]: searchOr });
        }

        const where = andConditions.length ? { [Op.and]: andConditions } : {};

        const { count, rows: logs } = await UserActivityLog.findAndCountAll({
            where,
            limit: parsedLimit,
            offset,
            order: [['created_at', 'DESC']],
            include: userInclude,
            subQuery: false
        });

        const [
            totalAll,
            errorsCount,
            warningsCount,
            authCount,
            apiCount,
            frontendErrCount,
            moduleRows,
            actionRows
        ] = await Promise.all([
            UserActivityLog.count().catch(() => count),
            UserActivityLog.count({
                where: {
                    [Op.or]: [
                        { level: { [Op.in]: ['ERROR', 'CRITICAL'] } },
                        { status_code: { [Op.gte]: 500 } }
                    ]
                }
            }).catch(() => 0),
            UserActivityLog.count({
                where: {
                    [Op.or]: [
                        { level: 'WARN' },
                        { status_code: { [Op.between]: [400, 499] } }
                    ]
                }
            }).catch(() => 0),
            UserActivityLog.count({ where: { category: 'AUTH' } }).catch(() => 0),
            UserActivityLog.count({ where: { category: 'API' } }).catch(() => 0),
            UserActivityLog.count({ where: { category: 'FRONTEND_ERROR' } }).catch(() => 0),
            UserActivityLog.findAll({
                attributes: [[fn('DISTINCT', col('module')), 'module']],
                where: { module: { [Op.ne]: null } },
                raw: true
            }).catch(() => []),
            UserActivityLog.findAll({
                attributes: [[fn('DISTINCT', col('action')), 'action']],
                raw: true
            }).catch(() => [])
        ]);

        res.json({
            success: true,
            data: logs,
            stats: {
                total: totalAll,
                errors: errorsCount,
                warnings: warningsCount,
                auth: authCount,
                api: apiCount,
                frontendErrors: frontendErrCount
            },
            filters: {
                modules: moduleRows.map(r => r.module).filter(Boolean).sort(),
                actions: actionRows.map(r => r.action).filter(Boolean).sort()
            },
            pagination: {
                total: count,
                page: parsedPage,
                limit: parsedLimit,
                totalPages: Math.max(Math.ceil(count / parsedLimit), 1)
            }
        });
    } catch (err) {
        console.error('Error fetching activity logs:', err);
        res.status(500).json({
            success: false,
            msg: 'Server error',
            error: err.message
        });
    }
};

// POST /api/user-activity-logs/client-error
const reportClientError = async (req, res) => {
    try {
        const {
            action = 'FRONTEND_RUNTIME_ERROR',
            message,
            stack,
            componentStack,
            url,
            endpoint,
            statusCode,
            module = 'Frontend UI',
            level = 'ERROR',
            details = {}
        } = req.body || {};

        const cleanMsg = String(message || 'Client application error').slice(0, 1000);
        await UserActivityLogService.logActivity(req, {
            userId: req.user?.id || null,
            email: req.user?.email || null,
            action: String(action).slice(0, 100),
            level: String(level).toUpperCase(),
            category: 'FRONTEND_ERROR',
            module,
            method: 'UI',
            endpoint: String(endpoint || url || 'Frontend').slice(0, 490),
            statusCode: statusCode ? parseInt(statusCode, 10) : null,
            message: cleanMsg,
            details: {
                url,
                stack: stack ? String(stack).slice(0, 2500) : undefined,
                componentStack: componentStack ? String(componentStack).slice(0, 2500) : undefined,
                userName: req.user?.name || null,
                userRole: req.user?.role || null,
                ...details
            }
        });

        res.status(201).json({ success: true });
    } catch (err) {
        res.status(200).json({ success: false, msg: err.message });
    }
};

// DELETE /api/user-activity-logs/clear?days=30
const clearOldLogs = async (req, res) => {
    try {
        const { UserActivityLog } = getModels(req);
        if (!isAllowedLogViewer(req.user)) {
            return res.status(403).json({ success: false, msg: 'Access denied' });
        }

        const sequelize = UserActivityLog?.sequelize || getSequelize(req);
        await UserActivityLogService.ensureActivityLogSchema(sequelize);

        const days = parseInt(req.query.days ?? '30', 10);
        let where = {};
        if (!Number.isNaN(days) && days > 0) {
            const cutoff = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
            where = { created_at: { [Op.lt]: cutoff } };
        }

        const deletedCount = await UserActivityLog.destroy({ where });
        res.json({
            success: true,
            message: `Cleared ${deletedCount} log entries.`,
            deletedCount
        });
    } catch (err) {
        res.status(500).json({ success: false, msg: err.message });
    }
};

module.exports = {
    getActivityLogs,
    reportClientError,
    clearOldLogs
};
