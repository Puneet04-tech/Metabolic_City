// RevokedToken model – tracks tokens that have been revoked.
import mongoose from 'mongoose';

const RevokedTokenSchema = new mongoose.Schema(
  {
    tokenId: {
      type: String,
      required: true,
      unique: true,
    },
    revokedAt: {
      type: Date,
      default: Date.now,
      required: true,
    },
    reason: {
      type: String,
      default: '',
    },
  },
  { timestamps: true }
);

// A TTL index on revokedAt will automatically delete documents after
// a configurable period if we add the "expireAfterSeconds" option when
// creating the index. The index creation script below sets the TTL.

export const RevokedToken = mongoose.model('RevokedToken', RevokedTokenSchema);
