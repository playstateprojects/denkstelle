/** transcribe_and_ingest: one recording, start to finish.
 *
 *   1. transcript   FFmpeg -> Whisper -> source_segments. The transcript is the source of truth; if the source already has one
 *                   (a reprocess, or `npm run positions:rebuild`), it is reused and Whisper is not called again.
 *   2. positions    meaningful claims and viewpoints, each citing its segments (positions.ts)
 *   3. tags         1 to 3 per position, from the project's shared vocabulary (same LLM call, normalised in code)
 *   4. relations    Jev judges each new position against its nearest neighbours (relate.ts)
 *   5. neighbours   the nearest-neighbour edges themselves (relate.ts, same pass)
 *
 * Runs OUTSIDE the SvelteKit Worker (FFmpeg is needed): in the container, or locally via `npm run process:once`.
 * Claiming, retries and job/source status transitions live in queue.ts; this file only does the work and throws on failure.
 */
import {readFile,rm} from 'node:fs/promises';
import {join,extname} from 'node:path';
import type {Sql} from 'postgres';
import {downloadObject,tempWorkspace,ffmpeg,cloudflareAI,embeddings,vector} from './utils.ts';
import {retrieveContext} from './context.ts';
import {analysisModel,extractFromTranscript,checkSubstance,projectTags,storePositions,pruneTags,POSITIONS_VERSION} from './positions.ts';
import {relateProject} from './relate.ts';
import {PermanentError,type Job} from './queue.ts';

function parseVtt(vtt:string){
 const lines=vtt.replace(/\r/g,'').split('\n');const out:{start:number;end:number;text:string}[]=[];
 const stamp=(v:string)=>{const parts=v.replace(',','.').split(':').map(Number);return parts.reduce((a,n)=>a*60+n,0)};
 for(let i=0;i<lines.length;i++){
   const match=lines[i].match(/((?:\d+:)?\d\d:\d\d[.,]\d+)\s+-->\s+((?:\d+:)?\d\d:\d\d[.,]\d+)/);
   if(match){let txt='';while(++i<lines.length&&lines[i].trim())txt+=(txt?' ':'')+lines[i].replace(/<[^>]*>/g,'');out.push({start:stamp(match[1]),end:stamp(match[2]),text:txt});}
 }
 return out;
}
type Segment={start_ms:number;end_ms:number;text:string};
function normalizeSegments(result:any):Segment[]{
 const raw:any[]=Array.isArray(result?.segments)?result.segments:parseVtt(result?.vtt??'');
 return raw.map((s:any)=>({start_ms:Math.round(Number(s.start)*1000),end_ms:Math.round(Number(s.end)*1000),text:String(s.text??'').trim()}))
 .filter((s:Segment)=>s.text&&Number.isFinite(s.start_ms)&&Number.isFinite(s.end_ms)&&s.end_ms>s.start_ms);
}

type Stored={id:string;text:string;embedding:number[]};

/** Whisper the recording into source_segments, or return the transcript already stored. */
async function transcript(sql:Sql,sourceId:string,mediaKey:string):Promise<Stored[]>{
 const existing=await sql<{id:string;text:string;embedding:string|null}[]>`select id,text,embedding::text from source_segments where source_id=${sourceId} order by sequence`;
 if(existing.length){
  const missing=existing.filter(s=>!s.embedding);
  const vectors=await embeddings(missing.map(s=>s.text));
  for(let i=0;i<missing.length;i++)await sql`update source_segments set embedding=${vector(vectors[i])}::vector where id=${missing[i].id}`;
  const byId=new Map(missing.map((s,i)=>[s.id,vectors[i]]));
  return existing.map(s=>({id:s.id,text:s.text,embedding:byId.get(s.id)??JSON.parse(s.embedding!)}));
 }
 let tmp='';
 try{
  // `original` may be any audio file or a legacy video; `-vn` drops any video stream.
  tmp=await tempWorkspace();const original=join(tmp,`original${extname(mediaKey)}`);const audio=join(tmp,'speech.mp3');
  await downloadObject(mediaKey,original);
  await ffmpeg('-i',original,'-vn','-ac','1','-ar','16000','-c:a','libmp3lame','-b:a','48k',audio);
  const data=await readFile(audio);
  const result=await cloudflareAI('@cf/openai/whisper-large-v3-turbo',{audio:data.toString('base64'),task:'transcribe'});
  const segments=normalizeSegments(result);
  if(!segments.length)throw new Error('Whisper returned no timed segments; refusing to invent timestamps');
  const vectors=await embeddings(segments.map(s=>s.text));
  return await sql.begin(async tx=>{
   const out:Stored[]=[];
   for(let i=0;i<segments.length;i++){
    const s=segments[i];
    const [row]=await tx<{id:string}[]>`insert into source_segments(source_id,sequence,start_ms,end_ms,text,embedding)
     values(${sourceId},${i},${s.start_ms},${s.end_ms},${s.text},${vector(vectors[i])}::vector) returning id`;
    out.push({id:row.id,text:s.text,embedding:vectors[i]});
   }
   return out;
  });
 }finally{if(tmp)await rm(tmp,{recursive:true,force:true});}
}

