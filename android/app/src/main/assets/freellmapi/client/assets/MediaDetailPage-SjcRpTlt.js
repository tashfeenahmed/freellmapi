import{c as e,n as t}from"./i18n-CI-0_xwc.js";import{t as n}from"./useMutation-BXFdBQCq.js";import{t as r}from"./chevron-left-1m281Gli.js";import{Cn as i,Dn as a,E as o,f as s,hn as c,m as l,mn as u,p as d,r as f}from"./index-BttrpD4G.js";import{t as p}from"./page-header-BW1JYc85.js";import{t as m}from"./models-tabs-DO_VzpgP.js";var h=e();function g({modality:e}){let{t:g}=t(),{id:_}=a(),v=_?decodeURIComponent(_):``,y=c(),{data:b,isLoading:x}=u({queryKey:[`media`],queryFn:()=>o(`/api/media`)}),{data:S}=u({queryKey:[`unified-key`],queryFn:()=>o(`/api/settings/api-key`)}),C=n({mutationFn:e=>o(`/api/media/${e.mediaId}`,{method:`PUT`,body:JSON.stringify({enabled:e.enabled})}),onSuccess:()=>y.invalidateQueries({queryKey:[`media`]})}),w=(b?.models??[]).filter(t=>t.modality===e&&t.displayName===v),T=w.map(e=>e.quotaLabel).find(Boolean),E=w[0]?.modelId??`auto`,D=d(),O=S?.apiKey||`YOUR_API_KEY`,k=e===`image`?`curl ${D}/images/generations \\
  -H "Authorization: Bearer ${O}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${E}",
    "prompt": "a red cat"
  }'`:e===`video`?`curl ${D}/videos/generations \\
  -H "Authorization: Bearer ${O}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${E}",
    "prompt": "a sunrise over a quiet lake"
  }' --output video.mp4`:e===`transcription`?`curl ${D}/audio/transcriptions \\
  -H "Authorization: Bearer ${O}" \\
  -F file=@audio.mp3 \\
  -F model="${E}"`:`curl ${D}/audio/speech \\
  -H "Authorization: Bearer ${O}" \\
  -H "Content-Type: application/json" \\
  -d '{
    "model": "${E}",
    "input": "Hello world"
  }' --output speech.mp3`;return(0,h.jsxs)(`div`,{children:[(0,h.jsx)(p,{title:v||g(`models.providersHeading`),description:g(`models.providersHeading`),divider:!1,actions:(0,h.jsx)(m,{})}),(0,h.jsxs)(`div`,{className:`space-y-6`,children:[(0,h.jsxs)(i,{to:e===`transcription`?`/models/audio`:`/models/${e}`,className:`inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground`,children:[(0,h.jsx)(r,{className:`size-4`}),g(`models.backToModels`)]}),x?(0,h.jsx)(`p`,{className:`text-sm text-muted-foreground`,children:g(`common.loading`)}):w.length===0?(0,h.jsx)(`div`,{className:`rounded-3xl border border-dashed p-8 text-center`,children:(0,h.jsx)(`p`,{className:`text-sm text-muted-foreground`,children:g(`models.modelNotFound`)})}):(0,h.jsxs)(h.Fragment,{children:[(0,h.jsxs)(`div`,{className:`flex items-center gap-2 flex-wrap`,children:[(0,h.jsx)(`span`,{className:`text-[11px] rounded-full px-2 py-0.5 bg-muted text-muted-foreground`,children:g(`models.providerCount`,{count:w.length})}),T&&(0,h.jsx)(`span`,{className:`text-[11px] rounded-full px-2 py-0.5 bg-muted text-muted-foreground tabular-nums`,children:T})]}),(0,h.jsxs)(`div`,{className:`rounded-2xl border bg-card p-4`,children:[(0,h.jsx)(`h2`,{className:`text-sm font-medium`,children:g(`models.providerIdsHeading`)}),(0,h.jsx)(`p`,{className:`mt-0.5 mb-3 text-xs text-muted-foreground`,children:g(`models.providerIdsHint`)}),(0,h.jsx)(`div`,{className:`space-y-1.5`,children:w.map(e=>(0,h.jsxs)(`div`,{className:`flex items-center gap-2 text-xs ${e.enabled?``:`opacity-50`}`,children:[(0,h.jsx)(`span`,{className:`w-28 shrink-0 text-muted-foreground`,children:e.platform}),(0,h.jsx)(`code`,{className:`min-w-0 flex-1 truncate font-mono text-[11px]`,children:e.modelId}),e.keyCount===0&&(0,h.jsx)(`span`,{className:`text-[10px] rounded-full px-1.5 py-0.5 bg-amber-600/15 text-amber-700 dark:bg-amber-400/15 dark:text-amber-400`,children:g(`models.noKey`)}),(0,h.jsx)(l,{text:e.modelId,label:g(`models.copyModelName`)}),(0,h.jsx)(f,{checked:e.enabled,onCheckedChange:t=>C.mutate({mediaId:e.id,enabled:t})})]},e.id))})]}),(0,h.jsx)(s,{snippet:k})]})]})]})}export{g as default};