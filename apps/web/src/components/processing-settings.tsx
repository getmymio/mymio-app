'use client';

import { useCallback, useEffect, useRef, useState, type FormEvent } from 'react';
import { Check, Cpu, LoaderCircle, RefreshCw, Save } from 'lucide-react';
import { api } from '@/lib/api';
import { useHeart } from './workspace';
import {useInterfaceMode,AdvancedViewNotice} from './interface-mode';

type ProcessingDevice = 'cpu' | 'cuda' | 'rocm' | 'xpu' | 'mps';
type ProcessingPreference = 'auto' | ProcessingDevice;
type Accelerator = Exclude<ProcessingDevice, 'cpu'>;
export type ProcessingStatus = {
  requested_device: ProcessingPreference;
  cuda_enabled: boolean;
  effective_device: ProcessingDevice | null;
  device: string;
  engine_available: boolean;
  fish_drama3_available?: boolean;
  fish_drama3_backend?: string | null;
  training_available: boolean;
  cuda_available: boolean;
  rocm_available?: boolean;
  xpu_available?: boolean;
  mps_available: boolean;
  busy: boolean;
  message: string | null;
  training_reason?: string | null;
};
const names: Record<ProcessingPreference, string> = { auto: 'Automatic (recommended)', cpu: 'CPU only', cuda: 'NVIDIA CUDA', rocm: 'AMD ROCm', xpu: 'Intel XPU', mps: 'Apple Metal' };
const accelerators: Accelerator[] = ['cuda', 'rocm', 'xpu', 'mps'];
const readyOn = (status: ProcessingStatus | null, device: Accelerator) => Boolean(status?.engine_available && status[`${device}_available`]);
const reason = (error: unknown) => error instanceof Error ? error.message : 'Processing settings could not be loaded.';

