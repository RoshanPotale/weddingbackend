const bcrypt = require('bcryptjs');
const jwt = require('jsonwebtoken');
const crypto = require('crypto');
const cloudinary = require('../config/cloudinary');
const Admin = require('../models/Admin');
const Manager = require('../models/Manager');
const Employee = require('../models/Employee');
const Vendor = require('../models/Vendor');
const User = require('../models/User');
const Category = require('../models/Category');
const { resolvePincode } = require('./locationController');
const demoLoginOtps = new Map();
const DEMO_LOGIN_OTP = '123456';
const LOGIN_OTP_TTL_MS = 5 * 60 * 1000;

const parseGeoLocation = (value) => {
  if (value === undefined) return { unchanged: true };
  if (value === null || value === '' || value === 'null') return { location: null };

  let parsed = value;
  if (typeof parsed === 'string') {
    try {
      parsed = JSON.parse(parsed);
    } catch {
      return { error: 'location must be valid GeoJSON or [longitude, latitude] coordinates' };
    }
  }

  const coordinates = parsed?.coordinates || parsed;
  if (!Array.isArray(coordinates) || coordinates.length !== 2) {
    return { error: 'location.coordinates must contain exactly longitude and latitude' };
  }

  const longitude = Number(coordinates[0]);
  const latitude = Number(coordinates[1]);
  if (!Number.isFinite(longitude) || !Number.isFinite(latitude)) {
    return { error: 'Longitude and latitude must be valid numbers' };
  }
  if (longitude < -180 || longitude > 180 || latitude < -90 || latitude > 90) {
    return { error: 'Latitude must be between -90 and 90; longitude must be between -180 and 180' };
  }
  if (longitude === 0 && latitude === 0) {
    return { error: 'Invalid placeholder coordinates [0, 0]' };
  }

  return {
    location: {
      type: 'Point',
      coordinates: [longitude, latitude],
    },
  };
};

const normalizeRegistrationAddress = (body) => {
  const requiredFields = ['addressLine', 'village', 'city', 'district', 'state', 'country', 'pincode'];
  const address = {};

  for (const field of requiredFields) {
    if (typeof body[field] !== 'string' || !body[field].trim()) {
      return { error: `${field} is required` };
    }
    address[field] = body[field].trim();
  }

  if (!/^[1-9][0-9]{5}$/.test(address.pincode)) {
    return { error: 'A valid six-digit PIN code is required' };
  }

  if (body.landmark !== undefined && typeof body.landmark !== 'string') {
    return { error: 'landmark must be a string' };
  }
  address.landmark = typeof body.landmark === 'string' ? body.landmark.trim() : '';

  return { address };
};

const validateRegistrationAddress = async (body) => {
  const normalizedAddress = normalizeRegistrationAddress(body);
  if (normalizedAddress.error) return normalizedAddress;

  try {
    const location = await resolvePincode(normalizedAddress.address.pincode);
    const selectedVillage = normalizedAddress.address.village.toLocaleLowerCase('en-IN');
    const villageExists = location.villages.some(
      (village) => village.toLocaleLowerCase('en-IN') === selectedVillage
    );
    if (!villageExists) {
      return { error: 'Select a village or post office returned for this PIN code', status: 400 };
    }
    return normalizedAddress;
  } catch (error) {
    return {
      error: error.message || 'Unable to verify this PIN code right now.',
      status: error.status || 502,
    };
  }
};

const resolveUserRegistrationLocation = async (pincode) => {
  if (typeof pincode !== 'string' || !/^[1-9][0-9]{5}$/.test(pincode)) {
    return { error: 'A valid six-digit PIN code is required', status: 400 };
  }

  try {
    const location = await resolvePincode(pincode);
    return {
      address: {
        addressLine: '',
        landmark: '',
        village: '',
        city: location.city || location.district,
        district: location.district,
        state: location.state,
        country: location.country,
        pincode: location.pincode,
      },
    };
  } catch (error) {
    return {
      error: error.message || 'Unable to verify this PIN code right now.',
      status: error.status || 502,
    };
  }
};

// Cloudinary upload helper
const uploadToCloudinary = (buffer, folder) => {
  return new Promise((resolve, reject) => {
    const uploader = cloudinary.uploader.upload_stream(
      {
        folder,
        resource_type: 'auto',
      },
      (error, result) => {
        if (error) return reject(error);
        resolve(result);
      }
    );

    uploader.end(buffer);
  });
};

