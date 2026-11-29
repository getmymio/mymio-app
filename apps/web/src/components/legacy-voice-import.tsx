'use client';

import {useEffect} from 'react';
import Link from './app-link';

export function LegacyVoiceImport(){
  useEffect(()=>{
    const url=new URL(window.location.href);
    url.pathname=url.pathname.replace(/\/import\/?$/,'/');
    url.searchParams.set('section','create');
    url.searchParams.set('source','media');
    window.location.replace(url.href);
  },[]);
  return <p role="status">Opening media import in Add a voice… <Link href="/voices/?section=create&source=media">Open Add a voice</Link></p>;
}
