'use client';

import Link from '@/components/app-link';
import { useCallback, useEffect, useRef, useState, type DragEvent, type FormEvent } from 'react';
import { ArrowDownToLine, ArrowRight, AudioLines, Check, CheckCircle2, ChevronLeft, Copy, Cpu, ExternalLink, FolderOpen, Globe2, GraduationCap, HardDrive, LoaderCircle, Mic2, Plus, RefreshCw, ShieldCheck, Square, Trash2, Upload } from 'lucide-react';
import { api, mediaUrl, type Checkpoint, type Job, type Reference } from '@/lib/api';
import { useHeartOrigin } from '@/lib/use-heart-origin';
import {MYMIO_RELEASE_TAG} from '@/lib/release';
import { startRecording } from '@/lib/audio';
import { useLeaveWarning } from '@/lib/use-leave-warning';
import {useToolAnchor} from '@/lib/use-tool-anchor';
import {microphoneProblem,type MicrophoneProblem} from '@/lib/microphone-problem';
import {sameTrainingFile,trainingFile,useTrainingRequest,validImportPayload,validTrainingPayload,type ImportPayload,type TrainingPayload} from '@/lib/training-recovery';
import './training-ux.css';
import './studio-simplicity.css';
import { useHeart } from './workspace';
import {AdvancedViewNotice} from './interface-mode';
import { SettingsSections } from './settings-sections';
import { ModelHub } from './model-hub';
import {TrainingRequestRecovery} from './training-request-recovery';
import {FineTuningGuide,trainingPrompts} from './fine-tuning-guide';
import {FineTuningEvaluation} from './fine-tuning-evaluation';
import {SetupContinuation} from './setup-continuation';
import {FishDrama3Setup} from './fish-drama3-setup';
import {FISH_DRAMA3_CHECKPOINT,isReadyVoiceCheckpoint,speechRuntimeAvailable} from '@/lib/voice-checkpoint';

const active = (job: Job) => job.status === 'queued' || job.status === 'running';
const errorMessage = (error: unknown) => error instanceof Error ? error.message : 'Something interrupted this request. Please try again.';

function PageHeading({ eyebrow, title, description, icon: Icon }: { eyebrow: string; title: string; description: string; icon: typeof Mic2 }) {
  return <div className="tool-page-heading"><div><span className="eyebrow">{eyebrow}</span><h1>{title}</h1><p>{description}</p></div><span className="tool-heading-icon"><Icon size={30}/></span></div>;
}

function Empty({ title, text }: { title: string; text: string }) {
  return <div className="empty-state"><AudioLines size={28}/><h3>{title}</h3><p>{text}</p></div>;
}

function JobProgress({ job, onUpdate }: { job: Job; onUpdate?: (job: Job) => void }) {
  const { notify } = useHeart();
  const [stopping, setStopping] = useState(false);
  const stop = async () => {
    setStopping(true);
    try {
      const result = await api<Job>(`/api/jobs/${encodeURIComponent(job.id)}/cancel`, { method: 'POST' });
      onUpdate?.(result);
      notify(result.status === 'cancelled' ? 'Training stopped. Your recordings and existing models are kept.' : result.message);
    } catch (error) { notify(errorMessage(error), true); }
    finally { setStopping(false); }
  };
  const heading = job.status === 'complete' ? 'Ready to create' : job.status === 'cancelled' ? 'Training stopped' : job.status === 'failed' ? 'Task stopped' : 'Working on it';
  return <div className={`job-progress ${job.status}`} role="status">
    <div className="section-row"><strong>{job.status === 'complete' ? <CheckCircle2 size={15}/> : active(job) ? <LoaderCircle className="spin" size={15}/> : null}{heading}</strong>{job.progress !== null && <span>{Math.round(job.progress)}%</span>}</div>
    <p>{job.message}</p>
    {active(job) && <progress max="100" value={job.progress === null ? undefined : job.progress} aria-label="Task progress"/>}
    {job.eta_seconds !== null && active(job) && <small>About {job.eta_seconds < 60 ? `${Math.max(1, Math.ceil(job.eta_seconds))} second${job.eta_seconds === 1 ? '' : 's'}` : `${Math.ceil(job.eta_seconds / 60)} minute${Math.ceil(job.eta_seconds / 60) === 1 ? '' : 's'}`} remaining</small>}
    {job.kind === 'training' && job.eta_seconds === null && active(job) && <small>Time remaining is not available yet.</small>}
    {job.kind === 'training' && active(job) && <button className="button small spaced" disabled={stopping} onClick={() => void stop()}>{stopping ? <LoaderCircle size={13} className="spin"/> : <Square size={13}/>} {stopping ? 'Stopping training…' : 'Stop training'}</button>}
  </div>;
}

function useJobs() {
  const { health, refresh } = useHeart();
  const online = Boolean(health);
  const [jobs, setJobs] = useState<Job[]>([]),[jobsError,setJobsError]=useState(''),[jobsLoading,setJobsLoading]=useState(false);
  const completed = useRef<Set<string> | null>(null),pollNow=useRef<()=>void>(()=>{}),revision=useRef(0);
  useEffect(() => {
    if (!online){setJobsLoading(false);return;}
    let mounted = true,polling = false,failed=false,controller:AbortController|null=null;
    const poll = async () => {
      if (polling) return;
      polling = true;controller=new AbortController();const request=controller,version=revision.current;let expired=false;
      const timeout=setTimeout(()=>{expired=true;request.abort();},8000);setJobsLoading(true);
      try {
        const result = await api<Job[]>('/api/jobs', { signal: request.signal });
        if (!mounted||request.signal.aborted) return;
        failed=false;setJobsError('');
        if(version===revision.current)setJobs(result);
        const complete = new Set(result.filter(job => job.status === 'complete').map(job => job.id));
        if (completed.current !== null && [...complete].some(id => !completed.current?.has(id))) void refresh();
        completed.current = complete;
      } catch(error) {if(mounted&&(!request.signal.aborted||expired)){failed=true;setJobsError(expired?'Training and download status timed out. Last loaded statuses are kept.':`${errorMessage(error)} Last loaded training and download statuses are kept.`);}}
      finally {clearTimeout(timeout);polling = false;if(mounted)setJobsLoading(false);}
    };
    pollNow.current=()=>void poll();void poll();
    const timer = setInterval(()=>{if(!document.hidden&&!failed)void poll();}, 2500);
    const focus=()=>{if(!document.hidden)void poll();};window.addEventListener('focus',focus);
    return () => { mounted = false; controller?.abort(); clearInterval(timer);window.removeEventListener('focus',focus);pollNow.current=()=>{}; };
  }, [online, refresh]);
  const retryJobs=useCallback(()=>pollNow.current(),[]);
  const addJob=useCallback((job:Job)=>{revision.current++;setJobs(current=>[...current.filter(item=>item.id!==job.id),job]);},[]);
  return { jobs, addJob,jobsError,jobsLoading,retryJobs };
}


type TimingBackend = 'whisper-tiny' | 'media-base';
type AlignmentStatus = { installed: boolean; enabled: boolean; runtime_available: boolean; backend?:TimingBackend; media_installed?:boolean };

