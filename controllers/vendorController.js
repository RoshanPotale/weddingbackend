const Vendor = require('../models/Vendor');
const Lead = require('../models/Lead');
const User = require('../models/User');
const Requirement = require('../models/Requirement');
const mongoose = require('mongoose');
const upload = require('../config/multer');
const cloudinary = require('../config/cloudinary');
const {
  ACTIVITY_TYPES,
  buildGroupedCustomersPipeline,
  buildSummaryPipeline,
  parseCustomerIdentifier,
  buildCustomerHistoryPipeline,
} = require('../utils/vendorLeadAnalytics');
const {
  checkVendorSubscription,
  trackVendorLead,
  calculateProfileCompletion,
  calculateVendorScore,
  isVendorPubliclyVisible,
  sanitizePublicVendor,
  recalculateReviewStats,
} = require('../utils/helpers');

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

  return { location: { type: 'Point', coordinates: [longitude, latitude] } };
};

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

const getAnalyticsVendor = async (req, res) => {
  const vendor = await Vendor.findById(req.user.id)
    .select('status subscriptionStatus subscriptionEndDate');
  if (!vendor) {
    res.status(404).json({ message: 'Vendor not found.' });
    return null;
  }

  if (!await checkVendorSubscription(vendor)) {
    res.status(403).json({ message: 'Your subscription has expired or is inactive.' });
    return null;
  }

  return vendor;
};

const parsePagination = (query) => {
  const parsePositiveInteger = (value, defaultValue, maximum) => {
    if (value === undefined) return defaultValue;
    if (!/^\d+$/.test(String(value))) return null;
    const parsed = Number(value);
    return Number.isSafeInteger(parsed) && parsed > 0 && parsed <= maximum
      ? parsed
      : null;
  };

  const page = parsePositiveInteger(query.page, 1, 1000000);
  const limit = parsePositiveInteger(query.limit, 20, 100);
  if (page === null || limit === null) {
    return { error: 'Page and limit must be positive integers; limit cannot exceed 100.' };
  }

  return { page, limit };
};

const parseAnalyticsFilters = (query) => {
  const filters = [];
  const activityType = query.activityType;
  if (activityType !== undefined) {
    if (typeof activityType !== 'string' || !ACTIVITY_TYPES.includes(activityType)) {
      return { error: 'Invalid activityType.' };
    }
    filters.push({ 'vendorLeads.contactType': activityType });
  }

  let hasRequirements;
  if (query.hasRequirements !== undefined) {
    if (query.hasRequirements !== 'true' && query.hasRequirements !== 'false') {
      return { error: 'hasRequirements must be true or false.' };
    }
    hasRequirements = query.hasRequirements === 'true';
  }

  const dateFilter = {};
  for (const [field, queryName] of [['$gte', 'startDate'], ['$lte', 'endDate']]) {
    const rawDate = query[queryName];
    if (rawDate === undefined) continue;
    if (typeof rawDate !== 'string' || rawDate.length > 50) {
      return { error: `Invalid ${queryName}.` };
    }

    const dateOnlyMatch = /^(\d{4})-(\d{2})-(\d{2})$/.exec(rawDate);
    const date = dateOnlyMatch
      ? new Date(Date.UTC(
        Number(dateOnlyMatch[1]),
        Number(dateOnlyMatch[2]) - 1,
        Number(dateOnlyMatch[3])
      ))
      : new Date(rawDate);
    if (
      Number.isNaN(date.getTime()) ||
      (dateOnlyMatch && (
        date.getUTCFullYear() !== Number(dateOnlyMatch[1]) ||
        date.getUTCMonth() !== Number(dateOnlyMatch[2]) - 1 ||
        date.getUTCDate() !== Number(dateOnlyMatch[3])
      ))
    ) {
      return { error: `Invalid ${queryName}.` };
    }
    if (queryName === 'endDate' && dateOnlyMatch) {
      date.setUTCHours(23, 59, 59, 999);
    }
    dateFilter[field] = date;
  }
  if (dateFilter.$gte && dateFilter.$lte && dateFilter.$gte > dateFilter.$lte) {
    return { error: 'startDate must be on or before endDate.' };
  }
  if (Object.keys(dateFilter).length) {
    filters.push({ 'vendorLeads.contactDate': dateFilter });
  }

  if (query.search !== undefined) {
    if (typeof query.search !== 'string' || query.search.length > 100) {
      return { error: 'Search must be a string of 100 characters or fewer.' };
    }
    const search = query.search.trim();
    if (search) {
      const escapedSearch = search.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const searchConditions = [
        { 'vendorLeads.customerName': { $regex: escapedSearch, $options: 'i' } },
      ];
      const normalizedPhoneSearch = search.replace(/\D/g, '');
      if (normalizedPhoneSearch) {
        searchConditions.push({ normalizedPhone: { $regex: normalizedPhoneSearch } });
      }
      filters.push({ $or: searchConditions });
    }
  }

  return { filters, hasRequirements };
};

const getHiddenRequirementPhones = async (vendorId) => {
  const leads = await Lead.find({ vendorId, requirementId: { $ne: null } })
    .populate('requirementId', 'hideContactNumber')
    .select('customerPhone approvedByUser quotationStatus requirementId');

  return new Set(
    leads
      .filter((lead) =>
        lead.requirementId?.hideContactNumber !== false &&
        lead.approvedByUser !== true &&
        lead.quotationStatus !== 'approved'
      )
      .map((lead) => String(lead.customerPhone || '').replace(/\D/g, ''))
      .filter(Boolean)
  );
};

const getZeroSummary = () => ({
  totalCustomers: 0,
  totalProfileViews: 0,
  totalContactClicks: 0,
  totalVendorProfileViews: 0,
  totalVendorContactClicks: 0,
  totalRequirements: 0,
  totalActivities: 0,
});

