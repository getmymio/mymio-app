'use client';

import {Download,ExternalLink} from 'lucide-react';

export const trainingPrompts = {
  en: {label:'English',prompts:['Every new idea begins with a little curiosity.','The morning light fell softly across the room.','Take your time. Your story is worth telling.','Have you seen the blue bicycle by the old bridge?','That was brilliant! I cannot wait to try it again.','At half past seven, we bought three apples and a loaf of bread.','Well, I am not sure… Let us think about it for a moment.','Please close the window, then put the small package on my desk.']},
  pl: {label:'Polski · Polish',prompts:['Każdy nowy pomysł zaczyna się od odrobiny ciekawości.','Poranne światło delikatnie wpadało do pokoju.','Nie spiesz się. Twoja historia zasługuje na opowiedzenie.','Czy widziałeś niebieski rower przy starym moście?','Ale świetnie! Już nie mogę się doczekać kolejnej próby.','O wpół do ósmej kupiliśmy trzy jabłka i bochenek chleba.','Cóż, nie jestem pewien… Zastanówmy się przez chwilę.','Proszę zamknąć okno, a potem położyć małą paczkę na moim biurku.']},
  de: {label:'Deutsch · German',prompts:['Jede neue Idee beginnt mit ein wenig Neugier.','Das Morgenlicht fiel sanft durch das Fenster.','Nimm dir Zeit. Deine Geschichte ist es wert, erzählt zu werden.','Hast du das blaue Fahrrad an der alten Brücke gesehen?','Das war großartig! Ich kann den nächsten Versuch kaum erwarten.','Um halb acht kauften wir drei Äpfel und ein Brot.','Nun, ich bin nicht sicher… Denken wir einen Moment darüber nach.','Bitte schließ das Fenster und leg das kleine Paket auf meinen Schreibtisch.']},
  fr: {label:'Français · French',prompts:['Chaque nouvelle idée commence par un peu de curiosité.','La lumière du matin entrait doucement dans la pièce.','Prends ton temps. Ton histoire mérite d’être racontée.','As-tu vu le vélo bleu près du vieux pont ?','C’était formidable ! J’ai hâte de recommencer.','À sept heures et demie, nous avons acheté trois pommes et un pain.','Eh bien, je ne suis pas sûr… Prenons un instant pour y réfléchir.','Ferme la fenêtre, puis pose le petit paquet sur mon bureau, s’il te plaît.']},
  it: {label:'Italiano · Italian',prompts:['Ogni nuova idea inizia con un po’ di curiosità.','La luce del mattino entrava dolcemente nella stanza.','Prenditi il tuo tempo. La tua storia merita di essere raccontata.','Hai visto la bicicletta blu vicino al vecchio ponte?','È stato fantastico! Non vedo l’ora di riprovare.','Alle sette e mezza abbiamo comprato tre mele e una pagnotta.','Beh, non ne sono sicuro… Pensiamoci un momento.','Per favore, chiudi la finestra e metti il piccolo pacco sulla mia scrivania.']},
  sv: {label:'Svenska · Swedish',prompts:['Varje ny idé börjar med lite nyfikenhet.','Morgonljuset föll mjukt in i rummet.','Ta den tid du behöver. Din berättelse är värd att berätta.','Har du sett den blå cykeln vid den gamla bron?','Det var fantastiskt! Jag längtar efter att försöka igen.','Klockan halv åtta köpte vi tre äpplen och en limpa bröd.','Tja, jag är inte säker… Låt oss tänka efter en stund.','Stäng fönstret och lägg sedan det lilla paketet på mitt skrivbord, är du snäll.']},
  es: {label:'Español · Spanish',prompts:['Cada nueva idea comienza con un poco de curiosidad.','La luz de la mañana entraba suavemente en la habitación.','Tómate tu tiempo. Tu historia merece ser contada.','¿Has visto la bicicleta azul junto al puente viejo?','¡Fue fantástico! Tengo muchas ganas de intentarlo otra vez.','A las siete y media compramos tres manzanas y una barra de pan.','Bueno, no estoy seguro… Pensemos un momento.','Por favor, cierra la ventana y pon el paquete pequeño sobre mi escritorio.']},
};
export type TrainingLanguage = keyof typeof trainingPrompts;

