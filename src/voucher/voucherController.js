// src/voucher/voucherController.js
const { Op, fn, col } = require('sequelize');

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

// Helper to resolve models dynamically across single or multi-tenant context
const getModels = (req) => {
  let models = req.app?.get('models');
  if (!models && req.tenantDb?.models) {
    models = req.tenantDb.models;
  }
  const sequelize = req.tenantDb || req.app?.get('sequelize');

  if (!models) {
    models = {};
  }

  // Ensure Voucher models exist on models object
  if (!models.Voucher && sequelize) {
    models.Voucher = require('./Voucher')(sequelize);
    models.VoucherPaymentAllocation = require('./VoucherPaymentAllocation')(sequelize);
    models.StockistAdvanceTransaction = require('./StockistAdvanceTransaction')(sequelize);
    models.InvoiceTracking = require('../invoiceTracking/InvoiceTracking')(sequelize);
    models.Stockist = require('../stockist/Stockist')(sequelize);
    models.Bank = require('../bankMaster/Bank')(sequelize);
    models.User = require('../user/User').User ? require('../user/User').User(sequelize) : null;
  }
  if (!models.PartyOpeningBalance && sequelize) {
    try {
      models.PartyOpeningBalance = require('../partyOpeningBalance/PartyOpeningBalance')(sequelize);
    } catch (e) { }
  }
  if (!models.FinancialYear && sequelize) {
    try {
      models.FinancialYear = require('../financialYear/FinancialYear')(sequelize);
    } catch (e) { }
  }

  return { models, sequelize };
};

// Helper to compute available stockist advance balance
const calculateStockistAdvanceBalance = async (StockistAdvanceTransaction, stockistId, transaction = null) => {
  const credits = await StockistAdvanceTransaction.sum('amount', {
    where: { stockist_id: stockistId, type: 'credit' },
    transaction
  }) || 0;

  const debits = await StockistAdvanceTransaction.sum('amount', {
    where: { stockist_id: stockistId, type: 'debit' },
    transaction
  }) || 0;

  return Math.max(0, parseFloat((credits - debits).toFixed(2)));
};

// In-memory cache of ensured voucher tables to avoid running DDL queries on every request
const ensuredVoucherDbs = new Set();

// Helper to ensure voucher tables exist dynamically on the active database connection
const ensureVoucherTables = async (sequelize) => {
  if (!sequelize) return;
  const dbKey = sequelize.config?.database || 'default';
  if (ensuredVoucherDbs.has(dbKey)) return;
  ensuredVoucherDbs.add(dbKey);
  try {
    try {
      await sequelize.query('CREATE EXTENSION IF NOT EXISTS "pgcrypto";');
    } catch (e) { }

    try {
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS vouchers (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          voucher_number VARCHAR(100) NOT NULL UNIQUE,
          voucher_date DATE NOT NULL DEFAULT CURRENT_DATE,
          voucher_type VARCHAR(50) DEFAULT 'receipt',
          stockist_id UUID NOT NULL,
          party_name VARCHAR(255) NOT NULL,
          payment_mode VARCHAR(50) NOT NULL DEFAULT 'Cash',
          bank_id UUID,
          reference_number VARCHAR(100),
          amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
          allocated_amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
          advance_amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
          used_advance_amount DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
          status VARCHAR(50) DEFAULT 'posted',
          remarks TEXT,
          created_by UUID,
          updated_by UUID,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);
      await sequelize.query(`CREATE INDEX IF NOT EXISTS idx_vouchers_stockist ON vouchers (stockist_id);`);
      await sequelize.query(`CREATE INDEX IF NOT EXISTS idx_vouchers_date ON vouchers (voucher_date);`);
      await sequelize.query(`
        ALTER TABLE vouchers 
          ADD COLUMN IF NOT EXISTS cancellation_reason TEXT,
          ADD COLUMN IF NOT EXISTS cancelled_at TIMESTAMP WITH TIME ZONE,
          ADD COLUMN IF NOT EXISTS cancelled_by UUID;
      `);
    } catch (err) {
      console.warn('Vouchers table create warning:', err.message);
    }

    try {
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS voucher_payment_allocations (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          voucher_id UUID NOT NULL,
          invoice_id UUID,
          opening_balance_id UUID,
          allocation_type VARCHAR(50) DEFAULT 'invoice',
          allocated_amount DECIMAL(15, 2) NOT NULL,
          notes VARCHAR(255),
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);
      await sequelize.query(`CREATE INDEX IF NOT EXISTS idx_vpa_voucher_id ON voucher_payment_allocations (voucher_id);`);
      await sequelize.query(`CREATE INDEX IF NOT EXISTS idx_vpa_invoice_id ON voucher_payment_allocations (invoice_id);`);
      await sequelize.query(`CREATE INDEX IF NOT EXISTS idx_vpa_opening_balance_id ON voucher_payment_allocations (opening_balance_id);`);
    } catch (err) {
      console.warn('VoucherPaymentAllocation table create warning:', err.message);
    }

    // Ensure columns are updated if table already existed
    try {
      await sequelize.query(`ALTER TABLE voucher_payment_allocations ALTER COLUMN invoice_id DROP NOT NULL;`);
    } catch (e) { }
    try {
      await sequelize.query(`
        ALTER TABLE voucher_payment_allocations 
          ADD COLUMN IF NOT EXISTS opening_balance_id UUID,
          ADD COLUMN IF NOT EXISTS allocation_type VARCHAR(50) DEFAULT 'invoice';
      `);
      await sequelize.query(`CREATE INDEX IF NOT EXISTS idx_vpa_opening_balance_id ON voucher_payment_allocations (opening_balance_id);`);
    } catch (e) { }

    try {
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS stockist_advance_transactions (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          stockist_id UUID NOT NULL,
          voucher_id UUID,
          invoice_id UUID,
          transaction_date DATE NOT NULL DEFAULT CURRENT_DATE,
          type VARCHAR(20) NOT NULL,
          amount DECIMAL(15, 2) NOT NULL,
          balance_after DECIMAL(15, 2) NOT NULL DEFAULT 0.00,
          description TEXT,
          created_by UUID,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);
      await sequelize.query(`CREATE INDEX IF NOT EXISTS idx_sat_stockist_id ON stockist_advance_transactions (stockist_id);`);
    } catch (err) {
      console.warn('StockistAdvanceTransaction table create warning:', err.message);
    }
  } catch (err) {
    console.warn('ensureVoucherTables error:', err.message);
  }
};

