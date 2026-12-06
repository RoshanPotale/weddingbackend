const bcrypt = require('bcryptjs');
const mongoose = require('mongoose');
const Manager = require('../models/Manager');
const Vendor = require('../models/Vendor');
const User = require('../models/User');
const Employee = require('../models/Employee');
const Category = require('../models/Category');
const SubCategory = require('../models/SubCategory');
const { updateExpiredSubscriptions } = require('../utils/helpers');

exports.updateFeaturedVendorStatus = async (req, res) => {
  const { vendorId } = req.params;
  const { isFeatured, featuredOrder } = req.body;

  try {
    const vendor = await Vendor.findById(vendorId);
    if (!vendor) {
      return res.status(404).json({ message: 'Vendor not found.' });
    }

    const shouldFeature = isFeatured === undefined ? vendor.isFeatured : Boolean(isFeatured);
    const isEligible = vendor.status === 'approved' && vendor.subscriptionStatus === 'active';

    if (shouldFeature && !isEligible) {
      return res.status(400).json({
        message: 'Vendor must be approved and have an active subscription to be featured.',
      });
    }

    vendor.isFeatured = shouldFeature;
    if (shouldFeature) {
      const parsedOrder = Number(featuredOrder);
      vendor.featuredOrder = Number.isFinite(parsedOrder) ? parsedOrder : vendor.featuredOrder || 9999;
    } else {
      vendor.featuredOrder = 9999;
    }

    await vendor.save();

    res.json({
      message: vendor.isFeatured ? 'Vendor added to Featured successfully' : 'Vendor removed from Featured successfully',
      vendor,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.createManager = async (req, res) => {
  const { name, email, phone, password } = req.body;
  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    const manager = new Manager({
      name,
      email,
      phone,
      password: hashedPassword,
      createdByAdmin: req.user.id,
    });
    await manager.save();
    res.status(201).json(manager);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.approveVendor = async (req, res) => {
  const { vendorId } = req.params;
  try {
    const vendor = await Vendor.findByIdAndUpdate(vendorId, {
      status: 'approved',
      approvedByAdmin: req.user.id,
    }, { new: true });
    res.json(vendor);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.rejectVendor = async (req, res) => {
  const { vendorId } = req.params;
  try {
    const vendor = await Vendor.findByIdAndUpdate(vendorId, {
      status: 'rejected',
      approvedByAdmin: req.user.id,
    }, { new: true });
    res.json(vendor);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.updateVendorSubscription = async (req, res) => {
  const { vendorId } = req.params;
  const {
    subscriptionStatus,
    subscriptionPlan,
    durationDays,
    startDate,
    endDate,
    amount,
    paymentStatus,
    transactionReference,
    paymentMethod,
    remarks,
  } = req.body;

  if (!['inactive', 'active', 'expired'].includes(subscriptionStatus)) {
    return res.status(400).json({
      message: 'Invalid subscriptionStatus. Allowed values: inactive, active, expired',
    });
  }

  try {
    const vendor = await Vendor.findById(vendorId);
    if (!vendor) {
      return res.status(404).json({ message: 'Vendor not found.' });
    }

    const duration = durationDays === undefined ? null : Number(durationDays);
    if (subscriptionStatus === 'active' && durationDays !== undefined && (!Number.isFinite(duration) || duration <= 0)) {
      return res.status(400).json({ message: 'durationDays must be a positive number' });
    }

    const now = new Date();
    const selectedStart = startDate ? new Date(startDate) : now;
    const selectedEnd = endDate ? new Date(endDate) : null;
    if (subscriptionStatus === 'active' && (Number.isNaN(selectedStart.getTime()) || (selectedEnd && Number.isNaN(selectedEnd.getTime())))) {
      return res.status(400).json({ message: 'Invalid subscription date' });
    }
    if (subscriptionStatus === 'active' && selectedEnd && selectedEnd <= selectedStart) {
      return res.status(400).json({ message: 'Subscription end date must be after the start date' });
    }
    vendor.subscriptionStatus = subscriptionStatus;
    if (subscriptionPlan) vendor.subscriptionPlan = subscriptionPlan;

    if (subscriptionStatus === 'active') {
      let activationEnd;
      if (selectedEnd) {
        activationEnd = selectedEnd;
      } else if (duration && Number.isFinite(duration)) {
        const existingEnd = vendor.subscriptionStatus === 'active' && vendor.subscriptionEndDate > selectedStart
          ? vendor.subscriptionEndDate
          : selectedStart;
        activationEnd = new Date(existingEnd);
        activationEnd.setDate(activationEnd.getDate() + duration);
      } else {
        activationEnd = new Date(selectedStart);
        activationEnd.setDate(activationEnd.getDate() + 30);
      }
      vendor.subscriptionStartDate = selectedStart;
      vendor.subscriptionEndDate = activationEnd;
      vendor.subscriptionAmount = Number(amount || vendor.subscriptionAmount || 0);
      vendor.subscriptionHistory.push({
        plan: subscriptionPlan || vendor.subscriptionPlan,
        amount: vendor.subscriptionAmount,
        startDate: vendor.subscriptionStartDate,
        endDate: vendor.subscriptionEndDate,
        status: 'active',
        paymentStatus: paymentStatus || 'paid',
        transactionReference,
        paymentMethod,
        remarks,
        createdBy: req.user.id,
      });
    } else if (subscriptionStatus === 'expired') {
      vendor.subscriptionEndDate = vendor.subscriptionEndDate && vendor.subscriptionEndDate < now
        ? vendor.subscriptionEndDate
        : now;
    } else if (subscriptionStatus === 'inactive') {
      vendor.subscriptionEndDate = vendor.subscriptionEndDate || now;
    }

    await vendor.save();
    res.json({ message: 'Subscription status updated successfully', vendor });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getManagers = async (req, res) => {
  try {
    const managers = await Manager.find();
    res.json(managers);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getVendors = async (req, res) => {
  try {
    const page = Math.max(1, Number(req.query.page || 1));
    const limit = Math.min(100, Math.max(1, Number(req.query.limit || 25)));
    const filter = {};
    if (req.query.status) filter.status = req.query.status;
    if (req.query.subscriptionStatus) filter.subscriptionStatus = req.query.subscriptionStatus;
    if (req.query.category) filter.category = req.query.category;
    if (req.query.city) filter.city = new RegExp(String(req.query.city).trim(), 'i');
    if (req.query.search) {
      const search = new RegExp(String(req.query.search).trim(), 'i');
      filter.$or = [{ businessName: search }, { ownerName: search }, { email: search }, { phone: search }];
    }
    if (req.query.from || req.query.to) {
      filter.createdAt = {};
      if (req.query.from) filter.createdAt.$gte = new Date(req.query.from);
      if (req.query.to) filter.createdAt.$lte = new Date(req.query.to);
    }
    const [vendors, total] = await Promise.all([
      Vendor.find(filter)
      .populate('category')
      .populate('subCategory')
      .populate('createdByEmployeeId', 'name email')
      .populate('managerId', 'name email')
      .sort({ createdAt: -1 })
      .skip((page - 1) * limit)
      .limit(limit),
      Vendor.countDocuments(filter),
    ]);
    const refreshedVendors = await Promise.all(vendors.map(vendor => updateExpiredSubscriptions(vendor)));
    if (Object.keys(req.query).length === 0) {
      return res.json(refreshedVendors);
    }
    res.json({
      vendors: refreshedVendors,
      pagination: { page, limit, total, pages: Math.ceil(total / limit) },
    });
  } catch (error) {
    console.error('❌ Error in getVendors:', error);
    res.status(500).json({ message: error.message });
  }
};

// Dashboard stats
exports.getDashboardStats = async (req, res) => {
  try {
    console.log('📊 Fetching dashboard stats...');
    const totalUsers = await User.countDocuments();
    const totalVendors = await Vendor.countDocuments();
    const totalManagers = await Manager.countDocuments();
    const totalEmployees = await Employee.countDocuments();
    const totalCategories = await Category.countDocuments();
    
    let totalSubCategories = 0;
    try {
      totalSubCategories = await SubCategory.countDocuments();
    } catch (subErr) {
      console.error('Error counting subcategories:', subErr);
    }

    const approvedVendors = await Vendor.countDocuments({ status: 'approved' });
    const pendingVendors = await Vendor.countDocuments({ status: 'pending' });
    const rejectedVendors = await Vendor.countDocuments({ status: 'rejected' });
    const suspendedVendors = await Vendor.countDocuments({ status: 'suspended' });
    const activeManagers = await Manager.countDocuments({ status: 'active' });
    const activeEmployees = await Employee.countDocuments({ status: 'active' });
    const activeSubscriptions = await Vendor.countDocuments({ subscriptionStatus: 'active' });
    const expiredSubscriptions = await Vendor.countDocuments({ subscriptionStatus: 'expired' });
    const inactiveSubscriptions = await Vendor.countDocuments({ subscriptionStatus: 'inactive' });

    console.log('✅ Stats fetched successfully');
    res.json({
      totalUsers,
      totalVendors,
      totalManagers,
      totalEmployees,
      totalCategories,
      totalSubCategories,
      approvedVendors,
      pendingVendors,
      rejectedVendors,
      suspendedVendors,
      activeManagers,
      activeEmployees,
      activeSubscriptions,
      expiredSubscriptions,
      inactiveSubscriptions,
    });
  } catch (error) {
    console.error('❌ Error in getDashboardStats:', error);
    res.status(500).json({ message: error.message });
  }
};

// Get all users
exports.getAllUsers = async (req, res) => {
  try {
    const users = await User.find().select('-password');
    res.json(users);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Get all employees
exports.getAllEmployees = async (req, res) => {
  try {
    const employees = await Employee.find().select('-password');
    res.json(employees);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.updateUserStatus = async (req, res) => {
  try {
    const { status } = req.body;
    if (!['active', 'inactive', 'blocked'].includes(status)) {
      return res.status(400).json({ message: 'Invalid status' });
    }
    const user = await User.findByIdAndUpdate(
      req.params.userId,
      { status, blockReason: status === 'blocked' ? (req.body.reason || '') : undefined },
      { new: true, runValidators: true }
    ).select('-password');
    if (!user) return res.status(404).json({ message: 'User not found' });
    res.json({ message: 'User status updated', user });
  } catch (error) {
    if (error.name === 'CastError') return res.status(400).json({ message: 'Invalid user ID' });
    res.status(500).json({ message: error.message });
  }
};

exports.updateManager = async (req, res) => {
  try {
    const allowed = ['name', 'email', 'phone', 'profileImage', 'status', 'permissions'];
    const update = {};
    allowed.forEach((field) => {
      if (req.body[field] !== undefined) update[field] = req.body[field];
    });
    if (update.status && !['active', 'inactive'].includes(update.status)) {
      return res.status(400).json({ message: 'Invalid manager status' });
    }
    if (update.email) update.email = String(update.email).trim().toLowerCase();
    const manager = await Manager.findByIdAndUpdate(req.params.managerId, update, { new: true, runValidators: true }).select('-password');
    if (!manager) return res.status(404).json({ message: 'Manager not found' });
    res.json({ message: 'Manager updated', manager });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ message: 'Manager email already exists' });
    if (error.name === 'CastError') return res.status(400).json({ message: 'Invalid manager ID' });
    res.status(500).json({ message: error.message });
  }
};

exports.resetManagerPassword = async (req, res) => {
  try {
    if (!req.body.password || req.body.password.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }
    const password = await bcrypt.hash(req.body.password, 10);
    const manager = await Manager.findByIdAndUpdate(req.params.managerId, { password }, { new: true }).select('-password');
    if (!manager) return res.status(404).json({ message: 'Manager not found' });
    res.json({ message: 'Manager password reset successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.updateEmployee = async (req, res) => {
  try {
    const allowed = ['name', 'email', 'phone', 'profileImage', 'status', 'managerId', 'targetVendors'];
    const update = {};
    allowed.forEach((field) => {
      if (req.body[field] !== undefined) update[field] = req.body[field];
    });
    if (update.status && !['active', 'inactive'].includes(update.status)) {
      return res.status(400).json({ message: 'Invalid employee status' });
    }
    if (update.managerId) {
      if (!mongoose.isValidObjectId(update.managerId)) {
        return res.status(400).json({ message: 'Invalid manager ID' });
      }
      const manager = await Manager.findById(update.managerId);
      if (!manager) return res.status(400).json({ message: 'Manager not found' });
    }
    const employee = await Employee.findByIdAndUpdate(req.params.employeeId, update, { new: true, runValidators: true }).select('-password');
    if (!employee) return res.status(404).json({ message: 'Employee not found' });
    res.json({ message: 'Employee updated', employee });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ message: 'Employee email already exists' });
    res.status(500).json({ message: error.message });
  }
};

exports.resetEmployeePassword = async (req, res) => {
  try {
    if (!req.body.password || req.body.password.length < 8) {
      return res.status(400).json({ message: 'Password must be at least 8 characters' });
    }
    const password = await bcrypt.hash(req.body.password, 10);
    const employee = await Employee.findByIdAndUpdate(req.params.employeeId, { password }, { new: true }).select('-password');
    if (!employee) return res.status(404).json({ message: 'Employee not found' });
    res.json({ message: 'Employee password reset successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.approveVendor = async (req, res) => {
  try {
    const vendor = await Vendor.findByIdAndUpdate(req.params.vendorId, {
      status: 'approved',
      approvedByAdmin: req.user.id,
      rejectionReason: undefined,
      $push: { statusHistory: { status: 'approved', changedBy: req.user.id } },
    }, { new: true, runValidators: true });
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });
    res.json({ message: 'Vendor approved', vendor });
  } catch (error) {
    if (error.name === 'CastError') return res.status(400).json({ message: 'Invalid vendor ID' });
    res.status(500).json({ message: error.message });
  }
};

exports.suspendVendor = async (req, res) => {
  try {
    const reason = String(req.body.reason || '').trim();
    if (!reason) return res.status(400).json({ message: 'Suspension reason is required' });
    const vendor = await Vendor.findByIdAndUpdate(req.params.vendorId, {
      status: 'suspended',
      suspensionReason: reason,
      isFeatured: false,
      featuredOrder: 9999,
      $push: { statusHistory: { status: 'suspended', reason, changedBy: req.user.id } },
    }, { new: true, runValidators: true });
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });
    res.json({ message: 'Vendor suspended', vendor });
  } catch (error) {
    if (error.name === 'CastError') return res.status(400).json({ message: 'Invalid vendor ID' });
    res.status(500).json({ message: error.message });
  }
};

exports.reactivateVendor = async (req, res) => {
  try {
    const vendor = await Vendor.findByIdAndUpdate(req.params.vendorId, {
      status: 'approved',
      suspensionReason: undefined,
      approvedByAdmin: req.user.id,
      $push: { statusHistory: { status: 'approved', reason: 'Reactivated', changedBy: req.user.id } },
    }, { new: true, runValidators: true });
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });
    res.json({ message: 'Vendor reactivated', vendor });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.verifyVendor = async (req, res) => {
  try {
    const status = req.body.status;
    if (!['pending', 'verified', 'rejected'].includes(status)) {
      return res.status(400).json({ message: 'Invalid verification status' });
    }
    const update = {
      verificationStatus: status,
      verificationReason: status === 'rejected' ? String(req.body.reason || '').trim() : undefined,
      isVerified: status === 'verified',
      verifiedBy: req.user.id,
      verifiedAt: new Date(),
    };
    const vendor = await Vendor.findByIdAndUpdate(req.params.vendorId, update, { new: true, runValidators: true });
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });
    res.json({ message: 'Vendor verification updated', vendor });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getVendorById = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.params.vendorId)
      .populate('category subCategory createdByEmployeeId managerId');
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });
    const safeVendor = vendor.toObject();
    delete safeVendor.password;
    res.json(safeVendor);
  } catch (error) {
    if (error.name === 'CastError') return res.status(400).json({ message: 'Invalid vendor ID' });
    res.status(500).json({ message: error.message });
  }
};

exports.rejectVendor = async (req, res) => {
  try {
    const reason = String(req.body?.reason || req.body?.rejectionReason || '').trim();
    if (!reason) return res.status(400).json({ message: 'Rejection reason is required' });
    const vendor = await Vendor.findByIdAndUpdate(req.params.vendorId, {
      status: 'rejected',
      rejectionReason: reason,
      approvedByAdmin: req.user.id,
      $push: { statusHistory: { status: 'rejected', reason, changedBy: req.user.id } },
    }, { new: true, runValidators: true });
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });
    res.json({ message: 'Vendor rejected', vendor });
  } catch (error) {
    if (error.name === 'CastError') return res.status(400).json({ message: 'Invalid vendor ID' });
    res.status(500).json({ message: error.message });
  }
};