function WordTiming({ jobs, addJob }: { jobs: Job[]; addJob: (job: Job) => void }) {
  const { health, notify } = useHeart();
  const heading = useRef<HTMLHeadingElement>(null);
  const [status, setStatus] = useState<AlignmentStatus | null>(null);
  const [busy, setBusy] = useState(false), [loading, setLoading] = useState(false), [error, setError] = useState(''), [retry, setRetry] = useState(0);
  const job = [...jobs].reverse().find(item => item.kind === 'alignment');
  const jobStatus = job?.status;
  const online = Boolean(health);
  useEffect(() => {
    if (!online) { setLoading(false); return; }
    const controller = new AbortController();
    let mounted = true, expired = false;
    const timer = setTimeout(() => { expired = true; controller.abort(); }, 8000);
    setLoading(true); setError('');
    void api<AlignmentStatus>('/api/alignment', { signal: controller.signal }).then(value => {
      if (mounted && !controller.signal.aborted) setStatus(value);
    }).catch(failure => {
      if (mounted && (!controller.signal.aborted || expired)) setError(expired ? 'Word-timing status timed out. Retry to check whether it is already installed.' : `${errorMessage(failure)} Retry word-timing status before downloading or changing it.`);
    }).finally(() => { clearTimeout(timer); if (mounted) setLoading(false); });
    return () => { mounted = false; clearTimeout(timer); controller.abort(); };
  }, [online, jobStatus, retry]);
  const download = async () => {
    if (!online || !status || status.installed || loading || error || busy || job && active(job)) return;
    setBusy(true);
    try { addJob(await api<Job>('/api/alignment/download', { method: 'POST' })); notify('Word-timing download started.'); }
    catch (error) { notify(errorMessage(error), true); }
    finally { setBusy(false); }
  };
  const saveTiming = async (enabled: boolean, backend?:TimingBackend) => {
    if (!online || !status || loading || error || busy) return;
    const previous = status;
    setStatus(current => current ? { ...current, enabled } : current);
    setBusy(true);
    try { setStatus(await api<AlignmentStatus>('/api/alignment', { method: 'PUT', body: JSON.stringify({ enabled, backend }) })); }
    catch (error) { setStatus(previous); notify(errorMessage(error), true); }
    finally { setBusy(false); }
  };
  const media=status?.backend==='media-base';
  return <section data-advanced id="word-timing" className="panel" aria-busy={loading || busy}><div className="panel-header"><h2 ref={heading} tabIndex={-1}>Words that follow your voice</h2><AudioLines size={18}/></div><div className="panel-content"><p>Studio and Live can match caption words to the finished recording. The standard timing model adds about 150 MB. Video import users can also try their installed Whisper Base model.</p>
    {!online && <p className="notice" role="status">Connect the local engine to check or change word timing. Your installed files are kept.</p>}
    {loading && <p className="muted" role="status"><LoaderCircle size={15} className="spin"/>Checking word-timing status…</p>}
    {error && <div className="notice" role="alert"><p>{error}{status ? ' Last confirmed status is shown below.' : ''}</p><button className="button small" disabled={!online || loading || busy} onClick={() => {heading.current?.focus({preventScroll:true});setRetry(value => value + 1);}}><RefreshCw size={14}/>Retry word-timing status</button></div>}
    {status&&<label>Caption model<select value={status.backend??'whisper-tiny'} disabled={!online||loading||Boolean(error)||busy} onChange={event=>void saveTiming(status.enabled,event.target.value as TimingBackend)}><option value="whisper-tiny">Whisper Tiny · standard</option><option value="media-base" disabled={!status.media_installed}>Whisper Base INT8 · experimental{status.media_installed?' · installed with video import':' · needs video import tools'}</option></select></label>}
    <div className="section-row"><label className="check-label"><input type="checkbox" checked={status?.enabled ?? false} disabled={!online || !status || loading || Boolean(error) || busy || !status.installed || !status.runtime_available} onChange={event => void saveTiming(event.target.checked)}/>Audio-based word timing</label>{status?.installed ? <span className="tag success"><Check size={12}/> On your device</span> : !media&&<button className="button" disabled={!online || !status?.runtime_available || loading || Boolean(error) || busy || !!(job && active(job))} onClick={() => void download()}>{busy || (job && active(job)) ? <LoaderCircle size={15} className="spin"/> : <ArrowDownToLine size={15}/>} Download word timing</button>}</div>
    {status && !status.runtime_available && <p className="notice">{media?'The saved media recognizer is unavailable. Choose Whisper Tiny here, or repair video import tools in My Voices.':<>The timing runtime is unavailable. Open <Link href="/settings/#workspace-status">Status &amp; setup</Link> for repair instructions; installed model files are kept.</>}</p>}
    {job && job.status !== 'complete' && <JobProgress job={job}/>}<p className="muted">If a recording cannot be matched confidently, Live labels the reveal as approximate. <a href={media?'https://huggingface.co/Systran/faster-whisper-base':'https://huggingface.co/openai/whisper-tiny'} target="_blank" rel="noreferrer">{media?'Whisper Base':'Whisper tiny'} model card <ExternalLink size={12}/></a> · {media?'MIT':'Apache-2.0'}.</p></div></section>;
}

export function Models() {
  const {requested:requestedTool,reveal:revealTool}=useToolAnchor(['word-timing','catalog-add-from-link']);
  const { notify, health } = useHeart();
  const { jobs, addJob,jobsError,jobsLoading,retryJobs } = useJobs();
  const [pending, setPending] = useState<string | null>(null);
  const fishJob = jobs.find(job => job.kind === `download:${FISH_DRAMA3_CHECKPOINT}` && active(job))
    ?? [...jobs].reverse().find(job => job.kind === `download:${FISH_DRAMA3_CHECKPOINT}`);
  const download = async (checkpointId: string) => {
    setPending(checkpointId);
    try { addJob(await api<Job>(`/api/checkpoints/${encodeURIComponent(checkpointId)}/download`, { method: 'POST' })); notify('OmniVoice download started. The complete model and audio tokenizer are installed together.'); }
    catch (error) { notify(errorMessage(error), true); }
    finally { setPending(null); }
  };
  return <>
    {requestedTool==='word-timing'&&<AdvancedViewNotice title="This tool is in Advanced view" onAdvanced={revealTool}>Word timing controls.</AdvancedViewNotice>}
    {jobsError&&<div className="notice" role="alert"><p>{jobsError}</p><button className="button small" disabled={!health||jobsLoading} onClick={retryJobs}>Retry download status</button></div>}
    <ModelHub jobs={jobs} onDownload={download} pending={pending}>
      <FishDrama3Setup job={fishJob} onJob={addJob}/>
    </ModelHub>
    <WordTiming jobs={jobs} addJob={addJob}/>
  </>;
}

type Sample = { file: File; transcript: string; id: string; error?: string; language_id?:keyof typeof trainingPrompts };
type TrainingDataset = { id: string; request_id?:string; name: string; clip_count: number; duration: number; source_duration: number; alignment: string; language_id?:string|null; clips: Array<{ id: string; name: string; transcript: string; duration: number; url: string; language_id?:string|null; quality: { rms_dbfs: number; peak_dbfs: number; clipped_fraction: number; warnings: string[] } }> };
const trainingLanguageNames=new Intl.DisplayNames(['en'],{type:'language'});
type TrainingPreflight={reserved_count?:number;evaluation_sentence?:string;ready:boolean;clip_count:number;distinct_transcripts:number;duration_seconds:number;duplicate_transcripts:number;language_ids:string[];unknown_language_count:number;issues:Array<{severity:'error'|'warning';code:string;message:string}>;samples?:Array<{id:string;name:string;language_id:string|null;language_source?:string}>};
const droppedPaths = new WeakMap<File, string>();
const samplePath = (file: File) => droppedPaths.get(file) || file.webkitRelativePath || file.name;

function RecordingPlayer({ file }: { file: File }) {
  const [url, setUrl] = useState('');
  useEffect(() => { const value = URL.createObjectURL(file); setUrl(value); return () => URL.revokeObjectURL(value); }, [file]);
  return <audio controls preload="metadata" src={url || undefined} aria-label={`Preview ${file.name}`}/>;
}

