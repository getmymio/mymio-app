'use client';

import {useEffect,useState,type KeyboardEvent} from 'react';
import {Keyboard} from 'lucide-react';
import {ChatDialog} from './chat-dialog';
import './studio-editor-shortcuts.css';

const storageKey='mymio:studio-editor:shortcuts:v1';
const commands=[
  {id:'preview',label:'Play or pause',key:'Space'},
  {id:'markIn',label:'Mark in point',key:'I'},
  {id:'markOut',label:'Mark out point',key:'O'},
  {id:'add',label:'Add marked range',key:'A'},
  {id:'split',label:'Split at playhead',key:'Primary+K'},
  {id:'duplicate',label:'Duplicate cut',key:'D'},
  {id:'remove',label:'Remove cut',key:'Delete'},
  {id:'undo',label:'Undo',key:'Primary+Z'},
  {id:'redo',label:'Redo',key:'Primary+Shift+Z'},
] as const;

export type StudioShortcutId=typeof commands[number]['id'];
type Bindings=Record<StudioShortcutId,string|null>;
type EditorKey=KeyboardEvent<HTMLElement>;
export type StudioShortcutHandlers=Partial<Record<StudioShortcutId,(event:EditorKey)=>void|boolean>>;

const defaults=Object.fromEntries(commands.map(({id,key})=>[id,key])) as Bindings;
const modifiers=['Primary','Ctrl','Alt','Shift','Meta'];
const punctuation:Record<string,string>={' ':'Space','-':'Minus','=':'Equal','[':'BracketLeft',']':'BracketRight',',':'Comma','.':'Period',';':'Semicolon',"'":'Quote','/':'Slash','\\':'Backslash','`':'Backquote'};
const printable=Object.fromEntries(Object.entries(punctuation).map(([character,key])=>[key,character]));
const namedKeys=new Set(['Backspace','Delete','Insert','PageUp','PageDown','Enter',...Object.values(punctuation)]);
const browserReserved=new Set([
  'Alt+Space','Alt+Enter','Alt+D','Slash','Primary+Space','Primary+Shift+Space',
  ...['A','B','C','D','E','F','G','H','I','J','L','N','O','P','Q','R','S','T','U','V','W','X','Plus','Minus','Equal','0','1','2','3','4','5','6','7','8','9'].map(key=>`Primary+${key}`),
  ...['B','D','Delete','I','J','M','N','Q','R','T','W'].map(key=>`Primary+Shift+${key}`),
]);

function available(binding:string){
  return Boolean(binding)&&!browserReserved.has(binding)&&!binding.includes('Meta+')&&!binding.startsWith('Primary+Ctrl+');
}

function normalize(value:unknown){
  if(typeof value!=='string'||value.length>48)return '';
  const parts=value.split('+');
  const key=parts.pop()??'';
  if(!(/^[A-Z0-9]$/.test(key)||namedKeys.has(key))||parts.some(part=>!modifiers.includes(part))||new Set(parts).size!==parts.length)return '';
  const binding=[...modifiers.filter(part=>parts.includes(part)),key].join('+');
  return available(binding)?binding:'';
}

function readBindings(raw:string|null):Bindings{
  let saved:Record<string,unknown>={};
  try{
    const decoded:unknown=JSON.parse(raw??'null');
    if(decoded&&typeof decoded==='object'&&!Array.isArray(decoded))saved=decoded as Record<string,unknown>;
  }catch{}
  const next={...defaults};
  const assigned=new Set<string>();
  for(const {id,key} of commands){
    if(saved[id]===null){next[id]=null;continue;}
    const binding=normalize(saved[id])||key;
    next[id]=assigned.has(binding)?null:binding;
    if(next[id])assigned.add(binding);
  }
  return next;
}

function keyFromEvent(event:EditorKey,mac:boolean){
  if(event.nativeEvent.isComposing||event.getModifierState('AltGraph'))return '';
  const upper=event.key.toUpperCase();
  const key=punctuation[event.key]||(/^[A-Z0-9]$/.test(upper)?upper:namedKeys.has(event.key)?event.key:undefined);
  if(!key)return '';
  const parts=[];
  if(mac?event.metaKey:event.ctrlKey)parts.push('Primary');
  if(mac&&event.ctrlKey)parts.push('Ctrl');
  if(event.altKey)parts.push('Alt');
  if(event.shiftKey)parts.push('Shift');
  if(!mac&&event.metaKey)parts.push('Meta');
  return normalize([...parts,key].join('+'));
}

function shortcutLabel(binding:string|null,mac:boolean,aria=false){
  if(!binding)return '';
  return binding.split('+').map(part=>{
    if(part==='Primary')return mac?(aria?'Meta':'Cmd'):(aria?'Control':'Ctrl');
    if(part==='Ctrl'&&aria)return 'Control';
    return printable[part]&&(printable[part]!==' ')?printable[part]:part;
  }).join('+');
}

