<script lang="ts">
  import {onMount} from 'svelte';
  import type {PageData} from './$types';
  import {useI18n} from '$lib/i18n';
  let {data}:{data:PageData}=$props();
  const {t}=useI18n();

  type Rel='equivalent'|'agrees'|'contradicts';
  const REL_COLOUR:Record<Rel,string>={equivalent:'#2563eb',agrees:'#16a34a',contradicts:'#dc2626'};
  const NEIGHBOUR_COLOUR='#9ca3af';
  // A categorical palette for sources or tags; repeats beyond twelve.
  const PALETTE=['#1f77b4','#ff7f0e','#2ca02c','#d62728','#9467bd','#8c564b','#e377c2','#7f7f7f','#bcbd22','#17becf','#393b79','#637939'];

  let show=$state<Record<Rel|'neighbours',boolean>>({equivalent:true,agrees:true,contradicts:true,neighbours:false});
  let minP=$state(.6);
  let colourBy=$state<'source'|'tag'>('source');
  let tagFilter=$state('');
  let selectedId=$state<string|null>(null);

  const byId=new Map(data.positions.map(p=>[p.id,p]));
  const sourceIndex=new Map<string,number>();for(const p of data.positions)if(!sourceIndex.has(p.source_id))sourceIndex.set(p.source_id,sourceIndex.size);
  const tagCounts=new Map<string,number>();for(const p of data.positions)for(const g of p.tags)tagCounts.set(g,(tagCounts.get(g)??0)+1);
  const allTags=[...tagCounts.entries()].sort((a,b)=>b[1]-a[1]||a[0].localeCompare(b[0])).map(([g])=>g);
  const tagIndex=new Map(allTags.map((g,i)=>[g,i]));

  const isRel=(r:string|null):r is Rel=>r==='equivalent'||r==='agrees'||r==='contradicts';
  /** The edges currently drawn. A pair that is both a neighbour and a relation is drawn once, as the relation. */
  function visibleLinks(){
    const out:{source:string;target:string;kind:Rel|'neighbour';p:number;sim:number}[]=[];
    for(const x of data.pairs){
      if(isRel(x.relation)&&show[x.relation]&&(x.p??0)>=minP)out.push({source:x.a,target:x.b,kind:x.relation,p:x.p??0,sim:x.sim});
      else if(x.rank!==null&&show.neighbours)out.push({source:x.a,target:x.b,kind:'neighbour',p:0,sim:x.sim});
    }
    return out;
  }
  /** Judged relations of one position, strongest first, regardless of the toggles (the threshold still applies). */
  const relationsOf=(id:string)=>data.pairs.filter(x=>(x.a===id||x.b===id)&&isRel(x.relation)&&(x.p??0)>=minP)
    .map(x=>({other:byId.get(x.a===id?x.b:x.a)!,relation:x.relation as Rel,p:x.p??0,sim:x.sim})).filter(r=>r.other).sort((a,b)=>b.p-a.p);
  // Positions with no relation (above the threshold) to a position from ANOTHER source: candidates for "only one person said this".
  const uniqueCount=$derived(data.positions.filter(p=>!data.pairs.some(x=>(x.a===p.id||x.b===p.id)&&isRel(x.relation)&&(x.p??0)>=minP
    &&byId.get(x.a===p.id?x.b:x.a)?.source_id!==p.source_id)).length);

  const selected=$derived(selectedId?byId.get(selectedId)??null:null);
  const selectedRelations=$derived(selectedId?relationsOf(selectedId):[]);
  const time=(ms:number)=>`${Math.floor(ms/60000)}:${String(Math.floor(ms/1000)%60).padStart(2,'0')}`;
  const escape=(s:string)=>s.replace(/[&<>"]/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;'}[c]!));

  let container:HTMLDivElement;let graph:any;let nodes:any[]=[];
  function nodeColour(n:any){
    if(tagFilter&&!n.tags.includes(tagFilter))return '#e5e7eb';
    if(colourBy==='tag'){const i=n.tags.length?tagIndex.get(n.tags[0])??0:-1;return i<0?'#000000':PALETTE[i%PALETTE.length]}
    return PALETTE[(sourceIndex.get(n.source_id)??0)%PALETTE.length];
  }
  function apply(){
    if(!graph)return;
    graph.nodeColor(nodeColour).graphData({nodes,links:visibleLinks()});
  }
  $effect(()=>{show.equivalent;show.agrees;show.contradicts;show.neighbours;minP;colourBy;tagFilter;apply()});

  onMount(()=>{
    let destroyed=false;let obs:ResizeObserver|undefined;
    (async()=>{
      const {default:ForceGraph3D}=await import('3d-force-graph');
      if(destroyed||!data.positions.length)return;
      nodes=data.positions.map(p=>({...p}));
      graph=new ForceGraph3D(container).backgroundColor('#ffffff')
        .nodeLabel((n:any)=>`<div style="max-width:320px;background:#fff;color:#000;border:2px solid #000;padding:6px 8px;font:13px/1.3 sans-serif">${escape(n.text)}<br><small>${escape(n.speaker??n.source)}${n.tags.length?' · '+escape(n.tags.join(', ')):''}</small></div>`)
        .nodeVal((n:any)=>1+data.pairs.filter(x=>(x.a===n.id||x.b===n.id)&&isRel(x.relation)).length*.6)
        .nodeOpacity(.95)
        .linkColor((l:any)=>l.kind==='neighbour'?NEIGHBOUR_COLOUR:REL_COLOUR[l.kind as Rel])
        .linkOpacity(.55)
        .linkWidth((l:any)=>l.kind==='neighbour'?0:.6+l.p*1.8)
        .onNodeClick((n:any)=>{selectedId=n.id;const r=1+90/Math.hypot(n.x||1,n.y||1,n.z||1);graph.cameraPosition({x:n.x*r,y:n.y*r,z:n.z*r},n,800)});
      // Agreement pulls positions together; contradiction keeps them visible at a distance; neighbours are loose.
      graph.d3Force('link').distance((l:any)=>l.kind==='contradicts'?70:l.kind==='neighbour'?20+(1-Math.max(0,l.sim))*120:25)
        .strength((l:any)=>l.kind==='neighbour'?.15:l.kind==='contradicts'?.25:.6);
      apply();
      obs=new ResizeObserver(()=>graph.width(container.clientWidth).height(container.clientHeight));obs.observe(container);
    })();
    return()=>{destroyed=true;obs?.disconnect();graph?._destructor?.()};
  });
</script>

<div class="main">
  <a href={`/dashboard/projects/${data.project.id}`}>← {data.project.title}</a>
  <h1>{t('proj.map').replace(' ↗','')}</h1>
  <p class="muted">{t('pos.graphIntro')}</p>
  {#if !data.positions.length}<p class="panel">{t('pos.empty')}</p>{:else}
  <div class="row" style="flex-wrap:wrap;gap:14px;margin:10px 0;align-items:center">
    {#each ['contradicts','agrees','equivalent'] as const as r}
      <label class="tiny row" style="gap:6px"><input type="checkbox" bind:checked={show[r]} /><span style="display:inline-block;width:18px;height:4px;background:{REL_COLOUR[r]}"></span>{t(`pos.${r}`)}</label>
    {/each}
    <label class="tiny row" style="gap:6px"><input type="checkbox" bind:checked={show.neighbours} /><span style="display:inline-block;width:18px;height:2px;background:{NEIGHBOUR_COLOUR}"></span>{t('pos.showNeighbours')}</label>
    <label class="tiny row" style="gap:6px">{t('pos.minP')} <input type="range" min="0.5" max="0.95" step="0.05" bind:value={minP} /> {minP.toFixed(2)}</label>
    <label class="tiny">{t('pos.colourBy')} <select class="field" style="width:auto;margin:0" bind:value={colourBy}><option value="source">{t('pos.bySource')}</option><option value="tag">{t('pos.byTag')}</option></select></label>
    <label class="tiny">{t('pos.tags')} <select class="field" style="width:auto;margin:0" bind:value={tagFilter}><option value="">{t('pos.allTags')}</option>{#each allTags as g}<option value={g}>{g} ({tagCounts.get(g)})</option>{/each}</select></label>
  </div>
  <p class="tiny muted">{t('pos.unique',{n:uniqueCount})}</p>
  <div class="panel" style="padding:8px"><div bind:this={container} style="width:100%;height:68vh;min-height:430px"></div></div>
  {#if selected}
    <div class="panel stack" style="margin-top:12px">
      <strong>{selected.text}</strong>
      {#if selected.quote}<p class="muted">{t('pos.said')}: “{selected.quote}”</p>{/if}
      <p class="tiny muted">{selected.speaker??selected.source}{#if selected.from_text} · {t('pos.fromText')}{/if}{#if selected.page} · {t('ctx.page',{n:selected.page})}{/if}{#if selected.start_ms!==null} · {time(selected.start_ms)}{/if}{#if selected.tags.length} · {selected.tags.join(', ')}{/if}</p>
      <h3 style="margin:8px 0 0">{t('pos.relations')}</h3>
      {#if !selectedRelations.length}<p class="tiny muted">{t('pos.noRelations')}</p>{/if}
      {#each selectedRelations as r}
        <button type="button" onclick={()=>selectedId=r.other.id} style="text-align:left;background:none;border:0;border-left:4px solid {REL_COLOUR[r.relation]};padding:6px 10px;cursor:pointer;font:inherit">
          <span class="tiny" style="color:{REL_COLOUR[r.relation]}">{t(`pos.${r.relation}`)} · {r.p.toFixed(2)}</span><br>{r.other.text}<br>
          <span class="tiny muted">{r.other.speaker??r.other.source}{#if r.other.source_id===selected.source_id} · {t('pos.sameSource')}{/if} · {t('pos.similarity',{v:r.sim.toFixed(2)})}</span>
        </button>
      {/each}
    </div>
  {/if}
  {/if}
</div>
