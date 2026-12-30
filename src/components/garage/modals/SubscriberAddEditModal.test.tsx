import React, { createRef } from 'react';
import { act, fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { SubscriberAddEditModal } from './SubscriberAddEditModal';
import { getCleanPlate } from '../../../utils/plates';

const captures = vi.hoisted(() => ({
  onKeyPress: null as ((key: string) => void) | null,
  phoneProps: null as any,
}));

vi.mock('../../ui/ModalShell', () => ({
  ModalShell: ({ children }: { children: React.ReactNode }) => <div>{children}</div>,
}));
vi.mock('../../ui/EgyptianPlate', () => ({
  EgyptianPlate: ({ plateNumber }: { plateNumber: string }) => <output data-testid="plate">{plateNumber}</output>,
}));
vi.mock('../LicensePlateKeyboard', () => ({
  LicensePlateKeyboard: ({ onKeyPress }: { onKeyPress: (key: string) => void }) => {
    captures.onKeyPress = onKeyPress;
    return null;
  },
}));
vi.mock('../../ui/FastInput', () => ({
  FastInput: (props: any) => {
    if (props.type === 'tel') captures.phoneProps = props;
    return null;
  },
}));

function Harness() {
  const [plateNumber, setPlateNumber] = React.useState('');
  const [phone, setPhone] = React.useState('');
  return (
    <>
      <output data-testid="phone">{phone}</output>
      <SubscriberAddEditModal
        isOpen={true}
        onClose={vi.fn()}
        editingSubscriber={null}
        plateNumber={plateNumber}
        setPlateNumber={setPlateNumber}
        ownerName="Owner"
        setOwnerName={vi.fn()}
        phone={phone}
        setPhone={setPhone}
        startDate="2026-12-01"
        endDate="2027-01-01"
        selectedDuration="1m"
        setSelectedDuration={vi.fn()}
        isPlateFocused={true}
        setIsPlateFocused={vi.fn()}
        handleVirtualKeyPress={(key) => setPlateNumber(getCleanPlate(plateNumber + key))}
        plateContainerRef={createRef<HTMLDivElement>()}
        keypadContainerRef={createRef<HTMLDivElement>()}
        isSubmitting={false}
        handleSubmit={vi.fn()}
        formatDisplayDate={(value) => value}
      />
    </>
  );
}

describe('SubscriberAddEditModal form correctness', () => {
  it('deletes the most recently typed character after the plate is reordered', () => {
    render(<Harness />);

    act(() => captures.onKeyPress?.('5'));
    act(() => captures.onKeyPress?.('س'));
    expect(screen.getByTestId('plate')).toHaveTextContent('س5');

    const deleteButton = screen.getByRole('button', { name: 'حذف آخر حرف' });
    fireEvent.click(deleteButton);
    expect(screen.getByTestId('plate')).toHaveTextContent('5');

    fireEvent.click(deleteButton);
    expect(screen.getByTestId('plate')).toHaveTextContent('');
  });

  it('preserves the plus sign while normalizing a phone number', () => {
    render(<Harness />);

    act(() => {
      captures.phoneProps.onLiveValue('+20 (100) 123-4567');
    });

    expect(screen.getByTestId('phone')).toHaveTextContent('+201001234567');
    expect(captures.phoneProps.mask('+20 (100) 123-4567')).toBe('+201001234567');
  });
});
