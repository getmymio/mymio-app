'use client';
'use client';
import NextLink from 'next/link';
import type { ComponentProps } from 'react';
import { applicationLink } from '@/lib/application';

export default function AppLink(props: ComponentProps<typeof NextLink>) {
  const target = typeof props.href === 'string' ? applicationLink(props.href) : null;
  if (target?.external) {
    const { prefetch: _prefetch, replace: _replace, scroll: _scroll, ...rest } = props;
    return <a {...rest} href={target.href}/>;
  }
  return <NextLink {...props} href={target?.href ?? props.href} onClick={event=>{
    const destination=event.currentTarget.href;
    props.onClick?.(event);
    if(event.defaultPrevented||event.button!==0||event.ctrlKey||event.metaKey||event.shiftKey||event.altKey||
       props.onNavigate||props.scroll===false||props.download||props.target&&props.target!=='_self')return;
    const current=new URL(window.location.href),next=new URL(destination);
    if(!next.hash||current.origin!==next.origin||current.pathname!==next.pathname||current.search!==next.search)return;
    // Native fragment navigation also notifies tabbed screens that reveal hidden targets.
    event.preventDefault();
    if(current.hash===next.hash)window.dispatchEvent(new HashChangeEvent('hashchange',{oldURL:current.href,newURL:next.href}));
    else if(props.replace)window.location.replace(next.href);
    else window.location.hash=next.hash;
    requestAnimationFrame(()=>requestAnimationFrame(()=>{
      let id:string;try{id=decodeURIComponent(next.hash.slice(1));}catch{return;}
      document.getElementById(id)?.scrollIntoView({block:'start'});
    }));
  }}/>;
}
