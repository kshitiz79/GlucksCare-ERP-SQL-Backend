// associations.js
// Define associations between models

module.exports = (db) => {
  // User associations
  db.User.belongsTo(db.HeadOffice, { foreignKey: 'head_office_id' });
  db.User.belongsTo(db.State, { foreignKey: 'state_id', as: 'State' });
  db.User.belongsTo(db.Branch, { foreignKey: 'branch_id', as: 'Branch' });
  db.User.belongsTo(db.Department, { foreignKey: 'department_id', as: 'Department' });
  db.User.belongsTo(db.Designation, { foreignKey: 'designation_id', as: 'designation' });
  db.User.belongsTo(db.EmploymentType, { foreignKey: 'employment_type_id', as: 'EmploymentType' });
  db.User.hasMany(db.DoctorVisitHistory, { foreignKey: 'sales_rep_id' });

  db.User.hasMany(db.SalesTarget, { foreignKey: 'user_id' });

  db.User.hasMany(db.DoctorVisit, { foreignKey: 'user_id' });
  db.User.hasMany(db.ChemistVisit, { foreignKey: 'user_id' });
  db.User.hasMany(db.StockistVisit, { foreignKey: 'user_id' });
  db.User.hasMany(db.Visit, { foreignKey: 'representative_id' });

  db.User.hasMany(db.Attendance, { foreignKey: 'user_id' });
  db.User.hasMany(db.Leave, { foreignKey: 'employee_id' });
  db.User.hasMany(db.Expense, { foreignKey: 'user_id' });
  db.User.hasMany(db.Notification, { foreignKey: 'sender_id' });
  db.User.hasMany(db.Ticket, { foreignKey: 'user_id' });
  db.User.hasMany(db.Holiday, { foreignKey: 'created_by', as: 'createdHolidays' });
  db.User.hasMany(db.Holiday, { foreignKey: 'updated_by', as: 'updatedHolidays' });
  db.User.hasMany(db.Version, { foreignKey: 'user_id' });
  db.User.hasMany(db.AppVersionConfig, { foreignKey: 'created_by', as: 'createdAppVersionConfigs' });
  db.User.hasMany(db.AppVersionConfig, { foreignKey: 'updated_by', as: 'updatedAppVersionConfigs' });
  db.User.hasMany(db.UserHeadOffice, { foreignKey: 'user_id' });
  db.User.hasMany(db.UserManager, { foreignKey: 'user_id' });
  db.User.hasMany(db.UserManager, { foreignKey: 'manager_id' });
  db.User.hasMany(db.UserShift, { foreignKey: 'user_id' });
  db.User.hasMany(db.PdfFile, { foreignKey: 'uploaded_by', as: 'uploadedFiles' });
  db.User.hasMany(db.UserDevice, { foreignKey: 'user_id' });

  if (db.SmtpSetting) {
    db.SmtpSetting.belongsTo(db.User, { foreignKey: 'updated_by', as: 'UpdatedByUser' });
  }



  // Many-to-many relationship with HeadOffice
  db.User.belongsToMany(db.HeadOffice, {
    through: db.UserHeadOffice,
    foreignKey: 'user_id',
    otherKey: 'head_office_id',
    as: 'headOffices'
  });

  // HeadOffice associations
  db.HeadOffice.hasMany(db.User, { foreignKey: 'head_office_id' });
  db.HeadOffice.hasMany(db.Doctor, { foreignKey: 'headOfficeId' });
  db.HeadOffice.hasMany(db.Chemist, { foreignKey: 'head_office_id', as: 'Chemists' });
  db.HeadOffice.hasMany(db.Stockist, { foreignKey: 'head_office_id', as: 'Stockists' });
  db.HeadOffice.belongsTo(db.State, { foreignKey: 'stateId' });

  // Many-to-many relationship with User
  db.HeadOffice.belongsToMany(db.User, {
    through: db.UserHeadOffice,
    foreignKey: 'head_office_id',
    otherKey: 'user_id',
    as: 'users'
  });

  // State associations
  db.State.hasMany(db.HeadOffice, { foreignKey: 'stateId' });
  db.State.hasMany(db.User, { foreignKey: 'state_id' });

  // Branch associations
  db.Branch.hasMany(db.User, { foreignKey: 'branch_id' });

  // Department associations
  db.Department.hasMany(db.User, { foreignKey: 'department_id' });

  // Designation associations
  db.Designation.hasMany(db.User, { foreignKey: 'designation_id' });

  // EmploymentType associations
  db.EmploymentType.hasMany(db.User, { foreignKey: 'employment_type_id' });

  // Doctor associations
  db.Doctor.belongsTo(db.HeadOffice, { foreignKey: 'headOfficeId', as: 'HeadOffice' });
  db.Doctor.belongsTo(db.Area, { foreignKey: 'areaId', as: 'Area' });
  db.Doctor.hasMany(db.DoctorVisitHistory, { foreignKey: 'doctor_id' });
  db.Doctor.hasMany(db.DoctorVisit, { foreignKey: 'doctor_id' });
  db.Area.hasMany(db.Doctor, { foreignKey: 'areaId', as: 'Doctors' });

  const EditReq = db.MasterEditRequest || db.DoctorEditRequest;
  if (EditReq) {
    if (db.Doctor) {
      EditReq.belongsTo(db.Doctor, { foreignKey: 'doctor_id', as: 'doctor' });
      db.Doctor.hasMany(EditReq, { foreignKey: 'doctor_id', as: 'editRequests' });
    }
    if (db.Chemist) {
      EditReq.belongsTo(db.Chemist, { foreignKey: 'chemist_id', as: 'chemist' });
      db.Chemist.hasMany(EditReq, { foreignKey: 'chemist_id', as: 'editRequests' });
    }
    if (db.Stockist) {
      EditReq.belongsTo(db.Stockist, { foreignKey: 'stockist_id', as: 'stockist' });
      db.Stockist.hasMany(EditReq, { foreignKey: 'stockist_id', as: 'editRequests' });
    }
    if (db.User) {
      EditReq.belongsTo(db.User, { foreignKey: 'user_id', as: 'requester' });
      EditReq.belongsTo(db.User, { foreignKey: 'reviewed_by', as: 'reviewer' });
      db.User.hasMany(EditReq, { foreignKey: 'user_id', as: 'editRequests' });
    }
    if (db.HeadOffice) {
      EditReq.belongsTo(db.HeadOffice, { foreignKey: 'head_office_id', as: 'headOffice' });
    }
  }

  if (db.DoctorChangeLog) {
    db.DoctorChangeLog.belongsTo(db.HeadOffice, { foreignKey: 'head_office_id', as: 'HeadOffice' });
    db.DoctorChangeLog.belongsTo(db.Area, { foreignKey: 'area_id', as: 'Area' });
  }

  // InvestmentRequest associations
  db.InvestmentRequest.belongsTo(db.User, { foreignKey: 'user_id', as: 'user' });
  db.InvestmentRequest.belongsTo(db.Doctor, { foreignKey: 'doctor_id', as: 'doctor' });
  db.User.hasMany(db.InvestmentRequest, { foreignKey: 'user_id', as: 'investmentRequests' });
  db.Doctor.hasMany(db.InvestmentRequest, { foreignKey: 'doctor_id', as: 'investmentRequests' });

  // DoctorVisitHistory associations
  db.DoctorVisitHistory.belongsTo(db.Doctor, { foreignKey: 'doctor_id' });
  db.DoctorVisitHistory.belongsTo(db.User, { foreignKey: 'sales_rep_id' });

  // Sale associations
  if (db.Sale) {
    db.Sale.belongsTo(db.Doctor, { foreignKey: 'doctor_id', as: 'doctor' });
    db.Sale.belongsTo(db.Chemist, { foreignKey: 'chemist_id', as: 'chemist' });
    db.Sale.belongsTo(db.User, { foreignKey: 'created_by', as: 'creator' });
    db.Doctor.hasMany(db.Sale, { foreignKey: 'doctor_id', as: 'sales' });
    db.Chemist.hasMany(db.Sale, { foreignKey: 'chemist_id', as: 'sales' });
  }

  // Chemist associations
  db.Chemist.belongsTo(db.HeadOffice, { foreignKey: 'head_office_id', as: 'HeadOffice' });
  db.Chemist.belongsTo(db.Area, { foreignKey: 'area_id', as: 'Area' });
  db.Chemist.hasMany(db.ChemistAnnualTurnover, { foreignKey: 'chemist_id', as: 'AnnualTurnovers' });
  db.Chemist.hasMany(db.ChemistVisit, { foreignKey: 'chemist_id' });
  db.Area.hasMany(db.Chemist, { foreignKey: 'area_id', as: 'Chemists' });

  // ChemistAnnualTurnover associations
  db.ChemistAnnualTurnover.belongsTo(db.Chemist, { foreignKey: 'chemist_id', as: 'Chemist' });

  // Stockist associations
  db.Stockist.belongsTo(db.HeadOffice, { foreignKey: 'head_office_id', as: 'HeadOffice' });
  db.Stockist.belongsTo(db.Area, { foreignKey: 'area_id', as: 'Area' });
  db.Stockist.hasMany(db.StockistAnnualTurnover, { foreignKey: 'stockist_id', as: 'AnnualTurnovers' });
  db.Stockist.hasMany(db.StockistVisit, { foreignKey: 'stockist_id' });
  db.Area.hasMany(db.Stockist, { foreignKey: 'area_id', as: 'Stockists' });

  // StockistAnnualTurnover associations
  db.StockistAnnualTurnover.belongsTo(db.Stockist, { foreignKey: 'stockist_id', as: 'Stockist' });

  // Product associations
  db.Product.belongsTo(db.Salt, { foreignKey: 'salt_id', as: 'saltMaster' });
  db.Product.belongsTo(db.Unit, { foreignKey: 'unit_id', as: 'unitMaster' });
  db.Product.belongsTo(db.StripSize, { foreignKey: 'stripsize_id', as: 'stripSizeMaster' });
  db.Product.belongsTo(db.Hsn, { foreignKey: 'hsn_id', as: 'hsnMaster' });
  db.Product.belongsTo(db.Gst, { foreignKey: 'gst_id', as: 'gstMaster' });
  db.Product.belongsTo(db.PackSize, { foreignKey: 'packsize_id', as: 'packSizeMaster' });

  db.Product.hasMany(db.DoctorVisit, { foreignKey: 'product_id' });
  db.Product.hasMany(db.VisitProductPromoted, { foreignKey: 'product_id' });
  db.Product.hasMany(db.VisitProductAgreed, { foreignKey: 'product_id' });
  db.Product.hasMany(db.VisitProductNotAgreed, { foreignKey: 'product_id' });



  // SalesTarget associations
  db.SalesTarget.belongsTo(db.User, { foreignKey: 'user_id', as: 'salesTargetUser' });
  db.SalesTarget.belongsTo(db.HeadOffice, { foreignKey: 'head_office_id', as: 'salesTargetHeadOffice' });
  db.HeadOffice.hasMany(db.SalesTarget, { foreignKey: 'head_office_id', as: 'salesTargets' });
  db.SalesTarget.belongsTo(db.User, { foreignKey: 'created_by', as: 'salesTargetCreator' });
  db.SalesTarget.belongsTo(db.User, { foreignKey: 'updated_by', as: 'salesTargetUpdater' });
  db.SecondarySalesTarget.belongsTo(db.User, { foreignKey: 'user_id', as: 'secondarySalesTargetUser' });
  db.SecondarySalesTarget.belongsTo(db.User, { foreignKey: 'created_by', as: 'secondarySalesTargetCreator' });
  db.SecondarySalesTarget.belongsTo(db.User, { foreignKey: 'updated_by', as: 'secondarySalesTargetUpdater' });
  db.User.hasMany(db.SecondarySalesTarget, { foreignKey: 'user_id', as: 'secondarySalesTargets' });


  // DoctorVisit associations
  db.DoctorVisit.belongsTo(db.Doctor, { foreignKey: 'doctor_id' });
  db.DoctorVisit.belongsTo(db.User, { foreignKey: 'user_id' });
  db.DoctorVisit.belongsTo(db.Product, { foreignKey: 'product_id' });

  // ChemistVisit associations
  db.ChemistVisit.belongsTo(db.Chemist, { foreignKey: 'chemist_id' });
  db.ChemistVisit.belongsTo(db.User, { foreignKey: 'user_id' });

  // StockistVisit associations
  db.StockistVisit.belongsTo(db.Stockist, { foreignKey: 'stockist_id' });
  db.StockistVisit.belongsTo(db.User, { foreignKey: 'user_id' });

  // Visit associations
  db.Visit.belongsTo(db.User, { foreignKey: 'representative_id' });
  db.Visit.hasMany(db.VisitProductPromoted, { foreignKey: 'visit_id' });
  db.Visit.hasMany(db.VisitProductAgreed, { foreignKey: 'visit_id' });
  db.Visit.hasMany(db.VisitProductNotAgreed, { foreignKey: 'visit_id' });

  // VisitProductPromoted associations
  db.VisitProductPromoted.belongsTo(db.Visit, { foreignKey: 'visit_id' });
  db.VisitProductPromoted.belongsTo(db.Product, { foreignKey: 'product_id' });

  // VisitProductAgreed associations
  db.VisitProductAgreed.belongsTo(db.Visit, { foreignKey: 'visit_id' });
  db.VisitProductAgreed.belongsTo(db.Product, { foreignKey: 'product_id' });

  // VisitProductNotAgreed associations
  db.VisitProductNotAgreed.belongsTo(db.Visit, { foreignKey: 'visit_id' });
  db.VisitProductNotAgreed.belongsTo(db.Product, { foreignKey: 'product_id' });



  // StopEvents associations
  db.StopEvents.belongsTo(db.User, { foreignKey: 'user_id' });

  // Shift associations
  db.Shift.hasMany(db.Attendance, { foreignKey: 'shift_id' });
  db.Shift.hasMany(db.UserShift, { foreignKey: 'shift_id', as: 'userShifts' });

  // Attendance associations
  db.Attendance.belongsTo(db.User, { foreignKey: 'user_id', as: 'user' });
  db.Attendance.belongsTo(db.Shift, { foreignKey: 'shift_id', as: 'shift' });

  // UserShift associations
  db.UserShift.belongsTo(db.User, { foreignKey: 'user_id', as: 'user' });
  db.UserShift.belongsTo(db.Shift, { foreignKey: 'shift_id', as: 'shift' });

  // LeaveType associations
  db.LeaveType.hasMany(db.Leave, { foreignKey: 'leave_type_id', as: 'leaves' });

  // Leave associations
  db.Leave.belongsTo(db.User, { foreignKey: 'employee_id', as: 'employee' });
  db.Leave.belongsTo(db.LeaveType, { foreignKey: 'leave_type_id', as: 'leaveType' });

  // Holiday associations
  db.Holiday.belongsTo(db.User, { foreignKey: 'created_by', as: 'Creator' });
  db.Holiday.belongsTo(db.User, { foreignKey: 'updated_by', as: 'Updater' });

  // Expense associations
  db.Expense.belongsTo(db.User, { foreignKey: 'user_id' });

  // ExpenseSetting associations
  // No specific associations needed

  // PayrollSetting associations
  db.PayrollSetting.belongsTo(db.Shift, { foreignKey: 'shift_id' });

  // Notification associations
  db.Notification.hasMany(db.NotificationRecipient, { foreignKey: 'notification_id' });
  db.Notification.belongsTo(db.User, { foreignKey: 'sender_id' });

  // NotificationRecipient associations
  db.NotificationRecipient.belongsTo(db.Notification, { foreignKey: 'notification_id' });
  db.NotificationRecipient.belongsTo(db.User, { foreignKey: 'user_id' });

  // Ticket associations
  db.Ticket.belongsTo(db.User, { foreignKey: 'user_id' });

  // UserHeadOffice associations
  db.UserHeadOffice.belongsTo(db.User, { foreignKey: 'user_id' });
  db.UserHeadOffice.belongsTo(db.HeadOffice, { foreignKey: 'head_office_id' });

  // UserManager associations
  db.UserManager.belongsTo(db.User, { foreignKey: 'user_id', as: 'userManagerUser' });
  db.UserManager.belongsTo(db.User, { foreignKey: 'manager_id', as: 'userManagerManager' });

  // Version associations
  db.Version.belongsTo(db.User, { foreignKey: 'user_id' });

  // AppVersionConfig associations
  db.AppVersionConfig.belongsTo(db.User, { foreignKey: 'created_by', as: 'creator' });
  db.AppVersionConfig.belongsTo(db.User, { foreignKey: 'updated_by', as: 'updater' });

  // PdfFile associations
  db.PdfFile.belongsTo(db.User, { foreignKey: 'uploaded_by', as: 'uploader' });
  db.PdfFile.belongsTo(db.Product, { foreignKey: 'product_id', as: 'product' });
  db.Product.hasMany(db.PdfFile, { foreignKey: 'product_id' });

  // UserDevice associations
  db.UserDevice.belongsTo(db.User, { foreignKey: 'user_id', as: 'user' });
  db.UserDevice.belongsTo(db.User, { foreignKey: 'revoked_by', as: 'revoker' });

  // InvoiceTracking associations
  db.InvoiceTracking.belongsTo(db.Stockist, { foreignKey: 'stockist_id' });
  db.InvoiceTracking.belongsTo(db.User, { foreignKey: 'created_by', as: 'creator' });
  db.InvoiceTracking.belongsTo(db.User, { foreignKey: 'updated_by', as: 'updater' });

  // Reverse associations
  db.Stockist.hasMany(db.InvoiceTracking, { foreignKey: 'stockist_id' });
  db.User.hasMany(db.InvoiceTracking, { foreignKey: 'created_by', as: 'createdInvoices' });
  db.User.hasMany(db.InvoiceTracking, { foreignKey: 'updated_by', as: 'updatedInvoices' });

  // Advance associations
  db.Advance.belongsTo(db.User, { foreignKey: 'user_id', as: 'user' });
  db.Advance.belongsTo(db.User, { foreignKey: 'approved_by', as: 'approver' });
  db.Advance.hasMany(db.AdvanceRepayment, { foreignKey: 'advance_id', as: 'repayments' });

  db.AdvanceRepayment.belongsTo(db.Advance, { foreignKey: 'advance_id', as: 'advance' });
  db.AdvanceRepayment.belongsTo(db.User, { foreignKey: 'created_by', as: 'creator' });

  db.User.hasMany(db.Advance, { foreignKey: 'user_id', as: 'advances' });
  db.User.hasMany(db.Advance, { foreignKey: 'approved_by', as: 'approvedAdvances' });
  db.User.hasMany(db.AdvanceRepayment, { foreignKey: 'created_by', as: 'createdRepayments' });
  db.User.hasMany(db.ForwardingNote, { foreignKey: 'created_by', as: 'createdForwardingNotes' });
  db.User.hasMany(db.ForwardingNote, { foreignKey: 'updated_by', as: 'updatedForwardingNotes' });

  // ForwardingNote associations
  db.ForwardingNote.belongsTo(db.InvoiceTracking, { foreignKey: 'invoice_tracking_id', as: 'invoiceTracking' });
  db.InvoiceTracking.hasMany(db.ForwardingNote, { foreignKey: 'invoice_tracking_id', as: 'forwardingNotes' });

  // Area associations
  db.Area.belongsTo(db.HeadOffice, { foreignKey: 'head_office_id', as: 'HeadOffice' });
  db.HeadOffice.hasMany(db.Area, { foreignKey: 'head_office_id', as: 'Areas' });

  // Polygon associations
  if (db.Polygon && db.HeadOffice) {
    db.Polygon.belongsTo(db.HeadOffice, { foreignKey: 'head_office_id', as: 'headOffice' });
    db.HeadOffice.hasMany(db.Polygon, { foreignKey: 'head_office_id', as: 'polygons' });
  }

  // User and Address associations
  db.User.belongsTo(db.Address, { foreignKey: 'address_id', as: 'masterAddress' });
  db.Address.hasMany(db.User, { foreignKey: 'address_id', as: 'users' });

  // Stockist and Address associations
  db.Stockist.belongsTo(db.Address, { foreignKey: 'address_id', as: 'address' });
  db.Address.hasMany(db.Stockist, { foreignKey: 'address_id', as: 'stockists' });

  // Inventory associations
  db.InventoryItem.hasMany(db.UserInventory, { foreignKey: 'inventory_item_id', as: 'userInventories' });
  db.UserInventory.belongsTo(db.InventoryItem, { foreignKey: 'inventory_item_id', as: 'inventoryItem' });

  if (db.InventoryBatch) {
    db.InventoryItem.hasMany(db.InventoryBatch, { foreignKey: 'inventory_item_id', as: 'batches' });
    db.InventoryBatch.belongsTo(db.InventoryItem, { foreignKey: 'inventory_item_id', as: 'inventoryItem' });
    db.Product.hasMany(db.InventoryBatch, { foreignKey: 'product_id', as: 'batches' });
    db.InventoryBatch.belongsTo(db.Product, { foreignKey: 'product_id', as: 'product' });
  }
  
  db.User.hasMany(db.UserInventory, { foreignKey: 'user_id', as: 'userInventories' });
  db.UserInventory.belongsTo(db.User, { foreignKey: 'user_id', as: 'user' });

  // Product and InventoryItem association
  db.Product.hasOne(db.InventoryItem, { foreignKey: 'product_id', as: 'inventoryStock' });
  db.InventoryItem.belongsTo(db.Product, { foreignKey: 'product_id', as: 'product' });

  // Challan associations
  db.Purchase.hasMany(db.PurchaseItem, { foreignKey: 'purchase_id', as: 'items' });
  db.PurchaseItem.belongsTo(db.Purchase, { foreignKey: 'purchase_id', as: 'purchase' });
  db.PurchaseItem.belongsTo(db.Product, { foreignKey: 'product_id', as: 'product' });
  db.Product.hasMany(db.PurchaseItem, { foreignKey: 'product_id', as: 'purchaseItems' });

  // Challan associations
  db.Challan.hasMany(db.ChallanItem, { foreignKey: 'challan_id', as: 'items' });
  db.ChallanItem.belongsTo(db.Challan, { foreignKey: 'challan_id', as: 'challan' });
  db.ChallanItem.belongsTo(db.Product, { foreignKey: 'product_id', as: 'product' });
  db.Product.hasMany(db.ChallanItem, { foreignKey: 'product_id', as: 'challanItems' });

  // Beat associations
  db.User.hasMany(db.Beat, { foreignKey: 'user_id', as: 'beats' });
  db.Beat.belongsTo(db.User, { foreignKey: 'user_id', as: 'creator' });

  db.Beat.belongsToMany(db.Area, {
    through: db.BeatArea,
    foreignKey: 'beat_id',
    otherKey: 'area_id',
    as: 'areas'
  });
  db.Area.belongsToMany(db.Beat, {
    through: db.BeatArea,
    foreignKey: 'area_id',
    otherKey: 'beat_id',
    as: 'beats'
  });

  db.Beat.hasMany(db.BeatArea, { foreignKey: 'beat_id', as: 'beatAreas' });
  db.BeatArea.belongsTo(db.Beat, { foreignKey: 'beat_id', as: 'beat' });

  db.Area.hasMany(db.BeatArea, { foreignKey: 'area_id', as: 'beatAreas' });
  db.BeatArea.belongsTo(db.Area, { foreignKey: 'area_id', as: 'area' });

  // TourPlan associations
  db.User.hasMany(db.TourPlan, { foreignKey: 'user_id', as: 'tourPlans' });
  db.TourPlan.belongsTo(db.User, { foreignKey: 'user_id', as: 'user' });

  db.User.hasMany(db.TourPlan, { foreignKey: 'approved_by_id', as: 'approvedTourPlans' });
  db.TourPlan.belongsTo(db.User, { foreignKey: 'approved_by_id', as: 'approver' });

  db.TourPlan.hasMany(db.TourPlanDay, { foreignKey: 'tour_plan_id', as: 'days', onDelete: 'CASCADE' });
  db.TourPlanDay.belongsTo(db.TourPlan, { foreignKey: 'tour_plan_id', as: 'tourPlan' });

  db.TourPlanDay.belongsTo(db.Beat, { foreignKey: 'beat_id_1', as: 'beat1' });
  db.TourPlanDay.belongsTo(db.Beat, { foreignKey: 'beat_id_2', as: 'beat2' });
  db.TourPlanDay.belongsTo(db.Beat, { foreignKey: 'change_request_beat_id_1', as: 'changeRequestBeat1' });
  db.TourPlanDay.belongsTo(db.Beat, { foreignKey: 'change_request_beat_id_2', as: 'changeRequestBeat2' });
  db.TourPlanDay.belongsTo(db.User, { foreignKey: 'joint_work_with_user_id', as: 'jointWorkWith' });
  db.TourPlanDay.belongsTo(db.User, { foreignKey: 'co_work_with_user_id', as: 'coWorkWith' });
  db.TourPlanDay.belongsTo(db.User, { foreignKey: 'selected_asm_id', as: 'selectedAsm' });
  if (db.HeadOffice) {
    db.TourPlanDay.belongsTo(db.HeadOffice, { foreignKey: 'head_office_id', as: 'headOffice' });
    db.HeadOffice.hasMany(db.TourPlanDay, { foreignKey: 'head_office_id', as: 'tourPlanDays' });
  }

  // UserActivityLog associations
  db.UserActivityLog.belongsTo(db.User, { foreignKey: 'user_id', as: 'user' });
  db.User.hasMany(db.UserActivityLog, { foreignKey: 'user_id', as: 'activityLogs' });

  // CompanyDevice & DeviceAssignmentHistory associations
  if (db.CompanyDevice && db.DeviceAssignmentHistory) {
    db.CompanyDevice.belongsTo(db.User, { foreignKey: 'current_user_id', as: 'currentUser' });
    db.User.hasMany(db.CompanyDevice, { foreignKey: 'current_user_id', as: 'assignedDevices' });

    db.CompanyDevice.hasMany(db.DeviceAssignmentHistory, { foreignKey: 'device_id', as: 'assignmentHistory' });
    db.DeviceAssignmentHistory.belongsTo(db.CompanyDevice, { foreignKey: 'device_id', as: 'device' });

    db.DeviceAssignmentHistory.belongsTo(db.User, { foreignKey: 'user_id', as: 'employee' });
    db.User.hasMany(db.DeviceAssignmentHistory, { foreignKey: 'user_id', as: 'deviceHistories' });

    db.DeviceAssignmentHistory.belongsTo(db.User, { foreignKey: 'assigned_by', as: 'admin' });
  }

  // Voucher & Payment Allocation & Stockist Advance associations
  if (db.Voucher) {
    if (db.Stockist) {
      db.Voucher.belongsTo(db.Stockist, { foreignKey: 'stockist_id', as: 'stockist' });
      db.Stockist.hasMany(db.Voucher, { foreignKey: 'stockist_id', as: 'vouchers' });
    }
    if (db.Bank) {
      db.Voucher.belongsTo(db.Bank, { foreignKey: 'bank_id', as: 'bank' });
      db.Bank.hasMany(db.Voucher, { foreignKey: 'bank_id', as: 'vouchers' });
    }
    if (db.User) {
      db.Voucher.belongsTo(db.User, { foreignKey: 'created_by', as: 'creator' });
      db.Voucher.belongsTo(db.User, { foreignKey: 'updated_by', as: 'updater' });
    }
    if (db.VoucherPaymentAllocation) {
      db.Voucher.hasMany(db.VoucherPaymentAllocation, { foreignKey: 'voucher_id', as: 'allocations' });
      db.VoucherPaymentAllocation.belongsTo(db.Voucher, { foreignKey: 'voucher_id', as: 'voucher' });

      if (db.InvoiceTracking) {
        db.VoucherPaymentAllocation.belongsTo(db.InvoiceTracking, { foreignKey: 'invoice_id', as: 'invoice' });
        db.InvoiceTracking.hasMany(db.VoucherPaymentAllocation, { foreignKey: 'invoice_id', as: 'paymentAllocations' });
      }
      if (db.PartyOpeningBalance) {
        db.VoucherPaymentAllocation.belongsTo(db.PartyOpeningBalance, { foreignKey: 'opening_balance_id', as: 'openingBalance' });
        db.PartyOpeningBalance.hasMany(db.VoucherPaymentAllocation, { foreignKey: 'opening_balance_id', as: 'paymentAllocations' });
      }
    }
    if (db.StockistAdvanceTransaction) {
      db.Voucher.hasMany(db.StockistAdvanceTransaction, { foreignKey: 'voucher_id', as: 'advanceTransactions' });
      db.StockistAdvanceTransaction.belongsTo(db.Voucher, { foreignKey: 'voucher_id', as: 'voucher' });
      if (db.Stockist) {
        db.StockistAdvanceTransaction.belongsTo(db.Stockist, { foreignKey: 'stockist_id', as: 'stockist' });
        db.Stockist.hasMany(db.StockistAdvanceTransaction, { foreignKey: 'stockist_id', as: 'advanceTransactions' });
      }
      if (db.InvoiceTracking) {
        db.StockistAdvanceTransaction.belongsTo(db.InvoiceTracking, { foreignKey: 'invoice_id', as: 'invoice' });
      }
    }
  }

  // Party Opening Balance associations
  if (db.PartyOpeningBalance) {
    if (db.Stockist) {
      db.PartyOpeningBalance.belongsTo(db.Stockist, { foreignKey: 'stockist_id', as: 'stockist' });
      db.Stockist.hasMany(db.PartyOpeningBalance, { foreignKey: 'stockist_id', as: 'openingBalances' });
    }
    if (db.FinancialYear) {
      db.PartyOpeningBalance.belongsTo(db.FinancialYear, { foreignKey: 'financial_year_id', as: 'financialYear' });
      db.FinancialYear.hasMany(db.PartyOpeningBalance, { foreignKey: 'financial_year_id', as: 'partyOpeningBalances' });
    }
    if (db.User) {
      db.PartyOpeningBalance.belongsTo(db.User, { foreignKey: 'created_by', as: 'creator' });
      db.PartyOpeningBalance.belongsTo(db.User, { foreignKey: 'updated_by', as: 'updater' });
    }
  }

  // PartnerMrAssignment associations
  if (db.PartnerMrAssignment) {
    if (db.User) {
      db.PartnerMrAssignment.belongsTo(db.User, { foreignKey: 'user_id', as: 'assignedMr' });
      db.PartnerMrAssignment.belongsTo(db.User, { foreignKey: 'assigned_by', as: 'assigner' });
    }
    if (db.HeadOffice) {
      db.PartnerMrAssignment.belongsTo(db.HeadOffice, { foreignKey: 'head_office_id', as: 'headOffice' });
    }
    if (db.Stockist) {
      db.PartnerMrAssignment.belongsTo(db.Stockist, { foreignKey: 'linked_stockist_id', as: 'linkedStockist' });
    }
  }

  // Order & OrderItem associations
  if (db.Order && db.OrderItem) {
    db.Order.hasMany(db.OrderItem, { foreignKey: 'order_id', as: 'items', onDelete: 'CASCADE' });
    db.OrderItem.belongsTo(db.Order, { foreignKey: 'order_id', as: 'order' });
  }
  if (db.Order && db.User) {
    db.Order.belongsTo(db.User, { foreignKey: 'user_id', as: 'user' });
    db.User.hasMany(db.Order, { foreignKey: 'user_id', as: 'orders' });
  }
  if (db.OrderItem && db.Product) {
    db.OrderItem.belongsTo(db.Product, { foreignKey: 'product_id', as: 'product' });
    db.Product.hasMany(db.OrderItem, { foreignKey: 'product_id', as: 'orderItems' });
  }

  return db;
};