// 1. Get unpaid / outstanding invoices for a stockist
exports.getUnpaidInvoicesByStockist = async (req, res) => {
  try {
    const { models, sequelize } = getModels(req);
    await ensureVoucherTables(sequelize);

    const { InvoiceTracking, VoucherPaymentAllocation, Stockist, PartyOpeningBalance, FinancialYear } = models;
    const { stockistId } = req.params;

    if (!stockistId) {
      return res.status(400).json({ success: false, message: 'Stockist ID is required' });
    }

    const stockist = await Stockist.findByPk(stockistId);
    if (!stockist) {
      return res.status(404).json({ success: false, message: 'Stockist not found' });
    }

    // 1. Resolve Financial Year safely from query or active FY
    let fy = null;
    const fyParam = req.query.financial_year_id;
    if (FinancialYear) {
      if (fyParam) {
        if (UUID_REGEX.test(fyParam)) {
          fy = await FinancialYear.findByPk(fyParam);
        } else {
          let nameMatch = String(fyParam).match(/(\d{4}-\d{2,4})/);
          let searchName = nameMatch ? nameMatch[1] : String(fyParam);
          if (searchName && searchName.length === 9) {
            searchName = searchName.slice(0, 4) + '-' + searchName.slice(7);
          }
          fy = await FinancialYear.findOne({ where: { name: searchName } });
        }
      }
      if (!fy) {
        fy = await FinancialYear.findOne({ where: { is_active: true } });
      }
      if (!fy) {
        fy = await FinancialYear.findOne({ order: [['start_date', 'DESC']] });
      }
    }

    // Build flexible where clause matching either stockist_id or party_name
    const cleanFirmName = (stockist.firm_name || '').trim();
    const whereConditions = [
      {
        [Op.or]: [
          { stockist_id: stockistId },
          ...(cleanFirmName ? [
            { party_name: { [Op.iLike]: `%${cleanFirmName}%` } },
            { party_name: cleanFirmName }
          ] : [])
        ]
      },
      {
        [Op.or]: [
          { status: { [Op.ne]: 'cancelled' } },
          { status: null }
        ]
      }
    ];

    // Strictly isolate to the selected Financial Year so previous FY invoices don't bleed into current FY
    if (fy?.start_date && fy?.end_date) {
      whereConditions.push({
        invoice_date: {
          [Op.between]: [fy.start_date, fy.end_date]
        }
      });
    }

    const whereClause = {
      [Op.and]: whereConditions
    };

    console.log(`🔍 [Voucher] Fetching invoices for stockist: "${cleanFirmName}" (ID: ${stockistId}) in FY ${fy?.name || 'ALL'}`);

    // Fetch all active invoices for this stockist
    const invoices = await InvoiceTracking.findAll({
      where: whereClause,
      order: [
        ['invoice_date', 'ASC'],
        ['created_at', 'ASC']
      ]
    });

    console.log(`✅ [Voucher] Found ${invoices.length} invoices matching criteria for "${cleanFirmName}"`);

    // Safely collect payment allocations for invoices
    const allocationMap = {};
    if (invoices.length > 0 && VoucherPaymentAllocation) {
      try {
        const invoiceIds = invoices.map((i) => i.id);
        const allocs = await VoucherPaymentAllocation.findAll({
          where: { invoice_id: { [Op.in]: invoiceIds } },
          attributes: ['invoice_id', 'allocated_amount']
        });
        for (const a of allocs) {
          allocationMap[a.invoice_id] = (allocationMap[a.invoice_id] || 0) + parseFloat(a.allocated_amount || 0);
        }
      } catch (allocErr) {
        console.warn('Could not query voucher payment allocations:', allocErr.message);
      }
    }

    const unpaidInvoices = [];

    for (const inv of invoices) {
      let invTotal = parseFloat(inv.amount || 0);
      // Fallback calculation if amount was not directly populated
      if (invTotal <= 0 && inv.taxable_amount) {
        const taxable = parseFloat(inv.taxable_amount || 0);
        const discount = parseFloat(inv.discount_amount || 0);
        const gstPct = parseFloat(inv.gst_percent || 5);
        const taxableAfterDiscount = Math.max(0, taxable - discount);
        const gstAmount = (taxableAfterDiscount * gstPct) / 100;
        invTotal = parseFloat((taxableAfterDiscount + gstAmount).toFixed(2));
      }

      const paidTotal = allocationMap[inv.id] || 0;
      const remainingBalance = parseFloat(Math.max(0, invTotal - paidTotal).toFixed(2));

      // Only include invoices that have an outstanding balance > 0
      if (remainingBalance > 0.009 || invTotal === 0) {
        unpaidInvoices.push({
          id: inv.id,
          invoice_number: inv.invoice_number,
          invoice_date: inv.invoice_date,
          party_name: inv.party_name || stockist.firm_name,
          stockist_id: inv.stockist_id,
          total_amount: invTotal,
          taxable_amount: parseFloat(inv.taxable_amount || 0),
          discount_amount: parseFloat(inv.discount_amount || 0),
          paid_amount: parseFloat(paidTotal.toFixed(2)),
          remaining_balance: remainingBalance > 0 ? remainingBalance : invTotal,
          status: inv.status,
          remarks: inv.remarks
        });
      }
    }

    // Fetch and calculate Party Opening Balance for the relevant FY
    let openingBalanceInfo = null;
    if (PartyOpeningBalance) {
      try {
        const pobWhere = { stockist_id: stockistId };
        if (fy) {
          pobWhere.financial_year_id = fy.id;
        }

        const pob = await PartyOpeningBalance.findOne({
          where: pobWhere,
          order: [['created_at', 'DESC']]
        });

        if (pob) {
          const pobAmt = parseFloat(pob.amount || 0);
          const pobDir = pob.direction || 'Dr';

          // Calculate total allocated towards this opening balance
          let paidPob = 0;
          if (VoucherPaymentAllocation) {
            const pobAllocWhere = {
              [Op.or]: [
                { opening_balance_id: pob.id },
                {
                  invoice_id: null,
                  notes: { [Op.like]: '%Opening Balance%' }
                }
              ]
            };
            paidPob = await VoucherPaymentAllocation.sum('allocated_amount', {
              where: pobAllocWhere
            }) || 0;
          }

          const remPob = Math.max(0, parseFloat((pobAmt - paidPob).toFixed(2)));

          openingBalanceInfo = {
            id: pob.id,
            financial_year_id: pob.financial_year_id,
            start_date: fy?.start_date || '2026-04-01',
            total_amount: pobAmt,
            paid_amount: parseFloat(Number(paidPob).toFixed(2)),
            remaining_balance: remPob,
            direction: pobDir,
            source: pob.source
          };
        }
      } catch (pobErr) {
        console.warn('Could not query party opening balance in getUnpaidInvoicesByStockist:', pobErr.message);
      }
    }

    // Prepend Opening Balance (B/F) if Dr with remaining balance > 0
    if (openingBalanceInfo && openingBalanceInfo.direction === 'Dr' && openingBalanceInfo.remaining_balance > 0) {
      unpaidInvoices.unshift({
        id: `opening-bal-${openingBalanceInfo.id}`,
        opening_balance_id: openingBalanceInfo.id,
        is_opening_balance: true,
        invoice_number: 'Opening Balance (B/F)',
        invoice_date: openingBalanceInfo.start_date || '2026-04-01',
        party_name: cleanFirmName,
        stockist_id: stockist.id,
        total_amount: openingBalanceInfo.total_amount,
        taxable_amount: 0,
        discount_amount: 0,
        paid_amount: openingBalanceInfo.paid_amount,
        remaining_balance: openingBalanceInfo.remaining_balance,
        status: 'unpaid',
        remarks: 'Opening Balance Brought Forward'
      });
    }

    // Also get current available advance for this stockist
    let advanceBalance = 0;
    try {
      if (models.StockistAdvanceTransaction) {
        advanceBalance = await calculateStockistAdvanceBalance(
          models.StockistAdvanceTransaction,
          stockistId
        );
      }
    } catch (e) {
      advanceBalance = 0;
    }

    return res.json({
      success: true,
      stockist: {
        id: stockist.id,
        firm_name: stockist.firm_name,
        contact_person: stockist.contact_person,
        mobile_number: stockist.mobile_number,
        gst_number: stockist.gst_number
      },
      opening_balance: openingBalanceInfo,
      advance_balance: advanceBalance,
      count: unpaidInvoices.length,
      data: unpaidInvoices
    });
  } catch (error) {
    console.error('Error fetching unpaid invoices for stockist:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch unpaid invoices',
      error: error.message
    });
  }
};