const generateToken = (user) => {
  return jwt.sign({
    id: user._id,
    role: user.role,
    name: user.name,
    phone: user.phone,
  }, process.env.JWT_SECRET, { expiresIn: '1d' });
};

const login = async (Model, req, res) => {
  const { email, password } = req.body;
  try {
    const user = await Model.findOne({ email });
    if (!user) {
      return res.status(400).json({ message: 'Invalid credentials' });
    }
    if (user.status && user.status !== 'active') {
      return res.status(403).json({ message: 'Account is inactive or blocked' });
    }
    const isMatch = await bcrypt.compare(password, user.password);
    if (!isMatch) {
      return res.status(400).json({ message: 'Invalid credentials' });
    }
    if (typeof user.lastLogin !== 'undefined') {
      user.lastLogin = new Date();
      await user.save();
    }
    const token = generateToken(user);
    const safeUser = user.toObject();
    delete safeUser.password;
    res.json({ token, user: safeUser });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ===== REGISTRATION FUNCTIONS =====

// Admin Registration (First Admin Creation)
exports.adminRegister = async (req, res) => {
  const { name, email, password } = req.body;
  try {
    // Check if admin already exists
    const existingAdmin = await Admin.findOne({ email });
    if (existingAdmin) {
      return res.status(400).json({ message: 'Admin with this email already exists' });
    }
    
    const hashedPassword = await bcrypt.hash(password, 10);
    const admin = new Admin({
      name,
      email,
      password: hashedPassword,
      role: 'admin',
    });
    
    await admin.save();
    const token = generateToken(admin);
    res.status(201).json({ 
      message: 'Admin created successfully', 
      token, 
      user: admin 
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// User Registration (Public)
exports.userRegister = async (req, res) => {
  const {
    name,
    email,
    password,
    phone,
    dateOfBirth,
    maritalStatus,
    gender,
    occupation,
  } = req.body;
  try {
    const normalizedName = typeof name === 'string' ? name.trim() : '';
    const normalizedEmail = typeof email === 'string' ? email.trim().toLowerCase() : '';
    const normalizedPhone = typeof phone === 'string' ? phone.trim() : '';
    if (!normalizedName || !/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalizedEmail) || !normalizedPhone) {
      return res.status(400).json({
        message: 'A name, valid email address, and phone number are required',
      });
    }

    const validatedAddress = await resolveUserRegistrationLocation(req.body.pincode);
    if (validatedAddress.error) {
      return res.status(validatedAddress.status || 400).json({ message: validatedAddress.error });
    }

    const existingUser = await User.findOne({
      $or: [{ email: normalizedEmail }, { phone: normalizedPhone }],
    });
    if (existingUser) {
      return res.status(400).json({
        message: existingUser.email === normalizedEmail
          ? 'User with this email already exists'
          : 'User with this phone number already exists',
      });
    }
    
    const hashedPassword = await bcrypt.hash(
      typeof password === 'string' && password ? password : crypto.randomBytes(32).toString('hex'),
      10
    );
    const user = new User({
      name: normalizedName,
      email: normalizedEmail,
      password: hashedPassword,
      phone: normalizedPhone,
      ...validatedAddress.address,
      dateOfBirth: dateOfBirth || undefined,
      maritalStatus: maritalStatus || undefined,
      gender: gender || undefined,
      occupation,
      role: 'user',
    });
    
    await user.save();
    const token = generateToken(user);
    const safeUser = user.toObject();
    delete safeUser.password;
    res.status(201).json({ 
      message: 'User registered successfully', 
      token, 
      user: safeUser,
    });
  } catch (error) {
    if (error.name === 'ValidationError' || error.name === 'CastError') {
      return res.status(400).json({ message: error.message });
    }
    res.status(500).json({ message: error.message });
  }
};

// Vendor Direct Registration (Website Registration - Status: Pending Admin Approval)
exports.vendorRegister = async (req, res) => {
  console.log('🔍 VENDOR REGISTRATION STARTED');
  console.log('📦 req.body:', req.body);
  console.log('📁 req.files:', req.files ? Object.keys(req.files) : 'No files');
  
  const { 
    businessName, ownerName, email, password, phone, whatsapp, 
    category, subCategory, 
    experience, teamSize, description, pricingRange, perPlateCharge,
    gpsLocationUrl,
    aadhaarDocumentId, panDocumentId, gstDocumentId,
    instagram, facebook, youtube, linkedin, twitter, packages
  } = req.body;
  
  try {
    const registrationLocation = req.body.location !== undefined
      ? req.body.location
      : (req.body.latitude !== undefined && req.body.longitude !== undefined
        ? [req.body.longitude, req.body.latitude]
        : undefined);
    const parsedLocation = parseGeoLocation(registrationLocation);
    if (parsedLocation.error) {
      return res.status(400).json({ message: parsedLocation.error });
    }

    const validatedAddress = await validateRegistrationAddress(req.body);
    if (validatedAddress.error) {
      return res.status(validatedAddress.status || 400).json({ message: validatedAddress.error });
    }

    // Step 1: Validate required fields

    console.log('✅ STEP 1: Validating required fields...');
    const requiredFields = { businessName, ownerName, email, password, phone, category, experience, teamSize, description, pricingRange };
    const missingFields = Object.entries(requiredFields).filter(([key, value]) => !value).map(([key]) => key);
    
    if (missingFields.length > 0) {
      console.error('❌ Missing required fields:', missingFields);
      return res.status(400).json({ message: `Missing required fields: ${missingFields.join(', ')}` });
    }
    console.log('✅ All required fields present');

    // Step 2: Check if vendor already exists
    console.log('✅ STEP 2: Checking if vendor email already exists...');
    const existingVendor = await Vendor.findOne({ email });
    if (existingVendor) {
      console.error('❌ Vendor with email already exists:', email);
      return res.status(400).json({ message: 'Vendor with this email already exists' });
    }
    console.log('✅ Email is unique');

    // Step 3: Find/validate category
    console.log('✅ STEP 3: Validating category...');
    console.log('   Category value:', category, 'Type:', typeof category, 'Length:', category?.length);
    let categoryId = category;
    
    if (!category) {
      console.error('❌ Category is empty or undefined');
      return res.status(400).json({ message: 'Category is required' });
    }
    
    // Check if it's already a MongoDB ObjectId (24 character hex string)
    const isValidObjectId = /^[0-9a-fA-F]{24}$/.test(category);
    
    if (isValidObjectId) {
      // It's an ObjectId, verify it exists
      categoryId = category;
      console.log('   Category appears to be ObjectId:', categoryId);
      const categoryDoc = await Category.findById(categoryId);
      if (!categoryDoc) {
        console.error('❌ Category ObjectId does not exist in database:', categoryId);
        const allCategories = await Category.find().select('_id categoryName');
        console.error('   Available categories:', allCategories);
        return res.status(400).json({ message: 'Category not found in database. Please select a valid category.' });
      }
      console.log('   ✅ Category ObjectId verified');
    } else {
      // Try to find by categoryName
      console.log('   Searching for category by name:', category);
      const categoryDoc = await Category.findOne({ categoryName: category });
      if (!categoryDoc) {
        console.error('❌ Category name not found:', category);
        const allCategories = await Category.find().select('categoryName _id');
        console.error('   Available categories:', allCategories.map(c => `${c.categoryName} (${c._id})`));
        return res.status(400).json({ 
          message: `Category "${category}" not found. Please select a valid category.`,
          availableCategories: allCategories.map(c => c.categoryName)
        });
      }
      categoryId = categoryDoc._id;
      console.log('   ✅ Found category with ID:', categoryId);
    }
    console.log('✅ Category validated');
    
    // Step 4: Handle document uploads
    console.log('✅ STEP 4: Processing document uploads...');
    const documentData = {};
    
    // Upload Aadhaar Document
    if (req.files?.aadhaarDocument && aadhaarDocumentId) {
      try {
        console.log('   Uploading Aadhaar document...');
        const result = await uploadToCloudinary(req.files.aadhaarDocument[0].buffer, 'wedding/vendors/documents/aadhaar');
        documentData.aadhaarDocument = {
          documentId: aadhaarDocumentId,
          documentUrl: result.secure_url,
        };
        console.log('   ✅ Aadhaar uploaded:', result.secure_url);
      } catch (err) {
        console.error('   ❌ Aadhaar upload error:', err.message);
        return res.status(400).json({ message: 'Failed to upload Aadhaar document: ' + err.message });
      }
    } else {
      console.log('   ⚠️  No Aadhaar file provided (optional)');
    }

    // Upload PAN Document
    if (req.files?.panDocument && panDocumentId) {
      try {
        console.log('   Uploading PAN document...');
        const result = await uploadToCloudinary(req.files.panDocument[0].buffer, 'wedding/vendors/documents/pan');
        documentData.panDocument = {
          documentId: panDocumentId,
          documentUrl: result.secure_url,
        };
        console.log('   ✅ PAN uploaded:', result.secure_url);
      } catch (err) {
        console.error('   ❌ PAN upload error:', err.message);
        return res.status(400).json({ message: 'Failed to upload PAN document: ' + err.message });
      }
    } else {
      console.log('   ⚠️  No PAN file provided (optional)');
    }

    // Upload GST Document
    if (req.files?.gstDocument && gstDocumentId) {
      try {
        console.log('   Uploading GST document...');
        const result = await uploadToCloudinary(req.files.gstDocument[0].buffer, 'wedding/vendors/documents/gst');
        documentData.gstDocument = {
          documentId: gstDocumentId,
          documentUrl: result.secure_url,
        };
        console.log('   ✅ GST uploaded:', result.secure_url);
      } catch (err) {
        console.error('   ❌ GST upload error:', err.message);
        return res.status(400).json({ message: 'Failed to upload GST document: ' + err.message });
      }
    } else {
      console.log('   ⚠️  No GST file provided (optional)');
    }
    console.log('✅ Document processing complete');
    
    // Step 5: Hash password
    console.log('✅ STEP 5: Converting numeric fields and hashing password...');
    console.log('   experience:', experience, '-> parseInt:', parseInt(experience));
    console.log('   teamSize:', teamSize, '-> parseInt:', parseInt(teamSize));
    if (perPlateCharge) {
      console.log('   perPlateCharge:', perPlateCharge, '-> parseFloat:', parseFloat(perPlateCharge));
    }
    
    const hashedPassword = await bcrypt.hash(password, 10);
    console.log('✅ Password hashed');

    // Step 6: Create vendor document
    console.log('✅ STEP 6: Creating vendor document...');
    const vendor = new Vendor({
      businessName,
      ownerName,
      email,
      password: hashedPassword,
      phone,
      whatsapp,
      ...validatedAddress.address,
      category: categoryId,
      subCategory: subCategory || null,
      experience: parseInt(experience),
      teamSize: parseInt(teamSize),
      description,
      pricingRange,
      ...(perPlateCharge && { perPlateCharge: parseFloat(perPlateCharge) }),
      instagram,
      facebook,
      youtube,
      linkedin,
      twitter,
      gpsLocationUrl,
      ...(parsedLocation.location ? { location: parsedLocation.location } : {}),
      ...documentData,
      role: 'vendor',
      status: 'pending', // Will be approved by admin
      subscriptionStatus: 'inactive',
    });
    console.log('✅ Vendor document created');
    
    // Step 7: Save to database
    console.log('✅ STEP 7: Saving vendor to database...');
    console.log('   Vendor data:', JSON.stringify(vendor.toObject(), null, 2));
    
    await vendor.save();
    console.log('✅ Vendor saved successfully to database');
    console.log('   Vendor ID:', vendor._id);

    // Step 8: Generate token
    console.log('✅ STEP 8: Generating authentication token...');
    const token = generateToken(vendor);
    console.log('✅ Token generated');

    // Step 9: Send response
    console.log('✅ STEP 9: Sending success response...');
    res.status(201).json({ 
      token,
      user: vendor,
      message: 'Vendor registration successful. Awaiting admin approval', 
      note: 'Your vendor profile is under admin review. You will be able to login once approved.'
    });
    console.log('✅ VENDOR REGISTRATION COMPLETED SUCCESSFULLY');
  } catch (error) {
    console.error('❌ VENDOR REGISTRATION FAILED');
    console.error('Error type:', error.constructor.name);
    console.error('Error message:', error.message);
    console.error('Error stack:', error.stack);
    if (error.errors) {
      console.error('Validation errors:', error.errors);
    }
    if (error.code === 11000) {
      const duplicateField = Object.keys(error.keyPattern || {})[0];
      return res.status(409).json({
        message: duplicateField === 'email'
          ? 'Vendor with this email already exists'
          : 'A vendor with this information already exists',
      });
    }
    if (error.name === 'ValidationError' || error.name === 'CastError') {
      return res.status(400).json({ message: error.message });
    }
    res.status(500).json({ 
      message: error.message || 'Failed to register vendor. Please try again.',
      error: process.env.NODE_ENV === 'development' ? error.message : undefined
    });
  }
};

// ===== LOGIN FUNCTIONS =====

exports.adminLogin = (req, res) => login(Admin, req, res);
exports.managerLogin = (req, res) => login(Manager, req, res);
exports.employeeLogin = (req, res) => login(Employee, req, res);
exports.vendorLogin = async (req, res) => {
  const { email, password } = req.body;
  try {
    const vendor = await Vendor.findOne({ email });
    if (!vendor) {
      return res.status(400).json({ message: 'Invalid credentials' });
    }
    
    // Check if vendor is approved
    if (vendor.status !== 'approved') {
      return res.status(403).json({ 
        message: 'Vendor account is pending approval or has been rejected',
        status: vendor.status
      });
    }
    
    const isMatch = await bcrypt.compare(password, vendor.password);
    if (!isMatch) {
      return res.status(400).json({ message: 'Invalid credentials' });
    }
    const token = generateToken(vendor);
    res.json({ token, user: vendor });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};
exports.userLogin = (req, res) => login(User, req, res);

const findLoginAccount = async (Model, identifier) => {
  const normalizedIdentifier = identifier.trim();
  const matches = await Model.find({
    $or: [
      { email: normalizedIdentifier.toLowerCase() },
      { phone: normalizedIdentifier },
    ],
  }).limit(2);
  if (matches.length > 1) {
    return { error: 'This phone number is linked to more than one account. Please use your email address.' };
  }
  return { user: matches[0] || null };
};

const validateOtpAccount = (user, role, res) => {
  if (!user) {
    res.status(404).json({ message: 'No account was found with that email address or phone number.' });
    return false;
  }
  if (role === 'vendor' && user.status !== 'approved') {
    res.status(403).json({
      message: 'Vendor account is pending approval or has been rejected',
      status: user.status,
    });
    return false;
  }
  if (role === 'user' && user.status && user.status !== 'active') {
    res.status(403).json({ message: 'Account is inactive or blocked' });
    return false;
  }
  return true;
};

exports.requestLoginOtp = async (req, res) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(501).json({ message: 'OTP delivery is not configured for production.' });
  }

  const role = req.body.role === 'vendor' ? 'vendor' : req.body.role === 'user' ? 'user' : null;
  const identifier = typeof req.body.identifier === 'string' ? req.body.identifier.trim() : '';
  if (!role || !identifier) {
    return res.status(400).json({ message: 'A valid account type and email address or phone number are required.' });
  }

  try {
    const accountResult = await findLoginAccount(role === 'vendor' ? Vendor : User, identifier);
    if (accountResult.error) return res.status(409).json({ message: accountResult.error });
    const { user } = accountResult;
    if (!validateOtpAccount(user, role, res)) return undefined;

    demoLoginOtps.set(`${role}:${user._id}`, Date.now() + LOGIN_OTP_TTL_MS);
    return res.json({
      message: 'Use the development OTP to continue.',
      demoOtp: DEMO_LOGIN_OTP,
    });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};

exports.verifyLoginOtp = async (req, res) => {
  if (process.env.NODE_ENV === 'production') {
    return res.status(501).json({ message: 'OTP delivery is not configured for production.' });
  }

  const role = req.body.role === 'vendor' ? 'vendor' : req.body.role === 'user' ? 'user' : null;
  const identifier = typeof req.body.identifier === 'string' ? req.body.identifier.trim() : '';
  const otp = typeof req.body.otp === 'string' ? req.body.otp.trim() : '';
  if (!role || !identifier || !/^\d{6}$/.test(otp)) {
    return res.status(400).json({ message: 'Enter the email address or phone number and a six-digit OTP.' });
  }

  try {
    const accountResult = await findLoginAccount(role === 'vendor' ? Vendor : User, identifier);
    if (accountResult.error) return res.status(409).json({ message: accountResult.error });
    const { user } = accountResult;
    if (!validateOtpAccount(user, role, res)) return undefined;

    const otpKey = `${role}:${user._id}`;
    const expiresAt = demoLoginOtps.get(otpKey);
    if (otp !== DEMO_LOGIN_OTP || !expiresAt || expiresAt <= Date.now()) {
      demoLoginOtps.delete(otpKey);
      return res.status(400).json({ message: 'The OTP is invalid or expired. Request a new code.' });
    }

    demoLoginOtps.delete(otpKey);
    const token = generateToken(user);
    const safeUser = user.toObject();
    delete safeUser.password;
    return res.json({ token, user: safeUser });
  } catch (error) {
    return res.status(500).json({ message: error.message });
  }
};