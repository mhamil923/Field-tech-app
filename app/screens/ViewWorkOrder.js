// File: app/screens/ViewWorkOrder.js
import React, { useRef, useState, useEffect, useCallback, useMemo } from 'react';
import {
  View,
  Text,
  StyleSheet,
  TouchableOpacity,
  ScrollView,
  Modal,
  Dimensions,
  Alert,
  Image,
  FlatList,
  Share,
  TextInput,
  Linking,
  Platform,
  KeyboardAvoidingView,
  ActivityIndicator,
} from 'react-native';
import { WebView } from 'react-native-webview';
import * as FileSystem from 'expo-file-system/legacy';
import { loadPdfSources, buildPdfScriptBlock } from '../lib/pdfAssets';
import { PDF_VIEWER_HTML } from '../lib/pdfHtml';
import { enqueueSignedDocument, attemptEntry, KIND } from '../lib/uploadQueue';
import * as ImagePicker from 'expo-image-picker';
import * as ImageManipulator from 'expo-image-manipulator';
import moment from 'moment';
import { useLocalSearchParams } from 'expo-router';
import { useNavigation } from '@react-navigation/native';

import api, { fileUrl } from '../../constants/api';
import MultiPhotoCamera from '../components/MultiPhotoCamera';
import AsyncStorage from '@react-native-async-storage/async-storage';

const { width: screenWidth, height: screenHeight } = Dimensions.get('window');

/** ─────────────────────────────────────────────────────────────
 * Statuses (keep in sync with web/server)
 * ───────────────────────────────────────────────────────────── */
const STATUS_OPTIONS = [
  'New',
  'Scheduled',
  'Needs to be Quoted',
  'Waiting for Approval',
  'Declined',
  'Approved',
  'Waiting on Parts',
  'Needs to be Scheduled',
  'Needs to be Invoiced',
  'Invoiced Waiting for Payment',
  'Completed',
];

/* ---------- auth header (kept harmless; axios instance may already attach) ---------- */
const authHeaders = () => {
  try {
    const token =
      typeof localStorage !== 'undefined' ? localStorage.getItem('jwt') : null;
    return token ? { Authorization: `Bearer ${token}` } : {};
  } catch {
    return {};
  }
};

/* --------------------------------------------------------------------------
 * Attachment filename conventions
 *
 * Format:
 *   WO-<identifier>__<YYYY-MM-DD>__<TYPE>__<timestamp>.jpg
 * TYPE:
 *   PHOTO or DRAW
 * -------------------------------------------------------------------------- */
const safeSlug = (v) =>
  String(v ?? '')
    .trim()
    .replace(/\s+/g, '-')
    .replace(/[^a-zA-Z0-9-_]/g, '')
    .slice(0, 64);

const dateStamp = (d = new Date()) => moment(d).format('YYYY-MM-DD');

const buildAttachmentName = ({
  workOrderNumberOrId,
  type,
  dateObj,
  ext = 'jpg',
}) => {
  const wo = safeSlug(workOrderNumberOrId || 'WO');
  const date = dateStamp(dateObj || new Date());
  const e = String(ext || 'jpg').toLowerCase().replace('.', '') || 'jpg';
  if (String(type || 'PHOTO').toUpperCase() === 'DRAW') {
    return `DrawNote-${wo}-${date}-${Date.now()}.${e}`;
  }
  return `Photo-${wo}-${date}-${Date.now()}.${e}`;
};

const detectKindFromKeyOrUrl = (keyOrUrl) => {
  const s = String(keyOrUrl || '').toLowerCase();

  // PDF?
  const isPdf =
    s.endsWith('.pdf') || s.includes('.pdf?') || s.startsWith('data:application/pdf');
  if (isPdf) return 'pdf';

  // Draw vs Photo. Current uploads are named DrawNote-... / Photo-... (hyphens,
  // from buildAttachmentName) and the server keeps the original name inside the
  // stored key; the underscore patterns cover legacy uploads.
  if (s.includes('drawnote') || s.includes('__draw__') || s.includes('_draw_')) return 'draw';
  if (s.includes('photo-') || s.includes('__photo__') || s.includes('photo__') || s.includes('_photo_')) return 'photo';

  return 'image';
};

/* --------------------------------------------------------------------------
 * Drawn-note edit window: techs can edit a drawn note for 24 hours after
 * upload, then it locks (audit trail - no fixing mistakes days later).
 * Non-tech roles (owner/admin) are never locked. Upload time comes from the
 * server key's leading epoch stamp, falling back to the filename stamp;
 * a note with neither (ancient legacy) counts as locked for techs.
 * -------------------------------------------------------------------------- */
const DRAW_EDIT_WINDOW_MS = 24 * 60 * 60 * 1000;

const attachmentUploadedAtMs = (key) => {
  const s = String(key || '');
  let m = s.match(/(?:^|\/)(\d{13})_/);
  if (!m) m = s.match(/-(\d{13})\.[a-z0-9]+$/i);
  return m ? Number(m[1]) : null;
};

const canEditDrawNote = (key, role) => {
  if (role && role !== 'tech') return true;
  const ts = attachmentUploadedAtMs(key);
  if (ts == null) return false;
  return Date.now() - ts <= DRAW_EDIT_WINDOW_MS;
};

/* --------------------------------------------------------------------------
 * Notes parsing/formatting (JSON array OR legacy TEXT log)
 * -------------------------------------------------------------------------- */
function parseNotesArrayOrText(raw) {
  if (!raw) return [];
  if (Array.isArray(raw)) {
    return raw.map((n) => ({
      text: String(n?.text ?? '').trim(),
      createdAt: n?.createdAt || n?.time || null,
      by: n?.by || n?.author || n?.user || null,
    }));
  }
  if (typeof raw === 'string') {
    try {
      const arr = JSON.parse(raw);
      if (Array.isArray(arr)) {
        return arr.map((n) => ({
          text: String(n?.text ?? '').trim(),
          createdAt: n?.createdAt || n?.time || null,
          by: n?.by || n?.author || n?.user || null,
        }));
      }
    } catch {
      /* fall through */
    }
  }

  const s = String(raw);
  const lines = s.split(/\r?\n/);
  const entries = [];
  let current = null;
  const startRe = /^\[([^\]]+)\]\s*([^:]+):\s*(.*)$/;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    const m = line.match(startRe);
    if (m) {
      if (current) entries.push({ ...current });
      current = { createdAt: m[1], by: (m[2] || '').trim(), text: m[3] ? m[3] : '' };
      continue;
    }
    if (/^\s*$/.test(line)) {
      if (current) {
        entries.push({ ...current });
        current = null;
      }
      continue;
    }
    if (current) current.text = (current.text ? current.text + '\n' : '') + line;
  }
  if (current) entries.push({ ...current });
  return entries;
}

const sortNotesDesc = (arr = []) =>
  [...arr].sort((a, b) => {
    const ta = new Date(a?.createdAt || 0).getTime();
    const tb = new Date(b?.createdAt || 0).getTime();
    return tb - ta;
  });


/**
 * PDF Annotator (used for "Annotate & Sign PDF")
 */
const ANNOTATOR_HTML = `
<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
<title>Annotate</title>
<style>
  html,body { margin:0; padding:0; background:#000; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif; height:100%; overflow-y:auto; -webkit-overflow-scrolling:touch; overscroll-behavior:contain; }
  body { padding-top: calc(env(safe-area-inset-top, 0px) + 6px); touch-action: pan-y; }
  #toolbar { position: sticky; top: 0; z-index: 1000; background: #111827; color:#fff; display:flex; gap:8px; align-items:center; padding:8px 10px; flex-wrap: wrap; }
  #toolbar button { background:#374151; border:0; color:#fff; padding:8px 10px; border-radius:6px; font-weight:600; }
  #toolbar button.primary { background:#2563EB; }
  #toolbar label { display:flex; align-items:center; gap:6px; font-size:13px; background:#1f2937; padding:6px 10px; border-radius:6px; }
  #toolbar .sep { flex:1; }
  #pages { padding: 8px; }
  .pageWrap { position:relative; margin: 0 auto 16px; max-width: 900px; }
  canvas.page { width:100%; height:auto; display:block; background:#fafafa; border-radius:6px; }
  canvas.overlay { position:absolute; left:0; top:0; pointer-events:none; }
</style>
</head>
<body>
  <div id="toolbar">
    <label><input type="checkbox" id="drawToggle" /> Draw Mode</label>
    <button id="pen">Pen</button>
    <button id="erase">Erase</button>
    <button id="undo">Undo</button>
    <button id="clear">Clear Page</button>
    <div class="sep"></div>
    <div style="display:flex; gap:8px;">
      <button id="close">Close</button>
      <button id="save" class="primary">Save & Upload</button>
    </div>
  </div>
  <div id="pages"></div>

  <!--PDF_LIBS-->
  <script>
    function b64ToUint8(b64){const bin=atob(b64);const bytes=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)bytes[i]=bin.charCodeAt(i);return bytes;}
    const state={tool:'pen',drawEnabled:false,pages:[]};

    function applyPointerMode(){
      for(const p of state.pages){
        p.overlayCanvas.style.pointerEvents = state.drawEnabled ? 'auto' : 'none';
        p.overlayCanvas.style.touchAction = state.drawEnabled ? 'none' : 'auto';
        p.overlayCanvas.style.cursor = state.drawEnabled ? (state.tool==='erase'?'cell':'crosshair') : 'default';
      }
    }
    function setTool(t){state.tool=t;applyPointerMode();}
    function setDrawEnabled(on){state.drawEnabled=!!on;applyPointerMode();}

    function pushUndo(p){
      try{
        const snap=p.overlayCtx.getImageData(0,0,p.overlayCanvas.width,p.overlayCanvas.height);
        p.strokes.push(snap);
        if(p.strokes.length>60)p.strokes.shift();
      }catch(e){}
    }
    function undo(p){ if(p.strokes.length) p.overlayCtx.putImageData(p.strokes.pop(),0,0); }
    function clearPage(p){ pushUndo(p); p.overlayCtx.clearRect(0,0,p.overlayCanvas.width,p.overlayCanvas.height); }

    function widthFor(a,b){
      const dt = Math.max(1, (b.ts - a.ts));
      const dx=b.x-a.x, dy=b.y-a.y;
      const dist=Math.hypot(dx,dy);
      const vel = dist/dt;
      const minW=1.25, maxW=2.8;
      const speedFactor = Math.max(0.25, 1 - Math.min(vel*2.0, 0.85));
      const pressureFactor = (('p' in a) && ('p' in b)) ? (0.6 + 0.4 * ((a.p + b.p)/2)) : 1.0;
      return Math.max(minW, Math.min(maxW, maxW * speedFactor * pressureFactor));
    }

    async function renderPDF(){
      try{
        if(window.__PDF_BOOT_ERROR) throw new Error(window.__PDF_BOOT_ERROR);
        const b64=window.PDF_BASE64||''; if(!b64) throw new Error('Missing PDF data.');
        const doc=await pdfjsLib.getDocument({data:b64ToUint8(b64)}).promise;
        const container=document.getElementById('pages'); container.innerHTML='';
        state.pages.length = 0;

        for(let i=1;i<=doc.numPages;i++){
          const page=await doc.getPage(i);
          const vp=page.getViewport({scale:1});
          const targetWidth=Math.min(900,Math.max(600,vp.width));
          const scale=targetWidth/vp.width;
          const viewport=page.getViewport({scale});
          const wrap=document.createElement('div'); wrap.className='pageWrap';

          const pageCanvas=document.createElement('canvas'); pageCanvas.className='page';
          pageCanvas.width=Math.floor(viewport.width); pageCanvas.height=Math.floor(viewport.height);
          wrap.appendChild(pageCanvas);

          const overlay=document.createElement('canvas'); overlay.className='overlay';
          overlay.width=pageCanvas.width; overlay.height=pageCanvas.height;
          overlay.style.width = pageCanvas.style.width = '100%';
          overlay.style.height = pageCanvas.style.height = 'auto';
          wrap.appendChild(overlay);

          container.appendChild(wrap);
          const ctx=pageCanvas.getContext('2d');
          await page.render({canvasContext:ctx,viewport}).promise;

          const octx=overlay.getContext('2d');
          octx.lineCap='round'; octx.lineJoin='round'; octx.strokeStyle='#000'; octx.setLineDash([]);
          const pState={pageCanvas,overlayCanvas:overlay,overlayCtx:octx,strokes:[]};
          state.pages.push(pState);

          let drawing=false,last=null;

          function getPos(ev){
            const t=(ev.touches?ev.touches[0]:ev);
            const r=overlay.getBoundingClientRect();
            const x=(t.clientX-r.left)*(overlay.width/r.width);
            const y=(t.clientY-r.top)*(overlay.height/r.height);
            const p = (t.force && !isNaN(t.force)) ? t.force : (t.pressure && !isNaN(t.pressure) ? t.pressure : 0.5);
            return {x,y,p,ts:performance.now()};
          }

          function start(ev){
            if(!state.drawEnabled) return;
            ev.preventDefault();
            pushUndo(pState);
            drawing=true;
            last=getPos(ev);
          }

          function move(ev){
            if(!state.drawEnabled||!drawing) return;
            ev.preventDefault();
            const pt=getPos(ev);
            const a=last||pt, b=pt;
            const w=widthFor(a,b);
            const erase = (state.tool==='erase');

            octx.save();
            octx.globalCompositeOperation = erase ? 'destination-out' : 'source-over';
            octx.lineWidth = erase ? Math.max(10, w*10) : w;
            octx.beginPath();
            octx.moveTo(a.x, a.y);
            octx.lineTo(b.x, b.y);
            octx.stroke();
            octx.restore();

            last=pt;
          }

          function end(){ drawing=false; }

          overlay.addEventListener('touchstart',start,{passive:false});
          overlay.addEventListener('touchmove', move ,{passive:false});
          overlay.addEventListener('touchend',  end  ,{passive:false});
          overlay.addEventListener('mousedown',start);
          overlay.addEventListener('mousemove',move);
          window.addEventListener('mouseup',end);
        }

        applyPointerMode();
      }catch(e){
        window.ReactNativeWebView?.postMessage('ERROR:'+(e?.message||String(e)));
      }
    }

    async function saveAndUpload(){
      try{
        const b64=window.PDF_BASE64||''; if(!b64) throw new Error('Missing PDF data.');
        const pdfBytes=b64ToUint8(b64);
        const pdfDoc=await PDFLib.PDFDocument.load(pdfBytes);
        const pages=pdfDoc.getPages();

        for(let i=0;i<Math.min(pages.length,state.pages.length);i++){
          const p=pages[i], view=state.pages[i];
          const dataUrl=view.overlayCanvas.toDataURL('image/png');
          const pngBytes=await (await fetch(dataUrl)).arrayBuffer();
          const png=await pdfDoc.embedPng(pngBytes);

          const pageW=p.getWidth(), pageH=p.getHeight();
          const scaleX=pageW/view.overlayCanvas.width;
          const scaleY=pageH/view.overlayCanvas.height;

          p.drawImage(png,{
            x:0,y:0,
            width:view.overlayCanvas.width*scaleX,
            height:view.overlayCanvas.height*scaleY,
            opacity:1
          });
        }

        const outB64 = pdfDoc.saveAsBase64
          ? await pdfDoc.saveAsBase64({dataUri:false})
          : btoa(String.fromCharCode(...(await pdfDoc.save())));

        // The signed PDF used to cross the bridge as ONE postMessage('SIGNED:'+b64).
        // If that single message was dropped — which an oversized payload can do
        // silently on iOS — saveAndUpload() finished cleanly, React Native never
        // heard anything, and the signature vanished with no error and no upload.
        // Now RN pulls the bytes chunk by chunk and knows exactly how many to expect,
        // so a lost chunk is a detectable timeout instead of silence.
        window.__SIGNED_B64 = outB64;
        window.__CHUNK = 65536;
        const total = Math.ceil(outB64.length / window.__CHUNK) || 1;
        window.__SIGNED_CHUNKS = total;
        window.__sendChunk = function(i){
          try{
            const start = i * window.__CHUNK;
            const part = window.__SIGNED_B64.substr(start, window.__CHUNK);
            window.ReactNativeWebView?.postMessage('SIGNED_CHUNK:'+i+':'+part);
          }catch(e){
            window.ReactNativeWebView?.postMessage('ERROR:chunk '+i+' failed: '+(e?.message||String(e)));
          }
        };
        window.ReactNativeWebView?.postMessage('SIGNED_READY:'+JSON.stringify({chunks: total, length: outB64.length}));
      }catch(e){
        window.ReactNativeWebView?.postMessage('ERROR:'+(e?.message||String(e)));
      }
    }

    window.addEventListener('DOMContentLoaded',()=>{
      document.getElementById('pen').addEventListener('click',()=>setTool('pen'));
      document.getElementById('erase').addEventListener('click',()=>setTool('erase'));
      document.getElementById('save').addEventListener('click',function(){
        // One save per signing session. Every same-day duplicate pair on the server
        // was two taps 0-2 seconds apart: the button had no disabled state and no
        // in-flight guard, so each tap re-rendered the PDF through pdf-lib and
        // produced byte-DIFFERENT output — which content hashing cannot dedupe.
        // Stopping the second tap is the only place this class of duplicate can be
        // fixed. Re-enabled if the save fails, so a genuine retry is still possible.
        if (window.__SAVING) return;
        window.__SAVING = true;
        var btn = this;
        btn.disabled = true;
        btn.textContent = 'Saving…';
        window.ReactNativeWebView?.postMessage('SAVE_START');
        saveAndUpload();
      });
      // React Native re-enables the button if the attempt ends in an error.
      window.__resetSave = function(){
        window.__SAVING = false;
        var b = document.getElementById('save');
        if (b) { b.disabled = false; b.textContent = 'Save & Upload'; }
      };
      document.getElementById('close').addEventListener('click',()=>window.ReactNativeWebView?.postMessage('CLOSE'));
      document.getElementById('undo').addEventListener('click',()=>{ const t=state.pages.at(-1); if(t) undo(t); });
      document.getElementById('clear').addEventListener('click',()=>{ const t=state.pages.at(-1); if(t) clearPage(t); });
      document.getElementById('drawToggle').addEventListener('change',e=>setDrawEnabled(e.target.checked));
      renderPDF();
    });
  </script>
</body>
</html>
`;

