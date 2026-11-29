import type {Metadata} from 'next';
import {StreamCounterOverlay} from '@/components/stream-counter-overlay';

export const metadata:Metadata={title:'Counter Overlay - Mymio',referrer:'no-referrer'};

export default function Page(){return <StreamCounterOverlay/>;}
