import { ValidationError } from '../validation';

/**
 * Domain Error Status Code Resolver
 */
export function mapDomainErrorToStatus(err: any): { statusCode: number; code: string; message: string } {
  if (err instanceof ValidationError) {
    return { statusCode: err.statusCode, code: err.code, message: err.message };
  }

  const errMsg = String(err?.message || err || '');

  if (errMsg.includes('GARAGE_NOT_PREPAID')) {
    return { statusCode: 409, code: 'GARAGE_NOT_PREPAID', message: errMsg };
  }

  // Phase 1.3 (owner connected-audit): garage identity uniqueness. The raw
  // code is returned as `message` so the client service maps it to an
  // Arabic user-facing string (same contract as PIN_ALREADY_TAKEN).
  if (errMsg.includes('GARAGE_NAME_TAKEN')) {
    return { statusCode: 400, code: 'GARAGE_NAME_TAKEN', message: 'GARAGE_NAME_TAKEN' };
  }
  if (errMsg.includes('GARAGE_PHONE_TAKEN')) {
    return { statusCode: 400, code: 'GARAGE_PHONE_TAKEN', message: 'GARAGE_PHONE_TAKEN' };
  }
  if (errMsg.includes('PAYMENT_CONFIRMATION_REQUIRED') || errMsg.includes('CREDIT_AMOUNT_REQUIRED') || errMsg.includes('INVALID_CREDIT_AMOUNT') || errMsg.includes('PAYMENT_AMOUNT_MUST_MATCH_CREDITS') || errMsg.includes('INVALID_CREDIT_RATE_CONFIG') || errMsg.includes('CREDIT_AMOUNT_BELOW_MINIMUM')) {
    return { statusCode: 400, code: 'INVALID_CREDIT_GRANT', message: errMsg };
  }

  if (errMsg.includes('GARAGE_NOT_FOUND')) {
    return { statusCode: 404, code: 'NOT_FOUND', message: 'الجراج غير موجود' };
  }
  if (errMsg.includes('VEHICLE_NOT_FOUND')) {
    return { statusCode: 404, code: 'NOT_FOUND', message: 'السيارة غير موجودة بالداخل' };
  }
  if (errMsg.includes('SUBSCRIBER_NOT_FOUND')) {
    return { statusCode: 404, code: 'NOT_FOUND', message: 'المشترك غير موجود' };
  }

  if (errMsg.includes('VEHICLE_ALREADY_INSIDE')) {
    return { statusCode: 409, code: 'CONFLICT', message: 'هذه السيارة موجودة بالفعل بالداخل' };
  }
  if (errMsg.includes('VEHICLE_ALREADY_OUTSIDE')) {
    return { statusCode: 409, code: 'CONFLICT', message: 'تم تسجيل خروج هذه السيارة بالفعل' };
  }
  if (errMsg.includes('SUBSCRIPTION_EXPIRED')) {
    return { statusCode: 409, code: 'CONFLICT', message: 'انتهت صلاحية باقة الجراج، يرجى تجديد الاشتراك' };
  }
  if (errMsg.includes('GARAGE_CHECK_IN_LOCKED')) {
    return { statusCode: 409, code: 'CONFLICT', message: 'تسجيل الدخول معطل حالياً لهذا الجراج' };
  }
  if (errMsg.includes('MONTHLY_SUBSCRIBER_NOT_CHECKED_IN')) {
    return { statusCode: 409, code: 'CONFLICT', message: 'هذه السيارة مسجلة كمشترك شهري' };
  }
  if (errMsg.includes('INSUFFICIENT_ELIGIBLE_CREDITS') || errMsg.includes('INSUFFICIENT_PAID_CREDITS') || errMsg.includes('INSUFFICIENT_CREDITS')) {
    return { statusCode: 409, code: 'INSUFFICIENT_CREDITS', message: 'رصيد غير كافٍ لإتمام هذه العملية' };
  }
  if (errMsg.includes('GARAGE_DELETION_IN_PROGRESS')) {
    return { statusCode: 409, code: 'CONFLICT', message: 'جاري حذف بيانات الجراج، العمليات متوقفة' };
  }
  if (errMsg.includes('REQUEST_ALREADY_PROCESSED') || errMsg.includes('IDEMPOTENCY_KEY_REUSE')) {
    return { statusCode: 409, code: 'CONFLICT', message: 'تمت معالجة هذا الطلب بالفعل' };
  }
  if (errMsg.includes('INSUFFICIENT_BALANCE')) {
    return { statusCode: 409, code: 'CONFLICT', message: 'رصيد الجراج غير كافٍ لإتمام العملية' };
  }
  // PR M10 (unified PIN-conflict contract): both PIN conflict events map to
  // 409 with the machine code as `message` (never Arabic text in the error
  // field). Routes handle these explicitly; this is the defense-in-depth
  // fallback for any throw path that still reaches here.
  if (errMsg.includes('PIN_ALREADY_TAKEN')) {
    return { statusCode: 409, code: 'PIN_ALREADY_TAKEN', message: 'PIN_ALREADY_TAKEN' };
  }
  if (errMsg.includes('PIN_PREVIOUSLY_USED')) {
    return { statusCode: 409, code: 'PIN_PREVIOUSLY_USED', message: 'PIN_PREVIOUSLY_USED' };
  }
  if (errMsg.includes('SUBSCRIBER_ALREADY_EXISTS')) {
    return { statusCode: 409, code: 'CONFLICT', message: 'هذا المشترك مسجل بالفعل' };
  }
  if (errMsg.includes('SUBSCRIBER_PLATE_IMMUTABLE')) {
    return { statusCode: 409, code: 'CONFLICT', message: 'لا يمكن تعديل رقم لوحة المشترك بعد إنشائه' };
  }
  if (errMsg.includes('SUBSCRIBER_DATES_IMMUTABLE')) {
    return { statusCode: 409, code: 'CONFLICT', message: 'لا يمكن تعديل تواريخ الاشتراك من هنا — استخدم زر التجديد لتغيير تاريخ الانتهاء' };
  }
  if (errMsg.includes('INVALID_MONEY_AMOUNT')) {
    return { statusCode: 422, code: 'INVALID_MONEY_AMOUNT', message: 'قيمة مالية غير صالحة' };
  }

  if (
    errMsg.includes('FORBIDDEN') ||
    errMsg.includes('GARAGE_SCOPE_MISMATCH') ||
    errMsg.includes('ADMIN_ONLY')
  ) {
    return { statusCode: 403, code: 'FORBIDDEN', message: 'غير مصرح لك بإجراء هذه العملية' };
  }

  if (errMsg.includes('UNAUTHORIZED')) {
    return { statusCode: 401, code: 'UNAUTHORIZED', message: 'انتهت الجلسة، يرجى تسجيل الدخول مجدداً' };
  }

  return { statusCode: 500, code: 'INTERNAL_ERROR', message: 'حدث خطأ غير متوقع في الخادم' };
}