async function filesFromDrop(transfer: DataTransfer): Promise<File[]> {
  const fallback = Array.from(transfer.files);
  const entries = Array.from(transfer.items).map(item => item.webkitGetAsEntry?.()).filter((entry): entry is FileSystemEntry => Boolean(entry));
  if (!entries.length) return fallback;
  let count = 0;
  const read = async (entry: FileSystemEntry): Promise<File[]> => {
    if (entry.isFile) return new Promise((resolve, reject) => (entry as FileSystemFileEntry).file(file => {
      if (++count > 2000) { reject(new Error('Choose a folder with up to 1,000 WAV files and their transcripts.')); return; }
      droppedPaths.set(file, entry.fullPath.replace(/^\//, ''));
      resolve([file]);
    }, reject));
    const reader = (entry as FileSystemDirectoryEntry).createReader();
    const files: File[] = [];
    while (true) {
      const page = await new Promise<FileSystemEntry[]>((resolve, reject) => reader.readEntries(resolve, reject));
      if (!page.length) break;
      for (const child of page) files.push(...await read(child));
    }
    return files;
  };
  const files: File[] = [];
  for (const entry of entries) files.push(...await read(entry));
  return files;
}

export function Training({onTabBusyChange}:{onTabBusyChange?:(busy:boolean)=>void}={}) {
  const { health, references, checkpoints, notify, refresh } = useHeart();
  const { jobs, addJob,jobsError,jobsLoading,retryJobs } = useJobs();
  const online = Boolean(health);
  const [step, setStep] = useState(1);
  const stepNavigation = useRef<HTMLElement>(null);
  function goToStep(next:number){
    if(next===step)return;
    setStep(next);
    requestAnimationFrame(()=>{const navigation=stepNavigation.current;if(navigation?.checkVisibility()){navigation.focus({preventScroll:true});navigation.scrollIntoView({block:'start',behavior:'auto'});}});
  }
  const [selected, setSelected] = useState<string[]>([]);
  const [samples, setSamples] = useState<Sample[]>([]);
  const [uploading, setUploading] = useState(false);
  const [name, setName] = useState('My personal voice');
  const [checkpoint, setCheckpoint] = useState('omnivoice');
  const [epochs, setEpochs] = useState(10),[epochsText,setEpochsText]=useState('10');
  const [reserveSentence,setReserveSentence]=useState(false);
  const [loraRank,setLoraRank]=useState('16'),[loraAlpha,setLoraAlpha]=useState('32'),[loraDropout,setLoraDropout]=useState('0.05'),[learningRate,setLearningRate]=useState('0.0001');
  const [preflight,setPreflight]=useState<TrainingPreflight|null>(null),[checkedSetup,setCheckedSetup]=useState(''),[checking,setChecking]=useState(false),[checkError,setCheckError]=useState('');
  const preflightRequest=useRef<AbortController|null>(null);
  const [showAllPrompts,setShowAllPrompts]=useState(false);
  const [entryRoute,setEntryRoute]=useState<'record'|'upload'>('record');
  const [datasetGuide,setDatasetGuide]=useState<'overview'|'entry'|'import'>('overview');
  const [dragging, setDragging] = useState(false);
  const [recordingPrompt, setRecordingPrompt] = useState<number | null>(null);
  const [capturePending, setCapturePending] = useState(false);
  const [microphoneIssue,setMicrophoneIssue]=useState<MicrophoneProblem|null>(null);
  const trainingUpload=useRef<HTMLInputElement>(null);
  const [recordLevel, setRecordLevel] = useState(0);
  const [promptLanguage, setPromptLanguage] = useState<keyof typeof trainingPrompts>('pl');
  const [datasets, setDatasets] = useState<TrainingDataset[]>([]);
  const [selectedDatasets, setSelectedDatasets] = useState<string[]>([]);
  const [datasetsLoading, setDatasetsLoading] = useState(false);
  const [datasetsError, setDatasetsError] = useState('');
  const [datasetName, setDatasetName] = useState('');
  const [datasetFile, setDatasetFile] = useState<File | null>(null);
  const [datasetManifest, setDatasetManifest] = useState<File | null>(null);
  const [datasetTranscript, setDatasetTranscript] = useState('');
  const [datasetMode, setDatasetMode] = useState<'aligned' | 'clip'>('aligned');
  const [importFormVersion, setImportFormVersion] = useState(0);
  const [draftLoaded, setDraftLoaded] = useState(false);
  const [draftStorageError, setDraftStorageError] = useState('');
  const [batchProgress, setBatchProgress] = useState<{ completed: number; total: number; added: number } | null>(null);
  const [stopRequested, setStopRequested] = useState(false);
  const [currentUpload, setCurrentUpload] = useState('');
  const stopBatch = useRef(false);
  const stopCapture = useRef<null | (() => Promise<Blob>)>(null);
  const captureTimer = useRef<ReturnType<typeof setTimeout> | null>(null);
  const captureIndex = useRef<number | null>(null);
  const captureTranscript = useRef('');
  const captureLanguage = useRef<keyof typeof trainingPrompts>('en');
  const captureBusy = useRef(false);
  const mounted = useRef(true);
  const importFiles=useRef<{file:File;manifest:File|null}|null>(null),datasetListRequest=useRef<AbortController|null>(null),datasetListVersion=useRef(0);
  const draftImport=datasetFile?{name:datasetName.trim(),mode:datasetMode,transcript:datasetMode==='clip'?datasetTranscript.trim():'',file:trainingFile(datasetFile),manifest:datasetMode==='aligned'&&datasetManifest?trainingFile(datasetManifest):null,language_id:promptLanguage}:null;
  const currentImport=useRef<ImportPayload|null>(draftImport);currentImport.current=draftImport;
  const importRequest=useTrainingRequest<ImportPayload,TrainingDataset>({kind:'import',validPayload:validImportPayload,onAdopt:(result,payload)=>{
    datasetListVersion.current++;datasetListRequest.current?.abort();
    setDatasets(current=>[...current.filter(item=>item.id!==result.id),result]);setSelectedDatasets(current=>[...new Set([...current,result.id])]);
    if(JSON.stringify(currentImport.current)===JSON.stringify(payload)){setDatasetFile(null);setDatasetManifest(null);setDatasetTranscript('');setDatasetName('');setImportFormVersion(current=>current+1);}
    importFiles.current=null;void loadDatasets();notify(`${result.clip_count} training clip${result.clip_count===1?'':'s'} imported. Review the audio and transcripts before training.`);
  }});
  const trainingRequest=useTrainingRequest<TrainingPayload,Job>({kind:'training',validPayload:validTrainingPayload,onAdopt:(job)=>{addJob(job);goToStep(3);notify('Training request confirmed. Keep Mymio Heart running while it finishes.');}});
  const datasetImporting=Boolean(importRequest.busy),starting=Boolean(trainingRequest.busy);
  const epochsValid=epochsText.trim()!==''&&Number.isInteger(Number(epochsText))&&Number(epochsText)>=1&&Number(epochsText)<=1000;
  const ready = checkpoints.filter(item => item.status === 'ready' && item.model==='OmniVoice'&&!item.is_adapter);
  const trainingJobs = jobs.filter(item => item.kind === 'training').reverse();
  const running = trainingJobs.some(active);
  const trainedAdapter=checkpoints.some(item=>item.model==='OmniVoice'&&item.is_adapter&&item.status==='ready');
  const chosen = references.filter(item => selected.includes(item.id) && item.transcript.trim());
  const chosenDatasets = datasets.filter(item => selectedDatasets.includes(item.id));
  const chosenCount = chosen.length + chosenDatasets.reduce((total, item) => total + item.clip_count, 0);
  const chosenDuration = chosen.reduce((total, item) => total + item.duration, 0) + chosenDatasets.reduce((total, item) => total + item.duration, 0);
  const distinctTranscripts=new Set([...chosen,...chosenDatasets.flatMap(item=>item.clips)].map(item=>item.transcript.normalize('NFC').toLocaleLowerCase().match(/[\p{L}\p{N}_]+/gu)?.join(' ')||'').filter(Boolean)).size;
  const loraValid=Number.isInteger(Number(loraRank))&&Number(loraRank)>=4&&Number(loraRank)<=64&&Number.isInteger(Number(loraAlpha))&&Number(loraAlpha)>=1&&Number(loraAlpha)<=128&&loraDropout.trim()!==''&&Number.isFinite(Number(loraDropout))&&Number(loraDropout)>=0&&Number(loraDropout)<=.3&&learningRate.trim()!==''&&Number.isFinite(Number(learningRate))&&Number(learningRate)>=.000001&&Number(learningRate)<=.001;
  const trainingPayload:TrainingPayload={...(reserveSentence?{reserve_evaluation_sentence:true}:{}),name:name.trim()||'My personal voice',checkpoint_id:checkpoint,reference_ids:chosen.map(item=>item.id),dataset_ids:chosenDatasets.map(item=>item.id),epochs:Number(epochsText),language_id:promptLanguage,lora_r:Number(loraRank),lora_alpha:Number(loraAlpha),lora_dropout:Number(loraDropout),learning_rate:Number(learningRate)};
  const setupSignature=JSON.stringify({...trainingPayload,name:undefined});
  const checkedCurrent=checkedSetup===setupSignature&&preflight!==null;
  const captureActive = recordingPrompt !== null || capturePending;
  useEffect(()=>{onTabBusyChange?.(captureActive||uploading||datasetImporting||starting);},[onTabBusyChange,captureActive,uploading,datasetImporting,starting]);
  const prompts = trainingPrompts[promptLanguage].prompts;
  useLeaveWarning(samples.length > 0 || captureActive || uploading || datasetImporting || !!datasetFile || !!datasetManifest, 'Your pending training audio has not been saved. Stay here to add or remove it before leaving. Saved references and imported datasets are kept.');

  useEffect(() => {
    try {
      const raw = localStorage.getItem('mymio-training-setup-v1');
      if (raw && raw.length < 100000) {
        const value = JSON.parse(raw) as Record<string, unknown>;
        if (typeof value.name === 'string') setName(value.name.slice(0, 80));
        if (typeof value.checkpoint === 'string') setCheckpoint(/^(f5|e2tts)[-_]/i.test(value.checkpoint)?'omnivoice':value.checkpoint.slice(0, 100));
        if (typeof value.epochs === 'number' && Number.isInteger(value.epochs) && value.epochs >= 1 && value.epochs <= 1000) {setEpochs(value.epochs);setEpochsText(String(value.epochs));}
        if (typeof value.promptLanguage === 'string' && Object.prototype.hasOwnProperty.call(trainingPrompts,value.promptLanguage)) setPromptLanguage(value.promptLanguage as keyof typeof trainingPrompts);
        if(typeof value.reserveSentence==='boolean')setReserveSentence(value.reserveSentence);
        if(typeof value.loraRank==='string')setLoraRank(value.loraRank.slice(0,12));if(typeof value.loraAlpha==='string')setLoraAlpha(value.loraAlpha.slice(0,12));if(typeof value.loraDropout==='string')setLoraDropout(value.loraDropout.slice(0,20));if(typeof value.learningRate==='string')setLearningRate(value.learningRate.slice(0,20));
        const ids = (input: unknown) => Array.isArray(input) ? input.filter((id): id is string => typeof id === 'string' && id.length <= 100).slice(0, 1000) : [];
        setSelected(ids(value.selected)); setSelectedDatasets(ids(value.selectedDatasets));
        if (typeof value.datasetName === 'string') setDatasetName(value.datasetName.slice(0, 80));
        if (typeof value.datasetTranscript === 'string') setDatasetTranscript(value.datasetTranscript.slice(0, 5000));
        if (value.datasetMode === 'clip' || value.datasetMode === 'aligned') setDatasetMode(value.datasetMode);
      }
    } catch { setDraftStorageError('This browser could not restore training settings. Saved recordings and datasets are still available below.'); }
    setDraftLoaded(true);
  }, []);
  useEffect(() => {
    if (!draftLoaded) return;
    try {
      localStorage.setItem('mymio-training-setup-v1', JSON.stringify({ name, checkpoint, epochs, reserveSentence, promptLanguage,loraRank,loraAlpha,loraDropout,learningRate, selected: selected.slice(0, 1000), selectedDatasets: selectedDatasets.slice(0, 1000), datasetName, datasetTranscript, datasetMode }));
      setDraftStorageError('');
    } catch { setDraftStorageError('Training settings cannot be kept in this browser. Save pending recordings before leaving this page.'); }
  }, [draftLoaded, name, checkpoint, epochs, reserveSentence, promptLanguage,loraRank,loraAlpha,loraDropout,learningRate, selected, selectedDatasets, datasetName, datasetTranscript, datasetMode]);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;datasetListVersion.current++;datasetListRequest.current?.abort();preflightRequest.current?.abort();
      if (captureTimer.current) clearTimeout(captureTimer.current);
      const stop = stopCapture.current;
      stopCapture.current = null;
      if (stop) void stop().catch(() => {});
    };
  }, []);
  const loadDatasets = useCallback(async (signal?: AbortSignal) => {
    if (!online||datasetListRequest.current&&!datasetListRequest.current.signal.aborted) return;
    const controller=new AbortController(),version=++datasetListVersion.current;datasetListRequest.current=controller;let expired=false;
    const abort=()=>controller.abort();signal?.addEventListener('abort',abort,{once:true});if(signal?.aborted)controller.abort();
    const timer=setTimeout(()=>{expired=true;controller.abort();},8000);setDatasetsLoading(true);
    try {
      const result = await api<TrainingDataset[]>('/api/training/datasets', { signal:controller.signal });
      if (mounted.current&&version===datasetListVersion.current&&!controller.signal.aborted) { setDatasets(result); setDatasetsError(''); }
    } catch (error) {
      if (mounted.current&&version===datasetListVersion.current&&(!controller.signal.aborted||expired)) setDatasetsError(expired?'Loading training datasets timed out. Last loaded datasets are kept.':errorMessage(error));
    } finally {clearTimeout(timer);signal?.removeEventListener('abort',abort);if(datasetListRequest.current===controller)datasetListRequest.current=null;if(mounted.current&&version===datasetListVersion.current)setDatasetsLoading(false);}
  }, [online]);
  useEffect(() => {const controller = new AbortController();void loadDatasets(controller.signal);return () => controller.abort();}, [loadDatasets]);

  const finishCapture = useCallback(async () => {
    if (captureBusy.current || !stopCapture.current) return;
    captureBusy.current = true;
    setCapturePending(true);
    if (captureTimer.current) clearTimeout(captureTimer.current);
    const stop = stopCapture.current;
    const index = captureIndex.current;
    stopCapture.current = null;
    try {
      const blob = await stop();
      if (!mounted.current || index === null) return;
      const filename = `training-${captureLanguage.current === 'en' ? '' : `${captureLanguage.current}-`}prompt-${index + 1}-${Date.now()}.wav`;
      setSamples(current => [...current, { file: new File([blob], filename, { type: 'audio/wav' }), transcript: captureTranscript.current, id: filename,language_id:captureLanguage.current }]);
      notify('Recording added below. Check its transcript, then add it to your dataset.');
    } catch (error) { if (mounted.current) notify(errorMessage(error), true); }
    finally { captureBusy.current = false; if (mounted.current) { setRecordingPrompt(null); setCapturePending(false); setRecordLevel(0); } }
  }, [notify]);
  const recordPrompt = async (index: number) => {
    if (recordingPrompt === index) { await finishCapture(); return; }
    if (captureBusy.current || stopCapture.current) return;
    setMicrophoneIssue(null);
    captureBusy.current = true;
    setCapturePending(true);
    try {
      const stop = await startRecording(1, setRecordLevel);
      if (!mounted.current) { await stop(); return; }
      stopCapture.current = stop;
      captureIndex.current = index;
      captureTranscript.current = prompts[index];
      captureLanguage.current = promptLanguage;
      setRecordingPrompt(index);
      captureTimer.current = setTimeout(() => void finishCapture(), 29000);
    } catch (error) { if(mounted.current){const problem=microphoneProblem(error);setMicrophoneIssue(problem);notify(`${problem.title} ${problem.message}`, true);} }
    finally { captureBusy.current = false; if (mounted.current) setCapturePending(false); }
  };
  const folderFiles = async (files: File[]) => {
    if (uploading) return;
    const waveFiles = files.filter(file => file.name.toLowerCase().endsWith('.wav'));
    if (!waveFiles.length) { notify('Choose a folder containing short WAV recordings and optional matching .txt transcripts.', true); return; }
    if (waveFiles.length > 1000) { notify('Choose up to 1,000 recordings at a time.', true); return; }
    if (samples.length + waveFiles.length > 1000) { notify('Keep at most 1,000 pending recordings. Add or remove some before choosing more.', true); return; }
    const pendingSamples = await Promise.all(waveFiles.map(async (file, index) => {
      const relative = samplePath(file);
      const textName = relative.replace(/\.wav$/i, '.txt');
      const text = files.find(candidate => samplePath(candidate) === textName);
      const transcript = text && text.size <= 100000 ? (await text.text()).trim() : '';
      const error = file.size > 25 * 1024 * 1024 ? 'This reference exceeds 25 MB. Remove it and use the aligned recording importer for long WAV files.' : text && (text.size > 100000 || transcript.length > 5000) ? 'Each transcript must be at most 5,000 characters. Edit it or remove this clip.' : undefined;
      return { file, transcript, id: `${relative}-${index}`, error,language_id:promptLanguage };
    }));
    setMicrophoneIssue(null);
    setSamples(current => [...current, ...pendingSamples.filter(sample => !current.some(item => item.id === sample.id))]);
  };
  const dropSamples = async (event: DragEvent<HTMLDivElement>) => {
    event.preventDefault(); setDragging(false);
    if (uploading) return;
    try { await folderFiles(await filesFromDrop(event.dataTransfer)); }
    catch (error) { notify(errorMessage(error), true); }
  };
  const upload = async () => {
    if (uploading) return;
    const batch = [...samples];
    stopBatch.current = false; setStopRequested(false); setBatchProgress({ completed: 0, total: batch.length, added: 0 });
    setUploading(true);
    let count = 0, failed = 0, completed = 0;
    try {
      for (const sample of batch) {
        if (stopBatch.current || !mounted.current) break;
        setCurrentUpload(sample.id);
        try {
          if (sample.file.size > 25 * 1024 * 1024) throw new Error('This reference exceeds 25 MB. Use the aligned recording importer for long WAV files.');
          if (!sample.transcript.trim() || sample.transcript.length > 5000) throw new Error('Add an exact transcript of 1–5,000 characters, then retry this clip.');
          const body = new FormData(); body.append('file', sample.file); body.append('name', sample.file.name.replace(/\.wav$/i, '').slice(0, 80)); body.append('transcript', sample.transcript.trim());
          if(sample.language_id)body.append('language_id',sample.language_id);
          const reference = await api<Reference>('/api/references', { method: 'POST', body });
          if (!mounted.current) break;
          setSelected(current => [...new Set([...current, reference.id])]);
          setSamples(current => current.filter(item => item.id !== sample.id));
          count++;
        } catch (error) {
          failed++;
          if (mounted.current) setSamples(current => current.map(item => item.id === sample.id ? { ...item, error: errorMessage(error) } : item));
        }
        completed++;
        if (mounted.current) setBatchProgress({ completed, total: batch.length, added: count });
      }
      if (mounted.current) notify(`${count} recording${count === 1 ? '' : 's'} added.${failed ? ` ${failed} need attention; review the messages below.` : ''}${stopBatch.current ? ' Uploads stopped; remaining recordings are kept for retry.' : ''}`, failed > 0);
    } finally { await refresh(); if (mounted.current) { setUploading(false); setCurrentUpload(''); } }
  };
  const importProblems:string[]=[];
  if(!online)importProblems.push('Connect to Heart before importing.');
  if(!datasetName.trim())importProblems.push('Give this recording a name.');
  if(!datasetFile)importProblems.push('Choose the training WAV file.');
  else if(!/\.wav$/i.test(datasetFile.name))importProblems.push('Choose a WAV recording.');
  else if(datasetFile.size>256*1024*1024)importProblems.push('Training WAV files can be at most 256 MB.');
  if(datasetMode==='aligned'&&!datasetManifest)importProblems.push('Choose its aligned SRT or JSON manifest.');
  else if(datasetMode==='aligned'&&datasetManifest&&datasetManifest.size>2*1024*1024)importProblems.push('Transcript manifests can be at most 2 MB.');
  if(datasetMode==='clip'&&!datasetTranscript.trim())importProblems.push('Enter the exact words spoken in this short clip.');
  if(importRequest.receipt&&!datasetImporting)importProblems.push('Check the pending import before starting another.');
  const continueProblems:string[]=[];
  if(chosenCount<3)continueProblems.push(`Choose ${3-chosenCount} more transcribed clip${chosenCount===2?'':'s'}; training needs at least 3.`);
  else if(distinctTranscripts<3)continueProblems.push('Choose at least three different transcripts. Repeated takes of one sentence work as cloning references, but do not provide enough training variety.');
  if(chosenCount>1000)continueProblems.push('Choose at most 1,000 training clips.');
  if(captureActive||datasetImporting||uploading)continueProblems.push('Finish the active recording or import first.');
  const startProblems=[...continueProblems];
  if(!health?.training_available)startProblems.push(!health?'Connect to Heart to start training.':health.training_message??'LoRA training requires an available NVIDIA CUDA GPU. You can prepare and check this dataset on CPU. Manage processing in Settings.');
  if(!name.trim())startProblems.push('Give the new voice model a name.');
  if(!ready.some(item=>item.id===checkpoint))startProblems.push('Choose an installed, training-compatible base checkpoint.');
  if(!epochsValid)startProblems.push('Enter a whole number of epochs from 1 to 1,000.');
  if(!loraValid)startProblems.push('Correct the LoRA settings: rank 4–64, alpha 1–128, dropout 0–0.3 and learning rate 0.000001–0.001.');
  if(!checkedCurrent)startProblems.push('Check this dataset and setup before starting. Changes to recordings, language or training settings require a new check.');
  else if(preflight&&!preflight.ready)startProblems.push('Resolve the errors in the dataset check before training.');
  if(jobsError)startProblems.push('Refresh training status before starting a new session.');
  if(running)startProblems.push('A training session is already running. Follow its progress in Your new voice.');
  if(trainingRequest.receipt&&!starting)startProblems.push('Check the pending training request before starting another.');
  if(checking)startProblems.push('Wait for the dataset check to finish.');
  function filesForImport(payload:ImportPayload){
    const remembered=importFiles.current;
    const audio=sameTrainingFile(remembered?.file??null,payload.file)?remembered!.file:sameTrainingFile(datasetFile,payload.file)?datasetFile:null;
    const manifest=payload.mode==='aligned'?(sameTrainingFile(remembered?.manifest??null,payload.manifest)?remembered!.manifest:sameTrainingFile(datasetManifest,payload.manifest)?datasetManifest:null):null;
    return{audio,manifest};
  }
  const retryPayload=importRequest.receipt?.payload,retryFiles=retryPayload?filesForImport(retryPayload):null;
  const retryImportProblem=retryPayload&&(!retryFiles?.audio||retryPayload.mode==='aligned'&&!retryFiles?.manifest)?`Reselect the original WAV “${retryPayload.file.name}”${retryPayload.manifest?` and manifest “${retryPayload.manifest.name}”`:''} to retry. Files cannot be restored after leaving the page; the submitted name and transcript are kept.`:'';
  async function sendImport(payload:ImportPayload){
    const files=filesForImport(payload);if(!files.audio||payload.mode==='aligned'&&!files.manifest)return;
    const body=new FormData();body.append('file',files.audio);body.append('name',payload.name);if(payload.language_id)body.append('language_id',payload.language_id);
    if(payload.mode==='aligned'&&files.manifest)body.append('manifest',files.manifest);else body.append('transcript',payload.transcript);
    await importRequest.send(payload,body);
  }
  const importDataset=async(event:FormEvent)=>{
    event.preventDefault();if(importProblems.length||datasetImporting||!draftImport||!datasetFile)return;
    importFiles.current={file:datasetFile,manifest:datasetMode==='aligned'?datasetManifest:null};await sendImport(draftImport);
  };
  const start=async()=>{
    if(startProblems.length||starting)return;
    await trainingRequest.send(trainingPayload,trainingPayload);
  };
  const checkDataset=async()=>{
    if(checking||!online||!epochsValid||!loraValid)return;
    const controller=new AbortController(),signature=setupSignature;preflightRequest.current=controller;let expired=false;
    const timer=setTimeout(()=>{expired=true;controller.abort();},30000);setChecking(true);setCheckError('');
    try{const result=await api<TrainingPreflight>('/api/training/preflight',{method:'POST',body:JSON.stringify(trainingPayload),signal:controller.signal});if(mounted.current&&!controller.signal.aborted){setPreflight(result);setCheckedSetup(signature);}}
    catch(error){if(mounted.current&&(!controller.signal.aborted||expired))setCheckError(expired?'Dataset checks timed out. Your recordings and settings are kept; try again.':errorMessage(error));}
    finally{clearTimeout(timer);if(preflightRequest.current===controller)preflightRequest.current=null;if(mounted.current)setChecking(false);}
  };
  return <div className="training-workflow">
    <PageHeading eyebrow="OPTIONAL OMNIVOICE FINE-TUNING" title="Fine-tuning" description="Build a voice dataset, train a small OmniVoice LoRA adapter, then compare it with the original voice." icon={GraduationCap}/>
    <AdvancedViewNotice title="Fine-tuning is available in Advanced view">You can clone your voice without training. <Link href="/voices/">Open My Voices</Link> to record or upload a short sample. Any session already running continues when you change views.</AdvancedViewNotice>
    <div data-advanced>
    <div hidden={step!==1}>
    <details className="training-purpose-help"><summary>Just want to clone your voice?</summary><p>You can create a voice profile from a recording and start generating speech without training a model.</p><Link className="button" href="/voices/">Create a voice profile <ArrowRight size={15}/></Link></details>
    <div className="info-banner" id="training-availability-help" role="status" aria-label="Training readiness"><GraduationCap size={19}/><div><strong>{health?.training_available ? 'Ready to train' : 'Prepare your recordings'}</strong><p>{!health ? 'Connect to Mymio Heart to add recordings and start training. You can prepare clips now.' : !health.training_available ? 'OmniVoice cloning works without training. LoRA fine-tuning is unavailable on this setup; you can prepare recordings here and generate speech on CPU.' : 'Collect varied recordings with exact transcripts. Fine-tuning writes a separate LoRA adapter and leaves the base OmniVoice weights unchanged. Keep Mymio Heart running until the session finishes.'}</p>{health && !health.training_available && <Link href="/settings/#processing">Manage processing in Settings <ArrowRight size={12}/></Link>}</div></div>
    </div>
    {draftStorageError && <p className="notice" role="alert">{draftStorageError}</p>}
    {jobsError&&<div className="notice training-jobs-recovery" role="alert"><p>{jobsError}</p><button className="button small" disabled={!online||jobsLoading} onClick={retryJobs}>Retry training status</button></div>}
    <TrainingRequestRecovery kind="import" request={importRequest} online={online} retryProblem={retryImportProblem} onRetry={()=>{if(retryPayload)void sendImport(retryPayload);}}/>
    <TrainingRequestRecovery kind="training" request={trainingRequest} online={online} onRetry={()=>{const payload=trainingRequest.receipt?.payload;if(payload)void trainingRequest.send(payload,payload);}}/>
    <nav ref={stepNavigation} tabIndex={-1} className="wizard-steps" aria-label="Fine-tuning steps">{['Your recordings','Training setup','Training sessions','Evaluate voice'].map((label,index)=><button type="button" key={label} aria-current={step===index+1?'step':undefined} aria-pressed={step===index+1} className={step===index+1?'active':''} disabled={index>0&&(captureActive||datasetImporting||uploading)} onClick={()=>goToStep(index+1)}><span>{index+1}</span>{label}</button>)}</nav>
    <FineTuningGuide compact language={promptLanguage} onLanguageChange={setPromptLanguage} disabled={captureActive||uploading||datasetImporting||starting}/>
    {step === 1 && <>
      <p className="training-stage-guidance">Record different sentences, or add existing WAV files. Review your selected clips below, then continue to setup.</p>
      <div className="training-recordings-flow" data-guide-navigation data-guide-destination={datasetGuide}>
        <section className="panel training-add-panel"><div className="panel-header"><h2>Build your voice dataset</h2><Mic2 size={18}/></div><div className="panel-content">
          <div className="training-entry-routes" data-guide-navigation onClickCapture={()=>setDatasetGuide('entry')} role="group" aria-label="Add training recordings"><button type="button" className="button" data-guide-entry="record" aria-pressed={entryRoute==='record'} disabled={captureActive||uploading} onClick={()=>setEntryRoute('record')}><Mic2 size={15}/>Record short clips</button><button type="button" className="button" data-guide-entry="upload" aria-pressed={entryRoute==='upload'} disabled={captureActive||uploading} onClick={()=>setEntryRoute('upload')}><Upload size={15}/>Upload WAV files</button></div>
          <div hidden={entryRoute!=='record'}>
          <p>Read each prompt exactly, then press Stop. Use one speaker in a quiet room.</p>
          <p className="muted">Recording in {trainingPrompts[promptLanguage].label}. Change the training language above before recording.</p>
          <div className="sample-prompts"><span className="eyebrow">SOMETHING TO SAY</span>{(showAllPrompts?prompts:prompts.slice(0,3)).map((prompt, index) => <div key={prompt}><span>{String(index + 1).padStart(2, '0')}</span><p>{prompt}</p><button className="button" disabled={capturePending || (recordingPrompt !== null && recordingPrompt !== index)} onClick={() => void recordPrompt(index)} aria-label={recordingPrompt === index ? `Stop recording prompt ${index + 1}` : `Record prompt ${index + 1}`}>{recordingPrompt === index ? <Square size={14}/> : <Mic2 size={14}/>} {recordingPrompt === index ? 'Stop' : 'Record'}</button></div>)}{recordingPrompt !== null && <div role="status"><span className="status-dot online"/><p>Recording prompt {recordingPrompt + 1}. Read it exactly, then press Stop.</p><meter aria-label="Microphone level" min={0} max={1} value={Math.min(1, recordLevel * 4)}/></div>}</div>
          <button className="text-button" type="button" onClick={()=>setShowAllPrompts(value=>!value)}>{showAllPrompts?'Show fewer starter prompts':'Show all 8 starter prompts'}</button>
          </div>
          {capturePending&&recordingPrompt===null&&<p className="notice" role="status">Waiting for microphone access. Check your browser's microphone permission prompt and choose Allow to start recording.</p>}
          {microphoneIssue&&<div className="notice training-microphone-help" role="alert"><strong>{microphoneIssue.title}</strong><p>{microphoneIssue.message} Your pending recordings and their words are kept. Try the Record button again after fixing microphone access, or add an existing WAV.</p><button type="button" className="button small" disabled={uploading||captureActive} onClick={()=>{setEntryRoute('upload');trainingUpload.current?.click();}}>Choose WAV files instead</button></div>}
          <div hidden={entryRoute!=='upload'} className={`upload-zone ${dragging ? 'dragging' : ''}`} onDragOver={event => { event.preventDefault(); if (!uploading) setDragging(true); }} onDragLeave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) setDragging(false); }} onDrop={event => void dropSamples(event)}>
            <FolderOpen size={25}/><strong>Already have short recordings?</strong><p>Drop WAV clips or a folder here. Matching filename.txt files supply the transcripts. Use the importer below for long recordings.</p>
            <label className="button">Choose folder<input className="sr-only" disabled={uploading} type="file" multiple {...({ webkitdirectory: '' } as Record<string, string>)} onChange={event => { const files = Array.from(event.target.files ?? []); event.target.value = ''; void folderFiles(files).catch(error => notify(errorMessage(error), true)); }}/></label>
            <label className="text-button">Or choose individual WAV files<input ref={trainingUpload} className="sr-only" disabled={uploading} type="file" multiple accept=".wav" onChange={event => { const files = Array.from(event.target.files ?? []); event.target.value = ''; void folderFiles(files).catch(error => notify(errorMessage(error), true)); }}/></label>
          </div>
          {samples.length > 0 && <div className="sample-transcripts">{samples.map(sample => <article key={sample.id} className="reference-card" data-testid="pending-training-sample"><div className="section-row"><strong>{sample.file.name}</strong><button className="button small" aria-label={`Remove ${sample.file.name}`} disabled={uploading} onClick={() => setSamples(current => current.filter(item => item.id !== sample.id))}><Trash2 size={13}/>Remove</button></div><RecordingPlayer file={sample.file}/><label>Recording language for {sample.file.name}<select aria-label={`Recording language for ${sample.file.name}`} disabled={uploading} value={sample.language_id||promptLanguage} onChange={event=>setSamples(current=>current.map(item=>item.id===sample.id?{...item,language_id:event.target.value as keyof typeof trainingPrompts}:item))}>{Object.entries(trainingPrompts).map(([id,item])=><option key={id} value={id}>{item.label}</option>)}</select></label><label>Exact transcript for {sample.file.name}<textarea disabled={uploading} required maxLength={5000} value={sample.transcript} placeholder="Type exactly what is spoken in this clip" onChange={event => setSamples(current => current.map(item => item.id === sample.id ? { ...item, transcript: event.target.value, error: undefined } : item))}/></label>{sample.error && <p role="alert" className="notice">{sample.error}</p>}{currentUpload === sample.id && <p role="status">Adding this recording...</p>}</article>)}<button className="button primary" disabled={!health || uploading} onClick={() => void upload()}>{uploading ? <LoaderCircle size={15} className="spin"/> : <Upload size={15}/>} {uploading ? 'Adding recordings...' : `Add ${samples.length} recordings`}</button></div>}
          {batchProgress && <div className="notice" role="status"><p>{batchProgress.completed} of {batchProgress.total} recordings checked - {batchProgress.added} added.</p><progress max={batchProgress.total} value={batchProgress.completed} aria-label="Recording upload progress"/>{uploading && <button className="button small spaced" disabled={stopRequested} onClick={() => { stopBatch.current = true; setStopRequested(true); }}>{stopRequested ? 'Stopping after this recording...' : 'Stop after current recording'}</button>}</div>}
        </div></section>
        <section className="panel training-selection-panel"><div className="panel-header"><h2>Choose your recordings</h2><span className="count-badge">{chosenCount} selected · {distinctTranscripts} different texts</span></div><div className="panel-content">
          {references.length > 0 && <div className="training-references">{references.map(item => <label className="training-reference" key={item.id}><input type="checkbox" disabled={!item.transcript.trim()} checked={selected.includes(item.id)} onChange={event => setSelected(current => event.target.checked ? [...current, item.id] : current.filter(id => id !== item.id))}/><span><strong>{item.name}</strong><small>{item.duration.toFixed(1)}s{item.language_id?` · ${item.language_id}`:''} · {item.transcript || 'An exact transcript is required'}</small></span></label>)}</div>}
          <div className="section-row spaced"><h3>Imported datasets</h3><button className="icon-button" disabled={!online || datasetsLoading} aria-label="Refresh training datasets" onClick={() => void loadDatasets()}><RefreshCw size={14} className={datasetsLoading ? 'spin' : ''}/></button></div>
          {datasetsLoading && !datasets.length && <p role="status" className="muted">Loading your training recordings…</p>}
          {datasetsError && <div className="notice" role="alert"><p>{datasetsError}</p><button className="button small" disabled={!online || datasetsLoading} onClick={() => void loadDatasets()}>Retry loading datasets</button></div>}
          {datasets.map(dataset => <article className="voice-card" key={dataset.id} data-testid={`training-dataset-${dataset.id}`}>
            <label className="training-reference"><input type="checkbox" checked={selectedDatasets.includes(dataset.id)} aria-label={`Use dataset ${dataset.name}`} onChange={event => setSelectedDatasets(current => event.target.checked ? [...current, dataset.id] : current.filter(id => id !== dataset.id))}/><span><strong>{dataset.name}</strong><small>{dataset.clip_count} clips · {dataset.duration.toFixed(1)}s · {dataset.alignment === 'clip-transcript' ? 'Exact clip transcript' : `${dataset.alignment.toUpperCase()} boundaries`}</small></span></label>
            <details><summary>Review {dataset.clip_count} clips</summary><p className="muted">Listen and check that each transcript matches its audio.</p>{dataset.clips.map(clip => <div className="reference-card spaced" key={clip.id}><div className="section-row"><strong>{clip.name}</strong><small>{clip.duration.toFixed(2)}s</small></div><audio controls preload="none" src={mediaUrl(clip.url)} aria-label={`Training clip ${clip.name}`}/><p>{clip.transcript}</p>{clip.quality?.warnings.map(warning => <p className="notice" key={warning}>{warning}</p>)}</div>)}</details>
          </article>)}
          {!references.length && !datasets.length && !datasetsLoading && <Empty title="Start with your first recording" text="Record a prompt, add short WAV clips, or import an aligned reading session below."/>}
          <div className="info-banner"><ShieldCheck size={17}/><p>{chosenCount >= 3 ? `${chosenCount} clips · ${chosenDuration.toFixed(0)} seconds of speech selected.` : `Choose ${Math.max(0, 3 - chosenCount)} more clip${chosenCount === 2 ? '' : 's'} to continue.`}</p></div>
          {continueProblems.length>0&&<div className="training-readiness-list" id="training-continue-reasons" role="status"><strong>Before continuing</strong><ul>{continueProblems.map(reason=><li key={reason}>{reason}</li>)}</ul></div>}
          <button className="button primary" disabled={continueProblems.length>0} aria-describedby={continueProblems.length?"training-continue-reasons":undefined} onClick={() => goToStep(2)}>Continue to setup <ArrowRight size={15}/></button>
          {chosenCount > 1000 && <p className="notice">Select at most 1,000 training clips for one session.</p>}
        </div></section>
