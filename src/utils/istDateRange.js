const { Op } = require('sequelize');

const IST_OFFSET_MS = 5.5 * 60 * 60 * 1000;

/**
 * Format a shifted IST Date (using UTC getters) to YYYY-MM-DD
 */
function formatIstYmd(shiftedDate) {
  const y = shiftedDate.getUTCFullYear();
  const m = String(shiftedDate.getUTCMonth() + 1).padStart(2, '0');
  const d = String(shiftedDate.getUTCDate()).padStart(2, '0');
  return `${y}-${m}-${d}`;
}

/**
 * Return current YYYY-MM-DD in IST (+05:30)
 */
function getIstTodayYmd() {
  return formatIstYmd(new Date(Date.now() + IST_OFFSET_MS));
}

/**
 * Resolve Sequelize date filter and [start, end] bounds for query params (?range=today, startDate, endDate) in IST.
 */
function resolveIstDateRange({ range, startDate, endDate, defaultRange = null } = {}) {
  const nowIST = new Date(Date.now() + IST_OFFSET_MS);
  const today = formatIstYmd(nowIST);
  const yesterday = formatIstYmd(new Date(nowIST.getTime() - 24 * 60 * 60 * 1000));

  const activeRange = range || (!startDate && !endDate ? defaultRange : null);
  let dateFilter = null;
  let start = startDate || today;
  let end = endDate || today;

  if (startDate && endDate) {
    dateFilter = { [Op.between]: [startDate, endDate] };
    start = startDate;
    end = endDate;
  } else if (startDate) {
    dateFilter = startDate;
    start = startDate;
    end = startDate;
  } else if (activeRange === 'yesterday') {
    dateFilter = yesterday;
    start = yesterday;
    end = yesterday;
  } else if (activeRange === 'today') {
    dateFilter = today;
    start = today;
    end = today;
  } else if (activeRange === 'last7days' || activeRange === 'week' || activeRange === 'thisweek') {
    start = formatIstYmd(new Date(nowIST.getTime() - 7 * 24 * 60 * 60 * 1000));
    end = today;
    dateFilter = { [Op.between]: [start, today] };
  } else if (activeRange === 'last30days') {
    start = formatIstYmd(new Date(nowIST.getTime() - 30 * 24 * 60 * 60 * 1000));
    end = today;
    dateFilter = { [Op.between]: [start, today] };
  } else if (activeRange === 'month' || activeRange === 'thismonth') {
    start = `${nowIST.getUTCFullYear()}-${String(nowIST.getUTCMonth() + 1).padStart(2, '0')}-01`;
    end = today;
    dateFilter = { [Op.between]: [start, today] };
  } else if (activeRange === 'lastmonth') {
    const firstDayLastMonth = new Date(Date.UTC(nowIST.getUTCFullYear(), nowIST.getUTCMonth() - 1, 1));
    const lastDayLastMonth = new Date(Date.UTC(nowIST.getUTCFullYear(), nowIST.getUTCMonth(), 0));
    start = formatIstYmd(firstDayLastMonth);
    end = formatIstYmd(lastDayLastMonth);
    dateFilter = { [Op.between]: [start, end] };
  } else if (activeRange === 'upcoming') {
    start = today;
    end = formatIstYmd(new Date(nowIST.getTime() + 14 * 24 * 60 * 60 * 1000));
    dateFilter = { [Op.gt]: today };
  }

  return {
    today,
    yesterday,
    activeRange,
    dateFilter,
    start,
    end,
    hasDateFilter: Boolean(dateFilter)
  };
}

module.exports = {
  getIstTodayYmd,
  resolveIstDateRange
};
