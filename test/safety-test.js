'use strict';
const assert = require('node:assert/strict');
const http = require('node:http');
const {spawn} = require('node:child_process');
const {auditWebsite,robotsDecision}=require('../auditor');
const {isBlockedPrivateHost,resolveTarget,guardedGet,createGuardedProxy}=require('../network-guard');
const {reportToCsv,reportToPdf}=require('../report-export');
let checks=0; const pass=(name,a)=>{assert.ok(a,name);checks++; console.log('PASS '+name);};
const env={...process.env,ALLOW_PRIVATE_TARGETS:'true',TELEGRAM_BOT_TOKEN:'',TELEGRAM_CHAT_ID:'',AUDIT_SCHEDULES_JSON:'[]',AUDIT_BIND:'127.0.0.1'};
process.env.ALLOW_PRIVATE_TARGETS='true';process.env.TELEGRAM_BOT_TOKEN='';process.env.TELEGRAM_CHAT_ID='';
let fixture; let server;let attempts=0;
function childRun(args,extra={}){return new Promise((resolve,reject)=>{const p=spawn(process.execPath,args,{env:{...env,...extra}});let out='',err='';p.stdout.on('data',v=>out+=v);p.stderr.on('data',v=>err+=v);p.on('error',reject);p.on('close',code=>resolve({code,out,err}));});}
(async()=>{
  for(const ip of ['127.0.0.1','10.0.0.1','100.64.0.1','169.254.169.254','::1','::ffff:a9fe:a9fe','fd00::1'])pass('blocked address '+ip,isBlockedPrivateHost(ip));
  pass('metadata remains blocked during local fixture mode',isBlockedPrivateHost('169.254.169.254',true));
  pass('public IP classifier',!isBlockedPrivateHost('8.8.8.8'));
  pass('robots longest matching allow',robotsDecision('User-agent: *\nDisallow: /secret\nAllow: /secret/public','http://example.com/secret/public'));
  pass('robots excluded path',!robotsDecision('User-agent: *\nDisallow: /secret','http://example.com/secret'));
  fixture=http.createServer((req,res)=>{
    const url='http://127.0.0.1:'+fixture.address().port;
    if(req.url==='/robots.txt'){res.setHeader('content-type','text/plain');return res.end('User-agent: *\nDisallow: /secret\nSitemap: '+url+'/sitemap.xml');}
    if(req.url==='/sitemap.xml'){res.setHeader('content-type','application/xml');return res.end('<sitemapindex><sitemap><loc>'+url+'/nested.xml</loc></sitemap></sitemapindex>');}
    if(req.url==='/nested.xml'){res.setHeader('content-type','application/xml');return res.end('<urlset><url><loc>'+url+'/</loc></url></urlset>');}
    if(req.url==='/redirect'){res.writeHead(302,{Location:'/'});return res.end();}
    if(req.url==='/mutate'){attempts++;return res.end('changed');}
    if(req.url==='/secret'){attempts++;return res.end('should not visit');}
    if(req.url==='/favicon.ico'){res.statusCode=204;return res.end();}
    if(req.url==='/'){res.setHeader('content-type','text/html');return res.end('<html lang="en"><head><title>Safe local fixture</title><meta name="description" content="safe"><link rel="canonical" href="/"><meta name="viewport" content="width=device-width"></head><body><h1>Local fixture</h1><a href="/missing">Missing</a><a href="/secret">Excluded</a><form method="POST" action="/mutate"><input type="text" name="test"><button>Submit</button></form><script>fetch("/mutate",{method:"POST"}).catch(()=>{})</script></body></html>');}
    res.statusCode=404;res.end('missing');
  }); await new Promise(r=>fixture.listen(0,'127.0.0.1',r));
  const url='http://127.0.0.1:'+fixture.address().port+'/';
  await assert.rejects(()=>resolveTarget(url,{allowPrivate:false}));pass('default loopback denied',true);
  const redirect=await guardedGet(url+'redirect',{allowPrivate:true});pass('local pinned GET follows in-scope redirect',redirect.status===200);
  await assert.rejects(()=>auditWebsite(url,{testTools:true,saveReport:false,notify:false}),/ACTIVE_TEST_ORIGINS/);pass('active audit requires allowlisted origin',true);
  const report=await auditWebsite(url,{maxPages:2,saveReport:false,notify:false,settleMs:50,concurrency:1});
  pass('passive by default',report.options.testTools===false);
  pass('real local Chromium crawl and broken link',report.pages.length===2&&report.summary.brokenLinks===1);
  pass('no POST or forbidden robots path reached fixture',attempts===0);
  pass('nested sitemap parsed',report.sitemap.exists&&report.sitemap.count===1);
  pass('robots exclusion recorded',report.robotsExcluded.includes(url+'secret'));
  pass('CSV export works',reportToCsv(report).startsWith('\ufeffurl,status,'));
  const pdf=await reportToPdf(report);pass('PDF export works',pdf.subarray(0,4).toString()==='%PDF');
  const cli=await childRun(['auditor.js',url,'--max-pages=1','--no-save','--no-notify','--json','--fail-under=100']);
  pass('JSON-only stdout parseable',JSON.parse(cli.out).metricSource==='lab');pass('CLI score gate exit code',cli.code===3);
  const free=http.createServer();await new Promise(r=>free.listen(0,'127.0.0.1',r));const port=free.address().port;await new Promise(r=>free.close(r));
  server=spawn(process.execPath,['server.js'],{env:{...env,PORT:String(port),AUDIT_TOKEN:'local-test-secret'},stdio:'ignore'});
  const api='http://127.0.0.1:'+port;
  for(let i=0;i<60;i++){try{await fetch(api+'/api/health');break;}catch(_){await new Promise(r=>setTimeout(r,100));}}
  pass('header auth rejects absent token',(await fetch(api+'/api/reports')).status===401);
  pass('query token rejected',(await fetch(api+'/api/reports?token=local-test-secret')).status===401);
  pass('header auth succeeds',(await fetch(api+'/api/reports',{headers:{'x-audit-token':'local-test-secret'}})).status===200);
  const {chromium}=require('playwright');
  const browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH}:{})});
  try{
    const page=await browser.newPage({acceptDownloads:true});
    page.on('dialog',d=>d.accept('local-test-secret'));
    await page.goto(api);
    await page.fill('#urlInput',url);await page.click('#startBtn');
    await page.waitForFunction(()=>document.querySelector('#statusText')?.textContent.includes('Audit complete'),{},{timeout:45000});
    pass('authenticated dashboard shows completed audit',await page.locator('#scoreCard').isVisible());
    const [download]=await Promise.all([page.waitForEvent('download',{timeout:20000}),page.click('#dlBtn')]);
    const text=require('fs').readFileSync(await download.path(),'utf8');
    pass('authenticated dashboard downloads valid JSON',JSON.parse(text).targetUrl===url);
  }finally{await browser.close();}
  console.log('All '+checks+' checks passed.');
})().catch(e=>{console.error(e);process.exitCode=1;}).finally(()=>{server?.kill();fixture?.close()});
