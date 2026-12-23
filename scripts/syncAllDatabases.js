// scripts/syncAllDatabases.js
// Usage:
//   node scripts/syncAllDatabases.js --check   -> Audit ONLY (reports missing tables & columns without changing DBs)
//   node scripts/syncAllDatabases.js           -> Sync & create ALL missing tables, columns, and indexes across default + all active tenant DBs

const path = require('path');
const dotenv = require('dotenv');
dotenv.config({ path: path.resolve(__dirname, '../.env') });

const { Sequelize } = require('sequelize');
const { auditTenantSchema, ensureTenantSyncSchema } = require('../src/config/ensureSyncSchema');
const { initTenantModels } = require('../src/config/modelFactory');

const checkOnly = process.argv.includes('--check');

function buildSequelize(dbName) {
  return new Sequelize({
    host: process.env.DB_HOST || 'localhost',
    port: process.env.DB_PORT || 5432,
    database: dbName,
    username: process.env.DB_USER || 'postgres',
    password: process.env.DB_PASSWORD || '',
    dialect: 'postgres',
    logging: false,
    define: {
      underscored: true,
      timestamps: true,
      createdAt: 'created_at',
      updatedAt: 'updated_at'
    }
  });
}

function printAudit(audit) {
  const missingColTables = Object.keys(audit.missingColumns);
  console.log(`\n📦 Database: ${audit.database}`);
  console.log(`   Existing tables: ${audit.existingTableCount} | Expected model tables: ${audit.expectedModelTables}`);
  if (audit.missingTables.length === 0) {
    console.log('   ✅ Missing tables: None');
  } else {
    console.log(`   ❌ Missing tables (${audit.missingTables.length}): ${audit.missingTables.join(', ')}`);
  }
  if (missingColTables.length === 0) {
    console.log('   ✅ Missing columns: None');
  } else {
    console.log('   ❌ Missing columns:');
    missingColTables.forEach((tbl) => {
      console.log(`      - ${tbl}: ${audit.missingColumns[tbl].join(', ')}`);
    });
  }
}

async function main() {
  const dbTargets = [];
  const defaultDbName = process.env.DB_NAME;
  if (defaultDbName) {
    dbTargets.push({ label: 'default', dbName: defaultDbName });
  }

  const masterDbName = process.env.MASTER_DB_NAME || 'gluckscare_master_db';
  let masterSeq = null;
  try {
    masterSeq = buildSequelize(masterDbName);
    await masterSeq.authenticate();
    const tenants = await masterSeq.query(
      `SELECT slug, db_name FROM tenants WHERE status = 'ACTIVE' ORDER BY slug ASC`,
      { type: Sequelize.QueryTypes.SELECT }
    );
    tenants.forEach((t) => {
      if (t.db_name && !dbTargets.some((x) => x.dbName === t.db_name)) {
        dbTargets.push({ label: `tenant:${t.slug}`, dbName: t.db_name });
      }
    });
  } catch (err) {
    console.warn(`⚠️ Could not query tenants from "${masterDbName}": ${err.message}`);
  } finally {
    if (masterSeq) await masterSeq.close().catch(() => {});
  }

  console.log(`\n🔍 Scanning ${dbTargets.length} database(s) [${checkOnly ? 'CHECK / AUDIT MODE' : 'SYNC & REPAIR MODE'}]...`);

  for (const target of dbTargets) {
    const seq = buildSequelize(target.dbName);
    try {
      await seq.authenticate();
      const models = initTenantModels(seq);
      const beforeAudit = await auditTenantSchema(seq, models);
      printAudit(beforeAudit);

      if (!checkOnly) {
        const res = await ensureTenantSyncSchema(seq, { force: true, models });
        console.log(`   🔧 Synced -> Created tables: ${res.createdTables.length}, Added columns: ${res.addedColumns.length}`);
        if (res.createdTables.length > 0) {
          console.log(`      Created: ${res.createdTables.join(', ')}`);
        }
        if (res.addedColumns.length > 0) {
          console.log(`      Added columns: ${res.addedColumns.join(', ')}`);
        }
        if (res.warnings.length > 0) {
          console.log(`      Warnings: ${res.warnings.join(' | ')}`);
        }
        const afterAudit = await auditTenantSchema(seq, models);
        if (afterAudit.missingTables.length > 0 || Object.keys(afterAudit.missingColumns).length > 0) {
          console.log('   ⚠️ Remaining gaps after sync:');
          printAudit(afterAudit);
        } else {
          console.log('   🎉 Verified 100% of model tables & columns are now present!');
        }
      }
    } catch (dbErr) {
      console.error(`❌ Failed on ${target.label} (${target.dbName}): ${dbErr.message}`);
    } finally {
      await seq.close().catch(() => {});
    }
  }

  process.exit(0);
}

main();
