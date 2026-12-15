"use client";
import { ChangeEvent, useEffect, useMemo, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
type Chapter = { title: string; text: string; page: number };
type Stage = "idle" | "parsing" | "synthesizing" | "packaging" | "done" | "error";
type Voice = "Zephyr"|"Puck"|"Charon"|"Kore"|"Fenrir"|"Leda"|"Orus"|"Aoede"|"Callirrhoe"|"Autonoe";
const MAX_BYTES=25*1024*1024, MAX_PAGES=500, CHUNK_SIZE=3600;
const TTS_REQUEST_INTERVAL=21_000;
const wait=(ms:number)=>new Promise(resolve=>setTimeout(resolve,ms));
async function waitWithCountdown(seconds:number,onTick:(remaining:number)=>void,cancelled:()=>boolean){
 const end=Date.now()+seconds*1000;
 while(Date.now()<end&&!cancelled()){
  const remaining=Math.max(0,Math.ceil((end-Date.now())/1000));
  onTick(remaining);
  await wait(Math.min(1000,end-Date.now()));
 }
}
const AUDIO_DB="notes-tts-audio";
function openAudioDb():Promise<IDBDatabase>{return new Promise((resolve,reject)=>{const request=indexedDB.open(AUDIO_DB,1);request.onupgradeneeded=()=>{const store=request.result.createObjectStore("chunks",{keyPath:"id"});store.createIndex("jobId","jobId",{unique:false});};request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});}
async function saveAudioChunk(jobId:string,index:number,blob:Blob){const db=await openAudioDb();await new Promise<void>((resolve,reject)=>{const tx=db.transaction("chunks","readwrite");tx.objectStore("chunks").put({id:`${jobId}:${index}`,jobId,index,blob});tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});db.close();}
async function loadAudioChunks(jobId:string):Promise<Map<number,Blob>>{const db=await openAudioDb();const rows=await new Promise<any[]>((resolve,reject)=>{const tx=db.transaction("chunks","readonly");const request=tx.objectStore("chunks").index("jobId").getAll(jobId);request.onsuccess=()=>resolve(request.result||[]);request.onerror=()=>reject(request.error);});db.close();return new Map(rows.map(row=>[row.index,row.blob as Blob]));}
async function clearAudioChunks(jobId:string){const db=await openAudioDb();await new Promise<void>((resolve,reject)=>{const tx=db.transaction("chunks","readwrite");const store=tx.objectStore("chunks");const request=store.index("jobId").openCursor(IDBKeyRange.only(jobId));request.onsuccess=()=>{const cursor=request.result;if(cursor){store.delete(cursor.primaryKey);cursor.continue();}};tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);});db.close();}

