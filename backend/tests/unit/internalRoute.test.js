/**
 * Internal agent-action route unit tests.
 * Tests crewId validation added to handleDispatch without MongoDB by mocking.
 */

import { jest } from '@jest/globals';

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
    findOneAndUpdate: jest.fn(),
  },
}));

jest.unstable_mockModule('../../src/services/cityConfig.js', () => ({
  getCityCodeVariants: jest.fn(() => []),
  isSameCity: jest.fn(() => true),
}));

jest.unstable_mockModule('../../src/services/sms.js', () => ({
  sendSms: jest.fn(),
}));

jest.unstable_mockModule('../../src/services/email.js', () => ({
  sendEmail: jest.fn(),
}));

jest.unstable_mockModule('../../src/models/AuditLog.js', () => ({
  AuditLog: { create: jest.fn() },
}));

jest.unstable_mockModule('../../src/engine/stream.js', () => ({
  broadcastIncident: jest.fn(),
}));

const { handleDispatch } = await import('../../src/routes/internal.js');
import mongoose from 'mongoose';

describe('handleDispatch crewId validation', () => {
  const baseBody = {
    h3Index: '883d914f17fffff',
    crewId: 'invalid-crew-id',
    message: 'Test dispatch',
    runId: 'run-1',
  };

  it('returns 422 when crewId is provided but not a valid ObjectId', async () => {
    await expect(handleDispatch(baseBody)).rejects.toMatchObject({
      message: 'Invalid crewId format.',
      status: 422,
    });
  });

  it('accepts a valid ObjectId crewId', async () => {
    const validId = new mongoose.Types.ObjectId().toString();
    const body = { ...baseBody, crewId: validId };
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
