// src/config/ensureSyncSchema.js
// Comprehensive schema auditor & auto-migration runner for default & all tenant PostgreSQL DBs

const ensuredTenantDbs = new Set();
const ensuringTenantPromises = new Map();
const ensuredOrderDbs = new Map();

/**
 * Helper to resolve table name cleanly from a Sequelize model
 */
function resolveModelTableName(model) {
  const tn = model.getTableName();
  if (typeof tn === 'string') return tn;
  return tn?.tableName || String(model.tableName || model.name);
}

/**
 * Helper to get all Sequelize models for a target Sequelize instance
 */
function getTargetModels(sequelize, providedModels = null) {
  if (providedModels && typeof providedModels === 'object' && Object.keys(providedModels).length > 0) {
    return providedModels;
  }
  if (sequelize && sequelize.models && Object.keys(sequelize.models).length >= 50) {
    return sequelize.models;
  }
  const { initTenantModels } = require('./modelFactory');
  return initTenantModels(sequelize);
}

/**
 * Deduplicate models that point to the same underlying SQL table (e.g. MasterEditRequest & DoctorEditRequest)
 */
function getUniqueTableModels(modelsObj) {
  const byTable = new Map();
  for (const model of Object.values(modelsObj || {})) {
    if (!model || typeof model.getTableName !== 'function' || !model.rawAttributes) continue;
    const tableName = resolveModelTableName(model);
    if (!byTable.has(tableName)) {
      byTable.set(tableName, model);
    }
  }
  return byTable;
}

/**
 * Ensures `orders` and `order_items` tables exist in the given Sequelize database.
 * Safe to call lazily from request handlers (cached per DB with in-flight deduplication).
 */
async function ensureOrderTables(sequelize, models = null) {
  if (!sequelize) return;
  const dbKey = sequelize.config?.database || 'default';
  if (ensuredOrderDbs.has(dbKey)) {
    return ensuredOrderDbs.get(dbKey);
  }

  const task = (async () => {
    try {
      await sequelize.query('CREATE EXTENSION IF NOT EXISTS "pgcrypto";').catch(() => {});

      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS orders (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          order_number VARCHAR(50) NOT NULL UNIQUE,
          order_date DATE NOT NULL DEFAULT CURRENT_DATE,
          user_id UUID NOT NULL,
          user_name VARCHAR(255),
          party_type VARCHAR(30) NOT NULL DEFAULT 'none',
          party_id UUID,
          party_name VARCHAR(255),
          total_items INTEGER NOT NULL DEFAULT 0,
          total_quantity INTEGER NOT NULL DEFAULT 0,
          total_amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
          status VARCHAR(30) NOT NULL DEFAULT 'pending',
          remarks TEXT,
          created_by UUID,
          updated_by UUID,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);

      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS order_items (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          order_id UUID NOT NULL REFERENCES orders(id) ON DELETE CASCADE,
          product_id UUID NOT NULL,
          product_name VARCHAR(255) NOT NULL,
          salt_name VARCHAR(255),
          pack_size VARCHAR(100),
          unit_name VARCHAR(100),
          quantity INTEGER NOT NULL DEFAULT 1,
          free_quantity INTEGER NOT NULL DEFAULT 0,
          rate DECIMAL(12, 2) NOT NULL DEFAULT 0.00,
          discount_percent DECIMAL(5, 2) NOT NULL DEFAULT 0.00,
          line_total DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
          notes VARCHAR(255),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);

      await sequelize.query(`
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_number VARCHAR(50);
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS order_date DATE NOT NULL DEFAULT CURRENT_DATE;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS user_id UUID;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS user_name VARCHAR(255);
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS party_type VARCHAR(30) NOT NULL DEFAULT 'none';
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS party_id UUID;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS party_name VARCHAR(255);
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS total_items INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS total_quantity INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS total_amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS status VARCHAR(30) NOT NULL DEFAULT 'pending';
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS remarks TEXT;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS created_by UUID;
        ALTER TABLE orders ADD COLUMN IF NOT EXISTS updated_by UUID;
        ALTER TABLE order_items ADD COLUMN IF NOT EXISTS salt_name VARCHAR(255);
        ALTER TABLE order_items ADD COLUMN IF NOT EXISTS pack_size VARCHAR(100);
        ALTER TABLE order_items ADD COLUMN IF NOT EXISTS unit_name VARCHAR(100);
        ALTER TABLE order_items ADD COLUMN IF NOT EXISTS free_quantity INTEGER NOT NULL DEFAULT 0;
        ALTER TABLE order_items ADD COLUMN IF NOT EXISTS discount_percent DECIMAL(5, 2) NOT NULL DEFAULT 0.00;
        ALTER TABLE order_items ADD COLUMN IF NOT EXISTS line_total DECIMAL(15, 2) NOT NULL DEFAULT 0.00;
        ALTER TABLE order_items ADD COLUMN IF NOT EXISTS notes VARCHAR(255);
      `).catch(() => {});

      // Relax any legacy NOT NULL constraints on orders (e.g. doctor_name, product_name, quantity, user_name from older schema)
      const [notNullCols] = await sequelize.query(`
        SELECT a.attname AS column_name
        FROM pg_attribute a
        JOIN pg_class c ON a.attrelid = c.oid
        JOIN pg_namespace n ON c.relnamespace = n.oid
        WHERE n.nspname = 'public'
          AND c.relname = 'orders'
          AND a.attnum > 0
          AND NOT a.attisdropped
          AND a.attnotnull = true
      `).catch(() => [[]]);

      const requiredOrderCols = new Set([
        'id', 'order_number', 'order_date', 'user_id', 'party_type',
        'total_items', 'total_quantity', 'total_amount', 'status'
      ]);
      for (const row of notNullCols || []) {
        const col = row.column_name;
        if (col && !requiredOrderCols.has(col)) {
          await sequelize.query(`ALTER TABLE orders ALTER COLUMN "${col}" DROP NOT NULL;`).catch(() => {});
        }
      }

      // Backfill any legacy rows missing order_number before ensuring unique index
      await sequelize.query(`
        UPDATE orders
        SET order_number = 'ORD-LEGACY-' || UPPER(SUBSTRING(id::text, 1, 8))
        WHERE order_number IS NULL;
      `).catch(() => {});

      for (const idxSql of [
        'CREATE UNIQUE INDEX IF NOT EXISTS idx_orders_order_number ON orders (order_number) WHERE order_number IS NOT NULL;',
        'CREATE INDEX IF NOT EXISTS idx_orders_user_id ON orders (user_id);',
        'CREATE INDEX IF NOT EXISTS idx_orders_date ON orders (order_date DESC);',
        'CREATE INDEX IF NOT EXISTS idx_orders_status ON orders (status);',
        'CREATE INDEX IF NOT EXISTS idx_orders_party ON orders (party_type, party_id);',
        'CREATE INDEX IF NOT EXISTS idx_order_items_order_id ON order_items (order_id);',
        'CREATE INDEX IF NOT EXISTS idx_order_items_product_id ON order_items (product_id);'
      ]) {
        await sequelize.query(idxSql).catch(() => {});
      }
    } catch (sqlErr) {
      try {
        if (models?.Order) await models.Order.sync();
        if (models?.OrderItem) await models.OrderItem.sync();
      } catch (syncErr) {
        ensuredOrderDbs.delete(dbKey);
        throw syncErr;
      }
    }
  })();

  ensuredOrderDbs.set(dbKey, task);
  try {
    await task;
  } catch (err) {
    ensuredOrderDbs.delete(dbKey);
    throw err;
  }
}

