// src/userActivityLog/userActivityLogService.js

const { UserActivityLog } = require('../config/database');

const ensuredDbPromises = new Map();

const ensureActivityLogSchema = async (sequelize) => {
    if (!sequelize) return;
    const key = sequelize.config?.database || 'default';
    if (ensuredDbPromises.has(key)) {
        return ensuredDbPromises.get(key);
    }

    const promise = (async () => {
        try {
            await sequelize.query(`
                CREATE TABLE IF NOT EXISTS user_activity_logs (
                    id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
                    user_id UUID REFERENCES users(id) ON DELETE SET NULL,
                    email VARCHAR(255),
                    action VARCHAR(255) NOT NULL,
                    ip_address VARCHAR(255),
                    user_agent TEXT,
                    device_id VARCHAR(255),
                    level VARCHAR(20) NOT NULL DEFAULT 'INFO',
                    category VARCHAR(50) NOT NULL DEFAULT 'AUTH',
                    module VARCHAR(80),
                    method VARCHAR(15),
                    endpoint VARCHAR(500),
                    status_code INTEGER,
                    duration_ms INTEGER,
                    message TEXT,
                    details JSONB,
                    created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
                    updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
                );
                ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS level VARCHAR(20) NOT NULL DEFAULT 'INFO';
                ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS category VARCHAR(50) NOT NULL DEFAULT 'AUTH';
                ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS module VARCHAR(80);
                ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS method VARCHAR(15);
                ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS endpoint VARCHAR(500);
                ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS status_code INTEGER;
                ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS duration_ms INTEGER;
                ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS message TEXT;
            `);
        } catch (err) {
            ensuredDbPromises.delete(key);
            console.warn(`[Activity Log Schema Warning (${key})]:`, err.message);
        }
    })();

    ensuredDbPromises.set(key, promise);
    return promise;
};

const inferMetaFromAction = (action = '') => {
    const upper = String(action).toUpperCase();
    if (upper.includes('FAIL') || upper.includes('ERROR') || upper.includes('CRASH') || upper.includes('EXCEPTION')) {
        return { level: upper.includes('CRITICAL') ? 'CRITICAL' : 'ERROR', category: upper.includes('LOGIN') ? 'AUTH' : 'ERROR' };
    }
    if (upper.includes('REVOKE') || upper.includes('RESET') || upper.includes('WARN') || upper.includes('DENIED')) {
        return { level: 'WARN', category: 'AUTH' };
    }
    if (['LOGIN', 'LOGOUT', 'BIND_DEVICE', 'FIRST_CALL_RULE'].some(k => upper.includes(k))) {
        return { level: 'INFO', category: 'AUTH' };
    }
    return { level: 'INFO', category: 'SYSTEM' };
};

class UserActivityLogService {
    /**
     * Log a user activity, API action, or system/client error
     * @param {Object|null} req Express request object (optional)
     * @param {Object} data Log details
     */
    static async logActivity(req, data = {}) {
        try {
            let ipAddress = null;
            let userAgent = null;

            if (req && req.headers) {
                ipAddress = req.ip || req.headers['x-forwarded-for'] || req.socket?.remoteAddress;
                userAgent = req.headers['user-agent'];
                if (!data.skipMarkLogged) {
                    req._activityLogged = true;
                }
            }

            let TargetModel =
                req?.db?.UserActivityLog ||
                data?.db?.UserActivityLog ||
                (req?.app?.get && req.app.get('models')?.UserActivityLog) ||
                null;

            if (!TargetModel && req) {
                try {
                    const { resolveTenantFromRequest } = require('../platform/tenantConnectionManager');
                    const resolved = await resolveTenantFromRequest(req);
                    if (resolved?.db?.models?.UserActivityLog) {
                        TargetModel = resolved.db.models.UserActivityLog;
                    }
                } catch (_) {}
            }

            if (!TargetModel) {
                TargetModel = UserActivityLog;
            }

            if (TargetModel?.sequelize) {
                await ensureActivityLogSchema(TargetModel.sequelize);
            }

            const inferred = inferMetaFromAction(data.action);
            const level = (data.level || inferred.level || 'INFO').toUpperCase();
            const category = (data.category || inferred.category || 'AUTH').toUpperCase();

            const logEntry = await TargetModel.create({
                user_id: data.userId || req?.user?.id || null,
                email: data.email || req?.user?.email || null,
                action: String(data.action || 'EVENT').slice(0, 250),
                ip_address: ipAddress ? String(ipAddress).slice(0, 250) : null,
                user_agent: userAgent ? String(userAgent) : null,
                device_id: data.deviceId || null,
                level,
                category,
                module: data.module || (category === 'AUTH' ? 'Auth' : null),
                method: data.method || req?.method || null,
                endpoint: data.endpoint || (req ? (req.originalUrl || req.url || '').slice(0, 490) : null),
                status_code: data.statusCode !== undefined ? data.statusCode : null,
                duration_ms: data.durationMs !== undefined ? data.durationMs : null,
                message: data.message || data.details?.reason || data.details?.message || null,
                details: data.details || null
            });

            if (level === 'ERROR' || level === 'CRITICAL') {
                console.warn(`[Activity Log:${level}] ${data.action} (${data.module || category}): ${data.message || data.email || ''}`);
            }
            return logEntry;
        } catch (err) {
            // Silently catch activity log errors so main request/auth flow never fails
            console.warn('[Activity Log Warning]:', err.message);
        }
    }
}

UserActivityLogService.ensureActivityLogSchema = ensureActivityLogSchema;
module.exports = UserActivityLogService;
