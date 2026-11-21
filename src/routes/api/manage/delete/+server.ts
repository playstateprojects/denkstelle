import {json,type RequestHandler} from '@sveltejs/kit';
import {z} from 'zod';
import {connect} from '$lib/server/db';
import {sha256,constantTimeEqual} from '$lib/server/receipt';
import {mediaBucket} from '$lib/server/media';
const reqSchema=z.object({id:z.uuid(),code:z.string().length(64)});
export const POST:RequestHandler=async({request,platform})=>{
  const parsed=reqSchema.safeParse(await request.json().catch(()=>null));
  if(!parsed.success)return json({error:'Invalid request'},{status:400});
  const {id,code}=parsed.data;const sql=connect(platform);
  try{
    const rows=await sql<{receipt_token_hash:string;media_key:string|null;project_id:string}[]>`select receipt_token_hash,media_key,project_id from sources where id=${id} limit 1`;
    const s=rows[0];if(!s||!constantTimeEqual(s.receipt_token_hash,await sha256(code)))return json({error:'Invalid recording ID or code'},{status:403});
    // Revoke publication permissions before removing controlled assets.
    await sql`update source_permissions set allowed=false,withdrawn_at=now() where source_id=${id}`;
    if(s.media_key)await mediaBucket(platform).delete(s.media_key);
    // Its transcript, positions, tags-on-positions and pairs cascade with the source; drop tags nothing uses any more.
    await sql`delete from sources where id=${id}`;
    await sql`delete from tags t where t.project_id=${s.project_id} and not exists (select 1 from position_tags x where x.tag_id=t.id)`;
    return json({ok:true});
  } catch(e){console.error('[delete]',e);return json({error:'Deletion could not complete; contact the project administrator'},{status:500});}
  finally{await sql.end({timeout:1});}
};
