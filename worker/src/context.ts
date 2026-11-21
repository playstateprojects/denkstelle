/** ingest_context: the worker half of project context documents (sources with role 'context').
 *
 * 1. Embed the document's passages, so a recording's extraction can pull in the passages it is talking about (retrieveContext).
 * 2. If the document was added with "extract", read it in windows of consecutive passages and store the positions the text
 *    puts forward, tagged like a speaker's. They join the graph as positions from a text, never counted as people.
 *
 * A book is hundreds of passages, so this is resumable: each job works for a time budget (well under the queue's
 * 30-minute reaper), commits progress after every window (`analysis.cursor`), then queues its own continuation.
 * Progress and the positions it produced are written in one transaction, so a crash never duplicates a window.
 */
import type {Sql} from 'postgres';
import {embeddings,vector} from './utils.ts';
import {analysisModel,extractFromPassages,checkSubstance,projectTags,storePositions} from './positions.ts';
import {relateProject} from './relate.ts';
import {PermanentError,type Job} from './queue.ts';

/** Passages per extraction call: about 30,000 characters. */
export const WINDOW=24;
const BUDGET_MS=10*60_000;

export type Passage={id:string;sequence:number;page:number|null;text:string};
type State={chars?:number;chunks?:number;pages?:number;extract?:boolean;cursor?:number;positions?:number;done?:boolean};

export async function ingestContext(sql:Sql,job:Job):Promise<void>{
 if(!job.source_id)throw new PermanentError('ingest_context job has no source');
 const [src]=await sql<{id:string;project_id:string;title:string;role:string;status:string;analysis:State|null;question:string;project_title:string}[]>`
  select s.id,s.project_id,s.title,s.role,s.status,s.analysis,p.question,p.title as project_title
  from sources s join projects p on p.id=s.project_id where s.id=${job.source_id}`;
 if(!src)throw new PermanentError('Source no longer exists');
 if(src.role!=='context')throw new PermanentError(`Source has role "${src.role}", expected "context"`);
 // 'processing' is accepted: a continuation job finds the source where the previous job left it.
 if(src.status!=='uploaded'&&src.status!=='processing')throw new PermanentError(`Source is "${src.status}"`);
 await sql`update sources set status='processing',updated_at=now() where id=${src.id}`;
 const state:State={...(src.analysis??{})};
 const deadline=Date.now()+BUDGET_MS;
 const later=async()=>{
  // The current job is still 'running' while this insert happens; the unique index only covers 'queued' rows.
  await sql`insert into processing_jobs(source_id,kind,status) values(${src.id},'ingest_context','queued') on conflict do nothing`;
 };

 // 1. Embeddings.
 for(;;){
  const rows=await sql<{id:string;text:string}[]>`select id,text from source_segments where source_id=${src.id} and embedding is null order by sequence limit 100`;
  if(!rows.length)break;
  if(Date.now()>deadline)return later();
  const vectors=await embeddings(rows.map(r=>r.text));
  await sql.begin(async tx=>{for(let i=0;i<rows.length;i++)await tx`update source_segments set embedding=${vector(vectors[i])}::vector where id=${rows[i].id}`});
 }

 // 2. Positions from the text itself.
 if(state.extract&&!state.done){
  const modelId=analysisModel(process.env);
  // A fresh read (cursor 0) replaces whatever an earlier read stored.
  if(!state.cursor)await sql`delete from positions where source_id=${src.id}`;
  for(;;){
   const cursor=state.cursor??0;
   const passages=await sql<Passage[]>`select id,sequence,page_number as page,text from source_segments where source_id=${src.id} and sequence>=${cursor} order by sequence limit ${WINDOW}`;
   if(!passages.length)break;
   if(Date.now()>deadline)return later();
   const found=await extractFromPassages(process.env,modelId,{project:src.project_title,question:src.question,title:src.title,passages,existingTags:await projectTags(sql,src.project_id)});
   const {kept}=await checkSubstance(process.env,src.question,found);
   const vectors=await embeddings(kept.map(f=>f.text));
   const next:State={...state,cursor:passages[passages.length-1].sequence+1,positions:(state.positions??0)+kept.length};
   await sql.begin(async tx=>{
    await storePositions(tx,{projectId:src.project_id,sourceId:src.id,modelId,
     items:kept.map((p,i)=>({text:p.text,quote:p.quote,segmentIds:p.segmentIndexes.map(n=>passages[n].id),tags:p.tags,substance:p.substance,embedding:vectors[i]}))});
    await tx`update sources set analysis=${tx.json(next)},updated_at=now() where id=${src.id}`;
   });
   Object.assign(state,next);
  }
 }

 state.done=true;
 await sql`update sources set status='ready',analysis=${sql.json(state)},updated_at=now() where id=${src.id}`;
 // Like a recording, a finished document's positions are related to the rest. A failure here must not fail the job.
 if(state.positions){
  try{
   const r=await relateProject(sql,process.env,src.project_id);
   if(r.failed.length)console.error(`${r.failed.length} pair(s) not judged; \`npm run positions:relate -- ${src.project_id}\` retries. First error:`,r.failed[0].error);
  }catch(e){console.error('Relating failed; the document is ready, run `npm run positions:relate`:',e instanceof Error?e.message:e)}
 }
 console.log('Context ready',src.id,state.chunks,'passages',state.positions??0,'positions');
}


