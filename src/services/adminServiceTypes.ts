export type SubscriberPageCursor = string | null;

export interface SubscriberPageInfo {
  lastDoc: SubscriberPageCursor | null;
  hasMore: boolean;
}

export interface SubscriberPage {
  subscribers: import('../types').Subscriber[];
  lastDoc: SubscriberPageCursor | null;
  hasMore: boolean;
}
