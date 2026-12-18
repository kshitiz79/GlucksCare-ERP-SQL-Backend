const express = require('express');
const router = express.Router();
const { authMiddleware } = require('../middleware/authMiddleware');
const { getStateHeadMobileDcr, getUserWiseVisits, getUserDcrById, getFieldOperationsSummary } = require('./dcrController');
const { getDcrAlerts } = require('./dcrAlertsController');
const { exportDcrToExcel } = require('./dcrExportController');

// All routes require authentication
router.use(authMiddleware);

// State Head Mobile DCR API
router.get('/dcr-statehead-mobile', getStateHeadMobileDcr);

// User-Wise Visit List API
router.get('/user-wise-visits', getUserWiseVisits);

// Fast SQL-Aggregated Field Operations Summary API
router.get('/field-operations-summary', getFieldOperationsSummary);

// Smart Alerts / Anomaly Detection API
router.get('/alerts', getDcrAlerts);

// Export Excel API
router.get('/export-excel', exportDcrToExcel);

// Get DCR Visits by User ID API
router.get('/user/:userId', getUserDcrById);

module.exports = router;
