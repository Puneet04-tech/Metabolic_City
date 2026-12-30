/**
 * Internal agent-action route unit tests.
 * Tests crewId validation added to handleDispatch without MongoDB by mocking.
 */

import { jest } from '@jest/globals';
import mongoose from 'mongoose';

// Ensure proper mocking of models that have named exports
jest.unstable_mockModule('../../src/models/User.js', () => ({
  User: {
    findById: jest.fn(),
    findOne: jest.fn(),
  },
}));

jest.unstable_mockModule('../../src/models/SpatialCell.js', () => ({
  SpatialCell: {
    findOne: jest.fn(),
  },
}));

jest.unstable_mockModule('../../src/models/Incident.js', () => ({
  Incident: {
    findOne: jest.fn(),
    findByIdAndUpdate: jest.fn(),
  },
}));

jest.unstable_mockModule('../../src/services/cityConfig.js', () => ({
  getCityCodeVariants: jest.fn(() => []),
  isSameCity: jest.fn(() => true),
}));

jest.unstable_mockModule('../../src/services/sms.js', () => ({ sendSms: jest.fn() }));
jest.unstable_mockModule('../../src/services/email.js', () => ({ sendEmail: jest.fn() }));
jest.unstable_mockModule('../../src/models/AuditLog.js', () => ({
  AuditLog: { create: jest.fn() },
}));
jest.unstable_mockModule('../../src/engine/stream.js', () => ({
  broadcastIncident: jest.fn(),
}));

const { handleDispatch } = await import('../../src/routes/internal.js');
const { SpatialCell } = await import('../../src/models/SpatialCell.js');
const { Incident } = await import('../../src/models/Incident.js');
const { User } = await import('../../src/models/User.js');

describe('handleDispatch crewId validation', () => {
  const baseBody = {
    h3Index: '883d914f17fffff',
    crewId: 'invalid-crew-id',
    message: 'Test dispatch',
    runId: 'run-1',
  };

  beforeEach(() => {
    jest.clearAllMocks();
  });

  it('returns 422 when crewId is provided but not a valid ObjectId', async () => {
    // SpatialCell is required by handleDispatch before crewId validation
    SpatialCell.findOne.mockReturnValue({ lean: () => Promise.resolve({ h3Index: '883d914f17fffff' }) });
    Incident.findOne.mockReturnValue({
      sort: () => ({ lean: () => Promise.resolve({ _id: 'inc1', status: 'APPROVED', operatorId: 'op1', operatorDecisionAt: new Date() }) })
    });

    await expect(handleDispatch(baseBody)).rejects.toMatchObject({
      message: 'Invalid crewId format.',
      status: 422,
    });
  });

  it('accepts a valid ObjectId crewId', async () => {
    const validId = new mongoose.Types.ObjectId().toString();
    const body = { ...baseBody, crewId: validId };

    SpatialCell.findOne.mockReturnValue({ lean: () => Promise.resolve({ h3Index: '883d914f17fffff' }) });
    Incident.findOne.mockReturnValue({
      sort: () => ({ lean: () => Promise.resolve({ _id: 'inc1', status: 'APPROVED', operatorId: 'op1', operatorDecisionAt: new Date() }) })
    });
    // User lookup should resolve or return null
    User.findById.mockResolvedValue(null);
    User.findOne.mockResolvedValue(null);

    await expect(handleDispatch(body)).rejects.toMatchObject({
      message: 'No active field crew available for dispatch.',
      status: 409,
    });
  });

  it('still requires h3Index', async () => {
    await expect(handleDispatch({ crewId: new mongoose.Types.ObjectId().toString() }))
      .rejects.toMatchObject({
        message: 'h3Index is required.',
        status: 422,
      });
  });
});
