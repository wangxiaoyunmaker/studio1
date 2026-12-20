(() => {
 const old=document.querySelector('#sidebar');old.classList.add('reading-settings');
 const side=document.createElement('aside');side.id='journey';old.before(side);
 const rail=document.createElement('nav');rail.id='turnRail';rail.setAttribute('aria-label','本次对话时间轴');document.querySelector('#chatCol').prepend(rail);
 const panel=document.createElement('div');panel.id='journeyPreview';document.body.append(panel);
 const read=(k,d)=>{try{return JSON.parse(localStorage.getItem(k))||d;}catch{return d;}};
 let saved=read('gh.bookmarks',[]),history=read('gh.history',[]),active=localStorage.getItem('gh.activeChat')||Date.now().toString(36),mode='history',timer,current='',visible='';
 localStorage.setItem('gh.activeChat',active);
 const safe=s=>String(s||'').replace(/[&<>"']/g,c=>({'&':'&amp;','<':'&lt;','>':'&gt;','"':'&quot;',"'":'&#39;'}[c]));
 const clean=s=>String(s||'').replace(/```[\s\S]*?```/g,' [代码] ').replace(/[#*`>]/g,'').replace(/\s+/g,' ').trim();
 const conv=()=>window.__gh.getConv();
 const turns=()=>{const out=[];for(const m of conv().messages){if(m.role==='user')out.push({id:m.id,q:m.content,title:clean(m.content),a:''});else if(out.length)out[out.length-1].a+=m.content;}return out;};
 function archive(){if(!conv().messages.length)return;const item={id:active,title:clean(conv().messages.find(m=>m.role==='user')?.content||'新对话').slice(0,60),conv:JSON.parse(JSON.stringify(conv())),updated:Date.now()};history=history.filter(h=>h.id!==active);history.unshift(item);localStorage.setItem('gh.history',JSON.stringify(history));}
 function load(id) {
   if (typeof busy !== 'undefined' && busy) { alert('请先停止当前回答，再切换对话。'); return false; }
   if (id === active) return true;
   const item = history.find(h => h.id === id);
   if (!Array.isArray(item?.conv?.messages)) return false;
   archive();
   clearTimeout(pending);
   active = id;
   localStorage.setItem('gh.activeChat', id);
   window.__gh.setConv(item.conv);
   panel.style.display = 'none';
   current = '';
   render();
   return true;
 }

 function jump(id) {
   const element = document.getElementById('m-' + id);
   if (!element) return false;
   clearTimeout(timer);
   panel.style.display = 'none';
   element.scrollIntoView({behavior:'smooth',block:'start'});
   element.classList.add('journey-focus');
   setTimeout(() => element.classList.remove('journey-focus'), 1300);
   return true;
 }
 function openSaved(item, button) {
   if (typeof busy !== 'undefined' && busy && item.chatId !== active) {
     alert('请先停止当前回答，再切换对话。');
     return;
   }
   if (item.chatId && load(item.chatId) && jump(item.id)) return;
   preview(item, button, undefined, '原对话未找到 · 可查看收藏原文');
 }
 function render(){const ts=turns();side.innerHTML=`<div class="journey-heading">Zephyr <button id="readingOptions" aria-label="打开阅读画像" title="阅读画像与设置">阅读画像</button></div><button class="new-chat">＋ 新建对话</button><button class="saved-entry">☆ 我的收藏 <small>${saved.length}</small></button><div class="history-label">${mode==='saved'?'我的收藏':'历史对话'} ${mode==='saved'?'<button id="backHistory">返回</button>':''}</div>${mode==='saved'?'<input id="bookmarkSearch" placeholder="搜索收藏">':''}<div class="journey-list"></div>`;
 side.querySelector('#readingOptions').onclick=()=>{if(old.classList.toggle('show'))renderProfile();};side.querySelector('.new-chat').onclick=newChat;side.querySelector('.saved-entry').onclick=()=>{mode=mode==='saved'?'history':'saved';render();};if(side.querySelector('#backHistory'))side.querySelector('#backHistory').onclick=()=>{mode='history';render();};
 function list(query=''){const box=side.querySelector('.journey-list');box.innerHTML='';const items=mode==='saved'?saved.filter(s=>(s.title+' '+s.summary).toLowerCase().includes(query.toLowerCase())):history;for(const t of items){const b=document.createElement('button');b.className='history-item'+(mode==='history'&&t.id===active?' selected':'');b.textContent=t.title;b.onclick=()=>mode==='history'?load(t.id):openSaved(t,b);box.append(b);}if(!items.length)box.innerHTML='<p class="journey-empty">'+(mode==='saved'?'在对话预览中点 ☆ 收藏':'你的对话将保存在这里')+'</p>';}
 list();if(side.querySelector('#bookmarkSearch'))side.querySelector('#bookmarkSearch').oninput=e=>list(e.target.value);
 renderRail(ts);

 }
 let hoveredTurn = null;
 function updateRail() {
   const ticks = [...rail.querySelectorAll('.turn-tick')];
   const focus = Math.max(0, ticks.findIndex(tick => tick.dataset.id === current));
   const hover = ticks.findIndex(tick => tick.dataset.id === hoveredTurn);
   ticks.forEach((tick, i) => {
     const distance = Math.abs(i - focus);
     const focusWeight = Math.exp(-0.5 * (distance / 1.45) ** 2);
     tick.classList.toggle('current', distance === 0);
     tick.setAttribute('aria-current', distance === 0 ? 'location' : 'false');
     const visualWeight = hover < 0 ? focusWeight : Math.exp(-0.5 * ((i - hover) / 1.45) ** 2);
     tick.style.setProperty('--tick-size', (4 + 20 * visualWeight) + 'px');
     tick.style.setProperty('--tick-thickness', (4 + 3 * visualWeight) + 'px');
     tick.style.setProperty('--turn-height', (13 + 14 * focusWeight) + 'px');
   });
 }
 function renderRail(ts) {
   rail.replaceChildren();
   ts.forEach((turn, i) => {
     const tick = document.createElement('button');
     tick.className = 'turn-tick';
     tick.classList.toggle('bookmarked', saved.some(item => item.id === turn.id));
     tick.dataset.id = turn.id;
     tick.setAttribute('aria-label', '第 ' + (i+1) + ' 轮：' + turn.title);
     tick.onclick = () => { current = turn.id; updateRail(); jump(turn.id); };
     tick.onmouseenter = tick.onfocus = () => {
       clearTimeout(timer);
       hoveredTurn = turn.id;
       updateRail();
       preview(turn, tick, i);
     };
     tick.onmouseleave = tick.onblur = () => {
       hoveredTurn = null;
       updateRail();
       hide();
     };
     rail.append(tick);
   });
   updateRail();
 }
 function newChat(){if(typeof busy!=='undefined' && busy){alert('请先停止当前回答，再新建对话。');return;}archive();clearTimeout(pending);active=Date.now().toString(36)+Math.random().toString(36).slice(2,6);localStorage.setItem('gh.activeChat',active);window.__gh.setConv({messages:[],dwell:{}});panel.style.display='none';current='';render();}

 function hide(){timer=setTimeout(()=>{panel.style.display='none';visible='';},220);}panel.onmouseenter=()=>clearTimeout(timer);panel.onmouseleave=hide;
 function preview(t,anchor,index,status){const existing=saved.find(s=>s.id===t.id);visible=t.id;const summary=t.summary||clean(t.a).slice(0,240)||'回答生成中…';panel.innerHTML=`<div class="preview-header"><span class="preview-eyebrow">${status || ('对话预览'+(index==null?'':' · 第 '+(index+1)+' 轮'))}</span><button class="bookmark-star ${existing?'is-saved':''}" aria-label="${existing?'取消收藏':'收藏这段'}" aria-pressed="${!!existing}">${existing?'★':'☆'}</button></div><h3>${safe(t.title)}</h3><p>${safe(summary)}</p>${t.transcript?'<details><summary>收藏原文</summary><pre>'+safe(t.transcript)+'</pre></details>':''}`;panel.style.display='block';const r=anchor.getBoundingClientRect();panel.style.left=Math.max(10,Math.min(r.right+14,innerWidth-360))+'px';panel.style.top=Math.max(65,Math.min(r.top,innerHeight-370))+'px';panel.querySelector('.bookmark-star').onclick=()=>{if(existing)saved=saved.filter(s=>s.id!==t.id);else {
 const messages = conv().messages;
 const answer = messages[messages.findIndex(message => message.id === t.id) + 1];
 saved.push({id:t.id,chatId:active,answerId:answer?.role === 'assistant' ? answer.id : undefined,title:t.title,summary,transcript:'用户：'+t.q+'\n回答：'+t.a,createdAt:Date.now()});}localStorage.setItem('gh.bookmarks',JSON.stringify(saved));renderEditableProfile();renderProfile();const x=r;render();preview(t,{getBoundingClientRect:()=>x},index);};}
 let pending;new MutationObserver(()=>{clearTimeout(pending);pending=setTimeout(()=>{archive();render();},250);}).observe(document.querySelector('#chat'),{childList:true,subtree:true,characterData:true});
 document.querySelector('#chat').addEventListener('scroll',()=>{let id=turns()[0]?.id;for(const t of turns()){const e=document.getElementById('m-'+t.id);if(e&&e.getBoundingClientRect().top<innerHeight*.45)id=t.id;}if (current !== id) { current=id; updateRail(); }},{passive:true});
 window.addEventListener('pagehide',archive);archive();render();
})();
