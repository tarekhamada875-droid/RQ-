import { apiFetch } from '../api/apiClient';
import type { ErrorLike } from '../utils/errors';

export const adminCoreService = {
  updateAdminPin: async (newPin: string, currentPin?: string): Promise<void> => {
    try {
      await apiFetch('/api/admin/update-pin', {
        method: 'POST',
        body: { newPin, currentPin }
      });
    } catch (error: unknown) {
      console.error('[AdminService] updateAdminPin error:', error);
      if ((error as ErrorLike).message === 'PIN_ALREADY_TAKEN' || (error as ErrorLike).message === 'PIN_PREVIOUSLY_USED') {
        throw new Error('الرمز مستخدم بالفعل', { cause: error });
      }
      if ((error as ErrorLike).message === 'CURRENT_PIN_REQUIRED') {
        throw new Error('رمز الدخول الحالي مطلوب', { cause: error });
      }
      if ((error as ErrorLike).message === 'CURRENT_PIN_INCORRECT') {
        throw new Error('رمز الدخول الحالي غير صحيح', { cause: error });
      }
      throw error;
    }
  },
};