export function ProcessingSettings() {
  const {advanced}=useInterfaceMode();
  const { refresh } = useHeart();
  const [saved, setSaved] = useState<ProcessingStatus | null>(null);
  const [draft, setDraft] = useState<ProcessingPreference>('auto');
  const [loading, setLoading] = useState(true), [saving, setSaving] = useState(false);
  const [error, setError] = useState(''), [confirmation, setConfirmation] = useState(''), [verify, setVerify] = useState(false);
  const mounted = useRef(false), revision = useRef(0), request = useRef<AbortController | null>(null);
  const savedRef = useRef(saved), draftRef = useRef(draft);
  savedRef.current = saved; draftRef.current = draft;

  const load = useCallback(async (refreshHardware = false) => {
    const current = ++revision.current;
    request.current?.abort();
    const controller = new AbortController(); request.current = controller;
    const preserveDraft = Boolean(savedRef.current && draftRef.current !== savedRef.current.requested_device);
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 8000);
    setLoading(true); setError(''); setConfirmation('');
    try {
      const value = await api<ProcessingStatus>('/api/settings/processing' + (refreshHardware ? '?refresh_hardware=true' : ''), { signal: controller.signal });
      if (!mounted.current || controller.signal.aborted || current !== revision.current) return;
      setSaved(value); setVerify(false);
      if (!preserveDraft) {
        setDraft(value.requested_device);
      }
    } catch (failure) {
      if (mounted.current && current === revision.current && (!controller.signal.aborted || timedOut)) setError(timedOut ? 'Heart did not respond. Start Mymio from the desktop launcher, then retry loading processing settings.' : reason(failure));
    } finally {
      clearTimeout(timer);
      if (mounted.current && current === revision.current) { request.current = null; setLoading(false); }
    }
  }, []);

  useEffect(() => {
    mounted.current = true; void load();
    return () => { mounted.current = false; revision.current++; request.current?.abort(); };
  }, [load]);

  const dirty = Boolean(saved && draft !== saved.requested_device);
  const gpuAvailable = accelerators.some(device => readyOn(saved, device));
  const gpuSelected = draft === 'auto' ? gpuAvailable : draft !== 'cpu' && readyOn(saved, draft);
  const draftReady = draft === 'auto' || draft === 'cpu' || readyOn(saved, draft);
  const locked = loading || saving;
  const canSave = Boolean(saved && dirty && draftReady && !saved.busy && !locked && !verify);

  const choose = (value: ProcessingPreference) => {
    setDraft(value); setConfirmation('');
  };
  async function save(event: FormEvent) {
    event.preventDefault();
    if (!canSave || request.current) return;
    const choice = draft, current = ++revision.current;
    const controller = new AbortController(); request.current = controller;
    let timedOut = false;
    const timer = setTimeout(() => { timedOut = true; controller.abort(); }, 15000);
    setSaving(true); setError(''); setConfirmation('');
    try {
      const value = await api<ProcessingStatus>('/api/settings/processing', { method: 'PUT', signal: controller.signal, body: JSON.stringify({ requested_device: choice }) });
      if (!mounted.current || controller.signal.aborted || current !== revision.current) return;
      setSaved(value); setDraft(value.requested_device); setVerify(false);
      setConfirmation(`${names[value.requested_device]} saved. ${value.training_available ? 'Voice training is available.' : 'Voice training is unavailable for this setup.'}`);
      void refresh();
    } catch (failure) {
      if (mounted.current && current === revision.current && (!controller.signal.aborted || timedOut)) {
        setVerify(timedOut);
        setError(timedOut ? 'Heart did not confirm this change. Refresh processing settings to check what was saved before trying again. Your draft choice is kept.' : `${reason(failure)} Your draft choice is kept; the last confirmed setting is shown below.`);
      }
    } finally {
      clearTimeout(timer);
      if (mounted.current && current === revision.current) { request.current = null; setSaving(false); }
    }
  }

  return <section id="processing" className="panel" aria-label="Processing and training" aria-busy={locked}>
    <div className="panel-header"><h2><Cpu size={18}/>Processing and training</h2><span className="tag subtle">GENERAL SETTINGS</span></div>
    <div className="panel-content">
      <p>Automatic selects a GPU supported by the installed PyTorch runtime. CPU works on AMD and Intel processors. You can choose a separate device for chat and delivery AI in <a href="#model-memory">Memory</a>.</p>
      {loading && <p className="muted" role="status"><LoaderCircle size={15} className="spin"/> Loading processing settings...</p>}
      {error && <div className="notice" role="alert"><p>{error}</p>{!saved && <button className="button spaced" disabled={locked} onClick={() => void load()}><RefreshCw size={15}/>Retry processing settings</button>}</div>}
      {saved && <>
        <dl className="settings-list">
          <div data-advanced><dt>Last confirmed choice</dt><dd>{names[saved.requested_device]}</dd></div>
          <div><dt>OmniVoice PyTorch processor</dt><dd>{saved.effective_device === 'cpu' ? 'CPU' : saved.effective_device ? names[saved.effective_device] : 'Runtime unavailable'}</dd></div>
          {saved.fish_drama3_available&&<div><dt>Fish Audio Drama 3</dt><dd>{saved.fish_drama3_backend?.toLowerCase().startsWith('vulkan')?'Vulkan GPU':saved.fish_drama3_backend?.toLowerCase().startsWith('cpu')?'CPU':'Ready'}</dd></div>}
          <div data-advanced><dt>Voice training</dt><dd>{saved.training_available ? 'Available on NVIDIA CUDA' : 'Unavailable on this processing setup'}</dd></div>
        </dl>
        <form onSubmit={event => void save(event)} aria-label="Processing preference">
          <fieldset disabled={locked} style={{ border: 0, padding: 0, margin: '20px 0 0', minWidth: 0 }}>
            <label className="check-label"><input type="checkbox" checked={gpuSelected} disabled={locked || !gpuAvailable} aria-describedby="gpu-processing-help" onChange={event => choose(event.target.checked ? 'auto' : 'cpu')}/>GPU acceleration</label>
            <label data-advanced className="spaced">Processing device<select aria-label="Processing device" value={draft} disabled={!advanced||locked} onChange={event=>choose(event.target.value as ProcessingPreference)}><option value="auto">Automatic (recommended)</option><option value="cpu">CPU only</option>{accelerators.map(device=><option key={device} value={device} disabled={!readyOn(saved,device)}>{names[device]}{readyOn(saved,device)?'':' · unavailable'}</option>)}</select></label>
            <p id="gpu-processing-help" className="muted">{!saved.engine_available ? 'Open Setup / repair from the Mymio launcher to install or repair OmniVoice.' : !gpuAvailable ? 'The installed PyTorch runtime can use CPU. For compatible graphics across AMD, Intel and NVIDIA, check the optional Vulkan speech backend in Advanced.' : draft === 'cpu' ? 'CPU only is selected for PyTorch speech. Enable GPU acceleration to let it choose a device automatically.' : 'PyTorch speech falls back to CPU if the selected accelerator becomes unavailable.'}</p>
            {draft !== 'auto' && <button className="text-button" disabled={locked} onClick={() => choose('auto')} type="button">Use automatic processing</button>}
            <p data-advanced className="muted">{saved.training_available ? 'Training can use your NVIDIA CUDA setup.' : saved.training_reason ?? 'OmniVoice LoRA training needs a supported NVIDIA CUDA setup.'}</p>
            {saved.busy && <p className="notice" role="status">Speech or training is running. Finish or stop the current job, then refresh processing settings before changing the processor.</p>}
            <div className="section-row spaced" style={{ flexWrap: 'wrap' }}>
              <span role="status" className="muted" style={{ fontSize: 12 }}>{saving ? 'Applying your processing choice...' : dirty ? `Unsaved choice: ${names[draft]}` : confirmation || <><Check size={14}/>Saved choice loaded</>}</span>
              <button className="button primary" disabled={!canSave}>{saving ? <LoaderCircle size={15} className="spin"/> : <Save size={15}/>}Save processing choice</button>
            </div>
          </fieldset>
        </form>
        <div className="section-row spaced" style={{ flexWrap: 'wrap', gap: 12 }}>
          <button className="button" disabled={locked} onClick={() => void load(true)}><RefreshCw size={15} className={loading ? 'spin' : undefined}/>Refresh processing settings</button>
          {dirty && <button className="text-button" disabled={locked} onClick={() => { choose(saved.requested_device); setError(''); }}>Discard processing draft</button>}
        </div>
        {saved.message && <p className="notice">{saved.message}</p>}
        <details data-advanced className="model-memory-advanced"><summary>GPU compatibility and alternatives</summary>
          <ul>
            <li>NVIDIA CUDA needs a supported GPU, driver, and CUDA build of PyTorch. Setup / repair can prepare the CUDA runtime on supported PCs.</li>
            <li>Setup / repair offers Intel XPU on Windows and Linux and AMD ROCm on Linux. Both require supported hardware and drivers. For Windows AMD and other compatible GPUs, check <a href="#speech-backend">Vulkan speech</a>.</li>
            <li>PyTorch CPU is the portable speech option. Speech backend also offers OpenVINO for a prepared optimized CPU model.</li>
          </ul>
        </details>
      </>}
      <AdvancedViewNotice title="Processing details">Advanced view includes runtime and training information. Automatic processing remains the recommended choice.</AdvancedViewNotice>
    </div>
  </section>;
}
