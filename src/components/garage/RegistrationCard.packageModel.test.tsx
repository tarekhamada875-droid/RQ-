import { screen, waitFor } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { renderRegistrationCard, typePlateSa5 } from './RegistrationCard.testUtils';
import { createMemoryNotebookStorage } from '../../offline/memoryStorage';
import { setNotebookForTests } from '../../offline/notebookInstance';
import './RegistrationCard.flyToPlate.testUtils';

describe('package-model check-in buttons', () => {
  it('keeps the ساعة/مبيت buttons visible with no money context at all (the package model keeps none on the phone)', async () => {
    setNotebookForTests(createMemoryNotebookStorage());

    renderRegistrationCard({
      isInputFocused: true,
      garage: { id: 'garage-accessibility-test', hourlyRate: 10, overnightRate: 20 } as any,
    });
    typePlateSa5();

    await waitFor(() => expect(screen.getByRole('button', { name: /^ساعة/ })).toBeInTheDocument());
  });

  it.each([
    { hourlyRate: 10, overnightRate: 0, visible: /^ساعة/, hidden: /^مبيت/ },
    { hourlyRate: 0, overnightRate: 20, visible: /^مبيت/, hidden: /^ساعة/ },
    { hourlyRate: 10, overnightRate: 20, visible: /^ساعة/, hidden: null }
  ])('shows the check-in buttons for the entered rates', async ({ hourlyRate, overnightRate, visible, hidden }) => {
    renderRegistrationCard({
      isInputFocused: true,
      garage: { id: 'garage-accessibility-test', hourlyRate, overnightRate } as any,
    });
    typePlateSa5();

    await waitFor(() => expect(screen.getByRole('button', { name: visible })).toBeInTheDocument());
    if (hidden) expect(screen.queryByRole('button', { name: hidden })).not.toBeInTheDocument();
    if (hourlyRate > 0 && overnightRate > 0) {
      expect(screen.getByRole('button', { name: /^مبيت/ })).toBeInTheDocument();
    }
  });

  it('shows no zero-price check-in buttons when both rates are zero', async () => {
    renderRegistrationCard({
      isInputFocused: true,
      garage: { id: 'garage-accessibility-test', hourlyRate: 0, overnightRate: 0 } as any,
    });
    typePlateSa5();

    expect(await screen.findByText('لم تُحدّد تعريفة لهذا الجراج')).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^ساعة/ })).not.toBeInTheDocument();
    expect(screen.queryByRole('button', { name: /^مبيت/ })).not.toBeInTheDocument();
  });
});