/**
 * Expected columns for standalone / custom SQL tables that have extra columns or live outside Sequelize models
 */
const EXTRA_TABLE_COLUMNS = {
  users: ['tokens_valid_after'],
  doctors: ['client_generated_id', 'sync_version'],
  courier_companies: ['transporter_id'],
  dcr_settings: [
    'id', 'doctor_target', 'doctor_frequency', 'chemist_target', 'chemist_frequency',
    'stockist_target', 'stockist_frequency', 'max_visit_distance_meters',
    'enable_distance_verification', 'updated_by', 'created_at'
  ],
  first_call_rules: [
    'id', 'scope', 'user_id', 'is_enabled', 'deadline_time',
    'allowed_visit_types', 'min_qualifying_calls', 'updated_by', 'created_at', 'updated_at'
  ],
  payroll_settings: [
    'components_config', 'company_name', 'company_address', 'company_cin',
    'company_pan', 'company_tan', 'company_website', 'enable_qr_verification'
  ],
  tour_plans: ['plan_level', 'direct_changes_count', 'approved_by_id', 'approved_by_name', 'approved_by_role', 'comments'],
  tour_plan_days: [
    'head_office_id', 'head_office_ids', 'co_work_with_user_id', 'joint_work_with_user_id',
    'joint_work_user_ids', 'collaboration_statuses', 'collaboration_status', 'handshake_status',
    'handshake_time', 'handshake_distance_meters', 'handshake_user_lat', 'handshake_user_lng',
    'handshake_partner_lat', 'handshake_partner_lng', 'handshake_verified_by_user_id'
  ],
  user_activity_logs: ['level', 'category', 'module', 'method', 'endpoint', 'status_code', 'duration_ms', 'message']
};

/**
 * Pure read-only schema audit: compares live DB tables & columns against ALL Sequelize models & SQL tables.
 */
async function auditTenantSchema(sequelize, providedModels = null) {
  if (!sequelize) throw new Error('Sequelize instance required');
  const dbName = sequelize.config?.database || 'default';
  const modelsObj = getTargetModels(sequelize, providedModels);
  const byTable = getUniqueTableModels(modelsObj);

  const [tableRows] = await sequelize.query(
    `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`
  );
  const existingTables = new Set(tableRows.map(r => r.tablename));

  const [colRows] = await sequelize.query(
    `SELECT c.relname AS table_name, a.attname AS column_name
     FROM pg_attribute a
     JOIN pg_class c ON a.attrelid = c.oid
     JOIN pg_namespace n ON c.relnamespace = n.oid
     WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`
  );
  const liveColsByTable = new Map();
  colRows.forEach(r => {
    if (!liveColsByTable.has(r.table_name)) liveColsByTable.set(r.table_name, new Set());
    liveColsByTable.get(r.table_name).add(r.column_name);
  });

  const missingTables = [];
  const missingColumns = {};

  for (const [tableName, model] of byTable.entries()) {
    if (!existingTables.has(tableName)) {
      missingTables.push(tableName);
      continue;
    }
    const existingCols = liveColsByTable.get(tableName) || new Set();
    const missingForTable = [];
    for (const [attrKey, attr] of Object.entries(model.rawAttributes)) {
      if (attr?.type?.key === 'VIRTUAL') continue;
      const colName = attr.field || attrKey;
      if (!existingCols.has(colName)) {
        missingForTable.push(colName);
      }
    }
    if (missingForTable.length > 0) {
      missingColumns[tableName] = missingForTable;
    }
  }

  for (const [tableName, expectedCols] of Object.entries(EXTRA_TABLE_COLUMNS)) {
    if (!existingTables.has(tableName)) {
      if (!missingTables.includes(tableName)) missingTables.push(tableName);
      continue;
    }
    const existingCols = liveColsByTable.get(tableName) || new Set();
    const extraMissing = expectedCols.filter(c => !existingCols.has(c));
    if (extraMissing.length > 0) {
      missingColumns[tableName] = Array.from(new Set([...(missingColumns[tableName] || []), ...extraMissing]));
    }
  }

  return {
    database: dbName,
    existingTableCount: existingTables.size,
    expectedModelTables: byTable.size,
    missingTables: missingTables.sort(),
    missingColumns
  };
}

