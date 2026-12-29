import { adminCoreService } from './adminCoreService';
import { adminBillingService } from './adminBillingService';
import { adminSystemConfigService } from './adminSystemConfigService';

export type { SubscriberPageCursor, SubscriberPageInfo } from './adminServiceTypes';

export const adminService = {
  ...adminCoreService,
  ...adminBillingService,
  ...adminSystemConfigService,
};
