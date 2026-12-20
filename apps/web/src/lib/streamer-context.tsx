'use client';

import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type Dispatch, type ReactNode, type SetStateAction } from 'react';
import { API, api, type Appearance, type Donation, type LiveSettings } from './api';
import { useAlertPlayer, useLiveEvents } from './live-player';
import { defaultAppearance, defaultLiveSettings } from './streamer-defaults';
import {overlayBlockDefaults} from './overlay-blocks';
import {headDefaults} from './overlay-options';
import {decodeStreamerDraft,encodeStreamerDraft,type StreamerDraft as Draft} from './streamer-draft';
import { useHeart } from '@/components/workspace';
import {appUrl} from './application';
import {useStreamerSource} from './streamer-source';

export type TestAlertDraft={user:string;amount:string;currency:string;text:string;voice:string;tier:string;open:boolean;sending:boolean;feedback:{kind:'sent'|'unconfirmed'|'rejected';message:string;submittedText:string;configuration?:string}|null};
type SetupAcknowledgements={visualOnly:boolean;filters:string|null;obs:string|null;test:string|null};
type VoiceReadinessNote={code:string;message:string};
type LiveVoiceReadiness={default_profile_id:string|null;profile_ids:string[];issues:VoiceReadinessNote[];warnings?:VoiceReadinessNote[]};
const freshSetup:SetupAcknowledgements={visualOnly:false,filters:null,obs:null,test:null};
const setupKey=`mymio:live:setup:v1:${API}`;
/** A local change marker, used only to invalidate the user's setup checklist. */
function setupMarker(value:unknown){const text=comparable(value);let hash=2166136261;for(let index=0;index<text.length;index++){hash=Math.imul(hash^text.charCodeAt(index),16777619);}return (hash>>>0).toString(36);}
type StreamerState = {
  appearance: Appearance; setAppearance: Dispatch<SetStateAction<Appearance>>;
  settings: LiveSettings; setSettings: Dispatch<SetStateAction<LiveSettings>>;
  savedAppearance: Appearance; savedSettings: LiveSettings;
  voiceReadiness:LiveVoiceReadiness|null; voiceCheckError:boolean; refreshVoiceReadiness:()=>void;
  player: ReturnType<typeof useAlertPlayer>; connected: boolean; history: Donation[];
  refreshHistory: () => Promise<void>; loaded: boolean; saving: boolean; dirty: boolean;
  designDirty: boolean; otherSettingsDirty: boolean;
  loadError: string | null; draftNotice: string | null; overlayRestartNeeded:boolean;
  reloadSettings: () => Promise<void>; discardDraft: () => void;
  obsSource:ReturnType<typeof useStreamerSource>;
  saveAll: () => Promise<boolean>;
  testDraft:TestAlertDraft;setTestDraft:Dispatch<SetStateAction<TestAlertDraft>>;
  setup:{ready:boolean;visualOnly:boolean;filtersReviewed:boolean;obsAdded:boolean;testChecked:boolean;testVersion:string;testForCurrentSettings:boolean;notice:string};
  acknowledgeSetup:(step:'visual'|'filters'|'obs'|'test',checked?:boolean)=>void;
};
const StreamerContext = createContext<StreamerState | null>(null);
const draftKey = `mymio:personal:streamer-draft:v1:${API}`;
const comparable = (value: unknown): string => {
  if (Array.isArray(value)) return `[${value.map(comparable).join(',')}]`;
  if (value && typeof value === 'object') return `{${Object.entries(value).sort(([a], [b]) => a.localeCompare(b)).map(([key, item]) => `${JSON.stringify(key)}:${comparable(item)}`).join(',')}}`;
  return JSON.stringify(value) ?? '';
};
function same(left:unknown,right:unknown):boolean {
  if(left===right)return true;
  if(Array.isArray(left)||Array.isArray(right))return Array.isArray(left)&&Array.isArray(right)
    &&left.length===right.length&&left.every((value,i)=>same(value,right[i]));
  if(!record(left)||!record(right))return false;
  const keys=Object.keys(left);
  return keys.length===Object.keys(right).length&&keys.every(key=>Object.prototype.hasOwnProperty.call(right,key)&&same(left[key],right[key]));
}
// GET /appearance returns the defaults for every field supported by the running Heart.
// Older versions accept unknown JSON properties and silently drop them on write.
const designOptions={...overlayBlockDefaults,...headDefaults,soundtrack:null,text_reveal_ms:350};
type DesignOption=keyof typeof designOptions;
const designKeys=Object.keys(designOptions) as DesignOption[];
const blockCapabilities={amount:'amount_style',event:'event_donation_text',initials:'initials_shape',
  channel:'channel_text',timestamp:'timestamp_format',progress:'progress_style'} as const;
