'use client';

import {Camera,ExternalLink,Layers,Palette,ScanFace} from 'lucide-react';
import {addOnsHref, canOpenAddOn, type Extension} from '@/lib/add-ons';
import {appUrl} from '@/lib/application';
import {useAddOns} from './add-ons-context';
import {useHeart} from './heart-context';
import {CameraStudio} from './camera-studio';
import {FacecastGameTools} from './facecast-scoreboard';
import './streamer-facecast.css';

function FacecastAvailability({extension, version, checking}: {extension?: Extension; version: 'V1' | 'V2'; checking: boolean}) {
  const id = version === 'V1' ? 'facecast-v1' : 'facecast-v2';
  const message = extension?.restart_required ? 'Reopen Yap! to finish activating this add-on.'
    : extension?.status === 'installing' ? 'Installation is in progress.'
    : extension?.status === 'available' ? 'Install this add-on to use its avatar and camera tools.'
    : extension?.status === 'error' ? 'Installation needs attention.'
    : checking ? 'Checking availability…' : 'Check availability in Add-ons.';

  return <section className="panel facecast-entry-card" aria-label={`Facecast ${version}`}>
    <div className="facecast-entry-heading">
      <span className="facecast-entry-icon"><ScanFace size={26} aria-hidden="true"/></span>
      <div><h3>Facecast {version}</h3><p>{message}</p></div>
    </div>
    <div className="facecast-entry-actions">
      <a className="button primary" href={`${addOnsHref}#extension-${id}`}>Manage Facecast {version}</a>
    </div>
  </section>;
}

export function StreamerFacecast(){
  const {extensions, loadError} = useAddOns();
  const {health} = useHeart();
  const v1 = extensions?.find(item=>item.id==='facecast-v1');
  const v2 = extensions?.find(item=>item.id==='facecast-v2');
  const facecast = v1 && canOpenAddOn(v1) ? v1.open_path : null;
  const cameraEffects = facecast + '?workspace=effects';
  const facecastV2 = v2 && canOpenAddOn(v2) ? v2.open_path : null;
  const checking = !extensions && !loadError;

  return <div className="streamer-facecast">
    <CameraStudio online={Boolean(health)}/>
    <a className="button" href={appUrl('live','/sandbox/?tab=guests')}><Camera size={16}/>Open video guest room</a>
    {facecast ? <div className="facecast-entry-grid" role="group" aria-label="Facecast V1">
      <section className="panel facecast-entry-card facecast-entry-avatar" aria-labelledby="facecast-avatar-heading">
        <div className="facecast-entry-heading">
          <span className="facecast-entry-icon"><ScanFace size={26} aria-hidden="true"/></span>
          <div>
            <h3 id="facecast-avatar-heading">Avatar studio</h3>
            <p>Open the Facecast V1 avatar library and creator.</p>
          </div>
        </div>
        <div className="facecast-entry-actions">
          <a className="button primary" href={facecast} target="_blank" rel="noopener noreferrer">Open avatar studio <ExternalLink size={14} aria-hidden="true"/></a>
          <a className="button" href={facecast+'?tab=output'} target="_blank" rel="noopener noreferrer">Avatar OBS output <ExternalLink size={14} aria-hidden="true"/></a>
        </div>
        <details className="facecast-entry-help">
          <summary>Set up the avatar in OBS</summary>
          <ol>
            <li>Choose an avatar and start your camera or microphone in <strong>Tracking</strong>.</li>
            <li>In <strong>Output</strong>, choose <strong>Use in OBS</strong>, then <strong>Copy avatar URL</strong>.</li>
            <li>Add a <strong>1280 × 720 Browser Source</strong> in OBS. Leave <strong>Local file</strong> unchecked and paste the URL.</li>
          </ol>
          <p>Keep Facecast open while streaming. If tracking pauses, keep its window visible. To track directly in OBS, open <strong>Interact</strong> on the source and select <strong>Start camera</strong> in the lower-right corner.</p>
          <p>For Window Capture, choose <strong>Chroma Key Green</strong> and <strong>Open capture view</strong> in Facecast, then add a <strong>Chroma Key</strong> filter in OBS.</p>
        </details>
      </section>
      <section className="panel facecast-entry-card facecast-entry-effects" aria-labelledby="facecast-effects-heading">
        <div className="facecast-entry-heading">
          <span className="facecast-entry-icon"><Layers size={26} aria-hidden="true"/></span>
          <div>
            <h3 id="facecast-effects-heading">Camera effects</h3>
            <p>Keep your real camera on screen and layer interactive viewer effects over it in OBS.</p>
          </div>
        </div>
        <div className="facecast-entry-actions">
          <a className="button primary" href={cameraEffects} target="_blank" rel="noopener noreferrer">Open camera effects <ExternalLink size={14} aria-hidden="true"/></a>
          <a className="button" href={cameraEffects+'&tab=effects-output'} target="_blank" rel="noopener noreferrer">Effects OBS output <ExternalLink size={14} aria-hidden="true"/></a>
        </div>
        <details className="facecast-entry-help">
          <summary>Set up viewer effects in OBS</summary>
          <ol>
            <li>Use <strong>Play preview</strong> to test an effect privately in Facecast.</li>
            <li>Copy the transparent URL from <strong>OBS output</strong>. Add it as a <strong>1280 × 720 Browser Source</strong> above your camera and line up its centre with you.</li>
            <li>Use <strong>Viewer inputs</strong> to enable donation tags or map Twitch rewards.</li>
          </ol>
          <p>Start your camera in <strong>Tracking</strong> if you want to duck. Enable <strong>Track hands</strong> to catch objects. <strong>Preview in OBS</strong> plays the effect on your source and can be seen on air.</p>
        </details>
      </section>
    </div> : <FacecastAvailability extension={v1} version="V1" checking={checking}/>}
    {facecastV2 ? <section className="panel facecast-entry-card" aria-labelledby="facecast-v2-heading">
      <div className="facecast-entry-heading">
        <span className="facecast-entry-icon"><Palette size={26} aria-hidden="true"/></span>
        <div>
          <h3 id="facecast-v2-heading">Facecast V2</h3>
          <p>Compare avatar art styles, preview expressions and head movement, then publish to OBS.</p>
        </div>
      </div>
      <div className="facecast-entry-actions">
        <a className="button primary" href={facecastV2+'?tab=avatar'} target="_blank" rel="noopener noreferrer">Open V2 avatar studio <ExternalLink size={14} aria-hidden="true"/></a>
        <a className="button" href={facecastV2+'?workspace=effects'} target="_blank" rel="noopener noreferrer">Open V2 camera effects <ExternalLink size={14} aria-hidden="true"/></a>
      </div>
    </section> : <FacecastAvailability extension={v2} version="V2" checking={checking}/>}
    <FacecastGameTools/>
    <details className="panel facecast-entry-shared-help facecast-entry-help">
      <summary>Use a webcam already open in OBS</summary>
      <p>In OBS, open the gear next to <strong>Start Virtual Camera</strong>. Set <strong>Output Type</strong> to <strong>Source</strong> and choose your physical webcam. This keeps the Facecast output out of its own camera feed.</p>
      <p>Start the virtual camera, then choose <strong>OBS Virtual Camera</strong> under <strong>Tracking → Camera source</strong> in Facecast. Use <strong>Refresh cameras</strong> if needed.</p>
      <p>To reload an existing Facecast Browser Source, open its properties in OBS and select <strong>Refresh cache of current page</strong>.</p>
      <p>Keep Yap! running while OBS uses a Facecast source.</p>
    </details>
  </div>;
}
