import mongoose from 'mongoose';

const spatialCellSchema = new mongoose.Schema(
  {
    h3Index: { type: String, required: true, unique: true, index: true },
    latitude: { type: Number, required: true },
    longitude: { type: Number, required: true },
    // The city this cell belongs to, taken from the telemetry behind it.
    cityCode: { type: String, default: null, index: true },
    // PRINCIPLE: Spatial Intelligence - Geospatial Indexing (2dsphere)
    location: {
      type: { type: String, enum: ['Point'], required: true },
      coordinates: { type: [Number], required: true },
    },
    scores: {
      mobility: { type: Number, min: 0, max: 10, default: 0 },
      climate: { type: Number, min: 0, max: 10, default: 0 },
      vulnerability: { type: Number, min: 0, max: 10, default: 0 },
    },
    weights: {
      Wm: { type: Number, default: 0.4 },
      Wc: { type: Number, default: 0.4 },
      Wv: { type: Number, default: 0.2 },
    },
    compositeRisk: { type: Number, min: 0, max: 10, default: 0, index: true },
    riskLevel: {
      type: String,
      enum: ['CRITICAL', 'HIGH', 'MODERATE', 'LOW'],
      default: 'LOW',
      index: true,
    },
    // The strongest active alert in the cell, kept separate from the averaged
    // risk so a road closure is visible even when it causes little delay.
    alertScore: { type: Number, min: 0, max: 10, default: 0, index: true },
    alertLevel: { type: String, default: null, index: true },
    alerts: [
      {
        // Stable identity of the alert across recalculations, so the alert
        // lifecycle can tell an update from a new event and an all-clear.
        key: { type: String },
        type: { type: String },
        severity: Number,
        title: String,
        detail: String,
        category: { type: String, default: null },
        observedAt: Date,
      },
    ],
    // The highest risk projected over the next three hours, and the hourly
    // points behind it. A projection, kept separate from the measured risk.
    forecastRisk: { type: Number, min: 0, max: 10, default: 0, index: true },
    forecast: {
      generatedAt: Date,
      source: String,
      model: { type: String, default: null },
      calibration: {
        modelVersion: String,
        trainedAt: Date,
        samples: Number,
      },
      peakMinutes: Number,
      floodPeak: {
        minutes: Number,
        probability: Number,
        depthM: Number,
        risk: Number,
        confidence: Number,
      },
      // What the live-alert channel contributed to the peak, so a high
      // forecast can be traced to an open alert.
      alerts: {
        count: { type: Number, default: 0 },
        maxSeverity: { type: Number, default: 0 },
        policy: String,
      },
      points: [
        {
          minutes: Number,
          at: Date,
          baseRisk: Number,
          risk: Number,
          mobility: Number,
          climate: Number,
          rainMmHr: Number,
          floodRisk: { type: Number, default: 0 },
          floodProbability: { type: Number, default: 0 },
          floodDepthM: { type: Number, default: 0 },
          floodConfidence: { type: Number, default: 0 },
          alertRisk: { type: Number, default: 0 },
        },
      ],
    },
    trend: {
      type: String,
      enum: ['SURGING', 'RISING', 'STABLE', 'DE-ESCALATING'],
      default: 'STABLE',
    },
    trendDisplay: {
      type: String,
      default: 'Stable (no history)',
    },
    riskVelocity: { type: Number, default: 0 },
    confidence: { type: Number, min: 0, max: 1, default: 1.0 },
    cascadeRisk: { type: Number, min: 0, max: 10, default: 0 },
    telemetryStats: {
      eventCount: { type: Number, default: 0 },
      sources: [String],
      lastObservedAt: Date,
      transitEventsCount: { type: Number, default: 0 },
      trafficEventsCount: { type: Number, default: 0 },
      weatherEventsCount: { type: Number, default: 0 },
      citizenEventsCount: { type: Number, default: 0 },
      gisEventsCount: { type: Number, default: 0 },
    },
    anomalyDetected: { type: Boolean, default: false },
    anomalyReason: { type: String, default: null },
    // The real place this cell is: the streets it holds and the watercourse
    // it sits near, taken from the map and the elevation model.
    context: {
      streets: [String],
      waterway: { type: String, default: '' },
      waterDistanceM: { type: Number, default: null },
      elevationM: { type: Number, default: null },
      slopeDeg: { type: Number, default: null },
      reliefM: { type: Number, default: null },
      floodSusceptibility: { type: Number, default: null },
      roadCount: { type: Number, default: 0 },
      roadClasses: [String],
    },
    isDegraded: { type: Boolean, default: true },
    degradationReasons: [String],
    degradationStatus: {
      type: String,
      enum: ['HEALTHY', 'NO_MOBILITY_DATA', 'NO_CLIMATE_DATA', 'NO_VULNERABILITY_DATA', 'SPARSE_MOBILITY', 'SPARSE_CLIMATE'],
      default: 'HEALTHY',
    },
    history: [
      {
        compositeRisk: Number,
        scores: {
          mobility: Number,
          climate: Number,
          vulnerability: Number,
        },
        calculatedAt: { type: Date, default: Date.now },
      },
    ],
    lastUpdated: { type: Date, default: Date.now, index: true },
  },
  { timestamps: true }
);

spatialCellSchema.index({ compositeRisk: -1, lastUpdated: -1 });
spatialCellSchema.index({ riskLevel: 1, lastUpdated: -1 });
// PRINCIPLE: Spatial Intelligence - Geospatial Indexing (2dsphere)
spatialCellSchema.index({ location: '2dsphere' });

// Populate the GeoJSON location before validation. The old pre('save') hook
// called next(), which Mongoose 9 no longer passes, so SpatialCell.create()
// threw "next is not a function" and validation rejected the missing location.
spatialCellSchema.pre('validate', function() {
  if (
    this.isModified('latitude') ||
    this.isModified('longitude') ||
    !this.location ||
    !Array.isArray(this.location.coordinates) ||
    this.location.coordinates.length !== 2
  ) {
    this.location = {
      type: 'Point',
      coordinates: [this.longitude, this.latitude], // GeoJSON uses [lon, lat]
    };
  }
});

export const SpatialCell = mongoose.models.SpatialCell || mongoose.model('SpatialCell', spatialCellSchema);
