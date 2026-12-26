// src/ledger/ledgerController.js
const { Op } = require('sequelize');

const getModels = (req) => {
  let models = req.db || req.app?.get('models');
  if (!models && req.tenantDb?.models) {
    models = req.tenantDb.models;
  }
  const sequelize = req.tenantSequelize || req.tenantDb || req.app?.get('sequelize');

  if (!models) models = {};

  if (!models.PartyOpeningBalance && sequelize) {
    models.PartyOpeningBalance = require('../partyOpeningBalance/PartyOpeningBalance')(sequelize);
    models.Stockist = require('../stockist/Stockist')(sequelize);
    models.FinancialYear = require('../financialYear/FinancialYear')(sequelize);
    models.InvoiceTracking = require('../invoiceTracking/InvoiceTracking')(sequelize);
    models.Voucher = require('../voucher/Voucher')(sequelize);
    models.Bank = require('../bankMaster/Bank')(sequelize);
  }
  if (sequelize && !models.VoucherPaymentAllocation) {
    try {
      models.VoucherPaymentAllocation = require('../voucher/VoucherPaymentAllocation')(sequelize);
    } catch {
      // Optional table for legacy tenants
    }
  }
  if (sequelize && !models.HeadOffice) {
    try {
      models.HeadOffice = require('../headoffice/HeadOffice')(sequelize);
    } catch {
      // Optional model
    }
  }

  return { models, sequelize };
};

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[1-5][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;

const resolveFinancialYear = async (FinancialYear, fyInput) => {
  if (!FinancialYear) return null;
  if (fyInput && UUID_REGEX.test(fyInput)) {
    const found = await FinancialYear.findByPk(fyInput);
    if (found) return found;
  }
  
  if (fyInput) {
    let nameMatch = String(fyInput).match(/(\d{4}-\d{2,4})/);
    let searchName = nameMatch ? nameMatch[1] : String(fyInput);
    if (searchName && searchName.length === 9) {
      searchName = searchName.slice(0, 4) + '-' + searchName.slice(7);
    }
    const fyByName = await FinancialYear.findOne({ where: { name: searchName } });
    if (fyByName) return fyByName;
  }
  
  let fy = await FinancialYear.findOne({ where: { is_active: true } });
  if (!fy) {
    fy = await FinancialYear.findOne({ order: [['start_date', 'DESC']] });
  }
  return fy;
};

// 1. Get Party / Customer Account Ledger Statement with Running Balance
exports.getPartyLedger = async (req, res) => {
  try {
    const { models, sequelize } = getModels(req);
    const { PartyOpeningBalance, Stockist, FinancialYear, InvoiceTracking, Voucher, Bank } = models;
    const { stockistId } = req.params;
    const { financial_year_id, start_date, end_date } = req.query;

    if (!stockistId) {
      return res.status(400).json({ success: false, message: 'Stockist ID is required' });
    }

    const stockist = await Stockist.findByPk(stockistId);
    if (!stockist) {
      return res.status(404).json({ success: false, message: 'Stockist not found' });
    }

    // Resolve FY safely
    const fy = await resolveFinancialYear(FinancialYear, financial_year_id);

    const queryStartDate = start_date || fy?.start_date || '2026-04-01';
    const queryEndDate = end_date || fy?.end_date || '2027-03-31';

    // 1. Get Party Opening Balance for this FY
    let openingBalanceRecord = null;
    if (fy && PartyOpeningBalance) {
      openingBalanceRecord = await PartyOpeningBalance.findOne({
        where: {
          stockist_id: stockistId,
          financial_year_id: fy.id
        }
      });
    }

    const openingAmt = parseFloat(openingBalanceRecord?.amount || 0);
    const openingDir = openingBalanceRecord?.direction || 'Dr';
    const openingSource = openingBalanceRecord?.source || 'MANUAL';

    // 2. Fetch Invoices for this party within date range
    const cleanFirmName = (stockist.firm_name || '').trim();
    const invoiceWhere = {
      [Op.and]: [
        {
          [Op.or]: [
            { stockist_id: stockistId },
            ...(cleanFirmName ? [{ party_name: cleanFirmName }] : [])
          ]
        },
        { invoice_date: { [Op.between]: [queryStartDate, queryEndDate] } },
        {
          [Op.or]: [
            { status: { [Op.ne]: 'cancelled' } },
            { status: null }
          ]
        }
      ]
    };

    const invoices = await InvoiceTracking.findAll({
      where: invoiceWhere,
      order: [['invoice_date', 'ASC'], ['created_at', 'ASC']]
    });

    // 3. Fetch Vouchers for this party within date range
    const voucherWhere = {
      [Op.and]: [
        {
          [Op.or]: [
            { stockist_id: stockistId },
            ...(cleanFirmName ? [{ party_name: cleanFirmName }] : [])
          ]
        },
        { voucher_date: { [Op.between]: [queryStartDate, queryEndDate] } },
        { status: { [Op.ne]: 'cancelled' } }
      ]
    };

    const vouchers = await Voucher.findAll({
      where: voucherWhere,
      include: [
        {
          model: Bank,
          as: 'bank',
          attributes: ['bank_name', 'account_number']
        }
      ],
      order: [['voucher_date', 'ASC'], ['created_at', 'ASC']]
    });

    // 4. Combine and Sort Chronologically
    const rawEvents = [];

    invoices.forEach((inv) => {
      const amt = parseFloat(inv.amount || 0);
      rawEvents.push({
        id: `inv-${inv.id}`,
        rawDate: inv.invoice_date,
        date: inv.invoice_date,
        voucher_no: inv.invoice_number,
        type: 'Sale Invoice',
        particulars: `Sale Bill No. ${inv.invoice_number}`,
        debit: amt,
        credit: 0.00,
        notes: inv.remarks || null,
        created_at: inv.created_at
      });
    });

    vouchers.forEach((vch) => {
      const amt = parseFloat(vch.amount || 0);
      let particulars = vch.payment_mode || 'Payment Received';
      if (vch.bank?.bank_name) {
        particulars = `${vch.bank.bank_name}${vch.reference_number ? ` - Ref: ${vch.reference_number}` : ''}`;
      } else if (vch.reference_number) {
        particulars = `${vch.payment_mode} - Ref: ${vch.reference_number}`;
      }

      rawEvents.push({
        id: `vch-${vch.id}`,
        rawDate: vch.voucher_date,
        date: vch.voucher_date,
        voucher_no: vch.voucher_number,
        type: 'Receipt Voucher',
        particulars,
        debit: 0.00,
        credit: amt,
        notes: vch.remarks || null,
        created_at: vch.created_at
      });
    });

    // Sort by date ASC, then created_at ASC
    rawEvents.sort((a, b) => {
      if (a.rawDate !== b.rawDate) {
        return new Date(a.rawDate) - new Date(b.rawDate);
      }
      return new Date(a.created_at) - new Date(b.created_at);
    });

    // 5. Calculate Continuous Running Balance
    let currentSignedBalance = (openingDir === 'Cr') ? -openingAmt : openingAmt;
    let totalDebitSum = (openingDir === 'Dr') ? openingAmt : 0;
    let totalCreditSum = (openingDir === 'Cr') ? openingAmt : 0;

    const transactions = rawEvents.map((ev) => {
      currentSignedBalance = currentSignedBalance + ev.debit - ev.credit;
      totalDebitSum += ev.debit;
      totalCreditSum += ev.credit;

      const dir = currentSignedBalance >= 0 ? 'Dr' : 'Cr';
      const absRunning = Math.abs(parseFloat(currentSignedBalance.toFixed(2)));

      return {
        ...ev,
        running_balance: absRunning,
        direction: dir
      };
    });

    const closingSigned = currentSignedBalance;
    const closingAmt = Math.abs(parseFloat(closingSigned.toFixed(2)));
    const closingDir = closingSigned >= 0 ? 'Dr' : 'Cr';

    return res.json({
      success: true,
      party: {
        id: stockist.id,
        firm_name: stockist.firm_name,
        contact_person: stockist.contact_person,
        mobile_number: stockist.mobile_number,
        gst_number: stockist.gst_number || null,
        registered_office_address: stockist.registered_office_address || null,
        category: 'SUNDRY DEBTORS'
      },
      financial_year: fy ? { id: fy.id, name: fy.name, display: `F.Y. ${fy.name}` } : null,
      period: {
        from: queryStartDate,
        to: queryEndDate
      },
      opening_balance: {
        amount: openingAmt,
        direction: openingDir,
        source: openingSource
      },
      transactions,
      summary: {
        opening_balance: openingAmt,
        opening_direction: openingDir,
        total_debit: parseFloat(totalDebitSum.toFixed(2)),
        total_credit: parseFloat(totalCreditSum.toFixed(2)),
        closing_balance: closingAmt,
        closing_direction: closingDir,
        transaction_count: transactions.length
      }
    });
  } catch (error) {
    console.error('Error generating party ledger:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};

// 2. Get All-Stockist Collection Outstanding & Ageing Summary (0-7, 8-30, 30+ days)
// Note: invoice_tracking has no due_date/credit_days yet, so ageing is computed from invoice_date.
exports.getOutstandingSummary = async (req, res) => {
  try {
    const { models } = getModels(req);
    const {
      PartyOpeningBalance,
      Stockist,
      FinancialYear,
      InvoiceTracking,
      Voucher,
      VoucherPaymentAllocation,
      HeadOffice
    } = models;

    const { financial_year_id, include_zero } = req.query;
    const includeZero = include_zero === 'true';

    const fy = await resolveFinancialYear(FinancialYear, financial_year_id);

    const nowIstStr = new Intl.DateTimeFormat('en-CA', {
      timeZone: 'Asia/Kolkata',
      year: 'numeric',
      month: '2-digit',
      day: '2-digit'
    }).format(new Date());
    const asOfDateMs = Date.parse(`${nowIstStr}T00:00:00Z`);

    const queryStartDate = fy?.start_date || '2026-04-01';
    const queryEndDate = fy?.end_date || '2027-03-31';

    const daysSince = (dateStr) => {
      if (!dateStr) return 0;
      const normalized = String(dateStr).slice(0, 10);
      const ms = Date.parse(`${normalized}T00:00:00Z`);
      if (Number.isNaN(ms)) return 0;
      return Math.max(0, Math.floor((asOfDateMs - ms) / 86400000));
    };

    const getInvoiceTotal = (inv) => {
      let invTotal = parseFloat(inv.amount || 0);
      if (invTotal <= 0 && inv.taxable_amount) {
        const taxable = parseFloat(inv.taxable_amount || 0);
        const discount = parseFloat(inv.discount_amount || 0);
        const gstPct = parseFloat(inv.gst_percent || 5);
        const taxableAfterDiscount = Math.max(0, taxable - discount);
        invTotal = parseFloat((taxableAfterDiscount + (taxableAfterDiscount * gstPct) / 100).toFixed(2));
      }
      return invTotal;
    };

    const [stockists, headOffices, openingBalances, invoices, vouchers] = await Promise.all([
      Stockist.findAll({
        attributes: ['id', 'firm_name', 'contact_person', 'mobile_number', 'head_office_id'],
        raw: true
      }),
      HeadOffice
        ? HeadOffice.findAll({ attributes: ['id', 'name'], raw: true }).catch(() => [])
        : Promise.resolve([]),
      fy && PartyOpeningBalance
        ? PartyOpeningBalance.findAll({
            where: { financial_year_id: fy.id },
            attributes: ['stockist_id', 'amount', 'direction'],
            raw: true
          }).catch(() => [])
        : Promise.resolve([]),
      InvoiceTracking.findAll({
        where: {
          [Op.and]: [
            { invoice_date: { [Op.between]: [queryStartDate, queryEndDate] } },
            { [Op.or]: [{ status: { [Op.ne]: 'cancelled' } }, { status: null }] }
          ]
        },
        attributes: ['id', 'stockist_id', 'party_name', 'invoice_date', 'amount', 'taxable_amount', 'discount_amount', 'gst_percent'],
        order: [['invoice_date', 'ASC'], ['created_at', 'ASC']],
        raw: true
      }),
      Voucher.findAll({
        where: {
          [Op.and]: [
            { voucher_date: { [Op.between]: [queryStartDate, queryEndDate] } },
            { status: { [Op.ne]: 'cancelled' } }
          ]
        },
        attributes: ['id', 'stockist_id', 'party_name', 'voucher_date', 'amount'],
        raw: true
      })
    ]);

    // Map active voucher IDs so allocations tied to cancelled vouchers are excluded
    const activeVoucherIds = new Set(vouchers.map((v) => String(v.id)));
    const allocatedByInvoice = {};
    const allocatedByVoucher = {};

    if (VoucherPaymentAllocation && vouchers.length > 0 && invoices.length > 0) {
      try {
        const invoiceIds = invoices.map((i) => i.id);
        const allocRows = await VoucherPaymentAllocation.findAll({
          where: { invoice_id: { [Op.in]: invoiceIds } },
          attributes: ['voucher_id', 'invoice_id', 'allocated_amount'],
          raw: true
        });
        allocRows.forEach((a) => {
          if (a.voucher_id && !activeVoucherIds.has(String(a.voucher_id))) return;
          const amt = parseFloat(a.allocated_amount || 0);
          if (amt <= 0) return;
          if (a.invoice_id) {
            const key = String(a.invoice_id);
            allocatedByInvoice[key] = (allocatedByInvoice[key] || 0) + amt;
          }
          if (a.voucher_id) {
            const vkey = String(a.voucher_id);
            allocatedByVoucher[vkey] = (allocatedByVoucher[vkey] || 0) + amt;
          }
        });
      } catch (allocErr) {
        console.warn('Could not load voucher allocations for outstanding summary:', allocErr.message);
      }
    }

    const hoNameById = {};
    headOffices.forEach((ho) => {
      hoNameById[String(ho.id)] = ho.name;
    });

    // Map firm_name (lowercase trimmed) -> stockist_id for legacy records linked only by party_name
    const stockistById = {};
    const stockistIdByName = {};
    stockists.forEach((s) => {
      const sid = String(s.id);
      stockistById[sid] = s;
      const cleanName = String(s.firm_name || '').trim().toLowerCase();
      if (cleanName) stockistIdByName[cleanName] = sid;
    });

    const resolveStockistId = (row) => {
      if (row.stockist_id && stockistById[String(row.stockist_id)]) {
        return String(row.stockist_id);
      }
      const cleanName = String(row.party_name || '').trim().toLowerCase();
      return cleanName && stockistIdByName[cleanName] ? stockistIdByName[cleanName] : null;
    };

    const obByStockist = {};
    openingBalances.forEach((ob) => {
      const sid = String(ob.stockist_id);
      const amt = parseFloat(ob.amount || 0);
      obByStockist[sid] = (obByStockist[sid] || 0) + (ob.direction === 'Cr' ? -amt : amt);
    });

    const invoicesByStockist = {};
    invoices.forEach((inv) => {
      const sid = resolveStockistId(inv);
      if (!sid) return;
      if (!invoicesByStockist[sid]) invoicesByStockist[sid] = [];
      invoicesByStockist[sid].push(inv);
    });

    const vouchersByStockist = {};
    vouchers.forEach((vch) => {
      const sid = resolveStockistId(vch);
      if (!sid) return;
      if (!vouchersByStockist[sid]) vouchersByStockist[sid] = [];
      vouchersByStockist[sid].push(vch);
    });

    const summary = {
      total_outstanding: 0,
      total_advance_credit: 0,
      stockists_with_due: 0,
      total_stockists: stockists.length,
      total_billed: 0,
      total_collected: 0,
      total_opening_dr: 0,
      bucket_0_7: 0,
      bucket_8_30: 0,
      bucket_30_plus: 0,
      bucket_31_60: 0,
      bucket_61_90: 0,
      bucket_90_plus: 0
    };

    const parties = [];

    stockists.forEach((s) => {
      const sid = String(s.id);
      const signedOpening = obByStockist[sid] || 0;
      const partyInvoices = invoicesByStockist[sid] || [];
      const partyVouchers = vouchersByStockist[sid] || [];

      let totalBilled = 0;
      let totalCollected = 0;
      let unallocatedCredit = signedOpening < 0 ? Math.abs(signedOpening) : 0;

      // Build FIFO debit queue: opening Dr (dated FY start) + invoice-level unpaid balances
      const fifoDebits = [];
      if (signedOpening > 0) {
        fifoDebits.push({ date: queryStartDate, remaining: signedOpening, isOpening: true });
      }

      partyInvoices.forEach((inv) => {
        const total = getInvoiceTotal(inv);
        totalBilled += total;
        const allocated = allocatedByInvoice[String(inv.id)] || 0;
        const afterAlloc = Math.max(0, total - allocated);
        if (afterAlloc > 0.009) {
          fifoDebits.push({ date: inv.invoice_date, remaining: afterAlloc, isOpening: false });
        }
      });

      partyVouchers.forEach((vch) => {
        const amt = parseFloat(vch.amount || 0);
        totalCollected += amt;
        const used = allocatedByVoucher[String(vch.id)] || 0;
        const leftover = Math.max(0, amt - used);
        unallocatedCredit += leftover;
      });

      // Exact ledger closing balance (signedOpening + billed - collected)
      const closingSigned = signedOpening + totalBilled - totalCollected;
      const outstanding = closingSigned > 0.009 ? parseFloat(closingSigned.toFixed(2)) : 0;

      if (closingSigned < -0.009) {
        summary.total_advance_credit += Math.abs(closingSigned);
      }

      summary.total_billed += totalBilled;
      summary.total_collected += totalCollected;
      if (signedOpening > 0) summary.total_opening_dr += signedOpening;

      // Apply unallocated credits FIFO against oldest debits to calculate invoice ageing buckets
      let b0to7 = 0;
      let b8to30 = 0;
      let b30Plus = 0;
      let b31to60 = 0;
      let b61to90 = 0;
      let b90Plus = 0;
      let unpaidInvoiceCount = 0;
      let oldestUnpaidDate = null;
      let oldestAgeDays = 0;

      if (outstanding > 0) {
        let creditLeft = unallocatedCredit;
        fifoDebits.forEach((entry) => {
          if (creditLeft > 0) {
            const deduct = Math.min(entry.remaining, creditLeft);
            entry.remaining -= deduct;
            creditLeft -= deduct;
          }
          if (entry.remaining <= 0.009) return;

          if (!entry.isOpening) unpaidInvoiceCount += 1;
          const age = daysSince(entry.date);
          if (!oldestUnpaidDate || String(entry.date) < String(oldestUnpaidDate)) {
            oldestUnpaidDate = entry.date;
            oldestAgeDays = age;
          }

          if (age <= 7) {
            b0to7 += entry.remaining;
          } else if (age <= 30) {
            b8to30 += entry.remaining;
          } else {
            b30Plus += entry.remaining;
            if (age <= 60) b31to60 += entry.remaining;
            else if (age <= 90) b61to90 += entry.remaining;
            else b90Plus += entry.remaining;
          }
        });

        summary.stockists_with_due += 1;
        summary.total_outstanding += outstanding;
        summary.bucket_0_7 += b0to7;
        summary.bucket_8_30 += b8to30;
        summary.bucket_30_plus += b30Plus;
        summary.bucket_31_60 += b31to60;
        summary.bucket_61_90 += b61to90;
        summary.bucket_90_plus += b90Plus;
      }

      if (includeZero || outstanding > 0) {
        parties.push({
          stockist_id: sid,
          firm_name: s.firm_name || 'Unnamed Stockist',
          contact_person: s.contact_person || null,
          mobile_number: s.mobile_number || null,
          head_office_id: s.head_office_id || null,
          head_office_name: s.head_office_id ? hoNameById[String(s.head_office_id)] || null : null,
          opening_balance: parseFloat(signedOpening.toFixed(2)),
          total_billed: parseFloat(totalBilled.toFixed(2)),
          total_collected: parseFloat(totalCollected.toFixed(2)),
          outstanding,
          unpaid_invoice_count: unpaidInvoiceCount,
          oldest_unpaid_date: oldestUnpaidDate,
          oldest_age_days: oldestAgeDays,
          bucket_0_7: parseFloat(b0to7.toFixed(2)),
          bucket_8_30: parseFloat(b8to30.toFixed(2)),
          bucket_30_plus: parseFloat(b30Plus.toFixed(2)),
          bucket_31_60: parseFloat(b31to60.toFixed(2)),
          bucket_61_90: parseFloat(b61to90.toFixed(2)),
          bucket_90_plus: parseFloat(b90Plus.toFixed(2))
        });
      }
    });

    // Round summary totals
    Object.keys(summary).forEach((k) => {
      if (typeof summary[k] === 'number' && !['stockists_with_due', 'total_stockists'].includes(k)) {
        summary[k] = parseFloat(summary[k].toFixed(2));
      }
    });

    // Sort highest outstanding first (then oldest due date)
    parties.sort((a, b) => {
      if (b.outstanding !== a.outstanding) return b.outstanding - a.outstanding;
      return b.oldest_age_days - a.oldest_age_days;
    });

    return res.json({
      success: true,
      financial_year: fy
        ? { id: fy.id, name: fy.name, display: `F.Y. ${fy.name}`, start_date: fy.start_date, end_date: fy.end_date }
        : null,
      as_of_date: nowIstStr,
      ageing_basis: 'invoice_date',
      summary,
      parties
    });
  } catch (error) {
    console.error('Error generating outstanding summary:', error);
    return res.status(500).json({ success: false, message: error.message });
  }
};
