// src/config/database.js

const { Sequelize } = require('sequelize');
const path = require('path');
const dotenv = require('dotenv');

dotenv.config({ path: path.resolve(__dirname, '../../.env') });

// Create Sequelize instance
const sequelize = new Sequelize({
  host: process.env.DB_HOST || 'localhost',
  port: process.env.DB_PORT || 5432,
  database: process.env.DB_NAME,
  username: process.env.DB_USER || 'postgres',
  password: process.env.DB_PASSWORD || '',
  dialect: 'postgres',
  logging: process.env.NODE_ENV === 'development' ? console.log : false,
  pool: {
    max: parseInt(process.env.DB_POOL_MAX || '35', 10),
    min: parseInt(process.env.DB_POOL_MIN || '2', 10),
    acquire: 60000,
    idle: 10000,
    evict: 1000
  },
  dialectOptions: {
    // Enable SSL in production if needed
    ...(process.env.NODE_ENV === 'production' && {
      ssl: {
        require: true,
        rejectUnauthorized: false
      }
    })
  },
  define: {
    // Use snake_case for database columns but camelCase in JavaScript
    underscored: true,
    // Add timestamps by default
    timestamps: true,
    // Use createdAt and updatedAt instead of created_at and updated_at in JS
    createdAt: 'created_at',
    updatedAt: 'updated_at'
  }
});

// Import all model definitions
const { User, setupHooks } = require('../user/User');
const State = require('../state/State');
const HeadOffice = require('../headoffice/HeadOffice');
const Attendance = require('../attendance/Attendance');
const Leave = require('../leave/Leave');
const LeaveType = require('../leaveType/LeaveType');
const Shift = require('../shift/Shift');
const Doctor = require('../doctor/Doctor');
const DoctorChangeLog = require('../doctor/DoctorChangeLog');
const MasterEditRequest = require('../masterEditRequest/MasterEditRequest');
const InvestmentRequest = require('../investmentRequest/InvestmentRequest');
const Sale = require('../sale/Sale');


const Branch = require('../branch/Branch');
const Department = require('../department/Department');
const Designation = require('../designation/Designation');
const EmploymentType = require('../employmentType/EmploymentType');
const DoctorVisitHistory = require('../doctorVisitHistory/DoctorVisitHistory');
const Chemist = require('../chemist/Chemist');
const ChemistAnnualTurnover = require('../chemistAnnualTurnover/ChemistAnnualTurnover');
const Stockist = require('../stockist/Stockist');
const StockistAnnualTurnover = require('../stockistAnnualTurnover/StockistAnnualTurnover');
const Product = require('../product/Product');
const SalesTarget = require('../salesTarget/SalesTarget');
const SecondarySalesTarget = require('../salesTarget/SecondarySalesTarget');

const StopEvents = require('../stopEvents/StopEvents');
const DoctorVisit = require('../doctorVisit/DoctorVisit');
const ChemistVisit = require('../chemistVisit/ChemistVisit');
const StockistVisit = require('../stockistVisit/StockistVisit');
const Visit = require('../visit/Visit');
const VisitProductPromoted = require('../visitProductPromoted/VisitProductPromoted');
const VisitProductAgreed = require('../visitProductAgreed/VisitProductAgreed');
const VisitProductNotAgreed = require('../visitProductNotAgreed/VisitProductNotAgreed');

const UserShift = require('../userShift/UserShift');
const Holiday = require('../holiday/Holiday');
const Expense = require('../expencse/Expense');
const ExpenseSetting = require('../expenseSetting/ExpenseSetting');
const SmtpSetting = require('../smtpSetting/SmtpSetting');
const CompanySetting = require('../companySetting/CompanySetting');
const PayrollSetting = require('../payrollSetting/PayrollSetting');
const Notification = require('../notification/Notification');
const NotificationRecipient = require('../notificationRecipient/NotificationRecipient');
const Ticket = require('../ticket/Ticket');
const UserHeadOffice = require('../userHeadOffice/UserHeadOffice');
const UserManager = require('../userManager/UserManager');
const Version = require('../version/Version');
const AppVersionConfig = require('../version/AppVersionConfig');
const PdfFile = require('../pdf/PdfFile');
const UserDevice = require('../userDevice/UserDevice');
const InvoiceTracking = require('../invoiceTracking/InvoiceTracking');
const ForwardingNote = require('../forwardingNote/forwardingNote');
const Advance = require('../advance/Advance');
const AdvanceRepayment = require('../advance/AdvanceRepayment');
const MobImage = require('../mobimgupload/MobImage');
const Purchase = require('../purchase/Purchase');
const PurchaseItem = require('../purchase/PurchaseItem');
const Challan = require('../challan/Challan');
const ChallanItem = require('../challan/ChallanItem');
const Order = require('../order/Order');
const OrderItem = require('../order/OrderItem');

