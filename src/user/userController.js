const { Op } = require('sequelize');
const { isMsrRole, normalizeRole, validRoles } = require('../constants/roles');

const ensuredRoleConstraintDbs = new WeakSet();

const ensureUsersRoleConstraint = async (sequelize) => {
  if (!sequelize || ensuredRoleConstraintDbs.has(sequelize)) return;
  try {
    const [rows] = await sequelize.query(`
      SELECT pg_get_constraintdef(c.oid) AS def
      FROM pg_constraint c
      JOIN pg_class t ON c.conrelid = t.oid
      WHERE t.relname = 'users'
        AND c.conname = 'users_role_check'
        AND pg_table_is_visible(t.oid)
      LIMIT 1;
    `);
    const def = rows && rows[0] ? String(rows[0].def || '') : '';
    const hasAllRoles = validRoles.every((r) => def.includes(`'${r}'`));
    if (!rows || rows.length === 0 || !hasAllRoles) {
      const rolesSql = validRoles.map((r) => `'${r.replace(/'/g, "''")}'`).join(', ');
      await sequelize.query(`
        DO $$
        BEGIN
          IF EXISTS (
            SELECT 1 FROM pg_constraint c
            JOIN pg_class t ON c.conrelid = t.oid
            WHERE t.relname = 'users'
              AND c.conname = 'users_role_check'
              AND pg_table_is_visible(t.oid)
          ) THEN
            ALTER TABLE users DROP CONSTRAINT users_role_check;
          END IF;
          ALTER TABLE users ADD CONSTRAINT users_role_check CHECK (role IN (${rolesSql}));
        END $$;
      `);
    }
    ensuredRoleConstraintDbs.add(sequelize);
  } catch (err) {
    console.warn('Could not ensure users_role_check constraint:', err.message);
  }
};

// Helper function to check if user is online (last location within 15 minutes)
const isUserOnline = (lastTimestamp) => {
  if (!lastTimestamp) return false;
  const now = new Date();
  const lastUpdate = new Date(lastTimestamp);
  const diffMinutes = (now - lastUpdate) / (1000 * 60);
  return diffMinutes <= 15; // Consider online if updated within 15 minutes
};

