const express = require('express');
const router = express.Router();
const inventoryController = require('./inventoryController');
const inventoryBatchController = require('./inventoryBatchController');
const { authMiddleware, adminAuth } = require('../middleware/authMiddleware');

// Public Route for Sale Stock (Read only)
router.get('/sale-stock', inventoryController.getSaleStock);

// Protected routes
router.use(authMiddleware);

// Admin Routes for Inventory Master
router.post('/items', inventoryController.createInventoryItem);
router.get('/items', inventoryController.getInventoryItems);
router.patch('/items/:id/stock', inventoryController.updateInventoryStock);
router.delete('/items/:id', adminAuth, inventoryController.deleteInventoryItem);




// Stock Risk & Medicine Batch / Expiry / Dead Stock Routes
router.get('/stock-risk', inventoryBatchController.getStockRiskSummary);
router.get('/batches', inventoryBatchController.getInventoryBatches);
router.post('/batches', inventoryBatchController.createInventoryBatch);
router.put('/batches/:id', inventoryBatchController.updateInventoryBatch);
router.delete('/batches/:id', adminAuth, inventoryBatchController.deleteInventoryBatch);

// Admin Routes for Assigning items
router.post('/assign', inventoryController.assignInventoryToUser);
router.get('/assignments', inventoryController.getAllAssignments);
router.get('/gift-distribution', inventoryController.getAllGiftDistribution);

// User Route to get their own inventory
router.get('/my-inventory', inventoryController.getUserInventory);
router.get('/user/:user_id', inventoryController.getUserInventory);

module.exports = router;