const Address = require('../Address/Address');
const CourierCompany = require('../courierCompany/CourierCompany');
const Bank = require('../bankMaster/Bank');
const PartyExpense = require('../partyExpense/PartyExpense');
const { Salt, Unit, StripSize, Hsn, Gst, PackSize } = require('../productMaster/ProductMasters');
const InventoryItem = require('../inventory/InventoryItem');
const InventoryBatch = require('../inventory/InventoryBatch');
const UserInventory = require('../inventory/UserInventory');
const Area = require('../area/Area');
const Beat = require('../beat/Beat');
const BeatArea = require('../beat/BeatArea');
const TourPlan = require('../tourPlan/TourPlan');
const TourPlanDay = require('../tourPlan/TourPlanDay');
const FinancialYear = require('../financialYear/FinancialYear');
const OfflineBgTracking = require('../offlineBgTracking/OfflineBgTracking');
const LocationPing = require('../offlineBgTracking/LocationPing');
const UserActivityLog = require('../userActivityLog/UserActivityLog');
const CompanyDevice = require('../companyDevice/CompanyDevice');
const DeviceAssignmentHistory = require('../companyDevice/DeviceAssignmentHistory');
const Voucher = require('../voucher/Voucher');
const VoucherPaymentAllocation = require('../voucher/VoucherPaymentAllocation');
const StockistAdvanceTransaction = require('../voucher/StockistAdvanceTransaction');
const ThemeColor = require('../themeSetting/ThemeColor');
const PartnerMrAssignment = require('../partnerBridge/PartnerMrAssignment');
const Polygon = require('../polygon/Polygon');

