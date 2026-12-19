/**
 * Trains the forecast calibration model from verified forecast snapshots.
 *
 * Run this by hand after enough forecast points have been verified, or let the
 * forecast verifier call the same training once every six hours.
 */
import dotenv from 'dotenv';
import mongoose from 'mongoose';
import { connectDB } from '../config/db.js';
import { trainForecastModel } from '../services/forecastModel.js';

dotenv.config();

async function main() {
  await connectDB();
  const result = await trainForecastModel();
  if (result.trained) {
    console.log(
      `[forecast-model] Trained ${result.modelVersion} on ${result.samples} points ` +
        `(validation MAE ${result.validationMae} vs base ${result.baselineValidationMae}).`
    );
  } else {
    console.log(`[forecast-model] Not trained: ${result.reason} (${result.samples ?? 0} points).`);
  }
  await mongoose.connection.close();
}

main().catch(async (error) => {
  console.error('[forecast-model] Failed:', error.message);
  await mongoose.connection.close().catch(() => {});
  process.exit(1);
});