const previousAnimations={
  enter_animation:['none','fade','slide','pop','slide-left','zoom','bounce','flip'],
  exit_animation:['none','fade','slide','slide-right','shrink','blur'],
  text_animation:['none','words','typewriter','fade','rise','bounce','blur'],
};
function needsNewerOverlay(design:Appearance,missing:DesignOption[]){
  if(!missing.length)return false;
  if(missing.some(key=>design[key]!==undefined&&!same(design[key],designOptions[key])))return true;
  if(design.block_order?.some(block=>Object.hasOwn(blockCapabilities,block)
    &&missing.includes(blockCapabilities[block as keyof typeof blockCapabilities])))return true;
  if(!missing.includes('text_reveal_ms'))return false;
  return (Object.keys(previousAnimations) as (keyof typeof previousAnimations)[]).some(key=>{
    const effect=design[key];return effect!==undefined&&!previousAnimations[key].includes(effect);
  });
}
const record = (value: unknown): value is Record<string, unknown> => Boolean(value) && typeof value === 'object' && !Array.isArray(value);
function validDraft(value: unknown): value is Draft {
  if (!record(value) || value.version !== 1 || typeof value.baseKnown !== 'boolean') return false;
  const validLook=(look:unknown)=>record(look)&&typeof look.avatar==='string'&&Number.isFinite(look.width)&&Array.isArray(look.custom_assets);
  return [value.appearance,value.baseAppearance].every(validLook)
    && [value.settings,value.baseSettings].every(rule=>record(rule)&&Array.isArray(rule.rules)&&Array.isArray(rule.patterns)
      && ['scrub','reject'].includes(String(rule.filter_mode))
      && (rule.appearances==null||Array.isArray(rule.appearances)&&rule.appearances.every(preset=>
        record(preset)&&typeof preset.id==='string'&&typeof preset.name==='string'&&record(preset.appearance))));
}
/** Rebase only fields edited locally; untouched fields always follow Heart. */
function rebase<T extends object>(draft: T, base: T, server: T, baseKnown: boolean): T {
  const result = { ...server } as Record<string, unknown>;
  for (const [key, value] of Object.entries(draft)) {
    const before = (base as Record<string, unknown>)[key];
    if (same(value, before)) continue;
    const incoming = (server as Record<string, unknown>)[key];
    if (key === 'appearances' && Array.isArray(value) && Array.isArray(before) && Array.isArray(incoming)) {
      const old = new Map(before.map(item => [item.id, item]));
      const local = new Map(value.map(item => [item.id, item]));
      const merged = incoming.filter(item => !old.has(item.id) || local.has(item.id)).map(item => {
        const change = local.get(item.id);
        const previous=old.get(item.id);
        if(!change||same(change,previous))return item;
        if(!previous)return change;
        return {...rebase(change,previous,item,true),appearance:rebase(change.appearance,previous.appearance,item.appearance,true)};
      });
      const ids = new Set(merged.map(item => item.id));
      result[key] = [...merged, ...value.filter(item => !ids.has(item.id)&&!same(item,old.get(item.id)))];
    } else if (!baseKnown && key !== 'custom_assets' && Array.isArray(value) && Array.isArray(incoming)) {
      // Before the saved baseline is known, edits can add entries but cannot
      // intentionally remove entries the user has never seen.
      result[key] = [...incoming, ...value.filter(item => !incoming.some(existing => same(existing, item)))];
    } else result[key] = value;
  }
  return result as T;
}
const mergeHistory = (current: Donation[], incoming: Donation[]) => {
  const merged = new Map([...current, ...incoming].map(item => [item.id, item]));
  return [...merged.values()].sort((a, b) => b.created_at.localeCompare(a.created_at)).slice(0, 500);
};