// 2. Get stockist advance balance and transaction history
exports.getStockistAdvanceDetails = async (req, res) => {
  try {
    const { models, sequelize } = getModels(req);
    await ensureVoucherTables(sequelize);
    const { StockistAdvanceTransaction, Stockist, Voucher, InvoiceTracking } = models;
    const { stockistId } = req.params;

    if (!stockistId) {
      return res.status(400).json({ success: false, message: 'Stockist ID is required' });
    }

    const stockist = await Stockist.findByPk(stockistId);
    if (!stockist) {
      return res.status(404).json({ success: false, message: 'Stockist not found' });
    }

    const currentBalance = await calculateStockistAdvanceBalance(
      StockistAdvanceTransaction,
      stockistId
    );

    const history = await StockistAdvanceTransaction.findAll({
      where: { stockist_id: stockistId },
      include: [
        {
          model: Voucher,
          as: 'voucher',
          attributes: ['id', 'voucher_number', 'voucher_date', 'payment_mode', 'amount']
        },
        {
          model: InvoiceTracking,
          as: 'invoice',
          attributes: ['id', 'invoice_number', 'invoice_date', 'amount']
        }
      ],
      order: [['created_at', 'DESC']]
    });

    return res.json({
      success: true,
      stockist_id: stockistId,
      firm_name: stockist.firm_name,
      advance_balance: currentBalance,
      history
    });
  } catch (error) {
    console.error('Error fetching stockist advance details:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch advance details',
      error: error.message
    });
  }
};

