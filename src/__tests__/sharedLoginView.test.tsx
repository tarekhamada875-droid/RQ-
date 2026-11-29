import { fireEvent, render, screen } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';
import { LoginView } from '../components/auth/LoginView';

describe('single shared PIN login screen', () => {
  it('uses the same PIN form without a separate delegate-login button', () => {
    const handleGarageLogin = vi.fn().mockResolvedValue(undefined);

    render(
      <LoginView
        loginPhone="2468"
        setLoginPhone={vi.fn()}
        handleGarageLogin={handleGarageLogin}
        isLoading={false}
        closeKeyboard={vi.fn()}
      />
    );

    expect(screen.getByRole('button', { name: /تسجيل الدخول/ })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'دخول المندوب' })).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: /تسجيل الدخول/ }));
    expect(handleGarageLogin).toHaveBeenCalledOnce();
  });
});
