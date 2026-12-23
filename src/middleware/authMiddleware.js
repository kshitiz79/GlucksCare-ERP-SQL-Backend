// src/middleware/authMiddleware.js

const jwt = require('jsonwebtoken');
const { User } = require('../config/database');

// Helper to bind tenant models, sequelize, and scoped app context
const bindTenantToRequest = (req, tenantContext, tenantDb) => {
    if (!tenantDb) return;
    req.tenant = tenantContext;
    req.db = tenantDb.models;
    req.tenantSequelize = tenantDb.sequelize;

    const originalApp = req.app;
    if (originalApp) {
        const tenantApp = Object.create(originalApp);
        tenantApp.get = function(name) {
            if (name === 'models') return tenantDb.models;
            if (name === 'sequelize') return tenantDb.sequelize;
            return originalApp.get.call(originalApp, name);
        };
        req.app = tenantApp;
    }
};

// Robust multi-source tenant resolver
const resolveTenantForContext = async (req, decoded) => {
    try {
        const { getTenantDb, resolveTenantBySlug, resolveTenantFromRequest } = require('../platform/tenantConnectionManager');

        // 1. If decoded JWT contains db_name directly
        if (decoded?.tenant?.db_name) {
            const tenantDb = getTenantDb(decoded.tenant.db_name);
            return { tenant: decoded.tenant, tenantDb };
        }

        // 2. If decoded JWT contains tenant slug
        if (decoded?.tenant?.slug) {
            const result = await resolveTenantBySlug(decoded.tenant.slug);
            if (result) {
                return { tenant: result.tenant, tenantDb: result.db };
            }
        }

        // 3. Fallback: Check request headers (x-tenant-slug, x-tenant-id) or host subdomain
        const reqResult = await resolveTenantFromRequest(req);
        if (reqResult) {
            return { tenant: reqResult.tenant, tenantDb: reqResult.db };
        }

        // 4. Fallback: If user ID is in decoded token, find which tenant owns this user
        if (decoded?.id) {
            const { Tenant } = require('../platform/masterDb');
            const allTenants = await Tenant.findAll({ where: { status: 'ACTIVE' } });
            for (const tenant of allTenants) {
                try {
                    const tenantDb = getTenantDb(tenant.db_name);
                    const userExists = await tenantDb.models.User.findByPk(decoded.id);
                    if (userExists) {
                        return { tenant, tenantDb };
                    }
                } catch (e) {
                    // Ignore single tenant check error
                }
            }
        }
    } catch (err) {
        console.warn('⚠️ [resolveTenantForContext] Tenant resolution warning:', err.message);
    }

    return null;
};

const authMiddleware = async (req, res, next) => {
    try {
        // Get token from header
        const authHeader = req.header('Authorization');
        
        // Check if Authorization header exists
        if (!authHeader) {
            return res.status(401).json({ 
                success: false, 
                msg: 'No authorization header found' 
            });
        }

        // Check if it's a Bearer token
        if (!authHeader.startsWith('Bearer ')) {
            return res.status(401).json({ 
                success: false, 
                msg: 'Invalid authorization header format' 
            });
        }

        // Extract token
        const token = authHeader.replace('Bearer ', '');

        // Check if token exists and is not empty
        if (!token || token.trim() === '') {
            return res.status(401).json({ 
                success: false, 
                msg: 'No token provided' 
            });
        }

        // Verify token
        const decoded = jwt.verify(token, process.env.JWT_SECRET);

        let userModel = User;
        const tenantInfo = await resolveTenantForContext(req, decoded);
        if (tenantInfo) {
            userModel = tenantInfo.tenantDb.models.User;
            bindTenantToRequest(req, tenantInfo.tenant, tenantInfo.tenantDb);
        }

        // Get user from database
        const user = await userModel.findByPk(decoded.id, {
            attributes: { exclude: ['password', 'password_hash'] }
        });

        if (!user) {
            return res.status(401).json({ 
                success: false, 
                msg: 'Token is not valid - user not found' 
            });
        }

        // Check if token was issued before forced logout timestamp (tokens_valid_after)
        if (user.tokens_valid_after && decoded.iat) {
            const tokenIatMs = decoded.iat * 1000;
            const validAfterMs = new Date(user.tokens_valid_after).getTime();
            if (tokenIatMs < validAfterMs) {
                return res.status(401).json({ 
                    success: false, 
                    msg: 'Session has expired - forced logout by admin' 
                });
            }
        }

        // Add user to request object
        req.user = user;
        next();
    } catch (error) {
        console.error('Auth middleware error:', error.name, error.message);
        
        if (error.name === 'JsonWebTokenError') {
            return res.status(401).json({ 
                success: false, 
                msg: 'Token is not valid - malformed token' 
            });
        }
        
        if (error.name === 'TokenExpiredError') {
            return res.status(401).json({ 
                success: false, 
                msg: 'Token has expired' 
            });
        }

        res.status(500).json({ 
            success: false, 
            msg: 'Server error in authentication' 
        });
    }
};