// 3. Create Payment Voucher (Atomic Transaction with Validation)
exports.createVoucher = async (req, res) => {
  const { models, sequelize } = getModels(req);
  await ensureVoucherTables(sequelize);
  const {
    Voucher,
    VoucherPaymentAllocation,
    StockistAdvanceTransaction,
    InvoiceTracking,
    Stockist,
    Bank,
    PartyOpeningBalance
  } = models;

  const dbTransaction = await sequelize.transaction();

  try {
    const {
      voucher_date,
      stockist_id,
      payment_mode = 'Cash',
      bank_id,
      reference_number,
      amount = 0,
      use_advance_amount = 0,
      invoice_allocations = [],
      remarks
    } = req.body;

    // Validation 1: Stockist
    if (!stockist_id) {
      await dbTransaction.rollback();
      return res.status(400).json({ success: false, message: 'Stockist is required' });
    }

    const stockist = await Stockist.findByPk(stockist_id, { transaction: dbTransaction });
    if (!stockist) {
      await dbTransaction.rollback();
      return res.status(404).json({ success: false, message: 'Stockist not found' });
    }

    // Validation 2: Monetary amounts
    const numAmount = parseFloat(amount || 0);
    const numUseAdvance = parseFloat(use_advance_amount || 0);

    if (isNaN(numAmount) || numAmount < 0) {
      await dbTransaction.rollback();
      return res.status(400).json({ success: false, message: 'Amount received must be 0 or greater' });
    }
    if (isNaN(numUseAdvance) || numUseAdvance < 0) {
      await dbTransaction.rollback();
      return res.status(400).json({ success: false, message: 'Used advance amount must be 0 or greater' });
    }

    const totalFundsAvailable = parseFloat((numAmount + numUseAdvance).toFixed(2));
    if (totalFundsAvailable <= 0) {
      await dbTransaction.rollback();
      return res.status(400).json({
        success: false,
        message: 'Total payment received or advance used must be greater than zero'
      });
    }

    // Validation 3: Check advance balance availability if using advance
    let currentAdvanceBalance = 0;
    if (numUseAdvance > 0) {
      currentAdvanceBalance = await calculateStockistAdvanceBalance(
        StockistAdvanceTransaction,
        stockist_id,
        dbTransaction
      );
      if (numUseAdvance > currentAdvanceBalance + 0.001) {
        await dbTransaction.rollback();
        return res.status(400).json({
          success: false,
          message: `Cannot use ₹${numUseAdvance.toLocaleString('en-IN')} advance. Available advance balance is ₹${currentAdvanceBalance.toLocaleString('en-IN')}`
        });
      }
    }

    // Validation 4: Bank verification if Bank payment mode
    const isBankMode = ['Bank', 'Cheque', 'UPI', 'NEFT/RTGS', 'Online', 'Card'].includes(payment_mode);
    let bankRecord = null;
    if (isBankMode && numAmount > 0) {
      if (!bank_id) {
        await dbTransaction.rollback();
        return res.status(400).json({
          success: false,
          message: 'Bank account selection is required when payment mode is ' + payment_mode
        });
      }
      bankRecord = await Bank.findByPk(bank_id, { transaction: dbTransaction });
      if (!bankRecord) {
        await dbTransaction.rollback();
        return res.status(404).json({ success: false, message: 'Selected bank account not found' });
      }
    }

    // Validation 5: Process and validate invoice & opening balance allocations
    let totalAllocated = 0;
    const validatedAllocations = [];

    if (Array.isArray(invoice_allocations) && invoice_allocations.length > 0) {
      for (const item of invoice_allocations) {
        const allocAmount = parseFloat(item.allocated_amount || 0);
        if (allocAmount <= 0) continue;

        // Check if allocation is for Opening Balance
        const isOpeningBal = Boolean(
          item.is_opening_balance ||
          (typeof item.invoice_id === 'string' && item.invoice_id.startsWith('opening-bal-')) ||
          item.opening_balance_id
        );

        if (isOpeningBal) {
          const rawPobId = item.opening_balance_id ||
            (typeof item.invoice_id === 'string' && item.invoice_id.startsWith('opening-bal-')
              ? item.invoice_id.replace('opening-bal-', '')
              : null);

          let pob = null;
          if (rawPobId && PartyOpeningBalance) {
            pob = await PartyOpeningBalance.findByPk(rawPobId, {
              transaction: dbTransaction,
              lock: dbTransaction.LOCK.UPDATE
            });
          }

          if (!pob && PartyOpeningBalance) {
            pob = await PartyOpeningBalance.findOne({
              where: { stockist_id },
              transaction: dbTransaction,
              lock: dbTransaction.LOCK.UPDATE
            });
          }

          if (!pob) {
            await dbTransaction.rollback();
            return res.status(404).json({
              success: false,
              message: 'Party Opening Balance record not found'
            });
          }

          if (pob.stockist_id !== stockist_id) {
            await dbTransaction.rollback();
            return res.status(400).json({
              success: false,
              message: 'Opening balance record does not belong to the selected Stockist'
            });
          }

          // Check existing allocations sum towards opening balance
          const existingAllocationsSum = await VoucherPaymentAllocation.sum('allocated_amount', {
            where: {
              [Op.or]: [
                { opening_balance_id: pob.id },
                {
                  invoice_id: null,
                  notes: { [Op.like]: '%Opening Balance%' }
                }
              ]
            },
            transaction: dbTransaction
          }) || 0;

          const pobTotal = parseFloat(pob.amount || 0);
          const remainingPob = parseFloat((pobTotal - existingAllocationsSum).toFixed(2));

          if (allocAmount > remainingPob + 0.009) {
            await dbTransaction.rollback();
            return res.status(400).json({
              success: false,
              message: `Allocation amount ₹${allocAmount.toFixed(2)} exceeds remaining Opening Balance of ₹${remainingPob.toFixed(2)}`
            });
          }

          totalAllocated = parseFloat((totalAllocated + allocAmount).toFixed(2));
          validatedAllocations.push({
            invoice_id: null,
            opening_balance_id: pob.id,
            allocation_type: 'opening_balance',
            allocated_amount: allocAmount,
            notes: item.notes || 'Opening Balance (B/F)'
          });
          continue;
        }

        // Standard Invoice Allocation
        const invoice = await InvoiceTracking.findByPk(item.invoice_id, {
          transaction: dbTransaction,
          lock: dbTransaction.LOCK.UPDATE
        });

        if (!invoice) {
          await dbTransaction.rollback();
          return res.status(404).json({
            success: false,
            message: `Invoice ID ${item.invoice_id} not found`
          });
        }

        if (invoice.stockist_id !== stockist_id) {
          await dbTransaction.rollback();
          return res.status(400).json({
            success: false,
            message: `Invoice ${invoice.invoice_number} does not belong to the selected Stockist`
          });
        }

        if (invoice.status === 'cancelled') {
          await dbTransaction.rollback();
          return res.status(400).json({
            success: false,
            message: `Invoice ${invoice.invoice_number} is cancelled and cannot accept payments`
          });
        }

        // Re-check exact latest paid amount inside lock
        const existingAllocationsSum = await VoucherPaymentAllocation.sum('allocated_amount', {
          where: { invoice_id: invoice.id },
          transaction: dbTransaction
        }) || 0;

        const invTotal = parseFloat(invoice.amount || 0);
        const remainingBalance = parseFloat((invTotal - existingAllocationsSum).toFixed(2));

        if (allocAmount > remainingBalance + 0.009) {
          await dbTransaction.rollback();
          return res.status(400).json({
            success: false,
            message: `Allocation amount ₹${allocAmount.toFixed(2)} exceeds latest outstanding balance of ₹${remainingBalance.toFixed(2)} for Invoice ${invoice.invoice_number}`
          });
        }

        totalAllocated = parseFloat((totalAllocated + allocAmount).toFixed(2));
        validatedAllocations.push({
          invoice_id: invoice.id,
          opening_balance_id: null,
          allocation_type: 'invoice',
          invoice_number: invoice.invoice_number,
          allocated_amount: allocAmount,
          notes: item.notes || null
        });
      }
    }

    if (totalAllocated > totalFundsAvailable + 0.009) {
      await dbTransaction.rollback();
      return res.status(400).json({
        success: false,
        message: `Total allocated amount (₹${totalAllocated.toFixed(2)}) exceeds total available funds (₹${totalFundsAvailable.toFixed(2)})`
      });
    }

    // Excess amount becomes Stockist Advance Credit
    const advanceAmountGenerated = parseFloat(Math.max(0, totalFundsAvailable - totalAllocated).toFixed(2));

    // Auto-generate sequential unique Voucher Number: VCH-YYYYMMDD-XXXX
    // Uses MAX numeric suffix (not COUNT) so deleting a voucher never causes unique-key collisions.
    const today = new Date();
    const datePrefix = `${today.getFullYear()}${String(today.getMonth() + 1).padStart(2, '0')}${String(today.getDate()).padStart(2, '0')}`;
    const prefix = `VCH-${datePrefix}`;

    const existingToday = await Voucher.findAll({
      where: {
        voucher_number: {
          [Op.like]: `${prefix}-%`
        }
      },
      attributes: ['voucher_number'],
      raw: true,
      transaction: dbTransaction
    });

    let maxSeq = 0;
    existingToday.forEach((row) => {
      const parts = String(row.voucher_number || '').split('-');
      const num = parseInt(parts[parts.length - 1], 10);
      if (Number.isFinite(num) && num > maxSeq) maxSeq = num;
    });

    const nextSeq = String(maxSeq + 1).padStart(4, '0');
    const voucherNumber = `${prefix}-${nextSeq}`;

    // 1. Create Voucher Record
    const voucher = await Voucher.create({
      voucher_number: voucherNumber,
      voucher_date: voucher_date || today.toISOString().split('T')[0],
      voucher_type: totalAllocated > 0 ? 'receipt' : 'advance_payment',
      stockist_id,
      party_name: stockist.firm_name,
      payment_mode,
      bank_id: isBankMode && numAmount > 0 ? bank_id : null,
      reference_number: reference_number ? reference_number.trim() : null,
      amount: numAmount,
      allocated_amount: totalAllocated,
      advance_amount: advanceAmountGenerated,
      used_advance_amount: numUseAdvance,
      status: 'posted',
      remarks: remarks ? remarks.trim() : null,
      created_by: req.user?.id || null,
      updated_by: req.user?.id || null
    }, { transaction: dbTransaction });

    // 2. Create Voucher Payment Allocations
    for (const alloc of validatedAllocations) {
      await VoucherPaymentAllocation.create({
        voucher_id: voucher.id,
        invoice_id: alloc.invoice_id || null,
        opening_balance_id: alloc.opening_balance_id || null,
        allocation_type: alloc.allocation_type || 'invoice',
        allocated_amount: alloc.allocated_amount,
        notes: alloc.notes
      }, { transaction: dbTransaction });
    }

    // 3. Handle Advance Debit (If existing advance was consumed)
    if (numUseAdvance > 0) {
      const remainingAdvanceAfterDebit = parseFloat((currentAdvanceBalance - numUseAdvance).toFixed(2));
      await StockistAdvanceTransaction.create({
        stockist_id,
        voucher_id: voucher.id,
        transaction_date: voucher.voucher_date,
        type: 'debit',
        amount: numUseAdvance,
        balance_after: remainingAdvanceAfterDebit,
        description: `Advance adjusted against Voucher ${voucherNumber} towards invoice allocations`,
        created_by: req.user?.id || null
      }, { transaction: dbTransaction });
    }

    // 4. Handle Advance Credit (If excess payment generated advance)
    if (advanceAmountGenerated > 0) {
      // Re-calculate updated running advance balance
      const baseAdvance = numUseAdvance > 0
        ? parseFloat((currentAdvanceBalance - numUseAdvance).toFixed(2))
        : await calculateStockistAdvanceBalance(StockistAdvanceTransaction, stockist_id, dbTransaction);

      const newAdvanceBalance = parseFloat((baseAdvance + advanceAmountGenerated).toFixed(2));

      await StockistAdvanceTransaction.create({
        stockist_id,
        voucher_id: voucher.id,
        transaction_date: voucher.voucher_date,
        type: 'credit',
        amount: advanceAmountGenerated,
        balance_after: newAdvanceBalance,
        description: `Advance/Credit balance generated from excess payment on Voucher ${voucherNumber}`,
        created_by: req.user?.id || null
      }, { transaction: dbTransaction });
    }

    // 5. Update Bank Balance if paid through Bank
    if (bankRecord && numAmount > 0) {
      await bankRecord.increment('current_balance', {
        by: numAmount,
        transaction: dbTransaction
      });
    }

    // Commit all database operations atomically
    await dbTransaction.commit();

    // Fetch complete created voucher for return
    const createdVoucherWithDetails = await Voucher.findByPk(voucher.id, {
      include: [
        {
          model: Stockist,
          as: 'stockist',
          attributes: ['id', 'firm_name', 'contact_person', 'mobile_number', 'gst_number']
        },
        {
          model: Bank,
          as: 'bank',
          attributes: ['id', 'bank_name', 'account_name', 'account_number', 'current_balance']
        },
        {
          model: VoucherPaymentAllocation,
          as: 'allocations',
          include: [
            {
              model: InvoiceTracking,
              as: 'invoice',
              required: false,
              attributes: ['id', 'invoice_number', 'invoice_date', 'amount']
            },
            ...(models.PartyOpeningBalance ? [{
              model: models.PartyOpeningBalance,
              as: 'openingBalance',
              required: false,
              attributes: ['id', 'amount', 'direction']
            }] : [])
          ]
        }
      ]
    });

    return res.status(201).json({
      success: true,
      message: `Voucher ${voucherNumber} created successfully`,
      data: createdVoucherWithDetails
    });
  } catch (error) {
    await dbTransaction.rollback();
    console.error('Error creating payment voucher:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to create payment voucher',
      error: error.message
    });
  }
};

