/* Local-only UI test server. It serves a fixed allowlist and synthetic data. */
'use strict';
const http=require('node:http'),fs=require('node:fs'),path=require('node:path');
const root=path.resolve(__dirname,'..');
let store={};
const allowed=new Set(['background.js','lib/text-utils.js','content/content.js','content/segmenter.js','content/quality.js','content/workflow.js','content/transcript.js','content/overlay.css','popup/popup.html','popup/popup.js','popup/popup.css','tests/fixtures/browser.html','tests/fixtures/browser.js']);
http.createServer(async(req,res)=>{
  const url=new URL(req.url,'http://127.0.0.1');
  if(url.pathname==='/fixture-store') {
    if(req.method==='POST') { let body='';for await(const chunk of req)body+=chunk;store=JSON.parse(body); }
    res.setHeader('Content-Type','application/json');res.end(JSON.stringify(store));return;
  }
  const name=url.pathname==='/watch'?'tests/fixtures/browser.html':url.pathname.replace(/^\//,'');
  if(!allowed.has(name)){res.writeHead(404);res.end('Not found');return;}
  let data=fs.readFileSync(path.join(root,name));
  if(name==='popup/popup.html')data=data.toString().replace('<head>','<head><script>window.chrome=parent.chrome;</script>');
  res.setHeader('Content-Type',name.endsWith('.js')?'text/javascript;charset=utf-8':name.endsWith('.css')?'text/css;charset=utf-8':'text/html;charset=utf-8');
  res.setHeader('Cache-Control','no-store');res.end(data);
}).listen(8766,'127.0.0.1',()=>console.log('Fixture: http://127.0.0.1:8766/watch?v=fixture'));
