const express = require('express');
const router = express.Router();
const employeeController = require('../controllers/employeeController');
const authMiddleware = require('../middleware/auth');
const roleMiddleware = require('../middleware/role');
const upload = require('../config/multer');

router.use(authMiddleware);
router.use(roleMiddleware(['employee']));

router.post('/create-vendor', upload.fields([
  { name: 'profileImage', maxCount: 1 },
  { name: 'portfolioImages', maxCount: 10 },
  { name: 'aadhaarDocument', maxCount: 1 },
  { name: 'panDocument', maxCount: 1 },
  { name: 'gstDocument', maxCount: 1 },
]), employeeController.createVendor);
router.get('/dashboard', employeeController.getDashboard);
router.get('/profile', employeeController.getProfile);
router.put('/profile', upload.single('profileImage'), employeeController.updateProfile);
router.get('/vendors', employeeController.getVendors);
router.get('/performance', employeeController.getPerformance);

module.exports = router;