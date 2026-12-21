"use client";
import { ChangeEvent, useEffect, useRef, useState } from "react";
import { supabase, AUDIOBOOK_BUCKET } from "../../lib/supabase";

type Book = { id:string; title:string; voice:"if_sara"|"im_nicola"; duration_seconds:number; storage_path:string; created_at:string; cover_url?:string|null; cover_path?:string|null; audio_url:string };
const COVER_BUCKET="notes-tts-covers";
function time(seconds:number){const n=Math.max(0,Math.floor(seconds||0));return `${Math.floor(n/60)}:${String(n%60).padStart(2,"0")}`;}

export default function CommunityPage(){
 const [books,setBooks]=useState<Book[]>([]);
 const [loading,setLoading]=useState(true);
 const [error,setError]=useState("");
 const [active,setActive]=useState<Book|null>(null);
 const [playing,setPlaying]=useState(false);
 const [speed,setSpeed]=useState(1);
 const [current,setCurrent]=useState(0);
 const [duration,setDuration]=useState(0);
 const [busyId,setBusyId]=useState("");
 const [deleteBook,setDeleteBook]=useState<Book|null>(null);
 const [confirmText,setConfirmText]=useState("");
 const audioRef=useRef<HTMLAudioElement>(null);

 async function refresh(){
  if(!supabase){setError("Archivio condiviso non configurato.");setLoading(false);return;}
  setLoading(true);
  const {data,error}=await supabase.from("shared_audiobooks").select("*").order("created_at",{ascending:false});
  if(error)setError("Impossibile caricare gli audiolibri: "+error.message);
  else{setError("");setBooks((data||[]).map((b:any)=>({...b,audio_url:supabase!.storage.from(AUDIOBOOK_BUCKET).getPublicUrl(b.storage_path).data.publicUrl}))); }
  setLoading(false);
 }
 useEffect(()=>{void refresh();},[]);
 useEffect(()=>{if(audioRef.current)audioRef.current.playbackRate=speed;},[speed,active]);
 async function play(book:Book){
  const audio=audioRef.current;
  if(!audio){setError("Il lettore audio non è disponibile. Ricarica la pagina e riprova.");return;}
  setError("");
  if(active?.id===book.id){
   if(audio.paused){try{await audio.play();}catch{setError("Riproduzione non riuscita. Verifica la connessione e riprova.");}}
   else audio.pause();
   return;
  }
  audio.pause();
  setActive(book);setCurrent(0);setDuration(book.duration_seconds||0);setPlaying(false);
  audio.src=book.audio_url;audio.playbackRate=speed;audio.load();
  try{await audio.play();}
  catch(error){setPlaying(false);setError("Impossibile riprodurre questo audiolibro. Il file potrebbe non essere disponibile o la connessione allo storage potrebbe essere interrotta.");}
 }
 async function rename(book:Book){
  const next=window.prompt("Nuovo titolo dell'audiolibro:",book.title)?.trim();
  if(!next||next===book.title)return;
  if(next.length>200){setError("Il titolo non può superare 200 caratteri.");return;}
  if(!supabase)return;
  setBusyId(book.id);setError("");
  const {error}=await supabase.from("shared_audiobooks").update({title:next}).eq("id",book.id);
  if(error)setError("Rinomina non riuscita: "+error.message);else{setBooks(items=>items.map(x=>x.id===book.id?{...x,title:next}:x));if(active?.id===book.id)setActive({...book,title:next});}
  setBusyId("");
 }
 async function uploadCover(book:Book,event:ChangeEvent<HTMLInputElement>){
  const file=event.target.files?.[0];event.target.value="";if(!file||!supabase)return;
  if(!["image/jpeg","image/png","image/webp"].includes(file.type)){setError("Usa un'immagine JPG, PNG o WebP.");return;}
  if(file.size>5*1024*1024){setError("La copertina deve essere inferiore a 5 MB.");return;}
  setBusyId(book.id);setError("");
  const ext=file.type==="image/jpeg"?"jpg":file.type==="image/png"?"png":"webp";
  const path=`${book.id}/${crypto.randomUUID()}.${ext}`;
  const {error:uploadError}=await supabase.storage.from(COVER_BUCKET).upload(path,file,{contentType:file.type,upsert:false});
  if(uploadError){setError("Caricamento copertina non riuscito: "+uploadError.message);setBusyId("");return;}
  const url=supabase.storage.from(COVER_BUCKET).getPublicUrl(path).data.publicUrl;
  const {error:updateError}=await supabase.from("shared_audiobooks").update({cover_url:url,cover_path:path}).eq("id",book.id);
  if(updateError){await supabase.storage.from(COVER_BUCKET).remove([path]);setError("Salvataggio copertina non riuscito: "+updateError.message);}
  else{if(book.cover_path)await supabase.storage.from(COVER_BUCKET).remove([book.cover_path]);setBooks(items=>items.map(x=>x.id===book.id?{...x,cover_url:url,cover_path:path}:x));if(active?.id===book.id)setActive({...book,cover_url:url,cover_path:path});}
  setBusyId("");
 }
 async function removeBook(book:Book){
  if(!supabase||confirmText.trim().toLocaleLowerCase("it")!=="conferma")return;
  setBusyId(book.id);setError("");
  const {error:audioError}=await supabase.storage.from(AUDIOBOOK_BUCKET).remove([book.storage_path]);
  if(audioError){setError("Eliminazione audio non riuscita: "+audioError.message);setBusyId("");return;}
  if(book.cover_path)await supabase.storage.from(COVER_BUCKET).remove([book.cover_path]);
  const {error:rowError}=await supabase.from("shared_audiobooks").delete().eq("id",book.id);
  if(rowError)setError("Audio rimosso, ma il catalogo non è stato aggiornato: "+rowError.message);
  else{setBooks(items=>items.filter(x=>x.id!==book.id));if(active?.id===book.id){audioRef.current?.pause();setActive(null);setPlaying(false);}}
  setBusyId("");
  setDeleteBook(null);setConfirmText("");
 }
 return <main className="shell community-shell">
  <nav className="topbar"><a className="brand" href="/"><span className="brand-mark">n.</span><span>notes<span className="brand-light">tts</span></span></a><div className="topbar-links community-nav"><a href="/">Crea Audiolibro</a><a className="active" href="/community">Audiolibri</a><a href="/videos">Video</a></div></nav>
  <section className="community-hero"><div className="eyebrow"><span/> ASCOLTA · SCOPRI · CONDIVIDI</div><h1>La biblioteca<br/><em>della community.</em></h1><p className="hero-copy">Una raccolta condivisa di audiolibri creati con Notes TTS. Personalizza copertina e titolo, oppure mettiti comodo e ascolta.</p><div className="community-count">{books.length} {books.length===1?"AUDIOLIBRO PUBBLICATO":"AUDIOLIBRI PUBBLICATI"}</div></section>
  <section className="community-toolbar"><div><span className="step">BIBLIOTECA APERTA</span><h2>Tutti gli audiolibri</h2></div><button className="refresh-library" onClick={()=>void refresh()} disabled={loading}>↻ Aggiorna</button></section>
  {loading?<p className="library-empty">Caricamento della biblioteca…</p>:books.length===0?<div className="community-empty"><span>♫</span><b>La biblioteca è ancora vuota.</b><p>Genera il primo audiolibro e pubblicalo nella community.</p><a href="/">Crea il tuo audiolibro ↗</a></div>:<div className="community-grid">{books.map((book,index)=><article className={`community-card ${active?.id===book.id?"is-active":""}`} key={book.id}>
   <div className="community-cover">{book.cover_url?<img src={book.cover_url} alt={`Copertina di ${book.title}`}/>:<div className="cover-placeholder"><span>n.</span><small>NOTES TTS</small></div>}<div className="cover-number">{String(index+1).padStart(2,"0")}</div></div>
   <div className="community-card-body"><div className="community-card-meta">{book.voice==="if_sara"?"SARA · VOCE ITALIANA":"NICOLA · VOCE ITALIANA"} <span>{time(book.duration_seconds)}</span></div><h3>{book.title}</h3><p>Pubblicato il {new Date(book.created_at).toLocaleDateString("it-IT")}</p>
    <div className="community-actions"><button className="library-play" onClick={()=>void play(book)}>{active?.id===book.id&&playing?"Ⅱ":"▶"} {active?.id===book.id&&playing?"Pausa":"Ascolta"}</button><button className="community-action" onClick={()=>void rename(book)} disabled={busyId===book.id}>Rinomina</button><label className="community-action upload-cover" htmlFor={`cover-${book.id}`}>{busyId===book.id?"Attendi…":book.cover_url?"Cambia copertina":"Aggiungi copertina"}</label><input id={`cover-${book.id}`} type="file" accept="image/jpeg,image/png,image/webp" hidden onChange={e=>void uploadCover(book,e)}/><button className="library-delete" onClick={()=>{setDeleteBook(book);setConfirmText("");}} disabled={busyId===book.id} aria-label={`Elimina ${book.title}`}>×</button></div>
   </div></article>)}</div>}
  {error&&<p className="library-error">{error}</p>}
  {deleteBook&&<div className="delete-modal-backdrop" role="presentation" onMouseDown={e=>{if(e.target===e.currentTarget){setDeleteBook(null);setConfirmText("");}}}><section className="delete-modal" role="dialog" aria-modal="true" aria-labelledby="delete-title"><span className="delete-modal-icon">!</span><h2 id="delete-title">Eliminare questo audiolibro?</h2><p>Stai per eliminare definitivamente <strong>{deleteBook.title}</strong> dalla community. L’operazione non può essere annullata.</p><label htmlFor="delete-confirm">Per confermare, digita <strong>conferma</strong></label><input id="delete-confirm" autoFocus value={confirmText} onChange={e=>setConfirmText(e.target.value)} placeholder="Scrivi conferma" autoComplete="off"/><div className="delete-modal-actions"><button className="community-action" onClick={()=>{setDeleteBook(null);setConfirmText("");}}>Annulla</button><button className="delete-confirm-button" disabled={confirmText.trim().toLocaleLowerCase("it")!=="conferma"||busyId===deleteBook.id} onClick={()=>void removeBook(deleteBook)}>{busyId===deleteBook.id?"Eliminazione…":"Elimina definitivamente"}</button></div></section></div>}
  {active&&<section className="community-player"><div className="community-player-cover">{active.cover_url?<img src={active.cover_url} alt=""/>:<span>n.</span>}</div><div className="community-player-main"><span className="step">IN RIPRODUZIONE</span><b>{active.title}</b><div className="player-progress"><div className="player-time"><span>{time(current)}</span><span>{time(duration)}</span></div><input aria-label="Posizione di riproduzione" type="range" min="0" max={duration||0} step=".1" value={Math.min(current,duration||0)} onChange={e=>{const v=Number(e.target.value);if(audioRef.current)audioRef.current.currentTime=v;setCurrent(v);}} disabled={!duration}/></div></div><div className="community-player-controls"><label>VELOCITÀ<select value={speed} onChange={e=>setSpeed(Number(e.target.value))}>{[0.75,0.9,1,1.1,1.25,1.5,1.75,2].map(v=><option key={v} value={v}>{String(v)}×</option>)}</select></label><button className="play-button" onClick={()=>{const a=audioRef.current;if(!a)return;if(a.paused)a.play().catch(()=>setError("Impossibile riprendere la riproduzione."));else a.pause();}}>{playing?"Ⅱ Pausa":"▶ Riprendi"}</button></div></section>}
  <audio ref={audioRef} preload="none" onTimeUpdate={e=>setCurrent(e.currentTarget.currentTime)} onLoadedMetadata={e=>setDuration(e.currentTarget.duration||0)} onPlay={()=>setPlaying(true)} onPause={()=>setPlaying(false)} onEnded={()=>setPlaying(false)} onError={()=>{if(active)setError("Errore nel caricamento del file audio. Riprova tra qualche istante.");}}/>
  <footer><span>NOTES TTS <span className="footer-dot">•</span> FATTO PER ASCOLTARE</span><span>PDF → AUDIO · PRIVACY FIRST</span></footer>
 </main>;
}