/**
 * SKETCH HTML (used for "Draw Note")
 */
const SKETCH_HTML = `
<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
<title>Draw Note</title>
<style>
  html,body { margin:0; padding:0; background:#0b1220; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif; height:100%; overflow:hidden; }
  #bar1,#bar2 { background:#111827; color:#fff; display:flex; gap:6px; align-items:center; padding:6px 8px; flex-wrap:nowrap; overflow-x:auto; -webkit-overflow-scrolling:touch; }
  #bar2 { border-top:1px solid #1f2937; }
  button { background:#374151; border:0; color:#fff; padding:9px 11px; border-radius:8px; font-weight:600; font-size:14px; flex:0 0 auto; }
  button.active { background:#2563EB; }
  button.primary { background:#16a34a; }
  button.danger { background:#b91c1c; }
  .swatch { width:30px; height:30px; border-radius:15px; border:2px solid transparent; padding:0; }
  .swatch.active { border-color:#ffffff; }
  #stage { position:relative; display:flex; align-items:center; justify-content:center; }
  #cv { background:#fff; border-radius:4px; touch-action:none; display:block; }
  #textbox { position:absolute; display:none; font-size:18px; padding:4px 6px; border:2px solid #2563EB; border-radius:6px; outline:none; background:#fff; color:#111; min-width:120px; }
  #bgmenu { position:absolute; display:none; background:#111827; border:1px solid #374151; border-radius:10px; padding:6px; z-index:50; }
  #bgmenu button { display:block; width:100%; margin:4px 0; text-align:left; }
  #toast { position:absolute; left:50%; transform:translateX(-50%); bottom:14px; background:rgba(17,24,39,.92); color:#fff; padding:8px 14px; border-radius:10px; font-size:13px; display:none; }
</style>
</head>
<body>
  <div id="bar1">
    <button id="t-select">Select</button>
    <button id="t-pen" class="active">Pen</button>
    <button id="t-line">Line</button>
    <button id="t-rect">Rect</button>
    <button id="t-ellipse">Circle</button>
    <button id="t-arrow">Arrow</button>
    <button id="t-text">Text</button>
    <button id="t-erase">Erase</button>
    <button id="b-delete" class="danger" style="display:none">Delete</button>
  </div>
  <div id="bar2">
    <button class="swatch active" id="c0" style="background:#111111"></button>
    <button class="swatch" id="c1" style="background:#dc2626"></button>
    <button class="swatch" id="c2" style="background:#2563eb"></button>
    <button class="swatch" id="c3" style="background:#16a34a"></button>
    <button id="w-s">Thin</button>
    <button id="w-m" class="active">Med</button>
    <button id="w-l">Thick</button>
    <button id="b-undo">Undo</button>
    <button id="b-redo">Redo</button>
    <button id="b-bg">BG</button>
    <div style="flex:1"></div>
    <button id="b-close">Close</button>
    <button id="b-save" class="primary">Save &amp; Upload</button>
  </div>
  <div id="stage">
    <canvas id="cv"></canvas>
    <input id="textbox" type="text" placeholder="Type label..." autocomplete="off" />
    <div id="bgmenu">
      <button id="bg-blank">Blank page</button>
      <button id="bg-grid">Grid paper</button>
      <button id="bg-photo">Photo from this WO...</button>
    </div>
    <div id="toast"></div>
  </div>

<script>
'use strict';
/* FCG Draw Notes v2: object-based sketch editor.
   Objects live as JSON; on save the flattened JPEG carries the JSON inside
   standard COM metadata segments (magic FCGS1), so one file serves both the
   CRM (plain image) and the app (fully re-editable). */

var INIT = __INIT_PAYLOAD__;

var RN = { post: function(m){ if (window.ReactNativeWebView) window.ReactNativeWebView.postMessage(m); } };

/* ---------------- JPEG COM embed/extract ---------------- */
function b64ToBytes(b64){ var bin=atob(b64); var a=new Uint8Array(bin.length); for(var i=0;i<bin.length;i++) a[i]=bin.charCodeAt(i); return a; }
function bytesToB64(bytes){ var bin=''; var CH=0x8000; for(var i=0;i<bytes.length;i+=CH){ bin+=String.fromCharCode.apply(null, bytes.subarray(i,Math.min(i+CH,bytes.length))); } return btoa(bin); }

function embedSketchData(jpegB64, jsonStr){
  var bytes=b64ToBytes(jpegB64);
  var enc=new TextEncoder().encode(jsonStr);
  var MAX=60000;
  var n=Math.max(1, Math.ceil(enc.length/MAX));
  var chunks=[];
  for(var i=0;i<n;i++){
    var part=enc.subarray(i*MAX,(i+1)*MAX);
    var head=new TextEncoder().encode('FCGS1:'+i+'/'+n+':');
    var payload=new Uint8Array(head.length+part.length);
    payload.set(head,0); payload.set(part,head.length);
    chunks.push(payload);
  }
  var total=bytes.length; for(var j=0;j<chunks.length;j++) total+=4+chunks[j].length;
  var out=new Uint8Array(total);
  out[0]=0xFF; out[1]=0xD8; var o=2;
  for(var k=0;k<chunks.length;k++){
    var c=chunks[k]; var len=c.length+2;
    out[o++]=0xFF; out[o++]=0xFE; out[o++]=(len>>8)&0xFF; out[o++]=len&0xFF;
    out.set(c,o); o+=c.length;
  }
  out.set(bytes.subarray(2),o);
  return bytesToB64(out);
}

function extractSketchData(jpegB64){
  try{
    var bytes=b64ToBytes(jpegB64);
    if(bytes[0]!==0xFF||bytes[1]!==0xD8) return null;
    var o=2, dec=new TextDecoder(), total=0, parts={};
    while(o+4<=bytes.length && bytes[o]===0xFF){
      var marker=bytes[o+1];
      if(marker===0xDA) break;
      if(marker>=0xD0&&marker<=0xD9){o+=2;continue;}
      var len=(bytes[o+2]<<8)|bytes[o+3];
      if(marker===0xFE){
        var seg=bytes.subarray(o+4,o+2+len);
        var headTxt=dec.decode(seg.subarray(0,Math.min(40,seg.length)));
        var m=headTxt.match(/^FCGS1:(\\d+)\\/(\\d+):/);
        if(m){ total=parseInt(m[2],10); parts[parseInt(m[1],10)]=seg.subarray(m[0].length); }
      }
      o+=2+len;
    }
    if(!total) return null;
    var size=0, i;
    for(i=0;i<total;i++){ if(!parts[i]) return null; size+=parts[i].length; }
    var all=new Uint8Array(size); var p=0;
    for(i=0;i<total;i++){ all.set(parts[i],p); p+=parts[i].length; }
    return JSON.parse(new TextDecoder().decode(all));
  }catch(e){ return null; }
}

/* ---------------- document + state ---------------- */
var doc = { v:1, bg:{type:'blank'}, w:900, h:1165, objects:[] };
var sel = -1;
var undoStack=[], redoStack=[];
var state = { tool:'pen', color:'#111111', width:5, drawing:false, gesture:null };
var bgPhotoImg = null;   // Image for bg photo
var cv, ctx, stageEl, textbox, bgmenu;

function snapshot(){ undoStack.push(JSON.stringify({bg:doc.bg,objects:doc.objects})); if(undoStack.length>50) undoStack.shift(); redoStack.length=0; }
function restore(s){ var d=JSON.parse(s); doc.bg=d.bg; doc.objects=d.objects; sel=-1; if(doc.bg.type==='photo'&&!bgPhotoImg){ requestBg(doc.bg.key); } render(); updateDeleteBtn(); }

function toast(msg){ var t=document.getElementById('toast'); t.textContent=msg; t.style.display='block'; setTimeout(function(){t.style.display='none';},2600); }

/* ---------------- canvas sizing ---------------- */
function fitCanvas(){
  var barH=document.getElementById('bar1').offsetHeight+document.getElementById('bar2').offsetHeight;
  var availW=window.innerWidth, availH=window.innerHeight-barH;
  stageEl.style.height=availH+'px';
  var scale=Math.min(availW/doc.w, availH/doc.h);
  cv.style.width=Math.floor(doc.w*scale)+'px';
  cv.style.height=Math.floor(doc.h*scale)+'px';
}
function setDocSize(w,h){ doc.w=Math.round(w); doc.h=Math.round(h); cv.width=doc.w; cv.height=doc.h; fitCanvas(); }

/* ---------------- rendering ---------------- */
function drawArrowHead(c,x1,y1,x2,y2,w){
  var ang=Math.atan2(y2-y1,x2-x1), L=Math.max(12,w*3.5), A=0.46;
  c.beginPath();
  c.moveTo(x2,y2); c.lineTo(x2-L*Math.cos(ang-A), y2-L*Math.sin(ang-A));
  c.moveTo(x2,y2); c.lineTo(x2-L*Math.cos(ang+A), y2-L*Math.sin(ang+A));
  c.stroke();
}
function renderObject(c,ob){
  c.save();
  c.strokeStyle=ob.color||'#111'; c.fillStyle=ob.color||'#111';
  c.lineWidth=ob.width||5; c.lineCap='round'; c.lineJoin='round';
  if(ob.t==='pen'){
    var p=ob.pts; if(p.length===1){ c.beginPath(); c.arc(p[0][0],p[0][1],c.lineWidth/2,0,6.3); c.fill(); }
    else{ c.beginPath(); c.moveTo(p[0][0],p[0][1]);
      for(var i=1;i<p.length-1;i++){ var mx=(p[i][0]+p[i+1][0])/2, my=(p[i][1]+p[i+1][1])/2; c.quadraticCurveTo(p[i][0],p[i][1],mx,my); }
      c.lineTo(p[p.length-1][0],p[p.length-1][1]); c.stroke(); }
  } else if(ob.t==='line'){ c.beginPath(); c.moveTo(ob.x1,ob.y1); c.lineTo(ob.x2,ob.y2); c.stroke(); }
  else if(ob.t==='arrow'){ c.beginPath(); c.moveTo(ob.x1,ob.y1); c.lineTo(ob.x2,ob.y2); c.stroke(); drawArrowHead(c,ob.x1,ob.y1,ob.x2,ob.y2,c.lineWidth); }
  else if(ob.t==='rect'){ c.strokeRect(ob.x,ob.y,ob.w,ob.h); }
  else if(ob.t==='ellipse'){ c.beginPath(); c.ellipse(ob.cx,ob.cy,Math.abs(ob.rx),Math.abs(ob.ry),0,0,6.3); c.stroke(); }
  else if(ob.t==='text'){ c.font='600 '+ob.size+'px -apple-system, Helvetica, Arial'; c.textBaseline='top'; c.fillText(ob.text,ob.x,ob.y); }
  else if(ob.t==='image'&&ob._img){ c.drawImage(ob._img,ob.x,ob.y,ob.w,ob.h); }
  c.restore();
}
function renderBg(c){
  c.fillStyle='#ffffff'; c.fillRect(0,0,doc.w,doc.h);
  if(doc.bg.type==='grid'){
    c.save();
    for(var g=0;g<2;g++){
      c.strokeStyle=g?'#cbd5e1':'#e2e8f0'; c.lineWidth=1; var step=g?125:25;
      c.beginPath();
      for(var x=step;x<doc.w;x+=step){ c.moveTo(x,0); c.lineTo(x,doc.h); }
      for(var y=step;y<doc.h;y+=step){ c.moveTo(0,y); c.lineTo(doc.w,y); }
      c.stroke();
    }
    c.restore();
  } else if(doc.bg.type==='photo'&&bgPhotoImg){
    try{ c.drawImage(bgPhotoImg,0,0,doc.w,doc.h); }catch(e){}
  }
}
function objBBox(ob){
  if(ob.t==='pen'){ var xs=ob.pts.map(function(p){return p[0];}), ys=ob.pts.map(function(p){return p[1];});
    return {x:Math.min.apply(null,xs),y:Math.min.apply(null,ys),w:Math.max.apply(null,xs)-Math.min.apply(null,xs),h:Math.max.apply(null,ys)-Math.min.apply(null,ys)}; }
  if(ob.t==='line'||ob.t==='arrow') return {x:Math.min(ob.x1,ob.x2),y:Math.min(ob.y1,ob.y2),w:Math.abs(ob.x2-ob.x1),h:Math.abs(ob.y2-ob.y1)};
  if(ob.t==='rect'||ob.t==='image') return {x:ob.x,y:ob.y,w:ob.w,h:ob.h};
  if(ob.t==='ellipse') return {x:ob.cx-Math.abs(ob.rx),y:ob.cy-Math.abs(ob.ry),w:2*Math.abs(ob.rx),h:2*Math.abs(ob.ry)};
  if(ob.t==='text'){ ctx.font='600 '+ob.size+'px -apple-system, Helvetica, Arial'; var w=ctx.measureText(ob.text).width; return {x:ob.x,y:ob.y,w:w,h:ob.size*1.25}; }
  return {x:0,y:0,w:0,h:0};
}
function handlesFor(ob){
  if(ob.t==='line'||ob.t==='arrow') return [{k:'p1',x:ob.x1,y:ob.y1},{k:'p2',x:ob.x2,y:ob.y2}];
  if(ob.t==='rect'||ob.t==='image'){ var b=objBBox(ob); return [{k:'tl',x:b.x,y:b.y},{k:'tr',x:b.x+b.w,y:b.y},{k:'bl',x:b.x,y:b.y+b.h},{k:'br',x:b.x+b.w,y:b.y+b.h}]; }
  if(ob.t==='ellipse') return [{k:'e',x:ob.cx+Math.abs(ob.rx),y:ob.cy},{k:'s',x:ob.cx,y:ob.cy+Math.abs(ob.ry)}];
  return [];
}
function render(){
  renderBg(ctx);
  for(var i=0;i<doc.objects.length;i++) renderObject(ctx,doc.objects[i]);
  if(sel>=0&&doc.objects[sel]){
    var b=objBBox(doc.objects[sel]);
    ctx.save();
    ctx.strokeStyle='#2563EB'; ctx.lineWidth=1.6; ctx.setLineDash([6,4]);
    ctx.strokeRect(b.x-6,b.y-6,b.w+12,b.h+12);
    ctx.setLineDash([]);
    var hs=handlesFor(doc.objects[sel]);
    for(var j=0;j<hs.length;j++){ ctx.fillStyle='#ffffff'; ctx.strokeStyle='#2563EB'; ctx.lineWidth=2;
      ctx.fillRect(hs[j].x-7,hs[j].y-7,14,14); ctx.strokeRect(hs[j].x-7,hs[j].y-7,14,14); }
    ctx.restore();
  }
}

/* ---------------- hit testing ---------------- */
function distSeg(px,py,x1,y1,x2,y2){
  var dx=x2-x1, dy=y2-y1, L2=dx*dx+dy*dy;
  var t=L2? Math.max(0,Math.min(1,((px-x1)*dx+(py-y1)*dy)/L2)):0;
  var qx=x1+t*dx, qy=y1+t*dy;
  return Math.hypot(px-qx,py-qy);
}
function hitStroke(ob,x,y,tol){
  if(ob.t==='pen'){ for(var i=0;i<ob.pts.length-1;i++){ if(distSeg(x,y,ob.pts[i][0],ob.pts[i][1],ob.pts[i+1][0],ob.pts[i+1][1])<=tol) return true; } return ob.pts.length===1 && Math.hypot(x-ob.pts[0][0],y-ob.pts[0][1])<=tol; }
  if(ob.t==='line'||ob.t==='arrow') return distSeg(x,y,ob.x1,ob.y1,ob.x2,ob.y2)<=tol;
  if(ob.t==='rect'){ var b=objBBox(ob);
    return distSeg(x,y,b.x,b.y,b.x+b.w,b.y)<=tol||distSeg(x,y,b.x,b.y+b.h,b.x+b.w,b.y+b.h)<=tol||distSeg(x,y,b.x,b.y,b.x,b.y+b.h)<=tol||distSeg(x,y,b.x+b.w,b.y,b.x+b.w,b.y+b.h)<=tol; }
  if(ob.t==='ellipse'){ var rx=Math.abs(ob.rx)||1, ry=Math.abs(ob.ry)||1;
    var v=Math.pow((x-ob.cx)/rx,2)+Math.pow((y-ob.cy)/ry,2);
    var inner=Math.pow((x-ob.cx)/(rx+tol),2)+Math.pow((y-ob.cy)/(ry+tol),2);
    var outer=rx>tol&&ry>tol? Math.pow((x-ob.cx)/(rx-tol),2)+Math.pow((y-ob.cy)/(ry-tol),2):99;
    return inner<=1&&outer>=1; }
  if(ob.t==='text'||ob.t==='image'){ var bb=objBBox(ob); return x>=bb.x-tol&&x<=bb.x+bb.w+tol&&y>=bb.y-tol&&y<=bb.y+bb.h+tol; }
  return false;
}
function hitSelect(ob,x,y){
  if(ob.t==='rect'||ob.t==='ellipse'||ob.t==='image'||ob.t==='text'){ var b=objBBox(ob); return x>=b.x-8&&x<=b.x+b.w+8&&y>=b.y-8&&y<=b.y+b.h+8; }
  return hitStroke(ob,x,y,Math.max(10,(ob.width||5)+6));
}
function topHit(x,y,fn){ for(var i=doc.objects.length-1;i>=0;i--){ if(fn(doc.objects[i],x,y)) return i; } return -1; }

/* ---------------- move / resize ---------------- */
function moveObject(ob,dx,dy){
  if(ob.t==='pen'){ for(var i=0;i<ob.pts.length;i++){ ob.pts[i][0]+=dx; ob.pts[i][1]+=dy; } }
  else if(ob.t==='line'||ob.t==='arrow'){ ob.x1+=dx; ob.y1+=dy; ob.x2+=dx; ob.y2+=dy; }
  else if(ob.t==='rect'||ob.t==='image'||ob.t==='text'){ ob.x+=dx; ob.y+=dy; }
  else if(ob.t==='ellipse'){ ob.cx+=dx; ob.cy+=dy; }
}
function resizeObject(ob,hk,x,y){
  if(ob.t==='line'||ob.t==='arrow'){ if(hk==='p1'){ob.x1=x;ob.y1=y;} else {ob.x2=x;ob.y2=y;} return; }
  if(ob.t==='rect'||ob.t==='image'){
    var b=objBBox(ob), x2=b.x+b.w, y2=b.y+b.h;
    if(hk==='tl'){ ob.x=x; ob.y=y; ob.w=x2-x; ob.h=y2-y; }
    if(hk==='tr'){ ob.y=y; ob.w=x-b.x; ob.h=y2-y; }
    if(hk==='bl'){ ob.x=x; ob.w=x2-x; ob.h=y-b.y; }
    if(hk==='br'){ ob.w=x-b.x; ob.h=y-b.y; }
    if(ob.w<0){ ob.x+=ob.w; ob.w=-ob.w; } if(ob.h<0){ ob.y+=ob.h; ob.h=-ob.h; }
    return;
  }
  if(ob.t==='ellipse'){ if(hk==='e') ob.rx=Math.max(4,Math.abs(x-ob.cx)); else ob.ry=Math.max(4,Math.abs(y-ob.cy)); }
}

/* ---------------- pointer handling ---------------- */
function evPos(ev){
  var r=cv.getBoundingClientRect();
  return { x:(ev.clientX-r.left)*(doc.w/r.width), y:(ev.clientY-r.top)*(doc.h/r.height) };
}
function onDown(ev){
  if(ev.button!==undefined&&ev.button!==0) return;
  ev.preventDefault();
  hideBgMenu();
  if(textbox.style.display==='block'){ commitText(); return; }
  var p=evPos(ev);
  state.drawing=true;
  if(state.tool==='pen'){ snapshot(); state.gesture={t:'pen',pts:[[Math.round(p.x),Math.round(p.y)]]}; }
  else if(state.tool==='line'||state.tool==='arrow'){ snapshot(); state.gesture={t:state.tool,x1:p.x,y1:p.y,x2:p.x,y2:p.y}; }
  else if(state.tool==='rect'){ snapshot(); state.gesture={t:'rect',ax:p.x,ay:p.y,x:p.x,y:p.y,w:0,h:0}; }
  else if(state.tool==='ellipse'){ snapshot(); state.gesture={t:'ellipse',cx:p.x,cy:p.y,rx:0,ry:0}; }
  else if(state.tool==='erase'){ snapshot(); state.gesture={t:'erase',removed:0}; eraseAt(p.x,p.y); }
  else if(state.tool==='text'){ openTextBox(p.x,p.y); state.drawing=false; }
  else if(state.tool==='select'){
    if(sel>=0&&doc.objects[sel]){
      var hs=handlesFor(doc.objects[sel]);
      for(var i=0;i<hs.length;i++){ if(Math.hypot(p.x-hs[i].x,p.y-hs[i].y)<=16){ snapshot(); state.gesture={t:'resize',hk:hs[i].k}; return; } }
    }
    var idx=topHit(p.x,p.y,hitSelect);
    if(idx>=0){
      if(idx===sel&&doc.objects[idx].t==='text'&&state.lastTapSel===idx&&(Date.now()-(state.lastTapAt||0))<450){ editTextObject(idx); state.drawing=false; return; }
      sel=idx; snapshot(); state.gesture={t:'move',lx:p.x,ly:p.y};
      state.lastTapSel=idx; state.lastTapAt=Date.now();
    } else { sel=-1; state.gesture=null; }
    updateDeleteBtn(); render();
  }
}
function onMove(ev){
  if(!state.drawing||!state.gesture) return;
  ev.preventDefault();
  var p=evPos(ev), g=state.gesture;
  if(g.t==='pen'){
    var lp=g.pts[g.pts.length-1];
    if(Math.hypot(p.x-lp[0],p.y-lp[1])>=2.2) g.pts.push([Math.round(p.x),Math.round(p.y)]);
    render(); renderObject(ctx,{t:'pen',pts:g.pts,color:state.color,width:state.width});
  } else if(g.t==='line'||g.t==='arrow'){
    g.x2=p.x; g.y2=p.y; render();
    renderObject(ctx,{t:g.t,x1:g.x1,y1:g.y1,x2:g.x2,y2:g.y2,color:state.color,width:state.width});
  } else if(g.t==='rect'){
    g.x=Math.min(g.ax,p.x); g.y=Math.min(g.ay,p.y); g.w=Math.abs(p.x-g.ax); g.h=Math.abs(p.y-g.ay);
    render(); renderObject(ctx,{t:'rect',x:g.x,y:g.y,w:g.w,h:g.h,color:state.color,width:state.width});
  } else if(g.t==='ellipse'){
    g.rx=Math.abs(p.x-g.cx); g.ry=Math.abs(p.y-g.cy);
    render(); renderObject(ctx,{t:'ellipse',cx:g.cx,cy:g.cy,rx:g.rx,ry:g.ry,color:state.color,width:state.width});
  } else if(g.t==='erase'){ eraseAt(p.x,p.y); }
  else if(g.t==='move'&&sel>=0){ moveObject(doc.objects[sel],p.x-g.lx,p.y-g.ly); g.lx=p.x; g.ly=p.y; render(); }
  else if(g.t==='resize'&&sel>=0){ resizeObject(doc.objects[sel],g.hk,p.x,p.y); render(); }
}
function onUp(ev){
  if(!state.drawing) return;
  state.drawing=false;
  var g=state.gesture; state.gesture=null;
  if(!g) return;
  if(g.t==='pen'&&g.pts.length>=1) doc.objects.push({t:'pen',pts:g.pts,color:state.color,width:state.width});
  else if((g.t==='line'||g.t==='arrow')&&Math.hypot(g.x2-g.x1,g.y2-g.y1)>=6)
    doc.objects.push({t:g.t,x1:Math.round(g.x1),y1:Math.round(g.y1),x2:Math.round(g.x2),y2:Math.round(g.y2),color:state.color,width:state.width});
  else if(g.t==='rect'&&g.w>=6&&g.h>=6)
    doc.objects.push({t:'rect',x:Math.round(g.x),y:Math.round(g.y),w:Math.round(g.w),h:Math.round(g.h),color:state.color,width:state.width});
  else if(g.t==='ellipse'&&g.rx>=4&&g.ry>=4)
    doc.objects.push({t:'ellipse',cx:Math.round(g.cx),cy:Math.round(g.cy),rx:Math.round(g.rx),ry:Math.round(g.ry),color:state.color,width:state.width});
  else if(g.t==='erase'&&g.removed===0){ undoStack.pop(); }
  else if(g.t==='pen'||g.t==='line'||g.t==='arrow'||g.t==='rect'||g.t==='ellipse'){ undoStack.pop(); }
  render();
}
function eraseAt(x,y){
  var idx=topHit(x,y,function(ob,px,py){ return hitStroke(ob,px,py,Math.max(12,(ob.width||5)+8)); });
  if(idx>=0){ doc.objects.splice(idx,1); if(sel===idx) sel=-1; else if(sel>idx) sel--; state.gesture.removed++; updateDeleteBtn(); render(); }
}

/* ---------------- text ---------------- */
var textCtx={x:0,y:0,editIdx:-1};
function textSizeForWidth(){ return state.width<=2.5?20:(state.width<=5?28:40); }
function openTextBox(x,y){
  textCtx.x=x; textCtx.y=y; textCtx.editIdx=-1;
  var r=cv.getBoundingClientRect(), stage=stageEl.getBoundingClientRect();
  textbox.style.left=(r.left-stage.left + x*(r.width/doc.w))+'px';
  textbox.style.top=(r.top-stage.top + y*(r.height/doc.h))+'px';
  textbox.value='';
  textbox.style.display='block';
  setTimeout(function(){ textbox.focus(); },50);
}
function editTextObject(idx){
  var ob=doc.objects[idx];
  textCtx.editIdx=idx; textCtx.x=ob.x; textCtx.y=ob.y;
  var r=cv.getBoundingClientRect(), stage=stageEl.getBoundingClientRect();
  textbox.style.left=(r.left-stage.left + ob.x*(r.width/doc.w))+'px';
  textbox.style.top=(r.top-stage.top + ob.y*(r.height/doc.h))+'px';
  textbox.value=ob.text;
  textbox.style.display='block';
  setTimeout(function(){ textbox.focus(); },50);
}
function commitText(){
  var v=(textbox.value||'').trim();
  textbox.style.display='none';
  if(textCtx.editIdx>=0){
    snapshot();
    if(v) doc.objects[textCtx.editIdx].text=v; else { doc.objects.splice(textCtx.editIdx,1); sel=-1; }
  } else if(v){
    snapshot();
    doc.objects.push({t:'text',x:Math.round(textCtx.x),y:Math.round(textCtx.y),text:v,color:state.color,size:textSizeForWidth()});
  }
  textCtx.editIdx=-1; updateDeleteBtn(); render();
}

/* ---------------- background ---------------- */
function hideBgMenu(){ bgmenu.style.display='none'; }
function requestBg(key){ RN.post('NEEDBG:'+key); }
window.__setBgPhoto=function(dataUrl,key){
  var img=new Image();
  img.onload=function(){
    snapshot();
    bgPhotoImg=img;
    doc.bg={type:'photo',key:key||null};
    var W=900, H=Math.round(W*(img.height/img.width));
    if(H>1600){ H=1600; }
    if(H<400){ H=400; }
    setDocSize(W,H); render();
  };
  img.onerror=function(){ toast('Could not load that photo.'); };
  img.src=dataUrl;
};
window.__provideBg=function(dataUrl){
  var img=new Image();
  img.onload=function(){ bgPhotoImg=img; render(); };
  img.src=dataUrl;
};
window.__bgMissing=function(){ toast('Background photo is no longer on this work order - keeping sketch on white.'); doc.bg={type:'blank'}; render(); };
window.__bgPhotoCancel=function(){};

/* ---------------- save ---------------- */
function saveSketch(){
  var keep=sel; sel=-1; render();
  var jpegB64=cv.toDataURL('image/jpeg',0.92).split(',')[1];
  sel=keep;
  var objs=doc.objects.map(function(ob){ var c={}; for(var k in ob){ if(k!=='_img') c[k]=ob[k]; } return c; });
  var json=JSON.stringify({v:1,bg:doc.bg,w:doc.w,h:doc.h,objects:objs});
  var finalB64;
  try{ finalB64=embedSketchData(jpegB64,json); }catch(e){ finalB64=jpegB64; }
  RN.post('IMAGE:'+finalB64);
}

/* ---------------- init / load ---------------- */
function loadInit(){
  if(INIT&&INIT.jpegB64){
    var restored=extractSketchData(INIT.jpegB64);
    if(restored&&restored.v===1){
      doc.bg=restored.bg||{type:'blank'}; doc.objects=restored.objects||[];
      setDocSize(restored.w||900,restored.h||1165);
      if(doc.bg.type==='photo'&&doc.bg.key){ requestBg(doc.bg.key); }
      else if(doc.bg.type==='photo'){ doc.bg={type:'blank'}; }
      render();
      return;
    }
    // Legacy flattened note: load as one editable image object on white.
    var img=new Image();
    img.onload=function(){
      var W=900, H=Math.round(W*(img.height/img.width));
      setDocSize(W,H);
      var ob={t:'image',x:0,y:0,w:W,h:H,dataUrl:'data:image/jpeg;base64,'+INIT.jpegB64};
      ob._img=img;
      doc.objects=[ob];
      render();
    };
    img.src='data:image/jpeg;base64,'+INIT.jpegB64;
    return;
  }
  setDocSize(900,1165); render();
}
// Rehydrate image objects after undo/redo or restore (dataUrl kept on object).
function rehydrateImages(){
  for(var i=0;i<doc.objects.length;i++){
    (function(ob){
      if(ob.t==='image'&&!ob._img&&ob.dataUrl){
        var img=new Image(); img.onload=function(){ ob._img=img; render(); }; img.src=ob.dataUrl;
      }
    })(doc.objects[i]);
  }
}

/* ---------------- toolbar wiring ---------------- */
function setTool(t){
  state.tool=t;
  if(t!=='select'){ sel=-1; updateDeleteBtn(); }
  var ids=['select','pen','line','rect','ellipse','arrow','text','erase'];
  for(var i=0;i<ids.length;i++) document.getElementById('t-'+ids[i]).classList.toggle('active',ids[i]===t);
  render();
}
function setColor(c,el){
  state.color=c;
  var sw=document.querySelectorAll('.swatch');
  for(var i=0;i<sw.length;i++) sw[i].classList.remove('active');
  el.classList.add('active');
  if(sel>=0&&doc.objects[sel]){ snapshot(); doc.objects[sel].color=c; render(); }
}
function setWidth(w,id){
  state.width=w;
  ['w-s','w-m','w-l'].forEach(function(b){ document.getElementById(b).classList.toggle('active',b===id); });
  if(sel>=0&&doc.objects[sel]){ snapshot(); var ob=doc.objects[sel]; if(ob.t==='text') ob.size=textSizeForWidth(); else ob.width=w; render(); }
}
function updateDeleteBtn(){ document.getElementById('b-delete').style.display = sel>=0 ? 'inline-block':'none'; }

window.addEventListener('DOMContentLoaded',function(){
  cv=document.getElementById('cv'); ctx=cv.getContext('2d');
  stageEl=document.getElementById('stage'); textbox=document.getElementById('textbox'); bgmenu=document.getElementById('bgmenu');

  cv.addEventListener('pointerdown',onDown);
  window.addEventListener('pointermove',onMove,{passive:false});
  window.addEventListener('pointerup',onUp);
  window.addEventListener('resize',fitCanvas);

  ['select','pen','line','rect','ellipse','arrow','text','erase'].forEach(function(t){
    document.getElementById('t-'+t).addEventListener('click',function(){ setTool(t); });
  });
  document.getElementById('c0').addEventListener('click',function(){ setColor('#111111',this); });
  document.getElementById('c1').addEventListener('click',function(){ setColor('#dc2626',this); });
  document.getElementById('c2').addEventListener('click',function(){ setColor('#2563eb',this); });
  document.getElementById('c3').addEventListener('click',function(){ setColor('#16a34a',this); });
  document.getElementById('w-s').addEventListener('click',function(){ setWidth(2.5,'w-s'); });
  document.getElementById('w-m').addEventListener('click',function(){ setWidth(5,'w-m'); });
  document.getElementById('w-l').addEventListener('click',function(){ setWidth(9,'w-l'); });

  document.getElementById('b-undo').addEventListener('click',function(){
    if(!undoStack.length) return;
    redoStack.push(JSON.stringify({bg:doc.bg,objects:doc.objects}));
    restore(undoStack.pop()); rehydrateImages();
  });
  document.getElementById('b-redo').addEventListener('click',function(){
    if(!redoStack.length) return;
    undoStack.push(JSON.stringify({bg:doc.bg,objects:doc.objects}));
    restore(redoStack.pop()); rehydrateImages();
  });
  document.getElementById('b-delete').addEventListener('click',function(){
    if(sel<0) return; snapshot(); doc.objects.splice(sel,1); sel=-1; updateDeleteBtn(); render();
  });
  document.getElementById('b-bg').addEventListener('click',function(){
    bgmenu.style.display = bgmenu.style.display==='block'?'none':'block';
    bgmenu.style.left='12px'; bgmenu.style.top='10px';
  });
  document.getElementById('bg-blank').addEventListener('click',function(){ snapshot(); doc.bg={type:'blank'}; bgPhotoImg=null; hideBgMenu(); render(); });
  document.getElementById('bg-grid').addEventListener('click',function(){ snapshot(); doc.bg={type:'grid'}; bgPhotoImg=null; hideBgMenu(); render(); });
  document.getElementById('bg-photo').addEventListener('click',function(){ hideBgMenu(); RN.post('PICKPHOTO'); });
  document.getElementById('b-close').addEventListener('click',function(){ RN.post('CLOSE'); });
  document.getElementById('b-save').addEventListener('click',saveSketch);

  textbox.addEventListener('keydown',function(e){ if(e.key==='Enter'){ e.preventDefault(); commitText(); } });
  textbox.addEventListener('blur',function(){ if(textbox.style.display==='block') commitText(); });

  // Test/debug hooks (harmless in production)
  window.__sketch={ doc:function(){return doc;}, save:saveSketch, setTool:setTool,
    extract:extractSketchData, embed:embedSketchData, undoLen:function(){return undoStack.length;} };

  loadInit();
});
</script>
</body>
</html>

`;

