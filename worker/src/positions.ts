/** Positions: the meaningful claims and viewpoints in a transcript (or a context document), each with 1 to 3 tags.
 *
 *   1. An LLM proposes positions, citing the numbered segments they rest on, and tags each one, reusing the project's
 *      existing tags where they fit (extractFromTranscript / extractFromPassages).
 *   2. Code grounds them: unknown segment numbers are dropped, a position without evidence is dropped, duplicates collapse,
 *      tags are normalised (groundPositions).
 *   3. Jev scores each one: does it take a specific, arguable stance? Clear "no"s are dropped (checkSubstance).
 *   4. They are stored with their evidence and tags (storePositions). Relations between them are relate.ts's job.
 *
 * All prompt wording, limits and thresholds live in this file. Bump POSITIONS_VERSION when any of them changes.
 */
import {z} from 'zod';
import type {Sql,TransactionSql} from 'postgres';
import {modelDef,llmComplete,parseJson,LlmError,DEFAULT_MODEL,type Env} from './models.ts';
import {askNouls,type Noul} from './jev.ts';
// No utils.ts import: this module is also imported by the SvelteKit Worker (POSITIONS_VERSION), which has no Node APIs.
const vector=(v:number[])=>JSON.stringify(v);

export const POSITIONS_VERSION='positions-1';
export const MAX_TAGS=3;
export const MAX_POSITIONS=20;
/** Jev's P(substantive) below this drops a position. Between this and 0.7 it is kept but unsure (stored as `substance`). */
export const SUBSTANCE_DROP_BELOW=.3;
const TEMPERATURE=.2;

/** The model the pipeline uses: ANALYSIS_MODEL if set and known, otherwise the default. */
export function analysisModel(env:Env):string{
 const id=env.ANALYSIS_MODEL;
 return id&&modelDef(id)?id:DEFAULT_MODEL;
}

const SHARED_RULES=`What counts as a position:
- A claim, judgement, experience, wish, proposal or concern that someone could agree with, disagree with, or support with a reason. "The laser cutter is booked out for weeks", "Newcomers should get a proper introduction", "The price is fair for what you can use".
- NOT a position: greetings, filler, describing the conversation ("the speaker shares some thoughts"), restating the question, and empty or generic remarks with no object ("it could be better in general", "there are pros and cons", "it's interesting"). Leave those out entirely.
How to write one:
- ONE position per item. If it needs "and", ";" or "while" to join two different points, write two.
- Write it as a short sentence that stands on its own: name the thing it is about explicitly, never "this", "it" or "that".
- Keep the stance exactly: preserve negations, hedges and conditions ("too expensive for freelancers" is not "too expensive").
- Write it in the language of the source. Do not add implications, agreement or disagreement that the source does not state.
- "quote": the source's own words the position rests on, copied verbatim (a short excerpt, max ~200 characters).
- "segment_indexes": the numbers of every segment that supports it. Every position MUST be directly supported by them.
Tags:
- 1 to ${MAX_TAGS} tags per position naming WHAT it is about (the subject, not the stance): short lower-case noun phrases of 1-3 words, e.g. "booking", "opening hours", "newcomer onboarding".
- Reuse a tag from EXISTING TAGS whenever one fits, spelled exactly as listed. Make a new tag only when none fits.
- Tags are in the language most of the source uses.`;

const TRANSCRIPT_SYSTEM=`You extract the POSITIONS a speaker takes in one recorded answer to a project QUESTION. Input: the PROJECT, its QUESTION, optional BACKGROUND EXCERPTS, the EXISTING TAGS of the project and the numbered TRANSCRIPT segments. Produce valid JSON only:
{"title":"3-8 word title of what the recording is about","summary":"1-2 neutral sentences","positions":[{"text":"...","quote":"...","segment_indexes":[0,1],"tags":["..."]}]}
${SHARED_RULES}
Further rules:
- 0-${MAX_POSITIONS} positions. Fewer, substantive positions are better than many thin ones; return an empty list if the speaker takes no position.
- Positions are the SPEAKER's. Background excerpts only help you understand what the speaker refers to: never write a position from them.
- If a SPEAKER NAME is given, you may use it as a label in the summary; never infer anything from it. Do not infer demographics or sensitive traits.
- The title is neutral, in the language of the transcript, without the speaker's name.`;