function cleanText(value:string){return value.normalize("NFC").replace(/([\p{L}])-[\r\n]+(?=[\p{Ll}])/gu,"$1").replace(/[\u00ad]/g,"").replace(/[\t\u00a0 ]+/g," ").replace(/[“”]/g,'"').replace(/[‘’]/g,"'").replace(/\s+([,.;:!?])/g,"$1").replace(/([.!?])(?=[A-ZÀ-Ü])/g,"$1 ").replace(/\n{3,}/g,"\n\n").trim();}
async function combineWav(parts:Blob[]){const buffers=await Promise.all(parts.map(p=>p.arrayBuffer()));const pcm:ArrayBuffer[]=[];let total=0;for(const buffer of buffers){const view=new DataView(buffer);if(view.getUint32(0,false)!==0x52494646||view.getUint32(8,false)!==0x57415645)throw new Error("Formato WAV Gemini non valido.");let offset=12;let data:Uint8Array|undefined;while(offset+8<=buffer.byteLength){const id=view.getUint32(offset,false),size=view.getUint32(offset+4,true);if(id===0x64617461){data=new Uint8Array(buffer,offset+8,size);break;}offset+=8+size+(size%2);}if(!data)throw new Error("Traccia audio WAV incompleta.");pcm.push(data.slice().buffer as ArrayBuffer);total+=data.byteLength;}const header=new ArrayBuffer(44);const h=new DataView(header);const write=(o:number,s:string)=>{for(let i=0;i<s.length;i++)h.setUint8(o+i,s.charCodeAt(i));};write(0,"RIFF");h.setUint32(4,36+total,true);write(8,"WAVE");write(12,"fmt ");h.setUint32(16,16,true);h.setUint16(20,1,true);h.setUint16(22,1,true);h.setUint32(24,24000,true);h.setUint32(28,48000,true);h.setUint16(32,2,true);h.setUint16(34,16,true);write(36,"data");h.setUint32(40,total,true);return new Blob([header,...pcm],{type:"audio/wav"});}
function splitChunks(text:string){const paragraphs=text.split(/\n\s*\n/).map(x=>x.trim()).filter(Boolean);const chunks:string[]=[];let current="";for(const p of paragraphs){if(p.length>CHUNK_SIZE){if(current){chunks.push(current);current="";}let rest=p;while(rest.length>CHUNK_SIZE){let cut=Math.max(rest.lastIndexOf(". ",CHUNK_SIZE),rest.lastIndexOf("? ",CHUNK_SIZE),rest.lastIndexOf("! ",CHUNK_SIZE),rest.lastIndexOf(" ",CHUNK_SIZE));if(cut<CHUNK_SIZE*.55)cut=CHUNK_SIZE;chunks.push(rest.slice(0,cut+1).trim());rest=rest.slice(cut+1).trim();}if(rest)current=rest;continue;}if((current+"\n\n"+p).length>CHUNK_SIZE){if(current)chunks.push(current);current=p;}else current=current?current+"\n\n"+p:p;}if(current)chunks.push(current);return chunks;}
function groupChapters(pages:{page:number;lines:{text:string;fontSize:number;bold:boolean}[];medianFont:number}[], outlineTitles:string[]=[]){
 const chapters:Chapter[]=[];let active:Chapter={title:"Introduzione",text:"",page:1};
 const normalize=(v:string)=>v.normalize("NFC").replace(/&amp;/gi,"&").replace(/&nbsp;/gi," ").replace(/&#x([0-9a-f]+);/gi,(_,n)=>String.fromCodePoint(parseInt(n,16))).replace(/&#(\d+);/g,(_,n)=>String.fromCodePoint(Number(n))).replace(/\s+/g," ").trim();
 const outlineSet=new Set(outlineTitles.map(x=>normalize(x).toLocaleLowerCase("it")));
 const isHeading=(line:{text:string;fontSize:number;bold:boolean},median:number)=>{
  const s=normalize(line.text),words=s.split(/\s+/),letters=(s.match(/[A-Za-zÀ-ÖØ-öø-ÿ]/g)||[]).length;
  if(s.length<5||s.length>100||letters<5||letters/Math.max(1,s.length)<.5)return false;
  if(/^[\s\d.,=+*/()−–-]+$/.test(s)||/^[).,:;!?]/.test(s)||/^[a-zà-öø-ÿ]/.test(s)||/[.!?;]$/.test(s)||words.length>15)return false;
  const explicit=/^(?:capitolo|chapter|parte|part|sezione|section)\s+(?:[\divxlc]+|[a-z]+)\b/i.test(s);
  const numbered=/^\d{1,2}(?:\.\d+)*[.)]?\s+[A-ZÀ-Ü].{2,}$/.test(s);
  const alpha=s.replace(/[^A-Za-zÀ-ÖØ-öø-ÿ]/g,"");
  const uppercase=alpha.length>=5&&alpha===alpha.toLocaleUpperCase("it")&&words.length<=12;
  const titleLike=words.length>=2&&words.length<=11&&words.filter(w=>/^[A-ZÀ-Ü][a-zà-ÿ]/.test(w)).length>=Math.max(2,Math.ceil(words.length*.35));
  const emphasized=line.fontSize>=median*1.12||line.bold&&line.fontSize>=median*1.03;
  if(explicit||numbered||uppercase)return true;
  if(!emphasized)return false;
  return titleLike||line.fontSize>=median*1.22;
 };
 for(const item of pages)for(const candidate of item.lines){
  const line=normalize(candidate.text);if(!line)continue;
  const heading=outlineSet.has(line.toLocaleLowerCase("it"))||isHeading({...candidate,text:line},item.medianFont);
  if(heading&&active.text.trim()){chapters.push(active);active={title:line.slice(0,90),text:"",page:item.page};}
  else if(heading&&!active.text.trim()&&active.title==="Introduzione")active={title:line.slice(0,90),text:"",page:item.page};
  else active.text+=line+"\n";
 }
 if(active.text.trim())chapters.push(active);
 return chapters.map(c=>({...c,title:normalize(c.title),text:cleanText(c.text)})).filter(c=>c.text.length>30);
}
async function parsePdf(file:File,onProgress:(v:number)=>void){
 const pdfjs=await import("pdfjs-dist/legacy/build/pdf.mjs");
 pdfjs.GlobalWorkerOptions.workerSrc=new URL("pdfjs-dist/legacy/build/pdf.worker.min.mjs",import.meta.url).toString();
 const bytes=await file.arrayBuffer();
 const pdf=await pdfjs.getDocument({data:bytes,useSystemFonts:true}).promise as PDFDocumentProxy;
 if(pdf.numPages>MAX_PAGES)throw new Error("PDF_TOO_MANY_PAGES");
 const outline=await pdf.getOutline();const titles=(outline||[]).map((x:{title:string})=>x.title);
 const pages:{page:number;lines:{text:string;fontSize:number;bold:boolean}[];medianFont:number}[]=[];
 const topCounts=new Map<string,number>(),bottomCounts=new Map<string,number>();
 for(let i=1;i<=pdf.numPages;i++){
  const page=await pdf.getPage(i);const content=await page.getTextContent();const styles=(content as any).styles||{};
  const items=content.items.filter((x:any)=>"str"in x&&x.str.trim()).map((x:any)=>({str:x.str.trim(),x:x.transform[4],y:x.transform[5],fontSize:Math.abs(x.transform[3])||x.height||0,bold:/bold|black|semibold|demi/i.test(String(styles[x.fontName]?.fontFamily||x.fontName||""))}));
  const sizes=items.map((x:any)=>x.fontSize).filter((n:number)=>n>0).sort((a:number,b:number)=>a-b);
  const medianFont=sizes.length?sizes[Math.floor(sizes.length/2)]:10;
  items.sort((a:any,b:any)=>Math.abs(b.y-a.y)>3?b.y-a.y:a.x-b.x);
  const lines:{text:string;fontSize:number;bold:boolean}[]=[];let row:any[]=[];let lastY:number|undefined;
  const flush=()=>{if(!row.length)return;lines.push({text:row.map(v=>v.str).join(" ").replace(/\s+/g," ").trim(),fontSize:Math.max(...row.map(v=>v.fontSize)),bold:row.filter(v=>v.bold).length>=Math.max(1,row.length*.5)});row=[];};
  for(const it of items){if(lastY!==undefined&&Math.abs(it.y-lastY)>3)flush();row.push(it);lastY=it.y;}flush();
  const nonempty=lines.map(x=>x.text).filter(Boolean);
  const norm=(s:string)=>s.toLowerCase().replace(/\d+/g,"#").replace(/\s+/g," ").trim();
  if(nonempty[0])topCounts.set(norm(nonempty[0]),(topCounts.get(norm(nonempty[0]))||0)+1);
  if(nonempty.at(-1))bottomCounts.set(norm(nonempty.at(-1)!), (bottomCounts.get(norm(nonempty.at(-1)!)!)||0)+1);
  pages.push({page:i,lines,medianFont});onProgress(Math.round(i/pdf.numPages*100));
 }
 const recurring=(m:Map<string,number>)=>new Set([...m].filter(([,n])=>n>=Math.max(3,Math.ceil(pdf.numPages*.2))).map(([s])=>s));
 const headers=recurring(topCounts),footers=recurring(bottomCounts),repeated=new Map<string,number>();
 for(const p of pages)for(const item of p.lines){const n=item.text.toLowerCase().replace(/\d+/g,"#").replace(/\s+/g," ").trim();if(n.length>3)repeated.set(n,(repeated.get(n)||0)+1);}
 const running=new Set([...repeated].filter(([,n])=>n>=Math.max(3,Math.ceil(pdf.numPages*.25))).map(([s])=>s));
 for(const p of pages)p.lines=p.lines.filter((item,index,arr)=>{const n=item.text.toLowerCase().replace(/\d+/g,"#").replace(/\s+/g," ").trim();return !(index===0&&headers.has(n))&&!(index===arr.length-1&&footers.has(n))&&!running.has(n)&&!/^\s*(?:pagina\s*)?\d+\s*$/i.test(item.text);});
 const chapters=groupChapters(pages,titles);if(!chapters.length)throw new Error("SCANNED_PDF_NO_TEXT");
 return {chapters,pages:pdf.numPages};
}
export default function Home(){const inputRef=useRef<HTMLInputElement>(null);const [file,setFile]=useState<File|null>(null);const [chapters,setChapters]=useState<Chapter[]>([]);const [stage,setStage]=useState<Stage>("idle");const [progress,setProgress]=useState(0);const [status,setStatus]=useState("Carica un PDF per iniziare");const [error,setError]=useState("");const [voice,setVoice]=useState<Voice>("Kore");const [speed,setSpeed]=useState(1);const [audioUrl,setAudioUrl]=useState("");const [audioBlob,setAudioBlob]=useState<Blob|null>(null);const [isPlaying,setIsPlaying]=useState(false);const audioRef=useRef<HTMLAudioElement>(null);useEffect(()=>()=>{if(audioUrl)URL.revokeObjectURL(audioUrl);},[audioUrl]);useEffect(()=>{let active=true;try{const raw=localStorage.getItem("notes-tts-job");if(raw){const saved=JSON.parse(raw);if(saved.chapters?.length&&saved.jobId){const compatible=saved.chunkSize===CHUNK_SIZE;const restoredJobId=compatible?saved.jobId:crypto.randomUUID();setChapters(saved.chapters);setJobId(restoredJobId);setVoice(saved.voice||"Kore");setSpeed(saved.speed||1);const count=saved.chapters.flatMap((chapter:Chapter)=>splitChunks(chapter.text)).length;setTotal(count);if(!compatible){clearAudioChunks(saved.jobId).catch(()=>{});localStorage.setItem("notes-tts-job",JSON.stringify({...saved,jobId:restoredJobId,chunkSize:CHUNK_SIZE}));setStatus("Documento recuperato · la suddivisione è stata aggiornata, puoi avviare la generazione");}else{loadAudioChunks(saved.jobId).then(chunks=>{if(!active)return;setCompleted(chunks.size);setProgress(count?Math.round(chunks.size/count*100):0);setStatus(chunks.size?`Sessione recuperata · ${chunks.size}/${count} blocchi già pronti`:"Sessione precedente recuperata · puoi riprendere la generazione");}).catch(()=>{if(active)setStatus("Sessione recuperata · i dati audio salvati non sono accessibili");});}}}}catch{}return()=>{active=false;}},[]);const cancelRef=useRef(false);const [completed,setCompleted]=useState(0);const [total,setTotal]=useState(0);const [jobId,setJobId]=useState("");const busy=stage==="parsing"||stage==="synthesizing"||stage==="packaging";const totalWords=useMemo(()=>chapters.reduce((n,c)=>n+c.text.split(/\s+/).filter(Boolean).length,0),[chapters]);
async function chooseFile(e:ChangeEvent<HTMLInputElement>){const f=e.target.files?.[0];if(!f)return;setError("");setChapters([]);setJobId("");localStorage.removeItem("notes-tts-job");setAudioUrl("");setAudioBlob(null);setIsPlaying(false);if(!f.name.toLowerCase().endsWith(".pdf")||f.type&&f.type!=="application/pdf"){setError("Seleziona un documento PDF valido.");return;}if(f.size>MAX_BYTES){setError("Il file supera il limite di 25 MB.");return;}const head=new Uint8Array(await f.slice(0,5).arrayBuffer());if(new TextDecoder().decode(head)!=="%PDF-"){setError("Il file non ha una firma PDF valida.");return;}setFile(f);setStage("parsing");setProgress(0);setStatus("Analisi del documento…");try{const result=await parsePdf(f,setProgress);setChapters(result.chapters);const newJobId=crypto.randomUUID();setJobId(newJobId);localStorage.setItem("notes-tts-job",JSON.stringify({jobId:newJobId,chapters:result.chapters,fileName:f.name,voice,speed,chunkSize:CHUNK_SIZE}));setProgress(0);setStage("idle");setStatus(`${result.pages} pagine · ${result.chapters.length} capitoli rilevati`);}catch(err){setStage("error");setError(err instanceof Error?(err.message==="SCANNED_PDF_NO_TEXT"?"Questo PDF non contiene testo estraibile. Serve una versione OCR.":err.message==="PDF_TOO_MANY_PAGES"?"Il PDF supera il limite di 500 pagine.":err.message):"Impossibile leggere il PDF.");}}
async function start(){
 if(!chapters.length)return;
 cancelRef.current=false;
 const activeJobId=jobId||crypto.randomUUID();
 setJobId(activeJobId);
 localStorage.setItem("notes-tts-job",JSON.stringify({jobId:activeJobId,chapters,fileName:file?.name||"audiolibro",voice,speed,chunkSize:CHUNK_SIZE}));
 setStage("synthesizing");setError("");
 const tasks=chapters.flatMap((c,index)=>splitChunks(c.text).map((text,part)=>({chapter:index,title:c.title,page:c.page,text,part})));
 setTotal(tasks.length);
 try{
  const saved=await loadAudioChunks(activeJobId);
  let done=saved.size;
  setCompleted(done);setProgress(Math.round(done/tasks.length*100));
  let lastRequestAt=0;
  for(let index=0;index<tasks.length;index++){
   if(cancelRef.current)return;
   if(saved.has(index))continue;
   const task=tasks[index];
   let response:Response|undefined;
   let attempt=0;
   while(attempt<2&&!cancelRef.current){
    const remaining=TTS_REQUEST_INTERVAL-(Date.now()-lastRequestAt);
    if(lastRequestAt&&remaining>0){setStatus(`Attendo il prossimo invio · ${Math.ceil(remaining/1000)} s`);await wait(remaining);}
    if(cancelRef.current)return;
    lastRequestAt=Date.now();
    response=await fetch("/api/tts",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({text:task.text,voice,speed})});
    if(response.ok)break;
    const data=await response.json().catch(()=>({}));
    if(response.status!==429)throw new Error(data.message||data.error||"Errore durante la sintesi vocale.");
    if(data.quotaWindow==="daily")throw new Error("Quota giornaliera Gemini Flash Lite TTS esaurita. Ho conservato tutti i blocchi già generati: riprendi da qui quando la quota si rinnova.");
    attempt++;
    const retryAfter=Math.max(1,Number(data.retryAfter)||60);
    if(attempt>=2)throw new Error(`Limite temporaneo Gemini ancora attivo. I blocchi completati sono stati salvati: riprova tra ${retryAfter} secondi.`);
    setStatus(`Limite temporaneo Gemini · nuovo tentativo tra ${retryAfter} secondi…`);
    await waitWithCountdown(retryAfter,value=>setStatus(`Limite temporaneo Gemini · nuovo tentativo tra ${value} secondi…`),()=>cancelRef.current);
   }
   if(cancelRef.current)return;
   if(!response?.ok)throw new Error("Sintesi vocale non completata.");
   const blob=await response.blob();
   await saveAudioChunk(activeJobId,index,blob);
   saved.set(index,blob);done++;
   setCompleted(done);setProgress(Math.round(done/tasks.length*100));
   setStatus(`Sintesi ${done}/${tasks.length} · ${chapters[task.chapter].title}`);
  }
  if(cancelRef.current)return;
  setStage("packaging");setProgress(0);setStatus("Preparazione dei file audio…");
  const outputs:{title:string;blob:Blob;page:number}[]=[];
  for(const [chapterIndex,chapter] of chapters.entries()){
   const parts=tasks.map((task,index)=>task.chapter===chapterIndex?saved.get(index):undefined).filter((part):part is Blob=>Boolean(part));
   if(parts.length){outputs.push({title:chapter.title,blob:await combineWav(parts),page:chapter.page});}
  }
  if(saved.size<tasks.length)throw new Error("Generazione incompleta: i blocchi prodotti sono stati salvati. Puoi riprendere senza ricominciare.");
  if(!outputs.length)throw new Error("Nessun capitolo audio è stato generato.");
  const fullAudio=await combineWav(outputs.map(x=>x.blob));
  setAudioBlob(fullAudio);setAudioUrl(URL.createObjectURL(fullAudio));setStage("done");
  setStatus(`${outputs.length} capitoli pronti · audiolibro completo disponibile`);
  localStorage.removeItem("notes-tts-job");
  await clearAudioChunks(activeJobId);
  setJobId("");
 }catch(err){
  setStage("error");
  setError(err instanceof Error?err.message:"Errore di sintesi.");
  setStatus("Generazione interrotta · i blocchi completati sono stati salvati");
 }
}
function cancel(){cancelRef.current=true;setStage("idle");setStatus("Operazione annullata · puoi riprendere in seguito dai blocchi salvati");}async function togglePlayback(){const audio=audioRef.current;if(!audio)return;if(audio.paused){try{await audio.play();setIsPlaying(true);}catch{setError("Impossibile avviare la riproduzione audio.");}}else{audio.pause();setIsPlaying(false);}}function downloadAudio(){if(!audioBlob)return;const url=URL.createObjectURL(audioBlob);const a=document.createElement("a");a.href=url;a.download=`${file?.name.replace(/\.pdf$/i,"")||"audiolibro"}-completo.wav`;a.click();URL.revokeObjectURL(url);}
return <main className="shell"><nav className="topbar"><a className="brand" href="#"><span className="brand-mark">n.</span><span>notes<span className="brand-light">tts</span></span></a><span className="top-tag"><span className="live-dot"/> PDF TO AUDIOBOOK</span></nav><section className="hero"><div className="eyebrow"><span/> IL TUO LETTORE, SENZA PAGINE</div><h1>Le tue letture.<br/><em>La tua voce.</em></h1><p className="hero-copy">Trasforma PDF e libri digitali in audiolibri, con capitoli ordinati e voci neurali naturali. Tu scegli cosa ascoltare. Al resto pensiamo noi.</p></section><section className="workspace"><div className="section-head"><div><span className="step">01 / DOCUMENTO</span><h2>Da dove iniziamo?</h2></div><span className="muted">PDF · MAX 25 MB</span></div><input ref={inputRef} type="file" accept=".pdf,application/pdf" hidden onChange={chooseFile}/><button className={`dropzone ${file?"has-file":""}`} onClick={()=>!busy&&inputRef.current?.click()} disabled={busy}><span className="upload-icon">↑</span><span className="drop-title">{file?file.name:"Trascina qui il tuo PDF"}</span><span className="drop-sub">{file?"Documento caricato · clicca per sostituirlo":"oppure clicca per sfogliare i tuoi file"}</span></button>{stage==="parsing"&&<div className="progress-wrap"><div className="progress-label"><span>Estrazione del testo</span><span>{progress}%</span></div><div className="progress"><i style={{width:progress+"%"}}/></div></div>}{chapters.length>0&&<div className="chapter-panel"><div className="chapter-summary"><span className="success-dot"/> <b>{chapters.length} capitoli individuati</b><span>{totalWords.toLocaleString("it-IT")} parole</span></div>{chapters.slice(0,7).map((c,i)=><div className="chapter-row" key={i}><span>{String(i+1).padStart(2,"0")}</span><b>{c.title}</b><small>pag. {c.page}</small></div>)}{chapters.length>7&&<div className="more-chapters">+ altri {chapters.length-7} capitoli</div>}</div>}</section><section className="workspace settings"><div className="section-head"><div><span className="step">02 / ASCOLTO</span><h2>Come vuoi ascoltarlo?</h2></div><span className="muted">PERSONALIZZA</span></div><div className="settings-grid"><label className="field"><span>VOCE</span><select value={voice} onChange={e=>setVoice(e.target.value as Voice)}><option value="Kore">Kore · Ferma e chiara</option><option value="Aoede">Aoede · Leggera</option><option value="Charon">Charon · Informativa</option><option value="Zephyr">Zephyr · Brillante</option><option value="Puck">Puck · Vivace</option><option value="Leda">Leda · Giovane</option><option value="Callirrhoe">Callirrhoe · Rilassata</option><option value="Fenrir">Fenrir · Energica</option><option value="Enceladus">Enceladus · Morbida</option><option value="Gacrux">Gacrux · Matura</option></select></label></div><div className="speed-row"><div><b>Velocità di lettura</b><small>Regola il ritmo della narrazione</small></div><div className="speed-control"><button onClick={()=>setSpeed(v=>Math.max(.75,+(v-.1).toFixed(1)))} disabled={speed<=.75}>−</button><strong>{speed.toFixed(1)}×</strong><button onClick={()=>setSpeed(v=>Math.min(1.5,+(v+.1).toFixed(1)))} disabled={speed>=1.5}>+</button></div></div></section><section className="action-area">{busy?<><div className="progress-label"><span>{status}</span><span>{completed}/{total}</span></div><div className="progress"><i style={{width:progress+"%"}}/></div><button className="secondary-button" onClick={cancel}>Annulla elaborazione</button></>:<button className="primary-button" disabled={!chapters.length} onClick={start}><span>{jobId&&completed>0?"Riprendi la generazione":"Genera il mio audiolibro"}</span><span>↗</span></button>}{status&&<p className="status-line">{status}</p>}{error&&<div className="error-box">{error}</div>}{stage==="done"&&<div className="done-note">Il tuo audiolibro è pronto: puoi ascoltarlo qui oppure scaricarlo.</div>}</section>{stage==="done"&&audioUrl&&<section className="audio-output"><div className="audio-output-head"><div><span className="step">03 / IL TUO AUDIOLIBRO</span><h2>Pronto da ascoltare.</h2></div><span className="chapter-count">{chapters.length} {chapters.length===1?"CAPITOLO":"CAPITOLI"}</span></div><audio ref={audioRef} src={audioUrl} preload="metadata" onEnded={()=>setIsPlaying(false)} onPause={()=>setIsPlaying(false)} onPlay={()=>setIsPlaying(true)}/><div className="audio-controls"><button className="play-button" onClick={togglePlayback}><span>{isPlaying?"Ⅱ":"▶"}</span>{isPlaying?"Pausa":"Play"}</button><button className="download-button" onClick={downloadAudio}><span>↓</span> Scarica</button></div><p className="audio-format">Audiolibro completo · WAV · 24 kHz</p></section>}<footer><span>NOTES TTS <span className="footer-dot">•</span> FATTO PER ASCOLTARE</span><span>PDF → AUDIO · PRIVACY FIRST</span></footer></main>;
}
