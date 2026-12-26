import type {Metadata} from 'next';
import {ProductionOutputHandoff} from '@/components/production-output-handoff';

export const metadata:Metadata={title:'Stream output · Yap! by Mymio',referrer:'no-referrer'};

export default function Page(){return <ProductionOutputHandoff widget="countdown"/>;}