<details className="training-aligned-route" data-guide-navigation onClickCapture={()=>setDatasetGuide('import')} open={Boolean(importRequest.receipt||importRequest.error)}><summary>Import a long recording with timed transcripts</summary>      <section className="panel training-import-panel"><div className="panel-header"><h2>Import an aligned recording</h2><FolderOpen size={18}/></div><form className="panel-content" key={importFormVersion} onSubmit={event => void importDataset(event)}>
        <p>Bring a longer reading session with an SRT or JSON transcript whose timestamps match the speech. Mymio slices the supplied boundaries into 0.3–30 second clips without guessing where words were spoken.</p>
        <fieldset className="form-grid training-import-fields" disabled={datasetImporting||!importRequest.ready}>
          <label>Training recording name<input required maxLength={80} value={datasetName} placeholder="e.g. Evening reading session" onChange={event => setDatasetName(event.target.value)}/></label>
          <label>Training WAV file<input aria-label="Training WAV file" required type="file" accept=".wav,audio/wav" onChange={event => setDatasetFile(event.target.files?.[0] ?? null)}/><small>Uncompressed integer PCM WAV · up to 256 MB and 30 minutes.</small></label>
          <label>Training transcript format<select aria-label="Training transcript format" value={datasetMode} onChange={event => setDatasetMode(event.target.value as 'aligned' | 'clip')}><option value="aligned">Aligned SRT or JSON manifest</option><option value="clip">One short clip with an exact transcript</option></select></label>
          {datasetMode === 'aligned' ? <label>Aligned transcript manifest<input aria-label="Aligned transcript manifest" required type="file" accept=".srt,.json" onChange={event => setDatasetManifest(event.target.files?.[0] ?? null)}/><small>UTF-8 SRT or JSON · up to 2 MB · ordered, non-overlapping cues.</small></label> : <label>Exact training clip transcript<textarea aria-label="Exact training clip transcript" required maxLength={5000} value={datasetTranscript} onChange={event => setDatasetTranscript(event.target.value)} placeholder="Type exactly what is spoken in this clip"/><small>This mode accepts a single clip of 0.3–30 seconds.</small></label>}
        </fieldset>
        <details className="spaced"><summary>Preparing an aligned transcript</summary><p className="muted">Export matching SRT subtitles from your editor, or provide JSON segments with start and end times in seconds and the exact spoken text. Review the boundaries so each clip includes the complete phrase. Segment timing is supplied by you; Mymio does not automatically align a long transcript.</p><pre className="code-snippet">{JSON.stringify({segments:[{start:0,end:4.2,text:trainingPrompts[promptLanguage].prompts[0],language_id:promptLanguage}]},null,2)}</pre></details>
        {importRequest.error&&<p className="notice" role="status">{importRequest.error} Your selected files and transcript are kept here so you can correct them.</p>}
        <button className="button primary spaced" type="submit" disabled={!importRequest.ready||datasetImporting||importProblems.length>0} aria-describedby={importProblems.length?'training-import-reasons':undefined}>{datasetImporting ? <LoaderCircle className="spin" size={15}/> : <Upload size={15}/>} {datasetImporting ? 'Preparing training clips…' : 'Import training recording'}</button>
        {importProblems.length>0&&<div className="training-readiness-list" id="training-import-reasons"><strong>To import this recording</strong><ul>{importProblems.map(reason=><li key={reason}>{reason}</li>)}</ul></div>}
      </form></section>
