const { DataTypes } = require('sequelize');
const { isUUID, sanitizePayload, resolveHeadOfficeId, resolveAreaId, resolveClientGeneratedId } = require('../utils/sanitizer');

// GET all chemists
const getAllChemists = async (req, res) => {
  try {
    const models = req.app.get('models');
    if (!models || !models.Chemist || !models.HeadOffice || !models.ChemistAnnualTurnover || !models.Area) {
      throw new Error('Required models are not available');
    }
    const { Chemist, HeadOffice, ChemistAnnualTurnover, Area, ChemistVisit } = models;

    const chemists = await Chemist.findAll({
      include: [
        {
          model: HeadOffice,
          as: 'HeadOffice',
          attributes: ['id', 'name']
        },
        {
          model: ChemistAnnualTurnover,
          as: 'AnnualTurnovers',
          attributes: ['year', 'amount']
        },
        {
          model: Area,
          as: 'Area',
          attributes: ['id', 'name']
        }
      ]
    });

    const chemistIds = chemists.map(c => c.id);

    // Fetch last visits by the logged-in user
    const lastVisits = chemistIds.length > 0 && req.user ? await ChemistVisit.findAll({
      where: {
        user_id: req.user.id,
        chemist_id: { [require('sequelize').Op.in]: chemistIds }
      },
      attributes: [
        'chemist_id',
        [require('sequelize').fn('max', require('sequelize').col('date')), 'last_visit_date']
      ],
      group: ['chemist_id'],
      raw: true
    }) : [];

    const lastVisitMap = {};
    lastVisits.forEach(v => {
      lastVisitMap[v.chemist_id] = v.last_visit_date;
    });

    // Fetch last visits by ANY user
    const lastVisitsAny = chemistIds.length > 0 ? await ChemistVisit.findAll({
      where: {
        chemist_id: { [require('sequelize').Op.in]: chemistIds }
      },
      attributes: [
        'chemist_id',
        [require('sequelize').fn('max', require('sequelize').col('date')), 'last_visit_date']
      ],
      group: ['chemist_id'],
      raw: true
    }) : [];

    const lastVisitAnyMap = {};
    lastVisitsAny.forEach(v => {
      lastVisitAnyMap[v.chemist_id] = v.last_visit_date;
    });

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const transformedChemists = chemists.map(chemist => {
      const chemistObj = chemist.toJSON();

      // Requesting user's last visit
      const lastVisitedDate = lastVisitMap[chemistObj.id] || null;
      let daysSinceLastVisit = null;
      if (lastVisitedDate) {
        const visitDate = new Date(lastVisitedDate);
        visitDate.setHours(0, 0, 0, 0);
        const diffTime = today - visitDate;
        daysSinceLastVisit = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      }

      // Any user's last visit
      const lastVisitedDateAny = lastVisitAnyMap[chemistObj.id] || null;
      let daysSinceLastVisitAny = null;
      if (lastVisitedDateAny) {
        const visitDate = new Date(lastVisitedDateAny);
        visitDate.setHours(0, 0, 0, 0);
        const diffTime = today - visitDate;
        daysSinceLastVisitAny = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      }

      const {
        id,
        created_at,
        updated_at,
        head_office_id,
        area_id,
        headOfficeId,
        areaId,
        AnnualTurnovers,
        HeadOffice,
        Area,
        ...cleanChemistObj
      } = chemistObj;

      return {
        ...cleanChemistObj,
        annualTurnover: chemistObj.AnnualTurnovers ? chemistObj.AnnualTurnovers.map(turnover => ({
          year: turnover.year,
          amount: parseFloat(turnover.amount)
        })) : [],
        headOffice: chemistObj.HeadOffice || chemistObj.headOffice,
        headOfficeId: chemistObj.head_office_id || chemistObj.headOfficeId || chemistObj.HeadOffice?.id || null,
        head_office_id: chemistObj.head_office_id || chemistObj.headOfficeId || chemistObj.HeadOffice?.id || null,
        area: chemistObj.Area || null,
        areaId: chemistObj.area_id || chemistObj.areaId || chemistObj.Area?.id || null,
        area_id: chemistObj.area_id || chemistObj.areaId || chemistObj.Area?.id || null,
        is_assigned_to_area: !!(chemistObj.area_id || chemistObj.areaId || chemistObj.Area?.id),
        id: chemistObj.id,
        _id: chemistObj.id,
        createdAt: chemistObj.created_at,
        updatedAt: chemistObj.updated_at,
        geo_image_status: !!chemistObj.geo_image_url,

        // Visited stats (by current requesting user)
        lastVisitedDate: lastVisitedDate,
        daysSinceLastVisit: daysSinceLastVisit,

        // Visited stats (by any user)
        lastVisitedDateAny: lastVisitedDateAny,
        daysSinceLastVisitAny: daysSinceLastVisitAny
      };
    });

    res.json({
      success: true,
      count: transformedChemists.length,
      data: transformedChemists
    });
  } catch (error) {
    console.error('Get all chemists error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET chemist by ID
const getChemistById = async (req, res) => {
  try {
    const models = req.app.get('models');
    if (!models || !models.Chemist || !models.HeadOffice || !models.ChemistAnnualTurnover || !models.Area || !models.ChemistVisit || !models.User) {
      throw new Error('Required models are not available');
    }
    const { Chemist, HeadOffice, ChemistAnnualTurnover, Area, ChemistVisit, User } = models;

    const chemist = await Chemist.findByPk(req.params.id, {
      include: [
        {
          model: HeadOffice,
          as: 'HeadOffice',
          attributes: ['id', 'name']
        },
        {
          model: ChemistAnnualTurnover,
          as: 'AnnualTurnovers',
          attributes: ['year', 'amount']
        },
        {
          model: Area,
          as: 'Area',
          attributes: ['id', 'name']
        }
      ]
    });

    if (!chemist) {
      return res.status(404).json({
        success: false,
        message: 'Chemist not found'
      });
    }

    // Fetch visits history for this chemist
    const visits = await ChemistVisit.findAll({
      where: { chemist_id: chemist.id },
      include: [
        {
          model: User,
          as: 'User',
          attributes: ['id', 'name', 'email']
        }
      ],
      order: [['date', 'DESC'], ['created_at', 'DESC']]
    });

    const formattedVisits = visits.map(v => {
      const vObj = v.toJSON();
      return {
        id: vObj.id,
        date: vObj.date,
        notes: vObj.notes,
        latitude: vObj.latitude,
        longitude: vObj.longitude,
        confirmed: vObj.confirmed,
        userName: vObj.User ? vObj.User.name : 'Unknown',
        userEmail: vObj.User ? vObj.User.email : null,
        createdAt: vObj.created_at,
        updatedAt: vObj.updated_at
      };
    });

    const chemistObj = chemist.toJSON();
    const {
      id,
      created_at,
      updated_at,
      head_office_id,
      area_id,
      headOfficeId,
      areaId,
      AnnualTurnovers,
      HeadOffice: hoDiscard,
      Area: areaDiscard,
      ...cleanChemistObj
    } = chemistObj;

    const transformedChemist = {
      ...cleanChemistObj,
      annualTurnover: chemistObj.AnnualTurnovers ? chemistObj.AnnualTurnovers.map(turnover => ({
        year: turnover.year,
        amount: parseFloat(turnover.amount)
      })) : [],
      headOffice: chemistObj.HeadOffice || chemistObj.headOffice,
      area: chemistObj.Area || null,
      is_assigned_to_area: !!chemistObj.area_id,
      _id: chemistObj.id,
      createdAt: chemistObj.created_at,
      updatedAt: chemistObj.updated_at,
      geo_image_status: !!chemistObj.geo_image_url,
      
      // Visit History
      visit_history: formattedVisits
    };

    res.json({
      success: true,
      data: transformedChemist
    });
  } catch (error) {
    console.error('Get chemist by ID error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// CREATE a new chemist
const createChemist = async (req, res) => {
  try {
    const models = req.app.get('models');
    const sequelize = req.app.get('sequelize');
    if (!models || !models.Chemist || !models.HeadOffice || !models.ChemistAnnualTurnover || !models.Area || !sequelize) {
      throw new Error('Required models or Sequelize instance are not available');
    }
    const { Chemist, HeadOffice, ChemistAnnualTurnover, Area } = models;

    // Log the incoming request body for debugging
    console.log('Incoming chemist data:', JSON.stringify(req.body, null, 2));

    // Process the incoming data
    const sanitizedBody = sanitizePayload(req.body) || {};
    const chemistData = { ...sanitizedBody };

    // Resolve head office ID
    const resolvedHeadOfficeId = resolveHeadOfficeId(chemistData, req.user);
    chemistData.headOfficeId = resolvedHeadOfficeId;
    delete chemistData.head_office_id;
    delete chemistData.headOffice;
    delete chemistData.head_office;

    // Resolve area ID
    const resolvedAreaId = resolveAreaId(chemistData);
    if (resolvedAreaId !== null && resolvedAreaId !== undefined) {
      chemistData.areaId = resolvedAreaId;
      delete chemistData.area;
      delete chemistData.area_id;
    }

    // Handle field name conversions from camelCase to snake_case
    const fieldMappings = {
      firmName: 'firm_name',
      contactPersonName: 'contact_person_name',
      mobileNo: 'mobile_no',
      emailId: 'email_id',
      drugLicenseNumber: 'drug_license_number',
      gstNo: 'gst_no',
      yearsInBusiness: 'years_in_business',
      headOfficeId: 'head_office_id',
      areaId: 'area_id',
      area: 'area_id',
      created_by_name: 'created_by_name'
    };

    // Convert field names and collect data for the main chemist record
    const chemistRecordData = {};
    Object.keys(chemistData).forEach(key => {
      // Skip annualTurnover as it will be handled separately
      if (key === 'annualTurnover') return;

      const dbFieldName = fieldMappings[key] || key;
      // Convert empty strings to null for optional fields
      const value = chemistData[key];
      chemistRecordData[dbFieldName] = (value === '' || value === undefined) ? null : value;
    });

    // Validate that headOfficeId is provided
    if (!chemistRecordData.head_office_id) {
      return res.status(400).json({
        success: false,
        message: 'Head Office ID is required'
      });
    }

    if (!isUUID(chemistRecordData.head_office_id)) {
      return res.status(400).json({
        success: false,
        message: `Head Office ID '${chemistRecordData.head_office_id}' is not a valid UUID format`
      });
    }

    const hoRecord = await HeadOffice.findByPk(chemistRecordData.head_office_id);
    if (!hoRecord) {
      return res.status(400).json({
        success: false,
        message: `Head Office with ID '${chemistRecordData.head_office_id}' does not exist`
      });
    }

    // Validate area existence if supplied, safely fallback to null if not found
    if (chemistRecordData.area_id) {
      if (!isUUID(chemistRecordData.area_id)) {
        console.warn(`⚠️ Warning: Area ID '${chemistRecordData.area_id}' is not a valid UUID. Resetting area_id to null.`);
        chemistRecordData.area_id = null;
      } else {
        const areaRecord = await Area.findByPk(chemistRecordData.area_id);
        if (!areaRecord) {
          console.warn(`⚠️ Warning: Area '${chemistRecordData.area_id}' does not exist. Resetting area_id to null.`);
          chemistRecordData.area_id = null;
        }
      }
    }

    // Validate that firmName is provided
    if (!chemistRecordData.firm_name) {
      return res.status(400).json({
        success: false,
        message: 'Firm Name is required'
      });
    }

    // Handle geo_image upload if file is provided
    if (req.file) {
      console.log('Processing geo_image upload...');
      const cloudinary = require('../config/cloudinary');

      try {
        const result = await new Promise((resolve, reject) => {
          const upload_stream = cloudinary.uploader.upload_stream(
            {
              folder: 'chemist_geo_images',
              resource_type: 'auto',
              transformation: [
                { width: 1200, height: 1200, crop: 'limit' },
                { quality: 'auto' }
              ]
            },
            (error, result) => {
              if (error) {
                reject(error);
              } else {
                resolve(result);
              }
            }
          );
          upload_stream.end(req.file.buffer);
        });

        chemistRecordData.geo_image_url = result.secure_url;
        console.log('Geo-image uploaded to Cloudinary:', result.secure_url);
      } catch (uploadError) {
        console.error('Cloudinary upload error:', uploadError);
        // Continue with chemist creation even if image upload fails
      }
    }

    // Start a transaction
    const transaction = await sequelize.transaction();

    try {
      console.log('Creating chemist with data:', chemistRecordData);
      const chemist = await Chemist.create(chemistRecordData, { transaction });
      console.log('Chemist created successfully:', chemist.id);

      // Handle annual turnover data if provided
      if (chemistData.annualTurnover && Array.isArray(chemistData.annualTurnover) && chemistData.annualTurnover.length > 0) {
        // Create annual turnover records
        const annualTurnoverRecords = chemistData.annualTurnover.map(turnover => ({
          chemist_id: chemist.id,
          year: parseInt(turnover.year, 10),
          amount: parseFloat(turnover.amount)
        })).filter(turnover => !isNaN(turnover.year) && !isNaN(turnover.amount));

        if (annualTurnoverRecords.length > 0) {
          await ChemistAnnualTurnover.bulkCreate(annualTurnoverRecords, { transaction });
        }
      }

      // Fetch the created chemist with associations
      const createdChemist = await Chemist.findByPk(chemist.id, {
        include: [
          {
            model: HeadOffice,
            as: 'HeadOffice',
            attributes: ['id', 'name']
          },
          {
            model: ChemistAnnualTurnover,
            as: 'AnnualTurnovers',
            attributes: ['year', 'amount']
          },
          {
            model: Area,
            as: 'Area',
            attributes: ['id', 'name']
          }
        ],
        transaction
      });

      // Commit the transaction
      await transaction.commit();

      // Transform the response to match the MongoDB format
      const chemistObj = createdChemist.toJSON();
      const transformedChemist = {
        ...chemistObj,
        // Convert annual_turnover to the format expected by the frontend
        annual_turnover: chemistObj.AnnualTurnovers ? chemistObj.AnnualTurnovers.map(turnover => ({
          year: turnover.year,
          amount: parseFloat(turnover.amount)
        })) : [],
        annualTurnover: chemistObj.AnnualTurnovers ? chemistObj.AnnualTurnovers.map(turnover => ({
          year: turnover.year,
          amount: parseFloat(turnover.amount)
        })) : [],
        headOffice: chemistObj.HeadOffice || chemistObj.headOffice,
        area: chemistObj.Area || null,
        is_assigned_to_area: !!chemistObj.area_id,
        _id: chemistObj.id,
        createdAt: chemistObj.created_at,
        updatedAt: chemistObj.updated_at,
        // Remove the nested objects
        AnnualTurnovers: undefined,
        HeadOffice: undefined,
        Area: undefined
      };

      // Auto-create notification for Admin users about new chemist creation
      try {
        const { Notification, NotificationRecipient, User } = models;
        if (Notification && NotificationRecipient && User) {
          const adminUsers = await User.findAll({
            where: { role: ['Super Admin', 'Admin'], is_active: true },
            attributes: ['id']
          });
          if (adminUsers && adminUsers.length > 0) {
            const chemistTitle = chemistRecordData.firm_name || chemistRecordData.name || 'Chemist';
            const notif = await Notification.create({
              title: 'New Chemist Added',
              body: `A new chemist "${chemistTitle}" has been registered in the system.`,
              sender_id: req.user?.id || adminUsers[0].id,
              is_broadcast: false
            });
            const recipients = adminUsers.map(u => ({
              notification_id: notif.id,
              user_id: u.id,
              is_read: false
            }));
            await NotificationRecipient.bulkCreate(recipients);
          }
        }
      } catch (notifErr) {
        console.error('Error notifying admins about new chemist:', notifErr);
      }

      res.status(201).json({
        success: true,
        data: transformedChemist
      });
    } catch (error) {
      // Rollback the transaction in case of error
      await transaction.rollback();
      throw error;
    }
  } catch (error) {
    console.error('Create chemist error:', error);
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};

// UPDATE a chemist
const updateChemist = async (req, res) => {
  try {
    const models = req.app.get('models');
    const sequelize = req.app.get('sequelize');
    if (!models || !models.Chemist || !models.HeadOffice || !models.ChemistAnnualTurnover || !models.Area || !sequelize) {
      throw new Error('Required models or Sequelize instance are not available');
    }
    const { Chemist, HeadOffice, ChemistAnnualTurnover, Area, DoctorEditRequest, Notification, NotificationRecipient, User } = models;

    const chemist = await Chemist.findByPk(req.params.id);
    if (!chemist) {
      return res.status(404).json({
        success: false,
        message: 'Chemist not found'
      });
    }

    // Handle geo_image upload if file is provided
    let uploadedImageUrl = null;
    if (req.file) {
      console.log('Processing geo_image upload for update...');
      const cloudinary = require('../config/cloudinary');

      try {
        const result = await new Promise((resolve, reject) => {
          const upload_stream = cloudinary.uploader.upload_stream(
            {
              folder: 'chemist_geo_images',
              resource_type: 'auto',
              transformation: [
                { width: 1200, height: 1200, crop: 'limit' },
                { quality: 'auto' }
              ]
            },
            (error, result) => {
              if (error) {
                reject(error);
              } else {
                resolve(result);
              }
            }
          );
          upload_stream.end(req.file.buffer);
        });

        uploadedImageUrl = result.secure_url;
        console.log('Geo-image uploaded to Cloudinary:', result.secure_url);
      } catch (uploadError) {
        console.error('Cloudinary upload error:', uploadError);
        // Continue with chemist update even if image upload fails
      }
    }

    // Map headOffice to head_office_id if needed
    const chemistData = { ...req.body };
    if (chemistData.headOffice && !chemistData.head_office_id) {
      chemistData.head_office_id = chemistData.headOffice;
      delete chemistData.headOffice;
    }

    // Handle field name conversions from camelCase to snake_case
    const fieldMappings = {
      firmName: 'firm_name',
      contactPersonName: 'contact_person_name',
      mobileNo: 'mobile_no',
      emailId: 'email_id',
      drugLicenseNumber: 'drug_license_number',
      gstNo: 'gst_no',
      yearsInBusiness: 'years_in_business',
      headOfficeId: 'head_office_id',
      areaId: 'area_id',
      area: 'area_id'
    };

    // Convert field names and collect data for the main chemist record
    const chemistUpdateData = {};
    Object.keys(chemistData).forEach(key => {
      // Skip annualTurnover as it will be handled separately
      if (key === 'annualTurnover') return;

      const dbFieldName = fieldMappings[key] || key;
      // Convert empty strings to null for optional fields
      const value = chemistData[key];
      chemistUpdateData[dbFieldName] = (value === '' || value === undefined) ? null : value;
    });

    // Add uploaded image URL if available
    if (uploadedImageUrl) {
      chemistUpdateData.geo_image_url = uploadedImageUrl;
    }

    // =========================================================================
    // COORDINATES CHANGE CHECK: Only coordinate updates from non-admins require approval
    // All other edits (area, name, phone, etc.) apply directly to DB
    // =========================================================================
    const parseCoord = (val) => {
      if (val === undefined || val === null || val === '') return null;
      const num = parseFloat(val);
      return isNaN(num) ? null : Number(num.toFixed(6));
    };

    const currentLat = parseCoord(chemist.latitude);
    const currentLng = parseCoord(chemist.longitude);
    const newLat = chemistUpdateData.latitude !== undefined ? parseCoord(chemistUpdateData.latitude) : currentLat;
    const newLng = chemistUpdateData.longitude !== undefined ? parseCoord(chemistUpdateData.longitude) : currentLng;

    const hasCoordinatesChanged = (chemistUpdateData.latitude !== undefined && newLat !== currentLat) ||
                                  (chemistUpdateData.longitude !== undefined && newLng !== currentLng);

    const userRole = (req.user && req.user.role) ? req.user.role.toLowerCase() : '';
    const isAdmin = ['admin', 'super admin', 'superadmin'].includes(userRole) || (req.user && req.user.role_name && req.user.role_name.toLowerCase().includes('admin'));

    if (!isAdmin && hasCoordinatesChanged) {
      console.log(`[Chemist Location Change Request] User ${req.user?.name} (${req.user?.role}) requested coordinate change for Chemist ${chemist.firm_name} (${chemist.id})`);

      const existingTurnovers = await ChemistAnnualTurnover.findAll({
        where: { chemist_id: chemist.id },
        attributes: ['year', 'amount']
      });

      const currentChemistJson = chemist.toJSON();
      const currentSnapshot = {
        firm_name: currentChemistJson.firm_name,
        contact_person_name: currentChemistJson.contact_person_name,
        mobile_no: currentChemistJson.mobile_no,
        email_id: currentChemistJson.email_id,
        drug_license_number: currentChemistJson.drug_license_number,
        gst_no: currentChemistJson.gst_no,
        years_in_business: currentChemistJson.years_in_business,
        head_office_id: currentChemistJson.head_office_id,
        area_id: currentChemistJson.area_id,
        latitude: currentChemistJson.latitude,
        longitude: currentChemistJson.longitude,
        geo_image_url: currentChemistJson.geo_image_url,
        annualTurnover: existingTurnovers ? existingTurnovers.map(t => ({ year: t.year, amount: t.amount })) : []
      };

      const proposedChanges = {
        ...chemistUpdateData,
        annualTurnover: chemistData.annualTurnover || undefined
      };

      let editRequest = null;
      if (DoctorEditRequest) {
        const existingPending = await DoctorEditRequest.findOne({
          where: {
            category: 'chemist',
            chemist_id: chemist.id,
            user_id: req.user.id,
            status: 'Pending'
          }
        });

        if (existingPending) {
          await existingPending.update({
            proposed_changes: proposedChanges,
            current_data: currentSnapshot,
            head_office_id: chemistUpdateData.head_office_id || chemist.head_office_id,
            entity_id: chemist.id
          });
          editRequest = existingPending;
        } else {
          editRequest = await DoctorEditRequest.create({
            category: 'chemist',
            entity_id: chemist.id,
            chemist_id: chemist.id,
            user_id: req.user.id,
            head_office_id: chemistUpdateData.head_office_id || chemist.head_office_id,
            current_data: currentSnapshot,
            proposed_changes: proposedChanges,
            status: 'Pending'
          });
        }
      }

      // Send notification to Admin users
      try {
        if (Notification && NotificationRecipient && User) {
          const adminUsers = await User.findAll({
            where: { role: ['Super Admin', 'Admin'], is_active: true },
            attributes: ['id']
          });
          if (adminUsers && adminUsers.length > 0) {
            const notif = await Notification.create({
              title: 'Chemist Coordinates Change Request',
              body: `${req.user.name || 'User'} (${req.user.role || 'MR'}) requested location/coordinate changes for Chemist "${chemist.firm_name}". Please review and approve.`,
              sender_id: req.user.id,
              is_broadcast: false
            });
            const recipients = adminUsers.map(u => ({
              notification_id: notif.id,
              user_id: u.id,
              is_read: false
            }));
            await NotificationRecipient.bulkCreate(recipients);
          }
        }
      } catch (notifErr) {
        console.warn('⚠️ Notification error on chemist location change request:', notifErr.message);
      }

      return res.status(200).json({
        success: true,
        approvalRequired: true,
        message: 'Chemist coordinate changes submitted for Admin approval. Location will take effect once reviewed.',
        data: editRequest
      });
    }

    // =========================================================================
    // DIRECT DATABASE UPDATE (No coordinates changed, or requester is Admin)
    // =========================================================================

    // Start a transaction for direct update
    const transaction = await sequelize.transaction();

    try {
      await chemist.update(chemistUpdateData, { transaction });

      // Handle annual turnover data if provided
      if ('annualTurnover' in chemistData) {
        // Delete existing annual turnover records
        await ChemistAnnualTurnover.destroy({
          where: { chemist_id: chemist.id },
          transaction
        });

        // Create new annual turnover records if provided
        if (chemistData.annualTurnover && Array.isArray(chemistData.annualTurnover) && chemistData.annualTurnover.length > 0) {
          const annualTurnoverRecords = chemistData.annualTurnover.map(turnover => ({
            chemist_id: chemist.id,
            year: parseInt(turnover.year, 10),
            amount: parseFloat(turnover.amount)
          })).filter(turnover => !isNaN(turnover.year) && !isNaN(turnover.amount));

          if (annualTurnoverRecords.length > 0) {
            await ChemistAnnualTurnover.bulkCreate(annualTurnoverRecords, { transaction });
          }
        }
      }

      // Fetch the updated chemist with associations
      const updatedChemist = await Chemist.findByPk(chemist.id, {
        include: [
          {
            model: HeadOffice,
            as: 'HeadOffice',
            attributes: ['id', 'name']
          },
          {
            model: ChemistAnnualTurnover,
            as: 'AnnualTurnovers',
            attributes: ['year', 'amount']
          },
          {
            model: Area,
            as: 'Area',
            attributes: ['id', 'name']
          }
        ],
        transaction
      });

      // Commit the transaction
      await transaction.commit();

      // Transform the response to match the MongoDB format
      const chemistObj = updatedChemist.toJSON();
      const transformedChemist = {
        ...chemistObj,
        // Convert annual_turnover to the format expected by the frontend
        annual_turnover: chemistObj.AnnualTurnovers ? chemistObj.AnnualTurnovers.map(turnover => ({
          year: turnover.year,
          amount: parseFloat(turnover.amount)
        })) : [],
        annualTurnover: chemistObj.AnnualTurnovers ? chemistObj.AnnualTurnovers.map(turnover => ({
          year: turnover.year,
          amount: parseFloat(turnover.amount)
        })) : [],
        headOffice: chemistObj.HeadOffice || chemistObj.headOffice,
        area: chemistObj.Area || null,
        is_assigned_to_area: !!chemistObj.area_id,
        _id: chemistObj.id,
        createdAt: chemistObj.created_at,
        updatedAt: chemistObj.updated_at,
        // Remove the nested objects
        AnnualTurnovers: undefined,
        HeadOffice: undefined,
        Area: undefined
      };

      res.json({
        success: true,
        data: transformedChemist
      });
    } catch (error) {
      // Rollback the transaction in case of error
      await transaction.rollback();
      throw error;
    }
  } catch (error) {
    console.error('Update chemist error:', error);
    res.status(400).json({
      success: false,
      message: error.message
    });
  }
};

// DELETE a chemist
const deleteChemist = async (req, res) => {
  try {
    const models = req.app.get('models');
    if (!models || !models.Chemist) {
      throw new Error('Required models are not available');
    }
    const { Chemist } = models;

    const chemist = await Chemist.findByPk(req.params.id);
    if (!chemist) {
      return res.status(404).json({
        success: false,
        message: 'Chemist not found'
      });
    }

    await chemist.destroy();
    res.json({
      success: true,
      message: 'Chemist deleted successfully'
    });
  } catch (error) {
    console.error('Delete chemist error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET chemists by head office ID
const getChemistsByHeadOffice = async (req, res) => {
  try {
    const models = req.app.get('models');
    if (!models || !models.Chemist || !models.HeadOffice || !models.Area || !models.ChemistVisit) {
      throw new Error('Required models are not available');
    }
    const { Chemist, HeadOffice, Area, ChemistVisit } = models;

    const { headOfficeId } = req.params;
    const chemists = await Chemist.findAll({
      where: {
        head_office_id: headOfficeId
      },
      include: [
        {
          model: HeadOffice,
          as: 'HeadOffice',
          attributes: ['id', 'name']
        },
        {
          model: Area,
          as: 'Area',
          attributes: ['id', 'name']
        }
      ]
    });

    const chemistIds = chemists.map(c => c.id);

    // Fetch last visits by the logged-in user
    const lastVisits = chemistIds.length > 0 && req.user ? await ChemistVisit.findAll({
      where: {
        user_id: req.user.id,
        chemist_id: { [require('sequelize').Op.in]: chemistIds }
      },
      attributes: [
        'chemist_id',
        [require('sequelize').fn('max', require('sequelize').col('date')), 'last_visit_date']
      ],
      group: ['chemist_id'],
      raw: true
    }) : [];

    const lastVisitMap = {};
    lastVisits.forEach(v => {
      lastVisitMap[v.chemist_id] = v.last_visit_date;
    });

    // Fetch last visits by ANY user
    const lastVisitsAny = chemistIds.length > 0 ? await ChemistVisit.findAll({
      where: {
        chemist_id: { [require('sequelize').Op.in]: chemistIds }
      },
      attributes: [
        'chemist_id',
        [require('sequelize').fn('max', require('sequelize').col('date')), 'last_visit_date']
      ],
      group: ['chemist_id'],
      raw: true
    }) : [];

    const lastVisitAnyMap = {};
    lastVisitsAny.forEach(v => {
      lastVisitAnyMap[v.chemist_id] = v.last_visit_date;
    });

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const transformedChemists = chemists.map(chemist => {
      const chemistObj = chemist.toJSON();

      // Requesting user's last visit
      const lastVisitedDate = lastVisitMap[chemistObj.id] || null;
      let daysSinceLastVisit = null;
      if (lastVisitedDate) {
        const visitDate = new Date(lastVisitedDate);
        visitDate.setHours(0, 0, 0, 0);
        const diffTime = today - visitDate;
        daysSinceLastVisit = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      }

      // Any user's last visit
      const lastVisitedDateAny = lastVisitAnyMap[chemistObj.id] || null;
      let daysSinceLastVisitAny = null;
      if (lastVisitedDateAny) {
        const visitDate = new Date(lastVisitedDateAny);
        visitDate.setHours(0, 0, 0, 0);
        const diffTime = today - visitDate;
        daysSinceLastVisitAny = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      }

      const {
        id,
        created_at,
        updated_at,
        head_office_id,
        area_id,
        headOfficeId,
        areaId,
        HeadOffice,
        Area,
        ...cleanChemistObj
      } = chemistObj;

      return {
        ...cleanChemistObj,
        headOffice: chemistObj.HeadOffice || chemistObj.headOffice,
        area: chemistObj.Area || null,
        is_assigned_to_area: !!chemistObj.area_id,
        _id: chemistObj.id,
        createdAt: chemistObj.created_at,
        updatedAt: chemistObj.updated_at,
        geo_image_status: !!chemistObj.geo_image_url,

        // Visited stats (by current requesting user)
        lastVisitedDate: lastVisitedDate,
        daysSinceLastVisit: daysSinceLastVisit,

        // Visited stats (by any user)
        lastVisitedDateAny: lastVisitedDateAny,
        daysSinceLastVisitAny: daysSinceLastVisitAny
      };
    });

    res.json({
      success: true,
      count: transformedChemists.length,
      data: transformedChemists
    });
  } catch (error) {
    console.error('Get chemists by head office error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

// GET chemists for current user's head offices
const fetchChemistsForUser = async (req, res, targetUserId, { range, startDate, endDate } = {}) => {
  try {
    const models = req.app.get('models');
    const sequelize = req.app.get('sequelize');
    if (!models || !models.Chemist || !models.HeadOffice || !models.User || !models.ChemistAnnualTurnover || !models.ChemistVisit) {
      throw new Error('Required models are not available');
    }
    const { Op } = require('sequelize');
    const { Chemist, HeadOffice, User, ChemistAnnualTurnover, Area, ChemistVisit } = models;
    const { resolveUserHeadOfficeIds } = require('../utils/userHeadOfficeHelper');
    const { resolveIstDateRange } = require('../utils/istDateRange');

    const user = await User.findByPk(targetUserId);

    if (!user) {
      return res.status(404).json({
        success: false,
        message: 'User not found'
      });
    }

    const headOfficeIds = await resolveUserHeadOfficeIds(user, models, sequelize);

    if (headOfficeIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No head office assigned to your account. Please contact an administrator.'
      });
    }

    const rangeInfo = resolveIstDateRange({ range, startDate, endDate });
    const whereClause = {
      head_office_id: { [Op.in]: headOfficeIds }
    };

    const visitsInRangeByChemist = new Map();
    if (rangeInfo.hasDateFilter) {
      const rangeVisits = await ChemistVisit.findAll({
        where: {
          user_id: targetUserId,
          date: rangeInfo.dateFilter
        },
        order: [['date', 'DESC'], ['created_at', 'DESC']],
        raw: true
      });
      const visitChemistIds = [];
      for (const v of rangeVisits) {
        if (v.chemist_id && !visitsInRangeByChemist.has(v.chemist_id)) {
          visitsInRangeByChemist.set(v.chemist_id, v);
          visitChemistIds.push(v.chemist_id);
        }
      }
      if (visitChemistIds.length === 0) {
        return res.json({
          success: true,
          count: 0,
          data: []
        });
      }
      whereClause.id = { [Op.in]: visitChemistIds };
    }

    const chemists = await Chemist.findAll({
      where: whereClause,
      include: [
        {
          model: HeadOffice,
          as: 'HeadOffice',
          attributes: ['id', 'name']
        },
        {
          model: ChemistAnnualTurnover,
          as: 'AnnualTurnovers',
          attributes: ['year', 'amount']
        },
        {
          model: Area,
          as: 'Area',
          attributes: ['id', 'name']
        }
      ]
    });

    const chemistIds = chemists.map(c => c.id);

    // Fetch last visits by the target user
    const lastVisits = chemistIds.length > 0 ? await ChemistVisit.findAll({
      where: {
        user_id: targetUserId,
        chemist_id: { [Op.in]: chemistIds }
      },
      attributes: [
        'chemist_id',
        [require('sequelize').fn('max', require('sequelize').col('date')), 'last_visit_date']
      ],
      group: ['chemist_id'],
      raw: true
    }) : [];

    const lastVisitMap = {};
    lastVisits.forEach(v => {
      lastVisitMap[v.chemist_id] = v.last_visit_date;
    });

    // Fetch last visits by ANY user
    const lastVisitsAny = chemistIds.length > 0 ? await ChemistVisit.findAll({
      where: {
        chemist_id: { [require('sequelize').Op.in]: chemistIds }
      },
      attributes: [
        'chemist_id',
        [require('sequelize').fn('max', require('sequelize').col('date')), 'last_visit_date']
      ],
      group: ['chemist_id'],
      raw: true
    }) : [];

    const lastVisitAnyMap = {};
    lastVisitsAny.forEach(v => {
      lastVisitAnyMap[v.chemist_id] = v.last_visit_date;
    });

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const transformedChemists = chemists.map(chemist => {
      const chemistObj = chemist.toJSON();

      // Requesting user's last visit
      const lastVisitedDate = lastVisitMap[chemistObj.id] || null;
      let daysSinceLastVisit = null;
      if (lastVisitedDate) {
        const visitDate = new Date(lastVisitedDate);
        visitDate.setHours(0, 0, 0, 0);
        const diffTime = today - visitDate;
        daysSinceLastVisit = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      }

      // Any user's last visit
      const lastVisitedDateAny = lastVisitAnyMap[chemistObj.id] || null;
      let daysSinceLastVisitAny = null;
      if (lastVisitedDateAny) {
        const visitDate = new Date(lastVisitedDateAny);
        visitDate.setHours(0, 0, 0, 0);
        const diffTime = today - visitDate;
        daysSinceLastVisitAny = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      }

      const {
        id,
        created_at,
        updated_at,
        head_office_id,
        area_id,
        headOfficeId,
        areaId,
        AnnualTurnovers,
        HeadOffice,
        Area,
        ...cleanChemistObj
      } = chemistObj;

      const rangeVisit = visitsInRangeByChemist.get(chemistObj.id);
      return {
        ...cleanChemistObj,
        id: chemistObj.id,
        annualTurnover: chemistObj.AnnualTurnovers ? chemistObj.AnnualTurnovers.map(turnover => ({
          year: turnover.year,
          amount: parseFloat(turnover.amount)
        })) : [],
        headOffice: chemistObj.HeadOffice || chemistObj.headOffice,
        area: chemistObj.Area || null,
        is_assigned_to_area: !!chemistObj.area_id,
        _id: chemistObj.id,
        createdAt: chemistObj.created_at,
        updatedAt: chemistObj.updated_at,
        geo_image_status: !!chemistObj.geo_image_url,

        // Visited stats (by current requesting user)
        lastVisitedDate: lastVisitedDate,
        daysSinceLastVisit: daysSinceLastVisit,

        // Visited stats (by any user)
        lastVisitedDateAny: lastVisitedDateAny,
        daysSinceLastVisitAny: daysSinceLastVisitAny,

        ...(rangeVisit ? {
          visit_id: rangeVisit.id,
          visit_date: rangeVisit.date,
          visit_confirmed: !!rangeVisit.confirmed,
          visit_notes: rangeVisit.notes || ''
        } : {})
      };
    });

    res.json({
      success: true,
      count: transformedChemists.length,
      data: transformedChemists
    });
  } catch (error) {
    console.error('Get my chemists error:', error);
    res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

const getMyChemists = async (req, res) => {
  return fetchChemistsForUser(req, res, req.user.id, req.query || {});
};

// GET chemists for a user ID without requiring Bearer token (supports ?range=today, startDate, endDate)
const getChemistsByUserId = async (req, res) => {
  try {
    const { bindTenantByUserId } = require('../middleware/authMiddleware');
    const { userId } = req.params;
    const { validUuid } = await bindTenantByUserId(req, userId);
    if (!validUuid) {
      return res.status(400).json({
        success: false,
        message: 'Invalid userId format'
      });
    }
    return fetchChemistsForUser(req, res, userId, req.query || {});
  } catch (error) {
    console.error('Get chemists by userId error:', error);
    return res.status(500).json({
      success: false,
      message: error.message || 'Server error'
    });
  }
};

// Bulk create chemists
const createBulkChemists = async (req, res) => {
  try {
    const models = req.app.get('models');
    if (!models || !models.Chemist || !models.HeadOffice) {
      throw new Error('Required models are not available');
    }
    const { Chemist, HeadOffice } = models;

    // Validate request body
    if (!req.body.chemists || !Array.isArray(req.body.chemists)) {
      return res.status(400).json({
        success: false,
        message: 'Request body must contain a "chemists" array'
      });
    }

    const chemistsData = req.body.chemists;
    if (chemistsData.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'Chemists array cannot be empty'
      });
    }

    if (chemistsData.length > 100) {
      return res.status(400).json({
        success: false,
        message: 'Cannot create more than 100 chemists at once'
      });
    }

    console.log(`Creating ${chemistsData.length} chemists in bulk...`);

    // Process and validate each chemist data
    const processedChemists = [];
    const errors = [];

    for (let i = 0; i < chemistsData.length; i++) {
      const chemistData = { ...chemistsData[i] };
      try {
        // Handle head office ID field conversion
        if (chemistData.headOfficeId) {
          chemistData.head_office_id = chemistData.headOfficeId;
          delete chemistData.headOfficeId;
        } else if (chemistData.head_office_id) {
          // Keep as is
        } else if (chemistData.headOffice) {
          chemistData.head_office_id = chemistData.headOffice;
          delete chemistData.headOffice;
        }

        // Validate required fields
        if (!chemistData.name) {
          errors.push(`Chemist ${i + 1}: Name is required`);
          continue;
        }
        if (!chemistData.head_office_id) {
          errors.push(`Chemist ${i + 1}: Head Office ID is required`);
          continue;
        }

        // Add index for tracking
        chemistData._index = i + 1;
        processedChemists.push(chemistData);
      } catch (error) {
        errors.push(`Chemist ${i + 1}: ${error.message}`);
      }
    }

    // If there are validation errors, return them
    if (errors.length > 0) {
      return res.status(400).json({
        success: false,
        message: 'Validation errors found',
        errors: errors,
        validChemists: processedChemists.length,
        totalChemists: chemistsData.length
      });
    }

    // Create chemists in bulk using transaction
    const sequelize = req.app.get('sequelize');
    const transaction = await sequelize.transaction();

    try {
      // Remove _index before creating
      const cleanChemistsData = processedChemists.map(chemist => {
        const { _index, ...cleanData } = chemist;
        return cleanData;
      });

      // Bulk create chemists
      const createdChemists = await Chemist.bulkCreate(cleanChemistsData, {
        transaction,
        returning: true,
        validate: true
      });

      await transaction.commit();
      console.log(`Successfully created ${createdChemists.length} chemists`);

      // Fetch created chemists with associations
      const chemistIds = createdChemists.map(chemist => chemist.id);
      const chemistsWithAssociations = await Chemist.findAll({
        where: {
          id: { [require('sequelize').Op.in]: chemistIds }
        },
        include: [
          {
            model: HeadOffice,
            as: 'HeadOffice',
            attributes: ['id', 'name']
          },
          {
            model: Area,
            as: 'Area',
            attributes: ['id', 'name']
          }
        ]
      });

      // Transform the response
      const transformedChemists = chemistsWithAssociations.map(chemist => {
        const chemistObj = chemist.toJSON();
        return {
          ...chemistObj,
          headOffice: chemistObj.HeadOffice || chemistObj.headOffice,
          area: chemistObj.Area || null,
          is_assigned_to_area: !!chemistObj.area_id,
          _id: chemistObj.id,
          createdAt: chemistObj.created_at,
          updatedAt: chemistObj.updated_at,
          HeadOffice: undefined,
          Area: undefined
        };
      });

      res.status(201).json({
        success: true,
        message: `Successfully created ${createdChemists.length} chemists`,
        count: createdChemists.length,
        data: transformedChemists
      });
    } catch (createError) {
      await transaction.rollback();
      console.error('Bulk create error:', createError);
      res.status(400).json({
        success: false,
        message: 'Failed to create chemists',
        error: createError.message
      });
    }
  } catch (error) {
    console.error('Bulk create chemists error:', error);
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

const getVisitedChemistsInRange = async (req, res) => {
  try {
    const { Chemist, HeadOffice, User, ChemistAnnualTurnover, Area, ChemistVisit } = req.app.get('models');
    const { from, to } = req.body;

    if (!from || !to) {
      return res.status(400).json({
        success: false,
        message: 'Both "from" and "to" date parameters are required'
      });
    }

    const user = await User.findByPk(req.user.id, {
      include: [
        {
          model: HeadOffice,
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

    let headOfficeIds = [];
    if (user.headOffices && user.headOffices.length > 0) {
      headOfficeIds = user.headOffices.map(office => office.id);
    } else if (user.head_office_id) {
      headOfficeIds = [user.head_office_id];
    }

    if (headOfficeIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No head office assigned to your account. Please contact an administrator.'
      });
    }

    // Find all unique chemist IDs visited in the given range
    const visits = await ChemistVisit.findAll({
      where: {
        date: {
          [require('sequelize').Op.between]: [from, to]
        }
      },
      attributes: ['chemist_id'],
      raw: true
    });

    const visitedIds = [...new Set(visits.map(v => v.chemist_id))];

    if (visitedIds.length === 0) {
      return res.json({
        success: true,
        count: 0,
        data: []
      });
    }

    const chemists = await Chemist.findAll({
      where: {
        head_office_id: { [require('sequelize').Op.in]: headOfficeIds },
        id: { [require('sequelize').Op.in]: visitedIds }
      },
      include: [
        {
          model: HeadOffice,
          as: 'HeadOffice',
          attributes: ['id', 'name']
        },
        {
          model: ChemistAnnualTurnover,
          as: 'AnnualTurnovers',
          attributes: ['year', 'amount']
        },
        {
          model: Area,
          as: 'Area',
          attributes: ['id', 'name']
        }
      ],
      distinct: true
    });

    const chemistIds = chemists.map(c => c.id);
    const lastVisits = chemistIds.length > 0 ? await ChemistVisit.findAll({
      where: {
        user_id: req.user.id,
        chemist_id: { [require('sequelize').Op.in]: chemistIds }
      },
      attributes: [
        'chemist_id',
        [require('sequelize').fn('max', require('sequelize').col('date')), 'last_visit_date']
      ],
      group: ['chemist_id'],
      raw: true
    }) : [];

    const lastVisitMap = {};
    lastVisits.forEach(v => {
      lastVisitMap[v.chemist_id] = v.last_visit_date;
    });

    const lastVisitsAny = chemistIds.length > 0 ? await ChemistVisit.findAll({
      where: {
        chemist_id: { [require('sequelize').Op.in]: chemistIds }
      },
      attributes: [
        'chemist_id',
        [require('sequelize').fn('max', require('sequelize').col('date')), 'last_visit_date']
      ],
      group: ['chemist_id'],
      raw: true
    }) : [];

    const lastVisitAnyMap = {};
    lastVisitsAny.forEach(v => {
      lastVisitAnyMap[v.chemist_id] = v.last_visit_date;
    });

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const transformedChemists = chemists.map(chemist => {
      const chemistObj = chemist.toJSON();
      const lastVisitedDate = lastVisitMap[chemistObj.id] || null;
      let daysSinceLastVisit = null;
      if (lastVisitedDate) {
        const visitDate = new Date(lastVisitedDate);
        visitDate.setHours(0, 0, 0, 0);
        const diffTime = today - visitDate;
        daysSinceLastVisit = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      }

      const lastVisitedDateAny = lastVisitAnyMap[chemistObj.id] || null;
      let daysSinceLastVisitAny = null;
      if (lastVisitedDateAny) {
        const visitDate = new Date(lastVisitedDateAny);
        visitDate.setHours(0, 0, 0, 0);
        const diffTime = today - visitDate;
        daysSinceLastVisitAny = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      }

      const {
        id,
        created_at,
        updated_at,
        head_office_id,
        area_id,
        headOfficeId,
        areaId,
        AnnualTurnovers,
        HeadOffice: hoDiscard,
        Area: areaDiscard,
        ...cleanChemistObj
      } = chemistObj;

      return {
        ...cleanChemistObj,
        annualTurnover: chemistObj.AnnualTurnovers ? chemistObj.AnnualTurnovers.map(turnover => ({
          year: turnover.year,
          amount: parseFloat(turnover.amount)
        })) : [],
        headOffice: chemistObj.HeadOffice || chemistObj.headOffice,
        area: chemistObj.Area || null,
        is_assigned_to_area: !!chemistObj.area_id,
        _id: chemistObj.id,
        createdAt: chemistObj.created_at,
        updatedAt: chemistObj.updated_at,
        geo_image_status: !!chemistObj.geo_image_url,
        lastVisitedDate,
        daysSinceLastVisit,
        lastVisitedDateAny,
        daysSinceLastVisitAny
      };
    });

    res.json({
      success: true,
      count: transformedChemists.length,
      data: transformedChemists
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

const getUnvisitedChemistsInRange = async (req, res) => {
  try {
    const { Chemist, HeadOffice, User, ChemistAnnualTurnover, Area, ChemistVisit } = req.app.get('models');
    const { from, to } = req.body;

    if (!from || !to) {
      return res.status(400).json({
        success: false,
        message: 'Both "from" and "to" date parameters are required'
      });
    }

    const user = await User.findByPk(req.user.id, {
      include: [
        {
          model: HeadOffice,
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

    let headOfficeIds = [];
    if (user.headOffices && user.headOffices.length > 0) {
      headOfficeIds = user.headOffices.map(office => office.id);
    } else if (user.head_office_id) {
      headOfficeIds = [user.head_office_id];
    }

    if (headOfficeIds.length === 0) {
      return res.status(400).json({
        success: false,
        message: 'No head office assigned to your account. Please contact an administrator.'
      });
    }

    // Find all unique chemist IDs visited in the given range
    const visits = await ChemistVisit.findAll({
      where: {
        date: {
          [require('sequelize').Op.between]: [from, to]
        }
      },
      attributes: ['chemist_id'],
      raw: true
    });

    const visitedIds = [...new Set(visits.map(v => v.chemist_id))];

    const whereClause = {
      head_office_id: { [require('sequelize').Op.in]: headOfficeIds }
    };
    if (visitedIds.length > 0) {
      whereClause.id = { [require('sequelize').Op.notIn]: visitedIds };
    }

    const chemists = await Chemist.findAll({
      where: whereClause,
      include: [
        {
          model: HeadOffice,
          as: 'HeadOffice',
          attributes: ['id', 'name']
        },
        {
          model: ChemistAnnualTurnover,
          as: 'AnnualTurnovers',
          attributes: ['year', 'amount']
        },
        {
          model: Area,
          as: 'Area',
          attributes: ['id', 'name']
        }
      ],
      distinct: true
    });

    const chemistIds = chemists.map(c => c.id);
    const lastVisits = chemistIds.length > 0 ? await ChemistVisit.findAll({
      where: {
        user_id: req.user.id,
        chemist_id: { [require('sequelize').Op.in]: chemistIds }
      },
      attributes: [
        'chemist_id',
        [require('sequelize').fn('max', require('sequelize').col('date')), 'last_visit_date']
      ],
      group: ['chemist_id'],
      raw: true
    }) : [];

    const lastVisitMap = {};
    lastVisits.forEach(v => {
      lastVisitMap[v.chemist_id] = v.last_visit_date;
    });

    const lastVisitsAny = chemistIds.length > 0 ? await ChemistVisit.findAll({
      where: {
        chemist_id: { [require('sequelize').Op.in]: chemistIds }
      },
      attributes: [
        'chemist_id',
        [require('sequelize').fn('max', require('sequelize').col('date')), 'last_visit_date']
      ],
      group: ['chemist_id'],
      raw: true
    }) : [];

    const lastVisitAnyMap = {};
    lastVisitsAny.forEach(v => {
      lastVisitAnyMap[v.chemist_id] = v.last_visit_date;
    });

    const today = new Date();
    today.setHours(0, 0, 0, 0);

    const transformedChemists = chemists.map(chemist => {
      const chemistObj = chemist.toJSON();
      const lastVisitedDate = lastVisitMap[chemistObj.id] || null;
      let daysSinceLastVisit = null;
      if (lastVisitedDate) {
        const visitDate = new Date(lastVisitedDate);
        visitDate.setHours(0, 0, 0, 0);
        const diffTime = today - visitDate;
        daysSinceLastVisit = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      }

      const lastVisitedDateAny = lastVisitAnyMap[chemistObj.id] || null;
      let daysSinceLastVisitAny = null;
      if (lastVisitedDateAny) {
        const visitDate = new Date(lastVisitedDateAny);
        visitDate.setHours(0, 0, 0, 0);
        const diffTime = today - visitDate;
        daysSinceLastVisitAny = Math.floor(diffTime / (1000 * 60 * 60 * 24));
      }

      const {
        id,
        created_at,
        updated_at,
        head_office_id,
        area_id,
        headOfficeId,
        areaId,
        AnnualTurnovers,
        HeadOffice: hoDiscard,
        Area: areaDiscard,
        ...cleanChemistObj
      } = chemistObj;

      return {
        ...cleanChemistObj,
        annualTurnover: chemistObj.AnnualTurnovers ? chemistObj.AnnualTurnovers.map(turnover => ({
          year: turnover.year,
          amount: parseFloat(turnover.amount)
        })) : [],
        headOffice: chemistObj.HeadOffice || chemistObj.headOffice,
        area: chemistObj.Area || null,
        is_assigned_to_area: !!chemistObj.area_id,
        _id: chemistObj.id,
        createdAt: chemistObj.created_at,
        updatedAt: chemistObj.updated_at,
        geo_image_status: !!chemistObj.geo_image_url,
        lastVisitedDate,
        daysSinceLastVisit,
        lastVisitedDateAny,
        daysSinceLastVisitAny
      };
    });

    res.json({
      success: true,
      count: transformedChemists.length,
      data: transformedChemists
    });
  } catch (error) {
    res.status(500).json({
      success: false,
      message: error.message
    });
  }
};

module.exports = {
  getAllChemists,
  getChemistById,
  createChemist,
  updateChemist,
  deleteChemist,
  getChemistsByHeadOffice,
  getMyChemists,
  getChemistsByUserId,
  createBulkChemists,
  getVisitedChemistsInRange,
  getUnvisitedChemistsInRange
};