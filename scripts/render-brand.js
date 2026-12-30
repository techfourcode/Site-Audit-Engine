'use strict';
// Reproduce current logo exports from editable outlined SVG masters.
const fs = require('fs'); const path = require('path');
const { chromium } = require('playwright');
const root=path.resolve(__dirname,'..');
const read=name=>fs.readFileSync(path.join(root,'logo','final',name),'utf8');
const write=(name,b)=>fs.writeFileSync(path.join(root,name),b);
const asData=svg=>'data:image/svg+xml;base64,'+Buffer.from(svg).toString('base64');
const options=process.env.PLAYWRIGHT_EXECUTABLE_PATH?{executablePath:process.env.PLAYWRIGHT_EXECUTABLE_PATH}:{};
(async()=>{
 const browser=await chromium.launch({headless:true,...options});
 try{
  const page=await browser.newPage({deviceScaleFactor:1});
  await page.route('**/*',route=>route.request().url().startsWith('data:')?route.continue():route.abort());
  const render=async(name,size)=>{
   await page.setViewportSize({width:size,height:size});
   await page.setContent('<style>html,body{margin:0;padding:0;background:transparent}img{display:block;width:100%;height:100%}</style><img src="'+asData(read(name))+'" width="'+size+'" height="'+size+'">');
   await page.locator('img').evaluate(img=>img.decode());
   return page.screenshot({omitBackground:true});
  };
  const generated=[];
  for(const size of [16,32,48]){
   const b=await render('score-bars-small.svg',size);generated.push({size,b});
   write('logo/icons/favicon-'+size+'.png',b);write('public/favicon-'+size+'.png',b);
  }
  const icoHeader=Buffer.alloc(6+16*generated.length);icoHeader.writeUInt16LE(1,2);icoHeader.writeUInt16LE(generated.length,4);
  let pos=icoHeader.length;generated.forEach(({size,b},i)=>{const off=6+i*16;icoHeader[off]=size;icoHeader[off+1]=size;icoHeader.writeUInt16LE(1,off+4);icoHeader.writeUInt16LE(32,off+6);icoHeader.writeUInt32LE(b.length,off+8);icoHeader.writeUInt32LE(pos,off+12);pos+=b.length;});
  const ico=Buffer.concat([icoHeader,...generated.map(x=>x.b)]);write('logo/icons/favicon.ico',ico);write('public/favicon.ico',ico);
  for(const [name,size,master] of [['apple-touch-icon-180.png',180,'app-icon.svg'],['icon-192.png',192,'app-icon.svg'],['icon-512.png',512,'app-icon.svg'],['maskable-512.png',512,'app-icon-maskable.svg'],['mark-512-brand.png',512,'score-bars-brand.svg'],['mark-512-ink.png',512,'score-bars-ink.svg']]){
   const b=await render(master,size);write('logo/icons/'+name,b);if(!name.startsWith('mark-'))write('public/'+name,b);
  }
  const tile=(file,background,label)=>'<article style="background:'+background+';color:'+(background==='#102423'?'white':'#102423')+'"><span>'+label+'</span><img src="'+asData(read(file))+'"></article>';
  await page.setViewportSize({width:1440,height:1000});
  const board='<!doctype html><html><head><meta charset="utf-8"><style>body{margin:0;background:#f4f7f6;color:#102423;font:18px Arial,sans-serif;padding:52px;box-sizing:border-box}header{display:flex;align-items:flex-end;justify-content:space-between;margin-bottom:30px}h1{margin:0;font-size:42px;letter-spacing:-1.4px}p{margin:5px 0;color:#46605b;font-size:15px}small,article span{font-weight:bold;letter-spacing:1px;font-size:12px;text-transform:uppercase}main{display:grid;grid-template-columns:1fr 1fr;gap:18px}article{border:1px solid #cbdad7;border-radius:18px;height:260px;padding:20px;box-sizing:border-box;display:flex;flex-direction:column}article img{width:100%;height:198px;object-fit:contain}section{display:flex;align-items:center;gap:32px;margin-top:28px;background:#fff;border:1px solid #cbdad7;padding:22px 32px;border-radius:18px}section img{width:112px;height:112px}section div{flex:1}.swatch{display:inline-block;width:16px;height:16px;border-radius:4px;vertical-align:middle;margin:0 6px 0 20px}</style></head><body><header><div><small>Tech4Code · SiteAudit Engine</small><h1>Scan, score, improve.</h1><p>A precision inspection mark built around the audit viewport and rising quality bars.</p></div><small>Identity system / 01</small></header><main>'+tile('lockup-horizontal.svg','#FFFFFF','01 · Light horizontal lockup')+tile('lockup-horizontal-dark.svg','#102423','02 · Dark horizontal lockup')+tile('lockup-stacked.svg','#FFFFFF','03 · Light stacked lockup')+tile('lockup-stacked-dark.svg','#102423','04 · Dark stacked lockup')+'</main><section><img src="'+asData(read('app-icon.svg'))+'" alt=""><div><strong>App icon & semantic palette</strong><p>Ink frame / teal quality signal / mint reverse accent.</p></div><span><i class="swatch" style="background:#102423"></i> #102423 <i class="swatch" style="background:#087F75"></i> #087F75 <i class="swatch" style="background:#5FE4C5"></i> #5FE4C5</span></section></body></html>';
  await page.setContent(board);await page.locator('img').evaluateAll(imgs=>Promise.all(imgs.map(i=>i.decode())));
  write('logo/kit.png',await page.screenshot({fullPage:true}));
  let html=board;for(const file of ['lockup-horizontal.svg','lockup-horizontal-dark.svg','lockup-stacked.svg','lockup-stacked-dark.svg','app-icon.svg'])html=html.replaceAll(asData(read(file)),'final/'+file);
  write('logo/_kit.html',html);write('logo/_sheet.html',html);
  console.log('Logo exports, 3-size favicon, app icons and brand sheet rendered.');
 }finally{await browser.close();}
})().catch(err=>{console.error(err);process.exitCode=1});
