'use strict';
const test=require('node:test'),assert=require('node:assert/strict');
const {evaluate}=require('../tools/evaluate-quality.js');
test('quality report separates missing output, terminology, idioms and human ratings',()=>{
  const cases=[{id:'one',source:'under the hood',reference:'پشت صحنه',avoid:['زیر کاپوت']},{id:'two',source:'model',reference:'مدل',requiredTerms:['مدل']}];
  const report=evaluate(cases,[{id:'one',text:'زیر کاپوت',humanRating:1}]);
  assert.equal(report.missing,1);assert.equal(report.literalFailures,1);assert.equal(report.terminologyFailures,1);assert.equal(report.humanMean,1);assert.equal(report.humanRated,1);
  assert.throws(()=>evaluate(cases,[{id:'one'},{id:'one'}]),/Duplicate/);
});
test('literal illness and established technical acronyms are not false positives',()=>{
  const q=require('../content/quality.js');
  assert.equal(q.assess('She is sick today and cannot come to work.','او امروز بیمار است و نمی‌تواند سر کار بیاید.').suspect,false);
  assert.equal(q.assess('Use the HTTP API to send JSON to the server.','با رابط HTTP API دادهٔ JSON را به سرور بفرستید.').suspect,false);
  assert.equal(q.assess("That's sick!",'این بیمار است!').suspect,true);
  assert.equal(q.assess('Translate the whole sentence.','This is untranslated English.').suspect,true);
});
