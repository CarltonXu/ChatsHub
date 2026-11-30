'use strict';

function phaseProgress(done, total, started, now = performance.now()) {
  if (!Number.isFinite(done) || !Number.isFinite(total) || total <= 0 || done < 0) return {phasePercent:null,remainingMs:null};
  const phasePercent = done >= total ? 100 : Math.floor(done / total * 100);
  const elapsed = now - started;
  const expected = done >= total ? 0 : done >= 5 && elapsed >= 3000 ? elapsed / done * (total - done) : null;
  return {phasePercent, remainingMs:Number.isFinite(expected) && expected >= 0 ? Math.round(expected) : null};
}
function estimateArchiveBytes({ text, generated = 0, hasMedia, processed = 0, total = 0, included = 0, mediaBytes = 0 }) {
  if (!Number.isFinite(text) || text < 0) return {estimatedBytes:null,estimatePartial:false};
  if (hasMedia && processed < total) {
    // The oldest candidates can all be missing. Don't extrapolate a final size
    // from a long run of zero-byte results as if all later files were missing.
    if (processed < 24 || included < 8) return {estimatedBytes:Math.max(text+generated,0),estimatePartial:true};
    return {estimatedBytes:Math.round(text+generated+mediaBytes/processed*(total-processed)),estimatePartial:false};
  }
  return {estimatedBytes:Math.round(text+generated),estimatePartial:false};
}
module.exports = { phaseProgress, estimateArchiveBytes };
