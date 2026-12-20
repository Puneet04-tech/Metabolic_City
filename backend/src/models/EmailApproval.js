import mongoose from 'mongoose';

/**
 * One email approval request for one agent plan.
 *
 * The raw token exists only in the email link. The database stores its
 * SHA-256 hash, so a database read cannot be turned into an approval link.
 */
const emailApprovalSchema = new mongoose.Schema(
  {
    h3Index: { type: String, required: true, index: true },
    cityCode: { type: String, default: null, index: true },
    incidentId: { type: mongoose.Schema.Types.ObjectId, ref: 'Incident', index: true },
    runId: { type: String, default: null },
    tokenHash: { type: String, required: true, unique: true, index: true },
    status: {
      type: String,
      enum: ['pending', 'approved', 'rejected', 'expired', 'failed', 'superseded'],
      default: 'pending',
      index: true,
    },
    expiresAt: { type: Date, required: true, index: true },
    operatorId: { type: mongoose.Schema.Types.ObjectId, ref: 'User', required: true },
    operatorRole: { type: String, default: 'operator' },
    recipientEmails: [{ type: String }],
    crewId: { type: mongoose.Schema.Types.ObjectId, ref: 'User' },
    requestedBy: { type: String, default: 'intelligence' },
    proposal: {
      severity: String,
      category: String,
      effectiveRisk: Number,
      dispatchMessage: String,
      recommendedResources: [String],
      crewName: String,
    },
    emailResults: [{ type: mongoose.Schema.Types.Mixed }],
    decidedAt: Date,
    decisionChannel: { type: String, default: null },
    decidedByEmail: { type: String, default: null },
    decisionNote: { type: String, default: null, maxlength: 500 },
    dispatch: { type: mongoose.Schema.Types.Mixed },
  },
  { timestamps: true }
);

emailApprovalSchema.index({ h3Index: 1, status: 1, expiresAt: -1 });

export const EmailApproval = mongoose.model('EmailApproval', emailApprovalSchema);
