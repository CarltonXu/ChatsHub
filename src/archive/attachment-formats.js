'use strict';

// Raw documents are download-only. Active/unknown suffixes use .bin so an
// offline archive never publishes a local HTML, SVG or script file as a page.
const documentTypes=new Map(Object.entries({
  pdf:'application/pdf',doc:'application/msword',xls:'application/vnd.ms-excel',ppt:'application/vnd.ms-powerpoint',
  docx:'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  xlsx:'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  pptx:'application/vnd.openxmlformats-officedocument.presentationml.presentation',
  txt:'text/plain',md:'text/plain',csv:'text/csv',tsv:'text/tab-separated-values',rtf:'application/rtf',
  zip:'application/zip',rar:'application/vnd.rar','7z':'application/x-7z-compressed',gz:'application/gzip',tar:'application/x-tar',
  odt:'application/vnd.oasis.opendocument.text',ods:'application/vnd.oasis.opendocument.spreadsheet',odp:'application/vnd.oasis.opendocument.presentation',
  epub:'application/epub+zip',json:'application/json',xml:'application/xml',log:'text/plain',
  heic:'application/octet-stream',heif:'application/octet-stream',tif:'application/octet-stream',tiff:'application/octet-stream',
  mov:'application/octet-stream',opus:'application/octet-stream',wxgf:'application/octet-stream',
  pages:'application/octet-stream',numbers:'application/octet-stream',key:'application/octet-stream',bin:'application/octet-stream',
}));
const archivedExtensions=[...new Set(['png','jpg','gif','webp','avif','mp4','ogg','mp3','wav','m4a',...documentTypes.keys()])].join('|');
const sourceIdentity=s=>[s.dev,s.ino,s.size,s.mtimeNs,s.ctimeNs].join(':');
module.exports={documentTypes,archivedExtensions,sourceIdentity};
