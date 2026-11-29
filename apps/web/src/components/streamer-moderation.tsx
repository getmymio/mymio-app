'use client';

import { useEffect, useState } from 'react';
import Link from '@/components/app-link';
import { Check, FlaskConical, LoaderCircle, ShieldCheck, ShieldX, TextCursorInput } from 'lucide-react';
import { api } from '@/lib/api';
import { useStreamer } from '@/lib/streamer-context';
import { useHeart } from './workspace';
import {AdvancedViewNotice} from './interface-mode';

type Preview = { text: string; changed: boolean; blocked: boolean; message: string };
const lines = (text: string) => [...new Set(text.split(/\r?\n/u).map(line => line.trim()).filter(Boolean))];
const same = (left: string[], right: string[]) => JSON.stringify(left) === JSON.stringify(right);

export function StreamerModeration() {
  const { settings, setSettings, loaded, dirty, saving, setup, acknowledgeSetup } = useStreamer();
  const { health } = useHeart();
  const [words, setWords] = useState((settings.banned_words ?? []).join('\n'));
  const [patterns, setPatterns] = useState(settings.patterns.join('\n'));
  const [sample, setSample] = useState('Hello everyone! Thanks for a lovely stream. ♥');
  const [preview, setPreview] = useState<Preview | null>(null);
  const [checking, setChecking] = useState(false), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  useEffect(() => { if (!same(lines(words), settings.banned_words ?? [])) setWords((settings.banned_words ?? []).join('\n')); }, [settings.banned_words]);
  useEffect(() => { if (!same(lines(patterns), settings.patterns)) setPatterns(settings.patterns.join('\n')); }, [settings.patterns]);
  useEffect(() => {
    setPreview(null); setError('');
    if (!health || !loaded || !sample.trim()) { setChecking(false); return; }
    const controller = new AbortController(); let deadline:ReturnType<typeof setTimeout>|undefined,expired=false;setChecking(true);
    const timer = setTimeout(() => {
      const rules = { filtering_enabled: settings.filtering_enabled ?? true, banned_words: settings.banned_words ?? [], patterns: settings.patterns, filter_mode: settings.filter_mode, special_char_mode: settings.special_char_mode ?? 'allow_all', special_characters: settings.special_characters ?? '' };
      deadline=setTimeout(()=>{expired=true;controller.abort();setChecking(false);setError('The rule preview timed out. Your message and draft rules are kept. Try again when Heart responds.');},10000);
      void api<Preview>('/api/moderation/preview', { method: 'POST', signal: controller.signal, body: JSON.stringify({ text: sample, settings: rules }) })
        .then(result => { if (!controller.signal.aborted) setPreview(result); })
        .catch(reason => { if (!controller.signal.aborted) setError(reason instanceof Error ? reason.message : 'Preview could not run.'); })
        .finally(() => { clearTimeout(deadline);if (!controller.signal.aborted||expired) setChecking(false); });
    }, 350);
    return () => { clearTimeout(timer);clearTimeout(deadline);controller.abort(); };
  }, [health, loaded, sample, settings,retry]);
  const mode = settings.special_char_mode ?? 'allow_all';
  const filtering = settings.filtering_enabled !== false;
  return <div className="streamer-moderation-grid">
    <nav className="streamer-rule-steps" aria-label="Message filter setup"><a href="#streamer-message-rules">Message rules</a><a data-advanced href="#streamer-character-rules">Characters</a><a href="#streamer-rule-preview">Try a message</a></nav>
    <div className="streamer-settings-stack">
      <section className="panel" id="streamer-message-rules"><div className="panel-header"><h2><ShieldCheck size={17}/>Message rules</h2><span className="tag subtle">BEFORE DISPLAY & SPEECH</span></div><div className="panel-content">
        <p>These filters apply to incoming donations and test alerts. Choose which alerts need approval in <Link href="/streamer/?tab=queue#alert-queue-settings">Queue settings</Link>.</p>
        <label className="check-label spaced"><input aria-label="Enable message filtering" type="checkbox" checked={filtering} onChange={event=>setSettings(current=>({...current,filtering_enabled:event.target.checked}))}/>Enable message filtering</label>
        {!filtering&&<p className="streamer-inline-note">Message filtering is off. Your saved word, pattern and symbol rules are kept below and can still be edited. Save changes to apply this choice to incoming alerts.</p>}
        <label className="spaced">Banned words or phrases<textarea aria-label="Banned words or phrases" rows={6} value={words} placeholder={'One word or phrase per line\nNo regular expressions needed'} onChange={event => { const value = event.target.value; setWords(value); setSettings(current => ({ ...current, banned_words: lines(value) })); }}/><small>Case-insensitive, whole words and phrases. Up to 100 entries.</small></label>
        <label className="spaced">When a rule matches<select aria-label="When a rule matches" value={settings.filter_mode} onChange={event => setSettings(current => ({ ...current, filter_mode: event.target.value as 'scrub' | 'reject' }))}><option value="scrub">Clean the message and keep the alert</option><option value="reject">Block the entire alert</option></select></label>
        <p className="muted">Cleaning replaces banned content before it reaches your overlay or voice. Blocking rejects the alert altogether.</p>
      </div></section>
      <section data-advanced className="panel" id="streamer-character-rules"><div className="panel-header"><h2><TextCursorInput size={17}/>Special characters</h2></div><div className="panel-content">
        <label>Symbols and emoji<select aria-label="Special character policy" value={mode} onChange={event => setSettings(current => ({ ...current, special_char_mode: event.target.value as 'allow_all' | 'block_list' | 'allow_list' }))}><option value="allow_all">Allow all special characters</option><option value="block_list">Block the characters I choose</option><option value="allow_list">Only allow the symbols I choose</option></select></label>
        {mode !== 'allow_all' && <label className="spaced">{mode === 'block_list' ? 'Characters to block' : 'Symbols to allow'}<input aria-label={mode === 'block_list' ? 'Characters to block' : 'Symbols to allow'} maxLength={256} value={settings.special_characters ?? ''} placeholder={mode === 'block_list' ? '<>$%^' : '.,!?- 🙂♥'} onChange={event => setSettings(current => ({ ...current, special_characters: event.target.value }))}/><small>Enter the actual characters, without commas or regex syntax unless those are characters you want to filter.</small></label>}
        <div className="streamer-inline-note"><Check size={15}/><p>Letters, numbers and spaces stay readable, including Polish and other European accents. This setting controls punctuation, symbols and emoji.</p></div>
      </div></section>
      <section data-advanced className="panel"><details className="streamer-advanced"><summary>Advanced pattern rules <span>Optional</span></summary><div className="panel-content"><p className="muted">Use regular expressions for rules that ordinary words cannot describe. Complex patterns have a time limit.</p><label>Blocked patterns · one regular expression per line<textarea rows={5} value={patterns} onChange={event => { const value = event.target.value; setPatterns(value); setSettings(current => ({ ...current, patterns: lines(value) })); }} placeholder={'\\bspoiler\\b\nhttps?://[^ ]+'}/></label></div></details></section>
      <AdvancedViewNotice title="Character and pattern controls">Advanced includes symbol rules and regular expressions. Your saved rules still apply in Simple view.</AdvancedViewNotice>
    </div>
    <section className="panel streamer-rule-preview" id="streamer-rule-preview" aria-label="Private message filter preview"><div className="panel-header"><h2><FlaskConical size={17}/>Try a message</h2><span className="tag subtle">PREVIEW ONLY</span></div><div className="panel-content">
      <p>See how your current rules handle a message before saving. This does not send a donation or play audio.</p>
      <label className="spaced">Message to check<textarea aria-label="Message to check" rows={5} maxLength={1000} value={sample} onChange={event => setSample(event.target.value)}/></label>
      <div className={`streamer-filter-result ${preview?.blocked ? 'is-blocked' : preview ? 'is-allowed' : ''}`} role="status" aria-live="polite">
        {checking ? <><LoaderCircle size={18} className="spin"/><strong>Checking your rules…</strong></> : error ? <><ShieldX size={18}/><strong>Preview unavailable</strong><p>{error}</p></> : preview ? <>{preview.blocked ? <ShieldX size={19}/> : filtering ? <ShieldCheck size={19}/> : <TextCursorInput size={19}/>}<strong>{!filtering ? 'Message filtering is off' : preview.blocked ? 'This alert will be blocked' : preview.changed ? 'This message will be cleaned' : 'This message is allowed'}</strong><p>{preview.blocked ? preview.message : preview.text}</p></> : <p>{!health ? 'Connect Mymio Heart to test your rules.' : !sample.trim() ? 'Enter a message to check.' : 'Loading your saved rules…'}</p>}
      </div>
      {error&&<button type="button" className="button small" disabled={!health||!loaded||checking||!sample.trim()} onClick={()=>setRetry(value=>value+1)}>Try rule preview again</button>}
      <div className="stream-setup-handoff">
        <label className="check-label"><input type="checkbox" checked={setup.filtersReviewed&&!dirty} disabled={!health||!setup.ready||dirty||saving} onChange={event=>acknowledgeSetup('filters',event.target.checked)}/>I have checked my saved message rules</label>
        {dirty&&<small>The preview uses your draft. Save changes before confirming your rules.</small>}
        {setup.filtersReviewed&&!dirty&&!setup.obsAdded&&<Link className="text-button" href="/streamer/?tab=overlay#overlay-browser-source-url">Add the browser source in OBS</Link>}
      </div>
    </div></section>
  </div>;
}
