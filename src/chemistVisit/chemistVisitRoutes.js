const express = require('express');
const router = express.Router();
const {
  getAllChemistVisits,
  getChemistVisitById,
  createChemistVisit,
  updateChemistVisit,
  deleteChemistVisit,
  confirmChemistVisit,
  getChemistVisitsByUserId,
  saveChemistVisitsByUserId,
  bulkConfirmChemistVisits,
  bulkCreateChemistVisits
} = require('./chemistVisitController');

// GET all chemist visits
router.get('/', getAllChemistVisits);

// BULK SCHEDULE chemist visits (MUST come before /:id to avoid route conflict; token-optional when user_id provided)
router.post('/bulk-schedule', bulkCreateChemistVisits);
router.post('/bulk', bulkCreateChemistVisits);

// USER-BASED chemist visits without Bearer token (MUST come before /:id to avoid route conflict)
router.get('/user/:userId', getChemistVisitsByUserId);
router.post('/user/:userId/bulk-schedule', saveChemistVisitsByUserId);
router.post('/user/:userId', saveChemistVisitsByUserId);

// GET chemist visit by ID
router.get('/:id', getChemistVisitById);

// CREATE a new chemist visit
router.post('/', createChemistVisit);

// BULK CONFIRM chemist visits (MUST come before /:id to avoid route conflict)
router.put('/bulk-confirm', bulkConfirmChemistVisits);

// UPDATE a chemist visit
router.put('/:id', updateChemistVisit);

// DELETE a chemist visit
router.delete('/:id', deleteChemistVisit);

// CONFIRM a chemist visit
router.put('/:id/confirm', confirmChemistVisit);

module.exports = router;