// Public vendor listing endpoints
exports.getFeaturedVendors = async (req, res) => {
  try {
    const limit = Math.min(Math.max(Number(req.query.limit) || 10, 1), 50);
    const vendors = await Vendor.find({
      status: 'approved',
      subscriptionStatus: 'active',
      isFeatured: true,
    })
      .populate('category')
      .populate('subCategory')
      .sort({ featuredOrder: 1, createdAt: -1 })
      .limit(limit)
      .select('-password -aadhaarDocument.documentId -panDocument.documentId -gstDocument.documentId')
      .lean();

    res.json(vendors.map((vendor) => sanitizePublicVendor(vendor)));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getCategoryTopVendors = async (req, res) => {
  try {
    const { categoryId } = req.params;
    const { subCategoryId } = req.query;
    const filter = {
      category: categoryId,
      status: 'approved',
      subscriptionStatus: 'active',
    };

    if (subCategoryId) {
      filter.subCategory = subCategoryId;
    }

    const vendors = await Vendor.find(filter)
      .populate('category')
      .populate('subCategory')
      .select('-password -aadhaarDocument.documentId -panDocument.documentId -gstDocument.documentId')
      .lean();

    const ranked = [...vendors]
      .map((vendor) => ({
        ...sanitizePublicVendor(vendor),
        score: calculateVendorScore(vendor),
      }))
      .sort((a, b) => {
        if (b.score !== a.score) return b.score - a.score;
        return new Date(b.createdAt) - new Date(a.createdAt);
      })
      .slice(0, 10)
      .map((vendor, index) => ({
        ...vendor,
        rank: index + 1,
        score: undefined,
      }));

    res.json(ranked);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getAllVendors = async (req, res) => {
  try {
    const filter = { status: 'approved', subscriptionStatus: 'active' };

    if (req.query.category) {
      filter.category = mongoose.isValidObjectId(req.query.category)
        ? new mongoose.Types.ObjectId(req.query.category)
        : req.query.category;
    }
    if (req.query.subCategory) {
      filter.subCategory = mongoose.isValidObjectId(req.query.subCategory)
        ? new mongoose.Types.ObjectId(req.query.subCategory)
        : req.query.subCategory;
    }
    if (req.query.city && req.query.city.trim()) {
      filter.city = { $regex: `^${req.query.city.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' };
    }
    if (req.query.state && req.query.state.trim()) {
      filter.state = { $regex: `^${req.query.state.trim().replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}$`, $options: 'i' };
    }
    if (req.query.minPrice !== undefined || req.query.maxPrice !== undefined) {
      const priceFilter = {};
      if (req.query.minPrice !== undefined) {
        const minPrice = Number(req.query.minPrice);
        if (!Number.isFinite(minPrice) || minPrice < 0) return res.status(400).json({ message: 'Invalid minPrice.' });
        priceFilter.$gte = minPrice;
      }
      if (req.query.maxPrice !== undefined) {
        const maxPrice = Number(req.query.maxPrice);
        if (!Number.isFinite(maxPrice) || maxPrice < 0) return res.status(400).json({ message: 'Invalid maxPrice.' });
        priceFilter.$lte = maxPrice;
      }
      filter.pricingRange = priceFilter;
    }
    if (req.query.minRating !== undefined) {
      const minRating = Number(req.query.minRating);
      if (!Number.isFinite(minRating) || minRating < 0 || minRating > 10) {
        return res.status(400).json({ message: 'Invalid minRating.' });
      }
      filter.averageRating = { $gte: minRating };
    }
    if (req.query.featured === 'true') filter.isFeatured = true;

    const latitudeRaw = req.query.latitude;
    const longitudeRaw = req.query.longitude;
    const hasUserCoordinates = latitudeRaw !== undefined || longitudeRaw !== undefined;
    let vendors;

    if (hasUserCoordinates) {
      const latitude = Number(latitudeRaw);
      const longitude = Number(longitudeRaw);
      if (
        latitudeRaw === undefined || longitudeRaw === undefined ||
        !Number.isFinite(latitude) || !Number.isFinite(longitude) ||
        latitude < -90 || latitude > 90 || longitude < -180 || longitude > 180 ||
        (latitude === 0 && longitude === 0)
      ) {
        return res.status(400).json({ message: 'A valid latitude and longitude are required.' });
      }

      const pipeline = [
        {
          $geoNear: {
            near: { type: 'Point', coordinates: [longitude, latitude] },
            key: 'location',
            distanceField: 'distanceInMeters',
            spherical: true,
            query: filter,
          },
        },
        {
          $addFields: {
            distanceInKm: {
              $round: [{ $divide: ['$distanceInMeters', 1000] }, 1],
            },
          },
        },
        {
          $lookup: { from: 'categories', localField: 'category', foreignField: '_id', as: 'category' },
        },
        { $unwind: { path: '$category', preserveNullAndEmptyArrays: true } },
        {
          $lookup: { from: 'subcategories', localField: 'subCategory', foreignField: '_id', as: 'subCategory' },
        },
        { $unwind: { path: '$subCategory', preserveNullAndEmptyArrays: true } },
      ];

      if (req.query.sortBy && req.query.sortBy !== 'distance') {
        return res.status(400).json({ message: 'Invalid sortBy. Use sortBy=distance.' });
      }
      if (req.query.sortBy === 'distance') {
        pipeline.push({ $sort: { distanceInMeters: 1, featuredOrder: 1, createdAt: -1 } });
      } else {
        pipeline.push({ $sort: { featuredOrder: 1, createdAt: -1 } });
      }

      if (req.query.page !== undefined || req.query.limit !== undefined) {
        const page = Number(req.query.page || 1);
        const limit = Number(req.query.limit || 20);
        if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
          return res.status(400).json({ message: 'Page must be positive; limit must be between 1 and 100.' });
        }
        pipeline.push({ $skip: (page - 1) * limit }, { $limit: limit });
      }

      vendors = await Vendor.aggregate(pipeline).allowDiskUse(true);
      vendors = vendors.map((vendor) => sanitizePublicVendor(vendor));
    } else {
      let vendorQuery = Vendor.find(filter)
        .populate('category')
        .populate('subCategory')
        .select('-password -aadhaarDocument.documentId -panDocument.documentId -gstDocument.documentId');

      if (req.query.sortBy && req.query.sortBy !== 'distance') {
        if (req.query.sortBy !== 'featured') {
          return res.status(400).json({ message: 'Invalid sortBy.' });
        }
      }
      if (req.query.sortBy === 'distance') {
        return res.status(400).json({ message: 'latitude and longitude are required when sortBy=distance.' });
      }
      if (req.query.sortBy === 'featured') {
        vendorQuery = vendorQuery.sort({ featuredOrder: 1, createdAt: -1 });
      } else {
        vendorQuery = vendorQuery.sort({ createdAt: -1 });
      }

      if (req.query.page !== undefined || req.query.limit !== undefined) {
        const page = Number(req.query.page || 1);
        const limit = Number(req.query.limit || 20);
        if (!Number.isInteger(page) || page < 1 || !Number.isInteger(limit) || limit < 1 || limit > 100) {
          return res.status(400).json({ message: 'Page must be positive; limit must be between 1 and 100.' });
        }
        vendorQuery = vendorQuery.skip((page - 1) * limit).limit(limit);
      }

      vendors = await vendorQuery.lean();
      vendors = vendors.map((vendor) => sanitizePublicVendor(vendor));
    }

    if (req.query.excludeTop === 'true' && req.query.category) {
      const topVendors = [...vendors]
        .map((vendor) => ({ vendor, score: calculateVendorScore(vendor) }))
        .sort((a, b) => {
          if (b.score !== a.score) return b.score - a.score;
          return new Date(b.vendor.createdAt) - new Date(a.vendor.createdAt);
        })
        .slice(0, 10)
        .map((item) => item.vendor._id.toString());

      vendors = vendors.filter((vendor) => !topVendors.includes(vendor._id.toString()));
    }

    const sanitized = vendors.map((vendor) => sanitizePublicVendor(vendor));
    res.json(sanitized);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getVendorById = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.params.id)
      .populate('category')
      .populate('subCategory')
      .select('-password -aadhaarDocument.documentId -panDocument.documentId -gstDocument.documentId')
      .lean();

    if (!vendor) {
      return res.status(404).json({ message: 'Vendor not found' });
    }

    if (!isVendorPubliclyVisible(vendor)) {
      return res.status(404).json({ message: 'Vendor not found' });
    }

    res.json(sanitizePublicVendor(vendor));
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Public endpoint - get vendor booking availability
exports.getVendorAvailability = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.params.vendorId)
      .select('bookings availabilityCalendar');
    if (!vendor) {
      return res.status(404).json({ message: 'Vendor not found' });
    }

    const availability = {
      vendorId: vendor._id,
      availabilityCalendar: vendor.availabilityCalendar !== false,
      bookings: vendor.availabilityCalendar === false
        ? []
        : vendor.bookings.map(booking => ({
          eventDate: booking.eventDate,
          bookingStatus: booking.bookingStatus,
        })),
    };

    res.json(availability);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.updateAvailabilityCalendar = async (req, res) => {
  try {
    const { availabilityCalendar } = req.body;
    if (typeof availabilityCalendar !== 'boolean') {
      return res.status(400).json({ message: 'availabilityCalendar must be true or false' });
    }

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) {
      return res.status(404).json({ message: 'Vendor not found' });
    }

    vendor.availabilityCalendar = availabilityCalendar;
    await vendor.save();
    res.json({
      message: 'Availability calendar visibility updated',
      availabilityCalendar: vendor.availabilityCalendar,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// Protected vendor endpoints
exports.getLeads = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) {
      return res.status(404).json({ message: 'Vendor not found.' });
    }

    const isSubscribed = await checkVendorSubscription(vendor);
    if (!isSubscribed) {
      return res.status(403).json({ message: 'Your subscription has expired or is inactive.' });
    }

    const leads = await Lead.find({ vendorId: req.user.id })
      .populate({ path: 'requirementId', populate: { path: 'serviceCategory userId' } });

    const sanitizedLeads = leads.map((lead) => {
      const leadObj = lead.toObject();
      const viewedByEntry = leadObj.requirementId?.viewedBy?.find(
        (viewed) => viewed.vendorId.toString() === req.user.id.toString()
      );
      const isApproved = leadObj.approvedByUser || viewedByEntry?.approvedByUser || false;
      const canViewPhone =
        leadObj.requirementId?.hideContactNumber === false || isApproved;

      if (!canViewPhone) {
        delete leadObj.customerPhone;
        if (leadObj.requirementId) {
          delete leadObj.requirementId.customerPhone;
        }
      }
      if (leadObj.requirementId?.userId) {
        if (!canViewPhone) delete leadObj.requirementId.userId.phone;
        if (!isApproved) delete leadObj.requirementId.userId.email;
      }
      if (!isApproved && leadObj.requirementId) {
        delete leadObj.requirementId.customerEmail;
      }
      return leadObj;
    });

    res.json(sanitizedLeads);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getLeadSummary = async (req, res) => {
  try {
    if (!await getAnalyticsVendor(req, res)) return;
    const parsedFilters = parseAnalyticsFilters(req.query);
    if (parsedFilters.error) {
      return res.status(400).json({ message: parsedFilters.error });
    }

    const vendorId = new mongoose.Types.ObjectId(req.user.id);
    const [summary = getZeroSummary()] = await Vendor.aggregate(
      buildSummaryPipeline(
        vendorId,
        parsedFilters.filters,
        parsedFilters.hasRequirements
      )
    ).allowDiskUse(true);

    res.json({ success: true, summary });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getLeadCustomers = async (req, res) => {
  try {
    if (!await getAnalyticsVendor(req, res)) return;

    const pagination = parsePagination(req.query);
    if (pagination.error) {
      return res.status(400).json({ message: pagination.error });
    }
    const parsedFilters = parseAnalyticsFilters(req.query);
    if (parsedFilters.error) {
      return res.status(400).json({ message: parsedFilters.error });
    }

    const sortBy = req.query.sortBy || 'recentlyActive';
    if (!['mostActive', 'recentlyActive', 'oldestActivity'].includes(sortBy)) {
      return res.status(400).json({ message: 'Invalid sortBy.' });
    }

    const vendorId = new mongoose.Types.ObjectId(req.user.id);
    const [result = {}] = await Vendor.aggregate(
      buildGroupedCustomersPipeline(
        vendorId,
        parsedFilters.filters,
        pagination.page,
        pagination.limit,
        sortBy,
        parsedFilters.hasRequirements
      )
    ).allowDiskUse(true);

    const totalCustomers = result.metadata?.[0]?.totalCustomers || 0;
    const totalPages = Math.ceil(totalCustomers / pagination.limit);
    const hiddenPhones = await getHiddenRequirementPhones(req.user.id);
    const customers = (result.customers || []).map((customer) => {
      const normalizedPhone = String(customer.customerPhone || '').replace(/\D/g, '');
      const safeCustomer = { ...customer };
      delete safeCustomer.customerId;
      delete safeCustomer.customerActivityId;
      if (!hiddenPhones.has(normalizedPhone)) return safeCustomer;

      return {
        ...safeCustomer,
        customerIdentifier: customer.customerId
          ? `user-${customer.customerId}`
          : `activity-${customer.customerActivityId}`,
        customerPhone: null,
      };
    });

    res.json({
      success: true,
      summary: result.summary?.[0] || getZeroSummary(),
      pagination: {
        currentPage: pagination.page,
        totalPages,
        totalCustomers,
        hasMore: pagination.page < totalPages,
      },
      customers,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getCustomerActivityHistory = async (req, res) => {
  try {
    if (!await getAnalyticsVendor(req, res)) return;

    const pagination = parsePagination(req.query);
    if (pagination.error) {
      return res.status(400).json({ message: pagination.error });
    }
    const identifierMatch = parseCustomerIdentifier(req.params.customerIdentifier);
    if (!identifierMatch) {
      return res.status(400).json({ message: 'Invalid customerIdentifier.' });
    }

    const vendorId = new mongoose.Types.ObjectId(req.user.id);
    const [result = {}] = await Vendor.aggregate(
      buildCustomerHistoryPipeline(
        vendorId,
        identifierMatch,
        pagination.page,
        pagination.limit
      )
    ).allowDiskUse(true);
    const totalRecords = result.metadata?.[0]?.totalRecords || 0;
    if (!totalRecords) {
      return res.status(404).json({ message: 'Customer activity was not found.' });
    }

    const totalPages = Math.ceil(totalRecords / pagination.limit);
    const hiddenPhones = await getHiddenRequirementPhones(req.user.id);
    const customer = result.customer?.[0] || {
      customerName: null,
      customerPhone: null,
    };
    const normalizedPhone = String(customer.customerPhone || '').replace(/\D/g, '');
    if (hiddenPhones.has(normalizedPhone)) {
      customer.customerPhone = null;
    }

    res.json({
      success: true,
      customer,
      pagination: {
        currentPage: pagination.page,
        totalPages,
        totalRecords,
        hasMore: pagination.page < totalPages,
      },
      activities: result.activities || [],
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getSubscriptionStatus = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) {
      return res.status(404).json({ message: 'Vendor not found.' });
    }

    const active = await checkVendorSubscription(vendor);
    res.json({
      subscriptionStatus: vendor.subscriptionStatus,
      subscriptionPlan: vendor.subscriptionPlan || null,
      subscriptionStartDate: vendor.subscriptionStartDate || null,
      subscriptionEndDate: vendor.subscriptionEndDate || null,
      isActive: active,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.activateSubscription = async (req, res) => {
  const { subscriptionPlan = 'standard', durationDays = 30 } = req.body;

  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) {
      return res.status(404).json({ message: 'Vendor not found.' });
    }

    if (vendor.status !== 'approved') {
      return res.status(403).json({ message: 'Vendor must be approved before activating subscription.' });
    }

    const now = new Date();
    const endDate = new Date(now);
    endDate.setDate(endDate.getDate() + Number(durationDays));

    vendor.subscriptionStatus = 'active';
    vendor.subscriptionPlan = subscriptionPlan;
    vendor.subscriptionStartDate = now;
    vendor.subscriptionEndDate = endDate;

    await vendor.save();

    res.json({
      message: 'Subscription activated successfully.',
      subscriptionStatus: vendor.subscriptionStatus,
      subscriptionPlan: vendor.subscriptionPlan,
      subscriptionStartDate: vendor.subscriptionStartDate,
      subscriptionEndDate: vendor.subscriptionEndDate,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.getRequirements = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) {
      return res.status(404).json({ message: 'Vendor not found.' });
    }

    const requirements = await Requirement.find({})
      .populate('serviceCategory')
      .populate('userId', 'name phone email city')
      .lean();

    const safeRequirements = requirements.map((requirement) => {
      const viewedByEntry = requirement.viewedBy?.find(
        (viewed) => viewed.vendorId?.toString() === req.user.id.toString()
      );
      const isApproved = viewedByEntry?.approvedByUser === true;
      const canViewPhone = requirement.hideContactNumber === false || isApproved;

      if (!canViewPhone) {
        delete requirement.customerPhone;
        if (requirement.userId) delete requirement.userId.phone;
      }
      if (!isApproved && requirement.userId) {
        delete requirement.userId.email;
      }
      return requirement;
    });

    res.json(safeRequirements);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.viewRequirement = async (req, res) => {
  const { requirementId } = req.params;

  try {
    const requirement = await Requirement.findById(requirementId);

    if (!requirement) {
      return res.status(404).json({ message: 'Requirement not found' });
    }

    let existingLead = await Lead.findOne({
      requirementId: requirement._id,
      vendorId: req.user.id,
    }).populate({
      path: 'requirementId',
      populate: { path: 'serviceCategory userId' },
    });

    if (existingLead) {
      await trackVendorLead(
        req.user.id,
        existingLead.customerName,
        existingLead.customerPhone,
        'vendorViewedCustomer',
        existingLead.requirementId?._id,
        existingLead._id,
        existingLead.requirementId?.userId?._id || existingLead.requirementId?.userId
      );
      const responseLead = existingLead.toObject();
      const isApproved =
        responseLead.approvedByUser === true ||
        responseLead.quotationStatus === 'approved';
      const canViewPhone =
        responseLead.requirementId?.hideContactNumber === false || isApproved;
      if (!canViewPhone) {
        delete responseLead.customerPhone;
        if (responseLead.requirementId) {
          delete responseLead.requirementId.customerPhone;
        }
        if (responseLead.requirementId?.userId) {
          delete responseLead.requirementId.userId.phone;
        }
      }
      if (!isApproved && responseLead.requirementId?.userId) {
        delete responseLead.requirementId.userId.email;
      }
      return res.json(responseLead);
    }

    const vendorAlreadyViewed = requirement.viewedBy.some(
      (v) => v.vendorId?.toString() === req.user.id
    );

    if (!vendorAlreadyViewed) {
      requirement.views = (requirement.views || 0) + 1;
      requirement.viewedBy.push({ vendorId: req.user.id });
      await requirement.save();
    }

    const lead = await Lead.create({
      requirementId: requirement._id,
      vendorId: req.user.id,
      customerName: requirement.customerName,
      customerPhone: requirement.customerPhone,
      contactType: 'vendorViewedCustomer',
      quotationStatus: 'pending',
    });

    await User.findByIdAndUpdate(requirement.userId, {
      $push: {
        leads: {
          requirementId: requirement._id,
          leadId: lead._id,
          vendorId: req.user.id,
          customerName: requirement.customerName,
          customerPhone: requirement.customerPhone,
          contactDate: lead.contactDate,
          contactType: lead.contactType,
          status: lead.status,
          quoteStatus: 'pending',
          quotationUrl: null,
          quotationFileName: null,
          quotationUploadedAt: null,
          approvedByUser: false,
        },
      },
    });

    await Requirement.findByIdAndUpdate(
      requirement._id,
      { $set: { 'viewedBy.$[elem].leadId': lead._id } },
      { arrayFilters: [{ 'elem.vendorId': req.user.id }] }
    );

    await trackVendorLead(
      req.user.id,
      requirement.customerName,
      requirement.customerPhone,
      'vendorViewedCustomer',
      requirement._id,
      lead._id,
      requirement.userId
    );

    const populatedLead = await Lead.findById(lead._id).populate({
      path: 'requirementId',
      populate: { path: 'serviceCategory userId' },
    });

    const responseLead = populatedLead.toObject();

    const isApproved =
      responseLead.approvedByUser === true ||
      responseLead.quotationStatus === 'approved';
    const canViewPhone =
      responseLead.requirementId?.hideContactNumber === false || isApproved;
    if (!canViewPhone) {
      delete responseLead.customerPhone;
      if (responseLead.requirementId) {
        delete responseLead.requirementId.customerPhone;
      }
      if (responseLead.requirementId?.userId) {
        delete responseLead.requirementId.userId.phone;
      }
    }
    if (!isApproved && responseLead.requirementId?.userId) {
      delete responseLead.requirementId.userId.email;
    }

    res.json(responseLead);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.viewCustomer = async (req, res) => {
  const { leadId } = req.params;
  try {
    const lead = await Lead.findOne({ _id: leadId, vendorId: req.user.id })
      .populate('requirementId');
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    await trackVendorLead(
      req.user.id,
      lead.customerName,
      lead.customerPhone,
      'vendorViewedCustomer',
      lead.requirementId,
      lead._id,
      lead.userId || lead.requirementId?.userId
    );

    const isApproved = lead.approvedByUser === true || lead.quotationStatus === 'approved';
    if (lead.requirementId?.hideContactNumber !== false && !isApproved) {
      return res.status(403).json({ message: 'Customer contact information is only available after the quotation is approved.' });
    }

    res.json({ customerPhone: lead.customerPhone });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.contactCustomer = async (req, res) => {
  const { leadId } = req.params;
  try {
    const lead = await Lead.findOne({ _id: leadId, vendorId: req.user.id })
      .populate('requirementId');
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    const isApproved = lead.approvedByUser === true || lead.quotationStatus === 'approved';
    if (lead.requirementId?.hideContactNumber !== false && !isApproved) {
      return res.status(403).json({ message: 'Customer contact information is only available after the quotation is approved.' });
    }

    lead.contactType = 'vendorContactedCustomer';
    await lead.save();
    await trackVendorLead(
      req.user.id,
      lead.customerName,
      lead.customerPhone,
      'vendorContactedCustomer',
      lead.requirementId,
      lead._id,
      lead.userId || lead.requirementId?.userId
    );

    await User.findOneAndUpdate(
      { 'leads.leadId': lead._id },
      { $set: { 'leads.$.contactType': 'vendorContactedCustomer' } }
    );

    res.json({ message: 'Contact recorded' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.uploadQuotation = async (req, res) => {
  const { leadId } = req.params;
  try {
    const lead = await Lead.findById(leadId).populate('requirementId');
    if (!lead) {
      return res.status(404).json({ message: 'Lead not found' });
    }

    if (lead.vendorId.toString() !== req.user.id) {
      return res.status(403).json({ message: 'You are not authorized to upload a quote for this lead.' });
    }

    if (lead.quotationUrl) {
      return res.status(400).json({ message: 'A quotation has already been uploaded for this lead. You cannot upload another one.' });
    }

    if (!req.file) {
      return res.status(400).json({ message: 'Quotation file is required.' });
    }

    const allowedMimeTypes = ['application/pdf', 'image/jpeg', 'image/jpg', 'image/png'];
    if (!allowedMimeTypes.includes(req.file.mimetype)) {
      return res.status(400).json({ message: 'Only PDF and Image (JPEG, JPG, PNG) quotation uploads are supported.' });
    }

    const result = await uploadToCloudinary(req.file.buffer, `quotations/${req.user.id}`);

    lead.quotationUrl = result.secure_url;
    lead.quotationFileName = req.file.originalname;
    lead.quotationUploadedAt = new Date();
    lead.quotationStatus = 'pending';
    await lead.save();

    await User.findOneAndUpdate(
      { 'leads.leadId': lead._id },
      {
        $set: {
          'leads.$.quotationUrl': lead.quotationUrl,
          'leads.$.quotationFileName': lead.quotationFileName,
          'leads.$.quotationUploadedAt': lead.quotationUploadedAt,
          'leads.$.quoteStatus': 'pending',
        },
      }
    );

    if (lead.requirementId) {
      const updateResult = await Requirement.updateOne(
        { _id: lead.requirementId._id, 'viewedBy.vendorId': req.user.id },
        {
          $set: {
            'viewedBy.$[elem].quotationUrl': lead.quotationUrl,
            'viewedBy.$[elem].quotationFileName': lead.quotationFileName,
            'viewedBy.$[elem].quotationUploadedAt': lead.quotationUploadedAt,
            'viewedBy.$[elem].leadId': lead._id,
          },
        },
        { arrayFilters: [{ 'elem.vendorId': req.user.id }] }
      );

      if (updateResult.matchedCount === 0) {
        await Requirement.findByIdAndUpdate(lead.requirementId._id, {
          $push: {
            viewedBy: {
              vendorId: req.user.id,
              quotationUrl: lead.quotationUrl,
              quotationFileName: lead.quotationFileName,
              quotationUploadedAt: lead.quotationUploadedAt,
              leadId: lead._id,
            },
          },
        });
      }
    }

    res.json({ message: 'Quotation uploaded successfully', lead });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ============ PROFILE UPDATE ============

exports.updateProfile = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) {
      return res.status(404).json({ message: 'Vendor not found' });
    }

    const updateFields = {};

    if (Object.prototype.hasOwnProperty.call(req.body, 'location') ||
        req.body.latitude !== undefined || req.body.longitude !== undefined) {
      let locationValue = req.body.location;
      if (locationValue === undefined && req.body.latitude !== undefined && req.body.longitude !== undefined) {
        locationValue = [req.body.longitude, req.body.latitude];
      }
      const parsedLocation = parseGeoLocation(locationValue);
      if (parsedLocation.error) {
        return res.status(400).json({ message: parsedLocation.error });
      }
      if (parsedLocation.location === null) {
        updateFields.location = null;
      } else if (parsedLocation.location) {
        updateFields.location = parsedLocation.location;
      }
    }

    // Basic info
    const {
      businessName, ownerName, phone, whatsapp, addressLine, city, state,
      experience, teamSize, description, pricingRange,
      perPlateCharge, perPlateChargeVeg, perPlateChargeNonVeg, maximumCapacity,
      weddingsCovered, responseTime, gpsLocationUrl, slug, isDestinationWeddingAvailable,
      aadhaarId, panId, gstId,
      instagram, facebook, youtube, linkedin, twitter,
    } = req.body;

    if (businessName)                   updateFields.businessName = businessName;
    if (ownerName)                      updateFields.ownerName = ownerName;
    if (phone)                          updateFields.phone = phone;
    if (whatsapp)                       updateFields.whatsapp = whatsapp;
    if (addressLine)                        updateFields.addressLine = addressLine;
    if (city)                           updateFields.city = city;
    if (state)                          updateFields.state = state;
    if (experience !== undefined)       updateFields.experience = experience;
    if (teamSize !== undefined)         updateFields.teamSize = teamSize;
    if (description)                    updateFields.description = description;
    if (pricingRange !== undefined)     updateFields.pricingRange = pricingRange;
    if (maximumCapacity !== undefined)  updateFields.maximumCapacity = maximumCapacity;
    if (weddingsCovered !== undefined)  updateFields.weddingsCovered = weddingsCovered;
    if (responseTime !== undefined)     updateFields.responseTime = responseTime;
    if (gpsLocationUrl !== undefined)   updateFields.gpsLocationUrl = gpsLocationUrl;
    if (slug !== undefined)             updateFields.slug = slug;
    if (isDestinationWeddingAvailable !== undefined) {
      updateFields.isDestinationWeddingAvailable = isDestinationWeddingAvailable === 'true' || isDestinationWeddingAvailable === true;
    }

    // Per plate charges
    if (perPlateChargeVeg !== undefined && perPlateChargeVeg !== '') {
      updateFields['perPlateCharge.veg'] = Number(perPlateChargeVeg);
    }
    if (perPlateChargeNonVeg !== undefined && perPlateChargeNonVeg !== '') {
      updateFields['perPlateCharge.nonVeg'] = Number(perPlateChargeNonVeg);
    }
    if (perPlateCharge !== undefined) {
      updateFields.perPlateCharge = perPlateCharge;
    }

    // Social media
    if (instagram !== undefined) updateFields.instagram = instagram;
    if (facebook !== undefined)  updateFields.facebook = facebook;
    if (youtube !== undefined)   updateFields.youtube = youtube;
    if (linkedin !== undefined)  updateFields.linkedin = linkedin;
    if (twitter !== undefined)   updateFields.twitter = twitter;

    // Images
    if (req.files?.profileImage) {
      const result = await uploadToCloudinary(req.files.profileImage[0].buffer, `vendors/profile/${req.user.id}`);
      updateFields.profileImage = result.secure_url;
    }

    if (req.files?.introVideo) {
      const result = await uploadToCloudinary(req.files.introVideo[0].buffer, `vendors/videos/${req.user.id}`);
      updateFields.introVideo = result.secure_url;
    }

    if (req.files?.portfolioImages) {
      const portfolioUrls = [];
      for (const file of req.files.portfolioImages) {
        const result = await uploadToCloudinary(file.buffer, `vendors/portfolio/${req.user.id}`);
        portfolioUrls.push(result.secure_url);
      }
      updateFields.portfolioImages = portfolioUrls;
    }

    // Documents
    if (req.files?.aadhaarDocument) {
      const result = await uploadToCloudinary(req.files.aadhaarDocument[0].buffer, 'vendors/documents');
      updateFields.aadhaarDocument = { documentId: aadhaarId || '', documentUrl: result.secure_url };
    }

    if (req.files?.panDocument) {
      const result = await uploadToCloudinary(req.files.panDocument[0].buffer, 'vendors/documents');
      updateFields.panDocument = { documentId: panId || '', documentUrl: result.secure_url };
    }

    if (req.files?.gstDocument) {
      const result = await uploadToCloudinary(req.files.gstDocument[0].buffer, 'vendors/documents');
      updateFields.gstDocument = { documentId: gstId || '', documentUrl: result.secure_url };
    }

    const updatedVendorData = { ...vendor.toObject(), ...updateFields };
    updatedVendorData.profileCompletionPercentage = calculateProfileCompletion(updatedVendorData);
    updatedVendorData.isVerified = Boolean(updatedVendorData.isVerified || updatedVendorData.profileCompletionPercentage >= 70);

    const updatedVendor = await Vendor.findByIdAndUpdate(req.user.id, {
      ...updateFields,
      profileCompletionPercentage: updatedVendorData.profileCompletionPercentage,
      isVerified: updatedVendorData.isVerified,
    }, { new: true }).populate('category');

    res.json({ message: 'Profile updated successfully', vendor: updatedVendor });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

exports.trackLead = async (req, res) => {
  const { customerName, customerPhone, contactType, requirementId, leadId, customerId } = req.body;
  try {
    if (!ACTIVITY_TYPES.includes(contactType)) {
      return res.status(400).json({ message: 'Invalid activity type.' });
    }

    await trackVendorLead(
      req.user.id,
      customerName,
      customerPhone,
      contactType,
      requirementId,
      leadId,
      customerId
    );
    res.json({ message: 'Lead tracked successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ============ SERVICES CRUD ============

/**
 * Get all services
 * GET /vendor/services
 */
exports.getServices = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id).select('services');
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    res.json({ services: vendor.services });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Add a service
 * POST /vendor/services
 */
exports.addService = async (req, res) => {
  try {
    const { name, price, description } = req.body;

    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: 'Service name is required' });
    }

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const newService = {
      name: String(name).trim(),
      price: price !== undefined ? Number(price) : undefined,
      description: description ? String(description).trim() : '',
    };

    vendor.services.push(newService);
    await vendor.save();

    const addedService = vendor.services[vendor.services.length - 1];
    res.status(201).json({ message: 'Service added successfully', service: addedService });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Update a service
 * PUT /vendor/services/:serviceId
 */
exports.updateService = async (req, res) => {
  try {
    const { serviceId } = req.params;
    const { name, price, description } = req.body;

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const service = vendor.services.id(serviceId);
    if (!service) return res.status(404).json({ message: 'Service not found' });

    if (name !== undefined) {
      if (!String(name).trim()) return res.status(400).json({ message: 'Service name is required' });
      service.name = String(name).trim();
    }
    if (price !== undefined) service.price = Number(price);
    if (description !== undefined) service.description = String(description).trim();

    await vendor.save();
    res.json({ message: 'Service updated successfully', service });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Delete a service
 * DELETE /vendor/services/:serviceId
 */
exports.deleteService = async (req, res) => {
  try {
    const { serviceId } = req.params;

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const service = vendor.services.id(serviceId);
    if (!service) return res.status(404).json({ message: 'Service not found' });

    vendor.services.id(serviceId).deleteOne();
    await vendor.save();

    res.json({ message: 'Service deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ============ FAQS CRUD ============

/**
 * Get all FAQs
 * GET /vendor/faqs
 */
exports.getFaqs = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id).select('faqs');
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    res.json({ faqs: vendor.faqs });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Add a FAQ
 * POST /vendor/faqs
 */
exports.addFaq = async (req, res) => {
  try {
    const { question, answer } = req.body;

    if (!question || !String(question).trim()) {
      return res.status(400).json({ message: 'Question is required' });
    }
    if (!answer || !String(answer).trim()) {
      return res.status(400).json({ message: 'Answer is required' });
    }

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    vendor.faqs.push({ question: String(question).trim(), answer: String(answer).trim() });
    await vendor.save();

    const addedFaq = vendor.faqs[vendor.faqs.length - 1];
    res.status(201).json({ message: 'FAQ added successfully', faq: addedFaq });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Update a FAQ
 * PUT /vendor/faqs/:faqId
 */
exports.updateFaq = async (req, res) => {
  try {
    const { faqId } = req.params;
    const { question, answer } = req.body;

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const faq = vendor.faqs.id(faqId);
    if (!faq) return res.status(404).json({ message: 'FAQ not found' });

    if (question !== undefined) {
      if (!String(question).trim()) return res.status(400).json({ message: 'Question is required' });
      faq.question = String(question).trim();
    }
    if (answer !== undefined) {
      if (!String(answer).trim()) return res.status(400).json({ message: 'Answer is required' });
      faq.answer = String(answer).trim();
    }

    await vendor.save();
    res.json({ message: 'FAQ updated successfully', faq });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Delete a FAQ
 * DELETE /vendor/faqs/:faqId
 */
exports.deleteFaq = async (req, res) => {
  try {
    const { faqId } = req.params;

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const faq = vendor.faqs.id(faqId);
    if (!faq) return res.status(404).json({ message: 'FAQ not found' });

    vendor.faqs.id(faqId).deleteOne();
    await vendor.save();

    res.json({ message: 'FAQ deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ============ BOOKING MANAGEMENT ENDPOINTS ============

/**
 * Create a new booking
 * POST /vendor/bookings
 */
exports.createBooking = async (req, res) => {
  try {
    const { bookingDate, customerName, contactNumber, bookingFrom, bookingAmount, eventDate, eventLocation, notes } = req.body;

    if (!bookingDate || !customerName || !contactNumber || !bookingFrom) {
      return res.status(400).json({
        message: 'Missing required fields: bookingDate, customerName, contactNumber, bookingFrom'
      });
    }

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const newBooking = {
      bookingDate: new Date(bookingDate),
      customerName,
      contactNumber,
      bookingFrom,
      bookingAmount: bookingAmount || null,
      paidAmount: 0,
      remainingAmount: bookingAmount ? bookingAmount : null,
      paymentStatus: 'pending',
      paymentHistory: [],
      bookingStatus: 'upcoming',
      eventDate: eventDate ? new Date(eventDate) : null,
      eventLocation: eventLocation || null,
      notes: notes || null,
    };

    vendor.bookings.push(newBooking);
    await vendor.save();

    res.status(201).json({
      message: 'Booking created successfully',
      booking: vendor.bookings[vendor.bookings.length - 1],
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Get all bookings for a vendor
 * GET /vendor/bookings
 */
exports.getAllBookings = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id)
      .select('bookings availabilityCalendar');
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const sortedBookings = vendor.bookings.sort((a, b) => new Date(b.bookingDate) - new Date(a.bookingDate));

    res.json({
      totalBookings: sortedBookings.length,
      bookings: sortedBookings,
      availabilityCalendar: vendor.availabilityCalendar !== false,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Get a specific booking
 * GET /vendor/bookings/:bookingId
 */
exports.getBookingById = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const booking = vendor.bookings.id(bookingId);
    if (!booking) return res.status(404).json({ message: 'Booking not found' });

    res.json(booking);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Update booking details
 * PUT /vendor/bookings/:bookingId
 */
exports.updateBooking = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { customerName, contactNumber, bookingAmount, eventDate, eventLocation, notes, bookingStatus } = req.body;

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const booking = vendor.bookings.id(bookingId);
    if (!booking) return res.status(404).json({ message: 'Booking not found' });

    if (customerName !== undefined) booking.customerName = customerName;
    if (contactNumber !== undefined) booking.contactNumber = contactNumber;
    if (eventDate !== undefined) booking.eventDate = eventDate ? new Date(eventDate) : null;
    if (eventLocation !== undefined) booking.eventLocation = eventLocation;
    if (notes !== undefined) booking.notes = notes;
    if (bookingStatus !== undefined) booking.bookingStatus = bookingStatus;

    if (bookingAmount !== undefined) {
      booking.bookingAmount = bookingAmount;
      if (bookingAmount && booking.paidAmount) {
        booking.remainingAmount = bookingAmount - booking.paidAmount;
      } else if (bookingAmount) {
        booking.remainingAmount = bookingAmount;
      }
    }

    booking.updatedAt = new Date();
    await vendor.save();

    res.json({ message: 'Booking updated successfully', booking });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Add payment to a booking
 * POST /vendor/bookings/:bookingId/payment
 */
exports.addPayment = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const { amountPaid, paymentMethod = 'cash', transactionId, notes } = req.body;

    if (!amountPaid) return res.status(400).json({ message: 'Amount paid is required' });
    if (amountPaid <= 0) return res.status(400).json({ message: 'Amount paid must be greater than 0' });

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const booking = vendor.bookings.id(bookingId);
    if (!booking) return res.status(404).json({ message: 'Booking not found' });

    if (booking.bookingAmount) {
      const totalAfterPayment = booking.paidAmount + amountPaid;
      if (totalAfterPayment > booking.bookingAmount) {
        return res.status(400).json({
          message: `Payment exceeds booking amount. Remaining: ₹${booking.remainingAmount}`,
        });
      }
    }

    const payment = {
      paymentDate: new Date(),
      amountPaid,
      paymentMethod,
      transactionId: transactionId || null,
      notes: notes || null,
    };

    booking.paymentHistory.push(payment);
    booking.paidAmount += amountPaid;

    if (booking.bookingAmount) {
      booking.remainingAmount = booking.bookingAmount - booking.paidAmount;
    }

    if (booking.bookingAmount) {
      if (booking.remainingAmount === 0) {
        booking.paymentStatus = 'completed';
      } else if (booking.paidAmount > 0) {
        booking.paymentStatus = 'partial';
      } else {
        booking.paymentStatus = 'pending';
      }
    } else if (booking.paidAmount > 0) {
      booking.paymentStatus = 'partial';
    }

    booking.updatedAt = new Date();
    await vendor.save();

    res.status(201).json({
      message: 'Payment recorded successfully',
      booking,
      paymentDetails: {
        amountPaid,
        totalPaid: booking.paidAmount,
        totalBookingAmount: booking.bookingAmount,
        remainingAmount: booking.remainingAmount,
        paymentStatus: booking.paymentStatus,
      },
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Get payment history for a booking
 * GET /vendor/bookings/:bookingId/payment-history
 */
exports.getPaymentHistory = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const booking = vendor.bookings.id(bookingId);
    if (!booking) return res.status(404).json({ message: 'Booking not found' });

    res.json({
      booking: {
        _id: booking._id,
        customerName: booking.customerName,
        bookingAmount: booking.bookingAmount,
        paidAmount: booking.paidAmount,
        remainingAmount: booking.remainingAmount,
        paymentStatus: booking.paymentStatus,
      },
      paymentHistory: booking.paymentHistory,
      summary: {
        totalPayments: booking.paymentHistory.length,
        totalAmountPaid: booking.paidAmount,
        totalAmountPending: booking.remainingAmount,
      },
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Delete a booking
 * DELETE /vendor/bookings/:bookingId
 */
exports.deleteBooking = async (req, res) => {
  try {
    const { bookingId } = req.params;
    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const booking = vendor.bookings.id(bookingId);
    if (!booking) return res.status(404).json({ message: 'Booking not found' });

    vendor.bookings.id(bookingId).deleteOne();
    await vendor.save();

    res.json({ message: 'Booking deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Get booking statistics
 * GET /vendor/bookings/stats/summary
 */
exports.getBookingStats = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id).select('bookings');
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const bookings = vendor.bookings;

    const stats = {
      totalBookings: bookings.length,
      upcomingBookings: bookings.filter(b => b.bookingStatus === 'upcoming').length,
      completedBookings: bookings.filter(b => b.bookingStatus === 'completed').length,
      cancelledBookings: bookings.filter(b => b.bookingStatus === 'cancelled').length,
      totalBookingAmount: bookings.reduce((sum, b) => sum + (b.bookingAmount || 0), 0),
      totalPaidAmount: bookings.reduce((sum, b) => sum + b.paidAmount, 0),
      totalPendingAmount: bookings.reduce((sum, b) => sum + (b.remainingAmount || 0), 0),
      paymentBreakdown: {
        completed: bookings.filter(b => b.paymentStatus === 'completed').length,
        partial: bookings.filter(b => b.paymentStatus === 'partial').length,
        pending: bookings.filter(b => b.paymentStatus === 'pending').length,
      },
    };

    res.json(stats);
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ============ PACKAGE MANAGEMENT ENDPOINTS ============

const PACKAGE_TYPES = ['classic', 'signature', 'royal'];

const defaultPackagesDetails = () => ({
  classic: { price: null, items: [] },
  signature: { price: null, items: [] },
  royal: { price: null, items: [] },
});

const ensurePackagesDetails = (vendor) => {
  if (!vendor.packagesDetails) {
    vendor.packagesDetails = defaultPackagesDetails();
    return vendor.packagesDetails;
  }

  PACKAGE_TYPES.forEach((type) => {
    if (!vendor.packagesDetails[type]) {
      vendor.packagesDetails[type] = { price: null, items: [] };
    } else {
      if (vendor.packagesDetails[type].price === undefined) {
        vendor.packagesDetails[type].price = null;
      }
      if (!Array.isArray(vendor.packagesDetails[type].items)) {
        vendor.packagesDetails[type].items = [];
      }
    }
  });

  return vendor.packagesDetails;
};

/**
 * Get all packagesDetails for a vendor
 * GET /vendor/packagesDetails
 */
exports.getpackagesDetails = async (req, res) => {
  try {
    const vendor = await Vendor.findById(req.user.id).select('packagesDetails');
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const packagesDetails = ensurePackagesDetails(vendor);
    if (vendor.isModified('packagesDetails')) {
      await vendor.save();
    }

    res.json({ packagesDetails });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Update a package's price
 * PUT /vendor/packagesDetails/:type
 */
exports.updatePackage = async (req, res) => {
  try {
    const { type } = req.params;
    const { price } = req.body;

    if (!PACKAGE_TYPES.includes(type)) {
      return res.status(400).json({ message: `Invalid package type. Must be one of: ${PACKAGE_TYPES.join(', ')}` });
    }

    if (price === undefined || price === null || Number.isNaN(Number(price)) || Number(price) < 0) {
      return res.status(400).json({ message: 'A valid price (0 or more) is required' });
    }

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    ensurePackagesDetails(vendor);
    vendor.packagesDetails[type].price = Number(price);
    await vendor.save();

    res.json({ message: `${type} package updated successfully`, package: vendor.packagesDetails[type] });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Add an item to a package
 * POST /vendor/packagesDetails/:type/items
 */
exports.addPackageItem = async (req, res) => {
  try {
    const { type } = req.params;
    const { name, description } = req.body;

    if (!PACKAGE_TYPES.includes(type)) {
      return res.status(400).json({ message: `Invalid package type. Must be one of: ${PACKAGE_TYPES.join(', ')}` });
    }

    if (!name || !String(name).trim()) {
      return res.status(400).json({ message: 'Item name is required' });
    }

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    ensurePackagesDetails(vendor);
    const newItem = { name: String(name).trim(), description: description ? String(description).trim() : '' };
    vendor.packagesDetails[type].items.push(newItem);
    await vendor.save();

    const addedItem = vendor.packagesDetails[type].items[vendor.packagesDetails[type].items.length - 1];
    res.status(201).json({ message: 'Item added successfully', item: addedItem });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Update an item within a package
 * PUT /vendor/packagesDetails/:type/items/:itemId
 */
exports.updatePackageItem = async (req, res) => {
  try {
    const { type, itemId } = req.params;
    const { name, description } = req.body;

    if (!PACKAGE_TYPES.includes(type)) {
      return res.status(400).json({ message: `Invalid package type. Must be one of: ${PACKAGE_TYPES.join(', ')}` });
    }

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    ensurePackagesDetails(vendor);
    const item = vendor.packagesDetails[type].items.id(itemId);
    if (!item) return res.status(404).json({ message: 'Item not found' });

    if (name !== undefined) {
      if (!String(name).trim()) return res.status(400).json({ message: 'Item name is required' });
      item.name = String(name).trim();
    }
    if (description !== undefined) item.description = String(description).trim();

    await vendor.save();
    res.json({ message: 'Item updated successfully', item });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Delete an item from a package
 * DELETE /vendor/packagesDetails/:type/items/:itemId
 */
exports.deletePackageItem = async (req, res) => {
  try {
    const { type, itemId } = req.params;

    if (!PACKAGE_TYPES.includes(type)) {
      return res.status(400).json({ message: `Invalid package type. Must be one of: ${PACKAGE_TYPES.join(', ')}` });
    }

    const vendor = await Vendor.findById(req.user.id);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    ensurePackagesDetails(vendor);
    const item = vendor.packagesDetails[type].items.id(itemId);
    if (!item) return res.status(404).json({ message: 'Item not found' });

    vendor.packagesDetails[type].items.id(itemId).deleteOne();
    await vendor.save();

    res.json({ message: 'Item deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

// ============ REVIEW ENDPOINTS ============

/**
 * Add a review to a vendor (only users can review)
 * POST /vendor/:vendorId/reviews
 */
exports.addReview = async (req, res) => {
  try {
    const { vendorId } = req.params;
    const { description, ratings } = req.body;
    const userId = req.user.id;
    const userName = req.user.name;

    if (!ratings || ratings < 1 || ratings > 10) {
      return res.status(400).json({ message: 'Ratings must be between 1 and 10' });
    }

    if (!description || !description.trim()) {
      return res.status(400).json({ message: 'Review description is required' });
    }

    const vendor = await Vendor.findById(vendorId);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const existingReview = vendor.reviews.find(
      (review) => review.userId.toString() === userId
    );

    if (existingReview) {
      return res.status(400).json({ message: 'You have already reviewed this vendor. You can only update your existing review.' });
    }

    const newReview = {
      userId,
      userName,
      description: description.trim(),
      ratings: Number(ratings),
      createdAt: new Date(),
    };

    vendor.reviews.push(newReview);
    recalculateReviewStats(vendor);
    await vendor.save();

    res.status(201).json({
      message: 'Review added successfully',
      review: vendor.reviews[vendor.reviews.length - 1],
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Get all reviews for a vendor
 * GET /vendor/:vendorId/reviews
 */
exports.getReviews = async (req, res) => {
  try {
    const { vendorId } = req.params;

    const vendor = await Vendor.findById(vendorId).select('reviews');
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const reviews = vendor.reviews.sort((a, b) => new Date(b.createdAt) - new Date(a.createdAt));

    const averageRating =
      reviews.length > 0
        ? (reviews.reduce((sum, review) => sum + review.ratings, 0) / reviews.length).toFixed(2)
        : 0;

    res.json({
      totalReviews: reviews.length,
      averageRating: parseFloat(averageRating),
      reviews,
    });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Update a review
 * PUT /vendor/:vendorId/reviews/:reviewId
 */
exports.updateReview = async (req, res) => {
  try {
    const { vendorId, reviewId } = req.params;
    const { description, ratings } = req.body;
    const userId = req.user.id;

    const vendor = await Vendor.findById(vendorId);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const review = vendor.reviews.id(reviewId);
    if (!review) return res.status(404).json({ message: 'Review not found' });

    if (review.userId.toString() !== userId) {
      return res.status(403).json({ message: 'You can only update your own review' });
    }

    if (ratings !== undefined) {
      if (ratings < 1 || ratings > 10) {
        return res.status(400).json({ message: 'Ratings must be between 1 and 10' });
      }
      review.ratings = Number(ratings);
    }

    if (description !== undefined) {
      if (!description.trim()) return res.status(400).json({ message: 'Review description is required' });
      review.description = description.trim();
    }

    recalculateReviewStats(vendor);
    await vendor.save();
    res.json({ message: 'Review updated successfully', review });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};

/**
 * Delete a review
 * DELETE /vendor/:vendorId/reviews/:reviewId
 */
exports.deleteReview = async (req, res) => {
  try {
    const { vendorId, reviewId } = req.params;
    const userId = req.user.id;

    const vendor = await Vendor.findById(vendorId);
    if (!vendor) return res.status(404).json({ message: 'Vendor not found' });

    const review = vendor.reviews.id(reviewId);
    if (!review) return res.status(404).json({ message: 'Review not found' });

    if (review.userId.toString() !== userId) {
      return res.status(403).json({ message: 'You can only delete your own review' });
    }

    vendor.reviews.id(reviewId).deleteOne();
    recalculateReviewStats(vendor);
    await vendor.save();

    res.json({ message: 'Review deleted successfully' });
  } catch (error) {
    res.status(500).json({ message: error.message });
  }
};