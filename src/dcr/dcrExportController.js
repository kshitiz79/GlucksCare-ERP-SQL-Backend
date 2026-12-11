const ExcelJS = require('exceljs');
const { Op } = require('sequelize');

/**
 * GET /api/dcr/export-excel
 * Generate and stream an Excel workbook from user-wise visits data
 */
const exportDcrToExcel = async (req, res) => {
  try {
    const models = req.app.get('models');
    const sequelize = req.app.get('sequelize');

    if (!models) {
      return res.status(500).json({
        success: false,
        message: 'Database models not initialized'
      });
    }

    const { DoctorVisit, ChemistVisit, StockistVisit, User, HeadOffice, State } = models;

    const { date, startDate, endDate, state_id, head_office_id } = req.query;
    const checkDate = date || startDate || new Date().toISOString().substring(0, 10);
    const rangeEnd = endDate || checkDate;

    const isExcludedRole = (roleStr) => {
      if (!roleStr || typeof roleStr !== 'string') return false;
      const normalized = roleStr.trim().toLowerCase();
      return ['super admin', 'admin', 'super_admin', 'superadmin', 'opps team', 'opps_team', 'accounts', 'logistics'].includes(normalized);
    };

    // Build user list
    let usersWhere = { is_active: true };
    if (state_id) usersWhere.state_id = state_id;

    let userIds;
    if (head_office_id) {
      const hoUsers = await sequelize.query(
        `SELECT DISTINCT u.id FROM users u
         LEFT JOIN user_head_offices uho ON u.id = uho.user_id
         WHERE u.is_active = true
           AND (u.head_office_id = :hoId OR uho.head_office_id = :hoId)
           ${state_id ? 'AND u.state_id = :stateId' : ''}`,
        {
          replacements: {
            hoId: head_office_id,
            ...(state_id ? { stateId: state_id } : {})
          },
          type: sequelize.QueryTypes.SELECT
        }
      );
      userIds = hoUsers.map(u => u.id);
    } else {
      const allUsers = await User.findAll({ where: usersWhere, attributes: ['id'] });
      userIds = allUsers.map(u => u.id);
    }

    // Load user details
    const usersData = await User.findAll({
      where: { id: userIds },
      attributes: ['id', 'name', 'employee_code', 'role', 'head_office_id', 'state_id'],
      include: [
        {
          model: HeadOffice,
          as: 'headOffices',
          attributes: ['name'],
          through: { attributes: [] },
          required: false
        },
        ...(State ? [{ model: State, as: 'State', attributes: ['name'], required: false }] : [])
      ]
    });

    const usersMap = new Map();
    usersData.forEach(u => {
      const uJson = u.toJSON();
      if (!isExcludedRole(uJson.role)) {
        usersMap.set(uJson.id, uJson);
      }
    });

    const dateWhere = {
      date: { [Op.between]: [checkDate, rangeEnd] },
      user_id: { [Op.in]: Array.from(usersMap.keys()) }
    };

    // Fetch all visits
    const [doctorVisits, chemistVisits, stockistVisits] = await Promise.all([
      DoctorVisit.findAll({
        where: dateWhere,
        attributes: ['id', 'user_id', 'date', 'confirmed', 'visit_confirmed', 'visit_duration', 'created_at']
      }),
      ChemistVisit.findAll({
        where: dateWhere,
        attributes: ['id', 'user_id', 'date', 'confirmed', 'visit_confirmed', 'visit_duration', 'created_at']
      }),
      StockistVisit.findAll({
        where: dateWhere,
        attributes: ['id', 'user_id', 'date', 'confirmed', 'visit_confirmed', 'visit_duration', 'created_at']
      })
    ]);

    // Aggregate stats per user
    const statsMap = new Map();

    const initStats = () => ({
      doctorConfirmed: 0,
      chemistConfirmed: 0,
      stockistConfirmed: 0,
      doctorScheduled: 0,
      chemistScheduled: 0,
      stockistScheduled: 0,
      totalConfirmed: 0,
      status: 'No Activity'
    });

    const addVisit = (visit, type) => {
      let entry = statsMap.get(visit.user_id);
      if (!entry) {
        entry = initStats();
        statsMap.set(visit.user_id, entry);
      }

      const isConfirmed = Boolean(visit.confirmed || visit.visit_confirmed);

      if (type === 'doctor') {
        isConfirmed ? entry.doctorConfirmed++ : entry.doctorScheduled++;
      } else if (type === 'chemist') {
        isConfirmed ? entry.chemistConfirmed++ : entry.chemistScheduled++;
      } else if (type === 'stockist') {
        isConfirmed ? entry.stockistConfirmed++ : entry.stockistScheduled++;
      }

      if (isConfirmed) {
        entry.totalConfirmed++;
        entry.status = 'Working';
      } else if (entry.status === 'No Activity') {
        entry.status = 'Scheduled';
      }
    };

    doctorVisits.forEach(v => addVisit(v, 'doctor'));
    chemistVisits.forEach(v => addVisit(v, 'chemist'));
    stockistVisits.forEach(v => addVisit(v, 'stockist'));

    // Load user managers for ASM/RSM names
    let managersMap = {};
    if (models.UserManager) {
      try {
        const managerRecords = await models.UserManager.findAll({
          where: { user_id: Array.from(usersMap.keys()) },
          include: [
            {
              model: User,
              as: 'userManagerManager',
              attributes: ['id', 'name', 'role']
            }
          ]
        });
        managerRecords.forEach(mr => {
          if (!managersMap[mr.user_id]) {
            managersMap[mr.user_id] = { asm: '—', rsm: '—' };
          }
          if (mr.userManagerManager) {
            const role = (mr.userManagerManager.role || '').toLowerCase();
            if (role.includes('asm') || role.includes('area')) {
              managersMap[mr.user_id].asm = mr.userManagerManager.name;
            } else if (role.includes('rsm') || role.includes('regional')) {
              managersMap[mr.user_id].rsm = mr.userManagerManager.name;
            }
          }
        });
      } catch (e) {
        console.warn('Manager lookup warning in export:', e.message);
      }
    }

    // Build Excel workbook
    const workbook = new ExcelJS.Workbook();
    workbook.creator = 'GlucksCare ERP';
    workbook.created = new Date();
    workbook.modified = new Date();

    const sheet = workbook.addWorksheet('DCR Report', {
      pageSetup: { paperSize: 9, orientation: 'landscape', fitToPage: true }
    });

    // Header style
    const headerFill = {
      type: 'pattern',
      pattern: 'solid',
      fgColor: { argb: 'FF0D6E6E' }
    };
    const headerFont = { bold: true, color: { argb: 'FFFFFFFF' }, size: 10 };
    const dataFont = { size: 9 };
    const centerAlign = { horizontal: 'center', vertical: 'middle' };

    // Title row
    sheet.mergeCells('A1:P1');
    const titleCell = sheet.getCell('A1');
    titleCell.value = `Director DCR Report — ${checkDate}${checkDate !== rangeEnd ? ` to ${rangeEnd}` : ''}`;
    titleCell.font = { bold: true, size: 13, color: { argb: 'FF0D6E6E' } };
    titleCell.alignment = { horizontal: 'center' };
    sheet.getRow(1).height = 25;

    // Column headers
    const headers = [
      'S.No', 'Employee Name', 'Code', 'Role', 'HQ', 'State', 'ASM', 'RSM',
      'Dr Confirmed', 'Chem Confirmed', 'Stk Confirmed',
      'Dr Scheduled', 'Chem Scheduled', 'Stk Scheduled',
      'Total Confirmed', 'Status'
    ];

    const headerRow = sheet.addRow(headers);
    headerRow.eachCell(cell => {
      cell.fill = headerFill;
      cell.font = headerFont;
      cell.alignment = centerAlign;
      cell.border = {
        top: { style: 'thin' },
        left: { style: 'thin' },
        bottom: { style: 'thin' },
        right: { style: 'thin' }
      };
    });

    sheet.columns = [
      { key: 'sno', width: 6 },
      { key: 'name', width: 22 },
      { key: 'code', width: 12 },
      { key: 'role', width: 16 },
      { key: 'hq', width: 18 },
      { key: 'state', width: 14 },
      { key: 'asm', width: 16 },
      { key: 'rsm', width: 16 },
      { key: 'drConfirmed', width: 10 },
      { key: 'chemConfirmed', width: 10 },
      { key: 'stkConfirmed', width: 10 },
      { key: 'drScheduled', width: 10 },
      { key: 'chemScheduled', width: 10 },
      { key: 'stkScheduled', width: 10 },
      { key: 'totalConfirmed', width: 12 },
      { key: 'status', width: 14 }
    ];

    // Data rows
    let rowIndex = 1;
    usersMap.forEach((user, userId) => {
      const stats = statsMap.get(userId) || initStats();
      const managers = managersMap[userId] || { asm: '—', rsm: '—' };
      const hqName = user.headOffices && user.headOffices.length > 0
        ? user.headOffices[0].name
        : '—';
      const stateName = user.State ? user.State.name : '—';

      const row = sheet.addRow([
        rowIndex++,
        user.name || '—',
        user.employee_code || '—',
        user.role || '—',
        hqName,
        stateName,
        managers.asm,
        managers.rsm,
        stats.doctorConfirmed,
        stats.chemistConfirmed,
        stats.stockistConfirmed,
        stats.doctorScheduled,
        stats.chemistScheduled,
        stats.stockistScheduled,
        stats.totalConfirmed,
        stats.status
      ]);

      row.eachCell(cell => {
        cell.font = dataFont;
        cell.border = {
          top: { style: 'thin', color: { argb: 'FFDDDDDD' } },
          left: { style: 'thin', color: { argb: 'FFDDDDDD' } },
          bottom: { style: 'thin', color: { argb: 'FFDDDDDD' } },
          right: { style: 'thin', color: { argb: 'FFDDDDDD' } }
        };
      });

      // Alternate row color
      if (rowIndex % 2 === 0) {
        row.eachCell(cell => {
          cell.fill = {
            type: 'pattern',
            pattern: 'solid',
            fgColor: { argb: 'FFF8FFFE' }
          };
        });
      }

      // Status cell coloring
      const statusCell = row.getCell(16);
      if (stats.status === 'Working' || stats.status === 'DCR Submitted') {
        statusCell.font = { ...dataFont, bold: true, color: { argb: 'FF0D6E6E' } };
      } else if (stats.status === 'No Activity') {
        statusCell.font = { ...dataFont, color: { argb: 'FFCC0000' } };
      }
    });

    // Auto filter
    sheet.autoFilter = {
      from: { row: 2, column: 1 },
      to: { row: sheet.rowCount, column: 16 }
    };

    // Stream response
    const filename = `DCR_Report_${checkDate}.xlsx`;
    res.setHeader('Content-Type', 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet');
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Cache-Control', 'no-cache');

    await workbook.xlsx.write(res);
    res.end();

  } catch (error) {
    console.error('DCR Excel export error:', error);
    if (!res.headersSent) {
      res.status(500).json({
        success: false,
        message: error.message || 'Failed to generate Excel export'
      });
    }
  }
};

module.exports = {
  exportDcrToExcel
};
