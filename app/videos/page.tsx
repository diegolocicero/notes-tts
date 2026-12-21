"use client";

import { ChangeEvent, useEffect, useRef, useState } from "react";
import { upload as uploadBlob } from "@vercel/blob/client";
import { supabase } from "../../lib/supabase";

type Video = { id:string; title:string; description:string; storage_path:string; cover_url:string|null; cover_path:string|null; created_at:string };
const BUCKET="notes-tts-videos";
const COVERS="notes-tts-covers";
const MAX=100*1024*1024;
const formatSize=(n:number)=>(n/1024/1024).toFixed(1)+" MB";

export default function VideosPage(){
 const [videos,setVideos]=useState<Video[]>([]);
 const [loading,setLoading]=useState(true);
 const [busy,setBusy]=useState(false);
 const [migrating,setMigrating]=useState(false);
 const [progress,setProgress]=useState(0);
 const [loaded,setLoaded]=useState(0);
 const [error,setError]=useState("");
 const [title,setTitle]=useState("");
 const [description,setDescription]=useState("");
 const [file,setFile]=useState<File|null>(null);
 const [active,setActive]=useState<Video|null>(null);
 const [deleteVideo,setDeleteVideo]=useState<Video|null>(null);
 const [confirmText,setConfirmText]=useState("");
 const [deletingId,setDeletingId]=useState("");
 const [speed,setSpeed]=useState(1);
 const videoRef=useRef<HTMLVideoElement>(null);

 async function refresh(){
  if(!supabase){setError("Archivio video non configurato.");setLoading(false);return;}
  setLoading(true);
  const {data,error}=await supabase.from("shared_videos").select("*").order("created_at",{ascending:false});
  if(error)setError("Impossibile caricare i video: "+error.message);
  else{setError("");setVideos(data||[]);void migrateLegacyVideos(data||[]);}
  setLoading(false);
 }
 async function migrateLegacyVideos(items:Video[]){
  if(!supabase||migrating)return;
  const legacy=items.filter(v=>!/^https?:\/\//i.test(v.storage_path));
  if(!legacy.length)return;
  setMigrating(true);setError("");setProgress(0);setLoaded(0);
  try{
   for(const video of legacy){
    try{
     const {data:source,error:downloadError}=await supabase.storage.from(BUCKET).download(video.storage_path);
     if(downloadError||!source)throw new Error(downloadError?.message||"File originale non disponibile.");
     if(source.size>MAX)throw new Error("Il video supera 100 MB e non può essere migrato automaticamente.");
     const blob=await uploadBlob("videos/"+crypto.randomUUID()+".mp4",source,{
      access:"public",handleUploadUrl:"/api/videos/upload",multipart:true,
      onUploadProgress:({loaded,total,percentage})=>{setLoaded(loaded);setProgress(Math.round(percentage));}
     });
     const {error:updateError}=await supabase.from("shared_videos").update({storage_path:blob.url}).eq("id",video.id);
     if(updateError){await fetch("/api/videos/delete",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({url:blob.url})});throw updateError;}
     await supabase.storage.from(BUCKET).remove([video.storage_path]);
     setVideos(current=>current.map(v=>v.id===video.id?{...v,storage_path:blob.url}:v));
     setActive(current=>current?.id===video.id?{...current,storage_path:blob.url}:current);
    }catch(err){setError("Migrazione di \""+video.title+"\" non riuscita: "+(err instanceof Error?err.message:"errore sconosciuto"));}
   }
  }finally{setMigrating(false);setProgress(0);setLoaded(0);}
 }
 useEffect(()=>{void refresh();},[]);
 useEffect(()=>{if(videoRef.current)videoRef.current.playbackRate=speed;},[speed,active]);

 function choose(e:ChangeEvent<HTMLInputElement>){
  const next=e.target.files?.[0]||null;e.target.value="";
  if(!next)return;
  if(next.type!=="video/mp4"&&!next.name.toLowerCase().endsWith(".mp4")){setError("Seleziona un file MP4.");return;}
  if(next.size>MAX){setError("Il video supera il limite di 100 MB.");return;}
  setFile(next);setTitle(next.name.replace(/\.mp4$/i,"").slice(0,200));setError("");
 }
 async function upload(){
  if(!supabase||!file||!title.trim())return;
  if(title.trim().length>200||description.length>2000){setError("Titolo massimo 200 caratteri; descrizione massima 2.000.");return;}
  setBusy(true);setError("");setProgress(0);setLoaded(0);
  try{
   const blob=await uploadBlob("videos/"+crypto.randomUUID()+".mp4",file,{
    access:"public",handleUploadUrl:"/api/videos/upload",multipart:true,
    onUploadProgress:({loaded,total,percentage})=>{setLoaded(loaded);setProgress(Math.round(percentage));}
   });
   const {error:insertError}=await supabase.from("shared_videos").insert({title:title.trim(),description:description.trim(),storage_path:blob.url});
   if(insertError){await fetch("/api/videos/delete",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({url:blob.url})});throw insertError;}
   setFile(null);setTitle("");setDescription("");setProgress(100);await refresh();
  }catch(e){setError(e instanceof Error?e.message:"Errore durante il caricamento.");}
  finally{setBusy(false);}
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
  if(!supabase||confirmText.trim().toLocaleLowerCase("it")!==video.title.trim().toLocaleLowerCase("it"))return;
  setDeletingId(video.id);setError("");
  try{
   if(/^https?:\/\//i.test(video.storage_path)){
    const response=await fetch("/api/videos/delete",{method:"POST",headers:{"Content-Type":"application/json"},body:JSON.stringify({url:video.storage_path})});
    if(!response.ok){const result=await response.json().catch(()=>({}));throw new Error("Eliminazione file non riuscita: "+(result.error||response.statusText));}
   }else{
    const {error:storageError}=await supabase.storage.from(BUCKET).remove([video.storage_path]);
    if(storageError)throw new Error("Eliminazione file non riuscita: "+storageError.message);
   }
   if(video.cover_path)await supabase.storage.from(COVERS).remove([video.cover_path]);
   const {error:db}=await supabase.from("shared_videos").delete().eq("id",video.id);
   if(db)throw new Error("File rimosso ma catalogo non aggiornato: "+db.message);
   setVideos(items=>items.filter(item=>item.id!==video.id));
   if(active?.id===video.id){videoRef.current?.pause();setActive(null);}
   setDeleteVideo(null);setConfirmText("");
  }catch(err){setError(err instanceof Error?err.message:"Errore durante l'eliminazione.");}
  finally{setDeletingId("");}
 }
 function videoUrl(video:Video){return /^https?:\/\//i.test(video.storage_path)?video.storage_path:supabase?.storage.from(BUCKET).getPublicUrl(video.storage_path).data.publicUrl||"";}
 function play(v:Video){setActive(v);setSpeed(1);}

 return <main className="shell community-shell videos-shell">
  <nav className="topbar"><a className="brand" href="/"><span className="brand-mark">n.</span><span>notes<span className="brand-light">tts</span></span></a><div className="topbar-links community-nav"><a href="/">Crea Audiolibro</a><a href="/community">Audiolibri</a><a className="active" href="/videos">Video</a></div></nav>
  <section className="community-hero"><h1>Video<br/><em>della community.</em></h1><div className="community-count">{videos.length} {videos.length===1?"VIDEO PUBBLICATO":"VIDEO PUBBLICATI"}</div></section>
  <section className="video-upload-panel"><div><span className="step">PUBBLICA UN VIDEO</span><h2>Aggiungi alla videoteca</h2><p>MP4 · massimo 100 MB per file</p></div>
   <label className="video-file-picker" htmlFor="video-file">{file?file.name:"＋ Scegli un video MP4"}</label><input id="video-file" type="file" accept="video/mp4,.mp4" hidden onChange={choose}/>
   {file&&<><input className="video-text-input" value={title} maxLength={200} onChange={e=>setTitle(e.target.value)} placeholder="Titolo del video"/><textarea className="video-text-input video-description" value={description} maxLength={2000} onChange={e=>setDescription(e.target.value)} placeholder="Descrizione (facoltativa)"/><button className="video-publish" disabled={busy||!title.trim()} onClick={()=>void upload()}>{busy?"Caricamento…":"Pubblica video ↗"}</button></>}
   {(busy||migrating)&&<div className="video-upload-progress"><div><span>{migrating?"Migrazione dei video esistenti":formatSize(loaded)+" / "+formatSize(file?.size||0)}</span><b>{progress}%</b></div><div className="progress"><i style={{width:progress+"%"}}/></div></div>}
  </section>
  {error&&<p className="library-error">{error}</p>}
  {deleteVideo&&<div className="delete-modal-backdrop" role="presentation" onMouseDown={e=>{if(e.target===e.currentTarget&&deletingId!==deleteVideo.id){setDeleteVideo(null);setConfirmText("");}}}><section className="delete-modal" role="dialog" aria-modal="true" aria-labelledby="delete-video-title"><span className="delete-modal-icon">!</span><h2 id="delete-video-title">Eliminare questo video?</h2><p>Stai per eliminare definitivamente <strong>{deleteVideo.title}</strong> dalla community. L’operazione non può essere annullata.</p><label htmlFor="delete-video-confirm">Per confermare, digita il nome esatto del video</label><input id="delete-video-confirm" autoFocus value={confirmText} onChange={e=>setConfirmText(e.target.value)} placeholder={deleteVideo.title} autoComplete="off" disabled={deletingId===deleteVideo.id}/><div className="delete-modal-actions"><button className="community-action" onClick={()=>{setDeleteVideo(null);setConfirmText("");}} disabled={deletingId===deleteVideo.id}>Annulla</button><button className="delete-confirm-button" disabled={confirmText.trim().toLocaleLowerCase("it")!==deleteVideo.title.trim().toLocaleLowerCase("it")||deletingId===deleteVideo.id} onClick={()=>void remove(deleteVideo)}>{deletingId===deleteVideo.id?"Eliminazione…":"Elimina definitivamente"}</button></div></section></div>}
  {loading?<p className="library-empty">Caricamento video…</p>:videos.length===0?<div className="community-empty"><span>▶</span><b>La videoteca è ancora vuota.</b><p>Carica il primo video della community.</p></div>:<section className="video-grid">{videos.map((v,i)=><article className={`community-card video-card ${active?.id===v.id?"is-active":""}`} key={v.id}>
   <button className="community-cover video-cover" onClick={()=>play(v)} aria-label={"Riproduci "+v.title}>{v.cover_url?<img src={v.cover_url} alt={"Copertina di "+v.title}/>:<div className="cover-placeholder"><span>▶</span><small>VIDEO COMMUNITY</small></div>}<div className="cover-number">{String(i+1).padStart(2,"0")}</div><b className="video-cover-play">▶ Play</b></button>
   <div className="community-card-body video-card-body"><div className="community-card-meta"><span>VIDEO · COMMUNITY</span><span>{new Date(v.created_at).toLocaleDateString("it-IT")}</span></div><h3>{v.title}</h3>{v.description&&<p>{v.description}</p>}
    <div className="community-actions"><button className="library-play" onClick={()=>play(v)}>▶ Play</button><button className="community-action" onClick={()=>void edit(v)}>Modifica</button><label className="community-action upload-cover" htmlFor={"video-cover-"+v.id}>{v.cover_url?"Cambia copertina":"Aggiungi copertina"}</label><input id={"video-cover-"+v.id} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={e=>void cover(v,e)}/><button className="library-delete" onClick={()=>{setDeleteVideo(v);setConfirmText("");setError("");}} aria-label={"Elimina "+v.title}>×</button></div>
   </div>
  </article>)}</section>}
  {active&&<div className="video-modal" role="dialog" aria-modal="true" aria-label={active.title}><div className="video-modal-head"><div><span className="step">ORA IN RIPRODUZIONE</span><h2>{active.title}</h2></div><button onClick={()=>{videoRef.current?.pause();setActive(null);}}>×</button></div><video ref={videoRef} key={active.id} src={videoUrl(active)} controls autoPlay playsInline poster={active.cover_url||undefined} onError={()=>setError("Impossibile riprodurre il video. Verifica la connessione.")}/><div className="video-modal-foot"><span>{active.description}</span><label>VELOCITÀ <select value={speed} onChange={e=>setSpeed(Number(e.target.value))}>{[0.5,0.75,1,1.25,1.5,1.75,2].map(n=><option key={n} value={n}>{n}×</option>)}</select></label></div></div>}
  <footer><span>NOTES TTS <span className="footer-dot">•</span> FATTO PER GUARDARE</span><span>VIDEO · COMMUNITY</span></footer>
 </main>;
}