// Initialize models (share one MasterEditRequest instance so DoctorEditRequest inherits all associations)
const masterEditRequestModel = MasterEditRequest(sequelize);
const models = {
  User: User(sequelize),
  State: State(sequelize),
  HeadOffice: HeadOffice(sequelize),
  Polygon: Polygon(sequelize),
  Attendance: Attendance(sequelize),
  Leave: Leave(sequelize),
  LeaveType: LeaveType(sequelize),
  Shift: Shift(sequelize),
  Doctor: Doctor(sequelize),
  DoctorChangeLog: DoctorChangeLog(sequelize),
  MasterEditRequest: masterEditRequestModel,
  DoctorEditRequest: masterEditRequestModel,
  InvestmentRequest: InvestmentRequest(sequelize),
  Sale: Sale(sequelize),


  Branch: Branch(sequelize),
  Department: Department(sequelize),
  Designation: Designation(sequelize),
  EmploymentType: EmploymentType(sequelize),
  DoctorVisitHistory: DoctorVisitHistory(sequelize),
  Chemist: Chemist(sequelize),
  ChemistAnnualTurnover: ChemistAnnualTurnover(sequelize),
  Stockist: Stockist(sequelize),
  StockistAnnualTurnover: StockistAnnualTurnover(sequelize),
  Product: Product(sequelize),
  SalesTarget: SalesTarget(sequelize),
  SecondarySalesTarget: SecondarySalesTarget(sequelize),

  StopEvents: StopEvents(sequelize),
  DoctorVisit: DoctorVisit(sequelize),
  ChemistVisit: ChemistVisit(sequelize),
  StockistVisit: StockistVisit(sequelize),
  Visit: Visit(sequelize),
  VisitProductPromoted: VisitProductPromoted(sequelize),
  VisitProductAgreed: VisitProductAgreed(sequelize),
  VisitProductNotAgreed: VisitProductNotAgreed(sequelize),

  UserShift: UserShift(sequelize),
  Holiday: Holiday(sequelize),
  Expense: Expense(sequelize),
  ExpenseSetting: ExpenseSetting(sequelize),
  SmtpSetting: SmtpSetting(sequelize),
  CompanySetting: CompanySetting(sequelize),
  PayrollSetting: PayrollSetting(sequelize),
  Notification: Notification(sequelize),
  NotificationRecipient: NotificationRecipient(sequelize),
  Ticket: Ticket(sequelize),
  UserHeadOffice: UserHeadOffice(sequelize),
  UserManager: UserManager(sequelize),
  Version: Version(sequelize),
  AppVersionConfig: AppVersionConfig(sequelize),
  PdfFile: PdfFile(sequelize),
  UserDevice: UserDevice(sequelize),
  InvoiceTracking: InvoiceTracking(sequelize),
  ForwardingNote: ForwardingNote(sequelize),
  Advance: Advance(sequelize),
  AdvanceRepayment: AdvanceRepayment(sequelize),
  MobImage: MobImage(sequelize),

  Address: Address(sequelize),
  CourierCompany: CourierCompany(sequelize),
  Bank: Bank(sequelize),
  PartyExpense: PartyExpense(sequelize),
  Salt: Salt(sequelize),
  Unit: Unit(sequelize),
  StripSize: StripSize(sequelize),
  Hsn: Hsn(sequelize),
  Gst: Gst(sequelize),
  PackSize: PackSize(sequelize),
  InventoryItem: InventoryItem(sequelize),
  InventoryBatch: InventoryBatch(sequelize),
  UserInventory: UserInventory(sequelize),
  Purchase: Purchase(sequelize),
  PurchaseItem: PurchaseItem(sequelize),
  Challan: Challan(sequelize),
  ChallanItem: ChallanItem(sequelize),
  Order: Order(sequelize),
  OrderItem: OrderItem(sequelize),
  Area: Area(sequelize),
  Beat: Beat(sequelize),
  BeatArea: BeatArea(sequelize),
  TourPlan: TourPlan(sequelize),
  TourPlanDay: TourPlanDay(sequelize),
  FinancialYear: FinancialYear(sequelize),
  OfflineBgTracking: OfflineBgTracking(sequelize),
  LocationPing: LocationPing(sequelize),
  UserActivityLog: UserActivityLog(sequelize),
  CompanyDevice: CompanyDevice(sequelize),
  DeviceAssignmentHistory: DeviceAssignmentHistory(sequelize),
  Voucher: Voucher(sequelize),
  VoucherPaymentAllocation: VoucherPaymentAllocation(sequelize),
  StockistAdvanceTransaction: StockistAdvanceTransaction(sequelize),
  ThemeColor: ThemeColor(sequelize),
  PartnerMrAssignment: PartnerMrAssignment(sequelize)
};

// Set up hooks
setupHooks(models.User);

// Call associate functions if they exist
Object.values(models).forEach(model => {
  if (model.associate) {
    model.associate(models);
  }
});

// Import associations and apply them
const applyAssociations = require('./associations');
applyAssociations(models);

