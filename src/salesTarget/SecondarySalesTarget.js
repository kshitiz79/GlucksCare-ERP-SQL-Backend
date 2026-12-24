const { DataTypes } = require('sequelize');

/**
 * Product-wise (secondary) target for one representative and one month.
 * The product snapshot is intentionally kept in `items` so historical targets
 * still show the original product name if the product master is later renamed.
 */
const SecondarySalesTarget = (sequelize) => sequelize.define('SecondarySalesTarget', {
  id: {
    type: DataTypes.UUID,
    defaultValue: DataTypes.UUIDV4,
    primaryKey: true
  },
  user_id: {
    type: DataTypes.UUID,
    allowNull: false,
    references: { model: 'users', key: 'id' }
  },
  target_month: {
    type: DataTypes.INTEGER,
    allowNull: false,
    validate: { min: 1, max: 12 }
  },
  target_year: {
    type: DataTypes.INTEGER,
    allowNull: false,
    validate: { min: 2020 }
  },
  completion_deadline: {
    type: DataTypes.DATE,
    allowNull: false
  },
  // [{ productId, productName, quantity, targetAmount }]
  items: {
    type: DataTypes.JSONB,
    allowNull: false,
    defaultValue: []
  },
  total_quantity: {
    type: DataTypes.DECIMAL(15, 2),
    allowNull: false,
    defaultValue: 0,
    validate: { min: 0 }
  },
  target_amount: {
    type: DataTypes.DECIMAL(15, 2),
    allowNull: false,
    defaultValue: 0,
    validate: { min: 0 }
  },
  notes: DataTypes.TEXT,
  created_by: {
    type: DataTypes.UUID,
    allowNull: false,
    references: { model: 'users', key: 'id' }
  },
  updated_by: {
    type: DataTypes.UUID,
    references: { model: 'users', key: 'id' }
  }
}, {
  tableName: 'secondary_sales_targets',
  timestamps: true,
  underscored: true,
  indexes: [
    { unique: true, fields: ['user_id', 'target_month', 'target_year'] },
    { fields: ['target_month', 'target_year'] }
  ]
});

module.exports = SecondarySalesTarget;
