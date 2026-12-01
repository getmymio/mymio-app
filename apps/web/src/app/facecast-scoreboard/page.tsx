import type {Metadata} from 'next';
import {FacecastScoreboardSource} from '@/components/facecast-scoreboard';

export const metadata:Metadata={title:'Facecast Scoreboard - Mymio',referrer:'no-referrer'};

export default function Page(){return <FacecastScoreboardSource/>;}