// GET users by state
const getUsersByState = async (req, res) => {
  try {
    const { stateId } = req.params;

    // Validate stateId parameter
    if (!stateId) {
      return res.status(400).json({
        success: false,
        message: 'State ID parameter is required'
      });
    }

    // Get the User and HeadOffice models from app context
    const { User, HeadOffice, State } = req.app.get('models');
    const sequelize = req.app.get('sequelize');

    const t0 = Date.now();

    // OPTIMIZED: Use a single query with OR condition
    const users = await sequelize.query(
      `
      SELECT DISTINCT u.*
      FROM users u
      LEFT JOIN user_head_offices uho ON u.id = uho.user_id
      LEFT JOIN head_offices ho ON uho.head_office_id = ho.id
      WHERE u.is_active = true
        AND (u.state_id = :stateId OR ho.state_id = :stateId)
      ORDER BY u.created_at DESC
      `,
      {
        replacements: { stateId },
        type: sequelize.QueryTypes.SELECT
      }
    );

    const t1 = Date.now();
    console.log(`Found ${users.length} users by state in ${t1 - t0}ms`);

    // Fetch head offices for these users
    const userIds = users.map(u => u.id);
    let headOfficesMap = {};

    if (userIds.length > 0) {
      const headOfficesData = await sequelize.query(
        `
        SELECT uho.user_id, ho.*
        FROM user_head_offices uho
        JOIN head_offices ho ON uho.head_office_id = ho.id
        WHERE uho.user_id IN (:userIds)
        `,
        {
          replacements: { userIds },
          type: sequelize.QueryTypes.SELECT
        }
      );

      // Group head offices by user_id
      headOfficesData.forEach(row => {
        if (!headOfficesMap[row.user_id]) {
          headOfficesMap[row.user_id] = [];
        }
        headOfficesMap[row.user_id].push({
          id: row.id,
          name: row.name,
          stateId: row.state_id,
          pincode: row.pincode,
          isActive: row.is_active,
          createdAt: row.created_at,
          updatedAt: row.updated_at
        });
      });
    }

    const t2 = Date.now();
    console.log(`Fetched head offices in ${t2 - t1}ms, total: ${t2 - t0}ms`);

    // Transform users to match MongoDB format
    const transformedUsers = users.map(user => {
      // Convert snake_case to camelCase
      const transformedUser = {
        _id: user.id,
        id: user.id,
        employeeCode: user.employee_code,
        name: user.name,
        email: user.email,
        mobileNumber: user.mobile_number,
        gender: user.gender,
        religion: user.religion,
        role: user.role,
        state: user.state_id,
        salaryAmount: user.salary_amount,
        dateOfBirth: user.date_of_birth,
        dateOfJoining: user.date_of_joining,
        bankDetails: user.bank_details,
        legalDocuments: user.legal_documents,
        emergencyContact: user.emergency_contact,
        reference: user.reference,
        isActive: user.is_active,
        emailVerified: user.email_verified,
        otp: user.otp,
        otpExpire: user.otp_expire,
        createdAt: user.created_at,
        updatedAt: user.updated_at,
        branch: user.branch_id,
        department: user.department_id,
        employmentType: user.employment_type_id,
        addressId: user.address_id,
        designation: user.designation ? { id: user.designation.id, _id: user.designation.id, name: user.designation.name } : (user.designation_id || null),
        designationId: user.designation_id,
        designationName: user.designation?.name || null,
        Designation: user.designation ? { id: user.designation.id, _id: user.designation.id, name: user.designation.name } : null,
        masterAddress: user.masterAddress ? {
          id: user.masterAddress.id,
          addressName: user.masterAddress.address_name,
          addressLine1: user.masterAddress.address_line_1,
          addressLine2: user.masterAddress.address_line_2,
          areaLocality: user.masterAddress.area_locality,
          postOffice: user.masterAddress.post_office,
          district: user.masterAddress.district,
          state: user.masterAddress.state,
          pincode: user.masterAddress.pincode,
          contactPersonName: user.masterAddress.contact_person_name,
          contactNumber: user.masterAddress.contact_number
        } : null
      };

      // Add headOffices array from map
      transformedUser.headOffices = headOfficesMap[user.id] || [];

      return transformedUser;
    });

    res.json({
      success: true,
      data: transformedUsers,
      pagination: {
        currentPage: 1,
        totalPages: 1,
        totalCount: transformedUsers.length,
        limit: transformedUsers.length,
        hasNext: false,
        hasPrev: false
      },
      filters: {
        stateId: stateId
      }
    });
  } catch (error) {
    console.error('Error fetching users by state:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET users by role
const getUsersByRole = async (req, res) => {
  try {
    const { role } = req.params;

    // Validate role parameter
    if (!role) {
      return res.status(400).json({
        success: false,
        message: 'Role parameter is required'
      });
    }

    // Get the User model from app context
    const { User, HeadOffice } = req.app.get('models');
    const sequelize = req.app.get('sequelize');

    const t0 = Date.now();

    // Find users with the specified role (treat 'User' and 'MSR' equivalently)
    const roleFilterCondition = isMsrRole(role) ? { [Op.in]: ['MSR', 'User'] } : role;
    const users = await User.findAll({
      where: {
        role: roleFilterCondition,
        is_active: true
      },
      attributes: { exclude: ['password_hash'] }, // Don't send password
      include: [
        {
          model: req.app.get('models').Address,
          as: 'masterAddress'
        }
      ],
      order: [['created_at', 'DESC']]
    });

    const t1 = Date.now();
    console.log(`Found ${users.length} users by role in ${t1 - t0}ms`);

    // Fetch head offices for these users in a separate optimized query
    const userIds = users.map(u => u.id);
    let headOfficesMap = {};

    if (userIds.length > 0) {
      const headOfficesData = await sequelize.query(
        `
        SELECT uho.user_id, ho.*
        FROM user_head_offices uho
        JOIN head_offices ho ON uho.head_office_id = ho.id
        WHERE uho.user_id IN (:userIds)
        `,
        {
          replacements: { userIds },
          type: sequelize.QueryTypes.SELECT
        }
      );

      // Group head offices by user_id
      headOfficesData.forEach(row => {
        if (!headOfficesMap[row.user_id]) {
          headOfficesMap[row.user_id] = [];
        }
        headOfficesMap[row.user_id].push({
          id: row.id,
          name: row.name,
          stateId: row.state_id,
          pincode: row.pincode,
          isActive: row.is_active,
          createdAt: row.created_at,
          updatedAt: row.updated_at
        });
      });
    }

    let managersMap = {};
    let areaManagersMap = {};
    let subordinatesMap = {};

    if (userIds.length > 0) {
      try {
        const { UserManager } = req.app.get('models');
        const userManagersData = await UserManager.findAll({
          where: {
            [Op.or]: [
              { user_id: { [Op.in]: userIds } },
              { manager_id: { [Op.in]: userIds } }
            ]
          },
          include: [
            {
              model: User,
              as: 'userManagerManager',
              attributes: ['id', 'name', 'email', 'role', 'employee_code']
            },
            {
              model: User,
              as: 'userManagerUser',
              attributes: ['id', 'name', 'email', 'role', 'employee_code']
            }
          ]
        });

        userManagersData.forEach(um => {
          if (um.userManagerManager && userIds.includes(um.user_id)) {
            const managerObj = {
              _id: um.userManagerManager.id,
              id: um.userManagerManager.id,
              name: um.userManagerManager.name,
              email: um.userManagerManager.email,
              role: um.userManagerManager.role,
              employeeCode: um.userManagerManager.employee_code
            };
            if (!managersMap[um.user_id]) {
              managersMap[um.user_id] = [];
            }
            managersMap[um.user_id].push(managerObj);

            if (um.manager_type === 'area_manager') {
              if (!areaManagersMap[um.user_id]) {
                areaManagersMap[um.user_id] = [];
              }
              areaManagersMap[um.user_id].push(managerObj);
            }
          }

          if (um.userManagerUser && userIds.includes(um.manager_id)) {
            const subObj = {
              _id: um.userManagerUser.id,
              id: um.userManagerUser.id,
              name: um.userManagerUser.name,
              email: um.userManagerUser.email,
              role: um.userManagerUser.role,
              employeeCode: um.userManagerUser.employee_code
            };
            if (!subordinatesMap[um.manager_id]) {
              subordinatesMap[um.manager_id] = [];
            }
            subordinatesMap[um.manager_id].push(subObj);
          }
        });
      } catch (umError) {
        console.error('Error fetching user managers in getUsersByRole:', umError);
      }
    }

    const t2 = Date.now();
    console.log(`Fetched head offices & managers in ${t2 - t1}ms, total: ${t2 - t0}ms`);

    // Transform users to match MongoDB format
    const transformedUsers = users.map(user => {
      // Convert snake_case to camelCase
      const transformedUser = {
        _id: user.id,
        id: user.id,
        employeeCode: user.employee_code,
        name: user.name,
        email: user.email,
        mobileNumber: user.mobile_number,
        gender: user.gender,
        religion: user.religion,
        role: user.role,
        state: user.state_id, // This should be the state ID
        salaryAmount: user.salary_amount,
        dateOfBirth: user.date_of_birth,
        dateOfJoining: user.date_of_joining,
        bankDetails: user.bank_details,
        legalDocuments: user.legal_documents,
        emergencyContact: user.emergency_contact,
        reference: user.reference,
        isActive: user.is_active,
        emailVerified: user.email_verified,
        otp: user.otp,
        otpExpire: user.otp_expire,
        createdAt: user.created_at,
        updatedAt: user.updated_at,
        branch: user.branch_id,
        department: user.department_id,
        employmentType: user.employment_type_id,
        addressId: user.address_id,
        designation: user.designation ? { id: user.designation.id, _id: user.designation.id, name: user.designation.name } : (user.designation_id || null),
        designationId: user.designation_id,
        designationName: user.designation?.name || null,
        Designation: user.designation ? { id: user.designation.id, _id: user.designation.id, name: user.designation.name } : null,
        masterAddress: user.masterAddress ? {
          id: user.masterAddress.id,
          addressName: user.masterAddress.address_name,
          addressLine1: user.masterAddress.address_line_1,
          addressLine2: user.masterAddress.address_line_2,
          areaLocality: user.masterAddress.area_locality,
          postOffice: user.masterAddress.post_office,
          district: user.masterAddress.district,
          state: user.masterAddress.state,
          pincode: user.masterAddress.pincode,
          contactPersonName: user.masterAddress.contact_person_name,
          contactNumber: user.masterAddress.contact_number
        } : null
      };

      // Add headOffices array from map
      transformedUser.headOffices = headOfficesMap[user.id] || [];

      // Add managers/areaManagers/subordinates
      transformedUser.managers = managersMap[user.id] || [];
      transformedUser.areaManagers = areaManagersMap[user.id] || [];
      transformedUser.subordinates = subordinatesMap[user.id] || [];
      transformedUser.manager = (managersMap[user.id] && managersMap[user.id].length > 0) ? managersMap[user.id][0] : null;

      return transformedUser;
    });

    res.json({
      success: true,
      data: transformedUsers,
      pagination: {
        currentPage: 1,
        totalPages: 1,
        totalCount: transformedUsers.length,
        limit: transformedUsers.length,
        hasNext: false,
        hasPrev: false
      },
      filters: {
        role: role
      }
    });
  } catch (error) {
    console.error('Error fetching users by role:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET all users (including deactivated - for admin user management page)
const getAllUsers = async (req, res) => {
  try {
    // Get the User model from app context
    const models = req.app.get('models');
    const { User, HeadOffice, OfflineBgTracking, Designation } = models;
    const sequelize = req.app.get('sequelize');

    // Add pagination support
    const page = parseInt(req.query.page || '1', 10);
    const limit = parseInt(req.query.limit || '50', 10);
    const offset = (page - 1) * limit;

    // Check if we should include deactivated users (default: true for backward compatibility)
    const includeDeactivated = req.query.includeDeactivated !== 'false';

    // Get filter parameters
    const roleFilter = req.query.role;
    const searchTerm = req.query.search;
    const sortBy = req.query.sortBy || 'created_at';
    const sortOrder = req.query.sortOrder || 'DESC';

    console.log(`Fetching users - page: ${page}, limit: ${limit}, includeDeactivated: ${includeDeactivated}, role: ${roleFilter}, search: ${searchTerm}, sortBy: ${sortBy}, sortOrder: ${sortOrder}`);
    const t0 = Date.now();

    // Build where clause
    const whereClause = includeDeactivated ? {} : { is_active: true };

    // Support explicit isActive / is_active / status filtering
    if (req.query.isActive !== undefined && req.query.isActive !== '') {
      whereClause.is_active = (req.query.isActive === 'true' || req.query.isActive === true);
    } else if (req.query.is_active !== undefined && req.query.is_active !== '') {
      whereClause.is_active = (req.query.is_active === 'true' || req.query.is_active === true);
    } else if (req.query.status === 'active') {
      whereClause.is_active = true;
    } else if (req.query.status === 'inactive') {
      whereClause.is_active = false;
    }

    // Add role filter if provided (treat 'User' and 'MSR' equivalently)
    if (roleFilter) {
      whereClause.role = isMsrRole(roleFilter) ? { [Op.in]: ['MSR', 'User'] } : roleFilter;
    }

    // Add search filter if provided
    if (searchTerm) {
      whereClause[Op.or] = [
        { name: { [Op.iLike]: `%${searchTerm}%` } },
        { email: { [Op.iLike]: `%${searchTerm}%` } },
        { employee_code: { [Op.iLike]: `%${searchTerm}%` } }
      ];
    }

    // Map sortBy to actual column names
    const sortByMap = {
      'name': 'name',
      'email': 'email',
      'role': 'role',
      'created_at': 'created_at'
    };
    const actualSortBy = sortByMap[sortBy] || 'created_at';
    const actualSortOrder = sortOrder.toUpperCase() === 'ASC' ? 'ASC' : 'DESC';

    // Fetch users with pagination
    const includes = [];
    if (req.query.minimal === 'true') {
      includes.push(
        {
          model: Designation || models.Designation,
          as: 'designation',
          attributes: ['id', 'name']
        },
        {
          model: HeadOffice,
          as: 'headOffices',
          attributes: ['id', 'name'],
          through: { attributes: [] }
        }
      );
    } else {
      includes.push(
        {
          model: HeadOffice,
          as: 'headOffices',
          through: { attributes: [] } // Don't include junction table attributes
        },
        {
          model: models.Address,
          as: 'masterAddress'
        },
        {
          model: Designation || models.Designation,
          as: 'designation'
        }
      );
    }

    const { rows: users, count: totalUsers } = await User.findAndCountAll({
      where: whereClause,
      include: includes,
      distinct: true,
      limit,
      offset,
      order: [[actualSortBy, actualSortOrder]]
    });

    const t1 = Date.now();
    console.log(`Found ${users.length} users (total: ${totalUsers}) in ${t1 - t0}ms`);

    // Create a map of user_id to latest location
    const locationMap = {};

    // Only fetch locations if OfflineBgTracking model exists and not explicitly skipped
    if (OfflineBgTracking && users.length > 0 && req.query.includeLocation !== 'false' && req.query.minimal !== 'true') {
      try {
        const userIds = users.map(u => u.id);

        // OPTIMIZED: Use DISTINCT ON to get only latest location per user from offline_bg_tracking (joined with user_devices)
        const locationDetails = await sequelize.query(
          `
          SELECT DISTINCT ON (effective_user_id)
            effective_user_id AS user_id,
            (sub.payload->>'latitude')::numeric AS latitude,
            (sub.payload->>'longitude')::numeric AS longitude,
            COALESCE((sub.payload->>'timestamp_utc')::timestamp with time zone, sub.created_at_utc) AS timestamp,
            (sub.payload->>'accuracy')::numeric AS accuracy,
            (sub.payload->>'battery_level')::numeric AS battery_level,
            (sub.payload->>'network_type')::text AS network_type
          FROM (
            SELECT obt.*, COALESCE(obt.user_id::text, (obt.payload->>'user_id'), ud.user_id::text)::uuid as effective_user_id
            FROM offline_bg_tracking obt
            LEFT JOIN LATERAL (
              SELECT user_id 
              FROM user_devices 
              WHERE (device_id = obt.device_id AND obt.device_id IS NOT NULL AND obt.device_id != '')
                 OR (android_id = obt.device_id AND obt.device_id IS NOT NULL AND obt.device_id != '')
                 OR (device_id = (obt.payload->>'device_id') AND (obt.payload->>'device_id') IS NOT NULL)
                 OR (android_id = (obt.payload->>'device_id') AND (obt.payload->>'device_id') IS NOT NULL)
              ORDER BY (status = 'ACTIVE') DESC, last_login DESC NULLS LAST, created_at DESC
              LIMIT 1
            ) ud ON true
            WHERE obt.entity_type = 'location'
          ) sub
          WHERE (effective_user_id IN (:userIds) OR effective_user_id IS NULL)
          ORDER BY effective_user_id, COALESCE((payload->>'timestamp_utc')::timestamp with time zone, created_at_utc) DESC
          `,
          {
            replacements: { userIds },
            type: sequelize.QueryTypes.SELECT
          }
        );

        const t2 = Date.now();
        console.log(`Found ${locationDetails.length} latest locations in ${t2 - t1}ms`);

        const defaultUserId = users[0]?.id;

        // Map locations to users
        locationDetails.forEach(loc => {
          const targetUserId = loc.user_id || defaultUserId;
          if (targetUserId) {
            locationMap[targetUserId] = {
              latitude: parseFloat(loc.latitude),
              longitude: parseFloat(loc.longitude),
              timestamp: loc.timestamp,
              accuracy: loc.accuracy,
              battery_level: loc.battery_level,
              network_type: loc.network_type
            };
          }
        });

        console.log(`Total query time: ${t2 - t0}ms`);
      } catch (locationError) {
        console.error('Error fetching locations:', locationError.message);
        // Continue without location data
      }
    } else {
      console.warn('OfflineBgTracking model not available or no users found');
    }

    let managersMap = {};
    let areaManagersMap = {};
    let subordinatesMap = {};

    if (users.length > 0) {
      try {
        const { UserManager } = models;
        const allUserIds = users.map(u => u.id);
        const userManagersData = await UserManager.findAll({
          where: {
            [Op.or]: [
              { user_id: { [Op.in]: allUserIds } },
              { manager_id: { [Op.in]: allUserIds } }
            ]
          },
          include: [
            {
              model: User,
              as: 'userManagerManager',
              attributes: ['id', 'name', 'email', 'role', 'employee_code']
            },
            {
              model: User,
              as: 'userManagerUser',
              attributes: ['id', 'name', 'email', 'role', 'employee_code']
            }
          ]
        });

        userManagersData.forEach(um => {
          if (um.userManagerManager && allUserIds.includes(um.user_id)) {
            const managerObj = {
              _id: um.userManagerManager.id,
              id: um.userManagerManager.id,
              name: um.userManagerManager.name,
              email: um.userManagerManager.email,
              role: um.userManagerManager.role,
              employeeCode: um.userManagerManager.employee_code
            };
            if (!managersMap[um.user_id]) {
              managersMap[um.user_id] = [];
            }
            managersMap[um.user_id].push(managerObj);

            if (um.manager_type === 'area_manager') {
              if (!areaManagersMap[um.user_id]) {
                areaManagersMap[um.user_id] = [];
              }
              areaManagersMap[um.user_id].push(managerObj);
            }
          }

          if (um.userManagerUser && allUserIds.includes(um.manager_id)) {
            const subObj = {
              _id: um.userManagerUser.id,
              id: um.userManagerUser.id,
              name: um.userManagerUser.name,
              email: um.userManagerUser.email,
              role: um.userManagerUser.role,
              employeeCode: um.userManagerUser.employee_code
            };
            if (!subordinatesMap[um.manager_id]) {
              subordinatesMap[um.manager_id] = [];
            }
            subordinatesMap[um.manager_id].push(subObj);
          }
        });
      } catch (umError) {
        console.error('Error fetching user managers in getAllUsers:', umError);
      }
    }

    // Transform users to match MongoDB format
    const transformedUsers = users.map(user => {
      // Convert snake_case to camelCase
      const transformedUser = {
        _id: user.id,
        id: user.id,
        employeeCode: user.employee_code,
        name: user.name,
        email: user.email,
        mobileNumber: user.mobile_number,
        gender: user.gender,
        religion: user.religion,
        role: user.role,
        state: user.state_id,
        salaryAmount: user.salary_amount,
        dateOfBirth: user.date_of_birth,
        dateOfJoining: user.date_of_joining,
        bankDetails: user.bank_details,
        legalDocuments: user.legal_documents,
        emergencyContact: user.emergency_contact,
        reference: user.reference,
        isActive: user.is_active,
        is_active: user.is_active,
        employee_code: user.employee_code,
        emailVerified: user.email_verified,
        otp: user.otp,
        otpExpire: user.otp_expire,
        createdAt: user.created_at,
        updatedAt: user.updated_at,
        branch: user.branch_id,
        department: user.department_id,
        employmentType: user.employment_type_id,
        addressId: user.address_id,
        designation: user.designation ? { id: user.designation.id, _id: user.designation.id, name: user.designation.name } : (user.designation_id || null),
        designationId: user.designation_id,
        designationName: user.designation?.name || null,
        Designation: user.designation ? { id: user.designation.id, _id: user.designation.id, name: user.designation.name } : null,
        masterAddress: user.masterAddress ? {
          id: user.masterAddress.id,
          addressName: user.masterAddress.address_name,
          addressLine1: user.masterAddress.address_line_1,
          addressLine2: user.masterAddress.address_line_2,
          areaLocality: user.masterAddress.area_locality,
          postOffice: user.masterAddress.post_office,
          district: user.masterAddress.district,
          state: user.masterAddress.state,
          pincode: user.masterAddress.pincode,
          contactPersonName: user.masterAddress.contact_person_name,
          contactNumber: user.masterAddress.contact_number
        } : null,
        // Add last_location from locationMap
        last_location: locationMap[user.id] || null,
        is_online: locationMap[user.id] ? isUserOnline(locationMap[user.id].timestamp) : false
      };

      // Add headOffices array if exists
      if (user.headOffices) {
        transformedUser.headOffices = user.headOffices.map(ho => ({
          id: ho.id,
          _id: ho.id,
          name: ho.name,
          stateId: ho.state_id,
          pincode: ho.pincode,
          isActive: ho.is_active,
          createdAt: ho.created_at,
          updatedAt: ho.updated_at
        }));
      }

      // Add managers/areaManagers/subordinates
      transformedUser.managers = managersMap[user.id] || [];
      transformedUser.areaManagers = areaManagersMap[user.id] || [];
      transformedUser.subordinates = subordinatesMap[user.id] || [];
      transformedUser.manager = (managersMap[user.id] && managersMap[user.id].length > 0) ? managersMap[user.id][0] : null;

      return transformedUser;
    });

    const totalPages = Math.ceil(totalUsers / limit);

    res.json({
      success: true,
      data: transformedUsers,
      pagination: {
        currentPage: page,
        totalPages,
        totalCount: totalUsers,
        limit,
        hasNext: page < totalPages,
        hasPrev: page > 1
      },
      filters: {}
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET user by ID
const getUserById = async (req, res) => {
  try {
    const models = req.db || req.app.get('models');
    const { User, HeadOffice, Address, State, Department, Designation, Branch, EmploymentType } = models;
    const user = await User.findOne({
      where: {
        id: req.params.id
      },
      include: [
        {
          model: HeadOffice,
          as: 'headOffices',
          through: { attributes: [] }
        },
        {
          model: Address,
          as: 'masterAddress'
        },
        {
          model: State,
          as: 'State'
        },
        {
          model: Department,
          as: 'Department'
        },
        {
          model: Designation,
          as: 'designation'
        },
        {
          model: Branch,
          as: 'Branch'
        },
        {
          model: EmploymentType,
          as: 'EmploymentType'
        }
      ]
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Transform user to match MongoDB format
    const transformedUser = {
      _id: user.id,
      id: user.id,
      employeeCode: user.employee_code,
      name: user.name,
      email: user.email,
      mobileNumber: user.mobile_number,
      gender: user.gender,
      religion: user.religion,
      role: user.role,
      state: user.State ? { id: user.State.id, _id: user.State.id, name: user.State.name } : (user.state_id || null),
      stateId: user.state_id,
      stateName: user.State?.name || null,
      State: user.State ? { id: user.State.id, _id: user.State.id, name: user.State.name } : null,
      salaryAmount: user.salary_amount,
      salaryType: user.salary_type || 'Monthly',
      dateOfBirth: user.date_of_birth,
      dateOfJoining: user.date_of_joining,
      bankDetails: user.bank_details,
      legalDocuments: user.legal_documents,
      emergencyContact: user.emergency_contact,
      reference: user.reference,
      isActive: user.is_active,
      emailVerified: user.email_verified,
      otp: user.otp,
      otpExpire: user.otp_expire,
      createdAt: user.created_at,
      updatedAt: user.updated_at,
      branch: user.Branch ? { id: user.Branch.id, _id: user.Branch.id, name: user.Branch.name, code: user.Branch.code } : (user.branch_id || null),
      branchId: user.branch_id,
      branchName: user.Branch?.name || null,
      Branch: user.Branch ? { id: user.Branch.id, _id: user.Branch.id, name: user.Branch.name, code: user.Branch.code } : null,
      department: user.Department ? { id: user.Department.id, _id: user.Department.id, name: user.Department.name, code: user.Department.code } : (user.department_id || null),
      departmentId: user.department_id,
      departmentName: user.Department?.name || null,
      Department: user.Department ? { id: user.Department.id, _id: user.Department.id, name: user.Department.name, code: user.Department.code } : null,
      designation: user.designation ? { id: user.designation.id, _id: user.designation.id, name: user.designation.name } : (user.designation_id || null),
      designationId: user.designation_id,
      designationName: user.designation?.name || null,
      Designation: user.designation ? { id: user.designation.id, _id: user.designation.id, name: user.designation.name } : null,
      employmentType: user.EmploymentType ? { id: user.EmploymentType.id, _id: user.EmploymentType.id, name: user.EmploymentType.name } : (user.employment_type_id || null),
      employmentTypeId: user.employment_type_id,
      employmentTypeName: user.EmploymentType?.name || null,
      EmploymentType: user.EmploymentType ? { id: user.EmploymentType.id, _id: user.EmploymentType.id, name: user.EmploymentType.name } : null,
      addressId: user.address_id,
      masterAddress: user.masterAddress ? {
        id: user.masterAddress.id,
        addressName: user.masterAddress.address_name,
        addressLine1: user.masterAddress.address_line_1,
        addressLine2: user.masterAddress.address_line_2,
        areaLocality: user.masterAddress.area_locality,
        postOffice: user.masterAddress.post_office,
        district: user.masterAddress.district,
        state: user.masterAddress.state,
        pincode: user.masterAddress.pincode,
        contactPersonName: user.masterAddress.contact_person_name,
        contactNumber: user.masterAddress.contact_number
      } : null
    };

    // Add headOffices array if exists
    if (user.headOffices) {
      transformedUser.headOffices = user.headOffices.map(ho => ({
        id: ho.id,
        _id: ho.id,
        name: ho.name,
        stateId: ho.state_id,
        pincode: ho.pincode,
        isActive: ho.is_active,
        createdAt: ho.created_at,
        updatedAt: ho.updated_at
      }));
    }

    // Fetch managers, areaManagers, and subordinates
    try {
      const { UserManager, User: UserModel } = req.app.get('models');
      const userManagers = await UserManager.findAll({
        where: { user_id: user.id },
        include: [
          {
            model: UserModel,
            as: 'userManagerManager',
            attributes: ['id', 'name', 'email', 'role', 'employee_code']
          }
        ]
      });

      const userSubordinates = await UserManager.findAll({
        where: { manager_id: user.id },
        include: [
          {
            model: UserModel,
            as: 'userManagerUser',
            attributes: ['id', 'name', 'email', 'role', 'employee_code']
          }
        ]
      });

      const responseManagers = [];
      const responseAreaManagers = [];
      userManagers.forEach(um => {
        if (!um.userManagerManager) return;
        const managerObj = {
          _id: um.userManagerManager.id,
          id: um.userManagerManager.id,
          name: um.userManagerManager.name,
          email: um.userManagerManager.email,
          role: um.userManagerManager.role,
          employeeCode: um.userManagerManager.employee_code
        };
        responseManagers.push(managerObj);
        if (um.manager_type === 'area_manager') {
          responseAreaManagers.push(managerObj);
        }
      });

      transformedUser.managers = responseManagers;
      transformedUser.areaManagers = responseAreaManagers;
      transformedUser.manager = responseManagers.length > 0 ? responseManagers[0] : null;
      transformedUser.subordinates = userSubordinates
        .filter(us => us.userManagerUser)
        .map(us => ({
          _id: us.userManagerUser.id,
          id: us.userManagerUser.id,
          name: us.userManagerUser.name,
          email: us.userManagerUser.email,
          role: us.userManagerUser.role,
          employeeCode: us.userManagerUser.employee_code
        }));
    } catch (umError) {
      console.error('Error fetching managers for user detail:', umError);
      transformedUser.managers = [];
      transformedUser.areaManagers = [];
      transformedUser.manager = null;
      transformedUser.subordinates = [];
    }

    res.json({
      success: true,
      data: transformedUser
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// CREATE a new user
const createUser = async (req, res) => {
  try {
    // Get the User model from app context
    const { User } = req.app.get('models');

    // Validate required fields
    if (!req.body.name) return res.status(400).json({ success: false, message: 'Name is required' });
    if (!req.body.email) return res.status(400).json({ success: false, message: 'Email is required' });
    if (!req.body.employeeCode) return res.status(400).json({ success: false, message: 'Employee Code is required' });
    if (!req.body.role) return res.status(400).json({ success: false, message: 'Role is required' });
    if (!req.body.gender) return res.status(400).json({ success: false, message: 'Gender is required' });

    // Check if user already exists
    const existingUser = await User.findOne({ where: { email: req.body.email } });
    if (existingUser) {
      return res.status(400).json({ success: false, message: 'User already exists' });
    }

    // Check if employee code already exists
    const existingEmployeeCode = await User.findOne({ where: { employee_code: req.body.employeeCode } });
    if (existingEmployeeCode) {
      return res.status(400).json({ success: false, message: 'Employee Code already exists' });
    }

    // Convert camelCase to snake_case for PostgreSQL
    const userData = {};
    Object.keys(req.body).forEach(key => {
      // Skip relationship fields for now
      if (['headOffices', 'designation', 'branch', 'department', 'employmentType', 'state', 'addressId', 'headOffice'].includes(key)) return;

      const snakeCaseKey = key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);

      // Handle password field specially
      if (key === 'password') {
        userData['password_hash'] = req.body[key]; // Will be hashed by model hook
      } else {
        userData[snakeCaseKey] = req.body[key];
      }
    });

    // Helper to check if a string is a UUID
    const isUUID = (str) => {
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-5][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);
    };

    // Explicitly handle relationship IDs if provided as UUIDs
    if (req.body.designation && isUUID(req.body.designation)) userData.designation_id = req.body.designation;
    if (req.body.branch && isUUID(req.body.branch)) userData.branch_id = req.body.branch;
    if (req.body.department && isUUID(req.body.department)) userData.department_id = req.body.department;
    if (req.body.employmentType && isUUID(req.body.employmentType)) userData.employment_type_id = req.body.employmentType;
    if (req.body.state && isUUID(req.body.state)) userData.state_id = req.body.state;
    if (req.body.headOffice && isUUID(req.body.headOffice)) userData.head_office_id = req.body.headOffice;

    // Set default values for admin-created users
    userData.email_verified = true;
    userData.email_verified_at = new Date();
    userData.is_active = true;

    // Start a transaction for user and address creation
    const sequelize = req.app.get('sequelize');
    await ensureUsersRoleConstraint(sequelize);
    const { Address } = req.app.get('models');
    const transaction = await sequelize.transaction();

    try {
      // Create Address if address fields are provided
      if (req.body.addressLine1 && req.body.pincode) {
        const addressPayload = {
          address_name: req.body.name || 'User Address',
          address_line_1: req.body.addressLine1,
          address_line_2: req.body.addressLine2,
          area_locality: req.body.landmark || req.body.areaLocality || req.body.postOffice || 'N/A',
          pincode: req.body.pincode,
          post_office: req.body.postOffice || 'N/A',
          district: req.body.district || 'N/A',
          state: req.body.state || 'N/A',
          country: req.body.country || 'India',
          contact_person_name: req.body.name || 'N/A',
          contact_number: req.body.mobileNumber || '0000000000',
          communication_type: 'Home'
        };
        const address = await Address.create(addressPayload, { transaction });
        userData.address_id = address.id;
      }

      const user = await User.create(userData, { transaction });

      // Handle headOffices association in createUser if provided
      let headOfficeIds = [];
      if (req.body.headOffices) {
        let parsed = req.body.headOffices;
        if (typeof parsed === 'string') {
          try { parsed = JSON.parse(parsed); } catch (e) { parsed = [parsed]; }
        }
        if (Array.isArray(parsed)) {
          headOfficeIds = parsed.map(h => (typeof h === 'object' && h !== null) ? (h.id || h._id) : h).filter(Boolean);
        }
      } else if (req.body.headOffice) {
        headOfficeIds = [req.body.headOffice];
      }

      if (headOfficeIds.length > 0) {
        try {
          const { HeadOffice } = req.app.get('models');
          const hoRecords = await HeadOffice.findAll({
            where: { id: headOfficeIds },
            transaction
          });
          if (hoRecords.length > 0 && typeof user.setHeadOffices === 'function') {
            await user.setHeadOffices(hoRecords, { transaction });
          }
          await user.update({ head_office_id: headOfficeIds[0] }, { transaction });
        } catch (hoErr) {
          console.error('Error associating head offices during user creation:', hoErr);
        }
      }

      // Commit transaction
      await transaction.commit();

      // Trigger WhatsApp welcome message template
      try {
        const { sendWelcomeMessage } = require('../services/whatsappService');
        if (user.mobile_number) {
          sendWelcomeMessage(user.mobile_number).catch(err => {
            console.error('[WhatsApp Welcome] background trigger error:', err);
          });
        }
      } catch (err) {
        console.error('[WhatsApp Welcome] import/trigger error:', err);
      }

      // Transform user to match MongoDB format
      const transformedUser = {
        _id: user.id,
        id: user.id,
        employeeCode: user.employee_code,
        name: user.name,
        email: user.email,
        mobileNumber: user.mobile_number,
        gender: user.gender,
        religion: user.religion,
        role: user.role,
        headOffice: user.head_office_id,
        state: user.state_id,
        salaryAmount: user.salary_amount,
        dateOfBirth: user.date_of_birth,
        dateOfJoining: user.date_of_joining,
        bankDetails: user.bank_details,
        legalDocuments: user.legal_documents,
        emergencyContact: user.emergency_contact,
        reference: user.reference,
        isActive: user.is_active,
        emailVerified: user.email_verified,
        otp: user.otp,
        otpExpire: user.otp_expire,
        createdAt: user.created_at,
        updatedAt: user.updated_at,
        branch: user.branch_id,
        department: user.department_id,
        employmentType: user.employment_type_id
      };

      res.status(201).json({
        success: true,
        data: transformedUser
      });
    } catch (error) {
      if (transaction) await transaction.rollback();
      throw error;
    }
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};

// UPDATE a user
const updateUser = async (req, res) => {
  try {
    const models = req.db || req.app.get('models');
    const { User, Address, HeadOffice, State, Department, Designation, Branch, EmploymentType } = models;
    const user = await User.findByPk(req.params.id);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Convert camelCase to snake_case for PostgreSQL
    const updateData = {};
    const skipKeys = [
      'password', 'headOffices', 'managers', 'areaManagers', 'subordinates',
      'designation', 'designationId', 'designation_id',
      'branch', 'branchId', 'branch_id',
      'department', 'departmentId', 'department_id',
      'employmentType', 'employmentTypeId', 'employment_type_id',
      'state', 'stateId', 'state_id',
      'headOffice', 'headOfficeId', 'head_office_id',
      'addressId', 'address_id'
    ];

    Object.keys(req.body).forEach(key => {
      // Skip password field and relationship fields for this loop
      if (skipKeys.includes(key)) return;

      const snakeCaseKey = key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);
      updateData[snakeCaseKey] = req.body[key];
    });

    // Helper to check if a string is a UUID
    const isUUID = (str) => {
      return /^[0-9a-f]{8}-[0-9a-f]{4}-[0-5][0-9a-f]{3}-[089ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(str);
    };

    // Helper to resolve entity UUID from string ID, name, object, or null
    const resolveEntityId = async (val, modelName) => {
      if (val === undefined) return undefined;
      if (val === null || val === '' || val === 'null' || val === 'undefined') return null;
      if (typeof val === 'object') {
        const id = val.id || val._id;
        if (id && isUUID(id)) return id;
        if (val.name && modelName) val = val.name;
      }
      if (typeof val === 'string') {
        val = val.trim();
        if (isUUID(val)) return val;
        if (modelName && models[modelName]) {
          const found = await models[modelName].findOne({
            where: { name: val }
          });
          if (found) return found.id;
        }
      }
      return null;
    };

    // Explicitly handle relationship IDs (supports UUID, name, object, or null/empty)
    const branchVal = req.body.branch !== undefined ? req.body.branch : (req.body.branchId !== undefined ? req.body.branchId : req.body.branch_id);
    if (branchVal !== undefined) {
      updateData.branch_id = await resolveEntityId(branchVal, 'Branch');
    }

    const deptVal = req.body.department !== undefined ? req.body.department : (req.body.departmentId !== undefined ? req.body.departmentId : req.body.department_id);
    if (deptVal !== undefined) {
      updateData.department_id = await resolveEntityId(deptVal, 'Department');
    }

    const desigVal = req.body.designation !== undefined ? req.body.designation : (req.body.designationId !== undefined ? req.body.designationId : req.body.designation_id);
    if (desigVal !== undefined) {
      updateData.designation_id = await resolveEntityId(desigVal, 'Designation');
    }

    const empTypeVal = req.body.employmentType !== undefined ? req.body.employmentType : (req.body.employmentTypeId !== undefined ? req.body.employmentTypeId : req.body.employment_type_id);
    if (empTypeVal !== undefined) {
      updateData.employment_type_id = await resolveEntityId(empTypeVal, 'EmploymentType');
    }

    const stateVal = req.body.state !== undefined ? req.body.state : (req.body.stateId !== undefined ? req.body.stateId : req.body.state_id);
    if (stateVal !== undefined) {
      updateData.state_id = await resolveEntityId(stateVal, 'State');
    }

    const hoVal = req.body.headOffice !== undefined ? req.body.headOffice : (req.body.headOfficeId !== undefined ? req.body.headOfficeId : req.body.head_office_id);
    if (hoVal !== undefined) {
      updateData.head_office_id = await resolveEntityId(hoVal, 'HeadOffice');
    }

    if (req.body.addressId) {
      updateData['address_id'] = req.body.addressId;
    }

    // Start a transaction for user and address update
    const sequelize = req.tenantSequelize || req.app.get('sequelize') || models.sequelize;
    await ensureUsersRoleConstraint(sequelize);
    const transaction = await sequelize.transaction();

    try {
      // Create or Update Address if address fields are provided
      if (req.body.addressLine1 && req.body.pincode) {
        const addressPayload = {
          address_name: req.body.name || user.name || 'User Address',
          address_line_1: req.body.addressLine1,
          address_line_2: req.body.addressLine2,
          area_locality: req.body.landmark || req.body.areaLocality || req.body.postOffice || 'N/A',
          pincode: req.body.pincode,
          post_office: req.body.postOffice || 'N/A',
          district: req.body.district || 'N/A',
          state: req.body.state || 'N/A',
          country: req.body.country || 'India',
          contact_person_name: req.body.name || user.name || 'N/A',
          contact_number: req.body.mobileNumber || user.mobile_number || '0000000000',
          communication_type: 'Home'
        };

        if (user.address_id) {
          await Address.update(addressPayload, {
            where: { id: user.address_id },
            transaction
          });
        } else {
          const address = await Address.create(addressPayload, { transaction });
          updateData.address_id = address.id;
        }
      }

      await user.update(updateData, { transaction });

      // Handle headOffices association
      if (req.body.headOffices !== undefined && Array.isArray(req.body.headOffices)) {
        try {
          const officeIds = req.body.headOffices
            .map(h => (typeof h === 'object' && h !== null) ? (h.id || h._id) : h)
            .filter(Boolean);
          const headOffices = officeIds.length > 0 ? await HeadOffice.findAll({
            where: { id: officeIds },
            transaction
          }) : [];
          await user.setHeadOffices(headOffices, { transaction });
          const primaryHoId = officeIds.length > 0 ? officeIds[0] : null;
          await user.update({ head_office_id: primaryHoId }, { transaction });
          console.log(`✅ Updated head offices for user ${user.id}: ${headOffices.length} offices`);
        } catch (hoError) {
          console.error('Error updating head offices:', hoError);
          // Continue even if head office update fails
        }
      }

      // Handle managers update
      if (req.body.managers !== undefined) {
        try {
          const { UserManager } = req.app.get('models');
          // 1. Delete existing managers of type 'manager'
          await UserManager.destroy({
            where: {
              user_id: user.id,
              manager_type: 'manager'
            },
            transaction
          });

          // 2. Create new managers of type 'manager'
          if (Array.isArray(req.body.managers) && req.body.managers.length > 0) {
            const uniqueManagerIds = [...new Set(req.body.managers.filter(mId => mId && isUUID(mId) && mId !== user.id))];
            const managerRecords = uniqueManagerIds.map(managerId => ({
              user_id: user.id,
              manager_id: managerId,
              manager_type: 'manager'
            }));
            if (managerRecords.length > 0) {
              await UserManager.bulkCreate(managerRecords, { transaction });
            }
          }
          console.log(`✅ Updated managers for user ${user.id}: ${req.body.managers.length} managers`);
        } catch (mError) {
          console.error('Error updating managers:', mError);
          throw mError;
        }
      }

      // Handle areaManagers update
      if (req.body.areaManagers !== undefined) {
        try {
          const { UserManager } = req.app.get('models');
          // 1. Delete existing managers of type 'area_manager'
          await UserManager.destroy({
            where: {
              user_id: user.id,
              manager_type: 'area_manager'
            },
            transaction
          });

          // 2. Create new managers of type 'area_manager'
          if (Array.isArray(req.body.areaManagers) && req.body.areaManagers.length > 0) {
            const areaManagerRecords = req.body.areaManagers
              .filter(amId => amId && isUUID(amId))
              .map(areaManagerId => ({
                user_id: user.id,
                manager_id: areaManagerId,
                manager_type: 'area_manager'
              }));
            if (areaManagerRecords.length > 0) {
              await UserManager.bulkCreate(areaManagerRecords, { transaction });
            }
          }
          console.log(`✅ Updated area managers for user ${user.id}: ${req.body.areaManagers.length} area managers`);
        } catch (amError) {
          console.error('Error updating area managers:', amError);
          throw amError;
        }
      }

      // Handle subordinates update (users who report directly to this user)
      if (req.body.subordinates !== undefined) {
        try {
          const { UserManager } = req.app.get('models');
          // 1. Delete existing subordinates where this user was the manager
          await UserManager.destroy({
            where: {
              manager_id: user.id
            },
            transaction
          });

          // 2. Create new records for assigned subordinates
          if (Array.isArray(req.body.subordinates) && req.body.subordinates.length > 0) {
            const uniqueSubIds = [...new Set(req.body.subordinates.filter(sId => sId && isUUID(sId) && sId !== user.id))];
            const subordinateRecords = uniqueSubIds.map(subId => ({
              user_id: subId,
              manager_id: user.id,
              manager_type: 'manager'
            }));
            if (subordinateRecords.length > 0) {
              await UserManager.bulkCreate(subordinateRecords, { transaction });
            }
          }
          console.log(`✅ Updated subordinates for user ${user.id}: ${req.body.subordinates.length} subordinates`);
        } catch (subError) {
          console.error('Error updating subordinates:', subError);
          throw subError;
        }
      }

      // Commit transaction
      await transaction.commit();

      let responseManagers = [];
      let responseAreaManagers = [];
      let responseSubordinates = [];
      try {
        const { UserManager, User: UserModel } = req.app.get('models');
        const userManagers = await UserManager.findAll({
          where: { user_id: user.id },
          include: [
            {
              model: UserModel,
              as: 'userManagerManager',
              attributes: ['id', 'name', 'email', 'role', 'employee_code']
            }
          ]
        });

        const userSubordinates = await UserManager.findAll({
          where: { manager_id: user.id },
          include: [
            {
              model: UserModel,
              as: 'userManagerUser',
              attributes: ['id', 'name', 'email', 'role', 'employee_code']
            }
          ]
        });

        userManagers.forEach(um => {
          if (!um.userManagerManager) return;
          const managerObj = {
            _id: um.userManagerManager.id,
            id: um.userManagerManager.id,
            name: um.userManagerManager.name,
            email: um.userManagerManager.email,
            role: um.userManagerManager.role,
            employeeCode: um.userManagerManager.employee_code
          };
          responseManagers.push(managerObj);
          if (um.manager_type === 'area_manager') {
            responseAreaManagers.push(managerObj);
          }
        });

        responseSubordinates = userSubordinates
          .filter(us => us.userManagerUser)
          .map(us => ({
            _id: us.userManagerUser.id,
            id: us.userManagerUser.id,
            name: us.userManagerUser.name,
            email: us.userManagerUser.email,
            role: us.userManagerUser.role,
            employeeCode: us.userManagerUser.employee_code
          }));
      } catch (respError) {
        console.error('Error loading updated managers for response:', respError);
      }

      // Reload user with all associations after update
      await user.reload({
        include: [
          {
            model: HeadOffice,
            as: 'headOffices',
            through: { attributes: [] }
          },
          {
            model: Address,
            as: 'masterAddress'
          },
          {
            model: State,
            as: 'State'
          },
          {
            model: Department,
            as: 'Department'
          },
          {
            model: Designation,
            as: 'designation'
          },
          {
            model: Branch,
            as: 'Branch'
          },
          {
            model: EmploymentType,
            as: 'EmploymentType'
          }
        ]
      });

      // Transform user to match MongoDB format
      const transformedUser = {
        _id: user.id,
        id: user.id,
        employeeCode: user.employee_code,
        name: user.name,
        email: user.email,
        mobileNumber: user.mobile_number,
        gender: user.gender,
        religion: user.religion,
        role: user.role,
        headOffice: user.head_office_id,
        headOffices: user.headOffices ? user.headOffices.map(ho => ({
          _id: ho.id,
          id: ho.id,
          name: ho.name,
          pincode: ho.pincode
        })) : [],
        state: user.State ? { id: user.State.id, _id: user.State.id, name: user.State.name } : (user.state_id || null),
        stateId: user.state_id,
        stateName: user.State?.name || null,
        State: user.State ? { id: user.State.id, _id: user.State.id, name: user.State.name } : null,
        salaryAmount: user.salary_amount,
        salaryType: user.salary_type || 'Monthly',
        dateOfBirth: user.date_of_birth,
        dateOfJoining: user.date_of_joining,
        bankDetails: user.bank_details,
        legalDocuments: user.legal_documents,
        emergencyContact: user.emergency_contact,
        reference: user.reference,
        isActive: user.is_active,
        emailVerified: user.email_verified,
        otp: user.otp,
        otpExpire: user.otp_expire,
        createdAt: user.created_at,
        updatedAt: user.updated_at,
        branch: user.Branch ? { id: user.Branch.id, _id: user.Branch.id, name: user.Branch.name, code: user.Branch.code } : (user.branch_id || null),
        branchId: user.branch_id,
        branchName: user.Branch?.name || null,
        Branch: user.Branch ? { id: user.Branch.id, _id: user.Branch.id, name: user.Branch.name, code: user.Branch.code } : null,
        department: user.Department ? { id: user.Department.id, _id: user.Department.id, name: user.Department.name, code: user.Department.code } : (user.department_id || null),
        departmentId: user.department_id,
        departmentName: user.Department?.name || null,
        Department: user.Department ? { id: user.Department.id, _id: user.Department.id, name: user.Department.name, code: user.Department.code } : null,
        designation: user.designation ? { id: user.designation.id, _id: user.designation.id, name: user.designation.name } : (user.designation_id || null),
        designationId: user.designation_id,
        designationName: user.designation?.name || null,
        Designation: user.designation ? { id: user.designation.id, _id: user.designation.id, name: user.designation.name } : null,
        employmentType: user.EmploymentType ? { id: user.EmploymentType.id, _id: user.EmploymentType.id, name: user.EmploymentType.name } : (user.employment_type_id || null),
        employmentTypeId: user.employment_type_id,
        employmentTypeName: user.EmploymentType?.name || null,
        EmploymentType: user.EmploymentType ? { id: user.EmploymentType.id, _id: user.EmploymentType.id, name: user.EmploymentType.name } : null,
        addressId: user.address_id,
        masterAddress: user.masterAddress ? {
          id: user.masterAddress.id,
          addressName: user.masterAddress.address_name,
          addressLine1: user.masterAddress.address_line_1,
          addressLine2: user.masterAddress.address_line_2,
          areaLocality: user.masterAddress.area_locality,
          postOffice: user.masterAddress.post_office,
          district: user.masterAddress.district,
          state: user.masterAddress.state,
          pincode: user.masterAddress.pincode,
          contactPersonName: user.masterAddress.contact_person_name,
          contactNumber: user.masterAddress.contact_number
        } : null,
        managers: responseManagers,
        areaManagers: responseAreaManagers,
        subordinates: responseSubordinates,
        manager: responseManagers.length > 0 ? responseManagers[0] : null
      };

      res.json({
        success: true,
        data: transformedUser
      });
    } catch (error) {
      await transaction.rollback();
      throw error;
    }
  } catch (error) {
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};

// UPDATE user password
const updateUserPassword = async (req, res) => {
  try {
    // Get the User model from app context
    const { User } = req.app.get('models');
    const user = await User.findByPk(req.params.id);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    const { password } = req.body;
    if (!password) {
      return res.status(400).json({
        success: false,
        message: 'Password is required'
      });
    }

    if (password.length < 6) {
      return res.status(400).json({
        success: false,
        message: 'Password must be at least 6 characters long'
      });
    }

    // Update password (will be hashed by model hook)
    await user.update({ password_hash: password });

    res.json({
      success: true,
      message: 'Password updated successfully'
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// DELETE a user
const deleteUser = async (req, res) => {
  try {
    // Get models from app context
    const models = req.app.get('models');
    const { User, Expense, Attendance, OfflineBgTracking, DoctorVisit, Ticket } = models;
    const sequelize = req.app.get('sequelize');

    const user = await User.findByPk(req.params.id);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Step 1: Create or find "N/A" user for non-nullable foreign keys
    console.log('Step 1: Creating/finding N/A user...');

    let naUser;
    try {
      // Try to find existing N/A user
      naUser = await User.findOne({
        where: {
          email: 'na@system.internal',
          name: 'N/A'
        }
      });

      if (!naUser) {
        // Create N/A user
        naUser = await User.create({
          employee_code: 'NA-SYSTEM-001',
          name: 'N/A',
          email: 'na@system.internal',
          password_hash: 'na-system-user',
          mobile_number: '0000000000',
          gender: 'Male',
          role: 'MSR',
          is_active: false,
          email_verified: true,
          email_verified_at: new Date()
        });
        console.log('✅ Created N/A user:', naUser.id);
      } else {
        console.log('✅ Found existing N/A user:', naUser.id);
      }
    } catch (naError) {
      console.error('❌ Failed to create/find N/A user:', naError.message);
      return res.status(500).json({
        success: false,
        message: 'Failed to create N/A user for reference replacement'
      });
    }

    // Step 2: Clear ALL foreign key references (both nullable and non-nullable)
    console.log('Step 2: Clearing ALL foreign key references...');

    let clearedReferences = {};

    try {
      // Get ALL foreign key constraints (both nullable and non-nullable)
      const allConstraints = await sequelize.query(`
        SELECT DISTINCT
          tc.table_name,
          kcu.column_name,
          col.is_nullable
        FROM information_schema.table_constraints tc
        JOIN information_schema.key_column_usage kcu 
          ON tc.constraint_name = kcu.constraint_name
        JOIN information_schema.constraint_column_usage ccu 
          ON ccu.constraint_name = tc.constraint_name
        JOIN information_schema.columns col
          ON col.table_name = tc.table_name 
          AND col.column_name = kcu.column_name
          AND col.table_schema = 'public'
        WHERE tc.constraint_type = 'FOREIGN KEY'
          AND ccu.table_name = 'users'
          AND tc.table_schema = 'public'
        ORDER BY tc.table_name, kcu.column_name;
      `, { type: sequelize.QueryTypes.SELECT });

      console.log(`Found ${allConstraints ? allConstraints.length : 0} total foreign key constraints`);

      // Process each constraint
      if (allConstraints && Array.isArray(allConstraints)) {
        for (const constraint of allConstraints) {
          try {
            // Check if there are any records to update
            const checkResults = await sequelize.query(`
              SELECT COUNT(*) as count FROM "${constraint.table_name}" WHERE "${constraint.column_name}" = :userId
            `, {
              replacements: { userId: req.params.id },
              type: sequelize.QueryTypes.SELECT
            });

            const checkResult = checkResults[0];
            if (checkResult && checkResult.count > 0) {
              // Decide what to set based on nullability
              const newValue = constraint.is_nullable === 'YES' ? null : naUser.id;
              const displayValue = constraint.is_nullable === 'YES' ? 'NULL' : 'N/A User';

              // Update the references
              await sequelize.query(`
                UPDATE "${constraint.table_name}" 
                SET "${constraint.column_name}" = :newValue 
                WHERE "${constraint.column_name}" = :userId
              `, {
                replacements: {
                  userId: req.params.id,
                  newValue: newValue
                },
                type: sequelize.QueryTypes.UPDATE
              });

              clearedReferences[`${constraint.table_name}.${constraint.column_name}`] = {
                count: parseInt(checkResult.count),
                setTo: displayValue
              };
              console.log(`✅ Updated ${checkResult.count} references in ${constraint.table_name}.${constraint.column_name} to ${displayValue}`);
            }
          } catch (err) {
            console.log(`❌ Failed to clear ${constraint.table_name}.${constraint.column_name}:`, err.message);
            // Continue with other updates
          }
        }
      }
    } catch (queryError) {
      console.log('❌ Failed to get all constraints:', queryError.message);
      return res.status(500).json({
        success: false,
        message: 'Failed to get foreign key constraints'
      });
    }

    // Now use a transaction for personal data deletion and user deletion
    console.log('Step 3: Deleting personal data and user...');
    const transaction = await sequelize.transaction();

    try {
      console.log(`Starting deletion process for user: ${req.params.id}`);

      // Get counts for reporting (outside transaction to avoid locks)
      const counts = {};
      try {
        counts.expenses = await Expense.count({ where: { user_id: req.params.id } });
        counts.attendance = await Attendance.count({ where: { user_id: req.params.id } });
        counts.locations = OfflineBgTracking ? await OfflineBgTracking.count({ where: { user_id: req.params.id, entity_type: 'location' } }) : 0;
        counts.doctorVisits = await DoctorVisit.count({ where: { user_id: req.params.id } });
        counts.tickets = await Ticket.count({ where: { user_id: req.params.id } });
        counts.createdUsers = await User.count({ where: { created_by: req.params.id } });
        counts.updatedUsers = await User.count({ where: { updated_by: req.params.id } });
      } catch (countError) {
        console.log('Error getting counts, continuing with deletion:', countError.message);
      }

      // 1. Delete personal data tables (user's own records) - Use individual transactions
      const personalDataTables = [
        'expenses', 'attendance', 'tickets', 'doctor_visits',
        'chemist_visits', 'stockist_visits', 'sales_activities',
        'notification_recipients', 'orders', 'sales_targets',
        'user_head_offices', 'user_managers', 'user_shifts', 'versions',
        'high_frequency_tracks', 'real_time_locations', 'stop_events', 'offline_bg_tracking'
      ];

      let deletedCounts = {};
      for (const tableName of personalDataTables) {
        try {
          // Check if table exists and has user_id column
          const [tableExists] = await sequelize.query(`
            SELECT EXISTS (
              SELECT FROM information_schema.tables 
              WHERE table_schema = 'public' 
              AND table_name = :tableName
            );
          `, {
            replacements: { tableName },
            type: sequelize.QueryTypes.SELECT,
            transaction
          });

          if (!tableExists.exists) {
            console.log(`Table ${tableName} does not exist, skipping`);
            continue;
          }

          // Check if user_id column exists
          const [columnExists] = await sequelize.query(`
            SELECT EXISTS (
              SELECT FROM information_schema.columns 
              WHERE table_schema = 'public' 
              AND table_name = :tableName 
              AND column_name = 'user_id'
            );
          `, {
            replacements: { tableName },
            type: sequelize.QueryTypes.SELECT,
            transaction
          });

          if (!columnExists.exists) {
            console.log(`Column user_id does not exist in ${tableName}, skipping`);
            continue;
          }

          // Count and delete records
          const [countResult] = await sequelize.query(`
            SELECT COUNT(*) as count FROM "${tableName}" WHERE "user_id" = :userId
          `, {
            replacements: { userId: req.params.id },
            type: sequelize.QueryTypes.SELECT,
            transaction
          });

          if (countResult.count > 0) {
            await sequelize.query(`
              DELETE FROM "${tableName}" WHERE "user_id" = :userId
            `, {
              replacements: { userId: req.params.id },
              type: sequelize.QueryTypes.DELETE,
              transaction
            });

            deletedCounts[tableName] = parseInt(countResult.count);
            console.log(`✅ Deleted ${countResult.count} records from ${tableName}`);
          }
        } catch (err) {
          console.log(`❌ Could not delete from ${tableName}:`, err.message);
          // Continue with other tables instead of failing
        }
      }

      // Handle special cases for tables with different user column names
      const specialCases = [
        { table: 'leaves', column: 'employee_id', name: 'leaves_as_employee' },
        { table: 'doctor_visit_history', column: 'sales_rep_id', name: 'doctor_visit_history' }
      ];

      for (const special of specialCases) {
        try {
          const [count] = await sequelize.query(`
            SELECT COUNT(*) as count FROM "${special.table}" WHERE "${special.column}" = :userId
          `, {
            replacements: { userId: req.params.id },
            type: sequelize.QueryTypes.SELECT,
            transaction
          });

          if (count.count > 0) {
            await sequelize.query(`
              DELETE FROM "${special.table}" WHERE "${special.column}" = :userId
            `, {
              replacements: { userId: req.params.id },
              type: sequelize.QueryTypes.DELETE,
              transaction
            });
            deletedCounts[special.name] = parseInt(count.count);
            console.log(`✅ Deleted ${count.count} records from ${special.table}.${special.column}`);
          }
        } catch (err) {
          console.log(`❌ Could not delete from ${special.table}.${special.column}:`, err.message);
        }
      }

      // 2. Delete the user
      console.log('Deleting user record...');
      await user.destroy({ transaction });
      console.log('✅ User deleted successfully');

      // Commit the transaction
      await transaction.commit();
      console.log('✅ Transaction committed successfully');

      res.json({
        success: true,
        message: 'User and all personal data deleted successfully. Audit trail fields set to N/A.',
        deletedRecords: {
          user: 1,
          personalData: deletedCounts,
          clearedAuditTrail: clearedReferences,
          summary: {
            totalPersonalRecords: Object.values(deletedCounts).reduce((sum, count) => sum + count, 0),
            totalAuditReferences: Object.values(clearedReferences).reduce((sum, count) => sum + count, 0)
          }
        }
      });
    } catch (error) {
      // Rollback the transaction on error
      console.error('❌ Transaction error, rolling back:', error.message);
      try {
        await transaction.rollback();
        console.log('✅ Transaction rolled back successfully');
      } catch (rollbackError) {
        console.error('❌ Error during rollback:', rollbackError.message);
      }

      // Check if it's a foreign key constraint error
      if (error.name === 'SequelizeForeignKeyConstraintError') {
        return res.status(400).json({
          success: false,
          message: 'Cannot delete user due to foreign key constraints.',
          details: error.message,
          constraint: error.fields || error.constraint,
          table: error.table
        });
      }

      // Check for transaction abort error
      if (error.message && error.message.includes('current transaction is aborted')) {
        return res.status(400).json({
          success: false,
          message: 'Database transaction was aborted. This usually means one of the SQL operations failed.',
          details: 'Please check the server logs for specific error details.',
          suggestion: 'Try the operation again or contact support if the issue persists.'
        });
      }

      throw error;
    }
  } catch (error) {
    console.error('Delete user error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to delete user'
    });
  }
};

// GET current user's assigned head offices
const getMyHeadOffices = async (req, res) => {
  try {
    const models = req.app.get('models');
    const sequelize = req.app.get('sequelize');
    const { resolveUserHeadOffices } = require('../utils/userHeadOfficeHelper');

    const user = await models.User.findByPk(req.user.id, {
      include: [
        {
          model: models.HeadOffice,
          as: 'headOffices',
          through: { attributes: [] }
        }
      ]
    });

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    const headOffices = await resolveUserHeadOffices(user, models, sequelize);

    res.json({
      success: true,
      data: headOffices
    });
  } catch (error) {
    console.error('Get my head offices error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

// CHECK user dependencies before deletion
const checkUserDependencies = async (req, res) => {
  try {
    // Get models from app context
    const models = req.app.get('models');
    const { User, Expense, Attendance, OfflineBgTracking, DoctorVisit, Ticket } = models;

    const user = await User.findByPk(req.params.id);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Check all dependencies
    const dependencies = {};

    // Check main tables
    const expenseCount = await Expense.count({ where: { user_id: req.params.id } });
    if (expenseCount > 0) dependencies.expenses = expenseCount;

    const attendanceCount = await Attendance.count({ where: { user_id: req.params.id } });
    if (attendanceCount > 0) dependencies.attendance = attendanceCount;

    const locationCount = OfflineBgTracking ? await OfflineBgTracking.count({ where: { user_id: req.params.id, entity_type: 'location' } }) : 0;
    if (locationCount > 0) dependencies.locations = locationCount;

    const doctorVisitCount = await DoctorVisit.count({ where: { user_id: req.params.id } });
    if (doctorVisitCount > 0) dependencies.doctorVisits = doctorVisitCount;

    const ticketCount = await Ticket.count({ where: { user_id: req.params.id } });
    if (ticketCount > 0) dependencies.tickets = ticketCount;

    // Check audit trail references
    const createdUsersCount = await User.count({ where: { created_by: req.params.id } });
    if (createdUsersCount > 0) dependencies.createdUsers = createdUsersCount;

    const updatedUsersCount = await User.count({ where: { updated_by: req.params.id } });
    if (updatedUsersCount > 0) dependencies.updatedUsers = updatedUsersCount;

    const approvedAttendanceCount = await Attendance.count({ where: { approved_by: req.params.id } });
    if (approvedAttendanceCount > 0) dependencies.approvedAttendance = approvedAttendanceCount;

    // Check other models dynamically
    const otherModels = [
      'ChemistVisit', 'StockistVisit', 'SalesActivity',
      'UserHeadOffice', 'UserManager', 'UserShift',
      'NotificationRecipient', 'Order', 'SalesTarget', 'Version'
    ];

    for (const modelName of otherModels) {
      if (models[modelName]) {
        try {
          const count = await models[modelName].count({ where: { user_id: req.params.id } });
          if (count > 0) {
            dependencies[modelName.toLowerCase()] = count;
          }
        } catch (err) {
          // Model doesn't have user_id field, skip
        }
      }
    }

    const canDelete = Object.keys(dependencies).length === 0;

    res.json({
      success: true,
      canDelete,
      dependencies,
      totalRecords: Object.values(dependencies).reduce((sum, count) => sum + count, 0),
      message: canDelete
        ? 'User can be safely deleted'
        : 'User has dependencies that will be automatically handled during deletion'
    });
  } catch (error) {
    console.error('Check user dependencies error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to check user dependencies'
    });
  }
};

// GET foreign key constraints for users table
const getUserConstraints = async (req, res) => {
  try {
    const sequelize = req.app.get('sequelize');

    // Query to get all foreign key constraints referencing users table
    const constraints = await sequelize.query(`
      SELECT DISTINCT
        tc.table_name,
        kcu.column_name,
        tc.constraint_name,
        tc.constraint_type
      FROM information_schema.table_constraints tc
      JOIN information_schema.key_column_usage kcu 
        ON tc.constraint_name = kcu.constraint_name
      JOIN information_schema.constraint_column_usage ccu 
        ON ccu.constraint_name = tc.constraint_name
      WHERE tc.constraint_type = 'FOREIGN KEY'
        AND ccu.table_name = 'users'
        AND tc.table_schema = 'public'
      ORDER BY tc.table_name, kcu.column_name;
    `, { type: sequelize.QueryTypes.SELECT });

    // Also check specific user references
    const userId = req.params.id || 'a9741e97-235e-4101-ab23-94988baf2d46';
    const userReferences = {};

    for (const constraint of constraints) {
      try {
        const [result] = await sequelize.query(`
          SELECT COUNT(*) as count FROM "${constraint.table_name}" 
          WHERE "${constraint.column_name}" = :userId
        `, {
          replacements: { userId },
          type: sequelize.QueryTypes.SELECT
        });

        if (result.count > 0) {
          userReferences[`${constraint.table_name}.${constraint.column_name}`] = parseInt(result.count);
        }
      } catch (err) {
        console.log(`Could not check ${constraint.table_name}.${constraint.column_name}`);
      }
    }

    res.json({
      success: true,
      constraints,
      userReferences,
      message: `Found ${constraints.length} foreign key constraints referencing users table`
    });
  } catch (error) {
    console.error('Get user constraints error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to get user constraints'
    });
  }
};

// SOFT DELETE a user (recommended approach)
const softDeleteUser = async (req, res) => {
  try {
    // Get the User model from app context
    const { User } = req.app.get('models');
    const user = await User.findByPk(req.params.id);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Instead of deleting, just deactivate the user
    await user.update({
      is_active: false,
      updated_by: req.user?.id || null // If you have current user context
    });

    res.json({
      success: true,
      message: 'User deactivated successfully'
    });
  } catch (error) {
    console.error('Soft delete user error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Failed to deactivate user'
    });
  }
};

// DELETE user with options (more control)
const deleteUserWithOptions = async (req, res) => {
  try {
    // Get models from app context
    const { User, Expense } = req.app.get('models');
    const sequelize = req.app.get('sequelize');

    const user = await User.findByPk(req.params.id);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Get options from request body
    const {
      deleteExpenses = true,
      clearAuditTrail = true,
      replacementUserId = null
    } = req.body;

    // Use a transaction to handle all operations
    const transaction = await sequelize.transaction();

    try {
      // Get counts for reporting
      const expenseCount = await Expense.count({ where: { user_id: req.params.id } });
      const createdUsersCount = await User.count({ where: { created_by: req.params.id } });
      const updatedUsersCount = await User.count({ where: { updated_by: req.params.id } });

      let deletedRecords = {
        user: 1,
        expenses: 0,
        clearedCreatedByReferences: 0,
        clearedUpdatedByReferences: 0,
        reassignedToUser: replacementUserId
      };

      // Handle expenses
      if (deleteExpenses) {
        await Expense.destroy({
          where: { user_id: req.params.id },
          transaction
        });
        deletedRecords.expenses = expenseCount;
      } else if (replacementUserId) {
        // Reassign expenses to another user
        const replacementUser = await User.findByPk(replacementUserId);
        if (replacementUser) {
          await Expense.update(
            {
              user_id: replacementUserId,
              user_name: replacementUser.name
            },
            {
              where: { user_id: req.params.id },
              transaction
            }
          );
          deletedRecords.reassignedExpenses = expenseCount;
        }
      }

      // Handle audit trail
      if (clearAuditTrail) {
        // Clear created_by references
        await User.update(
          { created_by: replacementUserId || null },
          {
            where: { created_by: req.params.id },
            transaction
          }
        );
        deletedRecords.clearedCreatedByReferences = createdUsersCount;

        // Clear updated_by references
        await User.update(
          { updated_by: replacementUserId || null },
          {
            where: { updated_by: req.params.id },
            transaction
          }
        );
        deletedRecords.clearedUpdatedByReferences = updatedUsersCount;
      }

      // Delete the user
      await user.destroy({ transaction });

      // Commit the transaction
      await transaction.commit();

      res.json({
        success: true,
        message: 'User deleted with specified options',
        deletedRecords
      });
    } catch (error) {
      // Rollback the transaction on error
      await transaction.rollback();
      throw error;
    }
  } catch (error) {
    console.error('Delete user with options error:', error);

    if (error.name === 'SequelizeForeignKeyConstraintError') {
      return res.status(400).json({
        success: false,
        message: 'Cannot delete user due to foreign key constraints.',
        details: error.message
      });
    }

    res.status(500).json({
      success: false,
      message: error.message || 'Failed to delete user'
    });
  }
};

// FORCE DELETE a user (use with caution) - kept for backward compatibility
const forceDeleteUser = async (req, res) => {
  // Just call deleteUser since it now handles everything
  return deleteUser(req, res);
};

// GET state information for State Head user
const getMyState = async (req, res) => {
  try {
    // Get the User and State models from app context
    const { User, State } = req.app.get('models');

    // Check if user is a State Head
    if (req.user.role !== 'State Head') {
      return res.status(403).json({
        success: false,
        message: 'Access denied. Only State Head users can access this endpoint.'
      });
    }

    // Get the state assigned to this State Head user
    const stateHeadUser = await User.findByPk(req.user.id);
    if (!stateHeadUser || !stateHeadUser.state_id) {
      return res.status(400).json({
        success: false,
        message: 'State Head user does not have a state assigned.'
      });
    }

    // Find the state information
    const state = await State.findByPk(stateHeadUser.state_id);
    if (!state) {
      return res.status(404).json({
        success: false,
        message: 'Assigned state not found.'
      });
    }

    res.json({
      success: true,
      data: {
        id: state.id,
        name: state.name,
        code: state.code,
        country: state.country,
        createdAt: state.created_at,
        updatedAt: state.updated_at
      }
    });
  } catch (error) {
    console.error('Error fetching state for State Head:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// REGISTER ADMIN (no auth required - for initial setup)
const registerAdmin = async (req, res) => {
  try {
    // Get the User model from app context
    const { User } = req.app.get('models');

    // Validate required fields
    if (!req.body.name) return res.status(400).json({ success: false, message: 'Name is required' });
    if (!req.body.email) return res.status(400).json({ success: false, message: 'Email is required' });
    if (!req.body.password) return res.status(400).json({ success: false, message: 'Password is required' });
    if (!req.body.employeeCode) return res.status(400).json({ success: false, message: 'Employee Code is required' });

    // Check if user already exists
    const existingUser = await User.findOne({ where: { email: req.body.email } });
    if (existingUser) {
      return res.status(400).json({ success: false, message: 'User already exists' });
    }

    // Check if employee code already exists
    const existingEmployeeCode = await User.findOne({ where: { employee_code: req.body.employeeCode } });
    if (existingEmployeeCode) {
      return res.status(400).json({ success: false, message: 'Employee Code already exists' });
    }

    // Convert camelCase to snake_case for PostgreSQL
    const userData = {};
    Object.keys(req.body).forEach(key => {
      // Skip relationship fields for now
      if (['headOffices', 'designation', 'branch', 'department', 'employmentType', 'state', 'headOffice'].includes(key)) return;

      const snakeCaseKey = key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);

      // Handle password field specially
      if (key === 'password') {
        userData['password_hash'] = req.body[key]; // Will be hashed by model hook
      } else {
        userData[snakeCaseKey] = req.body[key];
      }
    });

    // Force admin role and set default values
    userData.role = 'Admin';
    userData.email_verified = true;
    userData.email_verified_at = new Date();
    userData.is_active = true;

    const user = await User.create(userData);

    // Transform user to match MongoDB format (without sensitive data)
    const transformedUser = {
      _id: user.id,
      id: user.id,
      employeeCode: user.employee_code,
      name: user.name,
      email: user.email,
      mobileNumber: user.mobile_number,
      gender: user.gender,
      religion: user.religion,
      role: user.role,
      isActive: user.is_active,
      emailVerified: user.email_verified,
      createdAt: user.created_at,
      updatedAt: user.updated_at
    };

    res.status(201).json({
      success: true,
      message: 'Admin registered successfully',
      data: transformedUser
    });
  } catch (error) {
    console.error('Register admin error:', error);
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};

// REGISTER USER (no auth required - for creating regular users)
const registerUser = async (req, res) => {
  try {
    // Get the User model from app context
    const { User } = req.app.get('models');

    // Validate required fields
    if (!req.body.name) return res.status(400).json({ success: false, message: 'Name is required' });
    if (!req.body.email) return res.status(400).json({ success: false, message: 'Email is required' });
    if (!req.body.password) return res.status(400).json({ success: false, message: 'Password is required' });
    if (!req.body.employeeCode) return res.status(400).json({ success: false, message: 'Employee Code is required' });

    // Check if user already exists
    const existingUser = await User.findOne({ where: { email: req.body.email } });
    if (existingUser) {
      return res.status(400).json({ success: false, message: 'User already exists' });
    }

    // Check if employee code already exists
    const existingEmployeeCode = await User.findOne({ where: { employee_code: req.body.employeeCode } });
    if (existingEmployeeCode) {
      return res.status(400).json({ success: false, message: 'Employee Code already exists' });
    }

    // Convert camelCase to snake_case for PostgreSQL
    const userData = {};
    Object.keys(req.body).forEach(key => {
      // Skip relationship fields for now
      if (['headOffices', 'designation', 'branch', 'department', 'employmentType', 'state', 'headOffice'].includes(key)) return;

      const snakeCaseKey = key.replace(/[A-Z]/g, letter => `_${letter.toLowerCase()}`);

      // Handle password field specially
      if (key === 'password') {
        userData['password_hash'] = req.body[key]; // Will be hashed by model hook
      } else {
        userData[snakeCaseKey] = req.body[key];
      }
    });

    // Set role from request or default to 'MSR'
    userData.role = normalizeRole(req.body.role) || 'MSR';
    userData.email_verified = true;
    userData.email_verified_at = new Date();
    userData.is_active = true;

    const user = await User.create(userData);

    // Transform user to match MongoDB format (without sensitive data)
    const transformedUser = {
      _id: user.id,
      id: user.id,
      employeeCode: user.employee_code,
      name: user.name,
      email: user.email,
      mobileNumber: user.mobile_number,
      gender: user.gender,
      religion: user.religion,
      role: user.role,
      isActive: user.is_active,
      emailVerified: user.email_verified,
      createdAt: user.created_at,
      updatedAt: user.updated_at
    };

    res.status(201).json({
      success: true,
      message: 'User registered successfully',
      data: transformedUser
    });
  } catch (error) {
    console.error('Register user error:', error);
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};

// UPDATE user status (activate/deactivate)
const updateUserStatus = async (req, res) => {
  try {
    const { User } = req.app.get('models');
    const { id } = req.params;
    const { isActive } = req.body;

    // Validate input
    if (typeof isActive !== 'boolean') {
      return res.status(400).json({
        success: false,
        message: 'isActive must be a boolean value'
      });
    }

    // Find user
    const user = await User.findByPk(id);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Update status
    user.is_active = isActive;
    await user.save();

    // Transform user to match MongoDB format
    const transformedUser = {
      _id: user.id,
      id: user.id,
      employeeCode: user.employee_code,
      name: user.name,
      email: user.email,
      mobileNumber: user.mobile_number,
      gender: user.gender,
      religion: user.religion,
      role: user.role,
      isActive: user.is_active,
      emailVerified: user.email_verified,
      createdAt: user.created_at,
      updatedAt: user.updated_at
    };

    res.json({
      success: true,
      message: `User ${isActive ? 'activated' : 'deactivated'} successfully`,
      data: transformedUser
    });
  } catch (error) {
    console.error('Update user status error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// UPDATE FCM Token (POST/PUT)
const updateFcmToken = async (req, res) => {
  try {
    const { User } = req.app.get('models');
    const userId = req.user.id; // Get user ID from auth token
    const { fcmToken } = req.body;

    // Validate FCM token
    if (!fcmToken || typeof fcmToken !== 'string' || fcmToken.trim() === '') {
      return res.status(400).json({
        success: false,
        message: 'Valid FCM token is required'
      });
    }

    // Find user
    const user = await User.findByPk(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Update FCM token
    user.fcm_token = fcmToken.trim();
    await user.save();

    console.log(`✅ FCM token updated for user ${user.name} (${user.id})`);

    res.json({
      success: true,
      message: 'FCM token updated successfully',
      data: {
        userId: user.id,
        fcmToken: user.fcm_token
      }
    });
  } catch (error) {
    console.error('Update FCM token error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// DELETE FCM Token
const deleteFcmToken = async (req, res) => {
  try {
    const { User } = req.app.get('models');
    const userId = req.user.id; // Get user ID from auth token

    // Find user
    const user = await User.findByPk(userId);
    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    // Remove FCM token
    user.fcm_token = null;
    await user.save();

    console.log(`✅ FCM token deleted for user ${user.name} (${user.id})`);

    res.json({
      success: true,
      message: 'FCM token deleted successfully'
    });
  } catch (error) {
    console.error('Delete FCM token error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// Force Logout a specific user
const forceLogoutUser = async (req, res) => {
  try {
    const { id } = req.params;
    const { User } = req.app.get('models');

    const user = await User.findByPk(id);
    if (!user) {
      return res.status(404).json({ success: false, message: 'User not found' });
    }

    await user.update({ tokens_valid_after: new Date() });
    
    // Log Activity
    const UserActivityLogService = require('../userActivityLog/userActivityLogService');
    await UserActivityLogService.logActivity(req, {
      userId: user.id,
      email: user.email,
      action: 'REVOKE_SESSION',
      details: { adminId: req.user.id, adminEmail: req.user.email }
    });

    res.json({
      success: true,
      message: `Forced logout completed for ${user.name} successfully.`
    });
  } catch (error) {
    console.error('Force logout user error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// Force Logout all users
const forceLogoutAllUsers = async (req, res) => {
  try {
    const { User } = req.app.get('models');
    
    // Update all users tokens_valid_after timestamp
    await User.update(
      { tokens_valid_after: new Date() },
      { where: {} }
    );

    // Log Activity
    const UserActivityLogService = require('../userActivityLog/userActivityLogService');
    await UserActivityLogService.logActivity(req, {
      userId: req.user.id,
      email: req.user.email,
      action: 'REVOKE_ALL_SESSIONS',
      details: { adminId: req.user.id, adminEmail: req.user.email }
    });

    res.json({
      success: true,
      message: 'Forced logout completed for all users successfully.'
    });
  } catch (error) {
    console.error('Force logout all users error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

// Force logout all user sessions associated with a specific device_id
const forceLogoutByDevice = async (req, res) => {
  try {
    const { device_id } = req.body;
    if (!device_id) {
      return res.status(400).json({ success: false, message: 'device_id is required' });
    }

    const sequelize = req.app.get('sequelize');
    const models = req.app.get('models');
    const { UserDevice, User } = models;

    // Find all users who have ever bound to this device ID
    const userDevices = await UserDevice.findAll({
      where: {
        [Op.or]: [
          { device_id: device_id },
          { android_id: device_id },
          { device_fingerprint: device_id }
        ]
      },
      attributes: ['user_id']
    });

    const userIds = [...new Set(userDevices.map(ud => ud.user_id).filter(Boolean))];

    if (userIds.length > 0) {
      await User.update(
        { tokens_valid_after: new Date() },
        { where: { id: userIds } }
      );
    }

    // Log Activity
    const UserActivityLogService = require('../userActivityLog/userActivityLogService');
    await UserActivityLogService.logActivity(req, {
      userId: req.user.id,
      email: req.user.email,
      action: 'REVOKE_DEVICE_SESSIONS',
      details: { deviceId: device_id, loggedOutUserCount: userIds.length, adminId: req.user.id, adminEmail: req.user.email }
    });

    res.json({
      success: true,
      message: `Forced logout completed for device ${device_id} successfully. Affected users: ${userIds.length}`
    });
  } catch (error) {
    console.error('Force logout by device error:', error);
    res.status(500).json({ success: false, message: error.message });
  }
};

module.exports = {
  getAllUsers,
  getUsersByRole,
  getUserById,
  createUser,
  updateUser,
  updateUserPassword,
  checkUserDependencies,
  getUserConstraints,
  softDeleteUser,
  deleteUserWithOptions,
  forceDeleteUser,
  getMyHeadOffices,
  registerAdmin,
  registerUser,
  getUsersByState,
  getMyState,
  updateUserStatus,
  updateFcmToken,
  deleteFcmToken,
  forceLogoutUser,
  forceLogoutAllUsers,
  forceLogoutByDevice
};