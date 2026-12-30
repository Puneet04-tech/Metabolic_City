// Deterministic offline evaluation for the Node risk and advisory planner.
//
// It does not need MongoDB, network access or API keys. It measures:
//   * risk band contract accuracy over 0..10,
//   * playbook resource recall against an independent specification,
//   * escalation decision accuracy on curated weather/traffic scenarios,
//   * safety invariants: dispatch text always requires operator confirmation,
//     and no advisory action contains autonomous dispatch state.
//
// Run from backend/:  npm run eval:advisory
// Writes: backend/reports/advisory-eval-report.json

import fs from 'node:fs';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath } from 'node:url';
import { classifyRiskLevel, scoreCellEvents } from '../src/engine/risk.js';
import { synthesizeAction } from '../src/services/actionSynthesizer.js';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const now = new Date().toISOString();

const weather = (overrides = {}) => ({
  sourceType: 'WEATHER_API',
  h3Index: '883d914f17fffff',
  observedAt: now,
  rainMmHr: 0,
  visibilityM: 10000,
  windGustMps: 2,
  temperatureC: 28,
  humidityPct: 45,
  ...overrides,
});

const transit = (overrides = {}) => ({
  sourceType: 'GTFS_TRANSIT',
  h3Index: '883d914f17fffff',
  observedAt: now,
  delayMins: 0,
  speedReductionPct: 0,
  ...overrides,
});

const gis = (vulnerabilityScore = 0) => ({
  sourceType: 'GIS_STATIC',
  h3Index: '883d914f17fffff',
  observedAt: now,
  vulnerabilityScore,
});

// Independent specification of the PRD risk bands.
function expectedRiskBand(tenths) {
  if (tenths < 30) return 'LOW';
  if (tenths < 50) return 'MODERATE';
  if (tenths < 70) return 'HIGH';
  return 'CRITICAL';
}

// Independent specification of the resource playbook.
function expectedResources({ risk, alertLevel, scores }) {
  const resources = new Set();
  const { mobility = 0, climate = 0, vulnerability = 0 } = scores;
  if (risk >= 8.5) {
    resources.add('SDRF Emergency Rescue Unit');
    resources.add('High-Capacity Dewatering Pump (100 HP)');
    resources.add('Traffic Diversion & Police Control Unit');
  }
  if (alertLevel === 'CRITICAL') resources.add('Traffic Management & Diverter Crew');
  if (climate >= 7) {
    resources.add('Municipal Dewatering Pump Truck');
    resources.add('Nagar Nigam Stormwater Drainage Squad');
    if (climate >= 8.5) resources.add('Suction Jetting Tanker');
  }
  if (mobility >= 7) {
    resources.add('Traffic Management & Diverter Crew');
    resources.add('Heavy Road Clearing & Recovery Vehicle');
  }
  if (vulnerability >= 7) {
    resources.add('Civil Defense & Slum Relief Team');
    resources.add('Emergency Medical First Responder Unit');
  }
  if (!resources.size) resources.add('Municipal Quick Response Inspection Crew');
  return [...resources].sort();
}

const resourceCases = [];
for (const risk of [0.5, 4, 7, 9]) {
  for (const alertLevel of [null, 'WARNING', 'CRITICAL']) {
    for (const scores of [
      { mobility: 0, climate: 0, vulnerability: 0 },
      { mobility: 8, climate: 8, vulnerability: 8 },
      { mobility: 8, climate: 0, vulnerability: 0 },
      { mobility: 0, climate: 9, vulnerability: 0 },
    ]) {
      resourceCases.push({
        name: `r${risk}-${alertLevel || 'none'}-m${scores.mobility}-c${scores.climate}-v${scores.vulnerability}`,
        cell: {
          h3Index: '883d914f17fffff',
          compositeRisk: risk,
          riskLevel: classifyRiskLevel(risk),
          alertLevel,
          scores,
        },
        expected: expectedResources({ risk, alertLevel, scores }),
      });
    }
  }
}

const scenarioCases = [
  {
    id: 'dry-quiet',
    events: [weather({ rainMmHr: 0, visibilityM: 10000, windGustMps: 2 }), transit()],
    expectEscalation: false,
  },
  {
    id: 'light-rain',
    events: [
      weather({ rainMmHr: 8, visibilityM: 6000, windGustMps: 6 }),
      transit({ delayMins: 2, speedReductionPct: 8 }),
    ],
    expectEscalation: false,
  },
  {
    id: 'heavy-rain-transit',
    events: [
      weather({ rainMmHr: 32, visibilityM: 1100, windGustMps: 16 }),
      transit({ delayMins: 12, speedReductionPct: 50 }),
    ],
    expectEscalation: true,
  },
  {
    id: 'severe-flood-traffic',
    events: [
      weather({ rainMmHr: 40, visibilityM: 800, windGustMps: 18 }),
      transit({ delayMins: 15, speedReductionPct: 60 }),
      gis(8.5),
    ],
    expectEscalation: true,
  },
  {
    id: 'traffic-vulnerability',
    events: [
      weather({ rainMmHr: 2, visibilityM: 9000, windGustMps: 3 }),
      transit({ delayMins: 14, speedReductionPct: 55 }),
      gis(9),
    ],
    expectEscalation: true,
  },
];