/**
 * Syncs ALL Sequelize models (missing tables + missing columns) AND standalone SQL tables/columns/indexes.
 */
async function ensureTenantSyncSchema(sequelize, options = {}) {
  if (!sequelize) return null;
  const dbKey = sequelize.config?.database || 'default';
  const force = Boolean(options?.force);

  if (!force && ensuredTenantDbs.has(dbKey)) {
    return { skipped: true, database: dbKey };
  }
  if (!force && ensuringTenantPromises.has(dbKey)) {
    return ensuringTenantPromises.get(dbKey);
  }

  const runTask = (async () => {
    const report = {
      database: dbKey,
      createdTables: [],
      addedColumns: [],
      warnings: []
    };

    try {
      // 1. Extensions & Sequences
      await sequelize.query('CREATE EXTENSION IF NOT EXISTS "uuid-ossp";').catch(() => {});
      await sequelize.query('CREATE EXTENSION IF NOT EXISTS "pgcrypto";').catch(() => {});
      await sequelize.query('CREATE SEQUENCE IF NOT EXISTS doctor_change_version_seq;').catch(() => {});

      // 2. Auto-sync ALL Sequelize models registered in modelFactory (creates any missing tables in dependency passes)
      const modelsObj = getTargetModels(sequelize, options?.models || null);
      const byTable = getUniqueTableModels(modelsObj);
      const queryInterface = sequelize.getQueryInterface();

      const [initialTables] = await sequelize.query(
        `SELECT tablename FROM pg_tables WHERE schemaname = 'public'`
      );
      const existingTables = new Set(initialTables.map(r => r.tablename));

      let pendingTables = Array.from(byTable.entries())
        .filter(([tableName]) => !existingTables.has(tableName));

      for (let pass = 1; pass <= 4 && pendingTables.length > 0; pass++) {
        const nextPending = [];
        for (const [tableName, model] of pendingTables) {
          try {
            await model.sync({ force: false });
            existingTables.add(tableName);
            report.createdTables.push(tableName);
          } catch (syncErr) {
            if (pass === 4) {
              report.warnings.push(`Table ${tableName}: ${syncErr.message}`);
            } else {
              nextPending.push([tableName, model]);
            }
          }
        }
        if (nextPending.length === pendingTables.length) {
          // No progress due to cross-table constraints or missing non-model parent; run standalone SQL tables below before retrying
          break;
        }
        pendingTables = nextPending;
      }

      // 3. Ensure ALL standalone / custom SQL tables exist BEFORE final column check
      // 3a. users security column
      await sequelize.query('ALTER TABLE users ADD COLUMN IF NOT EXISTS tokens_valid_after TIMESTAMP WITH TIME ZONE NULL;').catch(() => {});

      // 3b. dcr_settings
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS dcr_settings (
          id SERIAL PRIMARY KEY,
          doctor_target INTEGER NOT NULL DEFAULT 10,
          doctor_frequency VARCHAR(20) NOT NULL DEFAULT 'daily',
          chemist_target INTEGER NOT NULL DEFAULT 5,
          chemist_frequency VARCHAR(20) NOT NULL DEFAULT 'daily',
          stockist_target INTEGER NOT NULL DEFAULT 2,
          stockist_frequency VARCHAR(20) NOT NULL DEFAULT 'daily',
          max_visit_distance_meters INTEGER DEFAULT 200,
          enable_distance_verification BOOLEAN DEFAULT true,
          updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        ALTER TABLE dcr_settings ADD COLUMN IF NOT EXISTS doctor_frequency VARCHAR(20) DEFAULT 'daily';
        ALTER TABLE dcr_settings ADD COLUMN IF NOT EXISTS chemist_frequency VARCHAR(20) DEFAULT 'daily';
        ALTER TABLE dcr_settings ADD COLUMN IF NOT EXISTS stockist_frequency VARCHAR(20) DEFAULT 'daily';
        ALTER TABLE dcr_settings ADD COLUMN IF NOT EXISTS max_visit_distance_meters INTEGER DEFAULT 200;
        ALTER TABLE dcr_settings ADD COLUMN IF NOT EXISTS enable_distance_verification BOOLEAN DEFAULT true;
      `).catch(e => report.warnings.push(`dcr_settings: ${e.message}`));

      // 3c. first_call_rules
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS first_call_rules (
          id SERIAL PRIMARY KEY,
          scope VARCHAR(20) NOT NULL DEFAULT 'company',
          user_id UUID REFERENCES users(id) ON DELETE CASCADE,
          is_enabled BOOLEAN NOT NULL DEFAULT true,
          deadline_time VARCHAR(10) NOT NULL DEFAULT '10:30',
          allowed_visit_types JSONB NOT NULL DEFAULT '["doctor","chemist","stockist"]'::jsonb,
          min_qualifying_calls INTEGER NOT NULL DEFAULT 1,
          updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE UNIQUE INDEX IF NOT EXISTS idx_first_call_rules_company_unique
          ON first_call_rules (scope) WHERE scope = 'company';
        CREATE UNIQUE INDEX IF NOT EXISTS idx_first_call_rules_employee_unique
          ON first_call_rules (user_id) WHERE scope = 'employee' AND user_id IS NOT NULL;
      `).catch(e => report.warnings.push(`first_call_rules: ${e.message}`));

      // 3d. smtp_settings & company_settings
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS smtp_settings (
          id SERIAL PRIMARY KEY,
          host VARCHAR(255) NOT NULL DEFAULT 'smtp.gmail.com',
          port INTEGER NOT NULL DEFAULT 587,
          secure BOOLEAN NOT NULL DEFAULT false,
          email_user VARCHAR(255) NOT NULL,
          email_pass VARCHAR(255) NOT NULL,
          from_name VARCHAR(255) NOT NULL DEFAULT 'FieldOmni ERP',
          from_email VARCHAR(255),
          updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS company_settings (
          id SERIAL PRIMARY KEY,
          company_name VARCHAR(255),
          logo_url TEXT,
          favicon_url TEXT,
          tagline VARCHAR(255),
          updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `).catch(e => report.warnings.push(`settings: ${e.message}`));

      // 3e. doctor sync columns & doctor_change_logs & doctor_edit_requests
      await sequelize.query(`
        ALTER TABLE doctors ADD COLUMN IF NOT EXISTS client_generated_id VARCHAR(100);
        ALTER TABLE doctors ADD COLUMN IF NOT EXISTS sync_version BIGINT DEFAULT 1;
        CREATE TABLE IF NOT EXISTS doctor_change_logs (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          doctor_id UUID NOT NULL,
          change_version BIGINT NOT NULL DEFAULT nextval('doctor_change_version_seq'),
          operation VARCHAR(20) NOT NULL,
          head_office_id UUID REFERENCES head_offices(id) ON DELETE SET NULL,
          area_id UUID REFERENCES areas(id) ON DELETE SET NULL,
          snapshot JSONB,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS doctor_edit_requests (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          category VARCHAR(50) NOT NULL DEFAULT 'doctor',
          entity_id UUID,
          doctor_id UUID REFERENCES doctors(id) ON DELETE SET NULL,
          chemist_id UUID REFERENCES chemists(id) ON DELETE SET NULL,
          stockist_id UUID REFERENCES stockists(id) ON DELETE SET NULL,
          user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          head_office_id UUID REFERENCES head_offices(id) ON DELETE SET NULL,
          current_data JSONB NOT NULL DEFAULT '{}',
          proposed_changes JSONB NOT NULL DEFAULT '{}',
          status VARCHAR(50) NOT NULL DEFAULT 'Pending',
          admin_notes TEXT,
          reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
          reviewed_at TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        ALTER TABLE doctor_edit_requests ADD COLUMN IF NOT EXISTS category VARCHAR(50) DEFAULT 'doctor';
        ALTER TABLE doctor_edit_requests ADD COLUMN IF NOT EXISTS entity_id UUID;
        ALTER TABLE doctor_edit_requests ADD COLUMN IF NOT EXISTS chemist_id UUID;
        ALTER TABLE doctor_edit_requests ADD COLUMN IF NOT EXISTS stockist_id UUID;
        ALTER TABLE doctor_edit_requests ALTER COLUMN doctor_id DROP NOT NULL;
      `).catch(e => report.warnings.push(`doctor_sync: ${e.message}`));

      // 3f. partner_mr_assignments
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS partner_mr_assignments (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          partner_type VARCHAR(50) NOT NULL,
          partner_id UUID NOT NULL,
          user_id UUID REFERENCES users(id) ON DELETE CASCADE,
          head_office_id UUID REFERENCES head_offices(id) ON DELETE CASCADE,
          linked_stockist_id UUID REFERENCES stockists(id) ON DELETE SET NULL,
          assigned_by UUID REFERENCES users(id) ON DELETE SET NULL,
          notes TEXT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          CONSTRAINT uq_partner_type_id UNIQUE (partner_type, partner_id)
        );
      `).catch(e => report.warnings.push(`partner_mr_assignments: ${e.message}`));

      // 3g. sales_targets columns
      await sequelize.query(`
        ALTER TABLE sales_targets ADD COLUMN IF NOT EXISTS head_office_id UUID REFERENCES head_offices(id) ON DELETE CASCADE;
        ALTER TABLE sales_targets ALTER COLUMN user_id DROP NOT NULL;
        DELETE FROM sales_targets WHERE head_office_id IS NOT NULL AND user_id IS NOT NULL;

        CREATE TABLE IF NOT EXISTS secondary_sales_targets (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          target_month INTEGER NOT NULL CHECK (target_month BETWEEN 1 AND 12),
          target_year INTEGER NOT NULL CHECK (target_year >= 2020),
          completion_deadline TIMESTAMP WITH TIME ZONE NOT NULL,
          items JSONB NOT NULL DEFAULT '[]'::jsonb,
          total_quantity DECIMAL(15, 2) NOT NULL DEFAULT 0 CHECK (total_quantity >= 0),
          target_amount DECIMAL(15, 2) NOT NULL DEFAULT 0 CHECK (target_amount >= 0),
          notes TEXT,
          created_by UUID NOT NULL REFERENCES users(id),
          updated_by UUID REFERENCES users(id),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          CONSTRAINT secondary_sales_targets_user_period_key UNIQUE (user_id, target_month, target_year)
        );
        CREATE INDEX IF NOT EXISTS idx_secondary_sales_targets_period ON secondary_sales_targets (target_month, target_year);
      `).catch(() => {});

      // 3h. location_pings & offline_bg_tracking & company_devices & device_assignment_histories
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS location_pings (
          id BIGSERIAL PRIMARY KEY,
          client_fix_id VARCHAR(100) UNIQUE,
          user_id UUID REFERENCES users(id) ON DELETE SET NULL,
          device_id VARCHAR(100) NOT NULL,
          session_id VARCHAR(100),
          latitude DECIMAL(10, 7) NOT NULL,
          longitude DECIMAL(10, 7) NOT NULL,
          accuracy_m DECIMAL(8, 2),
          speed_mps DECIMAL(8, 2),
          bearing_deg DECIMAL(6, 2),
          provider VARCHAR(50) DEFAULT 'fused',
          is_mock_location BOOLEAN DEFAULT false,
          battery_pct DECIMAL(5, 2),
          network_type VARCHAR(30),
          network_strength INTEGER,
          device_time_utc TIMESTAMP WITH TIME ZONE NOT NULL,
          server_received_at_utc TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          clock_skew_seconds DECIMAL(10, 2),
          created_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS offline_bg_tracking (
          id SERIAL PRIMARY KEY,
          user_id UUID REFERENCES users(id) ON DELETE SET NULL,
          device_id VARCHAR(255) NOT NULL,
          entity_type VARCHAR(255) NOT NULL,
          entity_id VARCHAR(255) NOT NULL UNIQUE,
          payload JSONB NOT NULL,
          status VARCHAR(50) DEFAULT 'PENDING',
          retry_count INTEGER NOT NULL DEFAULT 0,
          created_at_utc TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          last_attempt_utc TIMESTAMP WITH TIME ZONE
        );
        CREATE TABLE IF NOT EXISTS company_devices (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          company_device_id VARCHAR(255) NOT NULL UNIQUE,
          brand VARCHAR(255) NOT NULL DEFAULT 'Samsung',
          model VARCHAR(255) DEFAULT 'Galaxy Tab A9+',
          imei_1 VARCHAR(255) UNIQUE,
          imei_2 VARCHAR(255),
          serial_number VARCHAR(255),
          android_id VARCHAR(255),
          android_version VARCHAR(255) DEFAULT 'Android 14',
          app_version VARCHAR(255) DEFAULT 'v2.4.1',
          mdm_enrollment_id VARCHAR(255),
          current_user_id UUID REFERENCES users(id) ON DELETE SET NULL,
          status VARCHAR(50) NOT NULL DEFAULT 'IN_STOCK',
          assigned_at TIMESTAMP WITH TIME ZONE,
          last_sync_at TIMESTAMP WITH TIME ZONE,
          last_latitude DECIMAL(10, 7),
          last_longitude DECIMAL(10, 7),
          last_address TEXT,
          battery_pct DECIMAL(5, 2),
          is_charging BOOLEAN DEFAULT false,
          network_type VARCHAR(50),
          is_online BOOLEAN DEFAULT false,
          notes TEXT,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS device_assignment_histories (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          device_id UUID NOT NULL REFERENCES company_devices(id) ON DELETE CASCADE,
          user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          assigned_at TIMESTAMP WITH TIME ZONE NOT NULL DEFAULT NOW(),
          unassigned_at TIMESTAMP WITH TIME ZONE,
          action_type VARCHAR(50) NOT NULL DEFAULT 'ASSIGNED',
          reason TEXT,
          assigned_by UUID REFERENCES users(id) ON DELETE SET NULL,
          is_current BOOLEAN DEFAULT true,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `).catch(e => report.warnings.push(`telemetry_devices: ${e.message}`));

      // 3i. Vouchers & Stockist Advance & Party Opening Balances
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS vouchers (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          voucher_number VARCHAR(100) NOT NULL UNIQUE,
          voucher_date DATE NOT NULL DEFAULT CURRENT_DATE,
          voucher_type VARCHAR(50) DEFAULT 'receipt',
          stockist_id UUID NOT NULL REFERENCES stockists(id) ON UPDATE CASCADE ON DELETE RESTRICT,
          party_name VARCHAR(255) NOT NULL,
          payment_mode VARCHAR(50) NOT NULL DEFAULT 'Cash',
          bank_id UUID REFERENCES master_banks(id) ON UPDATE CASCADE ON DELETE SET NULL,
          reference_number VARCHAR(100),
          amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
          allocated_amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
          advance_amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
          used_advance_amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
          status VARCHAR(50) DEFAULT 'posted',
          remarks TEXT,
          created_by UUID REFERENCES users(id) ON DELETE SET NULL,
          updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS voucher_payment_allocations (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          voucher_id UUID NOT NULL REFERENCES vouchers(id) ON UPDATE CASCADE ON DELETE CASCADE,
          invoice_id UUID NOT NULL REFERENCES invoice_tracking(id) ON UPDATE CASCADE ON DELETE RESTRICT,
          allocated_amount DECIMAL(15, 2) NOT NULL,
          notes VARCHAR(255),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS stockist_advance_transactions (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          stockist_id UUID NOT NULL REFERENCES stockists(id) ON UPDATE CASCADE ON DELETE CASCADE,
          voucher_id UUID REFERENCES vouchers(id) ON UPDATE CASCADE ON DELETE SET NULL,
          invoice_id UUID REFERENCES invoice_tracking(id) ON UPDATE CASCADE ON DELETE SET NULL,
          transaction_date DATE NOT NULL DEFAULT CURRENT_DATE,
          type VARCHAR(20) NOT NULL,
          amount DECIMAL(15, 2) NOT NULL,
          balance_after DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
          description TEXT,
          created_by UUID REFERENCES users(id) ON DELETE SET NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS party_opening_balances (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          stockist_id UUID NOT NULL REFERENCES stockists(id) ON UPDATE CASCADE ON DELETE CASCADE,
          financial_year_id UUID NOT NULL REFERENCES financial_years(id) ON UPDATE CASCADE ON DELETE CASCADE,
          amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
          direction VARCHAR(10) NOT NULL DEFAULT 'Dr',
          source VARCHAR(50) NOT NULL DEFAULT 'MANUAL',
          source_financial_year_id UUID REFERENCES financial_years(id) ON DELETE SET NULL,
          notes TEXT,
          created_by UUID REFERENCES users(id) ON DELETE SET NULL,
          updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          CONSTRAINT uq_party_fy_opening UNIQUE (stockist_id, financial_year_id)
        );
      `).catch(e => report.warnings.push(`vouchers_pob: ${e.message}`));

      // 3j. theme_colors, polygon, pdf_files, orders, order_items, user_activity_logs
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS theme_colors (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          theme_name VARCHAR(50) NOT NULL DEFAULT 'FieldOmni',
          color_key VARCHAR(100) NOT NULL,
          color_hex VARCHAR(20) NOT NULL,
          color_value_hex_int VARCHAR(20),
          category VARCHAR(50) NOT NULL DEFAULT 'brand',
          description VARCHAR(255),
          is_active BOOLEAN DEFAULT true,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          CONSTRAINT unique_theme_color_key UNIQUE (theme_name, color_key)
        );
        CREATE TABLE IF NOT EXISTS polygon (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          pincode VARCHAR(20) NOT NULL UNIQUE,
          office_name VARCHAR(255) NOT NULL,
          division VARCHAR(255),
          region VARCHAR(255),
          circle VARCHAR(255),
          district VARCHAR(255),
          state VARCHAR(255) DEFAULT 'Bihar',
          head_office_id UUID REFERENCES head_offices(id) ON DELETE SET NULL,
          latitude DOUBLE PRECISION DEFAULT 0,
          longitude DOUBLE PRECISION DEFAULT 0,
          geometry JSONB NOT NULL,
          coordinates JSONB,
          properties JSONB,
          is_active BOOLEAN DEFAULT true,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE TABLE IF NOT EXISTS pdf_files (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          title VARCHAR(255) NOT NULL,
          description TEXT,
          file_url VARCHAR(500) NOT NULL,
          file_key VARCHAR(255) NOT NULL,
          type VARCHAR(20) NOT NULL DEFAULT 'pdf',
          uploaded_by UUID,
          product_id UUID,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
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
      `).catch(e => report.warnings.push(`misc_tables: ${e.message}`));

      await ensureOrderTables(sequelize, modelsObj).catch(e => report.warnings.push(`orders: ${e.message}`));

      // 3k. Additional column migrations on payroll_settings, courier_companies, tour_plans, tour_plan_days, user_activity_logs
      await sequelize.query(`
        ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS components_config JSONB DEFAULT '{}'::jsonb;
        ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS company_name VARCHAR(255);
        ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS company_address TEXT;
        ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS company_cin VARCHAR(255);
        ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS company_pan VARCHAR(255);
        ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS company_tan VARCHAR(255);
        ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS company_website VARCHAR(255);
        ALTER TABLE payroll_settings ADD COLUMN IF NOT EXISTS enable_qr_verification BOOLEAN DEFAULT TRUE;
      `).catch(() => {});

      await sequelize.query("ALTER TABLE courier_companies ADD COLUMN IF NOT EXISTS transporter_id VARCHAR(100);").catch(() => {});

      await sequelize.query(`
        ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS level VARCHAR(20) NOT NULL DEFAULT 'INFO';
        ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS category VARCHAR(50) NOT NULL DEFAULT 'AUTH';
        ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS module VARCHAR(80);
        ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS method VARCHAR(15);
        ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS endpoint VARCHAR(500);
        ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS status_code INTEGER;
        ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS duration_ms INTEGER;
        ALTER TABLE user_activity_logs ADD COLUMN IF NOT EXISTS message TEXT;
      `).catch(() => {});

      await sequelize.query(`
        ALTER TABLE tour_plans ADD COLUMN IF NOT EXISTS plan_level VARCHAR(50) DEFAULT 'Manager';
        ALTER TABLE tour_plans ADD COLUMN IF NOT EXISTS direct_changes_count INTEGER DEFAULT 0;
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS head_office_id UUID;
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS head_office_ids JSONB DEFAULT '[]'::jsonb;
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS co_work_with_user_id UUID;
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS joint_work_with_user_id UUID;
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS joint_work_user_ids JSONB DEFAULT '[]'::jsonb;
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS collaboration_statuses JSONB DEFAULT '{}'::jsonb;
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS collaboration_status VARCHAR(50) DEFAULT 'None';
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_status VARCHAR(50) DEFAULT 'None';
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_time TIMESTAMP WITH TIME ZONE;
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_distance_meters DECIMAL(10, 2);
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_user_lat DECIMAL(10, 8);
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_user_lng DECIMAL(11, 8);
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_partner_lat DECIMAL(10, 8);
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_partner_lng DECIMAL(11, 8);
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_verified_by_user_id UUID;
      `).catch(() => {});

      // 4. Retry any remaining pending Sequelize model tables after standalone parent tables exist
      if (pendingTables.length > 0) {
        for (const [tableName, model] of pendingTables) {
          if (existingTables.has(tableName)) continue;
          try {
            await model.sync({ force: false });
            existingTables.add(tableName);
            report.createdTables.push(tableName);
          } catch (retryErr) {
            report.warnings.push(`Table ${tableName}: ${retryErr.message}`);
          }
        }
      }

      // 5. Compare EVERY Sequelize model attribute against live columns & auto-add any missing columns safely
      const [colRows] = await sequelize.query(
        `SELECT c.relname AS table_name, a.attname AS column_name
         FROM pg_attribute a
         JOIN pg_class c ON a.attrelid = c.oid
         JOIN pg_namespace n ON c.relnamespace = n.oid
         WHERE n.nspname = 'public' AND c.relkind = 'r' AND a.attnum > 0 AND NOT a.attisdropped`
      );
      const liveColsByTable = new Map();
      colRows.forEach(r => {
        if (!liveColsByTable.has(r.table_name)) liveColsByTable.set(r.table_name, new Set());
        liveColsByTable.get(r.table_name).add(r.column_name);
      });

      for (const [tableName, model] of byTable.entries()) {
        const existingCols = liveColsByTable.get(tableName);
        if (!existingCols) continue; // Table could not be created; skip column alter

        for (const [attrKey, attr] of Object.entries(model.rawAttributes)) {
          if (!attr || attr.type?.key === 'VIRTUAL') continue;
          const colName = attr.field || attrKey;
          if (existingCols.has(colName)) continue;

          // Build safe column definition (never fail ADD COLUMN on populated rows due to NOT NULL without default)
          const colDef = {
            type: attr.type,
            allowNull: attr.defaultValue !== undefined ? attr.allowNull : true
          };
          if (attr.defaultValue !== undefined && typeof attr.defaultValue !== 'function') {
            colDef.defaultValue = attr.defaultValue;
          }

          try {
            await queryInterface.addColumn(tableName, colName, colDef);
            existingCols.add(colName);
            report.addedColumns.push(`${tableName}.${colName}`);
          } catch (colErr) {
            // Fallback for ENUM types when pg enum type does not yet exist
            if (attr.type?.key === 'ENUM') {
              try {
                const { DataTypes } = require('sequelize');
                await queryInterface.addColumn(tableName, colName, {
                  type: DataTypes.STRING(100),
                  allowNull: true,
                  ...(typeof colDef.defaultValue === 'string' ? { defaultValue: colDef.defaultValue } : {})
                });
                existingCols.add(colName);
                report.addedColumns.push(`${tableName}.${colName}`);
              } catch (fbErr) {
                report.warnings.push(`Column ${tableName}.${colName}: ${fbErr.message}`);
              }
            } else {
              report.warnings.push(`Column ${tableName}.${colName}: ${colErr.message}`);
            }
          }
        }
      }

      // 6. High-speed performance indexes across reporting, tracking, visits, vouchers, and sync tables
      const perfIndexes = [
        'CREATE INDEX IF NOT EXISTS idx_doctors_client_gen_id ON doctors (client_generated_id);',
        'CREATE INDEX IF NOT EXISTS idx_doctors_sync_version ON doctors (sync_version);',
        'CREATE INDEX IF NOT EXISTS idx_doctors_created_at ON doctors (created_at DESC);',
        'CREATE INDEX IF NOT EXISTS idx_doctor_change_logs_version ON doctor_change_logs (change_version);',
        'CREATE INDEX IF NOT EXISTS idx_doctor_change_logs_doctor ON doctor_change_logs (doctor_id);',
        'CREATE INDEX IF NOT EXISTS idx_doctor_change_logs_ho ON doctor_change_logs (head_office_id);',
        'CREATE INDEX IF NOT EXISTS idx_doctor_change_logs_created ON doctor_change_logs (created_at DESC);',
        'CREATE INDEX IF NOT EXISTS idx_doctor_edit_requests_category ON doctor_edit_requests (category);',
        'CREATE INDEX IF NOT EXISTS idx_doctor_edit_requests_doctor ON doctor_edit_requests (doctor_id);',
        'CREATE INDEX IF NOT EXISTS idx_doctor_edit_requests_chemist ON doctor_edit_requests (chemist_id);',
        'CREATE INDEX IF NOT EXISTS idx_doctor_edit_requests_stockist ON doctor_edit_requests (stockist_id);',
        'CREATE INDEX IF NOT EXISTS idx_doctor_edit_requests_user ON doctor_edit_requests (user_id);',
        'CREATE INDEX IF NOT EXISTS idx_doctor_edit_requests_status ON doctor_edit_requests (status);',
        'CREATE INDEX IF NOT EXISTS idx_pma_user_id ON partner_mr_assignments (user_id);',
        'CREATE INDEX IF NOT EXISTS idx_pma_ho_id ON partner_mr_assignments (head_office_id);',
        'CREATE INDEX IF NOT EXISTS idx_pma_partner ON partner_mr_assignments (partner_type, partner_id);',
        'CREATE INDEX IF NOT EXISTS idx_pma_linked_stk ON partner_mr_assignments (linked_stockist_id);',
        'CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses (date DESC);',
        'CREATE INDEX IF NOT EXISTS idx_expenses_user_date ON expenses (user_id, date DESC);',
        'CREATE INDEX IF NOT EXISTS idx_expenses_status ON expenses (status);',
        'CREATE INDEX IF NOT EXISTS idx_doctor_visits_date_user ON doctor_visits (date, user_id, confirmed);',
        'CREATE INDEX IF NOT EXISTS idx_chemist_visits_date_user ON chemist_visits (date, user_id, confirmed);',
        'CREATE INDEX IF NOT EXISTS idx_stockist_visits_date_user ON stockist_visits (date, user_id, confirmed);',
        'CREATE INDEX IF NOT EXISTS idx_invoice_tracking_date_status ON invoice_tracking (invoice_date, status, stockist_id);',
        'CREATE INDEX IF NOT EXISTS idx_sales_targets_head_office_id ON sales_targets (head_office_id);',
        'CREATE INDEX IF NOT EXISTS idx_sales_targets_month_year ON sales_targets (target_month, target_year);',
        'CREATE INDEX IF NOT EXISTS idx_sales_targets_ho_year_month ON sales_targets (head_office_id, target_year, target_month);',
        'CREATE INDEX IF NOT EXISTS idx_sales_targets_user_year_month ON sales_targets (user_id, target_year, target_month);',
        'CREATE INDEX IF NOT EXISTS idx_user_managers_user_mgr ON user_managers (user_id, manager_id);',
        'CREATE INDEX IF NOT EXISTS idx_user_managers_mgr_user ON user_managers (manager_id, user_id);',
        'CREATE INDEX IF NOT EXISTS idx_user_head_offices_user_ho ON user_head_offices (user_id, head_office_id);',
        'CREATE INDEX IF NOT EXISTS idx_user_head_offices_ho_user ON user_head_offices (head_office_id, user_id);',
        'CREATE INDEX IF NOT EXISTS idx_stockists_ho_id ON stockists (head_office_id);',
        'CREATE INDEX IF NOT EXISTS idx_location_pings_user_time ON location_pings (user_id, device_time_utc DESC);',
        'CREATE INDEX IF NOT EXISTS idx_location_pings_dev_time ON location_pings (device_id, device_time_utc DESC);',
        'CREATE INDEX IF NOT EXISTS idx_location_pings_fix_id ON location_pings (client_fix_id);',
        'CREATE INDEX IF NOT EXISTS idx_obt_user_time ON offline_bg_tracking (user_id, created_at_utc DESC);',
        'CREATE INDEX IF NOT EXISTS idx_obt_dev_time ON offline_bg_tracking (device_id, created_at_utc DESC);',
        'CREATE INDEX IF NOT EXISTS idx_user_devices_user_status ON user_devices (user_id, status);',
        'CREATE INDEX IF NOT EXISTS idx_user_devices_device_id ON user_devices (device_id);',
        'CREATE INDEX IF NOT EXISTS idx_vouchers_number ON vouchers (voucher_number);',
        'CREATE INDEX IF NOT EXISTS idx_vouchers_stockist ON vouchers (stockist_id);',
        'CREATE INDEX IF NOT EXISTS idx_vouchers_date ON vouchers (voucher_date);',
        'CREATE INDEX IF NOT EXISTS idx_vouchers_bank ON vouchers (bank_id);',
        'CREATE INDEX IF NOT EXISTS idx_allocations_voucher ON voucher_payment_allocations (voucher_id);',
        'CREATE INDEX IF NOT EXISTS idx_allocations_invoice ON voucher_payment_allocations (invoice_id);',
        'CREATE INDEX IF NOT EXISTS idx_stockist_adv_stockist ON stockist_advance_transactions (stockist_id);',
        'CREATE INDEX IF NOT EXISTS idx_stockist_adv_voucher ON stockist_advance_transactions (voucher_id);',
        'CREATE INDEX IF NOT EXISTS idx_stockist_adv_date ON stockist_advance_transactions (transaction_date);',
        'CREATE INDEX IF NOT EXISTS idx_pob_stockist ON party_opening_balances (stockist_id);',
        'CREATE INDEX IF NOT EXISTS idx_pob_fy ON party_opening_balances (financial_year_id);',
        'CREATE INDEX IF NOT EXISTS idx_theme_colors_theme_name ON theme_colors (theme_name);',
        'CREATE INDEX IF NOT EXISTS idx_theme_colors_category ON theme_colors (category);',
        'CREATE INDEX IF NOT EXISTS idx_theme_colors_key ON theme_colors (color_key);',
        'CREATE INDEX IF NOT EXISTS idx_polygon_pincode ON polygon (pincode);',
        'CREATE INDEX IF NOT EXISTS idx_polygon_ho_id ON polygon (head_office_id);',
        'CREATE INDEX IF NOT EXISTS idx_polygon_district ON polygon (district);',
        'CREATE INDEX IF NOT EXISTS idx_polygon_division ON polygon (division);',
        'CREATE INDEX IF NOT EXISTS idx_polygon_state ON polygon (state);',
        'CREATE INDEX IF NOT EXISTS idx_pdf_files_created_at ON pdf_files (created_at DESC);',
        'CREATE INDEX IF NOT EXISTS idx_pdf_files_uploaded_by ON pdf_files (uploaded_by);',
        'CREATE INDEX IF NOT EXISTS idx_pdf_files_product_id ON pdf_files (product_id);',
        'CREATE INDEX IF NOT EXISTS idx_ual_created_at ON user_activity_logs (created_at DESC);',
        'CREATE INDEX IF NOT EXISTS idx_ual_level ON user_activity_logs (level);',
        'CREATE INDEX IF NOT EXISTS idx_ual_category ON user_activity_logs (category);',
        'CREATE INDEX IF NOT EXISTS idx_ual_module ON user_activity_logs (module);',
        'CREATE INDEX IF NOT EXISTS idx_ual_status_code ON user_activity_logs (status_code);',
        'CREATE INDEX IF NOT EXISTS idx_tour_plan_days_head_office ON tour_plan_days(head_office_id);',
        'CREATE INDEX IF NOT EXISTS idx_tour_plan_days_cowork ON tour_plan_days(co_work_with_user_id);'
      ];
      for (const idxSql of perfIndexes) {
        await sequelize.query(idxSql).catch(() => {});
      }

      ensuredTenantDbs.add(dbKey);
      return report;
    } catch (err) {
      console.warn('⚠️ [ensureTenantSyncSchema] Warning:', err.message);
      report.warnings.push(err.message);
      return report;
    } finally {
      ensuringTenantPromises.delete(dbKey);
    }
  })();

  if (!force) {
    ensuringTenantPromises.set(dbKey, runTask);
  }
  return runTask;
}

module.exports = {
  ensureTenantSyncSchema,
  ensureOrderTables,
  auditTenantSchema
};