export async function ingest(sql:Sql,job:Job):Promise<void>{
 const [source]=await sql<{media_key:string|null;project_id:string;status:string;question:string;title:string;contributor_label:string|null}[]>`
  select s.media_key,s.project_id,s.status,s.contributor_label,p.question,p.title
  from sources s join projects p on p.id=s.project_id where s.id=${job.source_id}`;
 if(!source)throw new PermanentError('Source no longer exists');
 if(source.status!=='uploaded')throw new PermanentError(`Source is "${source.status}", expected "uploaded"`);
 if(!source.media_key)throw new PermanentError('Source has no media');
 await sql`update sources set status='processing',updated_at=now() where id=${job.source_id}`;

 // 1. Transcript.
 const segments=await transcript(sql,job.source_id!,source.media_key);

 // 2 + 3. Positions and tags. The closest passages of the project's context documents go in as background; failing to find
 // any must never fail the recording.
 const modelId=analysisModel(process.env);
 const background=await retrieveContext(sql,source.project_id,segments.map(s=>s.embedding)).catch(e=>{console.error('Context retrieval failed; extracting without it:',e instanceof Error?e.message:e);return []});
 const extracted=await extractFromTranscript(process.env,modelId,{project:source.title,question:source.question,speakerName:source.contributor_label??undefined,
  segments:segments.map(s=>s.text),context:background,existingTags:await projectTags(sql,source.project_id)});
 // Jev drops the empty and generic ones. If Jev is down the job fails and retries: better late than unfiltered.
 const {kept,dropped}=await checkSubstance(process.env,source.question,extracted.positions);
 const vectors=await embeddings(kept.map(p=>p.text));

 // Reprocessing replaces this source's positions (their pairs cascade), never its transcript or media.
 await sql.begin(async tx=>{
  await tx`delete from positions where source_id=${job.source_id}`;
  await storePositions(tx,{projectId:source.project_id,sourceId:job.source_id!,modelId,
   items:kept.map((p,i)=>({text:p.text,quote:p.quote,segmentIds:p.segmentIndexes.map(n=>segments[n].id),tags:p.tags,substance:p.substance,embedding:vectors[i]}))});
  await tx`update sources set status='ready',title=coalesce(nullif(${extracted.title},''),title),
   analysis=${tx.json({title:extracted.title,summary:extracted.summary,positions:kept.length,dropped:dropped.map(d=>({text:d.text,substance:d.substance})),
    segments:segments.length,contextPassages:background.length,model:modelId,version:POSITIONS_VERSION})},
   processing_model=${`whisper-large-v3-turbo + ${modelId}`},updated_at=now() where id=${job.source_id}`;
 });
 await pruneTags(sql,source.project_id);

 // 4 + 5. Relations and neighbours, project-wide. A failure here must not fail the job (a retry would redo the extraction);
 // unjudged pairs are picked up by the next run or by `npm run positions:relate -- <projectId>`.
 try{
  const r=await relateProject(sql,process.env,source.project_id);
  if(r.failed.length)console.error(`${r.failed.length} pair(s) not judged; \`npm run positions:relate -- ${source.project_id}\` retries. First error:`,r.failed[0].error);
  console.log('Processed',job.source_id,segments.length,'segments',kept.length,'positions',`(${dropped.length} dropped)`,r.judged,'pairs judged');
 }catch(e){console.error('Relating failed; the recording is ready, run `npm run positions:relate`:',e instanceof Error?e.message:e)}
}