</details>
      <details className="training-storage-help"><summary>Where are my recordings and setup saved?</summary><p>Setup choices and saved recording selections are kept in this browser. Add pending audio before leaving; uploaded references and imported datasets are kept in your local workspace.</p></details>
      </div>

    </>}
    <div hidden={step!==1}><details className="training-advice-route"><summary>Recording advice and data preparation</summary><FineTuningGuide adviceOnly language={promptLanguage} onLanguageChange={setPromptLanguage} disabled={captureActive||uploading||datasetImporting||starting}/></details></div>
    {step === 2 && <section className="panel"><div className="panel-header"><h2>Fine-tune your OmniVoice adapter</h2><Cpu size={18}/></div><div className="panel-content">
      <fieldset className="fine-tuning-setup-fields" disabled={starting || running}>
        <label>Adapter name<input maxLength={80} value={name} onChange={event => setName(event.target.value)}/></label>
        <label>Base OmniVoice model<select aria-label="Base OmniVoice model" aria-describedby="training-base-model-help" value={checkpoint} onChange={event=>setCheckpoint(event.target.value)}><option value="">Choose an installed base model</option>{checkpoint&&!ready.some(model=>model.id===checkpoint)&&<option value={checkpoint} disabled>Saved base model unavailable</option>}{ready.map(model=><option key={model.id} value={model.id}>{model.name}</option>)}</select><small id="training-base-model-help">Start from an installed base model. Your new adapter is saved separately. <Link href="/models/">Manage models <ArrowRight size={12}/></Link></small></label>
        <label>Training epochs<input aria-label="Training epochs" type="number" min={1} max={1000} value={epochsText} aria-invalid={!epochsValid} onChange={event => {const value=event.target.value;setEpochsText(value);const number=Number(value);if(value.trim()&&Number.isInteger(number)&&number>=1&&number<=1000)setEpochs(number);}}/><small>One epoch reads your dataset once. Start small to test the workflow.</small></label>
        <p className="muted">{chosenCount} clips selected · {chosenDuration.toFixed(0)} seconds of speech.</p>
      </fieldset>
      {!health?.training_available && <p className="notice">Model training is unavailable on this setup. <Link href="/settings/#processing">Manage processing in Settings <ArrowRight size={12}/></Link></p>}
      <p className="muted">A separate LoRA adapter is saved for your voice. Working audio is converted to mono 24 kHz. This guided trainer starts a new adapter; it does not resume optimizer state. Runs stop at a two-hour limit or when measured progress predicts the remaining work would exceed it. An ETA appears after completed updates; a completion time is not guaranteed.</p>
      <details className="fine-tuning-lora-settings"><summary>Advanced LoRA settings</summary><p>Defaults follow OmniVoice’s LoRA recipe. Higher rank adds adapter capacity and memory use; it does not guarantee a better voice. Only adapter and audio input/output layers are trained.</p><fieldset className="form-grid training-import-fields" disabled={starting||running}>
        <label className="check-label"><input type="checkbox" checked={reserveSentence} onChange={event=>setReserveSentence(event.target.checked)}/>Reserve a sentence for listening after training</label><small>With at least four different sentences, Mymio can keep every take of one sentence out of training. The dataset check shows which sentence.</small>
        <label>LoRA rank<input aria-label="LoRA rank" type="number" min={4} max={64} step={1} value={loraRank} onChange={event=>setLoraRank(event.target.value)}/><small>4–64 · default 16</small></label>
        <label>LoRA alpha<input aria-label="LoRA alpha" type="number" min={1} max={128} step={1} value={loraAlpha} onChange={event=>setLoraAlpha(event.target.value)}/><small>Adapter scaling · default 32</small></label>
        <label>LoRA dropout<input aria-label="LoRA dropout" type="number" min={0} max={.3} step={.01} value={loraDropout} onChange={event=>setLoraDropout(event.target.value)}/><small>0–0.3 · default 0.05</small></label>
        <label>Learning rate<input aria-label="Learning rate" type="number" min={.000001} max={.001} step="any" value={learningRate} onChange={event=>setLearningRate(event.target.value)}/><small>0.000001–0.001 · default 0.0001</small></label>
      </fieldset><button className="button small spaced" type="button" disabled={starting||running} onClick={()=>{setLoraRank('16');setLoraAlpha('32');setLoraDropout('0.05');setLearningRate('0.0001');}}>Restore LoRA defaults</button></details>
      <section className="fine-tuning-dataset-check" aria-labelledby="dataset-check-heading"><h3 id="dataset-check-heading">Check before training</h3><p>Check the selected clips, transcript variety and language labels. This runs locally without loading a speech model and also works on CPU.</p><button className={`button${!checkedCurrent?' primary':''}`} type="button" disabled={!online||checking||!epochsValid||!loraValid||captureActive||uploading||datasetImporting} onClick={()=>void checkDataset()}>{checking?<LoaderCircle className="spin" size={15}/>:<ShieldCheck size={15}/>} {checking?'Checking dataset…':'Check dataset'}</button>
        {checkError&&<p className="notice" role="alert">{checkError}</p>}
        {preflight&&<div className="fine-tuning-check-results" role="status"><strong>{!checkedCurrent?'Setup changed — check again':preflight.ready?'Dataset check complete':'Dataset needs attention'}</strong><p>{preflight.clip_count} clips · {preflight.distinct_transcripts} different transcripts · {(preflight.duration_seconds/60).toFixed(1)} minutes · {preflight.language_ids.join(', ')||'No language labels'}</p>{preflight.evaluation_sentence&&<p>Reserved for evaluation ({preflight.reserved_count} takes): {preflight.evaluation_sentence}</p>}{!checkedCurrent&&<p className="muted">The result below belongs to the previous selection or settings.</p>}<ul>{preflight.issues.map((issue,index)=><li key={`${issue.code}-${index}`}><strong>{issue.severity==='error'?'Fix before training':'Suggestion'}:</strong> {issue.message}</li>)}</ul></div>}
        {Boolean(preflight?.samples?.length)&&<details><summary>Language used for each recording</summary><ul>
          {preflight?.samples?.map(sample=><li key={sample.id}><strong>{sample.name}</strong> · {sample.language_id ? trainingLanguageNames.of(sample.language_id) : 'Language needed'}{sample.language_source && ` · ${sample.language_source}`}</li>)}
        </ul></details>}
      </section>
      {startProblems.length>0&&<div className="training-readiness-list" id="training-start-reasons" role="status"><strong>Before starting training</strong><ul>{startProblems.map(reason=><li key={reason}>{reason}</li>)}</ul></div>}
      <div className="section-row training-stage-actions"><button className="button" onClick={() => goToStep(1)}><ChevronLeft size={15}/> Recordings</button><button className={`button${checkedCurrent&&startProblems.length===0?' primary':''}`} disabled={!trainingRequest.ready||starting||startProblems.length>0} aria-describedby={startProblems.length?'training-start-reasons':undefined} onClick={() => void start()}>{starting ? <LoaderCircle className="spin" size={15}/> : <GraduationCap size={15}/>} {running ? 'Training already running' : 'Start training'}</button></div>
    </div></section>}
    {step === 3 && <section className="panel"><div className="panel-header"><h2>Your training sessions</h2><GraduationCap size={18}/></div><div className="panel-content">
      {trainingJobs.map(job => <JobProgress job={job} key={job.id} onUpdate={addJob}/>)}{!trainingJobs.length&&<Empty title="No training sessions yet" text="Prepare your recordings, check the dataset and start a LoRA session when a compatible GPU is available."/>}
      <p className="muted">Keep Mymio Heart running during training. Remaining time appears after several completed updates. Saving time varies with your drive. Finished adapters appear in Speech models; closing Heart interrupts training.</p>
      <div className="section-row training-stage-actions">{running?<><p role="status">Training is in progress. Compare your voice after it finishes.</p><Link className="button" href="/models/">Open Speech models <ArrowRight size={15}/></Link></>:trainedAdapter?<><Link className="button" href="/models/">Open Speech models <ArrowRight size={15}/></Link><button className="button primary" type="button" onClick={()=>goToStep(4)}>Compare your new voice <ArrowRight size={15}/></button></>:<><button className="button primary" type="button" onClick={()=>goToStep(chosenCount>=3&&distinctTranscripts>=3?2:1)}>{chosenCount>=3&&distinctTranscripts>=3?'Return to training setup':'Prepare your recordings'}<ArrowRight size={15}/></button><button className="button" type="button" onClick={()=>goToStep(4)}>Listen to the original voice<ArrowRight size={15}/></button></>}</div>
    </div></section>}
    {draftLoaded&&<div hidden={step!==4}><FineTuningEvaluation languageId={promptLanguage} trainingActive={running}/></div>}
    </div>
  </div>;
}


