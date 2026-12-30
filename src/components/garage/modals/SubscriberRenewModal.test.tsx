import React from 'react';
import { render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Subscriber } from '../../../types';
import { SubscriberRenewModal } from './SubscriberRenewModal';

vi.mock('../../ui/ModalShell', () => ({
  ModalShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));

const subscriber = {
  id: 'subscriber-1',
  plateNumber: 'ABC 123',
  plateNumberRaw: 'ABC123',
  ownerName: 'Owner',
  phone: '01000000000',
  startDate: '2026-09-01',
  endDate: '2026-09-30',
  garageId: 'garage-1',
  createdAt: 1,
} as Subscriber;

beforeEach(() => {
  vi.useFakeTimers();
  vi.setSystemTime(new Date('2026-09-15T12:00:00Z'));
});

afterEach(() => {
  vi.useRealTimers();
});

describe('SubscriberRenewModal date previews', () => {
  it('shows the same Cairo calendar dates used by renewal confirmation', () => {
    render(
      <SubscriberRenewModal
        isOpen={true}
        subscriber={subscriber}
        onClose={vi.fn()}
        onConfirm={vi.fn()}
        isSubmitting={false}
      />,
    );

    expect(screen.getByText('2026-10-07')).toBeTruthy();
    expect(screen.getByText('2026-10-14')).toBeTruthy();
    expect(screen.getByText('2026-10-30')).toBeTruthy();
  });
});
