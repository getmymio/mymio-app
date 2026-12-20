const base='/api/production/camera';

export function cameraLink(role,{stream,onStatus,onStream,onCount,onReady,onClosed}={}){
  const peers=new Map();
  const waiting=new Map();
  const url=new URL(base+'/signal/'+role,location.origin);
  url.protocol=location.protocol==='https:'?'wss:':'ws:';
  let socket,heartbeat,retry,closed=false,work=Promise.resolve();

  function send(data){if(socket?.readyState===WebSocket.OPEN)socket.send(JSON.stringify(data));}
  function release(id){
    peers.get(id)?.close();peers.delete(id);waiting.delete(id);onCount?.(peers.size);
  }
  function reset(){for(const id of peers.keys())release(id);waiting.clear();onStream?.(null);}
  function peer(id){
    release(id);
    const connection=new RTCPeerConnection({iceServers:[]});
    connection.onicecandidate=event=>{if(event.candidate)send({type:'candidate',peer:id,candidate:event.candidate.toJSON()});};
    connection.onconnectionstatechange=()=>{
      if(peers.get(id)!==connection)return;
      if(['failed','closed','disconnected'].includes(connection.connectionState)&&role==='view')onStream?.(null);
    };
    if(stream){for(const track of stream.getVideoTracks())connection.addTrack(track,stream);}
    else connection.ontrack=event=>{if(peers.get(id)===connection)onStream?.(event.streams[0]??new MediaStream([event.track]));};
    peers.set(id,connection);onCount?.(peers.size);
    return connection;
  }
  async function remote(connection,id,description){
    await connection.setRemoteDescription(description);
    for(const candidate of waiting.get(id)??[])await connection.addIceCandidate(candidate).catch(()=>{});
    waiting.delete(id);
  }
  async function handle(event){
    const data=JSON.parse(event.data);
    if(data.type==='unavailable'){onStatus?.(data.message);return;}
    if(data.type==='ready'){
      onReady?.();
      onStatus?.(role==='publish'?'Sharing the processed camera with OBS.':data.publishing?'Connecting to the camera…':'Waiting for Camera studio.');
      return;
    }
    if(data.type==='publisher'&&!data.active){reset();onStatus?.('The camera is paused.');return;}
    const id=data.peer;
    if(data.type==='viewer'&&role==='publish'){
      const connection=peer(id);
      await connection.setLocalDescription(await connection.createOffer());
      send({type:'offer',peer:id,sdp:connection.localDescription.sdp});
    }else if(data.type==='offer'&&role==='view'){
      const early=waiting.get(id);
      reset();
      const connection=peer(id);
      if(early)waiting.set(id,early);
      await remote(connection,id,{type:'offer',sdp:data.sdp});
      await connection.setLocalDescription(await connection.createAnswer());
      send({type:'answer',sdp:connection.localDescription.sdp});
    }else if(data.type==='answer'&&role==='publish'&&peers.has(id)){
      await remote(peers.get(id),id,{type:'answer',sdp:data.sdp});
    }else if(data.type==='candidate'){
      const connection=peers.get(id);
      if(connection?.remoteDescription)await connection.addIceCandidate(data.candidate).catch(()=>{});
      else if(waiting.size<8){const list=waiting.get(id)??[];if(list.length<32){list.push(data.candidate);waiting.set(id,list);}}
    }else if(data.type==='left')release(id);
  }
  function connect(){
    if(closed)return;
    socket=new WebSocket(url);
    socket.onopen=()=>{clearInterval(heartbeat);heartbeat=setInterval(()=>send({type:'ping'}),12000);};
    socket.onmessage=event=>{work=work.then(()=>handle(event)).catch(()=>onStatus?.('The camera connection could not be negotiated.'));};
    socket.onclose=event=>{
      clearInterval(heartbeat);reset();
      if(closed)return;
      onClosed?.();
      if(event.code!==1008)onStatus?.('The camera connection closed.');
      if(role==='view'&&event.code!==1008)retry=setTimeout(connect,1500);
    };
  }
  connect();
  return {close(){closed=true;clearTimeout(retry);clearInterval(heartbeat);socket?.close();reset();}};
}