export function Settings() {
  const { health, checkpoints, refresh, notify } = useHeart();
  const origin = useHeartOrigin();
  const [refreshing, setRefreshing] = useState(false);
  const reconnect = async () => { setRefreshing(true); try { await refresh(); notify('Connection check finished.'); } finally { setRefreshing(false); } };
  const readyModels = checkpoints.filter(isReadyVoiceCheckpoint).length;
  const speechReady=speechRuntimeAvailable(health,checkpoints);
  const omniReady=speechRuntimeAvailable(health,checkpoints,'omnivoice');
  const fishReady=speechRuntimeAvailable(health,checkpoints,FISH_DRAMA3_CHECKPOINT);
  const readyEngines=[...(omniReady?['OmniVoice']:[]),...(fishReady?['Fish Audio Drama 3']:[])];
  return <>
    <PageHeading eyebrow="YOUR LOCAL WORKSPACE" title="Settings" description="Manage the shared engine, performance, speech defaults and local data." icon={Cpu}/>
    <SettingsSections connection={
      <><SetupContinuation/>
      <section id="workspace-status" className="panel"><div className="panel-header"><h2>Local engine</h2><span className={`tag ${health ? 'success' : ''}`}>{health ? 'Workspace connected' : 'Offline'}</span></div><div className="panel-content">
        <dl className="settings-list"><div><dt>Speech runtime</dt><dd>{readyEngines.length ? `${readyEngines.join(' and ')} available` : health ? 'Setup needs attention' : 'Connect to check'}</dd></div><div><dt>Speech models</dt><dd>{readyModels ? `${readyModels} installed` : <Link href="/models/">Open Speech models</Link>}</dd></div>{health?.ffmpeg_available !== undefined && <div><dt>Audio tools</dt><dd>{health.ffmpeg_available ? 'Available' : 'FFmpeg missing - repair setup'}</dd></div>}</dl>
        {health?.message && (omniReady||!speechReady) && <p className="notice" role="alert">{health.message}</p>}
        {!health && <p className="notice">Start Yap! from the desktop shortcut to reconnect. Saved recordings and models stay in your workspace.</p>}
        {health && !speechReady && <div className="notice"><strong>Repair speech setup</strong><p>You can keep managing your workspace. Save your work before repair. Choose Quit MyMio Core from the tray, then Setup / repair in the Yap! launcher. On Mac, reopen setup.command. Keep your chosen processing device or select CPU if GPU acceleration is unavailable.</p></div>}
        <button className="button" disabled={refreshing} onClick={() => void reconnect()}><RefreshCw size={15} className={refreshing ? 'spin' : ''}/>Check connection</button><details data-advanced className="settings-technical"><summary>Technical connection details</summary><p>Local address: <code>{origin}</code></p><a className="button small" href={`${origin}/docs`} target="_blank" rel="noreferrer">API reference <ExternalLink size={14}/></a></details>
      </div></section></>
    } data={
      <section id="local-data" className="panel"><div className="panel-header"><h2>Your local data</h2><ShieldCheck size={18}/></div><div className="panel-content"><p>Reference audio, generated speech, and trained checkpoints are saved in your local <code>data/</code> folder. The shared engine listens on your computer’s loopback address.</p><p>Setup downloads software and model files. After the required models are cached, synthesis runs on your device. No cloud speech account is required.</p><p>Unfinished My Voices recordings are kept separately in this browser for up to 7 days. Download the WAV if you need a portable backup. Training setup choices are kept in this browser; add pending clips to save their audio in the workspace.</p><p className="muted">Yap! by Mymio · {MYMIO_RELEASE_TAG}</p></div></section>
    } setup={
    <section id="setup-help" className="panel"><div className="panel-header"><h2>Start without a terminal</h2><FolderOpen size={18}/></div><div className="panel-content"><p>Save your work and choose <strong>Quit MyMio Core</strong> in the tray menu. On Windows, open the Yap! launcher and choose <strong>Setup / repair</strong>. On Mac, reopen <code>setup.command</code>.</p><div data-advanced className="settings-setup-platforms"><div><h3>Windows</h3><p>Open the <code>Yap!</code> desktop shortcut or <code>Open Yap!.cmd</code> in the extracted folder. For a new installation, run <code>setup.bat</code> in that folder.</p></div><div><h3>macOS</h3><p>Open <code>setup.command</code>. If Python is missing, finish the official Python installer that opens, then run setup again. macOS may request permission to open downloaded software.</p></div></div><p data-advanced>Choose whether to install OmniVoice and its multilingual model in the setup window. The full engine downloads several GB. The tray menu opens your workspace and quits Heart.</p><p className="muted">Export WAV audio and SRT or VTT subtitles from Studio to bring your voice into your video editor or audio workstation.</p></div></section>
    }/>
  </>;
}
