import { useEffect, useState } from 'react';
import type { AddressBookView } from '@ignite/api';
import { apiClient } from '../../store/api/client';

// Every address field shows an address book picker. Without a shared cache,
// a step with several address arguments on several chains fires one
// getAddressBook request per field and never sees later edits. All pickers
// share one in-flight request and one cached result; `invalidateAddressBooks`
// (called after any book write) refetches and updates every mounted picker.
let cached: AddressBookView[] | undefined;
let inflight: Promise<AddressBookView[]> | undefined;
const listeners = new Set<(books: AddressBookView[]) => void>();

function fetchBooks(): Promise<AddressBookView[]> {
  inflight ??= apiClient
    .request('getAddressBook', {})
    .then((response) => {
      const books =
        'data' in response
          ? response.data.books.filter((book) => book.entries)
          : [];
      cached = books;
      listeners.forEach((listener) => listener(books));
      return books;
    })
    .catch(() => cached ?? [])
    .finally(() => {
      inflight = undefined;
    });
  return inflight;
}

export function invalidateAddressBooks(): Promise<AddressBookView[]> {
  cached = undefined;
  return fetchBooks();
}

export function useAddressBooks(): AddressBookView[] {
  const [books, setBooks] = useState<AddressBookView[]>(() => cached ?? []);
  useEffect(() => {
    listeners.add(setBooks);
    if (cached) setBooks(cached);
    else void fetchBooks();
    return () => {
      listeners.delete(setBooks);
    };
  }, []);
  return books;
}

// Test hook: reset module state between tests.
export function resetAddressBookCacheForTests(): void {
  cached = undefined;
  inflight = undefined;
  listeners.clear();
}
