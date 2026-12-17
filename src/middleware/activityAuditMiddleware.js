// Sql-Backend/src/middleware/activityAuditMiddleware.js
const UserActivityLogService = require('../userActivityLog/userActivityLogService');

const SENSITIVE_KEY_RE = /pass|secret|token|auth|otp|cvv|pin|jwt|apikey|api_key|private/i;

const sanitizePayload = (value, depth = 0) => {
  if (value === null || value === undefined) return value;
  if (depth > 3) return '[Nested Object]';

  if (typeof value === 'string') {
    if (value.startsWith('data:image/') || value.startsWith('data:application/')) {
      return `[Base64 Data (${value.length} chars)]`;
    }
    return value.length > 800 ? `${value.slice(0, 800)}... [truncated ${value.length} chars]` : value;
  }

  if (typeof value !== 'object') return value;

  if (Array.isArray(value)) {
    const sliced = value.slice(0, 15).map((item) => sanitizePayload(item, depth + 1));
    if (value.length > 15) sliced.push(`... (+${value.length - 15} more items)`);
    return sliced;
  }

  const out = {};
  const entries = Object.entries(value).slice(0, 40);
  for (const [k, v] of entries) {
    if (SENSITIVE_KEY_RE.test(k)) {
      out[k] = '[REDACTED]';
    } else {
      out[k] = sanitizePayload(v, depth + 1);
    }
  }
  if (Object.keys(value).length > 40) {
    out._truncatedKeys = Object.keys(value).length - 40;
  }
  return out;
};

