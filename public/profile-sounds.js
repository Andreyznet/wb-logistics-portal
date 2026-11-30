function mountProfileSounds({root,config,persist,onSaved,player=new NotificationAudioPlayer()}){
 const selects={success:root.querySelector('#notification-sound'),error:root.querySelector('#notification-error-sound')};
 const buttons={success:root.querySelector('[data-sound-preview="success"]'),error:root.querySelector('[data-sound-preview="error"]')};
 const volume=root.querySelector('#notification-volume'),error=root.querySelector('.sound-settings-error');
 const value=()=>({soundId:selects.success.value,errorSoundId:selects.error.value,volume:Number(volume.value)});
 let saved=JSON.stringify({soundId:config.settings.soundId,errorSoundId:config.settings.errorSoundId,volume:config.settings.volume}),active=null,saving=null;
 const paint=()=>{for(const [kind,button]of Object.entries(buttons)){const playing=active===kind&&Boolean(player.source||player.loading);button.setAttribute('aria-label',playing?'Приостановить звук':'Воспроизвести звук');button.setAttribute('aria-pressed',String(playing));button.title=playing?'Пауза':'Воспроизвести';button.innerHTML=playing?'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="M8 5v14M16 5v14"/></svg>':'<svg viewBox="0 0 24 24" aria-hidden="true"><path d="m8 5 11 7-11 7Z"/></svg>';}};
 const stop=()=>{player.stop();active=null;paint();};
 player.onstatechange=paint;
 async function play(kind){
  error.textContent='';active=kind;
  try{const sound=config.sounds.find(s=>s.id===selects[kind].value);await player.play(sound.url,Number(volume.value),{loop:true});paint();}
  catch{error.textContent='Не удалось воспроизвести звук. Проверьте разрешение звука для сайта.';stop();}
 }
 for(const kind of Object.keys(selects)){selects[kind].onchange=()=>void play(kind);buttons[kind].onclick=()=>{if(active===kind&&(player.source||player.loading))stop();else void play(kind);};}
 volume.oninput=()=>{root.querySelector('#notification-volume-value').textContent=volume.value+'%';if(player.gain)player.gain.gain.value=Number(volume.value)/100;};
 root.querySelector('#notification-sound-form').onsubmit=event=>event.preventDefault();
 async function save(){
  if(saving)return saving;
  saving=(async()=>{while(JSON.stringify(value())!==saved){const input=value();error.textContent='';try{const result=await persist(input);saved=JSON.stringify(input);onSaved(result.settings);}catch(e){error.textContent=e.message;throw e;}}})();
  try{await saving;}finally{saving=null;}
 }
 paint();return {save,stop};
}
