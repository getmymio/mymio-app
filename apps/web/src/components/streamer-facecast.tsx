'use client';

import {Camera,ExternalLink,Monitor,Sparkles} from 'lucide-react';
import {appUrl} from '@/lib/application';
import {FacecastGameTools} from './facecast-scoreboard';
import './streamer-facecast.css';

const facecast=appUrl('live','/facecast/index.html');

export function StreamerFacecast(){
  return <div className="streamer-facecast">
    <div className="streamer-facecast-actions">
      <section className="panel" aria-labelledby="facecast-camera-heading">
        <div className="panel-header"><h3 id="facecast-camera-heading"><Camera size={17}/> Avatar camera</h3></div>
        <div className="panel-content">
          <p>Pick an avatar and check that it follows your camera or microphone.</p>
          <a className="button primary" href={facecast} target="_blank" rel="noopener noreferrer">
            Open Facecast <ExternalLink size={14} aria-hidden="true"/>
          </a>
          <details>
            <summary>Use your existing OBS camera</summary>
            <p>In OBS, add a <strong>Video Capture Device</strong> if you need a webcam source. In the Controls dock, open the gear next to <strong>Start Virtual Camera</strong>. Set <strong>Output Type</strong> to <strong>Source</strong>, select your webcam, and start the virtual camera. Choosing the webcam source keeps the Facecast output out of its own camera feed.</p>
            <p>In Facecast, open <strong>Tracking</strong> and select <strong>OBS Virtual Camera</strong> under <strong>Camera source</strong>. Use <strong>Refresh cameras</strong> if needed, then select <strong>Start camera</strong>.</p>
          </details>
        </div>
      </section>
      <section className="panel" aria-labelledby="facecast-interactions-heading">
        <div className="panel-header"><h3 id="facecast-interactions-heading"><Sparkles size={17}/> Viewer interactions</h3></div>
        <div className="panel-content">
          <p>Choose effects viewers can trigger with donations or channel points, and test how they look on your avatar.</p>
          <a className="button" href={facecast+'?tab=interactions'} target="_blank" rel="noopener noreferrer">
            Viewer interactions <ExternalLink size={14} aria-hidden="true"/>
          </a>
          <p>Use <strong>Play preview</strong> to test privately in Facecast, or <strong>Preview in OBS</strong> to show the effect on your current OBS output. Turn on <strong>Track hands</strong> in Tracking for catching and holding the water bottle. Gestures work with the avatar or camera effects in OBS.</p>
        </div>
      </section>
    </div>
    <FacecastGameTools/>
    <section className="panel" aria-labelledby="facecast-obs-heading">
      <div className="panel-header"><h3 id="facecast-obs-heading"><Monitor size={17}/> OBS Browser Source</h3></div>
      <div className="panel-content">
        <p>Open Output settings in the browser where you picked your avatar. Choose <strong>Use in OBS</strong>, then <strong>Copy avatar URL</strong>.</p>
        <a className="button primary" href={facecast+'?tab=output'} target="_blank" rel="noopener noreferrer">
          Output settings <ExternalLink size={14} aria-hidden="true"/>
        </a>
        <p>Paste the link into an OBS Browser Source with <strong>Local file</strong> unchecked and the size set to <strong>1280 × 720</strong>. If you already added the source, open its properties and select <strong>Refresh cache of current page</strong>. Keep Mymio Live running while you use the source.</p>
        <p>Start tracking in your regular Facecast tab. The OBS avatar follows it automatically. If movement pauses when you switch tabs, keep Facecast visible in a separate window.</p>
        <details>
          <summary>Other ways to capture Facecast</summary>
          <p>To track directly in OBS, right-click the source and choose <strong>Interact</strong>. Move to the lower-right corner and select <strong>Start camera</strong>.</p>
          <p>If you have trouble setting up the Browser Source, start tracking in Facecast, choose <strong>Chroma Key Green</strong> and <strong>Open capture view</strong>, then add the window to OBS with <strong>Window Capture</strong> and a <strong>Chroma Key</strong> filter.</p>
        </details>
      </div>
    </section>
  </div>;
}