const deriveModuleFromPath = (urlPath = '') => {
  const clean = String(urlPath).split('?')[0].toLowerCase();
  if (clean.startsWith('/api/auth')) return 'Auth';
  if (clean.startsWith('/api/orders')) return 'Orders';
  if (clean.includes('expense')) return 'Expenses';
  if (clean.includes('doctor')) return 'Doctors';
  if (clean.includes('chemist')) return 'Chemists';
  if (clean.includes('stockist')) return 'Stockists';
  if (clean.includes('product')) return 'Products';
  if (clean.startsWith('/api/users') || clean.includes('device') || clean.includes('role')) return 'Users & Devices';
  if (clean.includes('attendance') || clean.includes('leave') || clean.includes('holiday') || clean.includes('shift')) return 'Attendance & Leaves';
  if (clean.includes('payroll')) return 'Payroll';
  if (clean.includes('dcr') || clean.includes('tour-plan') || clean.includes('first-call') || clean.includes('rule-applicability') || clean.includes('beat') || clean.includes('area') || clean.includes('territory')) return 'Field Operations';
  if (clean.includes('delhivery') || clean.includes('forwarding-note') || clean.includes('courier')) return 'Logistics & Delhivery';
  if (clean.includes('sale') || clean.includes('purchase') || clean.includes('challan') || clean.includes('inventory') || clean.includes('voucher') || clean.includes('ledger') || clean.includes('invoice') || clean.includes('advance') || clean.includes('bank') || clean.includes('party')) return 'Finance & Inventory';
  if (clean.includes('whatsapp') || clean.includes('notification') || clean.includes('ticket') || clean.includes('smtp')) return 'Communications';
  if (clean.includes('pdf') || clean.includes('mobimage')) return 'Media & PDFs';
  if (clean.includes('tracking') || clean.includes('stop-events') || clean.includes('polygon')) return 'GPS Tracking';
  if (clean.includes('setting') || clean.includes('theme') || clean.includes('financial-year')) return 'Settings';
  if (clean.includes('dashboard')) return 'Dashboard';
  if (clean.includes('platform')) return 'Platform';

  const parts = clean.replace(/^\/api\//, '').split('/').filter(Boolean);
  if (parts[0]) {
    return parts[0].replace(/-/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
  }
  return 'System';
};

const shouldSkipSuccessLog = (method, cleanPath) => {
  if (method === 'OPTIONS') return true;
  if (cleanPath.startsWith('/api/user-activity-logs')) return true;
  if (cleanPath === '/health' || cleanPath === '/') return true;

  // High-frequency background GPS/heartbeat routes: skip successful 2xx spam, ALWAYS log >=400 errors
  const noisyPaths = [
    '/api/offline-bg-tracking',
    '/api/locations',
    '/api/notifications/unread',
    '/api/users/status'
  ];
  if (noisyPaths.some((p) => cleanPath.startsWith(p))) return true;

  if (method === 'GET') {
    const meaningfulGets = ['export', 'pdf', 'slip', 'ledger', 'download', 'report'];
    return !meaningfulGets.some((kw) => cleanPath.includes(kw));
  }

  return false;
};

const deriveActionName = (method, statusCode, moduleName, cleanPath) => {
  if (statusCode >= 500) return 'SERVER_ERROR';
  if (statusCode === 401 || statusCode === 403) return 'UNAUTHORIZED_ACCESS';
  if (statusCode === 404) return 'NOT_FOUND_ERROR';
  if (statusCode >= 400) return 'API_REQUEST_FAILED';

  const modUpper = String(moduleName || 'API').toUpperCase().replace(/[^A-Z0-9]+/g, '_');
  if (method === 'POST') {
    if (cleanPath.includes('login')) return 'LOGIN_REQUEST';
    return `CREATE_${modUpper}`;
  }
  if (method === 'PUT' || method === 'PATCH') return `UPDATE_${modUpper}`;
  if (method === 'DELETE') return `DELETE_${modUpper}`;
  if (method === 'GET') return `VIEW_EXPORT_${modUpper}`;
  return `${method}_${modUpper}`;
};

const extractResponseSummary = (body) => {
  if (!body) return null;
  if (typeof body === 'string') {
    try {
      const parsed = JSON.parse(body);
      return parsed.message || parsed.msg || parsed.error || null;
    } catch (_) {
      return body.slice(0, 300);
    }
  }
  if (typeof body === 'object') {
    return body.message || body.msg || body.error || null;
  }
  return null;
};

const activityAuditMiddleware = (req, res, next) => {
  if (req.method === 'OPTIONS') return next();

  const startTime = Date.now();
  let capturedBody = null;

  const origJson = res.json.bind(res);
  res.json = (body) => {
    if (res.statusCode >= 400 || (body && body.success === false)) {
      capturedBody = body;
    }
    return origJson(body);
  };

  res.on('finish', () => {
    try {
      const cleanPath = String(req.originalUrl || req.url || '').split('?')[0];
      const statusCode = res.statusCode || 200;
      const isError = statusCode >= 400;

      // Skip if explicitly logged by domain service (like LOGIN / FAILED_LOGIN) unless a 500 occurred
      if (req._activityLogged && statusCode < 500) return;

      // For successful requests, skip noisy reads / self-logs / GPS pings
      if (!isError && shouldSkipSuccessLog(req.method, cleanPath)) return;

      const durationMs = Date.now() - startTime;
      const moduleName = deriveModuleFromPath(cleanPath);
      const level = statusCode >= 500 ? 'ERROR' : statusCode >= 400 ? 'WARN' : 'INFO';
      const category = statusCode >= 500 ? 'ERROR' : isError ? 'ERROR' : 'API';
      const action = deriveActionName(req.method, statusCode, moduleName, cleanPath);

      const errSummary = extractResponseSummary(capturedBody);
      const message = errSummary
        ? `${req.method} ${cleanPath} (${statusCode}) — ${errSummary}`
        : `${req.method} ${cleanPath} completed (${statusCode})`;

      const details = {
        method: req.method,
        path: cleanPath,
        statusCode,
        durationMs,
        userName: req.user?.name || null,
        userRole: req.user?.role || null,
        tenantSlug: req.tenant?.slug || req.headers['x-tenant-slug'] || null,
        query: Object.keys(req.query || {}).length ? sanitizePayload(req.query) : undefined,
        body: req.method !== 'GET' && req.body && Object.keys(req.body).length ? sanitizePayload(req.body) : undefined,
        errorResponse: isError && capturedBody ? sanitizePayload(capturedBody) : undefined,
        errorStack: req._errorStack || undefined
      };

      setImmediate(() => {
        UserActivityLogService.logActivity(req, {
          userId: req.user?.id || null,
          email: req.user?.email || req.body?.email || null,
          action,
          level,
          category,
          module: moduleName,
          method: req.method,
          endpoint: String(req.originalUrl || req.url || '').slice(0, 490),
          statusCode,
          durationMs,
          message: String(message).slice(0, 1000),
          deviceId: req.headers['x-device-id'] || req.body?.deviceId || req.body?.device_id || null,
          details,
          skipMarkLogged: true
        });
      });
    } catch (err) {
      console.warn('[activityAuditMiddleware warning]:', err.message);
    }
  });

  next();
};

const activityErrorMiddleware = (err, req, res, next) => {
  const statusCode = err.statusCode || err.status || 500;
  const cleanPath = String(req.originalUrl || req.url || '').split('?')[0];
  req._errorStack = err.stack ? String(err.stack).slice(0, 2500) : String(err.message || err);

  console.error(`[Unhandled API Error] ${req.method} ${cleanPath}:`, err);

  UserActivityLogService.logActivity(req, {
    userId: req.user?.id || null,
    email: req.user?.email || null,
    action: 'UNHANDLED_EXCEPTION',
    level: 'CRITICAL',
    category: 'ERROR',
    module: deriveModuleFromPath(cleanPath),
    method: req.method,
    endpoint: String(req.originalUrl || req.url || '').slice(0, 490),
    statusCode,
    message: err.message || 'Unhandled server exception',
    details: {
      errorName: err.name,
      errorMessage: err.message,
      stack: req._errorStack,
      query: sanitizePayload(req.query),
      body: sanitizePayload(req.body)
    }
  });

  if (res.headersSent) {
    return next(err);
  }

  return res.status(statusCode).json({
    success: false,
    message: err.message || 'Internal Server Error'
  });
};

module.exports = {
  activityAuditMiddleware,
  activityErrorMiddleware,
  deriveModuleFromPath,
  sanitizePayload
};
