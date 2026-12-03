// src/headoffice/headOfficeRoutes.js

const express = require('express');
const router = express.Router();
const { authMiddleware, optionalAuth } = require('../middleware/authMiddleware');
const {
  getAllHeadOffices,
  getHeadOfficeById,
  getHeadOfficesByStateForStateHead,
  createHeadOffice,
  createBulkHeadOffices,
  updateHeadOffice,
  deleteHeadOffice
} = require('./headOfficeController');

// GET all head offices (tenant-scoped)
router.get('/', optionalAuth, getAllHeadOffices);

// GET head offices by state for State Head users
router.get('/by-state', authMiddleware, getHeadOfficesByStateForStateHead);

// GET head office by ID
router.get('/:id', optionalAuth, getHeadOfficeById);

// BULK CREATE head offices (supports nested areas)
router.post('/bulk', optionalAuth, createBulkHeadOffices);

// CREATE a new head office
router.post('/', authMiddleware, createHeadOffice);

// UPDATE a head office
router.put('/:id', authMiddleware, updateHeadOffice);

// DELETE a head office
router.delete('/:id', authMiddleware, deleteHeadOffice);

module.exports = router;