// Role-based authorization middleware
const authorize = (...roles) => {
    return (req, res, next) => {
        if (!req.user) {
            return res.status(401).json({ 
                success: false, 
                msg: 'Access denied - no user found' 
            });
        }

        if (!roles.includes(req.user.role)) {
            return res.status(403).json({ 
                success: false, 
                msg: `Access denied - requires one of: ${roles.join(', ')}` 
            });
        }

        next();
    };
};

// Admin authorization (Super Admin, Admin)
const adminAuth = authorize('Super Admin', 'Admin');

// Manager authorization (includes Admin + Manager roles)
const managerAuth = authorize('Super Admin', 'Admin', 'National Head', 'State Head', 'Zonal Manager', 'Area Manager', 'Manager');

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

// Resolve and bind tenant context for a userId when called without a Bearer token or tenant header
const bindTenantByUserId = async (req, userId) => {
    const cleanUserId = userId ? String(userId).trim() : '';
    const currentModels = req.app?.get('models');
    const currentSequelize = req.app?.get('sequelize');

    if (!cleanUserId || !UUID_RE.test(cleanUserId)) {
        return { models: currentModels, sequelize: currentSequelize, validUuid: false };
    }

    try {
        if (currentModels?.User) {
            const existsInCurrent = await currentModels.User.findByPk(cleanUserId, { attributes: ['id'] });
            if (existsInCurrent) {
                return { models: currentModels, sequelize: currentSequelize, validUuid: true };
            }
        }

        // Only scan active tenants if request did not already pin a specific tenant header/token
        if (!req.tenant) {
            const tenantInfo = await resolveTenantForContext(req, { id: cleanUserId });
            if (tenantInfo?.tenantDb) {
                bindTenantToRequest(req, tenantInfo.tenant, tenantInfo.tenantDb);
                return {
                    models: tenantInfo.tenantDb.models,
                    sequelize: tenantInfo.tenantDb.sequelize,
                    validUuid: true
                };
            }
        }
    } catch (err) {
        console.warn('⚠️ [bindTenantByUserId] warning:', err.message);
    }

    return {
        models: req.app?.get('models') || currentModels,
        sequelize: req.app?.get('sequelize') || currentSequelize,
        validUuid: true
    };
};

// Optional auth middleware (attaches tenant context and req.user if valid token is present, does not fail if absent/expired)
const optionalAuth = async (req, res, next) => {
    try {
        const authHeader = req.header('Authorization');
        let decoded = null;
        if (authHeader && authHeader.startsWith('Bearer ')) {
            const token = authHeader.replace('Bearer ', '').trim();
            if (token) {
                try {
                    decoded = jwt.verify(token, process.env.JWT_SECRET);
                } catch (jwtErr) {
                    // Token invalid or expired - continue to header/subdomain fallback
                }
            }
        }

        const tenantInfo = await resolveTenantForContext(req, decoded);
        if (tenantInfo) {
            bindTenantToRequest(req, tenantInfo.tenant, tenantInfo.tenantDb);
        }

        if (decoded?.id) {
            const userModel = tenantInfo?.tenantDb?.models?.User || User;
            const user = await userModel.findByPk(decoded.id, {
                attributes: { exclude: ['password', 'password_hash'] }
            }).catch(() => null);

            if (user) {
                const tokenIatMs = decoded.iat ? decoded.iat * 1000 : 0;
                const validAfterMs = user.tokens_valid_after ? new Date(user.tokens_valid_after).getTime() : 0;
                if (!validAfterMs || !tokenIatMs || tokenIatMs >= validAfterMs) {
                    req.user = user;
                }
            }
        }
        next();
    } catch (e) {
        next();
    }
};

module.exports = {
    authMiddleware,
    requireAuth: authMiddleware,
    authorize,
    adminAuth,
    managerAuth,
    optionalAuth,
    bindTenantByUserId
};