// Fills SKETCH_HTML's __INIT_PAYLOAD__ slot: { jpegB64: null } for a fresh
// drawing, or the existing note's JPEG when editing one. The pad reads the
// FCGS1 object data embedded in the JPEG (fully re-editable sketch); a JPEG
// without it (legacy note) loads as one editable image object.
const buildSketchHtml = (baseB64) =>
  SKETCH_HTML.replace('__INIT_PAYLOAD__', JSON.stringify({ jpegB64: baseB64 || null }));

// Residential contract in-field signing surface: full legal name + signature pad.
// Posts 'CONTRACT_SIGN:' + JSON.stringify({ name, sig }) where sig is a PNG data URL.
const CONTRACT_SIGN_HTML = `
<!doctype html>
<html>
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1, maximum-scale=1, user-scalable=no" />
<title>Sign Contract</title>
<style>
  html,body { margin:0; padding:0; background:#f3f4f6; font-family:-apple-system,BlinkMacSystemFont,"Segoe UI",Roboto,Arial,sans-serif; }
  .wrap { padding:16px; }
  h2 { color:#1b5e20; margin:6px 0 2px; font-size:18px; }
  .sub { color:#555; font-size:13px; margin:0 0 12px; }
  label { display:block; font-weight:600; font-size:13px; margin:14px 0 4px; }
  input[type=text] { width:100%; box-sizing:border-box; padding:12px; font-size:16px; border:1px solid #ccc; border-radius:8px; }
  #pad { width:100%; height:200px; background:#fff; border:2px dashed #b0b0b0; border-radius:10px; touch-action:none; }
  .row { display:flex; gap:8px; margin-top:14px; }
  button { flex:1; padding:14px; font-size:16px; font-weight:700; border:0; border-radius:10px; }
  #clear { background:#eee; color:#333; flex:0 0 90px; }
  #cancel { background:#9ca3af; color:#fff; }
  #save { background:#1b5e20; color:#fff; }
  button:disabled { opacity:.5; }
</style>
</head>
<body>
  <div class="wrap">
    <h2>Sign Residential Contract</h2>
    <p class="sub">Customer signs below to accept the agreement and terms (incl. cancellation policy).</p>
    <label>Full legal name</label>
    <input id="name" type="text" placeholder="Type full legal name" autocomplete="name" />
    <label>Signature</label>
    <canvas id="pad"></canvas>
    <div class="row"><button id="clear">Clear</button></div>
    <div class="row">
      <button id="cancel">Cancel</button>
      <button id="save">Sign &amp; Submit</button>
    </div>
  </div>
  <script>
    var c=document.getElementById('pad'), ctx=c.getContext('2d'), drawing=false, last=null, dirty=false;
    function size(){ c.width=c.offsetWidth*2; c.height=c.offsetHeight*2; }
    size();
    function pt(e){ var r=c.getBoundingClientRect(); var t=e.touches?e.touches[0]:e; return {x:(t.clientX-r.left)*(c.width/r.width), y:(t.clientY-r.top)*(c.height/r.height)}; }
    function down(e){ e.preventDefault(); drawing=true; last=pt(e); }
    function move(e){ if(!drawing)return; e.preventDefault(); var p=pt(e); ctx.strokeStyle='#111'; ctx.lineWidth=3; ctx.lineCap='round'; ctx.lineJoin='round'; ctx.beginPath(); ctx.moveTo(last.x,last.y); ctx.lineTo(p.x,p.y); ctx.stroke(); last=p; dirty=true; }
    function up(e){ drawing=false; }
    c.addEventListener('mousedown',down); c.addEventListener('mousemove',move); window.addEventListener('mouseup',up);
    c.addEventListener('touchstart',down,{passive:false}); c.addEventListener('touchmove',move,{passive:false}); c.addEventListener('touchend',up);
    document.getElementById('clear').addEventListener('click',function(){ ctx.clearRect(0,0,c.width,c.height); dirty=false; });
    document.getElementById('cancel').addEventListener('click',function(){ window.ReactNativeWebView && window.ReactNativeWebView.postMessage('CLOSE'); });
    document.getElementById('save').addEventListener('click',function(){
      var name=(document.getElementById('name').value||'').trim();
      if(!name){ alert('Please enter the full legal name.'); return; }
      if(!dirty){ alert('Please sign in the box.'); return; }
      var sig=c.toDataURL('image/png');
      window.ReactNativeWebView && window.ReactNativeWebView.postMessage('CONTRACT_SIGN:'+JSON.stringify({name:name, sig:sig}));
    });
  </script>
</body>
</html>
`;

