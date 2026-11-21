import { error, fail, type PageServerLoad, type Actions } from '@sveltejs/kit';
import { requireAdmin,requireProjectAccess } from '$lib/server/access';
import {connect} from '$lib/server/db';
import {notifyJobs} from '$lib/server/jobs';
import {mediaBucket,maxGreetingBytes,greetingMime,mediaExtension} from '$lib/server/media';
import {POSITIONS_VERSION} from '../../../../../worker/src/positions';
import {contextFileKind,titleFromFilename,maxContextBytes,maxContextChars,maxContextDocs} from '$lib/context-text';
import {ContextError,pdfPages,textPages,saveContext} from '$lib/server/context';
type ContextDoc={id:string;title:string;kind:string;status:string;size_bytes:number|null;created_at:string;analysis:{chars?:number;chunks?:number;pages?:number;extract?:boolean;cursor?:number;positions?:number}|null};
export const load:PageServerLoad=async({params,locals,url,platform})=>{
  const u=requireAdmin(locals,url,platform);const sql=connect(platform);
  try{
    const project=await requireProjectAccess(sql,params.id,u.id);
    const [sources,tags,relations,contextDocs]=await Promise.all([
      // Only participant contributions: context documents are listed separately and must never be offered for reprocessing.
      sql<{id:string;title:string;status:string;contributor_label:string|null;created_at:string;analysis:unknown;mime_type:string|null;kind:string;positions:number}[]>`
        select s.id,s.title,s.status,s.contributor_label,s.created_at,s.analysis,s.mime_type,s.kind,(select count(*)::int from positions p where p.source_id=s.id) as positions
        from sources s where s.project_id=${params.id} and s.role='contribution' order by s.created_at desc limit 150`,
      // source_count is RECORDINGS only; positions counts every position with the tag, context documents included.
      sql<{name:string;positions:number;source_count:number}[]>`select t.name,count(distinct p.id)::int as positions,
        count(distinct p.source_id) filter (where so.role='contribution')::int as source_count
        from tags t join position_tags x on x.tag_id=t.id join positions p on p.id=x.position_id join sources so on so.id=p.source_id
        where t.project_id=${params.id} group by t.id order by source_count desc,positions desc,t.name limit 60`,
      sql<{relation:string|null;n:number}[]>`select relation,count(*)::int as n from position_pairs where project_id=${params.id} group by relation`,
      sql<ContextDoc[]>`select id,title,kind,status,size_bytes::int as size_bytes,created_at,analysis from sources where project_id=${params.id} and role='context' order by created_at desc`
    ]);
    // A recording is stale when its positions came from an older version of the extraction (worker/src/positions.ts).
    const marked=sources.map(s=>{
      const a=(s.analysis&&typeof s.analysis==='object'?s.analysis:{}) as {version?:string};
      return {...s,stale:s.status==='ready'&&a.version!==POSITIONS_VERSION};
    });
    const count=(r:string|null)=>relations.find(x=>x.relation===r)?.n??0;
    const stats={positions:marked.reduce((n,s)=>n+s.positions,0),tags:tags.length,
      equivalent:count('equivalent'),agrees:count('agrees'),contradicts:count('contradicts'),unjudged:count(null)};
    const [g]=await sql<{phone_greeting_key:string|null;phone_greeting_mime:string|null;phone_greeting_url:string|null;phone_greeting_updated_at:Date|null}[]>`select phone_greeting_key,phone_greeting_mime,phone_greeting_url,phone_greeting_updated_at from projects where id=${params.id}`;
    const greeting={uploaded:!!g?.phone_greeting_key,externalUrl:g?.phone_greeting_url??null,version:g?.phone_greeting_updated_at?.getTime()??0};
    return {project,sources:marked,tags,stats,greeting,contextDocs};
  } finally {await sql.end({timeout:1});}
};

