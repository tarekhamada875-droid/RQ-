import { describe, test, expect, beforeEach, vi } from 'vitest';
import { authService, garageService } from '../services';

describe('Garage Creation PIN Availability & Validation', () => {
  beforeEach(() => {
    vi.restoreAllMocks();

    global.fetch = vi.fn(async (url: any, options: any) => {
      const urlStr = String(url);
      const body = JSON.parse(options?.body || '{}');

      if (urlStr.includes('/api/auth/check-pin-availability')) {
        // Mock existing PINs in the system
        if (body.pin === '88888') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              taken: true,
              role: 'مسؤول النظام (الآدمن الرئيسي)',
              name: 'الآدمن'
            })
          } as any;
        }

        if (body.pin === '11223') {
          return {
            ok: true,
            status: 200,
            json: async () => ({
              taken: true,
              role: 'صاحب جراج',
              name: 'جراج التحرير'
            })
          } as any;
        }

        // Newly generated unique PIN is available
        return {
          ok: true,
          status: 200,
          json: async () => ({
            taken: false
          })
        } as any;
      }

      if (urlStr.includes('/api/garages/create')) {
        if (body.pin === '88888' || body.pin === '11223') {
          return {
            ok: false,
            status: 409,
            json: async () => ({
              success: false,
              error: 'PIN_ALREADY_TAKEN',
              takenBy: { name: 'جراج التحرير', role: 'صاحب جراج' }
            })
          } as any;
        }

        // Phase 1.3 (owner connected-audit): the Worker is authoritative for
        // garage name/phone uniqueness and rejects with distinct codes. The
        // service must translate them into Arabic user-facing messages.
        if (body.name === 'جراج الاسم المكرر') {
          return {
            ok: false,
            status: 400,
            json: async () => ({ success: false, error: 'GARAGE_NAME_TAKEN' })
          } as any;
        }
        if (body.phone === '01077777777') {
          return {
            ok: false,
            status: 400,
            json: async () => ({ success: false, error: 'GARAGE_PHONE_TAKEN' })
          } as any;
        }

        return {
          ok: true,
          status: 200,
          json: async () => ({
            success: true,
            id: 'new_garage_789'
          })
        } as any;
      }

      return {
        ok: true,
        status: 200,
        json: async () => ({ success: true })
      } as any;
    });
  });

  test('allows newly generated unique PIN and confirms availability', async () => {
    const uniquePin = '59281';
    const check = await authService.isPinTaken(uniquePin);
    expect(check.taken).toBe(false);
  });

  test('detects already taken PIN correctly with role information', async () => {
    const adminPin = '88888';
    const checkAdmin = await authService.isPinTaken(adminPin);
    expect(checkAdmin.taken).toBe(true);
    expect(checkAdmin.role).toContain('الآدمن');

    const garagePin = '11223';
    const checkGarage = await authService.isPinTaken(garagePin);
    expect(checkGarage.taken).toBe(true);
    expect(checkGarage.name).toBe('جراج التحرير');
  });

  test('successfully creates garage when PIN is unique', async () => {
    const result = await garageService.createGarage({
      name: 'جراج النصر الجديد',
      phone: '01099999999',
      hourlyRate: 15,
      overnightRate: 50,
      pin: '59281',
      isTrial: true
    });

    expect(result.success).toBe(true);
    expect(result.id).toBe('new_garage_789');
  });

  test('rejects garage creation when PIN is already taken', async () => {
    const result = await garageService.createGarage({
      name: 'جراج مكرر',
      phone: '0108888888888',
      hourlyRate: 15,
      overnightRate: 50,
      pin: '11223',
      isTrial: true
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('رمز الدخول مستخدم بالفعل');
  });

  test('surfaces GARAGE_NAME_TAKEN as an Arabic duplicate-name message (Phase 1.3)', async () => {
    const result = await garageService.createGarage({
      name: 'جراج الاسم المكرر',
      phone: '01099999999',
      hourlyRate: 15,
      overnightRate: 50,
      pin: '59281',
      isTrial: true
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('اسم الجراج مستخدم بالفعل في جراج آخر');
  });

  test('surfaces GARAGE_PHONE_TAKEN as an Arabic duplicate-phone message (Phase 1.3)', async () => {
    const result = await garageService.createGarage({
      name: 'جراج فون مكرر',
      phone: '01077777777',
      hourlyRate: 15,
      overnightRate: 50,
      pin: '59281',
      isTrial: true
    });

    expect(result.success).toBe(false);
    expect(result.error).toBe('رقم الهاتف مستخدم بالفعل في حساب آخر');
  });
});
