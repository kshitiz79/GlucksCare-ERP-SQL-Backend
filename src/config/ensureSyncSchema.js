// src/config/ensureSyncSchema.js
// Auto-ensures doctor change tracking table, sequence, and indexes across all tenant databases

// In-memory cache to guarantee DDL runs at most once per tenant DB per process
const ensuredTenantDbs = new Set();
const ensuredOrderDbs = new Map();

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

      for (const idxSql of [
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
      // Fallback to Sequelize model sync (does not require pgcrypto gen_random_uuid)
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

async function ensureTenantSyncSchema(sequelize) {
  if (!sequelize) return;
  const dbKey = sequelize.config?.database || 'default';
  if (ensuredTenantDbs.has(dbKey)) return;
  ensuredTenantDbs.add(dbKey);

  try {
    // 1. Ensure uuid-ossp or pgcrypto extension for gen_random_uuid()
    try {
      await sequelize.query('CREATE EXTENSION IF NOT EXISTS "pgcrypto";');
    } catch (e) {}

    // 2. Ensure sequence for monotonic change tracking
    try {
      await sequelize.query('CREATE SEQUENCE IF NOT EXISTS doctor_change_version_seq;');
    } catch (e) {}

    // 3. Ensure doctors table columns exist
    try {
      await sequelize.query('ALTER TABLE doctors ADD COLUMN IF NOT EXISTS client_generated_id VARCHAR(100);');
    } catch (e) {}
    try {
      await sequelize.query('ALTER TABLE doctors ADD COLUMN IF NOT EXISTS sync_version BIGINT DEFAULT 1;');
    } catch (e) {}

    // 4. Ensure doctor_change_logs table exists
    try {
      await sequelize.query(`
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
      `);
    } catch (e) {}

    // 5. Ensure performance indexes
    try {
      await sequelize.query(`
        CREATE INDEX IF NOT EXISTS idx_doctors_client_gen_id ON doctors (client_generated_id);
        CREATE INDEX IF NOT EXISTS idx_doctors_sync_version ON doctors (sync_version);
        CREATE INDEX IF NOT EXISTS idx_doctors_created_at ON doctors (created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_doctor_change_logs_version ON doctor_change_logs (change_version);
        CREATE INDEX IF NOT EXISTS idx_doctor_change_logs_doctor ON doctor_change_logs (doctor_id);
        CREATE INDEX IF NOT EXISTS idx_doctor_change_logs_ho ON doctor_change_logs (head_office_id);
        CREATE INDEX IF NOT EXISTS idx_doctor_change_logs_created ON doctor_change_logs (created_at DESC);
      `);
    } catch (e) {}

    // 6. Ensure sales_targets schema has head_office_id and nullable user_id
    try {
      await sequelize.query('ALTER TABLE sales_targets ADD COLUMN IF NOT EXISTS head_office_id UUID REFERENCES head_offices(id) ON DELETE CASCADE;');
      await sequelize.query('ALTER TABLE sales_targets ALTER COLUMN user_id DROP NOT NULL;');
      await sequelize.query('CREATE INDEX IF NOT EXISTS idx_sales_targets_head_office_id ON sales_targets (head_office_id);');
      await sequelize.query('CREATE INDEX IF NOT EXISTS idx_sales_targets_month_year ON sales_targets (target_month, target_year);');
      // Clean up any duplicate records that had both head_office_id and user_id populated
      await sequelize.query('DELETE FROM sales_targets WHERE head_office_id IS NOT NULL AND user_id IS NOT NULL;');
    } catch (e) {}

    // 7. Ensure Voucher tables exist in tenant DB
    try {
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
        CREATE INDEX IF NOT EXISTS idx_vouchers_number ON vouchers (voucher_number);
        CREATE INDEX IF NOT EXISTS idx_vouchers_stockist ON vouchers (stockist_id);
        CREATE INDEX IF NOT EXISTS idx_vouchers_date ON vouchers (voucher_date);
        CREATE INDEX IF NOT EXISTS idx_vouchers_bank ON vouchers (bank_id);

        CREATE TABLE IF NOT EXISTS voucher_payment_allocations (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          voucher_id UUID NOT NULL REFERENCES vouchers(id) ON UPDATE CASCADE ON DELETE CASCADE,
          invoice_id UUID NOT NULL REFERENCES invoice_tracking(id) ON UPDATE CASCADE ON DELETE RESTRICT,
          allocated_amount DECIMAL(15, 2) NOT NULL,
          notes VARCHAR(255),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
        CREATE INDEX IF NOT EXISTS idx_allocations_voucher ON voucher_payment_allocations (voucher_id);
        CREATE INDEX IF NOT EXISTS idx_allocations_invoice ON voucher_payment_allocations (invoice_id);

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
        CREATE INDEX IF NOT EXISTS idx_stockist_adv_stockist ON stockist_advance_transactions (stockist_id);
        CREATE INDEX IF NOT EXISTS idx_stockist_adv_voucher ON stockist_advance_transactions (voucher_id);
        CREATE INDEX IF NOT EXISTS idx_stockist_adv_date ON stockist_advance_transactions (transaction_date);
      `);
    } catch (vchErr) {
      console.warn('⚠️ [ensureTenantSyncSchema] Voucher tables setup warning:', vchErr.message);
    }

    // 8. Ensure theme_colors table exists in tenant DB
    try {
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
        CREATE INDEX IF NOT EXISTS idx_theme_colors_theme_name ON theme_colors (theme_name);
        CREATE INDEX IF NOT EXISTS idx_theme_colors_category ON theme_colors (category);
        CREATE INDEX IF NOT EXISTS idx_theme_colors_key ON theme_colors (color_key);
      `);
    } catch (themeErr) {
      console.warn('⚠️ [ensureTenantSyncSchema] Theme table setup warning:', themeErr.message);
    }

    // 9. Ensure polygon table exists in tenant DB
    try {
      await sequelize.query(`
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
        CREATE INDEX IF NOT EXISTS idx_polygon_pincode ON polygon (pincode);
        CREATE INDEX IF NOT EXISTS idx_polygon_ho_id ON polygon (head_office_id);
        CREATE INDEX IF NOT EXISTS idx_polygon_district ON polygon (district);
        CREATE INDEX IF NOT EXISTS idx_polygon_division ON polygon (division);
        CREATE INDEX IF NOT EXISTS idx_polygon_state ON polygon (state);
      `);
    } catch (polyErr) {
      console.warn('⚠️ [ensureTenantSyncSchema] Polygon table setup warning:', polyErr.message);
    }

    // 10. Ensure tour_plans and tour_plan_days have ASM/Manager level columns and collaboration columns
    try {
      await sequelize.query("ALTER TABLE tour_plans ADD COLUMN IF NOT EXISTS plan_level VARCHAR(50) DEFAULT 'Manager';");
      await sequelize.query("ALTER TABLE tour_plans ADD COLUMN IF NOT EXISTS direct_changes_count INTEGER DEFAULT 0;");
      try {
        await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS head_office_id UUID REFERENCES head_offices(id) ON DELETE SET NULL;");
      } catch (e) {
        try {
          await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS head_office_id UUID;");
        } catch (e2) {}
      }
      await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS head_office_ids JSONB DEFAULT '[]'::jsonb;").catch(() => {});
      try {
        await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS co_work_with_user_id UUID REFERENCES users(id) ON DELETE SET NULL;");
      } catch (e) {
        try {
          await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS co_work_with_user_id UUID;");
        } catch (e2) {}
      }
      try {
        await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS joint_work_with_user_id UUID REFERENCES users(id) ON DELETE SET NULL;");
      } catch (e) {
        try {
          await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS joint_work_with_user_id UUID;");
        } catch (e2) {}
      }
      await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS joint_work_user_ids JSONB DEFAULT '[]'::jsonb;").catch(() => {});
      await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS collaboration_statuses JSONB DEFAULT '{}'::jsonb;").catch(() => {});
      await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS collaboration_status VARCHAR(50) DEFAULT 'None';").catch(() => {});
      await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_status VARCHAR(50) DEFAULT 'None';").catch(() => {});
      await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_time TIMESTAMP WITH TIME ZONE;").catch(() => {});
      await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_distance_meters DECIMAL(10, 2);").catch(() => {});
      await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_user_lat DECIMAL(10, 8);").catch(() => {});
      await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_user_lng DECIMAL(11, 8);").catch(() => {});
      await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_partner_lat DECIMAL(10, 8);").catch(() => {});
      await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_partner_lng DECIMAL(11, 8);").catch(() => {});
      await sequelize.query("ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS handshake_verified_by_user_id UUID;").catch(() => {});
      await sequelize.query("CREATE INDEX IF NOT EXISTS idx_tour_plan_days_head_office ON tour_plan_days(head_office_id);").catch(() => {});
      await sequelize.query("CREATE INDEX IF NOT EXISTS idx_tour_plan_days_cowork ON tour_plan_days(co_work_with_user_id);").catch(() => {});
    } catch (tpErr) {
      console.warn('⚠️ [ensureTenantSyncSchema] Tour plan days setup warning:', tpErr.message);
    }

    // Ensure courier_companies transporter_id column exists
    try {
      await sequelize.query("ALTER TABLE courier_companies ADD COLUMN IF NOT EXISTS transporter_id VARCHAR(100);").catch(() => {});
    } catch (ccErr) {}

    // Ensure pdf_files table exists in tenant DB for isolated PDF storage
    try {
      await sequelize.query(`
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
        CREATE INDEX IF NOT EXISTS idx_pdf_files_created_at ON pdf_files (created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_pdf_files_uploaded_by ON pdf_files (uploaded_by);
        CREATE INDEX IF NOT EXISTS idx_pdf_files_product_id ON pdf_files (product_id);
      `).catch(() => {});
    } catch (pdfErr) {}

    // Ensure orders and order_items tables exist in tenant DB
    try {
      await ensureOrderTables(sequelize);
    } catch (ordErr) {
      console.warn('⚠️ [ensureTenantSyncSchema] Order tables setup warning:', ordErr.message);
    }

    // Ensure user_activity_logs has extended software/error logging columns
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
        CREATE INDEX IF NOT EXISTS idx_ual_created_at ON user_activity_logs (created_at DESC);
        CREATE INDEX IF NOT EXISTS idx_ual_level ON user_activity_logs (level);
        CREATE INDEX IF NOT EXISTS idx_ual_category ON user_activity_logs (category);
        CREATE INDEX IF NOT EXISTS idx_ual_module ON user_activity_logs (module);
        CREATE INDEX IF NOT EXISTS idx_ual_status_code ON user_activity_logs (status_code);
      `).catch(() => {});
    } catch (ualErr) {}

    // Ensure high-speed indexes for Expenses, Visits, and Sales Target Hierarchy reporting pages
    const perfIndexes = [
      'CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses (date DESC);',
      'CREATE INDEX IF NOT EXISTS idx_expenses_user_date ON expenses (user_id, date DESC);',
      'CREATE INDEX IF NOT EXISTS idx_expenses_status ON expenses (status);',
      'CREATE INDEX IF NOT EXISTS idx_doctor_visits_date_user ON doctor_visits (date, user_id, confirmed);',
      'CREATE INDEX IF NOT EXISTS idx_chemist_visits_date_user ON chemist_visits (date, user_id, confirmed);',
      'CREATE INDEX IF NOT EXISTS idx_stockist_visits_date_user ON stockist_visits (date, user_id, confirmed);',
      'CREATE INDEX IF NOT EXISTS idx_invoice_tracking_date_status ON invoice_tracking (invoice_date, status, stockist_id);',
      'CREATE INDEX IF NOT EXISTS idx_sales_targets_ho_year_month ON sales_targets (head_office_id, target_year, target_month);',
      'CREATE INDEX IF NOT EXISTS idx_sales_targets_user_year_month ON sales_targets (user_id, target_year, target_month);',
      'CREATE INDEX IF NOT EXISTS idx_user_managers_user_mgr ON user_managers (user_id, manager_id);',
      'CREATE INDEX IF NOT EXISTS idx_user_managers_mgr_user ON user_managers (manager_id, user_id);',
      'CREATE INDEX IF NOT EXISTS idx_user_head_offices_user_ho ON user_head_offices (user_id, head_office_id);',
      'CREATE INDEX IF NOT EXISTS idx_user_head_offices_ho_user ON user_head_offices (head_office_id, user_id);',
      'CREATE INDEX IF NOT EXISTS idx_stockists_ho_id ON stockists (head_office_id);',
      'CREATE INDEX IF NOT EXISTS idx_location_pings_user_time ON location_pings (user_id, device_time_utc DESC);',
      'CREATE INDEX IF NOT EXISTS idx_location_pings_dev_time ON location_pings (device_id, device_time_utc DESC);',
      'CREATE INDEX IF NOT EXISTS idx_obt_user_time ON offline_bg_tracking (user_id, created_at_utc DESC);',
      'CREATE INDEX IF NOT EXISTS idx_obt_dev_time ON offline_bg_tracking (device_id, created_at_utc DESC);',
      'CREATE INDEX IF NOT EXISTS idx_user_devices_user_status ON user_devices (user_id, status);'
    ];
    for (const idxSql of perfIndexes) {
      await sequelize.query(idxSql).catch(() => {});
    }
  } catch (err) {
    console.warn('⚠️ [ensureTenantSyncSchema] Warning:', err.message);
  }
}

module.exports = {
  ensureTenantSyncSchema,
  ensureOrderTables
};
