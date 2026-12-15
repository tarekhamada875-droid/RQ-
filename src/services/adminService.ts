import { adminCoreService } from './adminCoreService';
import { adminSubscriberService } from './adminSubscriberService';
import { adminBillingService } from './adminBillingService';
import { adminSystemConfigService } from './adminSystemConfigService';

export type { SubscriberPageCursor, SubscriberPageInfo } from './adminServiceTypes';

export const adminService = {
  ...adminCoreService,
  ...adminSubscriberService,
  ...adminBillingService,
  ...adminSystemConfigService,
};
