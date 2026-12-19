import mongoose from 'mongoose';

/**
 * A trained calibration model for the rule-based forecast.
 *
 * The physics and trend model produces a base risk. This model is trained on
 * verified forecast snapshots and learns a small correction from that base to
 * the risk that was actually observed. Two model types are supported:
 *
 * - `ridge`: a linear regression over six features (trained in Node).
 * - `mlp`: a small neural network trained in the Python service with NumPy
 *   and Huber loss. Its weights, feature normalisation and hidden layer sizes
 *   are stored here and applied by the Node engine during the forward pass.
 */
const forecastCalibrationSchema = new mongoose.Schema(
  {
    modelVersion: { type: String, required: true, index: true },
    modelType: { type: String, enum: ['ridge', 'mlp'], default: 'ridge' },
    trainedAt: { type: Date, required: true, index: true },
    active: { type: Boolean, default: true, index: true },
    target: { type: String, default: 'residual-over-base-risk' },
    featureNames: [String],
    coefficients: {
      type: [Number],
      default: undefined,
      validate: {
        validator(values) {
          if ((this.modelType || 'ridge') === 'mlp') return values === undefined || values === null;
          return (
            Array.isArray(values) &&
            values.length === 6 &&
            values.every((value) => typeof value === 'number' && Number.isFinite(value))
          );
        },
        message: 'coefficients must hold six finite numbers',
      },
    },
    // Neural network fields, used when modelType is 'mlp'.
    layers: { type: mongoose.Schema.Types.Mixed, default: undefined },
    featureMean: { type: [Number], default: undefined },
    featureStd: { type: [Number], default: undefined },
    hiddenUnits: { type: [Number], default: undefined },
    epochs: { type: Number, default: undefined },
    learningRate: { type: Number, default: undefined },
    l2: { type: Number, default: undefined },
    loss: { type: String, default: null },
    alpha: { type: Number, required: true, default: 0, min: 0, max: 1 },
    sampleCount: { type: Number, default: 0 },
    snapshotCount: { type: Number, default: 0 },
    trainSampleCount: { type: Number, default: 0 },
    validationSampleCount: { type: Number, default: 0 },
    testSampleCount: { type: Number, default: 0 },
    validationWindow: { type: mongoose.Schema.Types.Mixed, default: null },
    testWindow: { type: mongoose.Schema.Types.Mixed, default: null },
    validationMae: { type: Number, default: null },
    baselineValidationMae: { type: Number, default: null },
    testMae: { type: Number, default: null },
    baselineTestMae: { type: Number, default: null },
  },
  { timestamps: true }
);

forecastCalibrationSchema.index({ active: 1, trainedAt: -1 });

export const ForecastCalibration =
  mongoose.models.ForecastCalibration ||
  mongoose.model('ForecastCalibration', forecastCalibrationSchema);
