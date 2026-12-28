const mongoose = require('mongoose');
const { activityTypes: ACTIVITY_TYPES } = require('../config/vendorLeadTracking');

const normalizedPhoneExpression = {
  $let: {
    vars: {
      phone: {
        $convert: {
          input: { $ifNull: ['$vendorLeads.customerPhone', ''] },
          to: 'string',
          onError: '',
          onNull: '',
        },
      },
    },
    in: {
      $reduce: {
        input: { $range: [0, { $strLenCP: '$$phone' }] },
        initialValue: '',
        in: {
          $let: {
            vars: { character: { $substrCP: ['$$phone', '$$this', 1] } },
            in: {
              $cond: [
                { $in: ['$$character', ['0', '1', '2', '3', '4', '5', '6', '7', '8', '9']] },
                { $concat: ['$$value', '$$character'] },
                '$$value',
              ],
            },
          },
        },
      },
    },
  },
};

const getBaseStages = (vendorId) => [
  { $match: { _id: vendorId } },
  {
    $unwind: {
      path: '$vendorLeads',
      includeArrayIndex: 'activityIndex',
    },
  },
  {
    $addFields: {
      normalizedPhone: normalizedPhoneExpression,
    },
  },
  {
    $addFields: {
      customerIdentifier: {
        $switch: {
          branches: [
            {
              case: { $ne: ['$normalizedPhone', ''] },
              then: { $concat: ['phone-', '$normalizedPhone'] },
            },
            {
              case: {
                $ne: [{ $ifNull: ['$vendorLeads.customerId', null] }, null],
              },
              then: {
                $concat: [
                  'user-',
                  { $toString: '$vendorLeads.customerId' },
                ],
              },
            },
            {
              case: {
                $ne: [{ $ifNull: ['$vendorLeads._id', null] }, null],
              },
              then: {
                $concat: ['activity-', { $toString: '$vendorLeads._id' }],
              },
            },
          ],
          default: {
            $concat: ['row-', { $toString: '$activityIndex' }],
          },
        },
      },
    },
  },
];

const getSummaryStages = (hasRequirements) => {
  const stages = [{
    $group: {
      _id: '$customerIdentifier',
      profileViews: {
        $sum: { $cond: [{ $eq: ['$vendorLeads.contactType', 'customerViewedVendor'] }, 1, 0] },
      },
      contactClicks: {
        $sum: { $cond: [{ $eq: ['$vendorLeads.contactType', 'customerContactedVendor'] }, 1, 0] },
      },
      vendorProfileViews: {
        $sum: { $cond: [{ $eq: ['$vendorLeads.contactType', 'vendorViewedCustomer'] }, 1, 0] },
      },
      vendorContactClicks: {
        $sum: { $cond: [{ $eq: ['$vendorLeads.contactType', 'vendorContactedCustomer'] }, 1, 0] },
      },
      requirementIds: {
        $addToSet: '$vendorLeads.requirementId',
      },
      totalActivities: { $sum: 1 },
    },
  }];

  if (hasRequirements !== undefined) {
    stages.push({
      $match: {
        $expr: {
          [hasRequirements ? '$gt' : '$eq']: [
            { $size: { $setDifference: ['$requirementIds', [null]] } },
            0,
          ],
        },
      },
    });
  }

  stages.push({
    $group: {
      _id: null,
      totalCustomers: { $sum: 1 },
      totalProfileViews: { $sum: '$profileViews' },
      totalContactClicks: { $sum: '$contactClicks' },
      totalVendorProfileViews: { $sum: '$vendorProfileViews' },
      totalVendorContactClicks: { $sum: '$vendorContactClicks' },
      requirementIdSets: { $push: '$requirementIds' },
      totalActivities: { $sum: '$totalActivities' },
    },
  }, {
    $project: {
      _id: 0,
      totalCustomers: 1,
      totalProfileViews: 1,
      totalContactClicks: 1,
      totalVendorProfileViews: 1,
      totalVendorContactClicks: 1,
      totalRequirements: {
        $size: {
          $setDifference: [
            {
              $reduce: {
                input: '$requirementIdSets',
                initialValue: [],
                in: { $setUnion: ['$$value', '$$this'] },
              },
            },
            [null],
          ],
        },
      },
      totalActivities: 1,
    },
  });

  return stages;
};