// Function to ensure performance indexes on high-volume tables
async function ensurePerformanceIndexes() {
  try {
    // Ensure doctors table has offline sync columns
    try {
      await sequelize.query('ALTER TABLE doctors ADD COLUMN IF NOT EXISTS client_generated_id VARCHAR(100);');
    } catch (e) { }
    try {
      await sequelize.query('ALTER TABLE doctors ADD COLUMN IF NOT EXISTS sync_version BIGINT DEFAULT 1;');
    } catch (e) { }

    // Ensure sequence and doctor_change_logs table exist
    try {
      await sequelize.query('CREATE SEQUENCE IF NOT EXISTS doctor_change_version_seq;');
    } catch (e) { }
    try {
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS doctor_change_logs (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          doctor_id UUID NOT NULL,
          change_version BIGINT NOT NULL DEFAULT nextval('doctor_change_version_seq'),
          operation VARCHAR(20) NOT NULL,
          head_office_id UUID REFERENCES head_offices(id) ON DELETE SET NULL,
          area_id UUID REFERENCES areas(id) ON DELETE SET NULL,
          snapshot JSONB,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);
    } catch (e) { }

    // Ensure doctor_edit_requests table exists and has universal columns (doctor, chemist, stockist)
    try {
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS doctor_edit_requests (
          id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
          category VARCHAR(50) NOT NULL DEFAULT 'doctor',
          entity_id UUID,
          doctor_id UUID REFERENCES doctors(id) ON DELETE SET NULL,
          chemist_id UUID REFERENCES chemists(id) ON DELETE SET NULL,
          stockist_id UUID REFERENCES stockists(id) ON DELETE SET NULL,
          user_id UUID NOT NULL REFERENCES users(id) ON DELETE CASCADE,
          head_office_id UUID REFERENCES head_offices(id) ON DELETE SET NULL,
          current_data JSONB NOT NULL DEFAULT '{}',
          proposed_changes JSONB NOT NULL DEFAULT '{}',
          status VARCHAR(50) NOT NULL DEFAULT 'Pending',
          admin_notes TEXT,
          reviewed_by UUID REFERENCES users(id) ON DELETE SET NULL,
          reviewed_at TIMESTAMP WITH TIME ZONE,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);

      // Safe column alterations for existing tables
      await sequelize.query(`
        ALTER TABLE doctor_edit_requests ADD COLUMN IF NOT EXISTS category VARCHAR(50) DEFAULT 'doctor';
        ALTER TABLE doctor_edit_requests ADD COLUMN IF NOT EXISTS entity_id UUID;
        ALTER TABLE doctor_edit_requests ADD COLUMN IF NOT EXISTS chemist_id UUID REFERENCES chemists(id) ON DELETE SET NULL;
        ALTER TABLE doctor_edit_requests ADD COLUMN IF NOT EXISTS stockist_id UUID REFERENCES stockists(id) ON DELETE SET NULL;
        ALTER TABLE doctor_edit_requests ALTER COLUMN doctor_id DROP NOT NULL;
        ALTER TABLE tour_plans ADD COLUMN IF NOT EXISTS plan_level VARCHAR(50) DEFAULT 'Manager';
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS head_office_id UUID REFERENCES head_offices(id) ON DELETE SET NULL;
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS head_office_ids JSONB DEFAULT '[]'::jsonb;
        ALTER TABLE tour_plan_days ADD COLUMN IF NOT EXISTS co_work_with_user_id UUID REFERENCES users(id) ON DELETE SET NULL;
        CREATE INDEX IF NOT EXISTS idx_tour_plan_days_head_office ON tour_plan_days(head_office_id);
        CREATE INDEX IF NOT EXISTS idx_tour_plan_days_cowork ON tour_plan_days(co_work_with_user_id);
      `);
    } catch (e) { }

    // Ensure smtp_settings table exists
    try {
      await sequelize.query(`
        CREATE TABLE IF NOT EXISTS smtp_settings (
          id SERIAL PRIMARY KEY,
          host VARCHAR(255) NOT NULL DEFAULT 'smtp.gmail.com',
          port INTEGER NOT NULL DEFAULT 587,
          secure BOOLEAN NOT NULL DEFAULT false,
          email_user VARCHAR(255) NOT NULL,
          email_pass VARCHAR(255) NOT NULL,
          from_name VARCHAR(255) NOT NULL DEFAULT 'GlucksCare Pharmaceuticals',
          from_email VARCHAR(255),
          updated_by UUID REFERENCES users(id) ON DELETE SET NULL,
          created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
          updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW()
        );
      `);
    } catch (e) { }

    // Ensure performance indexes
    await sequelize.query(`
      CREATE INDEX IF NOT EXISTS idx_doctors_client_gen_id ON doctors (client_generated_id);
      CREATE INDEX IF NOT EXISTS idx_doctors_sync_version ON doctors (sync_version);
      CREATE INDEX IF NOT EXISTS idx_doctor_edit_requests_category ON doctor_edit_requests (category);
      CREATE INDEX IF NOT EXISTS idx_doctor_edit_requests_doctor ON doctor_edit_requests (doctor_id);
      CREATE INDEX IF NOT EXISTS idx_doctor_edit_requests_chemist ON doctor_edit_requests (chemist_id);
      CREATE INDEX IF NOT EXISTS idx_doctor_edit_requests_stockist ON doctor_edit_requests (stockist_id);
      CREATE INDEX IF NOT EXISTS idx_doctor_edit_requests_user ON doctor_edit_requests (user_id);
      CREATE INDEX IF NOT EXISTS idx_doctor_edit_requests_status ON doctor_edit_requests (status);

      CREATE INDEX IF NOT EXISTS idx_doctor_edit_requests_created ON doctor_edit_requests (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_doctor_change_logs_version ON doctor_change_logs (change_version);
      CREATE INDEX IF NOT EXISTS idx_doctor_change_logs_doctor ON doctor_change_logs (doctor_id);
      CREATE INDEX IF NOT EXISTS idx_doctor_change_logs_ho ON doctor_change_logs (head_office_id);
      CREATE INDEX IF NOT EXISTS idx_doctor_change_logs_created ON doctor_change_logs (created_at DESC);
      CREATE INDEX IF NOT EXISTS idx_doctor_visits_user_date ON doctor_visits (user_id, date DESC);
      CREATE INDEX IF NOT EXISTS idx_doctor_visits_date ON doctor_visits (date DESC);
      CREATE INDEX IF NOT EXISTS idx_chemist_visits_user_date ON chemist_visits (user_id, date DESC);
      CREATE INDEX IF NOT EXISTS idx_chemist_visits_date ON chemist_visits (date DESC);
      CREATE INDEX IF NOT EXISTS idx_stockist_visits_user_date ON stockist_visits (user_id, date DESC);
      CREATE INDEX IF NOT EXISTS idx_offline_bg_tracking_device ON offline_bg_tracking (device_id);
      CREATE INDEX IF NOT EXISTS idx_offline_bg_tracking_user_created ON offline_bg_tracking (user_id, created_at_utc DESC);
      CREATE INDEX IF NOT EXISTS idx_offline_bg_tracking_user ON offline_bg_tracking (user_id);
      CREATE INDEX IF NOT EXISTS idx_user_devices_user_status ON user_devices (user_id, status);
      CREATE INDEX IF NOT EXISTS idx_user_devices_device_id ON user_devices (device_id);
      CREATE INDEX IF NOT EXISTS idx_location_pings_user_time ON location_pings (user_id, device_time_utc DESC);
      CREATE INDEX IF NOT EXISTS idx_location_pings_device_time ON location_pings (device_id, device_time_utc DESC);
      CREATE INDEX IF NOT EXISTS idx_location_pings_fix_id ON location_pings (client_fix_id);

      CREATE INDEX IF NOT EXISTS idx_expenses_user_id ON expenses (user_id);
      CREATE INDEX IF NOT EXISTS idx_expenses_user_date ON expenses (user_id, date DESC);
      CREATE INDEX IF NOT EXISTS idx_expenses_date ON expenses (date DESC);
      CREATE INDEX IF NOT EXISTS idx_expenses_status ON expenses (status);
      CREATE INDEX IF NOT EXISTS idx_expenses_payment_status ON expenses (payment_status);
      CREATE INDEX IF NOT EXISTS idx_expenses_category ON expenses (category);
      CREATE INDEX IF NOT EXISTS idx_expenses_created_at ON expenses (created_at DESC);

      CREATE INDEX IF NOT EXISTS idx_doctor_visits_user_confirmed_date ON doctor_visits (user_id, confirmed, date DESC);
      CREATE INDEX IF NOT EXISTS idx_chemist_visits_user_confirmed_date ON chemist_visits (user_id, confirmed, date DESC);
      CREATE INDEX IF NOT EXISTS idx_stockist_visits_user_confirmed_date ON stockist_visits (user_id, confirmed, date DESC);

      CREATE TABLE IF NOT EXISTS partner_mr_assignments (
        id UUID PRIMARY KEY DEFAULT gen_random_uuid(),
        partner_type VARCHAR(50) NOT NULL,
        partner_id UUID NOT NULL,
        user_id UUID REFERENCES users(id) ON DELETE CASCADE,
        head_office_id UUID REFERENCES head_offices(id) ON DELETE CASCADE,
        linked_stockist_id UUID REFERENCES stockists(id) ON DELETE SET NULL,
        assigned_by UUID REFERENCES users(id) ON DELETE SET NULL,
        notes TEXT,
        created_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        updated_at TIMESTAMP WITH TIME ZONE DEFAULT NOW(),
        CONSTRAINT uq_partner_type_id UNIQUE (partner_type, partner_id)
      );
      CREATE INDEX IF NOT EXISTS idx_pma_user_id ON partner_mr_assignments (user_id);
      CREATE INDEX IF NOT EXISTS idx_pma_ho_id ON partner_mr_assignments (head_office_id);
      CREATE INDEX IF NOT EXISTS idx_pma_partner ON partner_mr_assignments (partner_type, partner_id);
      CREATE INDEX IF NOT EXISTS idx_pma_linked_stk ON partner_mr_assignments (linked_stockist_id);
    `);
    console.log('✅ Performance indexes checked/created successfully');
  } catch (err) {
    console.error('⚠️ Warning: Failed to create performance indexes:', err.message);
  }
}

// Run index creation in background
ensurePerformanceIndexes();

module.exports = {
  sequelize,
  ...models
};
