import { useEffect, useState } from 'react';
import { subscribeNotebookChanged } from '../offline/notebookEvents';
import { localSubscriberService } from '../offline/subscriberService';
import type { Subscriber } from '../types';

export function useNotebookSubscribers(garageId: string | undefined, enabled = true) {
  const [subscribers, setSubscribers] = useState<Subscriber[]>([]);
  const [isInitialLoad, setIsInitialLoad] = useState(true);

  useEffect(() => {
    let active = true;
    if (!enabled || !garageId) {
      setSubscribers([]);
      setIsInitialLoad(false);
      return () => {
        active = false;
      };
    }

    setIsInitialLoad(true);
    const load = async () => {
      try {
        const next = await localSubscriberService.list(garageId);
        if (active) {
          setSubscribers(next);
          setIsInitialLoad(false);
        }
      } catch {
        if (active) setIsInitialLoad(false);
      }
    };

    void load();
    const unsubscribe = subscribeNotebookChanged(() => {
      void load();
    });
    return () => {
      active = false;
      unsubscribe();
    };
  }, [garageId, enabled]);

  return { subscribers, isInitialLoad };
}
