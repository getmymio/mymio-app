import type {Metadata} from 'next';
import {ChatOverlayDisplay} from '@/components/chat-overlay-display';

export const metadata:Metadata={title:'Chat Overlay - Mymio',referrer:'no-referrer'};

export default function Page(){return <ChatOverlayDisplay/>;}