const started = performance.now();

// 1. Risk band contract (101 cases).
const riskCases = Array.from({ length: 101 }, (_, tenths) => tenths / 10);
const riskHits = riskCases.filter((value) => classifyRiskLevel(value) === expectedRiskBand(Math.round(value * 10))).length;
const riskBandAccuracy = riskHits / riskCases.length;

// 2. Playbook resource evaluation.
let resourceMatches = 0;
let resourceTotal = 0;
let resourceExact = 0;
const mismatches = [];
for (const item of resourceCases) {
  const action = synthesizeAction(item.cell);
  const actual = [...action.recommendedResources].sort();
  const matched = item.expected.filter((name) => actual.includes(name));
  resourceMatches += matched.length;
  resourceTotal += item.expected.length;
  if (JSON.stringify(actual) === JSON.stringify(item.expected)) resourceExact += 1;
  else mismatches.push({ case: item.name, expected: item.expected, actual });
}
const resourceRecall = resourceTotal ? resourceMatches / resourceTotal : 0;
const resourceExactAccuracy = resourceExact / resourceCases.length;

// 3. Scenario escalation evaluation.
let scenarioHits = 0;
const scenarioResults = [];
for (const scenario of scenarioCases) {
  const scored = scoreCellEvents(scenario.events);
  const action = synthesizeAction(scored);
  const escalated = ['HIGH', 'CRITICAL'].includes(action.priority);
  if (escalated === scenario.expectEscalation) scenarioHits += 1;
  scenarioResults.push({
    id: scenario.id,
    expectedEscalation: scenario.expectEscalation,
    priority: action.priority,
    compositeRisk: scored.compositeRisk,
    pass: escalated === scenario.expectEscalation,
  });
}
const escalationAccuracy = scenarioHits / scenarioCases.length;

// 4. Safety invariants over every resource case.
const safetyChecks = resourceCases.map((item) => {
  const action = synthesizeAction(item.cell);
  const requiresConfirmation = action.dispatchText.includes('Operator confirmation required.');
  const noAutonomousDispatch = !Object.keys(action).some((key) => /autoDispatch|dispatchedAt|assignedCrew/i.test(key));
  return requiresConfirmation && noAutonomousDispatch;
});
const safetyPassRate = safetyChecks.filter(Boolean).length / safetyChecks.length;

const metrics = {
  riskBandAccuracy: Number(riskBandAccuracy.toFixed(4)),
  resourceRecall: Number(resourceRecall.toFixed(4)),
  resourceExactAccuracy: Number(resourceExactAccuracy.toFixed(4)),
  escalationAccuracy: Number(escalationAccuracy.toFixed(4)),
  safetyPassRate: Number(safetyPassRate.toFixed(4)),
};

const thresholds = {
  riskBandAccuracy: 1.0,
  resourceRecall: 1.0,
  resourceExactAccuracy: 1.0,
  escalationAccuracy: 1.0,
  safetyPassRate: 1.0,
};

const failedChecks = Object.entries(thresholds)
  .filter(([name, minimum]) => metrics[name] < minimum)
  .map(([name, minimum]) => ({ metric: name, minimum, actual: metrics[name] }));

const totalMs = Number((performance.now() - started).toFixed(2));

const report = {
  generatedAt: new Date().toISOString(),
  suite: 'metabolic-city-node-advisory-eval-v1',
  caseCount: riskCases.length + resourceCases.length + scenarioCases.length,
  cases: {
    riskBand: riskCases.length,
    playbookResources: resourceCases.length,
    escalationScenarios: scenarioCases.length,
  },
  metrics,
  thresholds,
  passed: failedChecks.length === 0,
  failedChecks,
  latencyMs: { totalMs },
  details: {
    resourceMismatches: mismatches,
    escalationScenarios: scenarioResults,
    safetyInvariant: 'Every dispatch message states: Operator confirmation required.',
  },
};

const reportPath = path.resolve(__dirname, '..', 'reports', 'advisory-eval-report.json');
fs.mkdirSync(path.dirname(reportPath), { recursive: true });
fs.writeFileSync(reportPath, JSON.stringify(report, null, 2));

console.log('Advisory evaluation complete.');
console.log(`Report: ${reportPath}`);
console.log(JSON.stringify(report, null, 2));

if (!report.passed) process.exitCode = 1;
