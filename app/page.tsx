"use client";
import { ChangeEvent, useEffect, useMemo, useRef, useState } from "react";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { supabase, AUDIOBOOK_BUCKET } from "../lib/supabase";
type Chapter = { title: string; text: string; page: number };
type Stage = "idle" | "parsing" | "synthesizing" | "packaging" | "done" | "error";
type Voice = "if_sara"|"im_nicola";
type SharedAudiobook = { id:string; title:string; voice:Voice; duration_seconds:number; storage_path:string; created_at:string; cover_url?:string|null; cover_path?:string|null; audio_url:string };
const MAX_BYTES=25*1024*1024, MAX_PAGES=500, CHUNK_SIZE=3600;
const ENGINE_VERSION="kokoro-mediapipe-v2-prosody";
const AUDIO_DB="notes-tts-audio";
let activeTts:any=null;
let activeTtsSpeed:number|null=null;
async function downloadModel(url:string,onProgress:(loaded:number,total:number)=>void):Promise<Uint8Array>{
 const response=await fetch(url);
 if(!response.ok)throw new Error("Download del modello vocale non riuscito (HTTP "+response.status+").");
 const total=Number(response.headers.get("content-length")||response.headers.get("x-linked-size"))||0;
 if(!response.body){const buffer=await response.arrayBuffer();onProgress(buffer.byteLength,total||buffer.byteLength);return new Uint8Array(buffer);}
 const reader=response.body.getReader(),chunks:Uint8Array[]=[];let loaded=0;
 while(true){const {done,value}=await reader.read();if(done)break;if(value){chunks.push(value);loaded+=value.byteLength;onProgress(loaded,total);}}
 const bytes=new Uint8Array(loaded);let offset=0;for(const chunk of chunks){bytes.set(chunk,offset);offset+=chunk.byteLength;}
 onProgress(loaded,total||loaded);
 return bytes;
}
async function getLocalTts(speed:number,onStatus:(message:string)=>void,onDownloadProgress:(loaded:number,total:number)=>void){
 if(activeTts&&activeTtsSpeed===speed)return activeTts;
 if(activeTts){activeTts.close();activeTts=null;activeTtsSpeed=null;}
 onStatus("Preparazione del motore vocale locale…");
 const {FilesetResolver,TextToSpeech}=await import("@mediapipe/tasks-audio");
 const audio=await FilesetResolver.forAudioTasks("https://cdn.jsdelivr.net/npm/@mediapipe/tasks-audio@1.4.0/wasm");
 const gpuApi=typeof navigator!=="undefined"?(navigator as any).gpu:null;
 let hasGpu=false;
 if(gpuApi?.requestAdapter){try{hasGpu=Boolean(await gpuApi.requestAdapter());}catch{hasGpu=false;}}
 const create=async(delegate:"GPU"|"CPU",model:string)=>{
  const modelUrl="https://huggingface.co/litert-community/Kokoro-82M/resolve/main/"+model;
  onStatus("Download del modello vocale · "+(delegate==="GPU"?"GPU":"CPU"));
  const modelBuffer=await downloadModel(modelUrl,onDownloadProgress);
  onStatus("Download completato · inizializzazione del motore vocale…");
  return TextToSpeech.createFromOptions(audio,{baseOptions:{modelAssetBuffer:modelBuffer,delegate},defaultVoiceId:"if_sara",defaultLocale:"it",speakingRate:speed});
 };
 try{
  activeTts=await create(hasGpu?"GPU":"CPU",hasGpu?"kokoro_int8_gpu_fp16.litertlm":"kokoro_int8_fp16.litertlm");
 }catch(error){
  if(!hasGpu)throw error;
  onStatus("GPU non disponibile · download del modello CPU…");
  onDownloadProgress(0,0);
  activeTts=await create("CPU","kokoro_int8_fp16.litertlm");
 }
 activeTtsSpeed=speed;
 return activeTts;
}
function openAudioDb():Promise<IDBDatabase>{return new Promise((resolve,reject)=>{const request=indexedDB.open(AUDIO_DB,1);request.onupgradeneeded=()=>{const store=request.result.createObjectStore("chunks",{keyPath:"id"});store.createIndex("jobId","jobId",{unique:false});};request.onsuccess=()=>resolve(request.result);request.onerror=()=>reject(request.error);});}
async function saveAudioChunk(jobId:string,index:number,blob:Blob){const db=await openAudioDb();await new Promise<void>((resolve,reject)=>{const tx=db.transaction("chunks","readwrite");tx.objectStore("chunks").put({id:`${jobId}:${index}`,jobId,index,blob});tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);tx.onabort=()=>reject(tx.error);});db.close();}
async function loadAudioChunks(jobId:string):Promise<Map<number,Blob>>{const db=await openAudioDb();const rows=await new Promise<any[]>((resolve,reject)=>{const tx=db.transaction("chunks","readonly");const request=tx.objectStore("chunks").index("jobId").getAll(jobId);request.onsuccess=()=>resolve(request.result||[]);request.onerror=()=>reject(request.error);});db.close();return new Map(rows.map(row=>[row.index,row.blob as Blob]));}
async function clearAudioChunks(jobId:string){const db=await openAudioDb();await new Promise<void>((resolve,reject)=>{const tx=db.transaction("chunks","readwrite");const store=tx.objectStore("chunks");const request=store.index("jobId").openCursor(IDBKeyRange.only(jobId));request.onsuccess=()=>{const cursor=request.result;if(cursor){store.delete(cursor.primaryKey);cursor.continue();}};tx.oncomplete=()=>resolve();tx.onerror=()=>reject(tx.error);});db.close();}

