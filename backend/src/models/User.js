import mongoose from 'mongoose';
import { encryptObject, decryptObject, isEncryptionEnabled, lookupHash } from '../utils/fieldEncryption.js';

// Sensitive PII fields encrypted at rest in MongoDB.
const ENCRYPTED_FIELDS = ['email', 'phone', 'staffId', 'adminId'];
const LOOKUP_FIELDS = {
  email: 'emailHash',
  phone: 'phoneHash',
  staffId: 'staffIdHash',
  adminId: 'adminIdHash',
};

const userSchema = new mongoose.Schema(
  {
    name: { type: String, required: true },
    email: { type: String, required: true, unique: true },
    cityCode: { type: String, required: true },
    role: { type: String, enum: ['operator', 'field_crew', 'administrator'], required: true },
    jurisdiction: { type: String },
    // Municipal RBAC scope. Administrators assign these through the admin API.
    wards: { type: [String], default: [] },
    departments: { type: [String], default: [] },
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
    // Deterministic hashes for lookups when the plain fields are encrypted.
    emailHash: { type: String, sparse: true },
    phoneHash: { type: String, sparse: true, index: true },
    staffIdHash: { type: String, sparse: true, index: true },
    adminIdHash: { type: String, sparse: true, index: true },
  },
  { timestamps: true }
);

// Ensure unique indexes for role-specific fields (legacy plaintext values).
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

// The same uniqueness rules over the deterministic hashes, because random-IV
// ciphertext cannot be compared by a unique index.
userSchema.index(
  { emailHash: 1 },
  { name: 'user_email_hash_unique', unique: true, partialFilterExpression: { emailHash: { $type: 'string' } } }
);
userSchema.index(
  { cityCode: 1, role: 1, staffIdHash: 1 },
  { name: 'operator_staff_hash_unique', unique: true, partialFilterExpression: { role: 'operator', staffIdHash: { $type: 'string' } } }
);
userSchema.index(
  { cityCode: 1, role: 1, phoneHash: 1 },
  { name: 'field_phone_hash_unique', unique: true, partialFilterExpression: { role: 'field_crew', phoneHash: { $type: 'string' } } }
);
userSchema.index(
  { cityCode: 1, role: 1, adminIdHash: 1 },
  { name: 'administrator_id_hash_unique', unique: true, partialFilterExpression: { role: 'administrator', adminIdHash: { $type: 'string' } } }
);

// Pre-save: compute lookup hashes, then encrypt sensitive fields.
userSchema.pre('save', async function () {
  const doc = this;
  for (const [field, hashField] of Object.entries(LOOKUP_FIELDS)) {
    if (doc.isModified(field)) {
      doc[hashField] = lookupHash(doc[field]);
    }
  }
  if (isEncryptionEnabled()) {
    encryptObject(doc, ENCRYPTED_FIELDS);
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
    Object.assign(doc, decrypted);
  }
});

userSchema.post('find', function (docs) {
  for (const doc of docs) {
    const decrypted = decryptUserDoc(doc);
    Object.assign(doc, decrypted);
  }
});

// Keep the in-memory document readable after create/save; the database copy
// remains encrypted.
userSchema.post('save', function (doc) {
  const decrypted = decryptUserDoc(doc);
  Object.assign(doc, decrypted);
});

/**
 * Rewrites lookup conditions so a plain value matches either the plaintext
 * field (legacy rows) or its deterministic hash (encrypted rows).
 */
function normalizeLookupNode(node) {
  if (Array.isArray(node)) return node.map(normalizeLookupNode);
  if (!node || typeof node !== 'object') return node;
  if (node instanceof Date || node instanceof RegExp || Buffer.isBuffer(node)) return node;
  if (node instanceof mongoose.Types.ObjectId) return node;

  const direct = {};
  const clauses = [];

  for (const [key, value] of Object.entries(node)) {
    if (key === '$or' || key === '$and' || key === '$nor') {
      direct[key] = Array.isArray(value) ? value.map(normalizeLookupNode) : value;
      continue;
    }
    if (Object.prototype.hasOwnProperty.call(LOOKUP_FIELDS, key) && typeof value === 'string') {
      clauses.push({ $or: [{ [key]: value }, { [LOOKUP_FIELDS[key]]: lookupHash(value) }] });
      continue;
    }
    if (key.startsWith('$')) {
      direct[key] = value;
      continue;
    }
    const isPlainObject =
      value && typeof value === 'object' && !Array.isArray(value) &&
      Object.getPrototypeOf(value) === Object.prototype;
    direct[key] = isPlainObject ? normalizeLookupNode(value) : value;
  }

  if (!clauses.length) return direct;
  const lookupExpr = clauses.length === 1 ? clauses[0] : { $and: clauses };
  if (!Object.keys(direct).length) return lookupExpr;
  return { $and: [direct, lookupExpr] };
}

const UserModel = mongoose.model('User', userSchema);

export async function ensureUserIndexes() {
  await UserModel.syncIndexes();
}

export const User = {
  async findOne(query = {}) {
    try {
      const user = await UserModel.findOne(normalizeLookupNode(query)).select('+password');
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
      const users = await UserModel.find(normalizeLookupNode(query)).lean();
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
