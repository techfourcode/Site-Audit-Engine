'use strict';
// Fresh local, synthetic fixture screenshots. No remote website, live account,
// notification credentials, or existing reports are used.
const fs=require('fs');const path=require('path');const os=require('os');const net=require('net');const {spawn}=require('child_process');
const {chromium}=require('playwright');const assert=require('assert/strict');
const root=path.resolve(__dirname,'..');const temp=fs.mkdtempSync(path.join(os.tmpdir(),'siteaudit-preview-'));
const shots=path.join(root,'screenshots');fs.mkdirSync(shots,{recursive:true});
const port=()=>new Promise((resolve,reject)=>{const s=net.createServer();s.on('error',reject);s.listen(0,'127.0.0.1',()=>{const p=s.address().port;s.close(()=>resolve(p));});});
const ready=async(url)=>{for(let i=0;i<100;i++){try{if((await fetch(url)).ok)return;}catch(_){}await new Promise(r=>setTimeout(r,150));}throw new Error('Local fixture unavailable: '+url);};
const env={...process.env,NODE_PATH:path.join(root,'node_modules'),AUDIT_BIND:'127.0.0.1',AUDIT_TOKEN:'',TELEGRAM_BOT_TOKEN:'',TELEGRAM_CHAT_ID:'',AUDIT_SCHEDULES_JSON:'[]',ALLOW_PRIVATE_TARGETS:'true'};
const children=[];let browser;
async function image(page,name,fullPage=false){
 await page.evaluate(()=>document.fonts.ready);await page.locator('.logo img').evaluate(img=>img.decode());
 const width=await page.evaluate(()=>({scroll:document.documentElement.scrollWidth,view:innerWidth}));
 assert.ok(width.scroll<=width.view+1,'horizontal overflow for '+name+': '+JSON.stringify(width));
 await page.screenshot({path:path.join(shots,name),fullPage,animations:'disabled'});
 console.log('Captured '+name+' ('+width.view+' px, actual local fixture)');
}
async function audits(page,url,active,mobile){
 if(await page.locator('#againBtn').isVisible())await page.click('#againBtn');
 await page.fill('#urlInput',url);
 await page.locator('#activeToggle').setChecked(active);
 await page.locator('#mobileToggle').setChecked(mobile);
 await page.click('#startBtn');await page.waitForFunction(()=>document.querySelector('#statusText')?.textContent.includes('Audit complete'),{},{timeout:90000});
 assert.ok(await page.locator('#scoreCard').isVisible());
 return (await page.locator('#scoreNum').innerText()).trim();
}
(async()=>{
 for(const file of ['server.js','auditor.js','network-guard.js','report-export.js','assets.js'])fs.copyFileSync(path.join(root,file),path.join(temp,file));
 fs.cpSync(path.join(root,'public'),path.join(temp,'public'),{recursive:true});
 fs.mkdirSync(path.join(temp,'test'));const fixtureCode=fs.readFileSync(path.join(root,'test/site-server.js'),'utf8').replace("server.listen(PORT, '0.0.0.0'","server.listen(PORT, '127.0.0.1'");
 fs.writeFileSync(path.join(temp,'test','site-server.js'),fixtureCode);
 const fp=await port(),dp=await port(),fixture='http://127.0.0.1:'+fp+'/',dashboard='http://127.0.0.1:'+dp+'/';
 env.ACTIVE_TEST_ORIGINS=fixture.slice(0,-1);env.PORT=String(dp);
 children.push(spawn(process.execPath,[path.join(temp,'test','site-server.js'),String(fp)],{cwd:temp,env,stdio:'ignore'}));
 children.push(spawn(process.execPath,[path.join(temp,'server.js')],{cwd:temp,env,stdio:'ignore'}));
 await ready(fixture);await ready(dashboard+'api/health');
 browser=await chromium.launch({headless:true,...(process.env.PLAYWRIGHT_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH}:{})});
 if(process.argv.includes('--mobile-only')){
  const mobile=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:1,isMobile:true,hasTouch:true});
  const errors=[];mobile.on('pageerror',e=>errors.push(e.message));await mobile.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
  await mobile.goto(dashboard);await mobile.waitForSelector('#reportsBox',{state:'attached'});await image(mobile,'dash-mobile.png',true);
  console.log('Mobile passive fixture result: '+await audits(mobile,fixture,false,true));
  await mobile.click('.tab[data-tab="issues"]');await image(mobile,'dash-mobile-results.png',true);
  assert.equal(errors.length,0,errors.join('; '));console.log('2 mobile screenshots refreshed; no browser JS errors.');return;
 }
 const desktop=await browser.newPage({viewport:{width:1440,height:1000},deviceScaleFactor:1});
 const errors=[];desktop.on('pageerror',e=>errors.push(e.message));
 await desktop.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
 await desktop.goto(dashboard);await desktop.waitForSelector('#reportsBox',{state:'attached'});await image(desktop,'dash-idle.png');
 const firstScore=await audits(desktop,fixture,true,false);console.log('Desktop authorized fixture result: '+firstScore);
 await desktop.click('.tab[data-tab="log"]');await image(desktop,'dash-log.png',true);
 await desktop.click('.tab[data-tab="pages"]');await image(desktop,'dash-pages.png',true);
 await desktop.click('.tab[data-tab="issues"]');await image(desktop,'dash-issues.png',true);
 await desktop.click('.tab[data-tab="tools"]');assert.match(await desktop.locator('#toolsBox').innerText(),/result: 16/,'Synthetic calculator must display 16');await image(desktop,'dash-tools.png',true);
 const mobile=await browser.newPage({viewport:{width:390,height:844},deviceScaleFactor:1,isMobile:true,hasTouch:true});
 mobile.on('pageerror',e=>errors.push(e.message));await mobile.route('**/*',route=>new URL(route.request().url()).hostname==='127.0.0.1'?route.continue():route.abort());
 await mobile.goto(dashboard);await mobile.waitForSelector('#reportsBox',{state:'attached'});await image(mobile,'dash-mobile.png',true);
 const secondScore=await audits(mobile,fixture,false,true);console.log('Mobile passive fixture result: '+secondScore);
 await mobile.click('.tab[data-tab="issues"]');await image(mobile,'dash-mobile-results.png',true);
 await desktop.click('.tab[data-tab="reports"]');await desktop.waitForFunction(()=>document.querySelectorAll('#reportsBox .report-row').length===2);
 await desktop.click('.tab[data-tab="compare"]');await desktop.waitForFunction(()=>document.querySelector('#cmpBase').options.length>=2);
 const files=await desktop.locator('#cmpBase option').evaluateAll(o=>o.map(e=>e.value).filter(Boolean));assert.equal(files.length,2);
 await desktop.selectOption('#cmpBase',files[1]);await desktop.selectOption('#cmpHead',files[0]);await desktop.click('#cmpBtn');
 await desktop.waitForSelector('#compareResult .cmp-cards');await image(desktop,'dash-compare.png',true);
 assert.equal(errors.length,0,errors.join('; '));
 console.log('8 dashboard screenshots complete; no browser JS errors.');
})().catch(e=>{console.error(e);process.exitCode=1}).finally(async()=>{
 if(browser)await browser.close().catch(()=>{});
 await Promise.all(children.map(child=>new Promise(resolve=>{if(child.exitCode!==null||child.signalCode!==null)return resolve();child.once("close",resolve);child.kill();setTimeout(resolve,5000).unref();})));
 const resolved=fs.realpathSync(temp),base=fs.realpathSync(os.tmpdir());
 if(path.dirname(resolved).toLowerCase()===base.toLowerCase()&&path.basename(resolved).startsWith('siteaudit-preview-'))try{fs.rmSync(resolved,{recursive:true,force:true,maxRetries:4,retryDelay:200});}catch(e){console.warn("Temporary preview directory retained:",e.code);}
});
