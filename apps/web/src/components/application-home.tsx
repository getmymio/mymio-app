'use client';
import { useEffect } from 'react';
import { application } from '@/lib/application';
import { Workspace } from './workspace';

export function ApplicationHome() {
  useEffect(() => {
    const url = new URL(window.location.href);
    if (application === 'studio' && (url.searchParams.has('voice') || url.searchParams.has('checkpoint'))) {
      window.location.replace(`/studio/editor/${url.search}`);
    }
  }, []);
  return <Workspace view="voices"/>;
}
