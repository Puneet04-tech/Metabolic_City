import { render, screen, waitFor } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const apiRequest = vi.hoisted(() => vi.fn());

vi.mock('../../api.js', () => ({ apiRequest }));

import PendingApprovals from './PendingApprovals.jsx';

describe('PendingApprovals', () => {
  beforeEach(() => {
    apiRequest.mockReset();
  });

  it('shows pending approvals with severity and time left', async () => {
    apiRequest.mockResolvedValue({
      pending: [
        { id: 'approval-1', h3Index: '883d914f17fffff', severity: 'HIGH', minutesLeft: 15 },
      ],
      recent: [],
    });

    render(<PendingApprovals />);

    await waitFor(() => expect(screen.getByText('883d914f17fffff')).toBeTruthy());
    expect(screen.getByText('1')).toBeTruthy();
    expect(screen.getByText('HIGH · 15 min left')).toBeTruthy();
    expect(screen.getByText(/Open the link in the operator email/)).toBeTruthy();
  });

  it('shows an explicit empty message when nothing is waiting', async () => {
    apiRequest.mockResolvedValue({ pending: [], recent: [] });

    render(<PendingApprovals />);

    await waitFor(() => expect(screen.getByText('No approval email is waiting.')).toBeTruthy());
    expect(screen.getByText('0')).toBeTruthy();
  });

  it('shows an error without crashing the rest of the console', async () => {
    apiRequest.mockRejectedValue(new Error('Approval queue unavailable.'));

    render(<PendingApprovals />);

    await waitFor(() => expect(screen.getByText('Approval queue unavailable.')).toBeTruthy());
  });
});
