import mongoose from 'mongoose';
import crypto from 'node:crypto';
import { encryptObject, decryptObject, isEncryptionEnabled } from '../utils/fieldEncryption.js';

// Sensitive PII fields encrypted at rest in MongoDB.
const ENCRYPTED_FIELDS = ['email', 'phone', 'staffId', 'adminId'];

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    cityCode: { type: String, required: true },
    role: { type: String, enum: ['operator', 'field_crew', 'administrator'], required: true },
    jurisdiction: { type: String },
    staffId: { type: String, sparse: true },
    phone: { type: String, sparse: true },
    adminId: { type: String, sparse: true },
    password: { type: String, required: true, select: false },
    organization: { type: String, default: 'Metabolic City' },
    active: { type: Boolean, default: true },
    // Sign-in throttling, enforced per account rather than per IP so a
    // distributed credential-stuffing run still hits a wall.
    failedLoginAttempts: { type: Number, default: 0 },
    lockUntil: { type: Date, default: null },
    // Deterministic hash of lowercase email for lookups when email is encrypted.
    emailHash: { type: String, sparse: true, index: true },
  },
  { timestamps: true }
);

// Ensure unique indexes for role-specific fields
userSchema.index(
  { cityCode: 1, role: 1, staffId: 1 },
  { name: 'operator_staff_unique', unique: true, partialFilterExpression: { role: 'operator', staffId: { $type: 'string' } } }
);
userSchema.index(
  { cityCode: 1, role: 1, phone: 1 },
  { name: 'field_phone_unique', unique: true, partialFilterExpression: { role: 'field_crew', phone: { $type: 'string' } } }
);
userSchema.index(
  { cityCode: 1, role: 1, adminId: 1 },
  { name: 'administrator_id_unique', unique: true, partialFilterExpression: { role: 'administrator', adminId: { $type: 'string' } } }
);

// Pre-save: encrypt sensitive fields and compute email hash for lookups.
userSchema.pre('save', async function (next) {
  try {
    const doc = this;
    if (doc.isModified('email')) {
      const email = doc.email;
      if (email) {
        doc.emailHash = crypto.createHash('sha256').update(email.toLowerCase().trim()).digest('hex');
      } else {
        doc.emailHash = undefined;
      }
    }
    if (isEncryptionEnabled()) {
      encryptObject(doc, ENCRYPTED_FIELDS);
    }
    next();
  } catch (error) {
    next(error);
  }
});

// Post-find/Post-findOne: decrypt sensitive fields after reading from DB.
function decryptUserDoc(doc) {
  if (!doc) return doc;
  const plain = doc.toObject ? doc.toObject() : doc;
  return decryptObject(plain, ENCRYPTED_FIELDS);
}

userSchema.post('findOne', function (doc) {
  if (doc) {
    const decrypted = decryptUserDoc(doc);
    // Replace the document's fields with decrypted values.
    Object.assign(doc, decrypted);
  }
});

userSchema.post('find', function (docs) {
  for (const doc of docs) {
    const decrypted = decryptUserDoc(doc);
    Object.assign(doc, decrypted);
  }
});

const UserModel = mongoose.model('User', userSchema);

export async function ensureUserIndexes() {
  await UserModel.syncIndexes();
}

export const User = {
  async findOne(query = {}) {
    try {
      const user = await UserModel.findOne(query).select('+password');
      if (!user) return null;

      const userObj = user.toObject();
      return {
        ...userObj,
        select: (selectValue) => {
          if (!selectValue || selectValue === '+password') {
            return userObj;
          }
          const copy = { ...userObj };
          delete copy.password;
          return copy;
        },
      };
    } catch (error) {
      console.error('User.findOne error:', error);
      return null;
    }
  },

  async findById(id) {
    try {
      const user = await UserModel.findById(id);
      return user ? user.toObject() : null;
    } catch (error) {
      console.error('User.findById error:', error);
      return null;
    }
  },

  async find(query = {}) {
    try {
      const users = await UserModel.find(query).lean();
      return users;
    } catch (error) {
      console.error('User.find error:', error);
      return [];
    }
  },

  async create(data) {
    try {
      const user = await UserModel.create(data);
      return user.toObject();
    } catch (error) {
      console.error('User.create error:', error);
      throw error;
    }
  },

  async updateOne(id, update) {
    return UserModel.updateOne({ _id: id }, update);
  },
};
