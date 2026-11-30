'use strict';

// Shared by the export and rolling archive viewers. Buttons never navigate away.
function bindOfflineImagePreview(root) {
  const dialog=document.getElementById('archive-image-preview');
  const picture=document.getElementById('archive-preview-photo');
  const close=document.getElementById('archive-preview-close');
  if(!dialog||!picture||!close)return;
  let trigger;
  root.addEventListener('click',event=>{
    const button=event.target.closest('button[data-archive-image]');
    if(!button||dialog.open||!dialog.showModal)return;
    const thumbnail=button.querySelector('img');
    if(!thumbnail)return;
    trigger=button;
    picture.src=thumbnail.getAttribute('src');
    picture.alt=thumbnail.alt||'聊天图片';
    dialog.showModal();
  });
  close.addEventListener('click',()=>dialog.close());
  dialog.addEventListener('close',()=>{
    picture.removeAttribute('src');
    if(trigger?.isConnected)trigger.focus({preventScroll:true});
    trigger=null;
  });
}
const markup='<dialog id="archive-image-preview" class="archive-image-preview" aria-label="图片预览"><div class="archive-preview-bar"><strong>图片预览</strong><button id="archive-preview-close" type="button" aria-label="关闭预览" autofocus>×</button></div><img id="archive-preview-photo" alt="聊天图片"></dialog>';
const css=`.archive-image-button{display:block;border:0;background:transparent;padding:0;max-width:100%;cursor:zoom-in;text-align:start}.archive-image-button img{display:block}.archive-image-preview{width:min(1160px,calc(100vw - 32px));max-height:calc(100dvh - 32px);padding:0;border:1px solid #454545;border-radius:14px;background:#171717;color:#eee}.archive-image-preview::backdrop{background:#000b}.archive-preview-bar{display:flex;align-items:center;justify-content:space-between;padding:8px 12px;border-bottom:1px solid #363636}.archive-preview-bar button{background:transparent;border-color:transparent;color:inherit;font-size:22px;line-height:1;min-width:36px}.archive-preview-bar button:hover{background:#323232}.archive-image-preview>img{display:block;width:auto;height:auto;max-width:calc(100% - 20px);max-height:calc(100dvh - 100px);object-fit:contain;margin:10px auto}`;
module.exports={bindOfflineImagePreview,markup,css};
