import type {Metadata} from 'next';
import {StreamWidgetDisplay} from '@/components/stream-widget-display';

export const metadata:Metadata={title:'Stream Widget - Mymio Live',referrer:'no-referrer'};

export default function Page(){return <StreamWidgetDisplay/>;}
