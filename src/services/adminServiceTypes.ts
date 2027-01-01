export type SubscriberPageCursor = string | null;

export interface SubscriberPageInfo {
  lastDoc: SubscriberPageCursor | null;
  hasMore: boolean;
}
