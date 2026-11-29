'use client';
import {Search,X} from 'lucide-react';

export const librarySearchKey=(text:string)=>text.toLocaleLowerCase().normalize('NFKD').replace(/\p{M}/gu,'').replaceAll('ł','l').trim();

export function LibrarySearch({label,value,onChange,count,total,disabled=false}:{label:string;value:string;onChange:(value:string)=>void;count:number;total:number;disabled?:boolean}){
  return <div className="library-search"><label><Search size={16}/><span className="sr-only">{label}</span><input type="search" aria-label={label} placeholder={label} maxLength={150} value={value} disabled={disabled} onChange={event=>onChange(event.target.value)}/></label>{value&&<button type="button" className="icon-button" aria-label={`Clear ${label.toLowerCase()}`} disabled={disabled} onClick={()=>onChange('')}><X size={16}/></button>}<span role="status">{count} of {total}</span></div>;
}
