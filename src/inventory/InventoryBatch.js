// src/inventory/InventoryBatch.js
const { DataTypes } = require('sequelize');

const InventoryBatch = (sequelize) => {
  return sequelize.define('InventoryBatch', {
    id: {
      type: DataTypes.UUID,
      defaultValue: DataTypes.UUIDV4,
      primaryKey: true
    },
    inventory_item_id: {
      type: DataTypes.UUID,
      allowNull: true,
      references: {
        model: 'inventory_items',
        key: 'id'
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE'
    },
    product_id: {
      type: DataTypes.UUID,
      allowNull: true,
      references: {
        model: 'products',
        key: 'id'
      },
      onDelete: 'SET NULL',
      onUpdate: 'CASCADE'
    },
    item_name: {
      type: DataTypes.STRING(255),
      allowNull: false
    },
    batch_no: {
      type: DataTypes.STRING(100),
      allowNull: false
    },
    mfg_date: {
      type: DataTypes.DATEONLY,
      allowNull: true
    },
    expiry_date: {
      type: DataTypes.DATEONLY,
      allowNull: false
    },
    quantity: {
      type: DataTypes.INTEGER,
      allowNull: false,
      defaultValue: 0
    },
    mrp: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: true
    },
    purchase_rate: {
      type: DataTypes.DECIMAL(12, 2),
      allowNull: true
    },
    last_sold_date: {
      type: DataTypes.DATEONLY,
      allowNull: true
    },
    rack_location: {
      type: DataTypes.STRING(100),
      allowNull: true
    },
    notes: {
      type: DataTypes.TEXT,
      allowNull: true
    },
    is_active: {
      type: DataTypes.BOOLEAN,
      defaultValue: true
    },
    created_by: {
      type: DataTypes.UUID,
      allowNull: true
    },
    updated_by: {
      type: DataTypes.UUID,
      allowNull: true
    }
  }, {
    tableName: 'inventory_batches',
    timestamps: true,
    underscored: true,
    indexes: [
      { fields: ['expiry_date'] },
      { fields: ['inventory_item_id'] },
      { fields: ['product_id'] },
      { fields: ['batch_no'] }
    ]
  });
};

module.exports = InventoryBatch;
