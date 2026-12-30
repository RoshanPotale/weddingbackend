const mongoose = require("mongoose");

const vendorSchema = new mongoose.Schema(
  {
    businessName: {
      type: String,
      required: true,
    },
    ownerName: {
      type: String,
      required: true,
    },
    phone: {
      type: String,
      required: true,
    },
    email: {
      type: String,
      required: true,
      unique: true,
    },
    password: {
      type: String,
      required: true,
    },
    whatsapp: {
      type: String,
    },
    addressLine: {
      type: String,
      required: true,
    },
    landmark: {
      type: String,
    },
    village: {
      type: String,
      required: true,
    },
    city: {
      type: String,
      required: true,
    },
    district: {
      type: String,
      required: true,
    },
    state: {
      type: String,
      required: true,
    },
    country: {
      type: String,
      required: true,
    },
    pincode: {
      type: String,
      required: true,
      match: /^[1-9][0-9]{5}$/,
    },
    category: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Category",
      required: true,
    },
    subCategory: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "SubCategory",
      required: false,
    },
    experience: {
      type: Number,
      required: false,
    },
    teamSize: {
      type: Number,
      required: false,
    },
    description: {
      type: String,
    },
    // Social Media Links
    instagram: {
      type: String,
    },
    facebook: {
      type: String,
    },
    youtube: {
      type: String,
    },
    linkedin: {
      type: String,
    },
    twitter: {
      type: String,
    },
    pricingRange: {
      type: Number,
      required: false,
    },
    maximumCapacity: {
      type: Number,
    },
    perPlateCharge: {
      veg: {
        type: Number,
      },
      nonVeg: {
        type: Number,
      },
    },
    profileImage: {
      type: String, // Cloudinary URL
    },
    introVideo: {
      type: String, // Cloudinary URL
    },
    portfolioImages: [
      {
        type: String, // Cloudinary URLs
      },
    ],

    weddingsCovered: {
      type: Number,
    },
    responseTime: {
      type: String,
    },
    services: [
      {
        name: {
          type: String,
        },
        price: {
          type: Number,
          required: false,
        },
        description: {
          type: String,
          default: "",
        },
      },
    ],

    faqs: [
      {
        question: String,
        answer: String,
      },
    ],
    // Documents - Store document IDs and URLs

    gpsLocationUrl: {
      type: String, // Google Maps URL
    },
    location: {
      type: {
        type: String,
        enum: ["Point"],
        default: "Point",
      },
      coordinates: {
        type: [Number],
        default: undefined,
        validate: {
          validator: function (coordinates) {
            if (!coordinates) return true;
            return coordinates.length === 2 &&
              coordinates[0] >= -180 && coordinates[0] <= 180 &&
              coordinates[1] >= -90 && coordinates[1] <= 90 &&
              !(coordinates[0] === 0 && coordinates[1] === 0);
          },
          message: "location.coordinates must be [longitude, latitude] within valid ranges",
        },
      },
    },

    slug: {
      type: String,
      unique: true,
    },

    isDestinationWeddingAvailable: {
      type: Boolean,
      default: false,
    },
    availabilityCalendar: {
      type: Boolean,
      default: true,
    },

    // Documents with ID and URL
    aadhaarDocument: {
      documentId: String, // Aadhaar ID number
      documentUrl: String, // Cloudinary URL
    },
    panDocument: {
      documentId: String, // PAN ID number
      documentUrl: String, // Cloudinary URL
    },
    gstDocument: {
      documentId: String, // GST ID number
      documentUrl: String, // Cloudinary URL
    },
    // Relationships
    createdByEmployeeId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Employee",
    },
    managerId: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Manager",
    },
    // Status
    status: {
      type: String,
      enum: ["pending", "approved", "rejected", "suspended"],
      default: "pending",
    },
    rejectionReason: String,
    suspensionReason: String,
    statusHistory: [
      {
        status: String,
        reason: String,
        changedBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Admin",
        },
        changedAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],
    verificationStatus: {
      type: String,
      enum: ["pending", "verified", "rejected"],
      default: "pending",
    },
    verificationReason: String,
    verifiedBy: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Admin",
    },
    verifiedAt: Date,
    approvedByAdmin: {
      type: mongoose.Schema.Types.ObjectId,
      ref: "Admin",
    },
    // Subscription
    subscriptionPlan: {
      type: String,
    },
    subscriptionStartDate: {
      type: Date,
    },
    subscriptionEndDate: {
      type: Date,
    },
    subscriptionStatus: {
      type: String,
      enum: ["inactive", "active", "expired"],
      default: "inactive",
    },
    subscriptionAmount: {
      type: Number,
      default: 0,
    },
    subscriptionHistory: [
      {
        plan: String,
        amount: Number,
        startDate: Date,
        endDate: Date,
        status: String,
        paymentStatus: {
          type: String,
          enum: ["pending", "paid", "failed", "refunded", "complimentary"],
          default: "pending",
        },
        remarks: String,
        transactionReference: String,
        paymentMethod: String,
        createdBy: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Admin",
        },
        createdAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],
    // Vendor Visibility
    isFeatured: {
      type: Boolean,
      default: false,
    },
    featuredOrder: {
      type: Number,
      default: 9999,
    },
    // Vendor Ranking
    averageRating: {
      type: Number,
      default: 0,
    },
    reviewsCount: {
      type: Number,
      default: 0,
    },
    profileCompletionPercentage: {
      type: Number,
      default: 0,
    },
    isVerified: {
      type: Boolean,
      default: false,
    },
    // Leads
    leadsCount: {
      type: Number,
      default: 0,
    },
    vendorLeads: [
      {
        customerId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
        },
        requirementId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Requirement",
        },
        leadId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "Lead",
        },
        customerName: {
          type: String,
        },
        customerPhone: {
          type: String,
        },
        contactDate: {
          type: Date,
          default: Date.now,
        },
        contactType: {
          type: String,
          enum: [
            "customerViewedVendor",
            "vendorViewedCustomer",
            "vendorContactedCustomer",
            "customerContactedVendor",
          ],
          required: true,
        },
      },
    ],
    // Reviews - Only users can write reviews
    reviews: [
      {
        userId: {
          type: mongoose.Schema.Types.ObjectId,
          ref: "User",
          required: true,
        },
        userName: {
          type: String,
          required: true,
        },
        description: {
          type: String,
          required: true,
        },
        ratings: {
          type: Number,
          required: true,
          min: 1,
          max: 10,
        },
        createdAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],
    // Category specific fields
    categorySpecificFields: {
      type: mongoose.Schema.Types.Mixed, // For dynamic fields like photographer services, makeup prices, etc.
    },

    // Booking Details
    bookings: [
      {
        bookingDate: {
          type: Date,
          required: true,
        },
        customerName: {
          type: String,
          required: true,
        },
        contactNumber: {
          type: String,
          required: true,
        },
        bookingFrom: {
          type: String,
          required: true,
        },
        bookingAmount: {
          type: Number,
          default: null,
        },
        paidAmount: {
          type: Number,
          default: 0,
        },
        remainingAmount: {
          type: Number,
          default: null,
        },
        paymentStatus: {
          type: String,
          enum: ["pending", "partial", "completed"],
          default: "pending",
        },
        paymentHistory: [
          {
            paymentDate: {
              type: Date,
              default: Date.now,
            },
            amountPaid: {
              type: Number,
              required: true,
            },
            paymentMethod: {
              type: String,
              enum: ["cash", "card", "upi", "bank_transfer", "cheque"],
              default: "cash",
            },
            transactionId: {
              type: String,
            },
            notes: {
              type: String,
            },
          },
        ],
        bookingStatus: {
          type: String,
          enum: ["upcoming", "completed", "cancelled"],
          default: "upcoming",
        },
        eventDate: {
          type: Date,
        },
        eventLocation: {
          type: String,
        },
        notes: {
          type: String,
        },
        createdAt: {
          type: Date,
          default: Date.now,
        },
        updatedAt: {
          type: Date,
          default: Date.now,
        },
      },
    ],
    // Packages - For vendors offering packages (e.g., wedding planners, caterers)
    packagesDetails: {
      classic: {
        price: {
          type: Number,
          default: null,
        },
        items: [
          {
            name: {
              type: String,
              required: true,
            },
            description: {
              type: String,
              default: "",
            },
          },
        ],
      },

      signature: {
        price: {
          type: Number,
          default: null,
        },
        items: [
          {
            name: {
              type: String,
              required: true,
            },
            description: {
              type: String,
              default: "",
            },
          },
        ],
      },

      royal: {
        price: {
          type: Number,
          default: null,
        },
        items: [
          {
            name: {
              type: String,
              required: true,
            },
            description: {
              type: String,
              default: "",
            },
          },
        ],
      },
    },

    role: {
      type: String,
      default: "vendor",
    },
  },
  { timestamps: true },
);

vendorSchema.index({ location: "2dsphere" });

vendorSchema.pre("validate", function () {
  if (!this.slug && this.businessName) {
    const businessSlug = this.businessName
      .toLowerCase()
      .trim()
      .replace(/[^a-z0-9]+/g, "-")
      .replace(/^-|-$/g, "");
    this.slug = `${businessSlug || "vendor"}-${this._id}`;
  }
});

module.exports = mongoose.model("Vendor", vendorSchema);
