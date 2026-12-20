'use client';

import {useEffect} from 'react';

export function openProducerAnchor(id: string) {
  const element = document.getElementById(id);
  if (!element) return;
  if (element instanceof HTMLDetailsElement) element.open = true;
  const heading = element.querySelector<HTMLElement>(':scope > summary') ?? element;
  if (heading.tabIndex < 0) heading.tabIndex = -1;
  heading.focus({preventScroll:true});
  element.scrollIntoView({block:'nearest'});
}

export function useProducerAnchor(id: string) {
  useEffect(() => {
    function open() {
      if (window.location.hash === `#${id}`) openProducerAnchor(id);
    }
    open();
    window.addEventListener('hashchange', open);
    return () => window.removeEventListener('hashchange', open);
  }, [id]);
}
