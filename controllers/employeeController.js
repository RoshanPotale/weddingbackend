const Vendor = require('../models/Vendor');
const Employee = require('../models/Employee');
const Category = require('../models/Category');
const cloudinary = require('../config/cloudinary');
const bcrypt = require('bcryptjs');
const { trackVendorLead } = require('../utils/helpers');

const uploadToCloudinary = (buffer, folder) => {
  return new Promise((resolve, reject) => {
    cloudinary.uploader.upload_stream({ folder }, (error, result) => {
      if (error) reject(error);
      else resolve(result.secure_url);
    }).end(buffer);
  });
};

exports.createVendor = async (req, res) => {
  try {
    const employee = await Employee.findById(req.user.id);
    if (!employee || employee.status !== 'active') {
      return res.status(403).json({ message: 'Employee account is inactive' });
    }
    const manager = await require('../models/Manager').findById(employee.managerId);
    if (!manager || manager.status !== 'active') {
      return res.status(403).json({ message: 'Assigned manager is inactive' });
    }
    const {
      businessName, ownerName, phone, email, password, whatsapp, address, addressLine, village, district, city, state, country, zipCode, pincode, category,
      experience, teamSize, description, pricingRange, categorySpecificFields,
      aadhaarId, panId, gstId
    } = req.body;

    // Find category by name or use ObjectId directly
    let categoryId = category;
    if (typeof category === 'string' && category.length > 10) { // Likely an ObjectId
      categoryId = category;
    } else { // Likely a category name
      const categoryDoc = await Category.findOne({ categoryName: category });
      if (!categoryDoc) {
        return res.status(400).json({ message: 'Invalid category' });
      }
      categoryId = categoryDoc._id;
    }

    const hashedPassword = await bcrypt.hash(password, 10);

    let profileImageUrl = null;
    let portfolioImagesUrls = [];
    let aadhaarData = null;
    let panData = null;
    let gstData = null;

    if (req.files.profileImage) {
      profileImageUrl = await uploadToCloudinary(req.files.profileImage[0].buffer, 'vendors/profile');
    }

    if (req.files.portfolioImages) {
      for (const file of req.files.portfolioImages) {
        const url = await uploadToCloudinary(file.buffer, 'vendors/portfolio');
        portfolioImagesUrls.push(url);
      }
    }

    if (req.files.aadhaarDocument) {
      const url = await uploadToCloudinary(req.files.aadhaarDocument[0].buffer, 'vendors/documents');
      aadhaarData = {
        documentId: aadhaarId || '',
        documentUrl: url
      };
    }

    if (req.files.panDocument) {
      const url = await uploadToCloudinary(req.files.panDocument[0].buffer, 'vendors/documents');
      panData = {
        documentId: panId || '',
        documentUrl: url
      };
    }

    if (req.files.gstDocument) {
      const url = await uploadToCloudinary(req.files.gstDocument[0].buffer, 'vendors/documents');
      gstData = {
        documentId: gstId || '',
        documentUrl: url
      };
    }

    const vendor = new Vendor({
      businessName, ownerName, phone, email, password: hashedPassword, whatsapp,
      addressLine: addressLine || address || '',
      village: village || address || city || '',
      district: district || city || '',
      city: city || district || '',
      state: state || '',
      country: country || 'India',
      pincode: pincode || zipCode || '',
      category: categoryId,
      experience, teamSize, description, pricingRange,
      profileImage: profileImageUrl,
      portfolioImages: portfolioImagesUrls,
      aadhaarDocument: aadhaarData,
      panDocument: panData,
      gstDocument: gstData,
      createdByEmployeeId: req.user.id,
      managerId: employee.managerId,
      categorySpecificFields: JSON.parse(categorySpecificFields || '{}'),
    });

    await vendor.save();
    res.status(201).json(vendor);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.updateProfile = async (req, res) => {
  try {
    const employee = await Employee.findById(req.user.id);
    if (!employee) {
      return res.status(404).json({ message: 'Employee not found' });
    }

    const updateFields = {};
    const { name, phone } = req.body;

    if (name) updateFields.name = name;
    if (phone) updateFields.phone = phone;

    if (req.file) {
      const result = await uploadToCloudinary(req.file.buffer, `employees/profile/${req.user.id}`);
      updateFields.profileImage = result;
    }

    const updatedEmployee = await Employee.findByIdAndUpdate(req.user.id, updateFields, { new: true });
    res.json({ message: 'Profile updated successfully', employee: updatedEmployee });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getProfile = async (req, res) => {
  const employee = await Employee.findById(req.user.id).select('-password').populate('managerId', 'name email phone status');
  if (!employee) return res.status(404).json({ message: 'Employee not found' });
  res.json(employee);
};

exports.getDashboard = async (req, res) => {
  const vendors = await Vendor.find({ createdByEmployeeId: req.user.id });
  res.json({
    totalVendors: vendors.length,
    pendingVendors: vendors.filter((vendor) => vendor.status === 'pending').length,
    approvedVendors: vendors.filter((vendor) => vendor.status === 'approved').length,
    rejectedVendors: vendors.filter((vendor) => vendor.status === 'rejected').length,
    suspendedVendors: vendors.filter((vendor) => vendor.status === 'suspended').length,
  });
};

exports.getVendors = async (req, res) => {
  const vendors = await Vendor.find({ createdByEmployeeId: req.user.id })
    .populate('category subCategory')
    .sort({ createdAt: -1 });
  res.json(vendors.map((vendor) => {
    const safeVendor = vendor.toObject();
    delete safeVendor.password;
    return safeVendor;
  }));
};

exports.getPerformance = async (req, res) => {
  const employee = await Employee.findById(req.user.id);
  if (!employee) return res.status(404).json({ message: 'Employee not found' });
  const match = { createdByEmployeeId: employee._id };
  if (req.query.from || req.query.to) {
    match.createdAt = {};
    if (req.query.from) match.createdAt.$gte = new Date(req.query.from);
    if (req.query.to) match.createdAt.$lte = new Date(req.query.to);
  }
  const vendors = await Vendor.find(match);
  const target = Number(employee.targetVendors || 0);
  res.json({
    totalVendors: vendors.length,
    pendingVendors: vendors.filter((vendor) => vendor.status === 'pending').length,
    approvedVendors: vendors.filter((vendor) => vendor.status === 'approved').length,
    rejectedVendors: vendors.filter((vendor) => vendor.status === 'rejected').length,
    suspendedVendors: vendors.filter((vendor) => vendor.status === 'suspended').length,
    targetVendors: target,
    targetCompletionPercentage: target > 0 ? Math.round((vendors.length / target) * 100) : 0,
  });
};