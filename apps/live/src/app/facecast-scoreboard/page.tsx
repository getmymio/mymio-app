import type {Metadata} from 'next';
import {FacecastScoreboardSource} from '@/components/facecast-scoreboard';

export const metadata:Metadata={title:'Facecast scoreboard · Yap! by Mymio',referrer:'no-referrer'};

export default function Page(){return <FacecastScoreboardSource/>;}
