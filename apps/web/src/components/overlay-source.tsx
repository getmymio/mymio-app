'use client';
import {useInterfaceMode} from './interface-mode';

import { ArrowDownToLine, Check, Copy, ExternalLink, Monitor, Radio, Volume2 } from 'lucide-react';
import { saveFile, type Appearance } from '@/lib/api';
import { appUrl } from '@/lib/application';
import { useHeartOrigin } from '@/lib/use-heart-origin';
import { useEffect, useMemo, useRef, useState } from 'react';
import { useHeart } from './workspace';
import {useStreamer} from '@/lib/streamer-context';
import Link from './app-link';
import {OBSControls} from './obs-scenes';
import {ProcessGuide} from './process-guide';

function wrapper(source: string, appearance: Appearance, followRules:boolean) {
  const description = `Overlay bounds: ${appearance.width} x ${appearance.height ?? 420}px; position ${appearance.position_x ?? 50}%, ${appearance.position_y ?? 50}%.`;
  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <title>Mymio stream overlay</title>
  <style>
    /* ${description} */
    /* ${followRules?'Uses the saved alert and donation styles.':'Includes a fixed copy of the design shown in the editor.'} */
    html, body { margin: 0; width: 100%; height: 100%; background: transparent; overflow: hidden; }
    #mymio-overlay { display: block; border: 0; width: 100vw; height: 100vh; }
  </style>
</head>
<body>
  ${followRules?`<iframe id="mymio-overlay" allow="autoplay" title="Mymio Live overlay" src="${source}"></iframe>`:`<iframe id="mymio-overlay" allow="autoplay" title="Mymio Live overlay"></iframe>
  <script>
    const overlayConfig = { source: ${JSON.stringify(source).replace(/</g, '\\u003c')} };
    overlayConfig.appearance = ${JSON.stringify(appearance, (key,value)=>key==='soundtrack'?undefined:value, 4).replace(/</g, '\\u003c')};
    const frame = document.getElementById('mymio-overlay');
    const sourceOrigin = new URL(overlayConfig.source).origin;
    const applyDesign = () => {
      frame.contentWindow.postMessage({
        type: 'mymio:overlay-design',
        appearance: overlayConfig.appearance
      }, sourceOrigin);
    };
    frame.addEventListener('load', applyDesign);
    window.addEventListener('message', event => {
      if (event.source === frame.contentWindow && event.origin === sourceOrigin
          && event.data && event.data.type === 'mymio:overlay-ready') applyDesign();
    });
    frame.src = overlayConfig.source;
  </script>`}
</body>
</html>`;
}

export function OverlaySource({ appearance, dirty, loaded }: { appearance: Appearance; dirty: boolean; loaded: boolean }) {
  const { notify, health } = useHeart();
  const {setup,acknowledgeSetup,obsSource,designDirty}=useStreamer();
  const [copied, setCopied] = useState('');
  const [copiedUrl,setCopiedUrl]=useState('');
  const [manualCopy,setManualCopy]=useState('');
  const [followRules,setFollowRules]=useState(true);
  const [codeOpen,setCodeOpen]=useState(false);
  const {advanced}=useInterfaceMode();
  const {source:pairing,ready,pending,error}=obsSource;
  const sourceField=useRef<HTMLInputElement>(null),snippetField=useRef<HTMLTextAreaElement>(null);
  const origin = useHeartOrigin();
  const source = `${origin.replace(/\/$/, '')}${appUrl('live', '/overlay/')}`;
  const obsUrl=ready?(pairing?.enabled ? source+'#playback='+pairing.source_token : source):'';
  const html = useMemo(() => advanced && codeOpen ? wrapper(source, appearance,followRules) : '', [advanced,codeOpen,source,appearance,followRules]);
  useEffect(()=>{setCopied('');setManualCopy('');},[obsUrl,html]);
  async function copy(value: string, label: string) {
    try { await navigator.clipboard.writeText(value); if(label==='Browser source URL')setCopiedUrl(value);setManualCopy('');setCopied(label); notify(`${label} copied.`); }
    catch {const field=label==='Browser source URL'?sourceField.current:snippetField.current;field?.focus();field?.select();setCopied('');setManualCopy(label);}
  }
  const manualCopyHint=<p role="status" className="source-small-note">The text is selected. Press Ctrl+C or use your device’s Copy action.</p>;
  const copiedCurrent=Boolean(obsUrl&&copiedUrl===obsUrl);
  const sourceGuide=[
    {icon:Copy,label:'Copy the overlay URL',detail:!health?'Start Mymio to get your saved URL.':error?'Reload settings below to recover your saved URL.':!ready?'Checking the saved URL on this computer.':'Copy the address below. Keep Mymio running while you stream.'},
    {icon:Monitor,label:'Add it in OBS',detail:'In your scene, open Sources, choose + then Browser. Paste the URL, set 1920 × 1080 and select OK.'},
    {icon:Radio,label:'Check a test alert',detail:'Send a dashboard test while OBS is off air. Look for the alert in OBS and listen if you chose a voice.'},
  ];
  return <section className="panel overlay-source-card" aria-label="OBS browser source">
    <div className="panel-title"><h2><Monitor size={16}/>Your browser source</h2><span className={`source-save-state ${loaded && !dirty ? 'saved' : ''}`}>{!loaded ? health ? 'Local preview' : 'Mymio offline' : dirty ? 'Unsaved draft' : 'Design saved'}</span></div>
    <div className="panel-content">
      {!setup.testChecked&&<ProcessGuide label="Set up an alert in OBS" steps={sourceGuide} current={setup.obsAdded?2:copiedCurrent?1:0} state={!health||error?'blocked':!ready?'working':'ready'}/>}
      <div className="source-url-label"><label htmlFor="overlay-browser-source-url">Browser source URL</label><div className="copy-field"><input ref={sourceField} id="overlay-browser-source-url" aria-label="Browser source URL" aria-describedby={dirty?'obs-draft-note':undefined} value={obsUrl} placeholder={!health?'Reconnect to Mymio to get the URL':error?'Reload to get the URL':'Checking your saved source…'} readOnly spellCheck={false} onFocus={event=>event.target.select()} onCopy={event=>{const field=event.currentTarget;if(obsUrl&&field.selectionStart===0&&field.selectionEnd===obsUrl.length)setCopiedUrl(obsUrl);}}/><button className="button small" aria-label="Copy browser source URL" aria-describedby={dirty?'obs-draft-note':undefined} disabled={!health||!ready} onClick={() => void copy(obsUrl, 'Browser source URL')}>{copiedCurrent ? <><Check size={16}/>Copied</> : <><Copy size={16}/>Copy URL</>}</button></div></div>
      {dirty&&<p id="obs-draft-note" className="source-publication-note has-draft" role="note">{designDirty?'OBS uses saved designs. Save changes to make this draft available on the same URL.':'OBS uses your saved alert settings. Save changes to update future alerts on the same URL.'}</p>}
      {manualCopy==='Browser source URL'&&manualCopyHint}
      {error&&<p className="field-error" role="alert">{error} <button className="button small" disabled={!health||pending!==null} onClick={()=>void obsSource.request()}>Reload settings</button></p>}
      <div className="source-dimensions"><span><small>Canvas width</small><strong>1920 <em>px</em></strong></span><span><small>Canvas height</small><strong>1080 <em>px</em></strong></span></div>
      <div className="source-audio-note"><Volume2 size={15}/><p>For spoken alerts, enable <strong>Control audio via OBS</strong> in the Browser Source properties. Check its meter in the OBS Audio Mixer when testing.</p></div>
      <label className="source-setup-confirmation"><input aria-label="I added this saved source in OBS" type="checkbox" checked={setup.obsAdded} disabled={!ready||!loaded||dirty||!setup.ready} onChange={event=>acknowledgeSetup('obs',event.target.checked)}/><span>I added this saved source in OBS.</span></label>
      {setup.obsAdded&&ready&&loaded&&!dirty&&(setup.testChecked?<p className="source-small-note">Test alert checked in OBS.</p>:<p><Link className="button" href="/streamer/?tab=dashboard&setup=test">Next: Check a test alert</Link> <span className="source-small-note">If you are streaming, viewers can see and hear this test.</span></p>)}
      <label className="check-label"><input type="checkbox" aria-label="Confirm voice playback from OBS" aria-describedby="obs-pairing-help" checked={typeof pending==='boolean'?pending:Boolean(pairing?.enabled)} disabled={!ready} onChange={event=>void obsSource.request(event.target.checked)}/>Confirm voice playback from OBS</label>
      <p id="obs-pairing-help" className="source-small-note">Optional. Turning this on creates a private URL for one OBS source to report when speech plays.</p>
      {ready&&pairing?.enabled&&<p role="status" className="source-small-note">Paste the updated URL above into one OBS Browser Source. <Link href="/streamer/?tab=queue#recent-playback">Recent queue activity</Link> will show when that source plays a voice. The preview link and HTML wrapper use the unpaired source.</p>}
      <div className="stream-context-actions"><OBSControls rules/></div>
      <details className="overlay-disclosure"><summary>Open the live browser source</summary>
        <p className="source-small-note">The page is transparent between alerts. Send a test from the Streamer dashboard to see it here. For a private donation test, use the <Link href="/sandbox/?tab=donation">Speech Sandbox</Link>.</p>
        <a className="button small" href={source} target="_blank" rel="noreferrer"><ExternalLink size={14}/>Open source</a>
      </details>
      <details data-advanced className="overlay-disclosure" onToggle={event=>setCodeOpen(event.currentTarget.open)}><summary>HTML file and embed code</summary><label className="check-label"><input type="checkbox" checked={followRules} onChange={event=>setFollowRules(event.target.checked)}/>HTML wrapper follows saved donation amount rules</label><p className="source-small-note">{followRules?'This file picks up future design changes after you save them.':'This file keeps the visuals shown in the editor. Download it again after changing the design. Voice, intro and background audio follow the alert’s saved rules.'}</p><div className="source-code-heading"><strong>HTML, CSS and JavaScript</strong><button className="icon-button" aria-label="Copy overlay snippet" disabled={!html} onClick={() => void copy(html, 'Overlay snippet')}>{copied === 'Overlay snippet' ? <Check size={16}/> : <Copy size={16}/>}</button></div>
      <textarea ref={snippetField} className="code-area source-code" aria-label="Overlay HTML CSS and JavaScript" value={html} readOnly spellCheck={false} rows={13}/>
      {manualCopy==='Overlay snippet'&&manualCopyHint}
      <div className="source-code-footer"><span>Draft bounds: {appearance.width} × {appearance.height ?? 420} px</span><button className="button small" disabled={!html} onClick={() => saveFile('mymio-overlay.html', html, 'text/html')}><ArrowDownToLine size={14}/>Download HTML wrapper</button></div>
      <p className="source-small-note">In OBS Browser Source properties, select <strong>Local file</strong>, choose your HTML file and set the canvas to 1920 × 1080. Use one alert source per scene so its audio plays once.</p></details>
    </div>
  </section>;
}