export type ContextHit={id:string;label:string;text:string;dist:number};
/** The closest distinct passages, best first, within a character budget. Pure. */
export function pickPassages(hits:ContextHit[],max=6,maxChars=5000):{label:string;text:string}[]{
 const best=new Map<string,ContextHit>();
 for(const h of hits){const cur=best.get(h.id);if(!cur||h.dist<cur.dist)best.set(h.id,h)}
 const out:{label:string;text:string}[]=[];let chars=0;
 for(const h of [...best.values()].sort((a,b)=>a.dist-b.dist)){
  if(out.length>=max||chars+h.text.length>maxChars)break;
  out.push({label:h.label,text:h.text});chars+=h.text.length;
 }
 return out;
}

/** Passages of the project's context documents closest to what a speaker said: for each transcript segment vector, its
 * nearest passages; then the best few overall. Returns nothing when the project has no embedded context. */
export async function retrieveContext(sql:Sql,projectId:string,vectors:number[][],opts:{perQuery?:number;max?:number;maxChars?:number;maxQueries?:number}={}):Promise<{label:string;text:string}[]>{
 const [any]=await sql<{one:number}[]>`select 1 as one from source_segments g join sources s on s.id=g.source_id
  where s.project_id=${projectId} and s.role='context' and g.embedding is not null limit 1`;
 if(!any||!vectors.length)return [];
 // A long recording has many segments: sample evenly rather than query every one.
 const cap=opts.maxQueries??40,step=Math.max(1,Math.ceil(vectors.length/cap));
 const queries=vectors.filter((_,i)=>i%step===0);
 const hits:ContextHit[]=[];
 for(let i=0;i<queries.length;i+=8){
  const batch=await Promise.all(queries.slice(i,i+8).map(v=>sql<{id:string;title:string;page:number|null;text:string;dist:number}[]>`
   select g.id,s.title,g.page_number as page,g.text,(g.embedding <=> ${vector(v)}::vector)::float8 as dist
   from source_segments g join sources s on s.id=g.source_id
   where s.project_id=${projectId} and s.role='context' and g.embedding is not null
   order by g.embedding <=> ${vector(v)}::vector limit ${opts.perQuery??3}`));
  for(const rows of batch)for(const r of rows)hits.push({id:r.id,label:`${r.title}${r.page?`, p.${r.page}`:''}`,text:r.text,dist:r.dist});
 }
 return pickPassages(hits,opts.max,opts.maxChars);
}
