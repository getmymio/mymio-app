'use client';

import {createContext,useContext} from 'react';
import type {TourContext} from '@/lib/tours/types';
import {TourLauncher} from './tour-launcher';

type WorkspaceGuideScope=Pick<TourContext,'view'|'voiceTab'>&{automatic:boolean};
export const WorkspaceGuideContext=createContext<WorkspaceGuideScope|null>(null);

export function DialogTourLauncher({dialogId}:{dialogId:string}){
  const workspace=useContext(WorkspaceGuideContext);
  if(!workspace||dialogId==='screen-walkthrough'||dialogId==='first-setup')return null;
  return <TourLauncher view={workspace.view} voiceTab={workspace.voiceTab} dialogId={dialogId} allowAutomatic={workspace.automatic}/>;
}