export function StreamerProvider({ children }: { children: ReactNode }) {
  const { health, profiles, references, checkpoints, notify } = useHeart();
  const [appearance, updateAppearance] = useState<Appearance>(defaultAppearance);
  const [settings, updateSettings] = useState<LiveSettings>(defaultLiveSettings);
  const [savedAppearance, setSavedAppearance] = useState<Appearance>(defaultAppearance);
  const [savedSettings, setSavedSettings] = useState<LiveSettings>(defaultLiveSettings);
  const [voiceReadiness,setVoiceReadiness]=useState<LiveVoiceReadiness|null>(null);
  const [voiceCheckError,setVoiceCheckError]=useState(false);
  const [voiceCheckVersion,setVoiceCheckVersion]=useState(0);
  const refreshVoiceReadiness=useCallback(()=>setVoiceCheckVersion(value=>value+1),[]);
  const [history, setHistory] = useState<Donation[]>([]);
  // Keep an unfinished test and its last receipt while the user checks another
  // Streamer section. This is page memory, separate from saved stream rules.
  const [testDraft,setTestDraft]=useState<TestAlertDraft>({user:'Milo',amount:'10',currency:'GBP',text:'Thanks for the stream. This is a test alert!',voice:'',tier:'',open:false,sending:false,feedback:null});
  const [setupAcknowledgements,setSetupAcknowledgements]=useState<SetupAcknowledgements>(freshSetup),[setupReady,setSetupReady]=useState(false),[setupNotice,setSetupNotice]=useState('');
  const [loaded, setLoaded] = useState(false), [saving, setSaving] = useState(false), [hydrated, setHydrated] = useState(false);
  const [missingOverlayFields,setMissingOverlayFields]=useState<DesignOption[]>([]);
  const [loadError, setLoadError] = useState<string | null>(null), [draftNotice, setDraftNotice] = useState<string | null>(null);
  const mounted = useRef(false), baseKnown = useRef(false), humanWrites = useRef(false), savingRef = useRef(false);
  const appearanceLatest = useRef(appearance), settingsLatest = useRef(settings);
  const savedAppearanceLatest = useRef(savedAppearance), savedSettingsLatest = useRef(savedSettings);
  const loadRequest = useRef<AbortController | null>(null);
  const player = useAlertPlayer('monitor');
  const applyAppearance = useCallback((next: Appearance) => { appearanceLatest.current = next; updateAppearance(next); }, []);
  const applySettings = useCallback((next: LiveSettings) => { settingsLatest.current = next; updateSettings(next); }, []);
  const rememberAppearance = useCallback((next: Appearance) => { savedAppearanceLatest.current = next; setSavedAppearance(next); }, []);
  const rememberSettings = useCallback((next: LiveSettings) => { savedSettingsLatest.current = next; setSavedSettings(next); }, []);
  const setAppearance = useCallback<Dispatch<SetStateAction<Appearance>>>(value => {
    const next = typeof value === 'function' ? value(appearanceLatest.current) : value;
    if (!same(next, appearanceLatest.current)) humanWrites.current = true;
    applyAppearance(next);
  }, [applyAppearance]);
  const setSettings = useCallback<Dispatch<SetStateAction<LiveSettings>>>(value => {
    const next = typeof value === 'function' ? value(settingsLatest.current) : value;
    if (!same(next, settingsLatest.current)) humanWrites.current = true;
    applySettings(next);
  }, [applySettings]);
  const connected = useLiveEvents({
    onDonation: donation => {
      player.showVisual(donation);
      const {id, user, text, amount, currency, profile_id, created_at, source, kind, is_test, status, appearance_id} = donation;
      setHistory(current => mergeHistory(current, [{id, user, text, amount, currency, profile_id, created_at, source, kind, is_test, status, appearance_id}]));
    },
    onAudio: player.enqueue, onError: player.fail,onQueueState:state=>{player.setAlertsMuted(state.muted);player.setPaused(state.paused);},
    onSkip:player.skipAlert,onDeliverySync:player.syncDelivery,
    onDefaultVoice: profileId => {
      const saved = {...savedSettingsLatest.current, default_profile_id: profileId};
      if (settingsLatest.current.default_profile_id === savedSettingsLatest.current.default_profile_id) {
        applySettings({...settingsLatest.current, default_profile_id: profileId});
      }
      rememberSettings(saved);
    },
    onAppearance: value => {
      const next = { ...defaultAppearance, ...value as Appearance };
      applyAppearance(rebase(appearanceLatest.current, savedAppearanceLatest.current, next, baseKnown.current));
      rememberAppearance(next);
    },
  },'monitor');
  const refreshHistory = useCallback(async () => {
    const incoming = await api<Donation[]>('/api/donations?view=summary');
    if (mounted.current) setHistory(current => mergeHistory(incoming, current));
  }, []);
  const online = Boolean(health);
  const obsSource = useStreamerSource(online);
  useEffect(()=>{
    setVoiceReadiness(null);setVoiceCheckError(false);
    if(!online||!loaded)return;
    let active=true;
    const controller=new AbortController();
    const timeout=setTimeout(()=>controller.abort(),8000);
    api<LiveVoiceReadiness>('/api/live/voice-readiness',{signal:controller.signal})
      .then(result=>{if(active)setVoiceReadiness(result);})
      .catch(()=>{if(active)setVoiceCheckError(true);})
      .finally(()=>clearTimeout(timeout));
    return ()=>{active=false;clearTimeout(timeout);controller.abort();};
  },[online,loaded,savedSettings,profiles,references,checkpoints,voiceCheckVersion]);
  useEffect(() => {
    mounted.current = true;
    try {
      const stored = sessionStorage.getItem(draftKey);
      if (stored) {
        const draft = decodeStreamerDraft(stored);
        if (validDraft(draft)) {
          applyAppearance({ ...defaultAppearance, ...draft.appearance }); applySettings({ ...defaultLiveSettings, ...draft.settings });
          rememberAppearance({ ...defaultAppearance, ...draft.baseAppearance }); rememberSettings({ ...defaultLiveSettings, ...draft.baseSettings });
          baseKnown.current = draft.baseKnown; humanWrites.current = true;
          setDraftNotice('Your unsaved Streamer draft was restored in this browser tab.');
        } else { sessionStorage.removeItem(draftKey); setDraftNotice('An unreadable Streamer draft was ignored. Your saved settings are safe in Heart.'); }
      }
    } catch (error) {
      if (error instanceof SyntaxError) {
        try { sessionStorage.removeItem(draftKey); } catch { /* Ignore an already unreadable draft. */ }
        setDraftNotice('An unreadable Streamer draft was ignored. Your saved settings are safe in Heart.');
      } else setDraftNotice('Browser draft storage is unavailable. Keep this page open until you save your changes.');
    }
    setHydrated(true);
    return () => { mounted.current = false; loadRequest.current?.abort(); };
  }, [applyAppearance, applySettings, rememberAppearance, rememberSettings]);
  const reloadSettings = useCallback(async () => {
    loadRequest.current?.abort();
    const controller = new AbortController(); loadRequest.current = controller;
    let timedOut = false;
    const timeout = setTimeout(() => { timedOut = true; controller.abort(); }, 8000);
    setLoaded(false);
    try {
      const [look, rules] = await Promise.all([
        api<Appearance>('/api/live/appearance', { signal: controller.signal }),
        api<LiveSettings>('/api/live/settings', { signal: controller.signal }),
      ]);
      if (controller.signal.aborted || !mounted.current || loadRequest.current !== controller) return;
      setMissingOverlayFields(designKeys.filter(key=>!Object.hasOwn(look,key)));
      const fullLook = { ...defaultAppearance, ...look }, fullRules = { ...defaultLiveSettings, ...rules };
      applyAppearance(rebase(appearanceLatest.current, savedAppearanceLatest.current, fullLook, baseKnown.current));
      applySettings(rebase(settingsLatest.current, savedSettingsLatest.current, fullRules, baseKnown.current));
      rememberAppearance(fullLook); rememberSettings(fullRules); baseKnown.current = true;
      setLoaded(true); setLoadError(null);
    } catch (error) {
      if (mounted.current && loadRequest.current === controller && (!controller.signal.aborted || timedOut)) {
        setLoadError(timedOut ? 'Loading Streamer settings timed out. Retry loading settings; your draft has been kept.' : error instanceof Error ? error.message : 'Saved Streamer settings could not load. Retry to reconnect your draft.');
      }
    } finally {
      clearTimeout(timeout);
      controller.abort(); // Stop a pending sibling request after any failure.
      if (loadRequest.current === controller) loadRequest.current = null;
    }
  }, [applyAppearance, applySettings, rememberAppearance, rememberSettings]);
  useEffect(() => {
    if (!hydrated || !online) { loadRequest.current?.abort(); setLoaded(false); return; }
    void reloadSettings(); void refreshHistory().catch(() => {});
    return () => loadRequest.current?.abort();
  }, [online, hydrated, refreshHistory, reloadSettings]);
  const {designDirty,otherSettingsDirty}=useMemo(()=>{
    const {appearances:presets,...other}=settings;
    const {appearances:savedPresets,...savedOther}=savedSettings;
    return {
      designDirty:!same(appearance,savedAppearance)||!same(presets,savedPresets),
      otherSettingsDirty:!same(other,savedOther),
    };
  },[appearance,savedAppearance,settings,savedSettings]);
  const dirty=designDirty||otherSettingsDirty;
  const overlayRestartNeeded=useMemo(()=>dirty&&missingOverlayFields.length>0&&(
    (!same(appearance,savedAppearance)&&needsNewerOverlay(appearance,missingOverlayFields))||
    (!same(settings,savedSettings)&&Boolean(settings.appearances?.some(p=>needsNewerOverlay(p.appearance,missingOverlayFields))))
  ),[dirty,missingOverlayFields,appearance,savedAppearance,settings,savedSettings]);
  const filterMarker=useMemo(()=>setupMarker({filtering:savedSettings.filtering_enabled,words:savedSettings.banned_words,patterns:savedSettings.patterns,mode:savedSettings.filter_mode,characters:savedSettings.special_characters,characterMode:savedSettings.special_char_mode}),[savedSettings]);
  const obsMarker=obsSource.ready?'source-'+setupMarker([appUrl('live','/overlay/'),obsSource.source?.source_token??null]):null;
  const savedDesignMarker=useMemo(()=>setupMarker([savedAppearance,savedSettings]),[savedAppearance,savedSettings]);
  const testMarker=obsMarker?obsMarker+'-'+savedDesignMarker:'';
  useEffect(()=>{
    const restore=()=>{try{const raw=localStorage.getItem(setupKey);if(!raw){setSetupAcknowledgements(freshSetup);return;}if(raw.length>1000)throw new Error('Invalid checklist');const value:unknown=JSON.parse(raw);if(!record(value)||value.version!==1||typeof value.visualOnly!=='boolean'||!['filters','obs','test'].every(key=>value[key]===null||typeof value[key]==='string'&&String(value[key]).length<30))throw new Error('Invalid checklist');setSetupAcknowledgements({visualOnly:value.visualOnly,filters:value.filters as string|null,obs:value.obs as string|null,test:value.test as string|null});}catch{setSetupAcknowledgements(freshSetup);setSetupNotice('Setup confirmations could not be restored. Saved stream settings are unchanged.');}};
    restore();setSetupReady(true);const changed=(event:StorageEvent)=>{if(event.key===setupKey||event.key===null)restore();};window.addEventListener('storage',changed);return()=>window.removeEventListener('storage',changed);
  },[]);
  useEffect(()=>{
    // Earlier checklists recorded the design alone. The original unpaired URL
    // can be migrated once Heart confirms it and the recorded design matches.
    const previous=setupAcknowledgements.obs;
    if(!loaded||!setupReady||!obsMarker||!previous||previous===obsMarker)return;
    const migrate=!previous.startsWith('source-')&&!obsSource.source?.enabled&&previous===setupMarker(savedAppearance);
    const next={...setupAcknowledgements,obs:migrate?obsMarker:null,test:migrate&&setupAcknowledgements.test===savedDesignMarker?testMarker:null};
    setSetupAcknowledgements(next);
    try{localStorage.setItem(setupKey,JSON.stringify({version:1,...next}));}catch{setSetupNotice('This checklist is kept for this page only.');}
  },[loaded,setupReady,obsMarker,obsSource.source?.enabled,setupAcknowledgements,savedAppearance,savedDesignMarker,testMarker]);
  const acknowledgeSetup=useCallback((step:'visual'|'filters'|'obs'|'test',checked=true)=>{
    if(!setupReady||!loaded||dirty||savingRef.current)return;
    if((step==='obs'||step==='test')&&!obsMarker)return;
    if(step==='test'&&checked&&(testDraft.feedback?.kind!=='sent'||testDraft.feedback.configuration!==testMarker||setupAcknowledgements.obs!==obsMarker))return;
    const next={...setupAcknowledgements};if(step==='visual')next.visualOnly=checked;else if(step==='filters')next.filters=checked?filterMarker:null;else if(step==='obs'){next.obs=checked?obsMarker:null;if(!checked)next.test=null;}else next.test=checked?testMarker:null;
    setSetupAcknowledgements(next);try{localStorage.setItem(setupKey,JSON.stringify({version:1,...next}));setSetupNotice('');}catch{setSetupNotice('This checklist is kept for this page only. Saved stream settings are unchanged.');}
  },[setupReady,loaded,dirty,testDraft.feedback,setupAcknowledgements,filterMarker,obsMarker,testMarker]);
  const obsAdded=Boolean(obsMarker&&setupAcknowledgements.obs===obsMarker);
  const setup={ready:setupReady&&loaded,visualOnly:setupAcknowledgements.visualOnly,filtersReviewed:setupAcknowledgements.filters===filterMarker,obsAdded,testChecked:obsAdded&&setupAcknowledgements.test===testMarker,testVersion:testMarker,testForCurrentSettings:Boolean(testMarker&&testDraft.feedback?.configuration===testMarker),notice:setupNotice};
  useEffect(() => {
    if (!hydrated) return;
    try {
      if (dirty && humanWrites.current) {
        const draft: Draft = { version: 1, appearance, settings, baseAppearance: savedAppearance, baseSettings: savedSettings, baseKnown: baseKnown.current };
        sessionStorage.setItem(draftKey, encodeStreamerDraft(draft));
      } else sessionStorage.removeItem(draftKey);
    } catch (error) {
      setDraftNotice(error instanceof DOMException && error.name === 'QuotaExceededError'
        ? 'This draft could not fit in browser storage. Keep this page open until you save; large custom images may need to be added again.'
        : 'Browser draft storage is unavailable. Keep this page open until you save your changes.');
    }
  }, [appearance, settings, savedAppearance, savedSettings, dirty, hydrated]);
  useEffect(() => {
    if (!dirty || !humanWrites.current) return;
    const warn = (event: BeforeUnloadEvent) => { event.preventDefault(); event.returnValue = ''; };
    window.addEventListener('beforeunload', warn);
    return () => window.removeEventListener('beforeunload', warn);
  }, [dirty]);
  const discardDraft = useCallback(() => {
    if (savingRef.current) return;
    humanWrites.current = false;
    applyAppearance(savedAppearanceLatest.current); applySettings(savedSettingsLatest.current); setDraftNotice(null);
    try { sessionStorage.removeItem(draftKey); } catch { /* Saved Heart state still restores the form. */ }
  }, [applyAppearance, applySettings]);
  const saveAll = useCallback(async () => {
    if (savingRef.current) return false;
    if (!loaded) { notify('Load your saved Streamer settings before saving. Your draft has been kept.', true); return false; }
    if (overlayRestartNeeded) { notify('Restart Mymio to publish this design. Your edits are still in this tab.',true);return false; }
    const look = appearanceLatest.current, rules = settingsLatest.current;
    const rulesChanged=!same(rules,savedSettingsLatest.current),lookChanged=!same(look,savedAppearanceLatest.current);
    if(!rulesChanged&&!lookChanged)return true;
    const profileIds = new Set(profiles.map(profile => profile.id)), presetIds = new Set((rules.appearances ?? []).map(preset => preset.id));
    let problem = rulesChanged && rules.default_profile_id && !profileIds.has(rules.default_profile_id) ? 'Choose an available default voice profile, or select visual alerts only.' : '';
    if (rulesChanged && !problem && rules.default_appearance_id && !presetIds.has(rules.default_appearance_id)) problem = 'Choose an available default overlay style, or select the current base style.';
    for (let index = 0; rulesChanged && !problem && index < rules.rules.length; index++) {
      const rule = rules.rules[index];
      if (!Number.isFinite(rule.min_amount)||rule.min_amount<0||rule.min_amount>1000000) problem = `Enter a valid minimum amount for rule ${index + 1}.`;
      else if (rule.display_seconds!=null&&(!Number.isFinite(rule.display_seconds)||rule.display_seconds<2||rule.display_seconds>120)) problem = `Display time for rule ${index + 1} must be between 2 and 120 seconds.`;
      else if (rule.cooldown_seconds!=null&&(!Number.isFinite(rule.cooldown_seconds)||rule.cooldown_seconds<0||rule.cooldown_seconds>60)) problem = `Gap after rule ${index + 1} must be between 0 and 60 seconds.`;
      else if (rule.profile_id && !profileIds.has(rule.profile_id)) problem = `Choose an available voice for rule ${index + 1}, or use the default voice.`;
      else if (rule.appearance_id && !presetIds.has(rule.appearance_id)) problem = `Choose an available overlay style for rule ${index + 1}, or select its default style.`;
    }
    if (problem) { notify(problem, true); return false; }
    savingRef.current = true; setSaving(true);
    let rulesSaved = false;
    try {
      if(rulesChanged){
        const savedRules = { ...defaultLiveSettings, ...await api<LiveSettings>('/api/live/settings', { method: 'PUT', body: JSON.stringify(rules) }) };
        rulesSaved = true;
        if (mounted.current) { rememberSettings(savedRules); applySettings(rebase(settingsLatest.current, rules, savedRules, true)); }
      }
      if(lookChanged){
        const savedLook = { ...defaultAppearance, ...await api<Appearance>('/api/live/appearance', { method: 'PUT', body: JSON.stringify(look) }) };
        if(mounted.current){rememberAppearance(savedLook); applyAppearance(rebase(appearanceLatest.current, look, savedLook, true));}
      }
      if (!mounted.current) return false;
      setDraftNotice(null);
      notify('Streamer changes saved. Your browser source is up to date.');
      return true;
    } catch (error) {
      if (mounted.current) {
        const reason = error instanceof Error ? error.message : 'Please try again.';
        notify(rulesSaved ? `Voice and moderation rules were saved, but the overlay design could not be saved. Retry to finish. Your design draft is kept. ${reason}` : reason, true);
      }
      return false;
    } finally { savingRef.current = false; if (mounted.current) setSaving(false); }
  }, [loaded, overlayRestartNeeded, profiles, notify, applyAppearance, applySettings, rememberAppearance, rememberSettings]);
  return <StreamerContext.Provider value={{ appearance, setAppearance, settings, setSettings, savedAppearance, savedSettings, voiceReadiness, voiceCheckError, refreshVoiceReadiness, player, connected, history, refreshHistory, loaded, saving, dirty, designDirty, otherSettingsDirty, loadError, draftNotice, overlayRestartNeeded, reloadSettings, discardDraft, saveAll,testDraft,setTestDraft,setup,acknowledgeSetup,obsSource }}>{children}</StreamerContext.Provider>;
}

export function useStreamer() {
  const value = useContext(StreamerContext);
  if (!value) throw new Error('Streamer controls must be inside StreamerProvider.');
  return value;
}
