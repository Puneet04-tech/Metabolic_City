import mongoose from 'mongoose';

/**
 * A short-lived ownership record for one background job group.
 *
 * Every web instance could run the same timers. Without a shared lease that
 * duplicates SMS, emails, provider calls and pipeline runs, and burns the
 * monthly API budget several times. Only the holder of this record runs the
 * jobs; the others stay warm and take over after the lease expires.
 */
const serviceLeaseSchema = new mongoose.Schema(
  {
    key: { type: String, required: true, unique: true },
    holderId: { type: String, required: true },
    expiresAt: { type: Date, required: true },
    acquiredAt: { type: Date, default: Date.now },
  },
  { timestamps: true }
);

serviceLeaseSchema.index({ expiresAt: 1 }, { expireAfterSeconds: 0 });

export const ServiceLease = mongoose.model('ServiceLease', serviceLeaseSchema);
