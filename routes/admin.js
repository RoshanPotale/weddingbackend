const express = require('express');
const router = express.Router();
const adminController = require('../controllers/adminController');
const authMiddleware = require('../middleware/auth');
const roleMiddleware = require('../middleware/role');

router.use(authMiddleware);
router.use(roleMiddleware(['admin']));

// Dashboard
router.get('/stats', adminController.getDashboardStats);
router.get('/users', adminController.getAllUsers);
router.get('/employees', adminController.getAllEmployees);

// Manager management
router.post('/create-manager', adminController.createManager);
router.get('/managers', adminController.getManagers);

// Vendor management
router.get('/vendors', adminController.getVendors);
router.patch('/vendors/:vendorId/featuredvendors', adminController.updateFeaturedVendorStatus);
router.put('/vendor-approve/:vendorId', adminController.approveVendor);
router.put('/vendor-reject/:vendorId', adminController.rejectVendor);
router.put('/vendor-subscription/:vendorId', adminController.updateVendorSubscription);
router.put('/vendors/:vendorId/suspend', adminController.suspendVendor);
router.put('/vendors/:vendorId/reactivate', adminController.reactivateVendor);
router.put('/vendors/:vendorId/verification', adminController.verifyVendor);
router.get('/vendors/:vendorId', adminController.getVendorById);
router.put('/users/:userId/status', adminController.updateUserStatus);
router.put('/managers/:managerId', adminController.updateManager);
router.put('/managers/:managerId/reset-password', adminController.resetManagerPassword);
router.put('/employees/:employeeId', adminController.updateEmployee);
router.put('/employees/:employeeId/reset-password', adminController.resetEmployeePassword);

module.exports = router;