function formatMegabytes(bytes:number){return (bytes/1024/1024).toFixed(1)+" MB";}
function formatTime(seconds:number){if(!Number.isFinite(seconds)||seconds<0)return "0:00";const total=Math.floor(seconds);return `${Math.floor(total/60)}:${String(total%60).padStart(2,"0")}`;}
function cleanText(value:string){return value.normalize("NFC").replace(/([\p{L}])-[\r\n]+(?=[\p{Ll}])/gu,"$1").replace(/[\u00ad]/g,"").replace(/[\t\u00a0 ]+/g," ").replace(/[“”]/g,'"').replace(/[‘’]/g,"'").replace(/\s+([,.;:!?])/g,"$1").replace(/([.!?])(?=[A-ZÀ-Ü])/g,"$1 ").replace(/\n{3,}/g,"\n\n").trim();}

function floatSamplesToWav(samples:Float32Array,sampleRate:number){
 const pcm=new Int16Array(samples.length);
 for(let i=0;i<samples.length;i++){const value=Math.max(-1,Math.min(1,samples[i]));pcm[i]=value<0?value*32768:value*32767;}
 const header=new ArrayBuffer(44),view=new DataView(header),write=(offset:number,value:string)=>{for(let i=0;i<value.length;i++)view.setUint8(offset+i,value.charCodeAt(i));};
 write(0,"RIFF");view.setUint32(4,36+pcm.byteLength,true);write(8,"WAVE");write(12,"fmt ");view.setUint32(16,16,true);view.setUint16(20,1,true);view.setUint16(22,1,true);view.setUint32(24,sampleRate,true);view.setUint32(28,sampleRate*2,true);view.setUint16(32,2,true);view.setUint16(34,16,true);write(36,"data");view.setUint32(40,pcm.byteLength,true);
 return new Blob([header,pcm.buffer as ArrayBuffer],{type:"audio/wav"});
}
let lameScriptPromise:Promise<{Mp3Encoder:any}>|null=null;
async function loadLameEncoder():Promise<{Mp3Encoder:any}>{
 if(typeof window==="undefined")throw new Error("Encoder MP3 disponibile solo nel browser.");
 const current=(window as any).lamejs;
 if(current?.Mp3Encoder)return current;
 if(!lameScriptPromise){
  lameScriptPromise=new Promise<{Mp3Encoder:any}>((resolve,reject)=>{
   const existing=document.querySelector<HTMLScriptElement>('script[data-notes-lamejs="true"]');
   const script=existing||document.createElement("script");
   const finish=()=>{const api=(window as any).lamejs;if(api?.Mp3Encoder)resolve(api);else reject(new Error("La libreria MP3 è stata caricata ma non espone Mp3Encoder."));};
   script.addEventListener("load",finish,{once:true});
   script.addEventListener("error",()=>reject(new Error("Impossibile caricare l'encoder MP3.")),{once:true});
   if(!existing){script.src="https://cdn.jsdelivr.net/npm/@breezystack/lamejs@1.2.7/dist/lamejs.iife.js";script.async=true;script.dataset.notesLamejs="true";document.head.appendChild(script);}
   else if((window as any).lamejs)finish();
  }).catch(error=>{lameScriptPromise=null;throw error;});
 }
 return lameScriptPromise;
}
async function wavToMp3(blob:Blob){
 const buffer=await blob.arrayBuffer(),view=new DataView(buffer);
 if(view.getUint32(0,false)!==0x52494646||view.getUint32(8,false)!==0x57415645)throw new Error("File WAV non valido per la conversione MP3.");
 const channels=view.getUint16(22,true),sampleRate=view.getUint32(24,true),bits=view.getUint16(34,true);
 let offset=12,dataOffset=-1,dataSize=0;
 while(offset+8<=buffer.byteLength){const id=view.getUint32(offset,false),size=view.getUint32(offset+4,true);if(id===0x64617461){dataOffset=offset+8;dataSize=size;break;}offset+=8+size+(size%2);}
 if(dataOffset<0||bits!==16||channels!==1)throw new Error("Formato audio non supportato per la conversione MP3.");
 const lame=await loadLameEncoder();
 const encoder=new lame.Mp3Encoder(1,sampleRate,128),pcm=new Int16Array(buffer,dataOffset,dataSize/2),parts:ArrayBuffer[]=[];
 for(let i=0;i<pcm.length;i+=1152){const encoded=encoder.encodeBuffer(pcm.subarray(i,Math.min(i+1152,pcm.length)));if(encoded.length)parts.push(new Uint8Array(encoded).buffer as ArrayBuffer);}
 const final=encoder.flush();if(final.length)parts.push(new Uint8Array(final).buffer as ArrayBuffer);
 return new Blob(parts,{type:"audio/mpeg"});
}
async function combineWav(parts:Blob[]){const buffers=await Promise.all(parts.map(p=>p.arrayBuffer()));const pcm:ArrayBuffer[]=[];let total=0;for(const buffer of buffers){const view=new DataView(buffer);if(view.getUint32(0,false)!==0x52494646||view.getUint32(8,false)!==0x57415645)throw new Error("Formato WAV non valido.");let offset=12;let data:Uint8Array|undefined;while(offset+8<=buffer.byteLength){const id=view.getUint32(offset,false),size=view.getUint32(offset+4,true);if(id===0x64617461){data=new Uint8Array(buffer,offset+8,size);break;}offset+=8+size+(size%2);}if(!data)throw new Error("Traccia audio WAV incompleta.");pcm.push(data.slice().buffer as ArrayBuffer);total+=data.byteLength;}const header=new ArrayBuffer(44);const h=new DataView(header);const write=(o:number,s:string)=>{for(let i=0;i<s.length;i++)h.setUint8(o+i,s.charCodeAt(i));};write(0,"RIFF");h.setUint32(4,36+total,true);write(8,"WAVE");write(12,"fmt ");h.setUint32(16,16,true);h.setUint16(20,1,true);h.setUint16(22,1,true);h.setUint32(24,24000,true);h.setUint32(28,48000,true);h.setUint16(32,2,true);h.setUint16(34,16,true);write(36,"data");h.setUint32(40,total,true);return new Blob([header,...pcm],{type:"audio/wav"});}
function splitChunks(text:string){const paragraphs=text.split(/\n\s*\n/).map(x=>x.trim()).filter(Boolean);const chunks:string[]=[];let current="";for(const p of paragraphs){if(p.length>CHUNK_SIZE){if(current){chunks.push(current);current="";}let rest=p;while(rest.length>CHUNK_SIZE){let cut=Math.max(rest.lastIndexOf(". ",CHUNK_SIZE),rest.lastIndexOf("? ",CHUNK_SIZE),rest.lastIndexOf("! ",CHUNK_SIZE),rest.lastIndexOf(" ",CHUNK_SIZE));if(cut<CHUNK_SIZE*.55)cut=CHUNK_SIZE;chunks.push(rest.slice(0,cut+1).trim());rest=rest.slice(cut+1).trim();}if(rest)current=rest;continue;}if((current+"\n\n"+p).length>CHUNK_SIZE){if(current)chunks.push(current);current=p;}else current=current?current+"\n\n"+p:p;}if(current)chunks.push(current);return chunks;}
function normalizeSpeechText(value:string){
 return value.normalize("NFC")
  .replace(/\b(p\.es\.|ad\s+es\.)/gi,"per esempio")
  .replace(/\b(ecc|etc)\./gi,"e così via")
  .replace(/\bcfr\./gi,"confronta").replace(/\bvs\./gi,"contro")
  .replace(/\b(fig|figg)\./gi,"figura").replace(/\beq\./gi,"equazione")
  .replace(/\b(cap|capp)\./gi,"capitolo").replace(/\bart\./gi,"articolo")
  .replace(/\b(pag|pagg)\./gi,"pagina").replace(/\bvol\./gi,"volume")
  .replace(/\bdott\./gi,"dottor").replace(/\bprof\./gi,"professor")
  .replace(/\bing\./gi,"ingegnere").replace(/\bn\.(?=\s*\d)/gi,"numero")
  .replace(/\bPDF\b/gi,"pi di effe").replace(/\bGPU\b/gi,"gi pi u")
  .replace(/\bCPU\b/gi,"ci pi u").replace(/\bTTS\b/gi,"ti ti esse")
  .replace(/([0-9])²/g,"$1 al quadrato").replace(/([0-9])³/g,"$1 al cubo")
  .replace(/₀/g," zero").replace(/₁/g," uno").replace(/₂/g," due").replace(/₃/g," tre")
  .replace(/≥/g," maggiore o uguale a ").replace(/≤/g," minore o uguale a ")
  .replace(/≠/g," diverso da ").replace(/≈/g," circa ")
  .replace(/±/g," più o meno ").replace(/×/g," per ").replace(/÷/g," diviso ")
  .replace(/\s+/g," ").trim();
}
function splitSpeechSegments(text:string){
 const paragraphs=text.split(/\n\s*\n/).map(value=>value.trim()).filter(Boolean);
 const segments:{text:string;pauseAfter:number}[]=[];
 for(const paragraph of paragraphs){
  const protectedText=paragraph
   .replace(/\b(p\.es|ad\s+es|ecc|etc|cfr|vs|figg?|eq|capp?|cap|art|pagg?|pag|vol|dott|prof|ing|n)\./gi,match=>match.replace(/\./g,"\uE000"))
   .replace(/(\d)\.(\d)/g,"$1\uE001$2");
  const sentences=protectedText.split(/(?<=[.!?…])\s+/u).map(value=>value.replace(/\uE000/g,".").replace(/\uE001/g,".").trim()).filter(Boolean);
  for(const sentence of sentences){
   const ending=sentence.match(/[.!?…,:;]+["'”’»)]*$/)?.[0]||"";
   const pauseAfter=/[?!…]/.test(ending)?680:/\./.test(ending)?520:/[;:]/.test(ending)?360:/,/.test(ending)?190:130;
   segments.push({text:sentence,pauseAfter});
  }
  if(segments.length)segments[segments.length-1].pauseAfter+=380;
 }
 return segments;
}
async function synthesizeWithPauses(tts:any,text:string,voice:Voice){
 const segments=splitSpeechSegments(text);
 if(!segments.length)throw new Error("Il testo del blocco è vuoto dopo la preparazione per la lettura.");
 const rendered:{samples:Float32Array;pause:number}[]=[];
 let total=0,rate=0;
 for(const segment of segments){
  const spoken=normalizeSpeechText(segment.text);
  if(!spoken)continue;
  const result=await tts.synthesize(spoken,{voiceId:voice});
  const samples=result.samples as Float32Array;
  const sampleRate=result.sampleRateHz as number;
  if(!samples?.length||!sampleRate)continue;
  if(rate&&rate!==sampleRate)throw new Error("Il motore vocale ha restituito frequenze audio non uniformi.");
  rate=sampleRate;
  const pause=Math.round(sampleRate*segment.pauseAfter/1000);
  rendered.push({samples,pause});
  total+=samples.length+pause;
 }
 if(!rendered.length)throw new Error("Il motore vocale non ha prodotto audio per questo blocco.");
 const combined=new Float32Array(total);
 let offset=0;
 for(const part of rendered){combined.set(part.samples,offset);offset+=part.samples.length+part.pause;}
 return {samples:combined,sampleRateHz:rate};
}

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
export default function Home(){const inputRef=useRef<HTMLInputElement>(null);const [file,setFile]=useState<File|null>(null);const [chapters,setChapters]=useState<Chapter[]>([]);const [stage,setStage]=useState<Stage>("idle");const [progress,setProgress]=useState(0);const [status,setStatus]=useState("Carica un PDF per iniziare");const [error,setError]=useState("");const [voice,setVoice]=useState<Voice>("if_sara");const [speed,setSpeed]=useState(1);const [audioUrl,setAudioUrl]=useState("");const [audioBlob,setAudioBlob]=useState<Blob|null>(null);const [isPlaying,setIsPlaying]=useState(false);const [currentTime,setCurrentTime]=useState(0);const [duration,setDuration]=useState(0);const [library,setLibrary]=useState<SharedAudiobook[]>([]);const [libraryLoading,setLibraryLoading]=useState(true);const [libraryError,setLibraryError]=useState("");const [modelDownload,setModelDownload]=useState<{loaded:number;total:number}|null>(null);const [activeBook,setActiveBook]=useState<SharedAudiobook|null>(null);const audioRef=useRef<HTMLAudioElement>(null);useEffect(()=>()=>{if(audioUrl)URL.revokeObjectURL(audioUrl);},[audioUrl]);useEffect(()=>{let active=true;try{const raw=localStorage.getItem("notes-tts-job");if(raw){const saved=JSON.parse(raw);if(saved.chapters?.length&&saved.jobId){const compatible=saved.chunkSize===CHUNK_SIZE&&saved.engine===ENGINE_VERSION;const restoredJobId=compatible?saved.jobId:crypto.randomUUID();setChapters(saved.chapters);setJobId(restoredJobId);setVoice(saved.voice==="im_nicola"?"im_nicola":"if_sara");setSpeed(saved.speed||1);const count=saved.chapters.flatMap((chapter:Chapter)=>splitChunks(chapter.text)).length;setTotal(count);if(!compatible){clearAudioChunks(saved.jobId).catch(()=>{});localStorage.setItem("notes-tts-job",JSON.stringify({...saved,jobId:restoredJobId,chunkSize:CHUNK_SIZE,engine:ENGINE_VERSION}));setStatus("Documento recuperato · la suddivisione è stata aggiornata, puoi avviare la generazione");}else{loadAudioChunks(saved.jobId).then(chunks=>{if(!active)return;setCompleted(chunks.size);setProgress(count?Math.round(chunks.size/count*100):0);setStatus(chunks.size?`Sessione recuperata · ${chunks.size}/${count} blocchi già pronti`:"Sessione precedente recuperata · puoi riprendere la generazione");}).catch(()=>{if(active)setStatus("Sessione recuperata · i dati audio salvati non sono accessibili");});}}}}catch{}return()=>{active=false;}},[]);const cancelRef=useRef(false);const [completed,setCompleted]=useState(0);const [total,setTotal]=useState(0);const [jobId,setJobId]=useState("");const busy=stage==="parsing"||stage==="synthesizing"||stage==="packaging";
async function refreshLibrary(){const client=supabase;if(!client){setLibraryError("Archivio condiviso non configurato.");setLibraryLoading(false);return;}setLibraryLoading(true);const {data,error}=await client.from("shared_audiobooks").select("*").order("created_at",{ascending:false});if(error){setLibraryError("Impossibile caricare la libreria condivisa.");}else{setLibraryError("");setLibrary((data||[]).map((book:any)=>({...book,audio_url:client.storage.from(AUDIOBOOK_BUCKET).getPublicUrl(book.storage_path).data.publicUrl})));}setLibraryLoading(false);}
useEffect(()=>{refreshLibrary();},[]);
const totalWords=useMemo(()=>chapters.reduce((n,c)=>n+c.text.split(/\s+/).filter(Boolean).length,0),[chapters]);
useEffect(()=>{
 if(!audioUrl||typeof navigator==="undefined"||!("mediaSession" in navigator))return;
 const session=navigator.mediaSession;
 const title=activeBook?.title||file?.name?.replace(/\\.pdf$/i,"")||"Audiolibro";
 if("MediaMetadata" in window)session.metadata=new MediaMetadata({title,artist:"Notes TTS",album:"Audiolibro"});
 const audio=audioRef.current;
 const play=()=>audio?.play().catch(()=>{});
 const pause=()=>audio?.pause();
 const seek=(offset:number)=>{if(audio)audio.currentTime=Math.max(0,Math.min(audio.duration||0,audio.currentTime+offset));};
 const handlers:[MediaSessionAction,(details?:any)=>void][]=[
  ["play",play],["pause",pause],["seekbackward",details=>seek(-(details?.seekOffset||10))],
  ["seekforward",details=>seek(details?.seekOffset||10)],
  ["seekto",details=>{if(audio&&typeof details?.seekTime==="number")audio.currentTime=details.seekTime;}]
 ];
 for(const [action,handler] of handlers){try{session.setActionHandler(action,handler as MediaSessionActionHandler);}catch{}}
 const updatePosition=()=>{if(audio&&Number.isFinite(audio.duration)&&audio.duration>0&&"setPositionState" in session){try{session.setPositionState({duration:audio.duration,playbackRate:audio.playbackRate,position:Math.min(audio.currentTime,audio.duration)});}catch{}}};
 audio?.addEventListener("timeupdate",updatePosition);
 audio?.addEventListener("durationchange",updatePosition);
 return()=>{audio?.removeEventListener("timeupdate",updatePosition);audio?.removeEventListener("durationchange",updatePosition);for(const [action] of handlers){try{session.setActionHandler(action,null);}catch{}}session.metadata=null;};
},[audioUrl,file?.name,activeBook?.title]);

async function chooseFile(e:ChangeEvent<HTMLInputElement>){const f=e.target.files?.[0];if(!f)return;setError("");setChapters([]);setJobId("");setActiveBook(null);localStorage.removeItem("notes-tts-job");if(!f.name.toLowerCase().endsWith(".pdf")||f.type&&f.type!=="application/pdf"){setError("Seleziona un documento PDF valido.");return;}if(f.size>MAX_BYTES){setError("Il file supera il limite di 25 MB.");return;}const head=new Uint8Array(await f.slice(0,5).arrayBuffer());if(new TextDecoder().decode(head)!=="%PDF-"){setError("Il file non ha una firma PDF valida.");return;}setFile(f);setStage("parsing");setProgress(0);setStatus("Analisi del documento…");try{const result=await parsePdf(f,setProgress);setChapters(result.chapters);const newJobId=crypto.randomUUID();setJobId(newJobId);localStorage.setItem("notes-tts-job",JSON.stringify({jobId:newJobId,chapters:result.chapters,fileName:f.name,voice,speed,chunkSize:CHUNK_SIZE,engine:ENGINE_VERSION}));setProgress(0);setStage("idle");setStatus(`${result.pages} pagine · ${result.chapters.length} capitoli rilevati`);}catch(err){setStage("error");setError(err instanceof Error?(err.message==="SCANNED_PDF_NO_TEXT"?"Questo PDF non contiene testo estraibile. Serve una versione OCR.":err.message==="PDF_TOO_MANY_PAGES"?"Il PDF supera il limite di 500 pagine.":err.message):"Impossibile leggere il PDF.");}}

async function start(){
 if(!chapters.length)return;
 cancelRef.current=false;
 const activeJobId=jobId||crypto.randomUUID();
 setJobId(activeJobId);
 localStorage.setItem("notes-tts-job",JSON.stringify({jobId:activeJobId,chapters,fileName:file?.name||"audiolibro",voice,speed,chunkSize:CHUNK_SIZE,engine:ENGINE_VERSION}));
 setStage("synthesizing");setError("");
 const tasks=chapters.flatMap((c,index)=>splitChunks(c.text).map((text,part)=>({chapter:index,title:c.title,page:c.page,text,part})));
 setTotal(tasks.length);
 try{
  const saved=await loadAudioChunks(activeJobId);
  let done=saved.size;
  setCompleted(done);setProgress(Math.round(done/tasks.length*100));
  const tts=await getLocalTts(speed,setStatus,(loaded,total)=>setModelDownload({loaded,total}));
  setModelDownload(null);
  if(cancelRef.current){tts.cancel();return;}
  setStatus("Motore locale pronto · generazione dell'audiolibro…");
  for(let index=0;index<tasks.length;index++){
   if(cancelRef.current){tts.cancel();return;}
   if(saved.has(index))continue;
   const task=tasks[index];
   const result=await synthesizeWithPauses(tts,task.text,voice);
   if(cancelRef.current){tts.cancel();return;}
   const blob=floatSamplesToWav(result.samples,result.sampleRateHz);
   await saveAudioChunk(activeJobId,index,blob);
   saved.set(index,blob);done++;
   setCompleted(done);setProgress(Math.round(done/tasks.length*100));
   setStatus(`Sintesi locale ${done}/${tasks.length} · ${chapters[task.chapter].title}`);
  }
  if(cancelRef.current){tts.cancel();return;}
  setStage("packaging");setProgress(0);setStatus("Preparazione delle tracce audio…");
  const outputs:{title:string;blob:Blob;page:number}[]=[];
  for(const [chapterIndex,chapter] of chapters.entries()){
   const parts=tasks.map((task,index)=>task.chapter===chapterIndex?saved.get(index):undefined).filter((part):part is Blob=>Boolean(part));
   if(parts.length)outputs.push({title:chapter.title,blob:await combineWav(parts),page:chapter.page});
  }
  if(saved.size<tasks.length)throw new Error("Generazione incompleta: i blocchi prodotti sono stati salvati. Puoi riprendere senza ricominciare.");
  if(!outputs.length)throw new Error("Nessun capitolo audio è stato generato.");
  const fullWav=await combineWav(outputs.map(x=>x.blob));
  setStatus("Conversione dell'audiolibro in MP3…");
  const fullAudio=await wavToMp3(fullWav);
  if(audioUrl)URL.revokeObjectURL(audioUrl);setAudioBlob(fullAudio);setAudioUrl(URL.createObjectURL(fullAudio));setCurrentTime(0);setDuration(0);setStage("done");
  setStatus(`${outputs.length} capitoli pronti · audiolibro MP3 completo`);
  if(supabase){
   setStatus("Audiolibro pronto · pubblicazione nella libreria condivisa…");
   const safeTitle=(file?.name||"audiolibro").replace(/\\.pdf$/i,"").trim().slice(0,180)||"Audiolibro";
   const storagePath=`${crypto.randomUUID()}.mp3`;
   const {error:uploadError}=await supabase.storage.from(AUDIOBOOK_BUCKET).upload(storagePath,fullAudio,{contentType:"audio/mpeg",upsert:false});
   if(uploadError)throw new Error("Audiolibro generato, ma caricamento nella libreria condivisa non riuscito: "+uploadError.message);
   const durationSeconds=Math.floor(new DataView(await fullWav.slice(0,44).arrayBuffer()).getUint32(40,true)/48000);
   const {error:insertError}=await supabase.from("shared_audiobooks").insert({title:safeTitle,voice,duration_seconds:durationSeconds,storage_path:storagePath});
   if(insertError){await supabase.storage.from(AUDIOBOOK_BUCKET).remove([storagePath]);throw new Error("MP3 generato, ma non è stato possibile inserirlo nella libreria: "+insertError.message);}
   await refreshLibrary();
   setStatus("Audiolibro generato e pubblicato nella libreria condivisa.");
  }
  localStorage.removeItem("notes-tts-job");
  await clearAudioChunks(activeJobId);
  setJobId("");
 }catch(err){
  if(cancelRef.current){setStage("idle");return;}
  setStage("error");setModelDownload(null);
  setError(err instanceof Error?err.message:"Errore durante la sintesi locale.");
  setStatus("Generazione interrotta · i blocchi completati sono stati salvati");
 }
}
function cancel(){cancelRef.current=true;activeTts?.cancel();setStage("idle");setStatus("Operazione annullata · puoi riprendere in seguito dai blocchi salvati");}
function playSharedBook(book:SharedAudiobook){
 setActiveBook(book);setFile(null);setAudioBlob(null);setAudioUrl(book.audio_url);setCurrentTime(0);setDuration(book.duration_seconds||0);setIsPlaying(false);setError("");
}
async function deleteSharedBook(book:SharedAudiobook){
 const client=supabase;if(!client)return;
 if(!window.confirm(`Vuoi eliminare definitivamente "${book.title}" dalla libreria condivisa?`))return;
 setLibraryError("");
 const {error:storageError}=await client.storage.from(AUDIOBOOK_BUCKET).remove([book.storage_path]);
 if(storageError){setLibraryError("Eliminazione del file audio non riuscita: "+storageError.message);return;}
 const {error}=await client.from("shared_audiobooks").delete().eq("id",book.id);
 if(error){setLibraryError("File audio rimosso, ma non è stato possibile aggiornare il catalogo: "+error.message);return;}
 if(activeBook?.id===book.id){setAudioUrl("");setActiveBook(null);setAudioBlob(null);setIsPlaying(false);}
 await refreshLibrary();
}
async function togglePlayback(){const audio=audioRef.current;if(!audio)return;if(audio.paused){try{await audio.play();setIsPlaying(true);}catch{setError("Impossibile avviare la riproduzione audio.");}}else{audio.pause();setIsPlaying(false);}}function downloadAudio(){if(!audioBlob)return;const url=URL.createObjectURL(audioBlob);const a=document.createElement("a");a.href=url;a.download=`${file?.name.replace(/\.pdf$/i,"")||"audiolibro"}-completo.mp3`;a.click();URL.revokeObjectURL(url);}
return <main className="shell"><nav className="topbar"><a className="brand" href="/"><span className="brand-mark">n.</span><span>notes<span className="brand-light">tts</span></span></a><div className="topbar-links community-nav"><a className="active" href="/">Crea Audiolibro</a><a href="/community">Audiolibri</a></div></nav><section className="hero"><div className="eyebrow"><span/> IL TUO LETTORE, SENZA PAGINE</div><h1>Le tue letture.<br/><em>La tua voce.</em></h1><p className="hero-copy">Trasforma i tuoi PDF in audiolibri con una voce neurale che lavora direttamente nel browser. Nessuna API, nessuna quota giornaliera: solo il tuo dispositivo.</p></section><section className="workspace"><div className="section-head"><div><span className="step">01 / DOCUMENTO</span><h2>Da dove iniziamo?</h2></div><span className="muted">PDF · MAX 25 MB</span></div><input ref={inputRef} type="file" accept=".pdf,application/pdf" hidden onChange={chooseFile}/><button className={`dropzone ${file?"has-file":""}`} onClick={()=>!busy&&inputRef.current?.click()} disabled={busy}><span className="upload-icon">↑</span><span className="drop-title">{file?file.name:"Trascina qui il tuo PDF"}</span><span className="drop-sub">{file?"Documento caricato · clicca per sostituirlo":"oppure clicca per sfogliare i tuoi file"}</span></button>{stage==="parsing"&&<div className="progress-wrap"><div className="progress-label"><span>Estrazione del testo</span><span>{progress}%</span></div><div className="progress"><i style={{width:progress+"%"}}/></div></div>}{chapters.length>0&&<div className="chapter-panel"><div className="chapter-summary"><span className="success-dot"/> <b>{chapters.length} capitoli individuati</b><span>{totalWords.toLocaleString("it-IT")} parole</span></div>{chapters.slice(0,7).map((c,i)=><div className="chapter-row" key={i}><span>{String(i+1).padStart(2,"0")}</span><b>{c.title}</b><small>pag. {c.page}</small></div>)}{chapters.length>7&&<div className="more-chapters">+ altri {chapters.length-7} capitoli</div>}</div>}</section><section className="workspace settings"><div className="section-head"><div><span className="step">02 / ASCOLTO</span><h2>Come vuoi ascoltarlo?</h2></div><span className="muted">PERSONALIZZA</span></div><div className="settings-grid"><label className="field"><span>VOCE</span><select value={voice} onChange={e=>setVoice(e.target.value as Voice)}><option value="if_sara">Sara · Femminile italiana</option><option value="im_nicola">Nicola · Maschile italiana</option></select></label></div><div className="speed-row"><div><b>Velocità di lettura</b><small>Regola il ritmo della narrazione</small></div><div className="speed-control"><button onClick={()=>setSpeed(v=>Math.max(.75,+(v-.1).toFixed(1)))} disabled={speed<=.75}>−</button><strong>{speed.toFixed(1)}×</strong><button onClick={()=>setSpeed(v=>Math.min(1.5,+(v+.1).toFixed(1)))} disabled={speed>=1.5}>+</button></div></div></section><section className="action-area">{busy?<>{modelDownload&&<div className="model-download"><div className="model-download-head"><b>Download modello vocale</b><strong>{modelDownload.total?Math.min(100,Math.round(modelDownload.loaded/modelDownload.total*100))+"%":formatMegabytes(modelDownload.loaded)}</strong></div><div className="progress"><i style={{width:modelDownload.total?Math.min(100,modelDownload.loaded/modelDownload.total*100)+"%":"100%"}}/></div><div className="model-download-meta"><span>{formatMegabytes(modelDownload.loaded)} scaricati{modelDownload.total?" / "+formatMegabytes(modelDownload.total):""}</span><span>{modelDownload.total?formatMegabytes(Math.max(0,modelDownload.total-modelDownload.loaded))+" rimanenti":"dimensione totale non comunicata dal server"}</span></div></div>}<div className="progress-label"><span>{status}</span><span>{completed}/{total}</span></div><div className="progress"><i style={{width:progress+"%"}}/></div><button className="secondary-button" onClick={cancel}>Annulla elaborazione</button></>:<button className="primary-button" disabled={!chapters.length} onClick={start}><span>{jobId&&completed>0?"Riprendi la generazione":"Genera il mio audiolibro"}</span><span>↗</span></button>}{status&&<p className="status-line">{status}</p>}{error&&<div className="error-box">{error}</div>}{stage==="done"&&<div className="done-note">Il tuo audiolibro è pronto: puoi ascoltarlo qui oppure scaricarlo.</div>}</section>{audioUrl&&<section className="audio-output"><div className="audio-output-head"><div><span className="step">03 / IL TUO AUDIOLIBRO</span><h2>Pronto da ascoltare.</h2></div><span className="chapter-count">{activeBook?"LIBRERIA":`${chapters.length} ${chapters.length===1?"CAPITOLO":"CAPITOLI"}`}</span></div><audio ref={audioRef} src={audioUrl} preload="metadata" onLoadedMetadata={e=>setDuration(e.currentTarget.duration||0)} onTimeUpdate={e=>setCurrentTime(e.currentTarget.currentTime)} onEnded={()=>setIsPlaying(false)} onPause={()=>setIsPlaying(false)} onPlay={()=>setIsPlaying(true)}/><div className="player-progress"><div className="player-time"><span>{formatTime(currentTime)}</span><span>{formatTime(duration)}</span></div><input aria-label="Posizione di riproduzione" type="range" min="0" max={duration||0} step="0.1" value={Math.min(currentTime,duration||0)} onChange={e=>{const value=Number(e.target.value);if(audioRef.current)audioRef.current.currentTime=value;setCurrentTime(value);}} disabled={!duration}/></div><div className="audio-controls"><button className="play-button" onClick={togglePlayback}><span>{isPlaying?"Ⅱ":"▶"}</span>{isPlaying?"Pausa":"Play"}</button><button className="download-button" onClick={downloadAudio}><span>↓</span> Scarica</button></div><p className="audio-format">Audiolibro completo · MP3 · 24 kHz</p></section>}<footer><span>NOTES TTS <span className="footer-dot">•</span> FATTO PER ASCOLTARE</span><span>PDF → AUDIO · PRIVACY FIRST</span></footer></main>;
}
