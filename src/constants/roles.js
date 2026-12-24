// src/constants/roles.js

const ROLES = {
  SUPER_ADMIN: 'Super Admin',
  ADMIN: 'Admin',
  OPPS_TEAM: 'Opps Team',
  NATIONAL_HEAD: 'National Head',
  STATE_HEAD: 'State Head',
  ZONAL_MANAGER: 'Zonal Manager',
  AREA_MANAGER: 'Area Manager',
  MANAGER: 'Manager',
  MSR: 'MSR',
  USER: 'MSR',
  ACCOUNTS: 'Accounts',
  LOGISTICS: 'Logistics'
};

const isMsrRole = (role) => {
  const normalized = String(role || '').trim().toLowerCase();
  return normalized === 'user' || normalized === 'msr';
};

const normalizeRole = (role) => {
  if (!role) return role;
  return isMsrRole(role) ? 'MSR' : String(role).trim();
};

const validRoles = Array.from(new Set([...Object.values(ROLES), 'User']));

module.exports = {
  ROLES,
  validRoles,
  isMsrRole,
  normalizeRole
};
