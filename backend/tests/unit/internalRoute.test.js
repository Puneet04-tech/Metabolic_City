/**
 * Internal agent-action route unit tests.
 * Tests crewId validation added to handleDispatch without MongoDB by mocking.
 */

jest.mock('../../src/models/User.js', () => ({
  findById: jest.fn(),
  findOne: jest.fn(),
}));

jest.mock('../../src/models/SpatialCell.js', () => ({
  findOne: jest.fn(),
}));

jest.mock('../../src/models/Incident.js', () => ({
  findOne: jest.fn(),
  findOneAndUpdate: jest.fn(),
}));

jest.mock('../../src/services/cityConfig.js', () => ({
  getCityCodeVariants: jest.fn(() => []),
  isSameCity: jest.fn(() => true),
}));

jest.mock('../../src/services/sms.js', () => ({ sendSms: jest.fn() }));
jest.mock('../../src/services/email.js', () => ({ sendEmail: jest.fn() }));
jest.mock('../../src/models/AuditLog.js', () => ({ create: jest.fn() }));
jest.mock('../../src/engine/stream.js', () => ({ broadcastIncident: jest.fn() }));

import { handleDispatch } from '../../src/routes/internal.js';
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
    // findById will return null (no crew), so it falls to default lookup which returns null
    // then throws 409 No active field crew. That's expected — we just want to
    // confirm it doesn't throw 422 for invalid format anymore.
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
