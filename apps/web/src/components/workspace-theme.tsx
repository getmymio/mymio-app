'use client';
import {useEffect, useRef, useState, useSyncExternalStore} from 'react';
import {Check, Palette} from 'lucide-react';
import {schemeKey, schemes, type Scheme} from '@/lib/appearance';

const eventName = 'yap:scheme-change';

function setScheme(id: Scheme) {
  document.documentElement.dataset.yapTheme = id;
  try { localStorage.setItem(schemeKey, id); } catch { /* Keep using the in-memory choice. */ }
  window.dispatchEvent(new Event(eventName));
}

function subscribe(update: () => void) {
  function onStorage(event: StorageEvent) {
    if (event.key !== schemeKey && event.key !== null) return;
    document.documentElement.dataset.yapTheme = schemes.find(s => s.id === event.newValue)?.id ?? 'console';
    update();
  }
  window.addEventListener('storage', onStorage);
  window.addEventListener(eventName, update);
  return () => {
    window.removeEventListener('storage', onStorage);
    window.removeEventListener(eventName, update);
  };
}

function currentScheme() {
  return document.documentElement.dataset.yapTheme ?? 'console';
}

// Draw a fixed sequence of audio peaks so that each preview compares the same signal.
const peaks = Array.from({length:56}, (_, i) => {
  const envelope = .12 + .88 * Math.sin(Math.PI * i / 56) ** 2;
  const peak = Math.round(3 + 20 * envelope * Math.abs(Math.sin(i * .47) + .32 * Math.sin(i * 1.74)));
  return `M${6 + i * 4} ${32 - peak}v${peak * 2}`;
}).join('');

export function ThemeChoices({onPick}: {onPick?: () => void}) {
  const active = useSyncExternalStore(subscribe, currentScheme, () => 'console');
  return <div role="group" aria-label="Color scheme" className="theme-options">
    {schemes.map(({id,name,description}) =>
      <button type="button" key={id} data-option={id} aria-pressed={id === active}
        onClick={() => {setScheme(id); onPick?.();}}>
        <svg className="theme-sample" viewBox="0 0 232 64" aria-hidden="true" preserveAspectRatio="none">
          <path d={peaks} stroke="currentColor" strokeWidth="2.5" strokeLinecap="round"/>
        </svg>
        <span>{name}<small>{description}</small></span>
        {id === active && <Check size={18} aria-hidden="true"/>}
      </button>
    )}
  </div>;
}

export function ThemePicker() {
  const [open,setOpen] = useState(false);
  const trigger = useRef<HTMLButtonElement>(null);
  const wrapper = useRef<HTMLDivElement>(null);
  // Keep cross-tab updates active with the popover closed.
  const scheme = useSyncExternalStore(subscribe, currentScheme, () => 'console');
  useEffect(() => {
    if (!open) return;
    function dismiss(event: Event) {
      if (!wrapper.current?.contains(event.target as Node)) setOpen(false);
    }
    document.addEventListener('pointerdown',dismiss);
    document.addEventListener('focusin',dismiss);
    return () => {
      document.removeEventListener('pointerdown',dismiss);
      document.removeEventListener('focusin',dismiss);
    };
  },[open]);

  function close() {
    setOpen(false);
    trigger.current?.focus();
  }
  return <div className="theme-picker" ref={wrapper} onKeyDown={event=>{
    if (open && event.key === 'Escape') {event.stopPropagation(); event.preventDefault(); close();}
  }}>
    <button ref={trigger} type="button" className="icon-button" aria-expanded={open}
      aria-label="Change color scheme" title={`Color scheme · ${schemes.find(s=>s.id===scheme)?.name}`}
      onClick={()=>setOpen(!open)}><Palette size={17}/></button>
    {open && <div className="theme-popup"><strong>Color scheme</strong><ThemeChoices onPick={close}/></div>}
  </div>;
}
