"use client";

import { ChangeEvent, useEffect, useRef, useState } from "react";
import { supabase } from "../../lib/supabase";

type Video = { id:string; title:string; description:string; storage_path:string; cover_url:string|null; cover_path:string|null; created_at:string };
const BUCKET="notes-tts-videos";
const COVERS="notes-tts-covers";
const MAX=250*1024*1024;
const formatSize=(n:number)=>(n/1024/1024).toFixed(1)+" MB";

export default function VideosPage(){
 const [videos,setVideos]=useState<Video[]>([]);
 const [loading,setLoading]=useState(true);
 const [busy,setBusy]=useState(false);
 const [progress,setProgress]=useState(0);
 const [loaded,setLoaded]=useState(0);
 const [error,setError]=useState("");
 const [title,setTitle]=useState("");
 const [description,setDescription]=useState("");
 const [file,setFile]=useState<File|null>(null);
 const [active,setActive]=useState<Video|null>(null);
 const [speed,setSpeed]=useState(1);
 const videoRef=useRef<HTMLVideoElement>(null);

 async function refresh(){
  if(!supabase){setError("Archivio video non configurato.");setLoading(false);return;}
  setLoading(true);
  const {data,error}=await supabase.from("shared_videos").select("*").order("created_at",{ascending:false});
  if(error)setError("Impossibile caricare i video: "+error.message);
  else{setError("");setVideos(data||[]);}
  setLoading(false);
 }
 useEffect(()=>{void refresh();},[]);
 useEffect(()=>{if(videoRef.current)videoRef.current.playbackRate=speed;},[speed,active]);

 function choose(e:ChangeEvent<HTMLInputElement>){
  const next=e.target.files?.[0]||null;e.target.value="";
  if(!next)return;
  if(next.type!=="video/mp4"&&!next.name.toLowerCase().endsWith(".mp4")){setError("Seleziona un file MP4.");return;}
  if(next.size>MAX){setError("Il video supera il limite di 250 MB.");return;}
  setFile(next);setTitle(next.name.replace(/\.mp4$/i,"").slice(0,200));setError("");
 }
 async function upload(){
  if(!supabase||!file||!title.trim())return;
  if(title.trim().length>200||description.length>2000){setError("Titolo massimo 200 caratteri; descrizione massima 2.000.");return;}
  const url=process.env.NEXT_PUBLIC_SUPABASE_URL;
  const key=process.env.NEXT_PUBLIC_SUPABASE_ANON_KEY;
  if(!url||!key){setError("Configurazione Supabase mancante.");return;}
  setBusy(true);setError("");setProgress(0);setLoaded(0);
  const path=crypto.randomUUID()+".mp4";
  try{
   await new Promise<void>(async(resolve,reject)=>{
    try{
     if(!(window as any).tus){
      await new Promise<void>((ok,fail)=>{
       const script=document.createElement("script");script.src="https://cdn.jsdelivr.net/npm/tus-js-client@4.3.1/dist/tus.min.js";script.async=true;
       script.onload=()=>ok();script.onerror=()=>fail(new Error("Impossibile caricare il motore di upload riprendibile."));document.head.appendChild(script);
      });
     }
     const Tus=(window as any).tus;
     if(!Tus?.Upload)throw new Error("Motore di upload non disponibile.");
     const upload=new Tus.Upload(file,{
      endpoint:url+"/storage/v1/upload/resumable",
      retryDelays:[0,1000,3000,5000,10000,20000],
      chunkSize:6*1024*1024,
      uploadDataDuringCreation:true,
      removeFingerprintOnSuccess:true,
      metadata:{bucketName:BUCKET,objectName:path,contentType:"video/mp4",cacheControl:"3600"},
      headers:{apikey:key,Authorization:"Bearer "+key},
      onError:(err:Error)=>reject(new Error("Upload non riuscito: "+err.message)),
      onProgress:(sent:number,total:number)=>{setLoaded(sent);setProgress(Math.round(sent/total*100));},
      onSuccess:()=>resolve()
     });
     upload.start();
    }catch(err){reject(err);}
   });
   const {error:insertError}=await supabase.from("shared_videos").insert({title:title.trim(),description:description.trim(),storage_path:path});
   if(insertError){await supabase.storage.from(BUCKET).remove([path]);throw insertError;}
   setFile(null);setTitle("");setDescription("");setProgress(100);await refresh();
  }catch(e){setError(e instanceof Error?e.message:"Errore durante il caricamento.");}
  setBusy(false);
 }
 async function edit(video:Video){
  const nextTitle=window.prompt("Titolo del video:",video.title);if(nextTitle===null)return;
  const nextDescription=window.prompt("Descrizione:",video.description||"");if(nextDescription===null)return;
  if(!nextTitle.trim()||nextTitle.length>200||nextDescription.length>2000){setError("Titolo o descrizione non validi.");return;}
  const {error}=await supabase!.from("shared_videos").update({title:nextTitle.trim(),description:nextDescription.trim()}).eq("id",video.id);
  if(error)setError("Modifica non riuscita: "+error.message);else{setVideos(v=>v.map(x=>x.id===video.id?{...x,title:nextTitle.trim(),description:nextDescription.trim()}:x));if(active?.id===video.id)setActive({...video,title:nextTitle.trim(),description:nextDescription.trim()});}
 }
 async function cover(video:Video,e:ChangeEvent<HTMLInputElement>){
  const f=e.target.files?.[0];e.target.value="";if(!f||!supabase)return;
  if(!["image/jpeg","image/png","image/webp"].includes(f.type)||f.size>5*1024*1024){setError("Copertina JPG, PNG o WebP fino a 5 MB.");return;}
  const ext=f.type==="image/jpeg"?"jpg":f.type==="image/png"?"png":"webp";
  const path=video.id+"/"+crypto.randomUUID()+"."+ext;
  const {error:up}=await supabase.storage.from(COVERS).upload(path,f,{contentType:f.type});
  if(up){setError("Caricamento copertina non riuscito: "+up.message);return;}
  const publicUrl=supabase.storage.from(COVERS).getPublicUrl(path).data.publicUrl;
  const {error:db}=await supabase.from("shared_videos").update({cover_url:publicUrl,cover_path:path}).eq("id",video.id);
  if(db){await supabase.storage.from(COVERS).remove([path]);setError("Salvataggio copertina non riuscito: "+db.message);return;}
  if(video.cover_path)await supabase.storage.from(COVERS).remove([video.cover_path]);
  setVideos(v=>v.map(x=>x.id===video.id?{...x,cover_url:publicUrl,cover_path:path}:x));
  if(active?.id===video.id)setActive({...video,cover_url:publicUrl,cover_path:path});
 }
 async function remove(video:Video){
  if(!supabase||!window.confirm('Eliminare definitivamente "'+video.title+'"?'))return;
  const {error:storageError}=await supabase.storage.from(BUCKET).remove([video.storage_path]);
  if(storageError){setError("Eliminazione file non riuscita: "+storageError.message);return;}
  if(video.cover_path)await supabase.storage.from(COVERS).remove([video.cover_path]);
  const {error:db}=await supabase.from("shared_videos").delete().eq("id",video.id);
  if(db){setError("File rimosso ma catalogo non aggiornato: "+db.message);return;}
  setVideos(v=>v.filter(x=>x.id!==video.id));
  if(active?.id===video.id){videoRef.current?.pause();setActive(null);}
 }
 function play(v:Video){setActive(v);setSpeed(1);}

 return <main className="shell community-shell videos-shell">
  <nav className="topbar"><a className="brand" href="/"><span className="brand-mark">n.</span><span>notes<span className="brand-light">tts</span></span></a><div className="topbar-links community-nav"><a href="/">Crea Audiolibro</a><a href="/community">Audiolibri</a><a className="active" href="/videos">Video</a></div></nav>
  <section className="community-hero"><div className="eyebrow"><span/> GUARDA · SCOPRI · CONDIVIDI</div><h1>La videoteca<br/><em>della community.</em></h1><p className="hero-copy">Video didattici e contenuti condivisi, tutti in un unico posto.</p><div className="community-count">{videos.length} {videos.length===1?"VIDEO PUBBLICATO":"VIDEO PUBBLICATI"}</div></section>
  <section className="video-upload-panel"><div><span className="step">PUBBLICA UN VIDEO</span><h2>Aggiungi alla videoteca</h2><p>MP4 · massimo 250 MB per file</p></div>
   <label className="video-file-picker" htmlFor="video-file">{file?file.name:"＋ Scegli un video MP4"}</label><input id="video-file" type="file" accept="video/mp4,.mp4" hidden onChange={choose}/>
   {file&&<><input className="video-text-input" value={title} maxLength={200} onChange={e=>setTitle(e.target.value)} placeholder="Titolo del video"/><textarea className="video-text-input video-description" value={description} maxLength={2000} onChange={e=>setDescription(e.target.value)} placeholder="Descrizione (facoltativa)"/><button className="video-publish" disabled={busy||!title.trim()} onClick={()=>void upload()}>{busy?"Caricamento…":"Pubblica video ↗"}</button></>}
   {busy&&<div className="video-upload-progress"><div><span>{formatSize(loaded)} / {formatSize(file?.size||0)}</span><b>{progress}%</b></div><div className="progress"><i style={{width:progress+"%"}}/></div></div>}
  </section>
  {error&&<p className="library-error">{error}</p>}
  {loading?<p className="library-empty">Caricamento video…</p>:videos.length===0?<div className="community-empty"><span>▶</span><b>La videoteca è ancora vuota.</b><p>Carica il primo video della community.</p></div>:<section className="video-grid">{videos.map((v,i)=><article className="video-card" key={v.id}>
   <button className="video-thumb" onClick={()=>play(v)} aria-label={"Riproduci "+v.title}>{v.cover_url?<img src={v.cover_url} alt=""/>:<span>▶</span>}<small>{String(i+1).padStart(2,"0")}</small><b>▶ Guarda</b></button>
   <div className="video-card-body"><h3>{v.title}</h3>{v.description&&<p>{v.description}</p>}<span className="video-date">{new Date(v.created_at).toLocaleDateString("it-IT")}</span><div className="video-actions"><button onClick={()=>play(v)}>Riproduci</button><button onClick={()=>void edit(v)}>Modifica</button><label htmlFor={"video-cover-"+v.id}>{v.cover_url?"Cambia copertina":"Aggiungi copertina"}</label><input id={"video-cover-"+v.id} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={e=>void cover(v,e)}/><button className="video-remove" onClick={()=>void remove(v)}>Elimina</button></div></div>
  </article>)}</section>}
  {active&&<div className="video-modal" role="dialog" aria-modal="true" aria-label={active.title}><div className="video-modal-head"><div><span className="step">ORA IN RIPRODUZIONE</span><h2>{active.title}</h2></div><button onClick={()=>{videoRef.current?.pause();setActive(null);}}>×</button></div><video ref={videoRef} key={active.id} src={supabase?.storage.from(BUCKET).getPublicUrl(active.storage_path).data.publicUrl} controls autoPlay playsInline poster={active.cover_url||undefined} onError={()=>setError("Impossibile riprodurre il video. Verifica la connessione.")}/><div className="video-modal-foot"><span>{active.description}</span><label>VELOCITÀ <select value={speed} onChange={e=>setSpeed(Number(e.target.value))}>{[0.5,0.75,1,1.25,1.5,1.75,2].map(n=><option key={n} value={n}>{n}×</option>)}</select></label></div></div>}
  <footer><span>NOTES TTS <span className="footer-dot">•</span> FATTO PER GUARDARE</span><span>VIDEO · COMMUNITY</span></footer>
 </main>;
}
