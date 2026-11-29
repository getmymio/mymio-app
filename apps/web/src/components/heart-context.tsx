'use client';
import {createContext,useContext} from 'react';
import type {Checkpoint,Reference,Profile,Health} from '@/lib/api';

type HeartContext={
  health:Health|null;checkpoints:Checkpoint[];references:Reference[];profiles:Profile[];
  refresh:()=>Promise<void>;notify:(message:string,error?:boolean)=>void;
  refreshing:boolean;resourceError:string|null;
};
export const Heart=createContext<HeartContext>({health:null,checkpoints:[],references:[],profiles:[],refresh:async()=>{},notify:()=>{},refreshing:false,resourceError:null});
export const useHeart=()=>useContext(Heart);
