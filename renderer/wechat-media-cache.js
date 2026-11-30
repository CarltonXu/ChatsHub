'use strict';

// Keep previews in memory only. Bound encoded bytes as well as entry count.
function createWechatPreviewCache(limit=64*1024**2,maxEntries=360) {
  const entries=new Map();let bytes=0;
  function remove(key){const entry=entries.get(key);if(entry){bytes-=entry.url.length;entries.delete(key);}}
  return {
    get(key){const entry=entries.get(key);if(entry){entries.delete(key);entries.set(key,entry);}return entry;},
    set(key,entry){if(!entry?.url||entry.url.length>limit)return;remove(key);entries.set(key,entry);bytes+=entry.url.length;
      while(bytes>limit||entries.size>maxEntries)remove(entries.keys().next().value);},
    delete:remove,
    clear(){entries.clear();bytes=0;},
  };
}
if(typeof module!=='undefined')module.exports={createWechatPreviewCache};
