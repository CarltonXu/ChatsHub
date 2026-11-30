'use strict';

function createLogBuffer({normalLimit=300,detailLimit=150,now=Date.now} = {}) {
  const normal=[], details=[];
  let id=0, lastDetail;
  return {
    append(line,{detail=false,key=line} = {}) {
      const at=now();
      if (detail && lastDetail?.key===key && at-lastDetail.at<5000) return false;
      if (detail) lastDetail={key,at};
      const bucket=detail ? details : normal;
      bucket.push({id:++id,line});
      if (bucket.length > (detail ? detailLimit : normalLimit)) bucket.shift();
      return true;
    },
    snapshot() {
      const recent=normal.slice(-120);
      return {lines:recent.map(({line})=>line),detailedLines:[...recent,...details.slice(-120)].sort((a,b)=>a.id-b.id).map(({line})=>line)};
    },
    clear() { normal.length=details.length=0; lastDetail=undefined; },
  };
}
module.exports = {createLogBuffer};
