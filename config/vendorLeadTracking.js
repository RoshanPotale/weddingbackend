const activityTypes = Object.freeze([
  'customerViewedVendor',
  'vendorViewedCustomer',
  'vendorContactedCustomer',
  'customerContactedVendor',
]);

const cooldownSettings = {
  customerViewedVendor: ['VENDOR_LEAD_VIEW_COOLDOWN_MS', 5 * 60 * 1000],
  vendorViewedCustomer: ['VENDOR_LEAD_VIEW_COOLDOWN_MS', 5 * 60 * 1000],
  vendorContactedCustomer: ['VENDOR_LEAD_CONTACT_COOLDOWN_MS', 30 * 1000],
  customerContactedVendor: ['VENDOR_LEAD_CONTACT_COOLDOWN_MS', 30 * 1000],
};

const getActivityCooldownMs = (activityType) => {
  const setting = cooldownSettings[activityType];
  if (!setting) return 0;

  const [environmentVariable, defaultValue] = setting;
  const configuredValue = process.env[environmentVariable];
  if (configuredValue === undefined) return defaultValue;

  const cooldown = Number(configuredValue);
  return Number.isFinite(cooldown) && cooldown >= 0 ? cooldown : defaultValue;
};

module.exports = {
  activityTypes,
  getActivityCooldownMs,
};
