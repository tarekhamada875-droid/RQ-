import { Hono } from 'hono';
import { describe, expect, it, vi } from 'vitest';
import { ValidationError } from '../validation';
import { withErrorHandler } from './combinators';

describe('withErrorHandler response contract', () => {
  it('preserves validation error code and status in the JSON body', async () => {
    vi.spyOn(console, 'error').mockImplementation(() => {});
    const app = new Hono();
    app.get('/synthetic', withErrorHandler(async () => {
      throw new ValidationError('Invalid synthetic value', 'INVALID_SYNTHETIC', 422);
    }, 'Synthetic') as any);

    const response = await app.request('/synthetic');

    expect(response.status).toBe(422);
    await expect(response.json()).resolves.toEqual({
      success: false,
      error: 'Invalid synthetic value',
      code: 'INVALID_SYNTHETIC',
      statusCode: 422,
    });
  });
});
