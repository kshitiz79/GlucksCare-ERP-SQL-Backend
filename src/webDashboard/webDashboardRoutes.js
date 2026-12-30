// src/webDashboard/webDashboardRoutes.js
const express = require('express');
const router = express.Router();
const { getWebDashboardData, getQuickStats, getReferenceData } = require('./webDashboardController');
const { getDualPeriodKpi } = require('./dualPeriodKpiController');
const { authMiddleware } = require('../middleware/authMiddleware');

// GET web dashboard data (all data in single call)
router.get('/data', authMiddleware, getWebDashboardData);

// GET quick stats only (for faster initial load)
router.get('/quick-stats', authMiddleware, getQuickStats);

// GET dual-period KPI summary (current reporting month + all-time calculated separately)
router.get('/dual-period-kpi', authMiddleware, getDualPeriodKpi);

module.exports = router;