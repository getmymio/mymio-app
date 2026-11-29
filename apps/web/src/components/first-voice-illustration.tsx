import {ArrowRight, AudioLines, Headphones, Mic, Type} from 'lucide-react';
import './first-voice-illustration.css';

/** A static example with a short illustrative animation. It never captures or plays audio. */
export function FirstVoiceIllustration() {
  return <figure className="first-voice-illustration">
    <figcaption className="sr-only">How a private voice preview works</figcaption>
    <ol>
      <li>
        <div className="fvi-scene fvi-record" aria-hidden="true">
          <Mic size={26}/><span className="fvi-wave">{[8,15,23,13,29,19,9].map((h,i)=><i key={i} style={{height:h}}/>)}</span>
        </div>
        <div><strong>Give it a voice</strong><p>In Add a voice, record a take, upload a WAV, or find a speaker in a video.</p></div>
        <ArrowRight className="fvi-arrow" size={14} aria-hidden="true"/>
      </li>
      <li>
        <div className="fvi-scene fvi-message" aria-hidden="true"><Type size={16}/><span>Thanks, chat!<i/></span></div>
        <div><strong>Give it new words</strong><p>Save your voice, then type a message in the sandbox.</p></div>
        <ArrowRight className="fvi-arrow" size={14} aria-hidden="true"/>
      </li>
      <li>
        <div className="fvi-scene fvi-listen" aria-hidden="true"><Headphones size={30}/><AudioLines size={17}/></div>
        <div><strong>Hear it privately</strong><p>Generate the audio and press Play to hear your message.</p></div>
      </li>
    </ol>
  </figure>;
}
