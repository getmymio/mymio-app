'use client';

import Link from '@/components/app-link';
import { useEffect, useId, useState } from 'react';
import { ArrowUpRight } from 'lucide-react';
import type { Checkpoint } from '@/lib/api';
import {isVoiceCheckpoint} from '@/lib/voice-checkpoint';
import {modelLanguageSummary,PRIORITY_MODEL_LANGUAGES} from '@/lib/model-languages';
import { parameterLabel } from './model-profile';

const favorites = PRIORITY_MODEL_LANGUAGES;
const languagesOf = (model: Checkpoint) => (model.languages ?? []).filter(Boolean);
const labelOf = (model: Checkpoint) => `${model.name}${parameterLabel(model) ? ` · ${parameterLabel(model)} parameters` : ''}${model.filename ? ` · ${model.filename.split('/').at(-1)}` : ''}`;

/** Language narrows actual installed weights; changing it never retains an unrelated voice model. */
export function ModelPicker({ models, value, onChange, label, languageLabel, disabled = false, trainingOnly = false, selectId }: {
  models: Checkpoint[]; value: string; onChange: (value: string) => void; label: string; languageLabel: string;
  disabled?: boolean; trainingOnly?: boolean; selectId?: string;
}) {
  const generatedId = useId();
  const modelId = selectId ?? `model-${generatedId}`;
  const languageId = `language-${generatedId}`;
  const helpId = `model-help-${generatedId}`;
  const [language, setLanguage] = useState('all');
  const [restored, setRestored] = useState(false);
  const storageKey = `mymio:model-language:${languageLabel}`;
  const compatible = models.filter(model => trainingOnly ? model.model === 'OmniVoice' && !model.is_adapter : isVoiceCheckpoint(model));
  const languages = [...new Set(compatible.flatMap(languagesOf))].sort((left, right) => {
    const a = favorites.indexOf(left), b = favorites.indexOf(right);
    return (a < 0 ? favorites.length : a) - (b < 0 ? favorites.length : b) || left.localeCompare(right);
  });
  const installed = compatible.filter(model => model.status === 'ready');
  const visible = installed.filter(model => language === 'all' || languagesOf(model).includes(language));
  const selected = models.find(model => model.id === value);
  const retained = value && !visible.some(model => model.id === value);
  const link = `/models/${language === 'all' ? '' : `?language=${encodeURIComponent(language)}`}`;
  useEffect(() => {
    try { const saved = localStorage.getItem(storageKey); if (saved && saved.length < 120) setLanguage(saved); } catch { /* A filter can still work without storage. */ }
    setRestored(true);
  }, [storageKey]);
  useEffect(() => { if (restored) try { localStorage.setItem(storageKey, language); } catch { /* The selected weight still belongs to the parent draft. */ } }, [storageKey, language, restored]);
  useEffect(() => {
    if (selected && language !== 'all' && !languagesOf(selected).includes(language)) setLanguage('all');
  }, [selected, language]);

  const chooseLanguage = (next: string) => {
    setLanguage(next);
    const choices = installed.filter(model => next === 'all' || languagesOf(model).includes(next));
    if (!choices.some(model => model.id === value)) onChange(choices[0]?.id ?? '');
  };
  return <div className="model-picker">
    <label htmlFor={languageId}>{languageLabel}</label>
    <select id={languageId} disabled={disabled} value={language} onChange={event => chooseLanguage(event.target.value)}>
      <option value="all">All languages</option>
      {language !== 'all' && !languages.includes(language) && <option value={language}>{language} (not indexed)</option>}
      {languages.map(name => <option key={name} value={name}>{name} ({installed.filter(model => languagesOf(model).includes(name)).length} installed)</option>)}
    </select>
    <label htmlFor={modelId}>{label}</label>
    <select id={modelId} disabled={disabled} value={value} aria-describedby={helpId} onChange={event => onChange(event.target.value)}>
      <option value="">{visible.length ? 'Choose installed weights' : 'No installed weights for this language'}</option>
      {retained && <option value={value} disabled>{selected ? `${labelOf(selected)} · ${selected.status === 'ready' ? 'Unavailable for this selection' : 'Not installed'}` : `Unavailable model (${value})`}</option>}
      {visible.map(model => <option key={model.id} value={model.id}>{labelOf(model)}</option>)}
    </select>
    <p id={helpId} className="model-picker-help">{visible.length ? `${visible.length} installed weight variant${visible.length === 1 ? '' : 's'}${language === 'all' ? '' : ` for ${language}`}.` : 'Download compatible weights in the Speech models to use this language.'} <Link href={link}>Browse models <ArrowUpRight size={12}/></Link></p>
    {selected?.model_profile?.use_case && <p className="model-picker-help">{selected.model_profile.use_case}{selected.model_profile.speed_notes ? ` ${selected.model_profile.speed_notes}` : ''}</p>}
    {selected&&languagesOf(selected).length>0&&<p className="model-picker-help model-language-summary" aria-label="Model language support">{modelLanguageSummary(languagesOf(selected),language==='all'?undefined:language)} <Link href={link}>All supported languages <ArrowUpRight size={12}/></Link></p>}
  </div>;
}
