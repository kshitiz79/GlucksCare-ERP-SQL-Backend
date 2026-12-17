// src/userActivityLog/userActivityLogRoutes.js

const express = require('express');
const jwt = require('jsonwebtoken');
const router = express.Router();
const { getActivityLogs, reportClientError, clearOldLogs } = require('./userActivityLogController');
const { authMiddleware } = require('../middleware/authMiddleware');

// Best-effort optional auth + tenant resolver so even pre-login UI crashes are recorded
const optionalAuthForClientLogs = async (req, res, next) => {
    try {
        const authHeader = req.header('Authorization');
        if (authHeader && authHeader.startsWith('Bearer ')) {
            const token = authHeader.replace('Bearer ', '').trim();
            if (token) {
                const decoded = jwt.verify(token, process.env.JWT_SECRET);
                req.user = { id: decoded.id, email: decoded.email, role: decoded.role, name: decoded.name };
                const { getTenantDb, resolveTenantBySlug } = require('../platform/tenantConnectionManager');
                if (decoded?.tenant?.db_name) {
                    const tdb = getTenantDb(decoded.tenant.db_name);
                    req.db = tdb.models;
                } else if (decoded?.tenant?.slug) {
                    const resolved = await resolveTenantBySlug(decoded.tenant.slug);
                    if (resolved?.db?.models) req.db = resolved.db.models;
                }
            }
        }
    } catch (_) {
        // Proceed without failing so client error still gets logged
    }
    next();
};

router.get('/', authMiddleware, getActivityLogs);
router.post('/client-error', optionalAuthForClientLogs, reportClientError);
router.delete('/clear', authMiddleware, clearOldLogs);

module.exports = router;