// 4. Get all Vouchers (with filtering, search, pagination & summary statistics)
exports.getVouchers = async (req, res) => {
  try {
    const { models, sequelize } = getModels(req);
    await ensureVoucherTables(sequelize);
    const { Voucher, Stockist, Bank, User, VoucherPaymentAllocation, InvoiceTracking } = models;
    const {
      page = 1,
      limit = 10,
      stockist_id,
      payment_mode,
      bank_id,
      startDate,
      endDate,
      search
    } = req.query;

    const where = {};

    if (stockist_id) where.stockist_id = stockist_id;
    if (payment_mode && payment_mode !== 'all') where.payment_mode = payment_mode;
    if (bank_id && bank_id !== 'all') where.bank_id = bank_id;

    if (startDate && endDate) {
      where.voucher_date = { [Op.between]: [startDate, endDate] };
    } else if (startDate) {
      where.voucher_date = { [Op.gte]: startDate };
    } else if (endDate) {
      where.voucher_date = { [Op.lte]: endDate };
    }

    if (search && search.trim()) {
      const q = `%${search.trim()}%`;
      const searchOp = Op.iLike || Op.like;
      where[Op.or] = [
        { voucher_number: { [searchOp]: q } },
        { party_name: { [searchOp]: q } },
        { reference_number: { [searchOp]: q } },
        { remarks: { [searchOp]: q } }
      ];
    }

    const parsedPage = Math.max(1, parseInt(page) || 1);
    const parsedLimit = Math.max(1, parseInt(limit) || 10);
    const offset = (parsedPage - 1) * parsedLimit;

    const { count, rows } = await Voucher.findAndCountAll({
      where,
      include: [
        {
          model: Stockist,
          as: 'stockist',
          attributes: ['id', 'firm_name', 'contact_person', 'mobile_number', 'gst_number']
        },
        {
          model: Bank,
          as: 'bank',
          attributes: ['id', 'bank_name', 'account_name', 'account_number']
        },
        {
          model: User,
          as: 'creator',
          attributes: ['id', 'name', 'email']
        },
        {
          model: VoucherPaymentAllocation,
          as: 'allocations',
          include: [
            {
              model: InvoiceTracking,
              as: 'invoice',
              required: false,
              attributes: ['id', 'invoice_number', 'invoice_date', 'amount']
            },
            ...(models.PartyOpeningBalance ? [{
              model: models.PartyOpeningBalance,
              as: 'openingBalance',
              required: false,
              attributes: ['id', 'amount', 'direction']
            }] : [])
          ]
        }
      ],
      order: [['voucher_date', 'DESC'], ['created_at', 'DESC']],
      limit: parsedLimit,
      offset,
      distinct: true
    });

    // Summary statistics for vouchers matching filter
    const totalAmount = await Voucher.sum('amount', { where }) || 0;
    const totalAllocated = await Voucher.sum('allocated_amount', { where }) || 0;
    const totalAdvance = await Voucher.sum('advance_amount', { where }) || 0;

    return res.json({
      success: true,
      data: rows,
      pagination: {
        total: count,
        page: parsedPage,
        limit: parsedLimit,
        totalPages: Math.ceil(count / parsedLimit)
      },
      summary: {
        total_amount: parseFloat(totalAmount.toFixed(2)),
        total_allocated: parseFloat(totalAllocated.toFixed(2)),
        total_advance: parseFloat(totalAdvance.toFixed(2))
      }
    });
  } catch (error) {
    console.error('Error fetching vouchers:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to fetch vouchers',
      error: error.message
    });
  }
};

