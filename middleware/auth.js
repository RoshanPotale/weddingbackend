const jwt = require('jsonwebtoken');
const Admin = require('../models/Admin');
const Manager = require('../models/Manager');
const Employee = require('../models/Employee');
const Vendor = require('../models/Vendor');
const User = require('../models/User');

const authMiddleware = async (req, res, next) => {
  const token = req.header('Authorization')?.replace('Bearer ', '');
  if (!token) {
    return res.status(401).json({ message: 'No token provided' });
  }
  try {
    const decoded = jwt.verify(token, process.env.JWT_SECRET);
    const accountModels = { admin: Admin, manager: Manager, employee: Employee, vendor: Vendor, user: User };
    const AccountModel = accountModels[decoded.role];
    if (!AccountModel) {
      return res.status(401).json({ message: 'Invalid account role' });
    }
    const account = await AccountModel.findById(decoded.id).select('_id status');
    if (!account) {
      return res.status(401).json({ message: 'Account no longer exists' });
    }
    if (decoded.role === 'vendor') {
      if (account.status !== 'approved') {
        return res.status(403).json({ message: 'Vendor account is not approved or has been suspended' });
      }
    } else if (account.status && account.status !== 'active') {
      return res.status(403).json({ message: 'Account is inactive or blocked' });
    }
    req.user = decoded;
    next();
  } catch (error) {
    res.status(401).json({ message: 'Invalid token' });
  }
};

module.exports = authMiddleware;