import { useMemo, useState } from 'react';
import { useNotebookSubscribers } from '../../../hooks/useNotebookSubscribers';
import { normalizeArabicSearch } from '../../../utils/plates';

export function useSubscriberList(garageId: string) {
  const { subscribers, isInitialLoad } = useNotebookSubscribers(garageId);
  const [searchQuery, setSearchQuery] = useState('');

  const filteredSubscribers = useMemo(() => {
    const query = normalizeArabicSearch(searchQuery);
    if (!query) return subscribers;

    return subscribers.filter((subscriber) => {
      const normalizedPlate = normalizeArabicSearch(subscriber.plateNumber);
      const normalizedName = normalizeArabicSearch(subscriber.ownerName);
      const normalizedPhone = normalizeArabicSearch(subscriber.phone);
      return normalizedPlate.includes(query) || normalizedName.includes(query) || normalizedPhone.includes(query);
    });
  }, [subscribers, searchQuery]);

  return {
    subscribers,
    filteredSubscribers,
    isInitialLoad,
    searchQuery,
    setSearchQuery,
  };
}
