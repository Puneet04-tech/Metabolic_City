import { createScheduler, LEASE_KEY } from '../../src/services/backgroundScheduler.js';

function fakeLeaseModel() {
  let lease = null;
  return {
    get current() {
      return lease;
    },
    findOneAndUpdate(filter, update) {
      return {
        lean: async () => {
          const now = filter.$or[0].expiresAt.$lte;
          const holderId = update.$set.holderId;
          if (!lease || lease.expiresAt <= now || lease.holderId === holderId) {
            lease = {
              key: LEASE_KEY,
              holderId,
              expiresAt: update.$set.expiresAt,
            };
            return lease;
          }
          const error = new Error('duplicate lease key');
          error.code = 11000;
          throw error;
        },
      };
    },
    async updateOne(filter, update) {
      const now = filter.expiresAt.$gt;
      if (
        lease &&
        lease.key === filter.key &&
        lease.holderId === filter.holderId &&
        lease.expiresAt > now
      ) {
        lease.expiresAt = update.$set.expiresAt;
        return { matchedCount: 1, modifiedCount: 1 };
      }
      return { matchedCount: 0, modifiedCount: 0 };
    },
    async deleteOne(filter) {
      if (lease && lease.key === filter.key && lease.holderId === filter.holderId) {
        lease = null;
        return { deletedCount: 1 };
      }
      return { deletedCount: 0 };
    },
  };
}

function fakeJobs() {
  return {
    starts: 0,
    stops: 0,
    start() {
      this.starts += 1;
    },
    stop() {
      this.stops += 1;
    },
  };
}

const quietLogger = { log: () => {}, warn: () => {}, error: () => {} };

describe('background scheduler lease', () => {
  it('lets one instance run the jobs and keeps a second instance on standby', async () => {
    const leaseModel = fakeLeaseModel();
    const firstJobs = fakeJobs();
    const secondJobs = fakeJobs();
    const clock = { now: new Date('2026-12-20T10:00:00.000Z') };
    const common = { leaseModel, now: () => clock.now, ttlMs: () => 90000, logger: quietLogger };

    const first = createScheduler({ ...common, holderId: 'node-a', jobs: firstJobs });
    const second = createScheduler({ ...common, holderId: 'node-b', jobs: secondJobs });

    expect((await first.tick()).leader).toBe(true);
    expect(firstJobs.starts).toBe(1);

    expect((await second.tick()).leader).toBe(false);
    expect(secondJobs.starts).toBe(0);
    expect(leaseModel.current.holderId).toBe('node-a');
  });

  it('fails over after the lease expires and stops jobs on the old owner', async () => {
    const leaseModel = fakeLeaseModel();
    const firstJobs = fakeJobs();
    const secondJobs = fakeJobs();
    const clock = { now: new Date('2026-12-20T10:00:00.000Z') };
    const common = { leaseModel, now: () => clock.now, ttlMs: () => 90000, logger: quietLogger };

    const first = createScheduler({ ...common, holderId: 'node-a', jobs: firstJobs });
    const second = createScheduler({ ...common, holderId: 'node-b', jobs: secondJobs });

    await first.tick();
    clock.now = new Date('2026-12-20T10:00:30.000Z');
    expect((await first.tick()).leader).toBe(true);

    // Node A stops renewing. After the TTL node B can claim the lease.
    clock.now = new Date('2026-12-20T10:02:01.000Z');
    expect((await second.tick()).leader).toBe(true);
    expect(secondJobs.starts).toBe(1);

    // Node A wakes up, sees that it no longer owns the lease and stops its jobs.
    const oldOwner = await first.tick();
    expect(oldOwner.leader).toBe(false);
    expect(firstJobs.stops).toBe(1);
    expect(leaseModel.current.holderId).toBe('node-b');
  });

  it('releases the lease on shutdown without taking another owner out', async () => {
    const leaseModel = fakeLeaseModel();
    const clock = { now: new Date('2026-12-20T10:00:00.000Z') };
    const common = { leaseModel, now: () => clock.now, ttlMs: () => 90000, logger: quietLogger };

    const first = createScheduler({ ...common, holderId: 'node-a', jobs: fakeJobs() });
    const second = createScheduler({ ...common, holderId: 'node-b', jobs: fakeJobs() });

    await first.tick();
    await first.stop();
    expect(leaseModel.current).toBeNull();

    await second.tick();
    expect(leaseModel.current.holderId).toBe('node-b');

    await first.stop();
    expect(leaseModel.current.holderId).toBe('node-b');
  });
});
