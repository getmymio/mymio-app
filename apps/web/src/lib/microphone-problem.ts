export type MicrophoneProblem={title:string;message:string};

export function microphoneProblem(error:unknown):MicrophoneProblem{
  const name=error instanceof Error?error.name:'';
  if(['NotAllowedError','PermissionDeniedError','SecurityError'].includes(name))return{title:'Microphone access is blocked',message:'Allow microphone access in the site controls beside your browser address, then try recording again. If your system blocks access, allow your browser in the computer’s microphone settings.'};
  if(['NotFoundError','DevicesNotFoundError'].includes(name))return{title:'No microphone was found',message:'Connect a microphone and choose it in your browser’s microphone settings, then try recording again.'};
  if(['NotReadableError','TrackStartError'].includes(name))return{title:'Your microphone could not be opened',message:'Close apps using your microphone, check the selected input device, then try recording again.'};
  if(error instanceof Error&&error.message.includes('localhost or HTTPS'))return{title:'Microphone recording is unavailable on this page',message:'Open Mymio from its desktop shortcut to use its local browser address, or upload a WAV recording.'};
  return{title:'Microphone recording could not start',message:'Try recording again. You can also continue with an existing WAV recording.'};
}