export function FineTuningGuide({language,onLanguageChange,disabled,compact=false,adviceOnly=false}:{language:TrainingLanguage;onLanguageChange:(language:TrainingLanguage)=>void;disabled:boolean;compact?:boolean;adviceOnly?:boolean}){
  function downloadPrompts(){
    const blob=new Blob([trainingPrompts[language].prompts.map((text,index)=>`${String(index+1).padStart(2,'0')}. ${text}`).join('\n\n')+'\n'],{type:'text/plain;charset=utf-8'});
    const url=URL.createObjectURL(blob),link=document.createElement('a');link.href=url;link.download=`mymio-training-prompts-${language}.txt`;link.click();setTimeout(()=>URL.revokeObjectURL(url),1000);
  }
  const heading=adviceOnly?'fine-tuning-advice-title':'fine-tuning-guide-title';
  return <section className={`panel fine-tuning-guide${compact?' compact':''}`} aria-labelledby={compact?undefined:heading} aria-label={compact?'Training language':undefined}>
    {!compact&&<div className="panel-header"><h2 id={heading}>Start with the right recordings</h2><span className="count-badge">LoRA adapter</span></div>}
    <div className="panel-content">
      {!compact&&<p>Fine-tuning teaches a small adapter your voice from many different recordings. The original OmniVoice model stays unchanged. A short sample is enough for reference-based cloning; a useful training dataset needs much more variety.</p>}
      {!adviceOnly&&<label className="fine-tuning-language">Training language<select aria-label="Training language" value={language} disabled={disabled} onChange={event=>onLanguageChange(event.target.value as TrainingLanguage)}>{Object.entries(trainingPrompts).map(([id,item])=><option key={id} value={id}>{item.label}</option>)}</select><small hidden={compact}>Used for recording prompts and unlabeled training clips. A language explicitly supplied in a JSON segment is kept.</small></label>}
      {!compact&&<div className="fine-tuning-guide-details">
      <details className="fine-tuning-recording-advice"><summary>What should I record, and how much?</summary><ol className="fine-tuning-recording-guide">
        <li><strong>Collect varied speech from one person.</strong> As a practical first experiment, aim for 10–30 minutes of clean speech in your chosen language, in mostly 5–15 second phrases. This is guidance, not an OmniVoice minimum or a quality guarantee.</li>
        <li><strong>Record the voice you want to hear.</strong> Use your usual microphone in a quiet room. Include statements, questions, names, numbers and natural pauses. Add a range of gentle and energetic delivery if you want expressive speech; avoid forced shouting, music, other speakers and clipped audio.</li>
        <li><strong>Write exactly what you said.</strong> Keep accents and punctuation. Every WAV needs its own matching transcript, or a long recording needs accurate SRT/JSON timestamps. Correct a transcript if you change a word while reading.</li>
        <li><strong>Keep a separate listening test.</strong> Reserve several fresh sentences that never enter training. Compare the base voice with your adapter on those sentences to check pronunciation, voice similarity and naturalness.</li>
      </ol></details>
      <p className="notice">Three different transcripts are Mymio’s technical minimum for a test run. Repeated takes of the same sentence, even with different emotions, do not provide enough text variety for that minimum.</p>
      <button className="button" type="button" onClick={downloadPrompts}><Download size={15}/>Download starter prompts</button><small className="fine-tuning-help">The eight prompts below get you started. Add your own varied material before a serious training run.</small>
      <details className="fine-tuning-preparation"><summary>Data preparation: what Mymio does and optional advanced tools</summary>
        <dl>
          <div><dt>Included in Mymio</dt><dd>Validate integer PCM WAV files and exact transcripts; slice supplied SRT/JSON boundaries into 0.3–30 second clips; check silence, clipping and recording levels; convert working copies to mono 24 kHz; encode audio into native OmniVoice token shards. Your source recordings are kept.</dd></div>
          <div><dt>Transcript and language labels</dt><dd>Folder imports pair each WAV with a same-name UTF-8 .txt file. An aligned JSON manifest can label individual segments with <code>language_id</code>. The selected training language fills unlabeled clips.</dd></div>
          <div><dt>Optional Sidon denoising</dt><dd>Upstream supports a separate Sidon cleanup stage using additional CUDA model files. This tool is not installed or run by this page. Prefer rerecording clean speech; aggressive cleanup can alter the voice. The speech generation “denoise” option is a different feature.</dd></div>
          <div><dt>Optional noise and room augmentation</dt><dd>Upstream can add noise and room reverb to a small portion of reference prompts during tokenization. It needs separate noise and room impulse response datasets. This page uses clean tokenization and does not download or apply those datasets.</dd></div>
        </dl>
        <div className="fine-tuning-doc-links"><a href="https://github.com/k2-fsa/OmniVoice/blob/master/docs/data_preparation.md" target="_blank" rel="noreferrer">Data preparation <ExternalLink size={12}/></a><a href="https://github.com/k2-fsa/OmniVoice/blob/master/docs/data_preparation_advanced.md" target="_blank" rel="noreferrer">Advanced preparation <ExternalLink size={12}/></a><a href="https://github.com/k2-fsa/OmniVoice/blob/master/docs/lora_finetuning.md" target="_blank" rel="noreferrer">LoRA documentation <ExternalLink size={12}/></a></div>
      </details>
      </div>}
    </div>
  </section>;
}