export default function ViewWorkOrder() {
  const params = useLocalSearchParams();
  const navigation = useNavigation();

  const workOrderId = params?.id
    ? Array.isArray(params.id)
      ? params.id[0]
      : params.id
    : null;

  const [workOrder, setWorkOrder] = useState(null);

  // Notes
  const [notes, setNotes] = useState([]);

  // Notes modal
  const [showAddNoteModal, setShowAddNoteModal] = useState(false);
  const [newNoteText, setNewNoteText] = useState('');

  // Attachments modal
  const [viewAttachmentsVisible, setViewAttachmentsVisible] = useState(false);

  // Draw Notes (web sketch -> JPEG)
  const [sketchVisible, setSketchVisible] = useState(false);
  // Editing an uploaded drawn note: its JPEG (base layer) + the key to replace.
  // Key lives in a ref so onSketchMessage never sees a stale value.
  const [sketchBaseB64, setSketchBaseB64] = useState(null);
  const [sketchSession, setSketchSession] = useState(0);
  const editingDrawKeyRef = useRef(null);
  const sketchWebRef = useRef(null);
  // Background-photo picker for the sketch pad (trace over a site photo)
  const [sketchPhotoPickerVisible, setSketchPhotoPickerVisible] = useState(false);
  // Logged-in role (saved by LoginScreen); gates the drawn-note edit window.
  // Unknown role is treated as tech, the restrictive default.
  const [userRole, setUserRole] = useState(null);
  useEffect(() => {
    AsyncStorage.getItem('role')
      .then((r) => setUserRole(r || 'tech'))
      .catch(() => setUserRole('tech'));
  }, []);

  // Annotate & Sign existing WO PDF
  const [annotateVisible, setAnnotateVisible] = useState(false);
  // Annotator save/upload UX. The annotator previously showed nothing between the
  // Save tap and an alert, and closed itself before reporting failure — so a failed
  // save was indistinguishable from a glitch.
  const [annotSaving, setAnnotSaving] = useState(false);   // false | progress string
  const [annotError, setAnnotError] = useState(null);
  const [pendingEntryId, setPendingEntryId] = useState(null);
  const chunkBufRef = useRef(null);
  const saveWatchdogRef = useRef(null);

  // Offline PDF libraries, injected into both WebView HTMLs at open time.
  const [pdfLibsHtml, setPdfLibsHtml] = useState({ annotator: null, viewer: null });
  const [pdfLibsError, setPdfLibsError] = useState(null);
  const [pdfBase64, setPdfBase64] = useState(null);
  const annotatorRef = useRef(null);

  // Residential contract in-field signing
  const [contractSignVisible, setContractSignVisible] = useState(false);
  const [contractSigning, setContractSigning] = useState(false);

  // Status modal / saving
  const [showStatusModal, setShowStatusModal] = useState(false);
  const [pendingStatus, setPendingStatus] = useState('');
  const [isStatusSaving, setIsStatusSaving] = useState(false);

  // Photo viewer (for PHOTO/DRAW images)
  const [photoViewerVisible, setPhotoViewerVisible] = useState(false);
  const [viewerIndex, setViewerIndex] = useState(0);
  const [returnToAttachments, setReturnToAttachments] = useState(false);

  // Lightbox for PDFs (WO/EST/PO or Attachments)
  const [docModalVisible, setDocModalVisible] = useState(false);
  const [docGroup, setDocGroup] = useState(null); // 'WO' | 'EST' | 'PO' | 'ATTACH'
  const [docIndex, setDocIndex] = useState(0);
  const [docItems, setDocItems] = useState([]); // [{title, url}]
  const [docB64, setDocB64] = useState(null);
  const [docHeight, setDocHeight] = useState(Math.max(600, screenHeight * 0.85));
  const [docError, setDocError] = useState(null);
  const [docLoading, setDocLoading] = useState(false);

  // Camera upload state
  const [isCameraUploading, setIsCameraUploading] = useState(false);
  const [showMultiCamera, setShowMultiCamera] = useState(false);

  // Close camera modal if workOrderId changes (prevents uploading to wrong WO)
  useEffect(() => {
    setShowMultiCamera(false);
  }, [workOrderId]);

  // Session tracking for status reminder
  const [hasAddedContentThisSession, setHasAddedContentThisSession] = useState(false);
  const [hasUpdatedStatusThisSession, setHasUpdatedStatusThisSession] = useState(false);

  // Ref to store pending navigation action when intercepted by beforeRemove
  const pendingNavAction = useRef(null);

  // -------- helpers for contact actions & address --------
  const normPhone = (p) => String(p || '').replace(/[^\d+]/g, '');

  const callNumber = (p) => {
    const n = normPhone(p);
    if (!n) return;
    Linking.openURL(`tel:${n}`).catch(() => Alert.alert('Error', 'Unable to open Phone app.'));
  };

  const emailTo = (e) => {
    const addr = String(e || '').trim();
    if (!addr) return;
    Linking.openURL(`mailto:${addr}`).catch(() => Alert.alert('Error', 'Unable to open Mail app.'));
  };

  const openMap = (loc) => {
    const q = encodeURIComponent(loc || '');
    if (!q) return;

    const googleAppUrl = Platform.select({
      ios: `comgooglemaps://?q=${q}`,
      android: `geo:0,0?q=${q}`,
      default: `https://www.google.com/maps/search/?api=1&query=${q}`,
    });

    const googleWebUrl = `https://www.google.com/maps/search/?api=1&query=${q}`;

    Linking.canOpenURL(googleAppUrl)
      .then((supported) => (supported ? Linking.openURL(googleAppUrl) : Linking.openURL(googleWebUrl)))
      .catch(() => Alert.alert('Error', 'Unable to open Google Maps.'));
  };
  // -------------------------------------------------------

  // Utility to normalize list/CSV fields into URLs
  const toUrlArray = (val) => {
    if (!val) return [];
    if (Array.isArray(val)) return val.filter(Boolean).map(fileUrl);
    if (typeof val === 'string') {
      return val
        .split(',')
        .map((s) => s.trim())
        .filter(Boolean)
        .map(fileUrl);
    }
    return [];
  };

  // ✅ Visit date + ID used for filename builders
  const getVisitDateForFilename = useCallback(() => {
    const raw = workOrder?.scheduledDate || null;
    if (raw && moment(raw).isValid()) return moment(raw).toDate();
    return new Date();
  }, [workOrder?.scheduledDate]);

  const getIdForFilename = useCallback(() => {
    const wo = String(workOrder?.workOrderNumber || '').trim();
    const po = String(workOrder?.poNumber || '').trim();
    if (wo) return safeSlug(wo);
    if (po) return safeSlug(po);
    return safeSlug(workOrderId);
  }, [workOrder?.workOrderNumber, workOrder?.poNumber, workOrderId]);

  // Fetch work order
  const fetchWorkOrder = useCallback(async () => {
    if (!workOrderId) return;

    try {
      const { data } = await api.get(`/work-orders/${workOrderId}`, { headers: authHeaders() });
      setWorkOrder(data);

      // Notes (supports array or legacy TEXT)
      const parsed = parseNotesArrayOrText(data?.notes);
      setNotes(sortNotesDesc(parsed));
    } catch (err) {
      Alert.alert('Error', err?.response?.data?.error || 'Failed to load work order.');
    }
  }, [workOrderId]);

  useEffect(() => {
    fetchWorkOrder();
  }, [fetchWorkOrder]);

  // Intercept ALL navigation away (back button, navbar taps, etc.)
  useEffect(() => {
    const unsubscribe = navigation.addListener('beforeRemove', (e) => {
      // No unsaved content or status already updated — allow navigation
      if (!hasAddedContentThisSession || hasUpdatedStatusThisSession) return;

      // Prevent the default navigation
      e.preventDefault();

      // Store the action so we can dispatch it later
      pendingNavAction.current = e.data.action;

      Alert.alert(
        'Update Status?',
        "You added notes or photos but haven't updated the work order status. Would you like to update it before leaving?",
        [
          {
            text: 'Update Status',
            onPress: () => openStatusModal(),
          },
          {
            text: 'Go Back Anyway',
            style: 'destructive',
            onPress: () => {
              pendingNavAction.current = null;
              navigation.dispatch(e.data.action);
            },
          },
          {
            text: 'Cancel',
            style: 'cancel',
            onPress: () => {
              pendingNavAction.current = null;
            },
          },
        ],
        { cancelable: true }
      );
    });

    return unsubscribe;
  }, [navigation, hasAddedContentThisSession, hasUpdatedStatusThisSession]);

  // Work Order main PDF
  const woPdfUrl = workOrder?.pdfPath ? fileUrl(workOrder.pdfPath) : null;

  // Estimates
  const estimateUrls = useMemo(
    () => [
      ...toUrlArray(workOrder?.estimatePdfPaths),
      ...toUrlArray(workOrder?.estimatePaths),
      ...toUrlArray(workOrder?.estimatesPdf),
      ...toUrlArray(workOrder?.estimatePdfPath),
    ],
    [
      workOrder?.estimatePdfPaths,
      workOrder?.estimatePaths,
      workOrder?.estimatesPdf,
      workOrder?.estimatePdfPath,
    ]
  );

  // Purchase Orders
  const poUrls = useMemo(
    () => [
      ...toUrlArray(workOrder?.poPdfPaths),
      ...toUrlArray(workOrder?.poPaths),
      ...toUrlArray(workOrder?.poPdfPath),
    ],
    [workOrder?.poPdfPaths, workOrder?.poPaths, workOrder?.poPdfPath]
  );

  // ✅ Component-scope attachment lists derived from workOrder.photoPath (no duplicate state)
  const attachmentKeys = useMemo(() => {
    const raw = workOrder?.photoPath || '';
    return raw
      .split(',')
      .map((s) => s.trim())
      .filter(Boolean);
  }, [workOrder?.photoPath]);

  const attachmentItems = useMemo(
    () =>
      attachmentKeys.map((k) => ({
        key: k,
        url: fileUrl(k),
        kind: detectKindFromKeyOrUrl(k), // 'pdf' | 'draw' | 'photo' | 'image'
      })),
    [attachmentKeys]
  );

  const imageItems = useMemo(
    () => attachmentItems.filter((a) => a.kind !== 'pdf'),
    [attachmentItems]
  );

  // Lightbox loader
  const loadDocIntoModal = useCallback(async (url) => {
    if (!url) {
      setDocError('Missing file URL');
      return;
    }

    try {
      setDocLoading(true);
      setDocError(null);
      setDocB64(null);

      const target = FileSystem.cacheDirectory + `doc_${Date.now()}.pdf`;
      await FileSystem.downloadAsync(url, target);

      const b64 = await FileSystem.readAsStringAsync(target, {
        encoding: FileSystem.EncodingType.Base64,
      });

      setDocB64(b64);
    } catch (e) {
      setDocError(e?.message || 'Failed to load document.');
    } finally {
      setDocLoading(false);
    }
  }, []);

  const openDocGroup = (group, startIndex = 0) => {
    let items = [];

    if (group === 'WO') {
      if (!woPdfUrl) {
        Alert.alert('No PDF', 'This work order does not have a PDF attached.');
        return;
      }
      items = [{ title: `Work Order ${workOrder?.workOrderNumber || workOrderId}`, url: woPdfUrl }];
    } else if (group === 'EST') {
      if (!estimateUrls.length) {
        Alert.alert('No Estimates', 'No Estimate PDFs found for this job.');
        return;
      }
      items = estimateUrls.map((u, i) => ({ title: `Estimate ${i + 1}`, url: u }));
    } else if (group === 'PO') {
      if (!poUrls.length) {
        Alert.alert('No POs', 'No PO PDFs found for this job.');
        return;
      }
      items = poUrls.map((u, i) => ({ title: `PO ${i + 1}`, url: u }));
    }

    setDocGroup(group);
    setDocItems(items);

    const safeIdx = Math.min(Math.max(0, startIndex), Math.max(0, items.length - 1));
    setDocIndex(safeIdx);

    setDocModalVisible(true);
    loadDocIntoModal(items[safeIdx].url);
  };

  const nextDoc = () => {
    if (!docItems.length) return;
    const ni = (docIndex + 1) % docItems.length;
    setDocIndex(ni);
    loadDocIntoModal(docItems[ni].url);
  };

  const prevDoc = () => {
    if (!docItems.length) return;
    const pi = (docIndex - 1 + docItems.length) % docItems.length;
    setDocIndex(pi);
    loadDocIntoModal(docItems[pi].url);
  };

  // Add Note
  const addNote = async () => {
    const text = newNoteText.trim();
    if (!text) return;

    try {
      await api.put(
        `/work-orders/${workOrderId}/notes`,
        { notes: text, append: true },
        { headers: { 'Content-Type': 'application/json', ...authHeaders() } }
      );
    } catch (err1) {
      try {
        await api.put(
          `/work-orders/${workOrderId}/notes`,
          { text, append: true },
          { headers: { 'Content-Type': 'application/json', ...authHeaders() } }
        );
      } catch (err2) {
        Alert.alert(
          'Error',
          err2?.response?.data?.error ||
            err1?.response?.data?.error ||
            err2?.message ||
            err1?.message ||
            'Failed to add note.'
        );
        return;
      }
    }

    setNewNoteText('');
    setShowAddNoteModal(false);
    await fetchWorkOrder();
    setHasAddedContentThisSession(true);
  };

  // Keep uploads smaller
  const processImageForUpload = async (uri) => {
    try {
      const manip = await ImageManipulator.manipulateAsync(
        uri,
        [{ resize: { width: 1600 } }],
        { compress: 0.7, format: ImageManipulator.SaveFormat.JPEG }
      );
      return manip.uri;
    } catch {
      return uri;
    }
  };

  /**
   * ✅ Correct delete (index MUST match backend photoPath order)
   */
  // Edit an uploaded drawn note: download it, reopen the sketch pad with it as
  // the base layer. On save the new version uploads FIRST, then the old
  // attachment is removed — a failed upload never loses the original.
  const startEditDrawNote = async (item) => {
    if (!canEditDrawNote(item.key, userRole)) {
      Alert.alert('Editing locked', 'Drawn notes can only be edited within 24 hours of upload.');
      return;
    }
    try {
      const target = FileSystem.cacheDirectory + `drawedit_${Date.now()}.jpg`;
      await FileSystem.downloadAsync(item.url, target);
      const b64 = await FileSystem.readAsStringAsync(target, {
        encoding: FileSystem.EncodingType.Base64,
      });
      editingDrawKeyRef.current = item.key;
      setSketchBaseB64(b64);
      setSketchSession((s) => s + 1);
      setViewAttachmentsVisible(false);
      setSketchVisible(true);
    } catch (e) {
      Alert.alert('Error', e?.message || 'Could not load the drawing for editing.');
    }
  };

  // User picked a WO photo as the sketch background: download, inject.
  const onSketchPickPhoto = async (item) => {
    setSketchPhotoPickerVisible(false);
    try {
      const target = FileSystem.cacheDirectory + `sketchbg_${Date.now()}`;
      const dl = await FileSystem.downloadAsync(item.url, target);
      const b64bg = await FileSystem.readAsStringAsync(dl.uri, {
        encoding: FileSystem.EncodingType.Base64,
      });
      const mime = /\.png(\?|$)/i.test(item.key) ? 'image/png' : 'image/jpeg';
      sketchWebRef.current?.injectJavaScript(
        `window.__setBgPhoto(${JSON.stringify('data:' + mime + ';base64,' + b64bg)}, ${JSON.stringify(item.key)}); true;`
      );
    } catch (e) {
      Alert.alert('Error', e?.message || 'Could not load that photo.');
    }
  };

  const handleDeleteAttachment = (attachmentIndex) => {
    if (attachmentIndex < 0 || attachmentIndex >= attachmentKeys.length) return;
    const key = attachmentKeys[attachmentIndex];

    Alert.alert('Delete Attachment?', 'This will permanently remove it.', [
      { text: 'Cancel', style: 'cancel' },
      {
        text: 'Delete',
        style: 'destructive',
        onPress: async () => {
          try {
            await api.delete(`/work-orders/${workOrderId}/attachments`, {
              data: { key },
              headers: { 'Content-Type': 'application/json', ...authHeaders() },
            });
            await fetchWorkOrder();
          } catch (err) {
            Alert.alert('Error', err?.response?.data?.error || err?.message || 'Delete failed.');
          }
        },
      },
    ]);
  };

  /**
   * Upload ONE camera photo immediately
   */
  const uploadCameraPhotoNow = async (uri) => {
    if (!workOrderId) return;

    const form = new FormData();
    const processedUri = await processImageForUpload(uri);

    const name = buildAttachmentName({
      workOrderNumberOrId: getIdForFilename(),
      type: 'PHOTO',
      dateObj: getVisitDateForFilename(),
      ext: 'jpg',
    });

    form.append('photoFile', {
      uri: processedUri,
      name,
      type: 'image/jpeg',
    });

    await api.put(`/work-orders/${workOrderId}/edit`, form, {
      headers: {
        'Content-Type': 'multipart/form-data',
        ...authHeaders(),
      },
    });
  };

  /**
   * Handle multi-photo upload from MultiPhotoCamera component
   */
  const handleMultiPhotoUpload = async (photos) => {
    if (!workOrderId || !photos?.length) return;

    // Capture the work order ID at upload time to prevent stale references
    const woId = workOrderId;

    setIsCameraUploading(true);

    try {
      for (let i = 0; i < photos.length; i++) {
        const photo = photos[i];
        const form = new FormData();
        const processedUri = await processImageForUpload(photo.uri);

        // Use buildAttachmentName for unique filenames per work order
        // (prevents filename collisions when uploading to multiple WOs same day)
        const name = buildAttachmentName({
          workOrderNumberOrId: getIdForFilename(),
          type: 'PHOTO',
          dateObj: getVisitDateForFilename(),
          ext: 'jpg',
        });

        form.append('photoFile', {
          uri: processedUri,
          name,
          type: 'image/jpeg',
        });

        console.log('[Photo] Uploading to WO ID:', woId, 'filename:', name);
        await api.put(`/work-orders/${woId}/edit`, form, {
          headers: {
            'Content-Type': 'multipart/form-data',
            ...authHeaders(),
          },
        });
      }

      await fetchWorkOrder();
      setHasAddedContentThisSession(true);
      Alert.alert('Success', `${photos.length} photo${photos.length !== 1 ? 's' : ''} uploaded successfully!`);
    } catch (err) {
      const msg = err?.response?.data?.error || err?.message || 'Failed to upload photos.';
      Alert.alert('Upload Error', msg);
      throw err; // Re-throw so MultiPhotoCamera knows upload failed
    } finally {
      setIsCameraUploading(false);
    }
  };

  /**
   * CAMERA FLOW (multi-shot) - Legacy, kept for fallback
   * Keeps reopening camera until Cancel is pressed
   */
  const openCamera = async () => {
    if (!workOrderId) return;

    const { status } = await ImagePicker.requestCameraPermissionsAsync();
    if (status !== 'granted') {
      return Alert.alert('Permission required', 'Need camera access.');
    }

    let keepCapturing = true;

    while (keepCapturing) {
      const result = await ImagePicker.launchCameraAsync({
        quality: 1,
        allowsEditing: false,
      });

      if (result.canceled || !result.assets?.length) {
        keepCapturing = false;
        break;
      }

      const asset = result.assets[0];
      if (!asset?.uri) continue;

      setIsCameraUploading(true);
      try {
        await uploadCameraPhotoNow(asset.uri);
        await fetchWorkOrder();
        setHasAddedContentThisSession(true);
      } catch (err) {
        const msg = err?.response?.data?.error || err?.message || 'Failed to upload photo.';
        await new Promise((resolve) => {
          Alert.alert('Upload Error', msg, [
            {
              text: 'Stop',
              style: 'destructive',
              onPress: () => {
                keepCapturing = false;
                resolve();
              },
            },
            { text: 'Continue', onPress: () => resolve() },
          ]);
        });
      } finally {
        setIsCameraUploading(false);
      }
    }
  };

  /**
   * Upload photos from library (multi-select)
   */
  const uploadPhotos = async () => {
    const { status } = await ImagePicker.requestMediaLibraryPermissionsAsync();
    if (status !== 'granted') {
      return Alert.alert('Permission required', 'Need photo library access.');
    }

    const result = await ImagePicker.launchImageLibraryAsync({
      mediaTypes: ImagePicker.MediaTypeOptions.Images,
      allowsMultipleSelection: true,
      quality: 1,
    });

    if (result.canceled || !result.assets?.length) return;

    const form = new FormData();

    for (let i = 0; i < result.assets.length; i++) {
      const processedUri = await processImageForUpload(result.assets[i].uri);

      const name = buildAttachmentName({
        workOrderNumberOrId: getIdForFilename(),
        type: 'PHOTO',
        dateObj: getVisitDateForFilename(),
        ext: 'jpg',
      });

      form.append('photoFile', {
        uri: processedUri,
        name,
        type: 'image/jpeg',
      });
    }

    try {
      await api.put(`/work-orders/${workOrderId}/edit`, form, {
        headers: {
          'Content-Type': 'multipart/form-data',
          ...authHeaders(),
        },
      });

      await fetchWorkOrder();
      setHasAddedContentThisSession(true);
      Alert.alert('Success', 'Photos uploaded!');
    } catch (err) {
      Alert.alert('Upload Error', err?.response?.data?.error || err?.message || 'Upload failed.');
    }
  };

  /**
   * Share currently viewed image (viewerIndex)
   */
  const handleShare = async () => {
    if (!imageItems.length) return;
    const safeIndex = Math.min(Math.max(0, viewerIndex), Math.max(0, imageItems.length - 1));
    const url = imageItems[safeIndex]?.url;
    if (!url) return;

    try {
      await Share.share({ url, message: url });
    } catch {}
  };

  const closePhotoViewer = () => {
    setPhotoViewerVisible(false);
    if (returnToAttachments) setViewAttachmentsVisible(true);
    setReturnToAttachments(false);
  };

  /**
   * Annotate & Sign (existing WO PDF)
   */
  const pdfURL = workOrder?.pdfPath ? fileUrl(workOrder.pdfPath) : null;

  const clearSaveWatchdog = () => {
    if (saveWatchdogRef.current) { clearTimeout(saveWatchdogRef.current); saveWatchdogRef.current = null; }
  };

  // If the WebView goes silent mid-save there is no other signal, so time it out
  // loudly rather than leaving the tech looking at a stalled screen.
  const armSaveWatchdog = (reason) => {
    clearSaveWatchdog();
    saveWatchdogRef.current = setTimeout(() => {
      chunkBufRef.current = null;
      setAnnotSaving(false);
      setAnnotError(`${reason} Nothing was lost — your marks are still on screen. Tap Save & Upload to try again.`);
    }, 45000);
  };

  useEffect(() => clearSaveWatchdog, []);

  // Re-enable the in-WebView Save button whenever an attempt ends in a visible error.
  // Centralised rather than repeated at each failure site so no future failure path
  // can leave the button stuck disabled.
  useEffect(() => {
    if (annotError) {
      annotatorRef.current?.injectJavaScript('window.__resetSave && window.__resetSave(); true;');
    }
  }, [annotError]);

  // Build both WebView documents with the bundled libraries inlined. Runs once per
  // mount, lazily — no network, so this works in airplane mode.
  const ensurePdfLibs = async () => {
    if (pdfLibsHtml.annotator && pdfLibsHtml.viewer) return pdfLibsHtml;
    const sources = await loadPdfSources();
    // NOTE: the replacement MUST be a function. String.replace() interprets $&, $`
    // and $' inside a string replacement, and pdf-lib.min.js genuinely contains a
    // "$&" — a plain string replacement silently corrupts the library.
    const built = {
      annotator: ANNOTATOR_HTML.replace('<!--PDF_LIBS-->', () => buildPdfScriptBlock(sources, { withPdfLib: true })),
      viewer: PDF_VIEWER_HTML.replace('<!--PDF_LIBS-->', () => buildPdfScriptBlock(sources, { withPdfLib: false })),
    };
    setPdfLibsHtml(built);
    return built;
  };

  useEffect(() => {
    let alive = true;
    ensurePdfLibs().catch((e) => { if (alive) setPdfLibsError(e?.message || String(e)); });
    return () => { alive = false; };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  const openAnnotator = async () => {
    if (!pdfURL) return Alert.alert('No PDF', 'This work order does not have a PDF attached.');
    try {
      // Libraries are bundled, so this resolves offline. Do it before showing the
      // modal so a library problem is reported up front, not as a blank editor.
      await ensurePdfLibs();
    } catch (e) {
      return Alert.alert('Signing unavailable', `The bundled PDF tools failed to load: ${e?.message || e}`);
    }
    try {
      // The work-order PDF itself still needs the network the first time; cache is
      // the right place for it (re-downloadable), unlike the signed output.
      const tmp = FileSystem.cacheDirectory + `wo_${workOrderId}.pdf`;
      await FileSystem.downloadAsync(pdfURL, tmp);

      const b64 = await FileSystem.readAsStringAsync(tmp, {
        encoding: FileSystem.EncodingType.Base64,
      });

      setPdfBase64(b64);
      setAnnotError(null);
      setAnnotSaving(false);
      setPendingEntryId(null);
      chunkBufRef.current = null;
      setAnnotateVisible(true);
    } catch {
      setAnnotateVisible(false);
      Alert.alert('Error', 'Failed to load PDF for annotation.');
    }
  };

  // Assemble the signed PDF from the WebView, then hand it to the persistent queue.
  //
  // Every outcome here is either success, a visible queue entry, or a visible error.
  // There is no path where Save completes and nothing happens — that silence is what
  // lost a customer sign-off.
  const onAnnotatorMessage = async (ev) => {
    const msg = ev?.nativeEvent?.data || '';
    if (typeof msg !== 'string') return;

    if (msg.startsWith('ERROR:')) {
      clearSaveWatchdog();
      setAnnotSaving(false);
      setAnnotError(msg.slice(6));
      return;
    }

    if (msg === 'CLOSE') {
      setAnnotateVisible(false);
      return;
    }

    // Save tapped — show progress immediately and arm the watchdog so a WebView that
    // goes quiet surfaces as an error rather than a frozen screen.
    if (msg === 'SAVE_START') {
      setAnnotError(null);
      setAnnotSaving('Preparing signed PDF…');
      armSaveWatchdog('The signing view stopped responding before the document was produced.');
      return;
    }

    // Bytes are ready; pull them chunk by chunk.
    if (msg.startsWith('SIGNED_READY:')) {
      let info;
      try { info = JSON.parse(msg.slice('SIGNED_READY:'.length)); }
      catch { info = null; }
      if (!info?.chunks) {
        clearSaveWatchdog();
        setAnnotSaving(false);
        setAnnotError('Could not read the signed document from the signing view.');
        return;
      }
      chunkBufRef.current = { parts: new Array(info.chunks), total: info.chunks, length: info.length, got: 0 };
      setAnnotSaving(`Transferring signed PDF… 0/${info.chunks}`);
      armSaveWatchdog('The signed document transfer stalled.');
      annotatorRef.current?.injectJavaScript('window.__sendChunk(0); true;');
      return;
    }

    if (msg.startsWith('SIGNED_CHUNK:')) {
      const rest = msg.slice('SIGNED_CHUNK:'.length);
      const sep = rest.indexOf(':');
      const idx = Number(rest.slice(0, sep));
      const data = rest.slice(sep + 1);
      const buf = chunkBufRef.current;
      if (!buf || !Number.isFinite(idx)) return;

      if (buf.parts[idx] == null) { buf.parts[idx] = data; buf.got += 1; }
      setAnnotSaving(`Transferring signed PDF… ${buf.got}/${buf.total}`);

      if (buf.got < buf.total) {
        armSaveWatchdog('The signed document transfer stalled.');
        annotatorRef.current?.injectJavaScript(`window.__sendChunk(${idx + 1}); true;`);
        return;
      }

      // Complete — verify before trusting it.
      clearSaveWatchdog();
      const b64 = buf.parts.join('');
      chunkBufRef.current = null;
      if (buf.length && b64.length !== buf.length) {
        setAnnotSaving(false);
        setAnnotError(`The signed document arrived incomplete (${b64.length} of ${buf.length} bytes). Nothing was discarded — tap Save & Upload to try again.`);
        return;
      }
      await queueAndUploadSigned(b64);
    }
  };

  // Persist first, upload second. The manifest entry exists before the network is
  // touched, so a failed upload leaves a recoverable, visible document behind.
  const queueAndUploadSigned = async (b64) => {
    setAnnotSaving('Saving to device…');
    let entry;
    try {
      entry = await enqueueSignedDocument({ base64: b64, woId: workOrderId, kind: KIND.SIGNED_PDF });
    } catch (e) {
      setAnnotSaving(false);
      setAnnotError(`Could not save the signed document to this device: ${e?.message || e}`);
      return;
    }

    setAnnotSaving('Uploading…');
    const res = await attemptEntry(entry.id);
    setAnnotSaving(false);

    if (res.ok) {
      setAnnotError(null);
      setAnnotateVisible(false);          // closes ONLY on success
      await fetchWorkOrder();
      Alert.alert('Success', 'Signed PDF uploaded.');
      return;
    }

    // Failure keeps the modal open with the signature still on screen.
    setAnnotError(
      `Saved on device — will retry automatically.\n\nThe upload did not go through (${res.error}). ` +
      `This document is queued and visible under "waiting to upload"; it will send itself when there is a connection. ` +
      `You can also tap Retry now.`
    );
    setPendingEntryId(entry.id);
  };

  const retryQueuedSigned = async () => {
    if (!pendingEntryId) return;
    setAnnotSaving('Uploading…');
    const res = await attemptEntry(pendingEntryId);
    setAnnotSaving(false);
    if (res.ok) {
      setPendingEntryId(null);
      setAnnotError(null);
      setAnnotateVisible(false);
      await fetchWorkOrder();
      Alert.alert('Success', 'Signed PDF uploaded.');
    } else {
      setAnnotError(`Still not uploaded (${res.error}). It stays saved on this device and will keep retrying automatically.`);
    }
  };

  /**
   * Residential contract in-field signing (from CONTRACT_SIGN_HTML)
   */
  const onContractSignMessage = async (ev) => {
    const msg = ev?.nativeEvent?.data || '';
    if (typeof msg !== 'string') return;
    if (msg === 'CLOSE') { setContractSignVisible(false); return; }
    if (msg.startsWith('CONTRACT_SIGN:')) {
      let payload;
      try { payload = JSON.parse(msg.slice('CONTRACT_SIGN:'.length)); }
      catch { Alert.alert('Error', 'Could not read the signature.'); return; }
      const signerName = (payload?.name || '').trim();
      const signatureData = payload?.sig || '';
      if (!signerName || !signatureData) { Alert.alert('Missing info', 'Name and signature are required.'); return; }
      setContractSigning(true);
      try {
        // Same failsafe as the annotator: record the signature in the persistent
        // queue BEFORE the network call, so a failed submit leaves a visible,
        // retryable entry instead of an alert and nothing else. There is no PDF
        // file here — the payload is the signer name + signature image — so the
        // entry carries it in meta and no file is written.
        const entry = await enqueueSignedDocument({
          base64: null,
          woId: workOrderId,
          kind: KIND.CONTRACT_SIGNED,
          meta: { signerName, signatureData },
        });
        const res = await attemptEntry(entry.id);
        if (res.ok) {
          setContractSignVisible(false);
          await fetchWorkOrder();
          Alert.alert('Signed', 'The residential contract has been signed.');
        } else {
          Alert.alert(
            'Saved on device — will retry automatically',
            `The signature is stored on this device and queued (${res.error}). ` +
            `It will send itself when there is a connection, and it is listed under "waiting to upload".`
          );
        }
      } catch (e) {
        Alert.alert('Error', e?.response?.data?.error || e?.message || 'Failed to sign contract.');
      } finally {
        setContractSigning(false);
      }
    }
  };

  /**
   * Draw Note upload (from SKETCH_HTML)
   * ✅ ALWAYS saved as DRAW
   */
  const onSketchMessage = async (ev) => {
    const msg = ev?.nativeEvent?.data || '';
    if (typeof msg !== 'string') return;

    if (msg.startsWith('ERROR:')) {
      Alert.alert('Draw Notes Error', msg.slice(6));
      return;
    }

    if (msg === 'CLOSE') {
      setSketchVisible(false);
      editingDrawKeyRef.current = null;
      setSketchBaseB64(null);
      return;
    }

    // Pad asks to trace over one of this WO's photos
    if (msg === 'PICKPHOTO') {
      setSketchPhotoPickerVisible(true);
      return;
    }

    // Reopened photo-bg sketch asks for its background by attachment key
    if (msg.startsWith('NEEDBG:')) {
      const bgKey = msg.slice(7);
      try {
        const target = FileSystem.cacheDirectory + `sketchbg_${Date.now()}`;
        const dl = await FileSystem.downloadAsync(fileUrl(bgKey), target);
        const b64bg = await FileSystem.readAsStringAsync(dl.uri, {
          encoding: FileSystem.EncodingType.Base64,
        });
        const mime = /\.png(\?|$)/i.test(bgKey) ? 'image/png' : 'image/jpeg';
        sketchWebRef.current?.injectJavaScript(
          `window.__provideBg(${JSON.stringify('data:' + mime + ';base64,' + b64bg)}); true;`
        );
      } catch (e) {
        sketchWebRef.current?.injectJavaScript('window.__bgMissing(); true;');
      }
      return;
    }

    if (msg.startsWith('IMAGE:')) {
      const b64 = msg.slice(6);
      try {
        const jpgPath = FileSystem.cacheDirectory + `drawing_${Date.now()}.jpg`;

        await FileSystem.writeAsStringAsync(jpgPath, b64, {
          encoding: FileSystem.EncodingType.Base64,
        });

        // Upload the pad's JPEG untouched: re-encoding would strip the FCGS1
        // sketch data embedded in it, and the pad already exports at a sane
        // size (~900px wide, quality 0.92).
        const form = new FormData();
        form.append('photoFile', {
          uri: jpgPath,
          name: buildAttachmentName({
            workOrderNumberOrId: getIdForFilename(),
            type: 'DRAW',
            dateObj: getVisitDateForFilename(),
            ext: 'jpg',
          }),
          type: 'image/jpeg',
        });

        await api.put(`/work-orders/${workOrderId}/edit`, form, {
          headers: {
            'Content-Type': 'multipart/form-data',
            ...authHeaders(),
          },
        });

        // Editing an existing drawn note: the new version is uploaded, so the
        // old attachment can go. A failed delete just leaves both versions.
        const replacedKey = editingDrawKeyRef.current;
        if (replacedKey) {
          try {
            await api.delete(`/work-orders/${workOrderId}/attachments`, {
              data: { key: replacedKey },
              headers: { 'Content-Type': 'application/json', ...authHeaders() },
            });
          } catch (delErr) {
            console.warn('[draw edit] old version delete failed:', delErr?.message);
          }
          editingDrawKeyRef.current = null;
        }
        setSketchBaseB64(null);

        setSketchVisible(false);
        await fetchWorkOrder();
        setHasAddedContentThisSession(true);
        Alert.alert(
          replacedKey ? 'Updated' : 'Uploaded',
          replacedKey ? 'Drawing note updated.' : 'Drawing note uploaded.'
        );
      } catch (e) {
        Alert.alert('Upload Error', e?.message || 'Failed to upload drawing note.');
      }
    }
  };

  // ----- status update -----
  const openStatusModal = () => {
    setPendingStatus(workOrder?.status || STATUS_OPTIONS[0]);
    setShowStatusModal(true);
  };

  const applyStatus = async () => {
    const next = pendingStatus || STATUS_OPTIONS[0];
    const prev = workOrder?.status;

    setWorkOrder((w) => (w ? { ...w, status: next } : w));
    setShowStatusModal(false);
    setIsStatusSaving(true);

    try {
      const form = new FormData();
      form.append('status', next);

      await api.put(`/work-orders/${workOrderId}/edit`, form, {
        headers: authHeaders(),
      });

      await fetchWorkOrder();
      setHasUpdatedStatusThisSession(true);

      // If status was updated from the navigation prompt, complete the pending navigation
      if (pendingNavAction.current) {
        const action = pendingNavAction.current;
        pendingNavAction.current = null;
        navigation.dispatch(action);
      }
    } catch (e) {
      setWorkOrder((w) => (w ? { ...w, status: prev } : w));
      Alert.alert('Error', e?.response?.data?.error || e?.message || 'Failed to update status.');
    } finally {
      setIsStatusSaving(false);
    }
  };

  // Back navigation — beforeRemove listener handles the status reminder prompt
  // -------------------------

  // Open a PDF attachment using the multi-page viewer (by attachment index)
  const openAttachmentPdf = (attachmentIndex) => {
    const item = attachmentItems?.[attachmentIndex];
    if (!item || item.kind !== 'pdf') {
      Alert.alert('No PDF', 'That attachment is not a PDF.');
      return;
    }

    const pdfItems = attachmentItems.filter((a) => a.kind === 'pdf');
    const start = Math.max(0, pdfItems.findIndex((p) => p.url === item.url));

    setDocGroup('ATTACH');
    setDocItems(pdfItems.map((p, i) => ({ title: `Attachment PDF ${i + 1}`, url: p.url })));

    setDocIndex(start);
    setDocModalVisible(true);
    loadDocIntoModal(pdfItems[start].url);
  };

  // ------- derived fields for display (with fallbacks) -------
  const siteName =
    workOrder?.siteLocation ||
    workOrder?.siteName ||
    workOrder?.siteLocationName ||
    '';

  const siteAddress =
    workOrder?.siteAddress ||
    workOrder?.serviceAddress ||
    workOrder?.address ||
    workOrder?.siteLocation ||
    '';

  const poNumber = workOrder?.poNumber || '—';
  const workOrderNumber = workOrder?.workOrderNumber || '—';

  const customer = workOrder?.customer || workOrder?.customerName || '—';
  const problem = workOrder?.problemDescription || workOrder?.problem || '—';
  const status = workOrder?.status || '—';

  const scheduled = workOrder?.scheduledDate
    ? moment(workOrder.scheduledDate).format('YYYY-MM-DD HH:mm')
    : 'Not Scheduled';

  // Date Created (supports common backend names)
  const createdRaw =
    workOrder?.createdAt ||
    workOrder?.dateCreated ||
    workOrder?.created_on ||
    workOrder?.createdOn ||
    workOrder?.created ||
    workOrder?.createdDate ||
    workOrder?.date_created ||
    null;

  const createdDateDisplay = createdRaw
    ? moment(createdRaw).isValid()
      ? moment(createdRaw).format('YYYY-MM-DD HH:mm')
      : String(createdRaw)
    : '—';

  const customerPhone =
    workOrder?.customerPhone ||
    workOrder?.phone ||
    workOrder?.customerPhoneNumber ||
    '';

  const customerEmail =
    workOrder?.customerEmail ||
    workOrder?.email ||
    '';

  // Additional contacts (office vs on-site): JSON array of { label, phone, email }
  const extraContacts = (() => {
    let raw = workOrder?.extraContacts;
    if (!raw) return [];
    if (typeof raw === 'string') {
      try { raw = JSON.parse(raw); } catch { return []; }
    }
    return Array.isArray(raw) ? raw.filter((c) => c && (c.phone || c.email)) : [];
  })();

  const billingAddress =
    workOrder?.billingAddress ||
    [
      workOrder?.billingAddress1,
      workOrder?.billingAddress2,
      workOrder?.billingCity,
      workOrder?.billingState,
      workOrder?.billingZip,
    ]
      .filter(Boolean)
      .join(', ') ||
    '';

  // If still loading
  if (!workOrder) {
    return (
      <View style={styles.center}>
        <Text style={styles.loadingText}>Loading…</Text>
      </View>
    );
  }

  return (
    <View style={styles.screen}>
      <ScrollView contentContainerStyle={styles.details} keyboardShouldPersistTaps="handled">
        {/* Header */}
        <View style={styles.header}>
          <Text style={styles.headerTitle}>Work Order</Text>
          <Text style={styles.headerSub}>
            {workOrderNumber !== '—' ? `WO ${workOrderNumber}` : `ID ${workOrderId}`}
          </Text>
        </View>

        {/* Work Order Details */}
        <View style={styles.card}>
          <View style={styles.detailsHeaderRow}>
            <Text style={styles.cardTitle}>Details</Text>
            <Text style={styles.detailsHeaderMeta}>Created: {createdDateDisplay}</Text>
          </View>

          <View style={styles.cardTopRow}>
            <View style={{ flex: 1 }}>
              <Text style={styles.cardSubtitle} numberOfLines={1}>
                {siteName || '—'}
              </Text>
            </View>

            <TouchableOpacity
              style={[styles.statusPill, isStatusSaving && { opacity: 0.7 }]}
              onPress={openStatusModal}
              disabled={isStatusSaving}
            >
              <Text style={styles.statusPillText}>
                {status}
                {isStatusSaving ? ' …' : ''}
              </Text>
            </TouchableOpacity>
          </View>

          {/* Side-by-side detail grid */}
          <View style={[styles.detailsGrid, { marginTop: 12 }]}>
            {/* Row 1 */}
            <View style={styles.detailCell}>
              <Text style={styles.detailLabel}>WO #</Text>
              <Text style={styles.detailValue}>{workOrderNumber}</Text>
            </View>
            <View style={styles.detailCell}>
              <Text style={styles.detailLabel}>WO/PO #</Text>
              <Text style={styles.detailValue}>{poNumber}</Text>
            </View>

            {/* Row 2 */}
            <View style={styles.detailCell}>
              <Text style={styles.detailLabel}>Customer</Text>
              <Text style={styles.detailValue}>{customer}</Text>
            </View>
            <View style={styles.detailCell}>
              <Text style={styles.detailLabel}>Scheduled</Text>
              <Text style={styles.detailValue}>{scheduled}</Text>
            </View>

            {/* Row 3 */}
            <View style={styles.detailCell}>
              <Text style={styles.detailLabel}>Phone</Text>
              {customerPhone ? (
                <TouchableOpacity onPress={() => callNumber(customerPhone)}>
                  <Text style={[styles.detailValue, styles.linkText]}>{customerPhone}</Text>
                </TouchableOpacity>
              ) : (
                <Text style={styles.detailValue}>—</Text>
              )}
            </View>
            <View style={styles.detailCell}>
              <Text style={styles.detailLabel}>Email</Text>
              {customerEmail ? (
                <TouchableOpacity onPress={() => emailTo(customerEmail)}>
                  <Text style={[styles.detailValue, styles.linkText]}>{customerEmail}</Text>
                </TouchableOpacity>
              ) : (
                <Text style={styles.detailValue}>—</Text>
              )}
            </View>

            {extraContacts.length > 0 && (
              <View style={[styles.detailCell, styles.detailCellFull]}>
                <Text style={styles.detailLabel}>Additional Contacts</Text>
                {extraContacts.map((c, i) => (
                  <View
                    key={i}
                    style={{ flexDirection: 'row', flexWrap: 'wrap', alignItems: 'center', marginTop: i === 0 ? 0 : 4 }}
                  >
                    {c.label ? (
                      <Text style={[styles.detailValue, { fontWeight: '700' }]}>{c.label}: </Text>
                    ) : null}
                    {c.phone ? (
                      <TouchableOpacity onPress={() => callNumber(c.phone)}>
                        <Text style={[styles.detailValue, styles.linkText]}>{c.phone}</Text>
                      </TouchableOpacity>
                    ) : null}
                    {c.phone && c.email ? <Text style={styles.detailValue}>  ·  </Text> : null}
                    {c.email ? (
                      <TouchableOpacity onPress={() => emailTo(c.email)}>
                        <Text style={[styles.detailValue, styles.linkText]}>{c.email}</Text>
                      </TouchableOpacity>
                    ) : null}
                  </View>
                ))}
              </View>
            )}

            {/* Full-width rows */}
            <View style={[styles.detailCell, styles.detailCellFull]}>
              <Text style={styles.detailLabel}>Site Address</Text>
              {siteAddress ? (
                <TouchableOpacity onPress={() => openMap(siteAddress)} style={{ flex: 1 }}>
                  <Text style={[styles.detailValue, styles.linkText]}>{siteAddress}</Text>
                </TouchableOpacity>
              ) : (
                <Text style={styles.detailValue}>—</Text>
              )}
            </View>

            {!!billingAddress && (
              <View style={[styles.detailCell, styles.detailCellFull]}>
                <Text style={styles.detailLabel}>Billing</Text>
                <Text style={styles.detailValue}>{billingAddress}</Text>
              </View>
            )}

            {Array.isArray(workOrder?.techNames) && workOrder.techNames.length > 0 && (
              <View style={[styles.detailCell, styles.detailCellFull]}>
                <Text style={styles.detailLabel}>Crew</Text>
                <View style={{ flexDirection: 'row', flexWrap: 'wrap', gap: 6 }}>
                  {workOrder.techNames.map((name, i) => (
                    <View
                      key={`${name}-${i}`}
                      style={{
                        paddingHorizontal: 10,
                        paddingVertical: 4,
                        borderRadius: 999,
                        backgroundColor: '#1d4ed8',
                      }}
                    >
                      <Text style={{ color: '#fff', fontSize: 12, fontWeight: '600' }}>{name}</Text>
                    </View>
                  ))}
                </View>
              </View>
            )}

            <View style={[styles.detailCell, styles.detailCellFull]}>
              <Text style={styles.detailLabel}>Problem</Text>
              <Text style={styles.detailValue}>{problem}</Text>
            </View>
          </View>

          <TouchableOpacity style={styles.backRow} onPress={() => navigation.goBack()}>
            <Text style={styles.backRowText}>← Back to List</Text>
          </TouchableOpacity>
        </View>

        {/* Documents */}
        <Text style={styles.sectionHeader}>Documents</Text>

        <View style={styles.tilesGrid}>
          <TouchableOpacity style={styles.tile} onPress={() => openDocGroup('WO', 0)}>
            <View style={styles.tileIconCircle}>
              <Text style={styles.tileIconText}>WO</Text>
            </View>
            <Text style={styles.tileTitle}>Work Order</Text>
            <Text style={styles.tileSub}>{woPdfUrl ? 'Tap to view' : 'No file'}</Text>
            {woPdfUrl && <Text style={styles.tileBadge}>PDF</Text>}
          </TouchableOpacity>

          <TouchableOpacity style={styles.tile} onPress={() => openDocGroup('EST', 0)}>
            <View style={styles.tileIconCircle}>
              <Text style={styles.tileIconText}>EST</Text>
            </View>
            <Text style={styles.tileTitle}>Estimates</Text>
            <Text style={styles.tileSub}>
              {estimateUrls.length
                ? `${estimateUrls.length} file${estimateUrls.length > 1 ? 's' : ''}`
                : 'None'}
            </Text>
            {!!estimateUrls.length && <Text style={styles.tileBadge}>PDF</Text>}
          </TouchableOpacity>

          <TouchableOpacity style={styles.tile} onPress={() => openDocGroup('PO', 0)}>
            <View style={styles.tileIconCircle}>
              <Text style={styles.tileIconText}>PO</Text>
            </View>
            <Text style={styles.tileTitle}>POs</Text>
            <Text style={styles.tileSub}>
              {poUrls.length ? `${poUrls.length} file${poUrls.length > 1 ? 's' : ''}` : 'None'}
            </Text>
            {!!poUrls.length && <Text style={styles.tileBadge}>PDF</Text>}
          </TouchableOpacity>

          {/* Residential Contract (Phase 3) — only on residential WOs */}
          {workOrder?.residentialContract && (() => {
            const rc = workOrder.residentialContract;
            const signed = rc.status === 'Signed';
            const viewPath = rc.signedPdfPath || rc.generatedPdfPath;
            return (
              <TouchableOpacity
                style={styles.tile}
                onPress={() => {
                  if (signed) {
                    if (viewPath) Linking.openURL(fileUrl(viewPath));
                    else Alert.alert('Signed', `Signed by ${rc.signerName || 'customer'}.`);
                  } else {
                    setContractSignVisible(true);
                  }
                }}
              >
                <View style={styles.tileIconCircle}>
                  <Text style={styles.tileIconText}>RC</Text>
                </View>
                <Text style={styles.tileTitle}>Residential Contract</Text>
                <Text style={styles.tileSub}>
                  {signed
                    ? `Signed${rc.signerName ? ' · ' + rc.signerName : ''}`
                    : (rc.status === 'Sent' ? 'Sent · tap to sign' : 'Tap to sign')}
                </Text>
                <Text
                  style={[
                    styles.tileBadge,
                    {
                      backgroundColor: signed ? '#16a34a' : (rc.status === 'Sent' ? '#2563EB' : '#6b7280'),
                      color: '#fff',
                    },
                  ]}
                >
                  {rc.status || 'Draft'}
                </Text>
              </TouchableOpacity>
            );
          })()}
        </View>

        {/* On Site */}
        <Text style={styles.sectionHeader}>On Site</Text>

        <View style={styles.actionGrid}>
          <TouchableOpacity style={styles.actionTile} onPress={openAnnotator}>
            <View style={styles.actionIconCircle}>
              <Text style={styles.actionIcon}>✍️</Text>
            </View>
            <Text style={styles.actionTitle}>Annotate</Text>
            <Text style={styles.actionSub}>Sign PDF</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={[styles.actionTile, isCameraUploading && { opacity: 0.7 }]}
            onPress={() => setShowMultiCamera(true)}
            disabled={isCameraUploading}
          >
            <View style={styles.actionIconCircle}>
              <Text style={styles.actionIcon}>📷</Text>
            </View>
            <Text style={styles.actionTitle}>Camera</Text>
            <Text style={styles.actionSub}>{isCameraUploading ? 'Uploading…' : 'Take photos'}</Text>
          </TouchableOpacity>

          <TouchableOpacity style={styles.actionTile} onPress={uploadPhotos}>
            <View style={styles.actionIconCircle}>
              <Text style={styles.actionIcon}>⬆️</Text>
            </View>
            <Text style={styles.actionTitle}>Upload</Text>
            <Text style={styles.actionSub}>From library</Text>
          </TouchableOpacity>

          <TouchableOpacity style={styles.actionTile} onPress={() => setShowAddNoteModal(true)}>
            <View style={styles.actionIconCircle}>
              <Text style={styles.actionIcon}>📝</Text>
            </View>
            <Text style={styles.actionTitle}>Add Note</Text>
            <Text style={styles.actionSub}>Text note</Text>
          </TouchableOpacity>

          <TouchableOpacity
            style={styles.actionTile}
            onPress={() => {
              editingDrawKeyRef.current = null;
              setSketchBaseB64(null);
              setSketchSession((s) => s + 1);
              setSketchVisible(true);
            }}
          >
            <View style={styles.actionIconCircle}>
              <Text style={styles.actionIcon}>🎨</Text>
            </View>
            <Text style={styles.actionTitle}>Draw Note</Text>
            <Text style={styles.actionSub}>Sketch</Text>
          </TouchableOpacity>

          <TouchableOpacity style={styles.actionTile} onPress={() => setViewAttachmentsVisible(true)}>
            <View style={styles.actionIconCircle}>
              <Text style={styles.actionIcon}>📎</Text>
            </View>
            <Text style={styles.actionTitle}>Attachments</Text>
            <Text style={styles.actionSub}>View all</Text>
          </TouchableOpacity>
        </View>

        {/* Notes (bottom only) */}
        <Text style={styles.sectionHeader}>Notes</Text>
        {notes.length > 0 ? (
          notes.map((n, i) => (
            <View key={i} style={styles.noteCard}>
              <Text style={styles.noteTimestamp}>
                {n?.createdAt ? moment(n.createdAt).format('YYYY-MM-DD HH:mm') : ''}
                {n?.by ? `  •  ${n.by}` : ''}
              </Text>
              <Text style={styles.noteBody}>{n?.text || ''}</Text>
            </View>
          ))
        ) : (
          <Text style={styles.emptyText}>No notes yet.</Text>
        )}
      </ScrollView>

      {/* Photo Viewer */}
      <Modal visible={photoViewerVisible} animationType="fade" onRequestClose={closePhotoViewer}>
        <View style={styles.viewerContainer}>
          <FlatList
            data={imageItems}
            keyExtractor={(it, i) => `${it.url}-${i}`}
            horizontal
            pagingEnabled
            initialScrollIndex={viewerIndex}
            getItemLayout={(_, idx) => ({
              length: screenWidth,
              offset: screenWidth * idx,
              index: idx,
            })}
            onMomentumScrollEnd={(ev) => {
              const x = ev?.nativeEvent?.contentOffset?.x ?? 0;
              const idx = Math.round(x / screenWidth);
              setViewerIndex(Number.isFinite(idx) ? idx : 0);
            }}
            renderItem={({ item }) => (
              <View style={{ width: screenWidth, height: screenHeight }}>
                <Image source={{ uri: item?.url }} style={styles.fullScreenImage} />
                <View style={styles.viewerBadge}>
                  <Text style={styles.viewerBadgeText}>{(item?.kind || '').toUpperCase()}</Text>
                </View>
              </View>
            )}
          />

          <View style={styles.viewerButtons}>
            <TouchableOpacity style={[styles.viewerButton, styles.shareBtn]} onPress={handleShare}>
              <Text style={styles.shareText}>Share</Text>
            </TouchableOpacity>

            <TouchableOpacity style={[styles.viewerButton, styles.exitBtn]} onPress={closePhotoViewer}>
              <Text style={styles.exitText}>Exit</Text>
            </TouchableOpacity>
          </View>
        </View>
      </Modal>

      {/* Attachments Gallery (photos + DRAW + PDFs) */}
      <Modal
        visible={viewAttachmentsVisible}
        animationType="fade"
        transparent
        statusBarTranslucent
        presentationStyle="overFullScreen"
        onRequestClose={() => setViewAttachmentsVisible(false)}
      >
        <View style={styles.sheetOverlay}>
          <View style={styles.sheet}>
            <View style={styles.sheetHeader}>
              <Text style={styles.sheetTitle}>Attachments</Text>
              <TouchableOpacity style={styles.sheetClose} onPress={() => setViewAttachmentsVisible(false)}>
                <Text style={styles.sheetCloseText}>Close</Text>
              </TouchableOpacity>
            </View>

            {!attachmentItems.length ? (
              <View style={{ paddingVertical: 18 }}>
                <Text style={styles.emptyText}>No attachments uploaded.</Text>
              </View>
            ) : (
              <FlatList
                data={attachmentItems}
                keyExtractor={(it, i) => `${it.key}-${i}`}
                numColumns={3}
                contentContainerStyle={styles.galleryList}
                renderItem={({ item, index }) => {
                  const isPdf = item.kind === 'pdf';
                  const badge =
                    item.kind === 'draw'
                      ? 'DRAW'
                      : item.kind === 'photo'
                      ? 'PHOTO'
                      : isPdf
                      ? 'PDF'
                      : 'IMG';

                  if (isPdf) {
                    return (
                      <View style={styles.thumbWrapper}>
                        <TouchableOpacity
                          style={styles.pdfTile}
                          onPress={() => {
                            setViewAttachmentsVisible(false);
                            openAttachmentPdf(index);
                          }}
                        >
                          <Text style={styles.pdfIcon}>📄</Text>
                          <Text style={styles.pdfLabel} numberOfLines={2}>
                            PDF
                          </Text>
                          <View style={styles.thumbBadge}>
                            <Text style={styles.thumbBadgeText}>{badge}</Text>
                          </View>
                        </TouchableOpacity>

                        <TouchableOpacity
                          style={styles.deleteIcon}
                          onPress={() => handleDeleteAttachment(index)}
                          hitSlop={{ top: 8, left: 8, right: 8, bottom: 8 }}
                        >
                          <Text style={styles.deleteText}>×</Text>
                        </TouchableOpacity>
                      </View>
                    );
                  }

                  // IMAGE (PHOTO/DRAW)
                  return (
                    <View style={styles.thumbWrapper}>
                      <TouchableOpacity
                        onPress={() => {
                          const viewerIdx = imageItems.findIndex((p) => p.url === item.url);
                          if (viewerIdx !== -1) {
                            setReturnToAttachments(true);
                            setViewerIndex(viewerIdx);
                            setPhotoViewerVisible(true);
                            setViewAttachmentsVisible(false);
                          }
                        }}
                        style={{ flex: 1 }}
                      >
                        <Image source={{ uri: item.url }} style={styles.thumbnail} />
                        <View style={styles.thumbBadge}>
                          <Text style={styles.thumbBadgeText}>{badge}</Text>
                        </View>
                      </TouchableOpacity>

                      {item.kind === 'draw' ? (
                        canEditDrawNote(item.key, userRole) ? (
                          <TouchableOpacity
                            style={[styles.deleteIcon, { right: 38, backgroundColor: '#2563EB' }]}
                            onPress={() => startEditDrawNote(item)}
                            hitSlop={{ top: 8, left: 8, right: 8, bottom: 8 }}
                          >
                            <Text style={styles.deleteText}>✎</Text>
                          </TouchableOpacity>
                        ) : (
                          <TouchableOpacity
                            style={[styles.deleteIcon, { right: 38, backgroundColor: '#4b5563' }]}
                            onPress={() =>
                              Alert.alert('Editing locked', 'Drawn notes can only be edited within 24 hours of upload.')
                            }
                            hitSlop={{ top: 8, left: 8, right: 8, bottom: 8 }}
                          >
                            <Text style={styles.deleteText}>🔒</Text>
                          </TouchableOpacity>
                        )
                      ) : null}

                      <TouchableOpacity
                        style={styles.deleteIcon}
                        onPress={() => handleDeleteAttachment(index)}
                        hitSlop={{ top: 8, left: 8, right: 8, bottom: 8 }}
                      >
                        <Text style={styles.deleteText}>×</Text>
                      </TouchableOpacity>
                    </View>
                  );
                }}
              />
            )}
          </View>
        </View>
      </Modal>

      {/* Add Note Modal — keyboard-safe */}
      <Modal
        visible={showAddNoteModal}
        animationType="fade"
        transparent
        statusBarTranslucent
        presentationStyle="overFullScreen"
        onRequestClose={() => setShowAddNoteModal(false)}
      >
        <KeyboardAvoidingView
          behavior={Platform.OS === 'ios' ? 'padding' : 'height'}
          keyboardVerticalOffset={Platform.select({ ios: 80, android: 0 })}
          style={styles.addNoteOverlay}
        >
          <View style={styles.addNoteContainer}>
            <Text style={styles.addNoteTitle}>New Note</Text>

            <TextInput
              style={styles.addNoteInput}
              multiline
              placeholder="Enter your note…"
              value={newNoteText}
              onChangeText={setNewNoteText}
              autoFocus
              blurOnSubmit={false}
              textAlignVertical="top"
            />

            <View style={styles.addNoteButtons}>
              <TouchableOpacity style={styles.saveNoteBtn} onPress={addNote}>
                <Text style={styles.saveNoteText}>Save</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.cancelNoteBtn} onPress={() => setShowAddNoteModal(false)}>
                <Text style={styles.cancelNoteText}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </View>
        </KeyboardAvoidingView>
      </Modal>

      {/* Change Status Modal */}
      <Modal
        visible={showStatusModal}
        animationType="fade"
        transparent
        statusBarTranslucent
        presentationStyle="overFullScreen"
        onRequestClose={() => setShowStatusModal(false)}
      >
        <View style={styles.addNoteOverlay}>
          <View style={styles.addNoteContainer}>
            <Text style={styles.addNoteTitle}>Change Status</Text>

            <View style={styles.statusList}>
              {STATUS_OPTIONS.map((s) => (
                <TouchableOpacity
                  key={s}
                  style={[styles.statusOption, pendingStatus === s && styles.statusOptionActive]}
                  onPress={() => setPendingStatus(s)}
                >
                  <Text style={[styles.statusText, pendingStatus === s && styles.statusTextActive]}>
                    {s}
                  </Text>
                </TouchableOpacity>
              ))}
            </View>

            <View style={styles.addNoteButtons}>
              <TouchableOpacity style={styles.saveNoteBtn} onPress={applyStatus}>
                <Text style={styles.saveNoteText}>Apply</Text>
              </TouchableOpacity>
              <TouchableOpacity style={styles.cancelNoteBtn} onPress={() => setShowStatusModal(false)}>
                <Text style={styles.cancelNoteText}>Cancel</Text>
              </TouchableOpacity>
            </View>
          </View>
        </View>
      </Modal>

      {/* Draw Note Modal (JPEG export) */}
      <Modal visible={sketchVisible} animationType="slide" onRequestClose={() => setSketchVisible(false)}>
        <View style={{ flex: 1, backgroundColor: '#000', paddingTop: Platform.OS === 'ios' ? 54 : 10 }}>
          <WebView
            key={sketchSession}
            ref={sketchWebRef}
            originWhitelist={['*']}
            source={{ html: buildSketchHtml(sketchBaseB64) }}
            javaScriptEnabled
            domStorageEnabled
            scrollEnabled
            nestedScrollEnabled
            showsVerticalScrollIndicator
            onMessage={onSketchMessage}
            style={{ flex: 1 }}
          />

          {/* Background photo picker - rendered INSIDE this modal as an
              overlay: iOS refuses to present a sibling Modal while another
              Modal is up, which made the picker appear only after closing
              the pad. An absolute overlay has no such problem. */}
          {sketchPhotoPickerVisible && (
            <View style={{ position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.6)', justifyContent: 'flex-end' }}>
              <View style={{ backgroundColor: '#fff', borderTopLeftRadius: 16, borderTopRightRadius: 16, maxHeight: '70%', padding: 16 }}>
                <View style={{ flexDirection: 'row', justifyContent: 'space-between', alignItems: 'center', marginBottom: 10 }}>
                  <Text style={{ fontSize: 18, fontWeight: '700' }}>Choose a background photo</Text>
                  <TouchableOpacity onPress={() => setSketchPhotoPickerVisible(false)}>
                    <Text style={{ fontSize: 16, fontWeight: '700', color: '#2563EB' }}>Cancel</Text>
                  </TouchableOpacity>
                </View>
                {imageItems.filter((it) => it.kind !== 'draw').length === 0 ? (
                  <Text style={{ paddingVertical: 20, color: '#666' }}>No photos on this work order yet.</Text>
                ) : (
                  <FlatList
                    data={imageItems.filter((it) => it.kind !== 'draw')}
                    keyExtractor={(it, i) => `${it.key}-bg-${i}`}
                    numColumns={3}
                    renderItem={({ item }) => (
                      <TouchableOpacity
                        style={{ flex: 1 / 3, aspectRatio: 1, padding: 4 }}
                        onPress={() => onSketchPickPhoto(item)}
                      >
                        <Image source={{ uri: item.url }} style={{ flex: 1, borderRadius: 8 }} />
                      </TouchableOpacity>
                    )}
                  />
                )}
              </View>
            </View>
          )}
        </View>
      </Modal>

      {/* Annotate & Sign Modal */}
      <Modal visible={annotateVisible} animationType="slide" onRequestClose={() => setAnnotateVisible(false)}>
        <View style={{ flex: 1, backgroundColor: '#000', paddingTop: Platform.OS === 'ios' ? 54 : 10 }}>
          {pdfBase64 && pdfLibsHtml.annotator ? (
            <WebView
              ref={annotatorRef}
              originWhitelist={['*']}
              source={{ html: pdfLibsHtml.annotator }}
              javaScriptEnabled
              domStorageEnabled
              scrollEnabled
              nestedScrollEnabled
              showsVerticalScrollIndicator
              decelerationRate="normal"
              overScrollMode="always"
              onMessage={onAnnotatorMessage}
              onError={(e) => setAnnotError(`Signing view failed to load: ${e?.nativeEvent?.description || 'unknown error'}`)}
              onHttpError={(e) => setAnnotError(`Signing view failed to load (HTTP ${e?.nativeEvent?.statusCode}).`)}
              injectedJavaScriptBeforeContentLoaded={`window.PDF_BASE64 = ${JSON.stringify(pdfBase64)}; true;`}
              style={{ flex: 1 }}
            />
          ) : (
            <View style={styles.center}>
              <Text style={styles.loadingText}>{pdfLibsError ? `PDF tools failed to load: ${pdfLibsError}` : 'Loading PDF…'}</Text>
            </View>
          )}

          {/* Failure banner. The modal deliberately stays open behind it so the
              signature is still on screen and the work is obviously not lost. */}
          {annotError ? (
            <View style={{ backgroundColor: '#7f1d1d', padding: 12 }}>
              <Text style={{ color: '#fff', fontWeight: '700', fontSize: 13, lineHeight: 18 }}>{annotError}</Text>
              <View style={{ flexDirection: 'row', gap: 8, marginTop: 10 }}>
                {pendingEntryId ? (
                  <TouchableOpacity
                    onPress={retryQueuedSigned}
                    style={{ backgroundColor: '#2563EB', paddingHorizontal: 14, paddingVertical: 9, borderRadius: 6 }}
                  >
                    <Text style={{ color: '#fff', fontWeight: '700' }}>Retry now</Text>
                  </TouchableOpacity>
                ) : null}
                <TouchableOpacity
                  onPress={() => setAnnotError(null)}
                  style={{ backgroundColor: 'rgba(255,255,255,0.15)', paddingHorizontal: 14, paddingVertical: 9, borderRadius: 6 }}
                >
                  <Text style={{ color: '#fff', fontWeight: '700' }}>Dismiss</Text>
                </TouchableOpacity>
                {pendingEntryId ? (
                  <TouchableOpacity
                    onPress={() => { setAnnotateVisible(false); }}
                    style={{ backgroundColor: 'rgba(255,255,255,0.15)', paddingHorizontal: 14, paddingVertical: 9, borderRadius: 6 }}
                  >
                    <Text style={{ color: '#fff', fontWeight: '700' }}>Close (stays queued)</Text>
                  </TouchableOpacity>
                ) : null}
              </View>
            </View>
          ) : null}

          {/* Progress. Mirrors the contract signer's "Submitting…" banner, which the
              annotator never had — the gap between Save and the result used to look
              like a frozen screen. */}
          {annotSaving ? (
            <View style={{ padding: 12, backgroundColor: '#111827', flexDirection: 'row', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
              <ActivityIndicator color="#fff" />
              <Text style={{ color: '#fff', fontWeight: '600' }}>{typeof annotSaving === 'string' ? annotSaving : 'Submitting…'}</Text>
            </View>
          ) : null}
        </View>
      </Modal>

      {/* Residential Contract — In-Field Sign Modal */}
      <Modal visible={contractSignVisible} animationType="slide" onRequestClose={() => setContractSignVisible(false)}>
        <View style={{ flex: 1, backgroundColor: '#f3f4f6', paddingTop: Platform.OS === 'ios' ? 54 : 10 }}>
          {workOrder?.residentialContract?.generatedPdfPath ? (
            <TouchableOpacity
              onPress={() => Linking.openURL(fileUrl(workOrder.residentialContract.generatedPdfPath))}
              style={{ padding: 12, backgroundColor: '#111827' }}
            >
              <Text style={{ color: '#fff', textAlign: 'center', fontWeight: '700' }}>📄 View Contract PDF</Text>
            </TouchableOpacity>
          ) : null}
          <WebView
            originWhitelist={['*']}
            source={{ html: CONTRACT_SIGN_HTML }}
            javaScriptEnabled
            domStorageEnabled
            keyboardDisplayRequiresUserAction={false}
            onMessage={onContractSignMessage}
            style={{ flex: 1 }}
          />
          {contractSigning ? (
            <View style={{ padding: 12, backgroundColor: '#111827' }}>
              <Text style={{ color: '#fff', textAlign: 'center' }}>Submitting…</Text>
            </View>
          ) : null}
        </View>
      </Modal>

      {/* Document Lightbox Modal (for WO/EST/PO/ATTACH) */}
      <Modal visible={docModalVisible} animationType="slide" onRequestClose={() => setDocModalVisible(false)}>
        <View style={{ flex: 1, backgroundColor: '#000', paddingTop: Platform.OS === 'ios' ? 54 : 10 }}>
          <View style={styles.docHeader}>
            <TouchableOpacity onPress={() => setDocModalVisible(false)} style={styles.docHeaderBtn}>
              <Text style={styles.docHeaderBtnText}>Close</Text>
            </TouchableOpacity>

            <Text style={styles.docHeaderTitle}>
              {docItems[docIndex]?.title ||
                (docGroup === 'WO'
                  ? 'Work Order'
                  : docGroup === 'EST'
                  ? 'Estimate'
                  : docGroup === 'PO'
                  ? 'PO'
                  : docGroup === 'ATTACH'
                  ? 'Attachment'
                  : 'Document')}
              {docItems.length > 1 ? `  (${docIndex + 1}/${docItems.length})` : ''}
            </Text>

            <View style={styles.docHeaderRight}>
              {!!docItems.length && (
                <TouchableOpacity
                  onPress={() => Linking.openURL(docItems[docIndex].url)}
                  style={styles.docHeaderBtn}
                >
                  <Text style={styles.docHeaderBtnText}>Open</Text>
                </TouchableOpacity>
              )}
            </View>
          </View>

          <View style={{ flex: 1 }}>
            {docLoading && (
              <View style={[styles.center, { backgroundColor: '#000' }]}>
                <Text style={{ color: '#fff' }}>Loading…</Text>
              </View>
            )}

            {!!docError && (
              <View style={[styles.center, { padding: 16 }]}>
                <Text style={{ color: '#ff6b6b', textAlign: 'center' }}>
                  Couldn’t load document: {docError}
                </Text>
              </View>
            )}

            {!!docB64 && !docError && !pdfLibsHtml.viewer && (
              <View style={[styles.center, { padding: 16 }]}>
                <Text style={{ color: '#fff', textAlign: 'center' }}>
                  {pdfLibsError ? `PDF tools failed to load: ${pdfLibsError}` : 'Preparing viewer…'}
                </Text>
              </View>
            )}

            {!!docB64 && !docError && !!pdfLibsHtml.viewer && (
              <WebView
                originWhitelist={['*']}
                source={{ html: pdfLibsHtml.viewer }}
                javaScriptEnabled
                onError={(e) => setDocError(`viewer failed to load: ${e?.nativeEvent?.description || 'unknown error'}`)}
                onHttpError={(e) => setDocError(`viewer failed to load (HTTP ${e?.nativeEvent?.statusCode}).`)}
                scrollEnabled
                nestedScrollEnabled
                showsVerticalScrollIndicator
                automaticallyAdjustContentInsets={false}
                onMessage={(e) => {
                  const msg = e?.nativeEvent?.data || '';
                  if (msg.startsWith('HEIGHT:')) {
                    const h = parseInt(msg.slice(7), 10);
                    if (Number.isFinite(h)) setDocHeight(Math.min(h + 200, screenHeight * 5));
                  } else if (msg.startsWith('ERROR:')) {
                    setDocError(msg.slice(6));
                  }
                }}
                injectedJavaScriptBeforeContentLoaded={`window.PDF_BASE64 = ${JSON.stringify(docB64)}; true;`}
                style={{
                  flex: 1,
                  height: docHeight,
                  backgroundColor: '#000',
                }}
              />
            )}
          </View>

          {docItems.length > 1 && (
            <View style={styles.docNavBar}>
              <TouchableOpacity onPress={prevDoc} style={[styles.docNavBtn, { marginRight: 8 }]}>
                <Text style={styles.docNavText}>Prev</Text>
              </TouchableOpacity>
              <TouchableOpacity onPress={nextDoc} style={[styles.docNavBtn, { marginLeft: 8 }]}>
                <Text style={styles.docNavText}>Next</Text>
              </TouchableOpacity>
            </View>
          )}
        </View>
      </Modal>

      {/* Multi-Photo Camera */}
      <MultiPhotoCamera
        visible={showMultiCamera}
        onClose={() => setShowMultiCamera(false)}
        onUpload={handleMultiPhotoUpload}
        workOrderId={workOrderId}
      />
    </View>
  );
}

/* ================================
 * FINAL STYLES (single StyleSheet.create)
 * ================================ */
const styles = StyleSheet.create({
  /* ---------- Page ---------- */
  screen: { flex: 1, backgroundColor: '#F1F5F9' },
  details: { padding: 16, paddingBottom: 28 },

  header: {
    paddingTop: 6,
    paddingBottom: 10,
    alignItems: 'center',
  },
  headerTitle: {
    fontSize: 26,
    fontWeight: '900',
    color: '#0F172A',
    letterSpacing: 0.2,
  },
  headerSub: {
    marginTop: 2,
    fontSize: 13,
    color: '#0f172a',
    fontWeight: '700',
  },

  /* ---------- Main Card ---------- */
  card: {
    backgroundColor: '#ffffff',
    borderRadius: 16,
    padding: 16,
    marginBottom: 18,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    shadowColor: '#020617',
    shadowOpacity: 0.08,
    shadowRadius: 14,
    elevation: 3,
  },

  cardTopRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: 12,
  },

  detailsHeaderRow: {
    flexDirection: 'row',
    alignItems: 'baseline',
    justifyContent: 'flex-start',
    gap: 10,
  },

  detailsHeaderMeta: {
    fontSize: 12,
    color: '#0f172a',
    fontWeight: '800',
  },

  cardTitle: { fontSize: 16, fontWeight: '900', color: '#0F172A' },
  cardSubtitle: { marginTop: 2, color: '#0f172a', fontWeight: '700', fontSize: 16 },

  statusPill: {
    paddingHorizontal: 12,
    paddingVertical: 8,
    borderRadius: 999,
    backgroundColor: '#0F172A',
  },
  statusPillText: { color: '#fff', fontWeight: '900', fontSize: 12 },

  divider: {
    height: 1,
    backgroundColor: '#E2E8F0',
    marginVertical: 12,
  },

  linkText: { color: '#2563EB', textDecorationLine: 'underline', fontWeight: '800' },

  /* ---------- Side-by-side details grid ---------- */
  detailsGrid: {
    flexDirection: 'row',
    flexWrap: 'wrap',
    gap: 12,
  },
  detailCell: {
    width: '48%',
    padding: 12,
  },
  detailCellFull: {
    width: '100%',
  },
  detailLabel: {
    fontSize: 12,
    color: '#1E3A8A',
    fontWeight: '900',
    marginBottom: 6,
  },
  detailValue: {
    color: '#0F172A',
    fontWeight: '700',
    fontSize: 14,
    lineHeight: 19,
  },

  backRow: {
    marginTop: 14,
    paddingVertical: 10,
    borderRadius: 12,
    alignItems: 'center',
    backgroundColor: '#F8FAFC',
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  backRowText: { color: '#0F172A', fontWeight: '900' },

  /* ---------- Section Headers ---------- */
  sectionHeader: {
    fontSize: 18,
    fontWeight: '900',
    color: '#0F172A',
    marginVertical: 10,
  },

  /* ---------- Document Tiles (3 across) ---------- */
  tilesGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginBottom: 8 },

  tile: {
    flexBasis: '31%',
    backgroundColor: '#ffffff',
    borderRadius: 14,
    paddingVertical: 14,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    alignItems: 'center',
    shadowColor: '#020617',
    shadowOpacity: 0.06,
    shadowRadius: 10,
    elevation: 2,
  },

  tileIconCircle: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: '#2563EB',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 8,
  },

  tileIconText: { color: '#ffffff', fontWeight: '900', fontSize: 14 },
  tileTitle: { fontWeight: '900', color: '#0F172A', marginBottom: 2 },
  tileSub: { color: '#0f172a', fontSize: 12, textAlign: 'center', fontWeight: '700' },

  tileBadge: {
    marginTop: 6,
    paddingHorizontal: 10,
    paddingVertical: 3,
    borderRadius: 999,
    backgroundColor: '#DBEAFE',
    color: '#1E40AF',
    fontSize: 11,
    fontWeight: '900',
    overflow: 'hidden',
  },

  /* ---------- Action Tiles (On Site) ---------- */
  actionGrid: { flexDirection: 'row', flexWrap: 'wrap', gap: 12, marginBottom: 6 },

  actionTile: {
    flexBasis: '31%',
    backgroundColor: '#ffffff',
    borderRadius: 14,
    paddingVertical: 14,
    paddingHorizontal: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
    alignItems: 'center',
    shadowColor: '#020617',
    shadowOpacity: 0.06,
    shadowRadius: 10,
    elevation: 2,
  },

  actionIconCircle: {
    width: 46,
    height: 46,
    borderRadius: 23,
    backgroundColor: '#0F172A',
    alignItems: 'center',
    justifyContent: 'center',
    marginBottom: 8,
  },
  actionIcon: { fontSize: 18, color: '#fff' },
  actionTitle: { fontWeight: '900', color: '#0F172A', marginBottom: 2 },
  actionSub: { color: '#0f172a', fontSize: 12, textAlign: 'center', fontWeight: '700' },

  /* ---------- Notes ---------- */
  noteCard: {
    backgroundColor: '#ffffff',
    borderRadius: 12,
    padding: 14,
    marginBottom: 10,
    borderWidth: 1,
    borderColor: '#E2E8F0',
  },
  noteTimestamp: { fontSize: 12, color: '#0f172a', marginBottom: 6, fontWeight: '700' },
  noteBody: { fontSize: 14, color: '#0F172A', lineHeight: 20, fontWeight: '600' },
  emptyText: { color: '#0f172a', textAlign: 'center', fontWeight: '700', paddingVertical: 10 },

  /* ---------- Shared ---------- */
  center: { flex: 1, justifyContent: 'center', alignItems: 'center' },
  loadingText: { fontSize: 18, color: '#2563EB', fontWeight: '800' },

  /* ---------- Photo viewer ---------- */
  viewerContainer: { flex: 1, backgroundColor: '#000' },
  fullScreenImage: { width: screenWidth, height: screenHeight, resizeMode: 'contain' },

  viewerButtons: {
    position: 'absolute',
    bottom: 40,
    left: 0,
    right: 0,
    flexDirection: 'row',
    justifyContent: 'space-around',
  },
  viewerButton: {
    flex: 1,
    marginHorizontal: 8,
    padding: 12,
    borderRadius: 10,
    alignItems: 'center',
  },
  shareBtn: { backgroundColor: 'rgba(255,255,255,0.25)' },
  shareText: { color: '#fff', fontWeight: '800', fontSize: 16 },
  exitBtn: { backgroundColor: 'rgba(220,53,69,0.85)' },
  exitText: { color: '#fff', fontWeight: '800', fontSize: 16 },

  viewerBadge: {
    position: 'absolute',
    top: 50,
    left: 16,
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: 'rgba(0,0,0,0.55)',
  },
  viewerBadgeText: { color: '#fff', fontWeight: '900', fontSize: 12 },

  /* ---------- Bottom sheet attachments ---------- */
  sheetOverlay: {
    flex: 1,
    backgroundColor: 'rgba(2,6,23,0.55)',
    justifyContent: 'flex-end',
  },
  sheet: {
    backgroundColor: '#fff',
    borderTopLeftRadius: 18,
    borderTopRightRadius: 18,
    paddingHorizontal: 14,
    paddingTop: 12,
    paddingBottom: 18,
    maxHeight: screenHeight * 0.82,
  },
  sheetHeader: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    paddingBottom: 10,
    borderBottomWidth: 1,
    borderBottomColor: '#E2E8F0',
    marginBottom: 10,
  },
  sheetTitle: { fontSize: 18, fontWeight: '900', color: '#0F172A' },
  sheetClose: {
    paddingHorizontal: 10,
    paddingVertical: 6,
    borderRadius: 999,
    backgroundColor: '#0F172A',
  },
  sheetCloseText: { color: '#fff', fontWeight: '900' },

  galleryList: { paddingBottom: 16 },
  thumbWrapper: { flex: 1 / 3, aspectRatio: 1, padding: 4 },
  thumbnail: { width: '100%', height: '100%', borderRadius: 10 },

  thumbBadge: {
    position: 'absolute',
    left: 8,
    bottom: 8,
    paddingHorizontal: 8,
    paddingVertical: 4,
    borderRadius: 999,
    backgroundColor: 'rgba(15,23,42,0.85)',
  },
  thumbBadgeText: { color: '#fff', fontWeight: '900', fontSize: 11 },

  deleteIcon: {
    position: 'absolute',
    top: 8,
    right: 8,
    backgroundColor: 'rgba(0,0,0,0.6)',
    width: 24,
    height: 24,
    borderRadius: 12,
    alignItems: 'center',
    justifyContent: 'center',
  },
  deleteText: { color: '#fff', fontSize: 14, lineHeight: 18, fontWeight: '900' },

  /* ---------- PDF tiles in attachments ---------- */
  pdfTile: {
    flex: 1,
    borderRadius: 10,
    borderWidth: 1,
    borderColor: '#E5E7EB',
    backgroundColor: '#F9FAFB',
    alignItems: 'center',
    justifyContent: 'center',
    padding: 6,
  },
  pdfIcon: { fontSize: 24, marginBottom: 4 },
  pdfLabel: { fontSize: 11, color: '#111827', textAlign: 'center', fontWeight: '900' },

  /* ---------- Add note overlays ---------- */
  addNoteOverlay: {
    flex: 1,
    backgroundColor: 'rgba(0,0,0,0.45)',
    justifyContent: 'center',
    padding: 16,
  },
  addNoteContainer: { backgroundColor: '#fff', borderRadius: 12, padding: 16 },
  addNoteTitle: {
    fontSize: 18,
    fontWeight: '900',
    marginBottom: 12,
    textAlign: 'center',
    color: '#0F172A',
  },
  addNoteInput: {
    height: 120,
    borderColor: '#cfd5dd',
    borderWidth: 1,
    borderRadius: 10,
    padding: 10,
    textAlignVertical: 'top',
    marginBottom: 12,
  },
  addNoteButtons: { flexDirection: 'row', justifyContent: 'space-around' },
  saveNoteBtn: {
    backgroundColor: '#16A34A',
    padding: 10,
    borderRadius: 10,
    flex: 1,
    marginHorizontal: 4,
  },
  saveNoteText: { color: '#fff', textAlign: 'center', fontWeight: '900' },
  cancelNoteBtn: {
    backgroundColor: '#dc3545',
    padding: 10,
    borderRadius: 10,
    flex: 1,
    marginHorizontal: 4,
  },
  cancelNoteText: { color: '#fff', textAlign: 'center', fontWeight: '900' },

  statusList: { gap: 8, marginTop: 6 },
  statusOption: {
    padding: 12,
    borderWidth: 1,
    borderColor: '#e2e8f0',
    borderRadius: 12,
    backgroundColor: '#fff',
  },
  statusOptionActive: { backgroundColor: '#2563EB' },
  statusText: { color: '#0F172A', fontWeight: '900' },
  statusTextActive: { color: '#fff' },

  /* ---------- Doc modal header/nav ---------- */
  docHeader: {
    paddingHorizontal: 12,
    paddingTop: 6,
    paddingBottom: 6,
    backgroundColor: '#0b0f14',
    flexDirection: 'row',
    alignItems: 'center',
  },
  docHeaderBtn: {
    paddingVertical: 6,
    paddingHorizontal: 10,
    backgroundColor: '#1f2937',
    borderRadius: 10,
    marginRight: 8,
  },
  docHeaderBtnText: { color: '#fff', fontWeight: '900' },
  docHeaderTitle: {
    color: '#fff',
    fontWeight: '900',
    fontSize: 16,
    flex: 1,
    textAlign: 'center',
  },
  docHeaderRight: { flexDirection: 'row', alignItems: 'center', gap: 8 },

  docNavBar: {
    flexDirection: 'row',
    justifyContent: 'center',
    padding: 12,
    backgroundColor: '#0b0f14',
  },
  docNavBtn: {
    paddingVertical: 10,
    paddingHorizontal: 16,
    backgroundColor: '#1f2937',
    borderRadius: 999,
  },
  docNavText: { color: '#fff', fontWeight: '900' },
});
