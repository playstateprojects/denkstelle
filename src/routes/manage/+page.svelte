<script lang="ts">
  import {AlertDialog} from 'bits-ui';
  import {useI18n} from '$lib/i18n';
  const {t}=useI18n();
  let open=$state(false);let id=$state('');let code=$state('');let done=$state(false);let pending=$state(false);let issue=$state('');
  const post=(path:string,payload:object)=>fetch(path,{method:'POST',headers:{'Content-Type':'application/json'},body:JSON.stringify({id,code,...payload})});
  async function erase(){open=false;
    pending=true;issue='';const r=await post('/api/manage/delete',{});
    const body=await r.json();pending=false;if(!r.ok)issue=body.error??t('manage.failed');else done=true;
  }
  // Email links look like /manage#id=…&code=…; fragments never reach the server or logs. Prefill, then clear the address bar.
  $effect(()=>{
    const h=new URLSearchParams(location.hash.slice(1));const i=h.get('id'),c=h.get('code');
    if(i&&c&&/^[0-9a-f-]{36}$/i.test(i)&&/^[0-9a-f]{64}$/i.test(c)){
      id=i;code=c;history.replaceState(null,'',location.pathname+location.search);
    }
  });
</script>
<div class="main" style="max-width:620px"><a href="/">{t('common.backBrand')}</a><div class="eyebrow" style="margin-top:55px">{t('manage.eyebrow')}</div><h1>{t('manage.title')}</h1><p class="muted">{t('manage.intro')}</p>
<div class="panel stack">{#if done}<h2>{t('manage.doneTitle')}</h2><p>{t('manage.doneText')}</p>{:else}
<label>{t('manage.id')}<input class="field" bind:value={id} placeholder={t('manage.idPh')} autocomplete="off"/></label>
<label>{t('manage.code')}<input class="field" bind:value={code} placeholder={t('manage.codePh')} autocomplete="off"/></label>
<button class="btn" disabled={pending||id.length<30||code.length!==64} onclick={()=>open=true}>{pending?t('manage.deleting'):t('manage.delete')}</button>{#if issue}<p class="error">{issue}</p>{/if}{/if}</div><p class="muted tiny">{t('manage.privacy')}</p></div>
<AlertDialog.Root bind:open><AlertDialog.Portal><AlertDialog.Overlay class="overlay"/><AlertDialog.Content class="dialog"><AlertDialog.Title class="eyebrow">{t('manage.delete')}</AlertDialog.Title><AlertDialog.Description>{t('manage.confirm')}</AlertDialog.Description><div class="dialog-actions"><AlertDialog.Cancel class="btn secondary">×</AlertDialog.Cancel><AlertDialog.Action class="btn" onclick={erase}>{t('manage.delete')}</AlertDialog.Action></div></AlertDialog.Content></AlertDialog.Portal></AlertDialog.Root>
