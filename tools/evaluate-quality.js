#!/usr/bin/env node
/* Reproducible quality readout; heuristic flags are NOT semantic accuracy scores. */
'use strict';
const fs=require('node:fs'),path=require('node:path'),vm=require('node:vm');
const quality=require('../content/quality.js');
const corpus=require('../tests/fixtures/quality-corpus.json');
function evaluate(cases,predictions) {
  const map=new Map(predictions.map(p=>[p.id,p]));
  if(map.size!==predictions.length)throw new Error('Duplicate prediction ids');
  for(const id of map.keys())if(!cases.some(c=>c.id===id))throw new Error('Unknown prediction id: '+id);
  const rows=cases.map(c=>{
    const p=map.get(c.id)||{},text=typeof p.text==='string'?p.text:'';
    const signals=quality.assess(c.source,text);
    const missingTerms=(c.requiredTerms||[]).filter(t=>!text.includes(t));
    const literalErrors=(c.avoid||[]).filter(t=>text.includes(t));
    const humanRating=Number.isFinite(p.humanRating)&&p.humanRating>=1&&p.humanRating<=5?p.humanRating:null;
    return {id:c.id,category:c.category,source:c.source,reference:c.reference,text,missing:!text.trim(),
      heuristicScore:signals.score,flags:signals.reasons,missingTerms,literalErrors,
      latencyMs:p.latencyMs??null,humanRating};
  });
  const ratings=rows.map(r=>r.humanRating).filter(r=>r!==null);
  return {corpusVersion:corpus.version,total:rows.length,missing:rows.filter(r=>r.missing).length,
    flagged:rows.filter(r=>r.heuristicScore>=3).length,terminologyFailures:rows.filter(r=>r.missingTerms.length).length,
    literalFailures:rows.filter(r=>r.literalErrors.length).length,
    humanRated:ratings.length,humanMean:ratings.length?ratings.reduce((a,b)=>a+b,0)/ratings.length:null,
    note:'Heuristic flags require human review. References are examples, not an exact-match quality metric. Use humanRating (1–5) to compare meaning, tone and fluency.',rows};
}
async function main(args) {
  const opt=name=>{const i=args.indexOf(name);return i<0?null:args[i+1];};
  if(args.includes('--help')) {console.log('node tools/evaluate-quality.js --predictions answers.json --output report.json\nOR --engine gemini --model MODEL --output report.json (uses PFS_BENCH_API_KEY)\nAnswers: [{"id":"idiom-hood","text":"...","humanRating":4}]\n--reference-check: evaluate the corpus references offline to inspect heuristic false positives.');return;}
  let predictions,engine=opt('--engine'),model=opt('--model');
  if(opt('--predictions'))predictions=JSON.parse(fs.readFileSync(opt('--predictions'),'utf8'));
  else if(args.includes('--reference-check'))predictions=corpus.cases.map(c=>({id:c.id,text:c.reference}));
  else {
    const engines=['gemini','claude','deepseek','openrouter','huggingface','aihubmix','bai'];
    if(!engines.includes(engine)||!model)throw new Error('Provide --predictions, --reference-check, or a supported --engine and --model.');
    const apiKey=process.env.PFS_BENCH_API_KEY;
    if(!apiKey)throw new Error('PFS_BENCH_API_KEY is required; the tool does not read extension credentials.');
    const sandbox={console,setTimeout,clearTimeout,AbortController,TextEncoder,fetch,
      chrome:{runtime:{onMessage:{addListener(){}}}}};
    vm.createContext(sandbox);vm.runInContext(fs.readFileSync(path.join(__dirname,'..','background.js'),'utf8'),sandbox);
    predictions=[];
    for(const c of corpus.cases){
      const started=Date.now();
      try {
        const result=await sandbox.handleTranslateBatch({engine,[engine+'ApiKey']:apiKey,[engine+'Model']:model,
          sourceLang:'en',targetLang:'fa',texts:[c.source],translationStyle:c.style||'auto',glossary:c.glossary||[],forceRefresh:true});
        predictions.push({id:c.id,text:result[0]||'',latencyMs:Date.now()-started});
      }catch{predictions.push({id:c.id,text:'',latencyMs:Date.now()-started,error:'Translation request failed'});}
    }
  }
  if(!Array.isArray(predictions))throw new Error('Predictions must be an array.');
  const report={...evaluate(corpus.cases,predictions),engine:engine||'provided',model:model||null,createdAt:new Date().toISOString()};
  if(opt('--output'))fs.writeFileSync(opt('--output'),JSON.stringify(report,null,2)+'\n');
  const {rows,...summary}=report;console.log(JSON.stringify(summary,null,2));
}
if(require.main===module)main(process.argv.slice(2)).catch(err=>{console.error(err.message);process.exitCode=1;});
module.exports={evaluate};
