'use client';

import { useRouter } from 'next/navigation';
import { useEffect, useState } from 'react';
import { getCurrentUser } from '@/lib/api';

/**
 * Checks whether a valid session already exists and redirects to /dashboard
 * before exposing login or registration forms.
 */
export function useRedirectIfAuthenticated(): boolean {
  const router = useRouter();
  const [checkingSession, setCheckingSession] = useState(true);

  useEffect(() => {
    let active = true;

    getCurrentUser()
      .then((user) => {
        if (!active) return;
        if (user) {
          router.replace('/dashboard');
          return;
        }
        setCheckingSession(false);
      })
      .catch(() => {
        if (active) {
          setCheckingSession(false);
        }
      });

    return () => {
      active = false;
    };
  }, [router]);

  return checkingSession;
}
