// routes/pdfs.js
const express = require('express');
const router = express.Router();
const { authMiddleware, optionalAuth } = require('../middleware/authMiddleware');
const {
  getAllPdfFiles,
  getPdfFileById,
  createPdfFile,
  updatePdfFile,
  deletePdfFile,
  uploadMiddleware,
  getPdfSignedUrl
} = require('./pdfController');

// Multi-tenant scoped PDF routes
// Reads Bearer token / x-tenant-slug to scope DB operations to the company tenant
router.get('/', optionalAuth, getAllPdfFiles);
router.get('/:id/signed-url', optionalAuth, getPdfSignedUrl);
router.get('/:id', optionalAuth, getPdfFileById);

// Create, update, and delete actions require authentication
router.post('/', authMiddleware, uploadMiddleware, createPdfFile);
router.put('/:id', authMiddleware, updatePdfFile);
router.delete('/:id', authMiddleware, deletePdfFile);

module.exports = router;