export const actions:Actions={
  triggerProcessing:async({params,locals,url,platform})=>{
    const u=requireAdmin(locals,url,platform);const sql=connect(platform);
    try{await requireProjectAccess(sql,params.id,u.id)}finally{await sql.end({timeout:1})}
    const api=platform?.env?.PROCESSOR_API;
    if(!api)return fail(503,{message:'Processor is not connected (no PROCESSOR_API binding in this environment)'});
    try{
      const r=await api.fetch('https://processor/cron',{method:'POST'});
      if(!r.ok)return fail(502,{message:`Processor responded ${r.status}`});
      const b=await r.json() as {reaped?:number;overdue?:number};
      return {triggered:{reaped:b.reaped??0,overdue:b.overdue??0}};
    }catch(e){console.error('[trigger] processor call failed',e);return fail(502,{message:'Processor could not be reached'});}
  },
  uploadGreeting:async({request,params,locals,url,platform})=>{
    const u=requireAdmin(locals,url,platform);
    const file=(await request.formData()).get('greeting');
    if(!(file instanceof File)||!file.size)return fail(400,{greetingError:'noFile'});
    if(file.size>maxGreetingBytes)return fail(413,{greetingError:'tooLarge'});
    const mime=greetingMime(file);
    if(!mime)return fail(415,{greetingError:'badType'});
    const sql=connect(platform);
    try{
      await requireProjectAccess(sql,params.id,u.id);
      const bucket=mediaBucket(platform);
      // A new key per upload, so a replaced greeting is never served from a stale cache.
      const key=`projects/${params.id}/greeting/${crypto.randomUUID()}.${mediaExtension(mime)}`;
      await bucket.put(key,await file.arrayBuffer(),{httpMetadata:{contentType:mime}});
      const [old]=await sql<{phone_greeting_key:string|null}[]>`select phone_greeting_key from projects where id=${params.id}`;
      await sql`update projects set phone_greeting_key=${key},phone_greeting_mime=${mime},phone_greeting_updated_at=now() where id=${params.id}`;
      if(old?.phone_greeting_key)await bucket.delete(old.phone_greeting_key).catch(()=>{});
      return {greetingSaved:true};
    }finally{await sql.end({timeout:1});}
  },
  removeGreeting:async({params,locals,url,platform})=>{
    const u=requireAdmin(locals,url,platform);const sql=connect(platform);
    try{
      await requireProjectAccess(sql,params.id,u.id);
      const [old]=await sql<{phone_greeting_key:string|null}[]>`update projects p set phone_greeting_key=null,phone_greeting_mime=null,phone_greeting_updated_at=null
        from (select id,phone_greeting_key from projects where id=${params.id}) o where p.id=o.id returning o.phone_greeting_key`;
      if(old?.phone_greeting_key)await mediaBucket(platform).delete(old.phone_greeting_key).catch(()=>{});
      return {greetingRemoved:true};
    }finally{await sql.end({timeout:1});}
  },
  addContextFile:async({request,params,locals,url,platform})=>{
    const u=requireAdmin(locals,url,platform);
    const form=await request.formData();const file=form.get('file');
    if(!(file instanceof File)||!file.size)return fail(400,{contextError:'noFile'});
    if(file.size>maxContextBytes)return fail(413,{contextError:'tooLarge'});
    const type=contextFileKind(file);
    if(!type)return fail(415,{contextError:'badType'});
    const title=String(form.get('title')??'').trim().slice(0,160)||titleFromFilename(file.name);
    const sql=connect(platform);
    let key:string|null=null;
    try{
      await requireProjectAccess(sql,params.id,u.id);
      const [{n}]=await sql<{n:number}[]>`select count(*)::int as n from sources where project_id=${params.id} and role='context'`;
      if(n>=maxContextDocs)return fail(409,{contextError:'limit'});
      const bytes=await file.arrayBuffer();
      const pages=type.kind==='pdf'?await pdfPages(bytes):textPages(bytes);
      // Reject before storing anything if the text is unusable; keep the original only once it is known to be readable.
      if(!pages.some(p=>p.text.trim()))return fail(422,{contextError:'noText'});
      if(pages.reduce((c,p)=>c+p.text.length,0)>maxContextChars*1.2)return fail(422,{contextError:'tooLong'});
      const bucket=mediaBucket(platform);
      key=`projects/${params.id}/context/${crypto.randomUUID()}.${type.kind==='pdf'?'pdf':'txt'}`;
      await bucket.put(key,bytes,{httpMetadata:{contentType:type.mime}});
      const saved=await saveContext(sql,{projectId:params.id,title,kind:type.kind,mime:type.mime,sizeBytes:file.size,mediaKey:key,pages,extract:form.get('extract')==='on'});
      await notifyJobs(platform,'upload');
      return {contextSaved:{title,chunks:saved.chunks}};
    }catch(e){
      if(key)await mediaBucket(platform).delete(key).catch(()=>{});
      if(e instanceof ContextError)return fail(422,{contextError:e.code});
      throw e;
    }finally{await sql.end({timeout:1});}
  },
  addContextText:async({request,params,locals,url,platform})=>{
    const u=requireAdmin(locals,url,platform);
    const form=await request.formData();
    const text=String(form.get('text')??'');
    if(!text.trim())return fail(400,{contextError:'empty'});
    if(text.length>maxContextChars*1.2)return fail(422,{contextError:'tooLong'});
    const title=String(form.get('title')??'').trim().slice(0,160)||text.trim().split('\n')[0].slice(0,80);
    const sql=connect(platform);
    try{
      await requireProjectAccess(sql,params.id,u.id);
      const [{n}]=await sql<{n:number}[]>`select count(*)::int as n from sources where project_id=${params.id} and role='context'`;
      if(n>=maxContextDocs)return fail(409,{contextError:'limit'});
      const saved=await saveContext(sql,{projectId:params.id,title,kind:'text',mime:null,sizeBytes:null,mediaKey:null,pages:[{page:null,text}],extract:form.get('extract')==='on'});
      await notifyJobs(platform,'upload');
      return {contextSaved:{title,chunks:saved.chunks}};
    }catch(e){
      if(e instanceof ContextError)return fail(422,{contextError:e.code});
      throw e;
    }finally{await sql.end({timeout:1});}
  },
  removeContext:async({request,params,locals,url,platform})=>{
    const u=requireAdmin(locals,url,platform);
    const id=String((await request.formData()).get('sourceId')??'');
    if(!/^[a-f0-9-]{36}$/i.test(id))return fail(400,{message:'Invalid document ID'});
    const sql=connect(platform);
    try{
      await requireProjectAccess(sql,params.id,u.id);
      // Segments go with the source (on delete cascade). The role check keeps recordings out of reach of this action.
      const rows=await sql<{media_key:string|null}[]>`delete from sources where id=${id} and project_id=${params.id} and role='context' returning media_key`;
      if(!rows.length)return fail(404,{message:'Document not found'});
      if(rows[0].media_key)await mediaBucket(platform).delete(rows[0].media_key).catch(()=>{});
      // Its positions and their pairs went with it. Drop tags nothing uses any more.
      await sql`delete from tags t where t.project_id=${params.id} and not exists (select 1 from position_tags x where x.tag_id=t.id)`;
      return {contextRemoved:id};
    }finally{await sql.end({timeout:1});}
  },
  reprocess:async({request,params,locals,url,platform})=>{
    const u=requireAdmin(locals,url,platform);
    const id=String((await (request.formData())).get('sourceId')??'');
    if(!/^[a-f0-9-]{36}$/i.test(id))return fail(400,{message:'Invalid recording ID'});
    const sql=connect(platform);
    try{
      await requireProjectAccess(sql,params.id,u.id);
      const done=await sql.begin(async tx=>{
        // The transcript is kept: the job reuses it and only re-extracts positions and relations.
        const r=await tx`update sources set status='uploaded',updated_at=now() where id=${id} and project_id=${params.id} and role='contribution' and status='ready' returning id`;
        if(!r.length)return false;
        await tx`insert into processing_jobs(source_id,kind,status) values(${id},'transcribe_and_ingest','queued')`;
        return true;
      });
      if(!done)return fail(409,{message:'Recording is not ready, or does not belong to this project'});
      await notifyJobs(platform,'upload');
      return {reprocessed:id};
    }finally{await sql.end({timeout:1});}
  }
};
