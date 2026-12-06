const bcrypt = require('bcryptjs');
const Employee = require('../models/Employee');
const Vendor = require('../models/Vendor');
const Manager = require('../models/Manager');
const cloudinary = require('../config/cloudinary');

const uploadToCloudinary = (buffer, folder) => {
  return new Promise((resolve, reject) => {
    cloudinary.uploader.upload_stream({ folder }, (error, result) => {
      if (error) reject(error);
      else resolve(result.secure_url);
    }).end(buffer);
  });
};

exports.createEmployee = async (req, res) => {
  const { name, email, phone, password } = req.body;
  try {
    const hashedPassword = await bcrypt.hash(password, 10);
    const employee = new Employee({
      name,
      email,
      phone,
      password: hashedPassword,
      managerId: req.user.id,
    });
    await employee.save();
    res.status(201).json(employee);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getEmployees = async (req, res) => {
  try {
    const employees = await Employee.find({ managerId: req.user.id }).select('-password');
    res.json(employees);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getVendors = async (req, res) => {
  try {
    const employees = await Employee.find({ managerId: req.user.id });
    const employeeIds = employees.map(emp => emp._id);
    const vendors = await Vendor.find({ createdByEmployeeId: { $in: employeeIds } }).populate('category');
    res.json(vendors);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.updateProfile = async (req, res) => {
  try {
    const manager = await Manager.findById(req.user.id);
    if (!manager) {
      return res.status(404).json({ message: 'Manager not found' });
    }

    const updateFields = {};
    const { name, phone } = req.body;

    if (name) updateFields.name = name;
    if (phone) updateFields.phone = phone;

    if (req.file) {
      const result = await uploadToCloudinary(req.file.buffer, `managers/profile/${req.user.id}`);
      updateFields.profileImage = result;
    }

    const updatedManager = await Manager.findByIdAndUpdate(req.user.id, updateFields, { new: true });
    res.json({ message: 'Profile updated successfully', manager: updatedManager });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getProfile = async (req, res) => {
  const manager = await Manager.findById(req.user.id).select('-password');
  if (!manager) return res.status(404).json({ message: 'Manager not found' });
  res.json(manager);
};

exports.createEmployee = async (req, res) => {
  try {
    const { name, email, phone, password, targetVendors } = req.body;
    if (!name || !email || !phone || !password || password.length < 8) {
      return res.status(400).json({ message: 'Name, email, phone and an 8-character password are required' });
    }
    const manager = await Manager.findById(req.user.id);
    if (!manager || manager.status !== 'active') {
      return res.status(403).json({ message: 'Manager account is inactive' });
    }
    const existing = await Employee.findOne({ email: String(email).trim().toLowerCase() });
    if (existing) return res.status(409).json({ message: 'Employee email already exists' });
    const hashedPassword = await bcrypt.hash(password, 10);
    const employee = await Employee.create({
      name: name.trim(),
      email: String(email).trim().toLowerCase(),
      phone: String(phone).trim(),
      password: hashedPassword,
      managerId: req.user.id,
      createdByAdmin: manager.createdByAdmin,
      targetVendors: Number(targetVendors || 0),
    });
    res.status(201).json({ message: 'Employee created', employee: await Employee.findById(employee._id).select('-password') });
  } catch (error) {
    if (error.code === 11000) return res.status(409).json({ message: 'Employee email already exists' });
    res.status(500).json({ message: error.message });
  }
};

exports.getDashboard = async (req, res) => {
  const employees = await Employee.find({ managerId: req.user.id });
  const employeeIds = employees.map((employee) => employee._id);
  const vendors = await Vendor.find({ createdByEmployeeId: { $in: employeeIds } });
  res.json({
    totalEmployees: employees.length,
    activeEmployees: employees.filter((employee) => employee.status === 'active').length,
    inactiveEmployees: employees.filter((employee) => employee.status !== 'active').length,
    totalVendors: vendors.length,
    pendingVendors: vendors.filter((vendor) => vendor.status === 'pending').length,
    approvedVendors: vendors.filter((vendor) => vendor.status === 'approved').length,
    rejectedVendors: vendors.filter((vendor) => vendor.status === 'rejected').length,
  });
};

exports.updateEmployee = async (req, res) => {
  const employee = await Employee.findOne({ _id: req.params.employeeId, managerId: req.user.id });
  if (!employee) return res.status(404).json({ message: 'Employee not found in your team' });
  const allowed = ['name', 'phone', 'profileImage', 'status', 'targetVendors'];
  allowed.forEach((field) => {
    if (req.body[field] !== undefined) employee[field] = req.body[field];
  });
  if (req.body.status && !['active', 'inactive'].includes(req.body.status)) {
    return res.status(400).json({ message: 'Invalid employee status' });
  }
  await employee.save();
  const safeEmployee = employee.toObject();
  delete safeEmployee.password;
  res.json({ message: 'Employee updated', employee: safeEmployee });
};