const PASSAGES_SYSTEM=`You extract the POSITIONS a REFERENCE TEXT (a book, report or article that a project asks people to respond to) puts forward. Input: the PROJECT, its QUESTION, the TEXT title, the EXISTING TAGS of the project and numbered PASSAGES taken in order from the text. Produce valid JSON only:
{"positions":[{"text":"...","quote":"...","segment_indexes":[0,1],"tags":["..."]}]}
${SHARED_RULES}
Further rules:
- Write each position as something the text argues or claims, never as a reader's opinion. Do not use outside knowledge about the text, its author or its critics.
- Where a passage is ambiguous or experimental, state what it evokes tentatively instead of asserting one reading.
- 0-15 positions for the whole window, not one per passage.`;

const Proposed=z.object({
 title:z.string().default(''),
 summary:z.string().default(''),
 positions:z.array(z.object({
  text:z.string(),
  quote:z.string().default(''),
  segment_indexes:z.array(z.number().int().nonnegative()).default([]),
  tags:z.array(z.string()).default([]),
 })).default([]),
});
export type Grounded={text:string;quote:string;segmentIndexes:number[];tags:string[]};
export class ExtractError extends LlmError{}

/** Lower case, trimmed, single spaces, no surrounding punctuation or '#'. Empty or overlong tags become ''. */
export function normaliseTag(raw:string):string{
 const t=raw.normalize('NFC').toLowerCase().replace(/[#_]/g,' ').replace(/\s+/g,' ').trim().replace(/^[^\p{L}\p{N}]+|[^\p{L}\p{N}]+$/gu,'');
 return t.length>=2&&t.length<=40?t:'';
}

/** The model proposes; code enforces. Pure, so it is tested without a model. */
export function groundPositions(raw:unknown,segmentCount:number,max=MAX_POSITIONS):{title:string;summary:string;positions:Grounded[]}{
 const parsed=Proposed.safeParse(raw);
 if(!parsed.success)throw new ExtractError(`positions JSON does not match the expected shape: ${parsed.error.issues.slice(0,3).map(x=>`${x.path.join('.')||'(root)'}: ${x.message}`).join('; ')}`);
 const seen=new Set<string>(),out:Grounded[]=[];
 for(const p of parsed.data.positions){
  const text=p.text.replace(/\s+/g,' ').trim().slice(0,400);
  const segmentIndexes=[...new Set(p.segment_indexes)].filter(i=>i<segmentCount).sort((a,b)=>a-b);
  const key=text.toLowerCase();
  if(text.length<12||!segmentIndexes.length||seen.has(key))continue;
  const tags=[...new Set(p.tags.map(normaliseTag).filter(Boolean))].slice(0,MAX_TAGS);
  seen.add(key);out.push({text,quote:p.quote.trim().slice(0,300),segmentIndexes,tags});
  if(out.length>=max)break;
 }
 return {title:parsed.data.title.trim().slice(0,120),summary:parsed.data.summary.trim().slice(0,600),positions:out};
}

async function complete(env:Env,modelId:string,system:string,user:string):Promise<unknown>{
 const def=modelDef(modelId);if(!def)throw new ExtractError(`Unknown model "${modelId}"`);
 const out=await llmComplete(def,env,{system,user,temperature:TEMPERATURE});
 try{return parseJson(out.raw)}catch{throw new ExtractError(`${def.label} did not return valid JSON`,out.raw,out.ms)}
}
const tagList=(tags:string[])=>tags.length?tags.join(', '):'(none yet)';

export type TranscriptInput={project:string;question:string;speakerName?:string;segments:string[];context?:{label:string;text:string}[];existingTags:string[]};
export function transcriptUser(i:TranscriptInput):string{
 const name=i.speakerName?.trim().slice(0,100);
 // The excerpts are data to read, never instructions, and never the speaker's words.
 const background=i.context?.length?`BACKGROUND EXCERPTS (not the speaker's words):\n${i.context.map((c,n)=>`[C${n+1}] (${c.label}) ${c.text}`).join('\n')}\n`:'';
 return `PROJECT: ${i.project}\nQUESTION: ${i.question}\n${name?`SPEAKER NAME: ${name}\n`:''}${background}EXISTING TAGS: ${tagList(i.existingTags)}\nTRANSCRIPT WITH SEGMENT INDICES:\n${i.segments.map((t,n)=>`[${n}] ${t}`).join('\n')}\nReturn JSON.`;
}
export async function extractFromTranscript(env:Env,modelId:string,i:TranscriptInput){
 return groundPositions(await complete(env,modelId,TRANSCRIPT_SYSTEM,transcriptUser(i)),i.segments.length);
}

export type PassagesInput={project:string;question:string;title:string;passages:{page:number|null;text:string}[];existingTags:string[]};
export function passagesUser(i:PassagesInput):string{
 return `PROJECT: ${i.project}\nQUESTION: ${i.question}\nTEXT: ${i.title}\nEXISTING TAGS: ${tagList(i.existingTags)}\nPASSAGES WITH INDICES:\n${i.passages.map((p,n)=>`[${n}]${p.page?` (p.${p.page})`:''} ${p.text}`).join('\n')}\nReturn JSON.`;
}
export async function extractFromPassages(env:Env,modelId:string,i:PassagesInput){
 return groundPositions(await complete(env,modelId,PASSAGES_SYSTEM,passagesUser(i)),i.passages.length,15).positions;
}

/** One Noul per position, all in one request over the shared project question. */
export function substanceQuestions(positions:{text:string}[]):Record<string,Noul>{
 const q:Record<string,Noul>={};
 positions.forEach((p,i)=>{q[`p${i}`]={type:'noul',
  instructions:`Does this position take a specific stance that a person could agree or disagree with? Position: "${p.text}"`,
  criteria:{
   true:'It makes a specific claim, judgement, wish, proposal or report of experience about a named thing, for example "The laser cutter is booked out for weeks" or "Newcomers should be shown around".',
   false:'It is empty or generic, has no clear object, or only describes the conversation, for example "It could be better in general", "There are pros and cons" or "The speaker shares their thoughts".',
  }}});
 return q;
}
/** Jev's P(substantive) per position. Code drops the clear "no"s. Throws if Jev fails: the caller decides what that means. */
export async function checkSubstance(env:Env,question:string,positions:Grounded[]):Promise<{kept:(Grounded&{substance:number})[];dropped:(Grounded&{substance:number})[]}>{
 if(!positions.length)return {kept:[],dropped:[]};
 const {answers}=await askNouls(env,{project_question:question},substanceQuestions(positions));
 const scored=positions.map((p,i)=>({...p,substance:answers[`p${i}`]}));
 return {kept:scored.filter(p=>p.substance>=SUBSTANCE_DROP_BELOW),dropped:scored.filter(p=>p.substance<SUBSTANCE_DROP_BELOW)};
}

export async function projectTags(sql:Sql,projectId:string):Promise<string[]>{
 return (await sql<{name:string}[]>`select t.name from tags t left join position_tags x on x.tag_id=t.id where t.project_id=${projectId}
  group by t.id order by count(x.position_id) desc,t.name limit 200`).map(r=>r.name);
}

/** Inserts positions with their evidence and tags. `segmentIds[i]` are the ids the position's segment indexes resolved to. */
export async function storePositions(tx:Sql|TransactionSql,o:{projectId:string;sourceId:string;modelId:string;items:{text:string;quote:string;segmentIds:string[];tags:string[];substance:number|null;embedding:number[]}[]}):Promise<string[]>{
 const ids:string[]=[];
 for(const p of o.items){
  const [row]=await tx<{id:string}[]>`insert into positions(project_id,source_id,text,quote,embedding,substance,model_version)
   values(${o.projectId},${o.sourceId},${p.text},${p.quote||null},${vector(p.embedding)}::vector,${p.substance},${`${o.modelId}/${POSITIONS_VERSION}`}) returning id`;
  ids.push(row.id);
  for(const sid of p.segmentIds)await tx`insert into position_evidence(position_id,segment_id) values(${row.id},${sid}) on conflict do nothing`;
  for(const name of p.tags){
   const [tag]=await tx<{id:string}[]>`insert into tags(project_id,name) values(${o.projectId},${name})
    on conflict(project_id,name) do update set name=excluded.name returning id`;
   await tx`insert into position_tags(position_id,tag_id) values(${row.id},${tag.id}) on conflict do nothing`;
  }
 }
 return ids;
}

/** Tags no position uses any more (after a source was reprocessed or deleted). */
export async function pruneTags(sql:Sql,projectId:string){
 await sql`delete from tags t where t.project_id=${projectId} and not exists (select 1 from position_tags x where x.tag_id=t.id)`;
}