// 5. Get Voucher by ID (Full detail view)
exports.getVoucherById = async (req, res) => {
  try {
    const { models, sequelize } = getModels(req);
    await ensureVoucherTables(sequelize);
    const {
      Voucher,
      Stockist,
      Bank,
      User,
      VoucherPaymentAllocation,
      InvoiceTracking,
      StockistAdvanceTransaction
    } = models;

    const voucher = await Voucher.findByPk(req.params.id, {
      include: [
        {
          model: Stockist,
          as: 'stockist',
          attributes: ['id', 'firm_name', 'contact_person', 'mobile_number', 'email_address', 'registered_office_address', 'gst_number', 'pan_number']
        },
        {
          model: Bank,
          as: 'bank',
          attributes: ['id', 'bank_name', 'account_name', 'account_number', 'ifsc_code', 'branch_name', 'current_balance']
        },
        {
          model: User,
          as: 'creator',
          attributes: ['id', 'name', 'email']
        },
        {
          model: VoucherPaymentAllocation,
          as: 'allocations',
          include: [
            {
              model: InvoiceTracking,
              as: 'invoice',
              required: false,
              attributes: ['id', 'invoice_number', 'invoice_date', 'amount', 'taxable_amount', 'discount_amount', 'status']
            },
            ...(models.PartyOpeningBalance ? [{
              model: models.PartyOpeningBalance,
              as: 'openingBalance',
              required: false,
              attributes: ['id', 'amount', 'direction']
            }] : [])
          ]
        },
        {
          model: StockistAdvanceTransaction,
          as: 'advanceTransactions',
          attributes: ['id', 'type', 'amount', 'balance_after', 'description', 'created_at']
        }
      ]
    });

    if (!voucher) {
      return res.status(404).json({
        success: false,
        message: 'Voucher not found'
      });
    }

    return res.json({
      success: true,
      data: voucher
    });
  } catch (error) {
    console.error('Error fetching voucher by ID:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to retrieve voucher details',
      error: error.message
    });
  }
};

