/** Re-extract positions for every ready source of a project from the transcripts already stored, then relate them.
 *   npm run positions:rebuild -- <projectId> [--queue-only]
 * Recordings are re-queued as transcribe_and_ingest (their transcript is reused, Whisper is not called again);
 * context documents that were added with "extract" are re-read from the start. Then the queue is drained here, unless
 * --queue-only is given (the deployed processor picks the jobs up instead).
 */
import {database} from '../worker/src/utils.ts';
import {drainQueue} from '../worker/src/drain.ts';

const [projectId]=process.argv.slice(2).filter(a=>!a.startsWith('--'));
if(!projectId||!/^[a-f0-9-]{36}$/i.test(projectId)){console.error('Usage: npm run positions:rebuild -- <projectId> [--queue-only]');process.exit(1)}
const queueOnly=process.argv.includes('--queue-only');

const sql=database();
try{
  const queued=await sql.begin(async tx=>{
    const recs=await tx<{id:string}[]>`update sources set status='uploaded',updated_at=now()
      where project_id=${projectId} and role='contribution' and status='ready' and media_key is not null returning id`;
    for(const r of recs)await tx`insert into processing_jobs(source_id,kind,status) values(${r.id},'transcribe_and_ingest','queued')`;
    const docs=await tx<{id:string}[]>`update sources set status='uploaded',updated_at=now(),
      analysis=(coalesce(analysis,'{}'::jsonb)-'cursor'-'done'-'positions'-'statements')
      where project_id=${projectId} and role='context' and status='ready' and coalesce((analysis->>'extract')::boolean,false) returning id`;
    for(const d of docs)await tx`insert into processing_jobs(source_id,kind,status) values(${d.id},'ingest_context','queued') on conflict do nothing`;
    return {recordings:recs.length,documents:docs.length};
  });
  console.log(`Queued ${queued.recordings} recording(s) and ${queued.documents} document(s)`);
  if(!queueOnly){
    const result=await drainQueue(sql);
    console.log(`Done: ${JSON.stringify(result)}`);
    if(result.failed)process.exitCode=1;
  }
}finally{await sql.end();}
