const express = require('express');
const router = express.Router();
const {
  getAllSalesTargets,
  getSecondarySalesTargets,
  getMySecondarySalesTargets,
  createSecondarySalesTarget,
  updateSecondarySalesTarget,
  deleteSecondarySalesTarget,
  getSalesTargetById,
  createSalesTarget,
  updateSalesTarget,
  deleteSalesTarget,
  getTargetsByUser,
  getMyTargets,
  updateTargetAchievement,
  getDashboardData,
  getSalesTargetHierarchy,
  sendSalesTargetEmail,
  sendSalesTargetWhatsApp
} = require('./salesTargetController');
const { authMiddleware } = require('../middleware/authMiddleware');

// Dashboard data
router.get('/dashboard', authMiddleware, getDashboardData);

// Send Sales Target notifications (individual or full hierarchy)
router.post('/send-email', authMiddleware, sendSalesTargetEmail);
router.post('/send-whatsapp', authMiddleware, sendSalesTargetWhatsApp);

// Get current user's targets
router.get('/my-targets', authMiddleware, getMyTargets);

// Get hierarchy tree
router.get('/hierarchy', authMiddleware, getSalesTargetHierarchy);

// Product-wise secondary sales targets. Keep these routes before /:id.
router.get('/secondary', authMiddleware, getSecondarySalesTargets);
router.get('/secondary/my-targets', authMiddleware, getMySecondarySalesTargets);
router.post('/secondary', authMiddleware, createSecondarySalesTarget);
router.put('/secondary/:id', authMiddleware, updateSecondarySalesTarget);
router.delete('/secondary/:id', authMiddleware, deleteSecondarySalesTarget);

// Get all sales targets (with filtering)
router.get('/', authMiddleware, getAllSalesTargets);

// Get targets for a specific user
router.get('/user/:userId', authMiddleware, getTargetsByUser);

// Get sales target by ID
router.get('/:id', authMiddleware, getSalesTargetById);

// Create new sales target (Admin only)
router.post('/', authMiddleware, createSalesTarget);

// Update sales target (Admin only)
router.put('/:id', authMiddleware, updateSalesTarget);

// Update target achievement
router.patch('/:id/achievement', authMiddleware, updateTargetAchievement);

// Delete sales target (Super Admin only)
router.delete('/:id', authMiddleware, deleteSalesTarget);

module.exports = router;
