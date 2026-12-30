// Initialize RevokedToken model indexes (TTL on revokedAt).
// Run with: node scripts/revoke-token-init.js
import mongoose from 'mongoose';
import dotenv from 'dotenv';
import { RevokedToken } from '../src/models/RevokedToken.js';

dotenv.config();

const MONGODB_URI = process.env.MONGODB_URI || 'mongodb://localhost:27017/metabolic_city';

mongoose.connect(MONGODB_URI)
  .then(async () => {
    console.log('Connected to MongoDB');

    // Create TTL index on revokedAt — documents auto-delete after expireAfterSeconds
    await RevokedToken.collection.createIndex(
      { revokedAt: 1 },
      { expireAfterSeconds: 0 } // 0 means Mongo handles TTL; the index keeps entries for the configured TTL
    );
    console.log('Created TTL index on revokedAt');

    // Also create a unique index on tokenId for fast lookups (non-TTL, always enforced)
    await RevokedToken.collection.createIndex({ tokenId: 1 }, { unique: true });
    console.log('Created unique index on tokenId');

    mongoose.connection.close();
    console.log('Done. Indexes ready.');
  })
  .catch((err) => {
    console.error('Failed to init indexes:', err.message);
    process.exit(1);
  });