const getCustomerGroups = (sortBy, hasRequirements) => {
  const sort = sortBy === 'mostActive'
    ? { totalActivities: -1, lastActivity: -1, customerIdentifier: 1 }
    : sortBy === 'oldestActivity'
      ? { firstActivity: 1, customerIdentifier: 1 }
      : { lastActivity: -1, customerIdentifier: 1 };

  const stages = [
    {
      $group: {
        _id: '$customerIdentifier',
        customerId: { $first: '$vendorLeads.customerId' },
        customerActivityId: { $first: '$vendorLeads._id' },
        customerName: { $first: '$vendorLeads.customerName' },
        customerPhone: { $first: '$vendorLeads.customerPhone' },
        profileViews: {
          $sum: { $cond: [{ $eq: ['$vendorLeads.contactType', 'customerViewedVendor'] }, 1, 0] },
        },
        contactClicks: {
          $sum: { $cond: [{ $eq: ['$vendorLeads.contactType', 'customerContactedVendor'] }, 1, 0] },
        },
        vendorProfileViews: {
          $sum: { $cond: [{ $eq: ['$vendorLeads.contactType', 'vendorViewedCustomer'] }, 1, 0] },
        },
        vendorContactClicks: {
          $sum: { $cond: [{ $eq: ['$vendorLeads.contactType', 'vendorContactedCustomer'] }, 1, 0] },
        },
        requirementIds: {
          $addToSet: '$vendorLeads.requirementId',
        },
        leadIds: {
          $addToSet: '$vendorLeads.leadId',
        },
        totalActivities: { $sum: 1 },
        firstActivity: { $min: '$vendorLeads.contactDate' },
        lastActivity: { $max: '$vendorLeads.contactDate' },
      },
    },
    {
      $project: {
        _id: 0,
        customerIdentifier: '$_id',
        customerId: 1,
        customerActivityId: 1,
        customerName: 1,
        customerPhone: 1,
        profileViews: 1,
        contactClicks: 1,
        vendorProfileViews: 1,
        vendorContactClicks: 1,
        requirementCount: {
          $size: { $setDifference: ['$requirementIds', [null]] },
        },
        leadCount: {
          $size: { $setDifference: ['$leadIds', [null]] },
        },
        totalActivities: 1,
        firstActivity: 1,
        lastActivity: 1,
      },
    },
  ];
  if (hasRequirements !== undefined) {
    stages.push({
      $match: {
        requirementCount: hasRequirements ? { $gt: 0 } : 0,
      },
    });
  }
  return sortBy ? [...stages, { $sort: sort }] : stages;
};

const buildGroupedCustomersPipeline = (
  vendorId,
  filters,
  page,
  limit,
  sortBy,
  hasRequirements
) => [
  ...getBaseStages(vendorId),
  ...(filters.length ? [{ $match: { $and: filters } }] : []),
  {
    $facet: {
      summary: getSummaryStages(hasRequirements),
      metadata: [
        ...getCustomerGroups(undefined, hasRequirements),
        { $count: 'totalCustomers' },
      ],
      customers: [
        ...getCustomerGroups(sortBy, hasRequirements),
        { $skip: (page - 1) * limit },
        { $limit: limit },
      ],
    },
  },
];

const buildSummaryPipeline = (vendorId, filters, hasRequirements) => [
  ...getBaseStages(vendorId),
  ...(filters.length ? [{ $match: { $and: filters } }] : []),
  ...getSummaryStages(hasRequirements),
];

const parseCustomerIdentifier = (identifier) => {
  const phoneMatch = /^phone-(\d{1,32})$/.exec(identifier);
  if (phoneMatch) {
    return {
      $expr: { $eq: ['$normalizedPhone', phoneMatch[1]] },
    };
  }

  const userMatch = /^user-([a-f\d]{24})$/i.exec(identifier);
  if (userMatch) {
    return {
      'vendorLeads.customerId': new mongoose.Types.ObjectId(userMatch[1]),
    };
  }

  const activityMatch = /^activity-([a-f\d]{24})$/i.exec(identifier);
  if (activityMatch) {
    return {
      'vendorLeads._id': new mongoose.Types.ObjectId(activityMatch[1]),
    };
  }

  const rowMatch = /^row-(\d+)$/.exec(identifier);
  if (rowMatch) {
    return { activityIndex: Number(rowMatch[1]) };
  }

  return null;
};

const buildCustomerHistoryPipeline = (vendorId, identifierMatch, page, limit) => [
  ...getBaseStages(vendorId),
  { $match: identifierMatch },
  {
    $facet: {
      metadata: [{ $count: 'totalRecords' }],
      customer: [
        { $sort: { 'vendorLeads.contactDate': -1, 'vendorLeads._id': -1 } },
        { $limit: 1 },
        {
          $project: {
            _id: 0,
            customerName: '$vendorLeads.customerName',
            customerPhone: '$vendorLeads.customerPhone',
          },
        },
      ],
      activities: [
        { $sort: { 'vendorLeads.contactDate': -1, 'vendorLeads._id': -1 } },
        { $skip: (page - 1) * limit },
        { $limit: limit },
        {
          $project: {
            _id: '$vendorLeads._id',
            contactType: '$vendorLeads.contactType',
            contactDate: '$vendorLeads.contactDate',
            requirementId: { $ifNull: ['$vendorLeads.requirementId', null] },
            leadId: { $ifNull: ['$vendorLeads.leadId', null] },
          },
        },
      ],
    },
  },
];

module.exports = {
  ACTIVITY_TYPES,
  buildGroupedCustomersPipeline,
  buildSummaryPipeline,
  parseCustomerIdentifier,
  buildCustomerHistoryPipeline,
};