// 6. Delete Voucher (Revert allocations and advance)
exports.deleteVoucher = async (req, res) => {
  const { models, sequelize } = getModels(req);
  await ensureVoucherTables(sequelize);
  const {
    Voucher,
    VoucherPaymentAllocation,
    StockistAdvanceTransaction,
    Bank
  } = models;

  const dbTransaction = await sequelize.transaction();

  try {
    const { id } = req.params;
    const voucher = await Voucher.findByPk(id, { transaction: dbTransaction });
    if (!voucher) {
      await dbTransaction.rollback();
      return res.status(404).json({ success: false, message: 'Voucher not found' });
    }

    // Revert bank balance if bank was credited
    if (voucher.bank_id && parseFloat(voucher.amount || 0) > 0 && Bank) {
      try {
        const bank = await Bank.findByPk(voucher.bank_id, { transaction: dbTransaction });
        if (bank) {
          const currentBal = parseFloat(bank.current_balance || 0);
          const newBal = Math.max(0, currentBal - parseFloat(voucher.amount));
          await bank.update({ current_balance: newBal }, { transaction: dbTransaction });
        }
      } catch (bankErr) {
        console.warn('Bank balance revert warning:', bankErr.message);
      }
    }

    // Delete payment allocations
    if (VoucherPaymentAllocation) {
      await VoucherPaymentAllocation.destroy({
        where: { voucher_id: id },
        transaction: dbTransaction
      });
    }

    // Delete advance transactions linked to this voucher
    if (StockistAdvanceTransaction) {
      await StockistAdvanceTransaction.destroy({
        where: { voucher_id: id },
        transaction: dbTransaction
      });
    }

    // Delete the voucher record
    await voucher.destroy({ transaction: dbTransaction });

    await dbTransaction.commit();

    return res.json({
      success: true,
      message: `Voucher ${voucher.voucher_number} deleted successfully`
    });
  } catch (error) {
    await dbTransaction.rollback();
    console.error('Error deleting voucher:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to delete voucher',
      error: error.message
    });
  }
};