export function useStudioEditorShortcuts(){
  const [bindings,setBindings]=useState(defaults);
  const [mac,setMac]=useState(false);

  useEffect(()=>{
    setMac(/Mac|iPhone|iPad/.test(navigator.platform));
    try{setBindings(readBindings(localStorage.getItem(storageKey)));}catch{}
    const sync=(event:StorageEvent)=>{
      if(event.storageArea===localStorage&&(event.key===storageKey||event.key===null))setBindings(readBindings(event.newValue));
    };
    window.addEventListener('storage',sync);
    return()=>window.removeEventListener('storage',sync);
  },[]);

  function store(next:Bindings){
    setBindings(next);
    try{localStorage.setItem(storageKey,JSON.stringify(next));return true;}
    catch{return false;}
  }

  function handle(event:EditorKey,handlers:StudioShortcutHandlers){
    if(event.defaultPrevented||document.querySelector('dialog[open]'))return false;
    const target=event.target instanceof Element?event.target:null;
    if(target?.closest('input, textarea, select, video, audio, [contenteditable]:not([contenteditable="false"]), [role="textbox"], [role="menu"], [role="listbox"]'))return false;
    const binding=keyFromEvent(event,mac);
    if(!binding)return false;
    if((binding==='Space'||binding==='Enter')&&target?.closest('button, summary, a[href]')&&
      !(binding==='Space'&&target.closest('[data-studio-cut-key]')))return false;
    const command=commands.find(({id})=>bindings[id]===binding);
    const run=command&&handlers[command.id];
    if(!run||(!event.repeat&&run(event)===false))return false;
    event.preventDefault();
    return true;
  }

  return {bindings,store,handle,mac,label:(id:StudioShortcutId)=>shortcutLabel(bindings[id],mac),
    ariaShortcut:(id:StudioShortcutId)=>shortcutLabel(bindings[id],mac,true)||undefined};
}

export type StudioEditorShortcutsValue=ReturnType<typeof useStudioEditorShortcuts>;

export function StudioEditorShortcuts({value}:{value:StudioEditorShortcutsValue}){
  const [open,setOpen]=useState(false);
  const [recording,setRecording]=useState<StudioShortcutId|null>(null);
  const [feedback,setFeedback]=useState<{text:string;error?:boolean}|null>(null);

  function close(){setOpen(false);setRecording(null);setFeedback(null);}
  function capture(event:KeyboardEvent<HTMLButtonElement>,id:StudioShortcutId){
    if(recording!==id||event.repeat||event.key==='Tab'||event.nativeEvent.isComposing)return;
    if(event.key==='Escape'){
      event.preventDefault();event.stopPropagation();setRecording(null);setFeedback(null);return;
    }
    if(['Control','Shift','Alt','AltGraph','Meta'].includes(event.key))return;
    event.preventDefault();event.stopPropagation();
    const binding=keyFromEvent(event,value.mac);
    if(!binding){setFeedback({text:'This key is reserved for the browser or editor. Try another combination.',error:true});return;}
    const owner=commands.find(command=>command.id!==id&&value.bindings[command.id]===binding);
    if(owner){setFeedback({text:`${shortcutLabel(binding,value.mac)} is already assigned to ${owner.label.toLowerCase()}.`,error:true});return;}
    setRecording(null);
    const saved=value.store({...value.bindings,[id]:binding});
    setFeedback({text:saved?`${shortcutLabel(binding,value.mac)} saved.`:'Shortcut changed for this tab. Your browser blocked saving it.'});
  }

  return <>
    <button type="button" className="button sve-shortcuts-launch" aria-label="Keyboard shortcuts" title="Keyboard shortcuts" aria-haspopup="dialog" onClick={()=>setOpen(true)}><Keyboard size={16}/><span>Shortcuts</span></button>
    <ChatDialog id="studio-editor-shortcuts" title="Keyboard shortcuts" eyebrow="STUDIO" open={open} onClose={close}>
      <div className="sve-keymap">
        <p>Select a shortcut and press the new keys. Preferences are saved in this browser.</p>
        <ul className="sve-keymap-list" aria-label="Editing shortcuts">
          {commands.map(({id,label})=><li key={id}>
            <span>{label}</span>
            <button type="button" className="button sve-keymap-binding" aria-label={`Change shortcut for ${label.toLowerCase()}`}
              aria-pressed={recording===id} onClick={()=>{setRecording(id);setFeedback({text:`Press new keys for ${label.toLowerCase()}. Escape cancels.`});}}
              onKeyDown={event=>capture(event,id)} onBlur={()=>{if(recording===id){setRecording(null);setFeedback(null);}}}>
              {recording===id?'Press keys…':value.label(id)?<kbd>{value.label(id)}</kbd>:'Assign'}</button>
            <button type="button" className="sve-text-button" disabled={!value.bindings[id]} aria-label={`Clear shortcut for ${label.toLowerCase()}`}
              onClick={()=>{
                setRecording(null);
                const saved=value.store({...value.bindings,[id]:null});
                setFeedback({text:saved?'Shortcut cleared.':'Shortcut cleared for this tab. Your browser blocked saving it.'});
              }}>Clear</button>
          </li>)}
        </ul>
        <p className={feedback?.error?'sve-keymap-status is-error':'sve-keymap-status'} role="status">{feedback?.text}</p>
        <div className="sve-keymap-actions">
          <button type="button" className="button" onClick={()=>{
            setRecording(null);
            const saved=value.store(defaults);
            setFeedback({text:saved?'Default shortcuts restored.':'Defaults restored for this tab. Your browser blocked saving them.'});
          }}>Restore defaults</button>
          <button type="button" className="button primary" onClick={close}>Done</button>
        </div>
      </div>
    </ChatDialog>
  </>;
}
