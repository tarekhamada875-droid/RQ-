import { createRef } from 'react';
import { act, render } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { RegistrationCard } from './RegistrationCard';

const captures = vi.hoisted(() => ({
  onKeyPress: null as ((key: string) => void) | null,
  onCheckIn: null as ((type: 'hourly' | 'overnight') => Promise<string | null>) | null
}));

vi.mock('./LicensePlateKeyboard', () => ({
  LicensePlateKeyboard: (props: { onKeyPress: (key: string) => void }) => {
    captures.onKeyPress = props.onKeyPress;
    return null;
  }
}));
vi.mock('./CheckInRateButtons', () => ({
  CheckInRateButtons: (props: { onCheckIn: (type: 'hourly' | 'overnight') => Promise<string | null> }) => {
    captures.onCheckIn = props.onCheckIn;
    return null;
  }
}));
vi.mock('./PlateDisplay', () => ({ PlateDisplay: () => null }));
vi.mock('./CheckoutReceipt', () => ({ CheckoutReceipt: () => null }));
vi.mock('./plateFlight', () => ({
  launchPlateFlight: vi.fn(() => null),
  sweepAllPlateFlights: vi.fn(),
  supportsPlateFlight: () => false,
  PLATE_FLIGHT_MS: 0
}));
vi.mock('../../offline/localVehicleService', () => ({
  notebookGetVehicleDoc: vi.fn(async () => null)
}));

describe('RegistrationCard submission cleanup', () => {
  it('allows another submission after the check-in rejects', async () => {
    const handleCheckIn = vi.fn()
      .mockRejectedValueOnce(new Error('check-in failed'))
      .mockResolvedValueOnce(null);
    render(<RegistrationCard
      isInputFocused={true}
      setIsInputFocused={vi.fn()}
      plateInputRef={createRef<HTMLInputElement>()}
      garage={{ id: 'garage-1', hourlyRate: 10, overnightRate: 20 } as any}
      handleCheckIn={handleCheckIn}
      onConfirmCheckOut={vi.fn()}
      onDeleteVehicle={vi.fn()}
      closeKeyboard={vi.fn()}
      inputRef={createRef<HTMLDivElement>()}
    />);

    act(() => {
      captures.onKeyPress?.('س');
      captures.onKeyPress?.('5');
    });
    await act(async () => {
      await expect(captures.onCheckIn!('hourly')).rejects.toThrow('check-in failed');
    });
    await act(async () => {
      await new Promise((resolve) => setTimeout(resolve, 350));
    });

    act(() => {
      captures.onKeyPress?.('س');
      captures.onKeyPress?.('5');
    });
    await act(async () => {
      await captures.onCheckIn!('hourly');
    });

    expect(handleCheckIn).toHaveBeenCalledTimes(2);
  });
});