exports.cancelVoucher = async (req, res) => {
  const { models, sequelize } = getModels(req);
  await ensureVoucherTables(sequelize);
  const {
    Voucher,
    VoucherPaymentAllocation,
    StockistAdvanceTransaction,
    Bank
  } = models;

  const dbTransaction = await sequelize.transaction();

  try {
    const { id } = req.params;
    const { cancellation_reason } = req.body;

    const voucher = await Voucher.findByPk(id, { transaction: dbTransaction });
    if (!voucher) {
      await dbTransaction.rollback();
      return res.status(404).json({ success: false, message: 'Voucher not found' });
    }

    if (voucher.status === 'cancelled') {
      await dbTransaction.rollback();
      return res.status(400).json({ success: false, message: 'Voucher is already cancelled' });
    }

    // Revert bank balance if bank was credited
    if (voucher.bank_id && parseFloat(voucher.amount || 0) > 0 && Bank) {
      try {
        const bank = await Bank.findByPk(voucher.bank_id, { transaction: dbTransaction });
        if (bank) {
          const currentBal = parseFloat(bank.current_balance || 0);
          const newBal = Math.max(0, currentBal - parseFloat(voucher.amount));
          await bank.update({ current_balance: newBal }, { transaction: dbTransaction });
        }
      } catch (bankErr) {
        console.warn('Bank balance revert warning:', bankErr.message);
      }
    }

    // Delete payment allocations so invoices/opening balance are unpaid again
    if (VoucherPaymentAllocation) {
      await VoucherPaymentAllocation.destroy({
        where: { voucher_id: id },
        transaction: dbTransaction
      });
    }

    // Delete advance transactions linked to this voucher
    if (StockistAdvanceTransaction) {
      await StockistAdvanceTransaction.destroy({
        where: { voucher_id: id },
        transaction: dbTransaction
      });
    }

    await voucher.update({
      status: 'cancelled',
      cancellation_reason: cancellation_reason || 'Cancelled by user',
      cancelled_at: new Date(),
      cancelled_by: req.user?.id || null,
      allocated_amount: 0,
      advance_amount: 0
    }, { transaction: dbTransaction });

    await dbTransaction.commit();

    return res.json({
      success: true,
      message: `Voucher ${voucher.voucher_number} cancelled successfully`
    });
  } catch (error) {
    await dbTransaction.rollback();
    console.error('Error cancelling voucher:', error);
    return res.status(500).json({
      success: false,
      message: 'Failed to cancel voucher',
      error: error.message
    });
  }
};

