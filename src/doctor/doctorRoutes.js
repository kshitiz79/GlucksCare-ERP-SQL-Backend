const express = require('express');
const router = express.Router();
const multer = require('multer');
const {
  getAllDoctors,
  getDoctorById,
  createDoctor,
  updateDoctor,
  deleteDoctor,
  getDoctorsByHeadOffice,
  getMyDoctors,
  createBulkDoctors,
  assignAreaToDoctor,
  getVisitedDoctorsInRange,
  getUnvisitedDoctorsInRange,
  setGlobalUcpmpCap, 
  setDoctorUcpmpCap,
  getDoctorEditRequests,
  approveDoctorEditRequest,
  rejectDoctorEditRequest
} = require('./doctorController');

const {
  getDoctorBootstrapSync,
  getDoctorDeltaSync
} = require('./doctorSyncController');

const { uploadDoctorGeoImage } = require('./doctorImageController');
const doctorVisitRoutes = require('../doctorVisit/doctorVisitRoutes');

const { authMiddleware } = require('../middleware/authMiddleware');

// Configure multer for memory storage (we'll upload to Cloudinary)
const storage = multer.memoryStorage();
const upload = multer({
  storage: storage,
  limits: {
    fileSize: 10 * 1024 * 1024 // 10MB limit
  },
  fileFilter: (req, file, cb) => {
    // Accept images only
    if (file.mimetype.startsWith('image/')) {
      cb(null, true);
    } else {
      cb(new Error('Only image files are allowed!'), false);
    }
  }
});

// GET offline bootstrap doctor sync (paginated master sync)
router.get('/sync/bootstrap', authMiddleware, getDoctorBootstrapSync);

// GET offline delta doctor sync (upserts + deletes since afterVersion)
router.get('/sync', authMiddleware, getDoctorDeltaSync);

// GET all doctors
router.get('/', authMiddleware, getAllDoctors);

// GET doctors by head office ID
router.get('/by-head-office/:headOfficeId', authMiddleware, getDoctorsByHeadOffice);

// GET doctors for current user's head offices
router.get('/my-doctors', authMiddleware, getMyDoctors);

// POST filters for visited/unvisited in date range
router.post('/visited-in-range', authMiddleware, getVisitedDoctorsInRange);
router.post('/unvisited-in-range', authMiddleware, getUnvisitedDoctorsInRange);

// GET all doctor edit requests (Admin / Requester)
router.get('/edit-requests', authMiddleware, getDoctorEditRequests);

// APPROVE doctor edit request (Admin)
router.put('/edit-requests/:id/approve', authMiddleware, approveDoctorEditRequest);

// REJECT doctor edit request (Admin)
router.put('/edit-requests/:id/reject', authMiddleware, rejectDoctorEditRequest);

// Mount nested /api/doctors/visits/* routes BEFORE /:id
router.use('/visits', doctorVisitRoutes);

// GET doctor by ID
router.get('/:id', authMiddleware, getDoctorById);

// ASSIGN area to doctor (Single or Bulk)
router.post('/assign-area', authMiddleware, assignAreaToDoctor);
router.post('/:id/assign-area', authMiddleware, assignAreaToDoctor);
router.put('/:id/assign-area', authMiddleware, assignAreaToDoctor);

// CREATE multiple doctors at once (Bulk Creation)
router.post('/bulk', authMiddleware, createBulkDoctors);

// CREATE a new doctor (with optional geo-image upload)
router.post('/', authMiddleware, upload.single('geo_image'), createDoctor);

// UPLOAD doctor geo-image
router.post('/:id/geo-image', authMiddleware, upload.single('geo_image'), uploadDoctorGeoImage);

// Set global UCPMP annual cap for all doctors
router.post('/global-ucpmp-cap', authMiddleware, setGlobalUcpmpCap);

// Set UCPMP annual cap for a specific doctor
router.put('/:id/ucpmp-cap', authMiddleware, setDoctorUcpmpCap);

// UPDATE a doctor (with optional geo-image upload)
router.put('/:id', authMiddleware, upload.single('geo_image'), updateDoctor);

// DELETE a doctor
router.delete('/:id', authMiddleware, deleteDoctor);

module.exports = router;