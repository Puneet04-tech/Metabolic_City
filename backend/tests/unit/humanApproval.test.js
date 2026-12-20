import { isOperatorApprovedIncident } from '../../src/routes/internal.js';

describe('human approval gate for field dispatch', () => {
  it('rejects a missing incident', () => {
    expect(isOperatorApprovedIncident(null)).toBe(false);
  });

  it('rejects an incident without an operator decision', () => {
    expect(isOperatorApprovedIncident({ status: 'APPROVED' })).toBe(false);
    expect(
      isOperatorApprovedIncident({
        status: 'APPROVED',
        operatorDecisionAt: new Date(),
      })
    ).toBe(false);
  });

  it('accepts an incident approved by an operator', () => {
    expect(
      isOperatorApprovedIncident({
        status: 'APPROVED',
        operatorId: 'operator-1',
        operatorDecisionAt: new Date(),
      })
    ).toBe(true);
  });
});
