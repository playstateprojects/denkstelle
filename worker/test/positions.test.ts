/** Pure parts of the simplified pipeline: grounding extracted positions, tags, Jev's relation decision, pairing neighbours,
 * and choosing context passages. No database or model needed. */
import {test} from 'node:test';
import assert from 'node:assert/strict';
import {groundPositions,normaliseTag,transcriptUser,substanceQuestions,MAX_TAGS} from '../src/positions.ts';
import {decide,toPairs,mergeCandidates,relationState,type Probs} from '../src/relate.ts';
import {pickPassages,type ContextHit} from '../src/context.ts';

test('groundPositions keeps grounded positions and drops the rest',()=>{
 const out=groundPositions({title:' Booking ',summary:'S',positions:[
  {text:'The laser cutter is booked out for weeks.',quote:'booked for weeks',segment_indexes:[2,0,2],tags:['Booking','#laser_cutter','booking']},
  {text:'Cites a segment that does not exist.',segment_indexes:[9]},
  {text:'Cites nothing at all, so it goes.',segment_indexes:[]},
  {text:'  the laser cutter is booked out for weeks.  ',segment_indexes:[1]},
  {text:'Too short',segment_indexes:[0]},
  {text:'Newcomers should be shown where the tools are.',segment_indexes:[1,7],tags:[]},
 ]},3);
 assert.equal(out.title,'Booking');
 assert.deepEqual(out.positions,[
  {text:'The laser cutter is booked out for weeks.',quote:'booked for weeks',segmentIndexes:[0,2],tags:['booking','laser cutter']},
  {text:'Newcomers should be shown where the tools are.',quote:'',segmentIndexes:[1],tags:[]},
 ]);
});

test('groundPositions caps positions and tags, and rejects a malformed answer',()=>{
 const many={positions:Array.from({length:30},(_,i)=>({text:`Distinct position number ${i}`,segment_indexes:[0],tags:['a1','b2','c3','d4','e5']}))};
 const out=groundPositions(many,1,5);
 assert.equal(out.positions.length,5);
 assert.equal(out.positions[0].tags.length,MAX_TAGS);
 assert.throws(()=>groundPositions({positions:'no'},1),/does not match the expected shape/);
});

test('normaliseTag lower-cases, collapses spaces and strips punctuation',()=>{
 assert.equal(normaliseTag('  Opening   Hours! '),'opening hours');
 assert.equal(normaliseTag('#Öffnungszeiten'),'öffnungszeiten');
 assert.equal(normaliseTag('x'),'');
 assert.equal(normaliseTag('a'.repeat(41)),'');
});

test('transcriptUser numbers segments and lists existing tags',()=>{
 const u=transcriptUser({project:'P',question:'Q?',segments:['One.','Two.'],existingTags:['booking','price'],context:[{label:'Book, p.3',text:'Ctx'}]});
 assert.match(u,/EXISTING TAGS: booking, price/);
 assert.match(u,/\[0\] One\.\n\[1\] Two\./);
 assert.match(u,/\[C1\] \(Book, p\.3\) Ctx/);
 assert.match(transcriptUser({project:'P',question:'Q',segments:[],existingTags:[]}),/EXISTING TAGS: \(none yet\)/);
});

test('substanceQuestions asks one Noul per position, naming it',()=>{
 const q=substanceQuestions([{text:'A'},{text:'B'}]);
 assert.deepEqual(Object.keys(q),['p0','p1']);
 assert.match(q.p1.instructions,/"B"/);
});

const p=(equivalent:number,agree:number,contradict:number,unrelated:number):Probs=>({equivalent,agree,contradict,unrelated});
test('decide follows the rubric rules in order',()=>{
 // Rule 1: agreeing side and contradict both >= .25 and within .2.
 assert.equal(decide(p(.1,.3,.35,.25)).label,'insufficient_context');
 // Rule 2: top option >= .5.
 assert.deepEqual([decide(p(.7,.1,.1,.1)).label,decide(p(.05,.05,.8,.1)).label,decide(p(.1,.1,.1,.7)).label],['equivalent','contradicts','unrelated']);
 // Rule 3: no option reaches .5 but equivalent + agree does.
 const r3=decide(p(.3,.3,.1,.3));assert.equal(r3.label,'agrees');assert.ok(Math.abs(r3.p-.6)<1e-9);
 // Rule 4: nothing is likely enough.
 assert.equal(decide(p(.2,.2,.2,.4)).label,'insufficient_context');
});

test('toPairs folds both directions into one unordered pair with the better rank',()=>{
 const pairs=toPairs([{a:'b',b:'a',rank:3,sim:.8},{a:'a',b:'b',rank:1,sim:.8},{a:'a',b:'c',rank:2,sim:.6}]);
 assert.deepEqual([...pairs.values()],[{a:'a',b:'b',rank:1,sim:.8},{a:'a',b:'c',rank:2,sim:.6}]);
});

test('relationState includes what each speaker said only when known, truncated',()=>{
 assert.deepEqual(relationState({text:'A',said:''},{text:'B',said:''}),{statement_a:'A',statement_b:'B'});
 assert.equal(relationState({text:'A',said:'x'.repeat(900)},{text:'B',said:'y'}).what_speaker_a_said.length,600);
});

test('pickPassages keeps each passage once at its best distance, best first, within the budget',()=>{
 const hit=(id:string,dist:number,len=100):ContextHit=>({id,label:`L${id}`,text:'x'.repeat(len),dist});
 const out=pickPassages([hit('a',.5),hit('b',.2),hit('a',.1),hit('c',.3,5000)],6,300);
 assert.deepEqual(out.map(o=>o.label),['La','Lb']);
});

test('mergeCandidates unions neighbour and tag pairs, one entry per unordered pair',()=>{
 const out=mergeCandidates([{a:'a',b:'b',rank:1,sim:.9}],[{a:'b',b:'a',sim:.9,shared:2},{a:'c',b:'a',sim:.2,shared:1}]);
 assert.deepEqual(out,[{a:'a',b:'b',sim:.9,rank:1,shared:2},{a:'a',b:'c',sim:.2,rank:null,shared:1}]);
});
