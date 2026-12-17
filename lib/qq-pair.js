'use strict';
const {randomBytes}=require('node:crypto');
const PAIR_MINUTES=5;
const PAIR_PREFIX='绑定QQ ';

// Short-lived receive-only gateway. No Pi session, chat history or credential file.
async function pairQQ({appId,secret,signal,onReady}) {
 const connect=AbortSignal.any([signal,AbortSignal.timeout(30000)]);
 async function api(path,options) {
  const response=await fetch('https://api.bot.qq.com/'+path,{...options,signal:connect,redirect:'error'});
  if(!response.ok) throw Error('QQ API failed');
  return response.json();
 }
 const {access_token:token}=await api('app/getAppAccessToken',{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({appId,clientSecret:secret})});
 if(!token) throw Error('QQ authentication failed');
 const {url}=await api('gateway',{headers:{Authorization:'QQBot '+token}});
 connect.throwIfAborted();
 if(new URL(url).protocol!=='wss:') throw Error('Invalid QQ gateway');
 return new Promise((resolve,reject)=>{
  const ws=new WebSocket(url);
  let heartbeat,seq=null,ack=true,closed=false,expected,deadline;
  const abort=()=>finish();
  const fail=()=>finish(null,'gateway');
  let timer=setTimeout(fail,30000);
  function finish(owner,error) {
   if(closed) return;
   closed=true;
   clearTimeout(timer);clearInterval(heartbeat);
   signal.removeEventListener('abort',abort);
   ws.close();
   if(error) reject(Error(error)); else resolve(owner);
  }
  signal.addEventListener('abort',abort,{once:true});
  ws.addEventListener('error',fail);
  ws.addEventListener('close',fail);
  ws.addEventListener('message',event=>{
   if(closed) return;
   try {
    const {op,t,d,s}=JSON.parse(event.data);
    if(s!=null) seq=s;
    if(op===10) {
     if(heartbeat || !Number.isSafeInteger(d.heartbeat_interval) || d.heartbeat_interval<1000) return fail();
     ws.send(JSON.stringify({op:2,d:{token:'QQBot '+token,intents:1<<25,shard:[0,1],properties:{$os:'linux',$browser:'pi-qq',$device:'pi-qq'}}}));
     heartbeat=setInterval(()=>{
      if(!ack || ws.readyState!==WebSocket.OPEN) return fail();
      ack=false;ws.send(JSON.stringify({op:1,d:seq}));
     },d.heartbeat_interval);
    } else if(op===11) ack=true;
    else if(op===7 || op===9) fail();
    else if(op===0 && t==='READY' && heartbeat && !expected) {
     clearTimeout(timer);
     const ttl=PAIR_MINUTES*60000;
     deadline=Date.now()+ttl;
     timer=setTimeout(()=>finish(null,'expired'),ttl);
     expected=PAIR_PREFIX+randomBytes(8).toString('hex');
     onReady(expected);
    } else if(op===0 && t==='C2C_MESSAGE_CREATE' && expected && d?.id && !d.group_openid && !d.attachments?.length) {
     if(Date.now()>=deadline) return finish(null,'expired');
     const owner=d.author?.user_openid;
     if(typeof owner==='string' && /^[a-zA-Z0-9_-]{1,128}$/.test(owner) && typeof d.content==='string' && d.content.trim()===expected) finish(owner);
    }
   } catch {fail();}
  });
 });
}
module.exports={pairQQ,PAIR_MINUTES};
