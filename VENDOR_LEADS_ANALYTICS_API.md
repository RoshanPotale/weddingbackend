# Vendor Leads Analytics API

These endpoints extend the existing authenticated vendor API. They use the
vendor ID from the access token and retain the existing subscription check.
Requests require an approved vendor with an active subscription.

## Endpoints

### `GET /vendor/leads/summary`

Returns aggregated counts for the authenticated vendor. Optional
`activityType`, `startDate`, `endDate`, and `search` filters are supported.
Date-only `endDate` values include the entire UTC day.

```http
GET /vendor/leads/summary?startDate=2026-12-01&endDate=2026-12-31
Authorization: Bearer <vendor-token>
```

```json
{
  "success": true,
  "summary": {
    "totalCustomers": 2,
    "totalProfileViews": 20,
    "totalContactClicks": 10,
    "totalVendorProfileViews": 1,
    "totalVendorContactClicks": 0,
    "totalRequirements": 1,
    "totalActivities": 31
  }
}
```

### `GET /vendor/leads/customers`

Groups matching activity records by customer and returns a paginated customer
list. Supported query parameters:

| Parameter | Default | Description |
| --- | --- | --- |
| `page` | `1` | 1-based page number |
| `limit` | `20` | Page size, maximum `100` |
| `search` | — | Case-insensitive customer name or normalized phone search |
| `activityType` | — | One of the four activity types listed below |
| `hasRequirements` | — | `true` for customers with requirements, `false` for customers without them |
| `startDate` | — | Inclusive activity date, ISO date or timestamp |
| `endDate` | — | Inclusive activity date, ISO date or timestamp |
| `sortBy` | `recentlyActive` | `mostActive`, `recentlyActive`, or `oldestActivity` |

```http
GET /vendor/leads/customers?page=1&limit=20&search=roshan&activityType=customerContactedVendor&sortBy=mostActive
Authorization: Bearer <vendor-token>
```

The response contains a `summary` for all matching activity records (before
pagination), `pagination`, and the current page of `customers`. Customer
objects do not include activity history.

```json
{
  "success": true,
  "summary": {
    "totalCustomers": 1,
    "totalProfileViews": 0,
    "totalContactClicks": 2,
    "totalVendorProfileViews": 0,
    "totalVendorContactClicks": 0,
    "totalRequirements": 1,
    "totalActivities": 2
  },
  "pagination": {
    "currentPage": 1,
    "totalPages": 1,
    "totalCustomers": 1,
    "hasMore": false
  },
  "customers": [
    {
      "customerIdentifier": "phone-09665006624",
      "customerName": "ROSHAN POTALE",
      "customerPhone": "09665006624",
      "profileViews": 0,
      "contactClicks": 2,
      "vendorProfileViews": 0,
      "vendorContactClicks": 0,
      "requirementCount": 1,
      "leadCount": 1,
      "totalActivities": 2,
      "firstActivity": "2026-12-06T21:53:51.414Z",
      "lastActivity": "2026-12-20T17:33:47.514Z"
    }
  ]
}
```

The four activity types are `customerViewedVendor`,
`customerContactedVendor`, `vendorViewedCustomer`, and
`vendorContactedCustomer`. Phone numbers are normalized to digits for grouping.
For records without a phone, the grouping uses an associated customer ID when
available. Historical records without either are kept separate by activity ID
(or array position for legacy records without subdocument IDs); names alone are
never treated as unique customer identifiers.

### `GET /vendor/leads/customers/:customerIdentifier/activities`

Returns one customer's activity history in reverse chronological order.
`page` and `limit` use the same defaults and maximum as the grouped endpoint.
Pass the `customerIdentifier` returned by that endpoint as one URL path segment.

```http
GET /vendor/leads/customers/phone-09665006624/activities?page=1&limit=20
Authorization: Bearer <vendor-token>
```

```json
{
  "success": true,
  "customer": {
    "customerName": "ROSHAN POTALE",
    "customerPhone": "09665006624"
  },
  "pagination": {
    "currentPage": 1,
    "totalPages": 2,
    "totalRecords": 24,
    "hasMore": true
  },
  "activities": [
    {
      "_id": "675f00000000000000000001",
      "contactType": "customerViewedVendor",
      "contactDate": "2026-12-20T17:33:47.514Z",
      "requirementId": null,
      "leadId": null
    }
  ]
}
```

Invalid filters and pagination return `400`; unknown customer identifiers return
`404`; unauthenticated, non-vendor, or inactive-subscription requests are
rejected by the existing middleware and subscription policy.

## Tracking and compatibility

`vendorLeads` remains an embedded array. Existing activity documents are not
deleted or migrated. New activity subdocuments may include an optional
`customerId`; historical records continue to group by normalized phone where
possible.

Activity tracking now appends separate event records instead of replacing an
existing record for the same requirement. A conditional atomic update on the
vendor document suppresses same-type activities for the same identifiable
customer inside the cooldown; concurrent requests cannot both append inside
that window. Different event types are counted independently. Records without
a phone, customer ID, lead ID, or requirement ID cannot be safely deduplicated
and are retained rather than merged by name.

Cooldown environment variables (milliseconds):

| Variable | Default | Activity types |
| --- | ---: | --- |
| `VENDOR_LEAD_VIEW_COOLDOWN_MS` | `300000` | Customer/vendor profile views |
| `VENDOR_LEAD_CONTACT_COOLDOWN_MS` | `30000` | Customer/vendor contact clicks |

Set either value to `0` to disable its cooldown. Invalid values use the default.

All new analytics routes are behind the existing vendor authentication and role
middleware and use only `req.user.id`; clients cannot select another vendor.
They also retain the active-subscription check used by the existing leads API.
Public vendor responses no longer include the private `vendorLeads` array.
Existing `GET /vendor/leads` and other lead APIs remain available.

## Indexes and scale

The analytics pipeline first matches the authenticated vendor by `_id` (already
indexed by MongoDB), then unwinds and groups that vendor's embedded activity
records in MongoDB. No new index is added: a multikey index on embedded activity
fields would not avoid unwinding the one vendor document and would add write
overhead. The embedded design remains subject to MongoDB's 16 MB document limit;
if a vendor approaches that limit, activity records should be migrated to a
separate collection with a vendor/customer/date compound index and a backfill
plan rather than silently changing the existing schema now.

## Verification

With an active vendor token, verify:

1. `/vendor/leads/summary` totals match the grouped endpoint's unpaginated
   summary.
2. The same customer with phone formatting variations appears once.
3. Same-name records with different phones appear separately; phone-less
   historical records are not merged based on name.
4. Duplicate `requirementId` and `leadId` values count once per customer.
5. Search, activity type, date range, sort, and pagination combine correctly.
6. History pages are descending by `contactDate`, have correct metadata, and
   contain only one customer's records.
7. Repeating the same view within five minutes or contact within 30 seconds
   creates no additional activity; after the configured cooldown it does.
   Concurrent identical requests should still create at most one record.
8. A non-vendor, unauthenticated caller, or expired vendor subscription cannot
   access analytics; request parameters cannot select another vendor.
9. Public vendor listing/details responses do not contain `vendorLeads`.

The aggregations use MongoDB 4.2+ expression operators.
