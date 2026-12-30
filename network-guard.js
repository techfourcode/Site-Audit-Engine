'use strict';
const dns = require('node:dns').promises;
const net = require('node:net');
const http = require('node:http');
const https = require('node:https');
// Reject non-global destinations by default. Always reject metadata/link-local.
const blocked4 = new net.BlockList();
for (const [ip,bits] of [['0.0.0.0',8],['10.0.0.0',8],['100.64.0.0',10],['127.0.0.0',8],['169.254.0.0',16],['172.16.0.0',12],['192.0.0.0',24],['192.0.2.0',24],['192.168.0.0',16],['198.18.0.0',15],['198.51.100.0',24],['203.0.113.0',24],['224.0.0.0',4],['240.0.0.0',4]]) blocked4.addSubnet(ip,bits,'ipv4');
const blocked6 = new net.BlockList();
for (const [ip,bits] of [['::',128],['::1',128],['fc00::',7],['fe80::',10],['ff00::',8],['2001:db8::',32],['2001::',32],['2002::',16],['64:ff9b::',96]]) blocked6.addSubnet(ip,bits,'ipv6');
const always4 = new net.BlockList(); always4.addSubnet('169.254.0.0',16,'ipv4');always4.addAddress('100.100.100.200','ipv4');always4.addSubnet('0.0.0.0',8,'ipv4');
const always6 = new net.BlockList(); always6.addSubnet('fe80::',10,'ipv6');always6.addAddress('::','ipv6'); always6.addAddress('fd00:ec2::254','ipv6');
function hostname(h) { return String(h || '').toLowerCase().replace(/^\[|\]$/g,'').replace(/\.$/,''); }
function ipAddress(h) {
  h=hostname(h);
  if(h.startsWith('::ffff:')) {
    const rest=h.slice(7), m=rest.match(/^([a-f0-9]{1,4}):([a-f0-9]{1,4})$/);
    if(m){ const a=parseInt(m[1],16), b=parseInt(m[2],16); return [(a>>8)&255,a&255,(b>>8)&255,b&255].join('.'); }
    return rest;
  }
  return h;
}
function isBlockedPrivateHost(h, allowPrivate=false) {
  h=ipAddress(h); const family=net.isIP(h);
  if(!h) return true;
  if(family===4) return always4.check(h,'ipv4') || (!allowPrivate && blocked4.check(h,'ipv4'));
  if(family===6) return always6.check(h,'ipv6') || (!allowPrivate && blocked6.check(h,'ipv6'));
  return !allowPrivate && (h==='localhost'||h.endsWith('.localhost')||h.endsWith('.local')||h.endsWith('.internal'));
}
function parseTarget(input) {
  const url = input instanceof URL ? input : new URL(input);
  if(!['http:','https:'].includes(url.protocol) || url.username || url.password) throw new Error('Only HTTP(S) URLs without embedded credentials are allowed');
  if(url.port && !['80','443'].includes(url.port) && process.env.ALLOW_PRIVATE_TARGETS!=='true') throw new Error('Non-standard ports require an authorized local audit configuration');
  return url;
}
async function resolveTarget(input, config={}) {
  const url=parseTarget(input); const host=hostname(url.hostname);
  const allow=config.allowPrivate ?? process.env.ALLOW_PRIVATE_TARGETS==='true';
  if(isBlockedPrivateHost(host,allow)) throw new Error('Blocked private, reserved or metadata target');
  const rows=net.isIP(host)?[{address:host,family:net.isIP(host)}]:await dns.lookup(host,{all:true,verbatim:true});
  if(!rows.length || rows.some(r=>isBlockedPrivateHost(r.address,allow))) throw new Error('Target resolves to a blocked network address');
  const picked=rows.find(r=>r.family===4)||rows[0];
  return {url,host,address:picked.address,family:picked.family,port:Number(url.port)||(url.protocol==='https:'?443:80)};
}
function cleanHeaders(headers){
  const out={...headers};
  for(const h of ['connection','proxy-connection','proxy-authorization','proxy-authenticate','keep-alive','te','trailer','transfer-encoding','upgrade']) delete out[h];
  return out;
}
// Forward proxy pins each outbound connection to a validated DNS answer, including CONNECT and redirects.
async function createGuardedProxy(config={}) {
  const sockets=new Set();
  const proxy=http.createServer(async(req,res)=>{
    try{
      const t=await resolveTarget(req.url,config);
      if(t.url.protocol!=='http:') throw new Error('HTTPS requires CONNECT');
      if(config.passive && !['GET','HEAD','OPTIONS'].includes(req.method)) {res.writeHead(405);return res.end('Passive audit');}
      if(config.activeOrigin && !['GET','HEAD','OPTIONS'].includes(req.method) && t.url.origin!==config.activeOrigin) {res.writeHead(403);return res.end('Outside authorized origin');}
      const upstream=http.request({host:t.address,port:t.port,path:t.url.pathname+t.url.search,method:req.method,headers:{...cleanHeaders(req.headers),host:t.url.host}},r=>{
        res.writeHead(r.statusCode,cleanHeaders(r.headers));r.pipe(res);
      });
      upstream.setTimeout(35000,()=>upstream.destroy());
      upstream.on('error',()=>{if(!res.headersSent)res.writeHead(502);res.end();});
      req.pipe(upstream);
    }catch(e){if(!res.headersSent)res.writeHead(403);res.end('Blocked by destination policy');}
  });
  proxy.on('connect',async(req,socket,head)=>{
    try{
      const t=await resolveTarget('https://'+req.url,config);
      const upstream=net.connect(t.port,t.address);
      sockets.add(upstream); upstream.once('close',()=>sockets.delete(upstream));
      upstream.setTimeout(35000,()=>upstream.destroy());
      upstream.once('connect',()=>{socket.write('HTTP/1.1 200 Connection Established\r\n\r\n');if(head.length)upstream.write(head);socket.pipe(upstream);upstream.pipe(socket);});
      upstream.on('error',()=>socket.destroy());socket.on('error',()=>upstream.destroy());socket.on('close',()=>upstream.destroy());upstream.on('close',()=>socket.destroy());
    }catch(e){socket.end('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');}
  });
  proxy.on('connection',s=>{sockets.add(s);s.on('close',()=>sockets.delete(s));});
  proxy.on('upgrade',(req,socket)=>socket.destroy());
  await new Promise((resolve,reject)=>{proxy.once('error',reject);proxy.listen(0,'127.0.0.1',resolve);});
  return {server:'http://127.0.0.1:'+proxy.address().port, close:async()=>{for(const s of sockets)s.destroy(); await new Promise(r=>proxy.close(r));}};
}
// Direct GET for crawler metadata and link probes. Each redirect is revalidated and pinned.
async function guardedGet(input, {timeout=12000,maxRedirects=5,maxBytes=2*1024*1024,readBody=true,allowPrivate}={}) {
  let url=input;
  for(let hop=0;hop<=maxRedirects;hop++){
    const t=await resolveTarget(url,{allowPrivate});
    const r=await new Promise((resolve,reject)=>{
      const transport=t.url.protocol==='https:'?https:http;
      let req; const timer=setTimeout(()=>req?.destroy(new Error('Request timeout')),timeout);
      req=transport.get({hostname:t.address,port:t.port,path:t.url.pathname+t.url.search,servername:net.isIP(t.host)?undefined:t.host,headers:{host:t.url.host,'user-agent':'site-audit-engine/1.1','accept-encoding':'identity'}},res=>{
        const redirect=res.statusCode>=300&&res.statusCode<400&&res.headers.location;
        if(!readBody||redirect||res.statusCode!==200){res.destroy();clearTimeout(timer);return resolve({status:res.statusCode,headers:res.headers,body:''});}
        let total=0;const chunks=[];
        res.on('data',chunk=>{total+=chunk.length;if(total>maxBytes) req.destroy(new Error('Response exceeds size budget'));else chunks.push(chunk);});
        res.on('end',()=>{clearTimeout(timer);resolve({status:res.statusCode,headers:res.headers,body:Buffer.concat(chunks).toString('utf8')});});
        res.on('error',e=>{clearTimeout(timer);reject(e);});
      });
      req.on('error',e=>{clearTimeout(timer);reject(e);});
    });
    if(r.status>=300&&r.status<400&&r.headers.location){if(hop===maxRedirects)throw new Error('Redirect budget exhausted');url=new URL(r.headers.location,t.url).toString();continue;}
    return {...r,finalUrl:t.url.toString()};
  }
}
function authorizedActiveOrigin(url){
  const origin=new URL(url).origin;
  return (process.env.ACTIVE_TEST_ORIGINS||'').split(',').map(x=>x.trim()).filter(Boolean).includes(origin);
}
module.exports={isBlockedPrivateHost,parseTarget,resolveTarget,createGuardedProxy,guardedGet,authorizedActiveOrigin};
