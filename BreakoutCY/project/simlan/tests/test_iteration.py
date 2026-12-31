#!/usr/bin/env python3
# -*- coding: utf-8 -*-
"""Regression tests for the 2026-12 reliability / FileBridge iteration.

Covers: eager cover loading, saved-cover visibility, chunked IndexedDB saves,
interrupted overwrite safety, FileBridge safety/dedupe, FileBridge sync after
edits, migration page + optional old-DB deletion, and skin stability.
"""
import base64
import io
import json
import sys
import time
import zipfile
from pathlib import Path

from playwright.sync_api import sync_playwright

BASE = Path(__file__).resolve().parent.parent
SRC = BASE / "ab" / "client-A" / "index.html"
DIST = BASE / "ab" / "client-A" / "dist" / "index.html"
MIG = BASE / "ab" / "client-A" / "migrate-filebridge.html"
MIG_DIST = BASE / "ab" / "client-A" / "dist" / "migrate-filebridge.html"
RESULTS = []


def safe(value):
    return str(value).encode("ascii", "backslashreplace").decode("ascii")


def check(name, ok, detail=""):
    RESULTS.append((name, bool(ok)))
    print(("PASS  " if ok else "FAIL  ") + name +
          (("  -- " + safe(detail)) if detail != "" else ""))


def launch(pw):
    paths = [
        r"C:\Program Files (x86)\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Microsoft\Edge\Application\msedge.exe",
        r"C:\Program Files\Google\Chrome\Application\chrome.exe",
    ]
    for p in paths:
        if Path(p).is_file():
            return pw.chromium.launch(executable_path=p)
    return pw.chromium.launch()


def make_zip(name, extra=""):
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("info.yml", "name: %s\ncharter: tester\ncomposer: tester\n" % name)
        z.writestr("chart.json", json.dumps({"META": {"RPEVersion": 1}, "judgeLineList": []}))
        if extra:
            z.writestr("note.txt", extra)
    return base64.b64encode(buf.getvalue()).decode("ascii")


def make_engine_zip(name):
    chart = {
        "META": {"RPEVersion": 1, "name": name, "composer": "tester",
                 "charter": "tester", "level": "IN 1", "offset": 0,
                 "song": "", "background": "", "duration": 2000},
        "BPMList": [{"bpm": 120, "startTime": [0, 0, 1]}],
        "judgeLineList": [{
            "LineId": 0, "Texture": "line.png", "father": -1, "isCover": 1,
            "zOrder": 0, "bpmfactor": 1,
            "notes": [{"type": 1, "startTime": [1, 0, 1], "endTime": [1, 0, 1],
                       "positionX": 0, "above": 1, "alpha": 255, "isFake": 0,
                       "speed": 1, "size": 1, "yOffset": 0, "visibleTime": 999999}],
            "eventLayers": [{"moveXEvents": [], "moveYEvents": [], "rotateEvents": [],
                             "alphaEvents": [], "speedEvents": []}],
            "extended": {"scaleXEvents": [], "scaleYEvents": []}
        }]
    }
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("info.yml", "name: %s\ncharter: tester\ncomposer: tester\nlevel: IN 1\n" % name)
        z.writestr("chart.json", json.dumps(chart))
    return base64.b64encode(buf.getvalue()).decode("ascii")


def make_multi_chart_zip(name, extra="v2"):
    """A foreign-style zip with two chart JSONs: it must still be one entry."""
    buf = io.BytesIO()
    with zipfile.ZipFile(buf, "w", zipfile.ZIP_DEFLATED) as z:
        z.writestr("info.yml", "name: %s\ncharter: tester\ncomposer: tester\n" % name)
        z.writestr("chart.json", json.dumps({"META": {"RPEVersion": 1}, "judgeLineList": []}))
        z.writestr("chart2.json", json.dumps({
            "META": {"RPEVersion": 1, "name": name + " alt"},
            "judgeLineList": [{"LineId": 0, "notes": []}]
        }))
        z.writestr("note.txt", extra)
    return base64.b64encode(buf.getvalue()).decode("ascii")


def context(browser, **extra):
    opts = dict(viewport={"width": 412, "height": 915}, device_scale_factor=2,
                is_mobile=True, has_touch=True)
    opts.update(extra)
    return browser.new_context(**opts)


def wait_status(page, needles, timeout=30000):
    end = time.time() + timeout / 1000.0
    text = ""
    while time.time() < end:
        text = page.locator("#migrate-status").inner_text()
        if any(n in text for n in needles):
            return text
        page.wait_for_timeout(150)
    return text


def test_storage_and_ui(browser, url, label):
    ctx = context(browser)
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(url.as_uri())
    page.wait_for_timeout(500)
    page.evaluate("() => { APP.phiraUI.syncFromFileBridge = function(){ return Promise.resolve(0); }; }")

    saved_cover = page.evaluate("""async () => {
        await APP.idb.clear();
        const cv=document.createElement('canvas'); cv.width=8; cv.height=8;
        const g=cv.getContext('2d'); g.fillStyle='#e33'; g.fillRect(0,0,8,8);
        const du=cv.toDataURL();
        await APP.idb.put({id:'test:cover',name:'Cover Test',cover:du,bytes:100,
                           createdAt:Date.now(),source:'local'});
        APP.switchTab('library');
        await APP.libraryUI.refresh();
        await new Promise(r=>setTimeout(r,180));
        const img=document.querySelector('#library-grid img');
        return {w:img?img.naturalWidth:0, opacity:img?getComputedStyle(img).opacity:'',
                cls:img?img.className:'', cards:document.querySelectorAll('#library-grid .chart-card').length};
    }""")
    check("[%s] saved IDB cover is visible on library card" % label,
          saved_cover["w"] == 8 and saved_cover["opacity"] == "1" and "loaded" in saved_cover["cls"],
          saved_cover)

    big = page.evaluate("""async () => {
        function make(n,v){const u=new Uint8Array(n);for(let i=0;i<n;i++)u[i]=(i+v)&255;return u.buffer;}
        function hash(buf){const u=new Uint8Array(buf);let h=2166136261;for(let i=0;i<u.length;i++){h^=u[i];h=Math.imul(h,16777619);}return (h>>>0);}
        const files=[{name:'a.json',data:make(1100000,1)},{name:'b.bin',data:make(2500000,2)},
                     {name:'zero.dat',data:new ArrayBuffer(0)}];
        const progress=[];
        const rec={id:'test:big',name:'Big Test',bytes:3600000,createdAt:Date.now(),source:'local',files:files};
        const saved=await APP.idb.storeRecord(rec,{chunkBytes:1048576,onProgress:(d,t)=>progress.push([d,t])});
        const list=await APP.idb.list();
        const full=await APP.idb.hydrate(saved);
        return {hasFiles:Object.prototype.hasOwnProperty.call(saved,'files'),
                chunks:saved.manifest.map(x=>x.chunks), progress, count:list.length,
                metaSmall:list.every(x=>!Object.prototype.hasOwnProperty.call(x,'files')),
                same:files.map((f,i)=>hash(f.data)===hash(full.files[i].data)),
                equal:files.map((f,i)=>f.data.byteLength===full.files[i].data.byteLength)};
    }""")
    check("[%s] chunked save stores only a small metadata primary" % label,
          not big["hasFiles"] and big["metaSmall"] and big["chunks"] == [2, 3, 1], big)
    check("[%s] chunked save exposes all progress and hydrates exact bytes" % label,
          big["progress"] and big["progress"][-1] == [6, 6] and all(big["same"]) and all(big["equal"]),
          big)

    # A page unload in the middle of overwriting an existing record must leave
    # the old generation completely intact, not a half-swapped record.
    setup = page.evaluate("""async () => {
        await APP.idb.del('test:big');
        await APP.idb.del('test:cover');
        const a=new Uint8Array(1500000).fill(7);
        const s=await APP.idb.storeRecord({id:'test:resume',name:'Old Version',files:[{name:'old.bin',data:a.buffer}],createdAt:1},{chunkBytes:1048576});
        return {gen:s.generation};
    }""")
    page.evaluate("""() => {
        const u=new Uint8Array(8*1048576); for(let i=0;i<u.length;i++)u[i]=i&255;
        APP.idb.storeRecord({id:'test:resume',name:'New Version',files:[{name:'new.bin',data:u.buffer}],createdAt:2},
          {chunkBytes:1048576,yieldMs:80,onProgress:(d)=>{if(d===2)setTimeout(()=>location.reload(),0);}}).catch(()=>{});
    }""")
    page.wait_for_timeout(1400)
    page.wait_for_load_state("domcontentloaded")
    after_reload = page.evaluate("""async () => {
        const meta=await APP.idb.get('test:resume');
        const full=await APP.idb.hydrate(meta);
        return {name:meta.name,gen:meta.generation,len:full.files[0].data.byteLength,
                first:new Uint8Array(full.files[0].data)[0], keys:await APP.idb.keys(),
                listed:(await APP.idb.list()).map(x=>x.id)};
    }""")
    check("[%s] reload during overwrite keeps the old record readable" % label,
          after_reload["name"] == "Old Version" and after_reload["len"] == 1500000 and
          after_reload["first"] == 7 and after_reload["gen"] == setup["gen"] and
          after_reload["listed"].count("test:resume") == 1, after_reload)

    overwritten = page.evaluate("""async () => {
        const u=new Uint8Array(8*1048576); for(let i=0;i<u.length;i++)u[i]=i&255;
        const saved=await APP.idb.storeRecord({id:'test:resume',name:'New Version',files:[{name:'new.bin',data:u.buffer}],createdAt:2},{chunkBytes:1048576});
        const full=await APP.idb.hydrate(saved);
        const keys=await new Promise((resolve,reject)=>{
            const r=indexedDB.open('sim-phi-phira',1);
            r.onsuccess=()=>{const db=r.result,t=db.transaction('charts','readonly');const q=t.objectStore('charts').getAllKeys();
                q.onsuccess=()=>{db.close();resolve(q.result)};t.onerror=()=>reject(t.error)};
            r.onerror=()=>reject(r.error);
        });
        return {name:saved.name,len:full.files[0].data.byteLength,first:new Uint8Array(full.files[0].data)[0],
                internal:keys.filter(k=>String(k).indexOf('__spp_internal__:')===0).length};
    }""")
    check("[%s] successful overwrite cleans old chunks/staging" % label,
          overwritten["name"] == "New Version" and overwritten["len"] == 8 * 1048576 and
          overwritten["first"] == 0 and overwritten["internal"] == 8, overwritten)

    # Every card on the page queues its cover immediately (including off-screen
    # ones); it must not depend on IntersectionObserver or a user tap.
    eager = page.evaluate("""async () => {
        window.__imgCalls=0;
        const cv=document.createElement('canvas');cv.width=8;cv.height=8;
        cv.getContext('2d').fillRect(0,0,8,8);const du=cv.toDataURL();
        window.__origList=APP.phira.list;
        window.__origImg=APP.phira.imageBlobUrl;
        window.__origLan=APP.phira.isLan; window.__origReady=APP.lan.ready;
        APP.phira.list=async()=>({count:18,results:Array.from({length:18},(_,i)=>({
            id:i+1,name:'Mock '+i,illustration:'https://example.invalid/'+i+'.png',level:'IN',rating:1,charter:'t'}))});
        APP.phira.imageBlobUrl=function(){window.__imgCalls++;return Promise.resolve(du)};
        APP.phira.isLan=function(){return true}; APP.lan.ready=function(){return true};
        APP.phiraUI.reload(); await new Promise(r=>setTimeout(r,800));
        const imgs=[...document.querySelectorAll('#phira-grid img')];
        return {cards:document.querySelectorAll('#phira-grid .chart-card').length,calls:window.__imgCalls,
                loaded:imgs.filter(x=>x.classList.contains('loaded')&&x.naturalWidth>0).length,
                scrollY:window.scrollY,
                total:document.getElementById('phira-total').textContent,
                pageinfo:document.getElementById('phira-pageinfo').textContent};
    }""")
    check("[%s] all off-screen chart covers load without a tap" % label,
          eager["cards"] == 18 and eager["calls"] == 18 and eager["loaded"] == 18, eager)
    check("[%s] Phira list shows one combined result statistic" % label,
          eager["pageinfo"] == "" and eager["total"] == "共 18 首曲谱", eager)

    # Shared document, but each tab owns its own scroll position.
    scrolls = page.evaluate("""async () => {
        const p=document.getElementById('page-player'),l=document.getElementById('page-library');
        const a=document.createElement('div');a.style.height='1800px';p.appendChild(a);
        const b=document.createElement('div');b.style.height='1800px';l.appendChild(b);
        APP.switchTab('player'); await new Promise(r=>setTimeout(r,60)); window.scrollTo(0,260);
        await new Promise(r=>setTimeout(r,60)); APP.switchTab('library'); await new Promise(r=>setTimeout(r,60));
        window.scrollTo(0,680); await new Promise(r=>setTimeout(r,60));
        const libBefore=window.scrollY; APP.switchTab('player'); await new Promise(r=>setTimeout(r,140));
        const playerAfter=window.scrollY; APP.switchTab('library'); await new Promise(r=>setTimeout(r,140));
        return {libBefore,playerAfter,libAfter:window.scrollY};
    }""")
    check("[%s] tab scroll positions are independent" % label,
          abs(scrolls["playerAfter"] - 260) <= 2 and abs(scrolls["libAfter"] - scrolls["libBefore"]) <= 2 and
          scrolls["libBefore"] > 300, scrolls)

    check("[%s] no page errors in storage/UI test" % label, not errors, errors[:2])
    ctx.close()


def seed_filebridge(page):
    page.evaluate("""async () => {
        await new Promise((resolve,reject)=>{
            const r=indexedDB.open('filebridge',1);
            r.onupgradeneeded=()=>{const st=r.result.createObjectStore('nodes',{keyPath:'id'});st.createIndex('parent','parent',{unique:false});};
            r.onsuccess=()=>{const db=r.result,t=db.transaction('nodes','readwrite'),s=t.objectStore('nodes');
                s.put({id:'root',parent:null,name:'Local Files',type:'folder',createdAt:1,updatedAt:1});
                s.put({id:'keep',parent:'root',name:'keep.txt',type:'file',mime:'text/plain',size:5,
                       blob:new Blob(['keep!']),createdAt:1,updatedAt:1});
                t.oncomplete=()=>{db.close();resolve()};t.onerror=()=>reject(t.error);};
            r.onerror=()=>reject(r.error);
        });
    }""")


def fb_state(page):
    return page.evaluate("""async () => {
        const version=await new Promise((resolve,reject)=>{const r=indexedDB.open('filebridge');r.onsuccess=()=>{const db=r.result;const v=db.version;db.close();resolve(v)};r.onerror=()=>reject(r.error)});
        const keep=await new Promise((resolve,reject)=>{const r=indexedDB.open('filebridge',1);r.onsuccess=()=>{const db=r.result,q=db.transaction('nodes','readonly').objectStore('nodes').get('keep');q.onsuccess=async()=>{const n=q.result;const txt=n&&n.blob?await n.blob.text():n&&n.parts?await new Blob(n.parts).text():null;db.close();resolve(txt)};q.onerror=()=>reject(q.error)};r.onerror=()=>reject(r.error)});
        return {version,keep,charts:(await APP.filebridge.listCharts()).map(x=>x.name)};
    }""")


def test_filebridge(browser, url, label):
    ctx = context(browser)
    page = ctx.new_page()
    errors, logs = [], []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.on("console", lambda m: logs.append(m.type + ": " + m.text))
    page.goto(url.as_uri())
    page.wait_for_timeout(200)
    page.evaluate("() => { window.__realSync=APP.phiraUI.syncFromFileBridge; APP.phiraUI.syncFromFileBridge=function(){return Promise.resolve(0)}; }")
    seed_filebridge(page)

    primitives = page.evaluate("""async () => {
        const b1=new Blob(['hello']),b2=new Blob(['hello']),b3=new Blob(['hello!']);
        const r1=await APP.filebridge.saveZip('Folder/Chart:One.zip',b1);
        const r2=await APP.filebridge.saveZip('Folder/Chart:One.zip',b2);
        const r3=await APP.filebridge.saveZip('Folder/Chart:One.zip',b3);
        const items=await APP.filebridge.listCharts();
        const first=items.find(x=>x.name===r1.name);
        return {r1,r2,r3,names:items.map(x=>x.name).sort(),
                firstParts:first?first.parts.length:0,firstHasBlob:!!(first&&first.blob),
                firstText:first?await APP.filebridge.blobOf(first).text():null};
    }""")
    check("[%s] FileBridge creates root/sim-phi-charts with safe sanitized names" % label,
          primitives["r1"]["folderName"] == "sim-phi-charts" and primitives["r1"]["name"].endswith("_One.zip"),
          primitives["r1"])
    check("[%s] identical zip is deduplicated, different bytes get unique name" % label,
          primitives["r2"]["existed"] and primitives["r2"]["nodeId"] == primitives["r1"]["nodeId"] and
          not primitives["r3"]["existed"] and primitives["r3"]["name"] != primitives["r1"]["name"] and
          primitives["firstParts"] >= 1 and not primitives["firstHasBlob"], primitives)
    state1 = fb_state(page)
    check("[%s] unrelated filebridge file and DB version stay intact" % label,
          state1["version"] == 1 and state1["keep"] == "keep!" and "keep.txt" not in state1["charts"], state1)

    large = page.evaluate("""async () => {
        const n=9*1024*1024+123; const u=new Uint8Array(n); for(let i=0;i<n;i++)u[i]=(i*31)&255;
        const blob=new Blob([u],{type:'application/zip'});
        const first=await APP.filebridge.saveZip('large-chart.zip',blob);
        const second=await APP.filebridge.saveZip('large-chart.zip',blob);
        const node=await APP.filebridge.get(first.nodeId);
        const back=await APP.filebridge.blobOf(node).arrayBuffer();
        const v=new Uint8Array(back);
        return {first,second,parts:node.parts?node.parts.length:0,hasBlob:!!node.blob,
                size:node.size,backSize:back.byteLength,firstByte:v[0],lastByte:v[v.length-1]};
    }""")
    check("[%s] large zip is stored as multiple FileBridge parts and deduped" % label,
          large["first"]["existed"] is False and large["second"]["existed"] is True and
          large["parts"] == 3 and not large["hasBlob"] and large["size"] == 9 * 1024 * 1024 + 123 and
          large["backSize"] == large["size"] and large["firstByte"] == 0 and large["lastByte"] == 198,
          large)

    z1, z2, z3 = make_zip("FileBridge Test"), make_zip("FileBridge Test Edited", "v2"), make_zip("Auto Save Test")
    sync1 = page.evaluate("""async(z1) => {
        await APP.idb.clear();
        const bin=atob(z1),u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);
        await APP.filebridge.saveZip('manual.zip',new Blob([u],{type:'application/zip'}));
        const n=await window.__realSync();
        return {n,list:(await APP.idb.list()).map(x=>({id:x.id,name:x.name,fb:x.filebridge,manifest:x.manifest}))};
    }""", z1)
    check("[%s] sync imports a zip placed directly in FileBridge" % label,
          sync1["n"] == 1 and len(sync1["list"]) == 1 and sync1["list"][0]["name"] == "FileBridge Test" and
          sync1["list"][0]["fb"]["fileName"] == "manual.zip", sync1)
    original_id = sync1["list"][0]["id"] if sync1["list"] else ""

    sync2 = page.evaluate("""async(z2) => {
        const f=(await APP.filebridge.listCharts()).find(x=>x.name==='manual.zip');
        const bin=atob(z2),u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);
        const z=new Blob([u],{type:'application/zip'});
        await new Promise((resolve,reject)=>{const r=indexedDB.open('filebridge',1);r.onsuccess=()=>{
            const db=r.result,t=db.transaction('nodes','readwrite'),s=t.objectStore('nodes');const g=s.get(f.id);
            g.onsuccess=()=>{const n=g.result;delete n.blob;n.parts=[z];n.size=z.size;n.updatedAt=n.updatedAt+1000;s.put(n)};
            t.oncomplete=()=>{db.close();resolve()};t.onerror=()=>reject(t.error)};r.onerror=()=>reject(r.error)});
        const n=await window.__realSync();
        return {n,list:(await APP.idb.list()).map(x=>({id:x.id,name:x.name,fb:x.filebridge}))};
    }""", z2)
    check("[%s] editing a chart zip in FileBridge updates the matching local record" % label,
          sync2["n"] == 1 and len(sync2["list"]) == 1 and sync2["list"][0]["id"] == original_id and
          sync2["list"][0]["name"] == "FileBridge Test Edited", sync2)

    auto = page.evaluate("""async(z3) => {
        const bin=atob(z3),u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);
        const saved=await APP.phiraUI.importZipBuffer(u.buffer,null,()=>{},{skipLoad:true,fileName:'Imported By User.zip'});
        const full=await APP.idb.hydrate(saved);
        const info=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(r.result);r.onerror=()=>reject(r.error);r.readAsText(new Blob([full.files.find(f=>f.name==='info.yml').data]))});
        return {id:saved.id,manifest:saved.manifest.length,fb:saved.filebridge,info,
                charts:(await APP.filebridge.listCharts()).map(x=>x.name)};
    }""", z3)
    check("[%s] normal import auto-saves the original zip into FileBridge" % label,
          auto["manifest"] == 2 and "Imported By User.zip" in auto["charts"] and
          auto["fb"] and auto["info"].find("Auto Save Test") >= 0, auto)
    state2 = fb_state(page)
    check("[%s] after writes FileBridge remains v1 and unrelated file untouched" % label,
          state2["version"] == 1 and state2["keep"] == "keep!", state2)
    check("[%s] auto-save/sync never failed in this test" % label,
          not [x for x in logs if "FileBridge" in x or "filebridge" in x and ("failed" in x or "error" in x)],
          [x for x in logs if "filebridge" in x.lower()][:3])
    check("[%s] no page errors in FileBridge test" % label, not errors, errors[:2])
    ctx.close()


def test_duplicate_identity(browser, url, label):
    ctx = context(browser)
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(url.as_uri())
    page.wait_for_timeout(250)
    page.evaluate("() => { window.__realSync=APP.phiraUI.syncFromFileBridge; APP.phiraUI.syncFromFileBridge=function(){return Promise.resolve(0)}; }")
    seed_filebridge(page)

    z1 = make_zip("Dup Test")
    z2 = make_multi_chart_zip("Dup Test")
    versions = page.evaluate("""async ([z1,z2]) => {
        function toBuf(z){const bin=atob(z),u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);return u.buffer;}
        await APP.idb.clear();
        const hint={id:901,name:'Dup Test'};
        await APP.phiraUI.importZipBuffer(toBuf(z1),hint,()=>{},{skipLoad:true});
        await APP.phiraUI.importZipBuffer(toBuf(z2),hint,()=>{},{skipLoad:true});
        const before=(await APP.idb.list()).map(x=>({id:x.id,fb:x.filebridge&&x.filebridge.fileName}));
        const charts=(await APP.filebridge.listCharts()).map(x=>x.name).sort();
        const n=await window.__realSync();
        const after=(await APP.idb.list()).map(x=>({id:x.id,name:x.name,phiraId:x.phiraId,
            fb:x.filebridge&&x.filebridge.fileName}));
        await APP.libraryUI.refresh();
        await new Promise(r=>setTimeout(r,80));
        return {before,charts,n,after,
            badge:document.getElementById('lib-count').textContent,
            total:document.getElementById('library-total').textContent,
            cards:document.querySelectorAll('#library-grid .chart-card').length};
    }""", [z1, z2])
    check("[%s] re-downloaded chart versions stay one local record" % label,
          len(versions["before"]) == 1 and len(versions["charts"]) == 2 and
          len(versions["after"]) == 1 and versions["after"][0]["id"] == "phira:901" and
          versions["after"][0]["fb"].endswith(" (1).zip"), versions)
    check("[%s] library badge, total and cards use the same deduped count" % label,
          versions["badge"] == "1" and "共 1 首曲谱" in versions["total"] and
          versions["cards"] == 1, versions)

    repair = page.evaluate("""async () => {
        await APP.idb.clear();
        const enc=s=>new TextEncoder().encode(s);
        function files(name){return [
            {name:'info.yml',data:enc('name: '+name+'\\n').buffer},
            {name:'chart.json',data:enc('{"judgeLineList":[]}').buffer}];}
        const fb={folderId:'f',fileId:'fb-902',fileName:'phira-902-Repair.zip',size:10,updatedAt:20};
        await APP.idb.storeRecord({id:'local:r1',phiraId:'902',name:'Repair A',
            files:files('Repair A'),filebridge:fb,createdAt:1});
        await APP.idb.storeRecord({id:'local:r2',phiraId:'902',name:'Repair B',
            files:files('Repair B'),filebridge:fb,createdAt:2});
        await window.__realSync();
        const after=await APP.idb.list();
        const rec=after.find(x=>x.id==='phira:902');
        const full=rec?await APP.idb.hydrate(rec):null;
        return {ids:after.map(x=>x.id).sort(),
                files:full&&full.files?full.files.length:0};
    }""")
    check("[%s] sync collapses pre-existing duplicate records and keeps their data" % label,
          repair["ids"] == ["phira:901", "phira:902"] and repair["files"] == 2, repair)
    check("[%s] no page errors in duplicate-identity test" % label, not errors, errors[:2])
    ctx.close()


def test_engine_load(browser):
    ctx = context(browser)
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(SRC.as_uri())
    page.wait_for_timeout(350)
    page.evaluate("() => { APP.phiraUI.syncFromFileBridge = function(){ return Promise.resolve(0); }; }")
    z = make_engine_zip("Full Chain Test")
    result = page.evaluate("""async (z) => {
        window.__importStatuses=[];
        const bin=atob(z),u=new Uint8Array(bin.length);for(let i=0;i<bin.length;i++)u[i]=bin.charCodeAt(i);
        try {
            const rec=await APP.phiraUI.importZipBuffer(u.buffer,null,function(s){window.__importStatuses.push(s);},{fileName:'full-chain.zip'});
            const meta=await APP.idb.get(rec.id);
            return {ok:true,id:rec.id,current:APP.state.currentRecord&&APP.state.currentRecord.id,
                    selected:hook.selectchart.value,optionCount:hook.selectchart.options.length,
                    manifest:meta.manifest||null,hasFiles:Object.prototype.hasOwnProperty.call(meta,'files'),
                    statuses:window.__importStatuses,charts:(await APP.filebridge.listCharts()).map(x=>x.name)};
        } catch(e) { return {ok:false,error:String((e&&e.stack)||e),statuses:window.__importStatuses}; }
    }""", z)
    check("full download/import -> FileBridge -> chunked IDB -> engine load works",
          result.get("ok") and result["current"] == result["id"] and
          result["selected"] == "chart.json" and result["optionCount"] >= 1 and
          result["manifest"] and not result["hasFiles"] and
          any("写入本地" in x for x in result["statuses"]) and
          any("载入" in x for x in result["statuses"]) and "full-chain.zip" in result["charts"], result)
    check("full chain load has no page errors", not errors, errors[:2])
    ctx.close()


def test_binary_progress(browser):
    """Exercise the real A-side WS module with a streaming binary response."""
    import sys
    import threading
    from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
    sys.path.insert(0, str(BASE / "ab" / "server-B"))
    import ws_tunnel

    body = (bytes(range(256)) * (24 * 1024))  # 6 MiB, > 64 KiB binary threshold

    class Backend(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *a):
            pass
        def do_GET(self):
            if self.path.startswith("/api/file"):
                self.send_response(200)
                self.send_header("Content-Type", "application/zip")
                self.send_header("Content-Length", str(len(body)))
                self.end_headers()
                self.wfile.write(body)
            else:
                self.send_response(404)
                self.send_header("Content-Length", "0")
                self.end_headers()

    backend = ThreadingHTTPServer(("127.0.0.1", 0), Backend)
    backend.daemon_threads = True
    threading.Thread(target=backend.serve_forever, daemon=True).start()
    backend_port = backend.server_address[1]

    class Front(BaseHTTPRequestHandler):
        protocol_version = "HTTP/1.1"
        def log_message(self, *a):
            pass
        def do_GET(self):
            if ws_tunnel.try_upgrade(self, backend_port, timeout=30):
                return
            self.send_response(404)
            self.send_header("Content-Length", "0")
            self.end_headers()

    front = ThreadingHTTPServer(("127.0.0.1", 0), Front)
    front.daemon_threads = True
    threading.Thread(target=front.serve_forever, daemon=True).start()
    port = front.server_address[1]
    ctx = context(browser)
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    try:
        page.goto(SRC.as_uri())
        page.wait_for_timeout(350)
        page.evaluate("() => { APP.phiraUI.syncFromFileBridge = function(){ return Promise.resolve(0); }; }")
        result = page.evaluate("""async (port) => {
            APP.phira.state.host='127.0.0.1'; APP.phira.state.port=port; APP.phira.state.connected=true;
            const progress=[];
            try {
                const buf=await APP.phira.fetchBinary('https://example.invalid/test.zip',(loaded,total)=>progress.push([loaded,total]));
                const u=new Uint8Array(buf);
                return {ok:true,len:buf.byteLength,progressLen:progress.length,last:progress[progress.length-1],
                        first:u[0],lastByte:u[u.length-1],monotonic:progress.every((p,i)=>i===0||p[0]>=progress[i-1][0])};
            } catch(e) { return {ok:false,error:String((e&&e.stack)||e),progressLen:progress.length}; }
        }""", port)
        check("binary tunnel streams a 6 MiB response with progressive callbacks",
              result.get("ok") and result["len"] == len(body) and result["progressLen"] >= 4 and
              result["last"] == [len(body), len(body)] and result["first"] == 0 and
              result["lastByte"] == 255 and result["monotonic"], result)
        check("binary tunnel progress test has no page errors", not errors, errors[:2])
    finally:
        ctx.close()
        front.shutdown(); front.server_close()
        backend.shutdown(); backend.server_close()


def fetch_chart_blobs(page):
    return page.evaluate("""async () => {
        const files=await APP.filebridge.listCharts();
        const out=[];
        for(const f of files){
            const b=APP.filebridge.blobOf(f);
            const data=await new Promise((resolve,reject)=>{const r=new FileReader();r.onload=()=>resolve(String(r.result).split(',')[1]);r.onerror=()=>reject(r.error);r.readAsDataURL(b)});
            out.push({name:f.name,data});
        }
        return out;
    }""")


def test_migration(browser, page_url, dist_label):
    ctx = context(browser)
    page = ctx.new_page()
    errors = []
    page.on("pageerror", lambda e: errors.append(str(e)))
    page.goto(page_url.as_uri())
    page.wait_for_timeout(300)
    seed_filebridge(page)
    seeded = page.evaluate("""async () => {
        await APP.idb.clear();
        const enc=s=>new TextEncoder().encode(s);
        const oldFiles=[{name:'info.yml',data:enc('name: Old LAN Chart\\ncharter: oldcharter\\n').buffer},
                        {name:'chart.json',data:enc(JSON.stringify({META:{RPEVersion:1},judgeLineList:[]})).buffer}];
        await APP.idb.put({id:'phira:1001',source:'phira',phiraId:'1001',name:'Old LAN Chart',files:oldFiles,
                           chartFile:'chart.json',audioFile:null,imageFile:null,bytes:120,createdAt:1700000000000,sessionId:'old'});
        const newFiles=[{name:'info.yml',data:enc('name: Chunked LAN Chart\\ncharter: newcharter\\n').buffer},
                        {name:'chart.json',data:enc(JSON.stringify({META:{RPEVersion:1},judgeLineList:[]})).buffer}];
        await APP.idb.storeRecord({id:'local:migrate-test',source:'local',phiraId:null,name:'Chunked LAN Chart',files:newFiles,
                                   chartFile:'chart.json',bytes:150,createdAt:1700000001000,sessionId:'old'},{chunkBytes:64});
        return (await APP.idb.list()).map(x=>x.name);
    }""")
    check("[%s] seeded both legacy and chunked local records" % dist_label, len(seeded) == 2, seeded)
    page.locator("#migrate-rescan").click()
    page.wait_for_timeout(500)
    scan = page.evaluate("() => ({rows:document.querySelectorAll('.migrate-row').length,del:document.getElementById('migrate-delete').disabled})")
    check("[%s] migration page scans local DB and disables delete first" % dist_label,
          scan["rows"] == 2 and scan["del"] is True, scan)
    page.locator("#migrate-start").click()
    st = wait_status(page, ["迁移完成", "迁移结束"], 30000)
    check("[%s] migration completes for both old and new local formats" % dist_label, "迁移完成" in st, st)

    once = page.evaluate("""async () => ({names:(await APP.filebridge.listCharts()).map(x=>x.name).sort(),
        rows:[...document.querySelectorAll('.migrate-badge')].map(x=>x.textContent), del:document.getElementById('migrate-delete').disabled})""")
    blobs = fetch_chart_blobs(page)
    archived = {}
    for item in blobs:
        raw = base64.b64decode(item["data"])
        with zipfile.ZipFile(io.BytesIO(raw), "r") as z:
            archived[item["name"]] = {n: z.read(n).decode("utf-8") for n in z.namelist()}
    ok_zip = (len(blobs) == 2 and
              any("Old LAN Chart" in v.get("info.yml", "") for v in archived.values()) and
              any("Chunked LAN Chart" in v.get("info.yml", "") for v in archived.values()) and
              all("chart.json" in v for v in archived.values()))
    check("[%s] migrated archives are valid zips with preserved metadata/files" % dist_label, ok_zip, archived)
    check("[%s] delete becomes available only after all records migrated" % dist_label,
          once["del"] is False and all("已迁移" in x for x in once["rows"]), once)

    page.locator("#migrate-start").click()
    st2 = wait_status(page, ["迁移完成", "迁移结束"], 30000)
    twice = page.evaluate("async() => ({names:(await APP.filebridge.listCharts()).map(x=>x.name).sort(), rows:[...document.querySelectorAll('.migrate-badge')].map(x=>x.textContent)})")
    check("[%s] rerun is idempotent (deterministic zip -> dedupe)" % dist_label,
          "迁移完成" in st2 and len(twice["names"]) == len(once["names"]) and all("已存在" in x for x in twice["rows"]), twice)

    page.locator("#migrate-delete").click()
    check("[%s] delete shows inline confirmation" % dist_label,
          page.locator("#migrate-delete-confirm").is_visible() and page.locator("#app-modal").count() == 0)
    page.locator("#migrate-delete-no").click()
    still = page.evaluate("async()=>({old:(await APP.idb.list()).length, confirm:!document.getElementById('migrate-delete-confirm').classList.contains('hidden')})")
    check("[%s] cancelling delete keeps old DB" % dist_label, still["old"] == 2 and not still["confirm"], still)

    page.locator("#migrate-delete").click()
    page.locator("#migrate-delete-yes").click()
    st3 = wait_status(page, ["旧曲库已删除", "未删除旧曲库"], 15000)
    after = page.evaluate("""async () => ({dbs:(await indexedDB.databases()).map(x=>x.name+':'+x.version), status:document.getElementById('migrate-status').textContent})""")
    fb_after = fb_state(page)
    check("[%s] confirmed delete removes only sim-phi-phira, FileBridge stays intact" % dist_label,
          "旧曲库已删除" in st3 and all(not x.startswith("sim-phi-phira:") for x in after["dbs"]) and
          fb_after["version"] == 1 and fb_after["keep"] == "keep!" and len(fb_after["charts"]) == 2, after)
    check("[%s] no page errors on migration page" % dist_label, not errors, errors[:2])
    ctx.close()


def test_migration_partial_failure(browser):
    ctx = context(browser)
    page = ctx.new_page()
    page.goto(MIG.as_uri())
    page.wait_for_timeout(250)
    # One valid legacy record and one record that cannot be exported.
    page.evaluate("""async () => {
        await APP.idb.clear();
        const enc=s=>new TextEncoder().encode(s);
        await APP.idb.put({id:'phira:7',source:'phira',phiraId:'7',name:'Valid Chart',
            files:[{name:'info.yml',data:enc('name: Valid Chart\\n').buffer},{name:'chart.json',data:enc('{"META":{"RPEVersion":1},"judgeLineList":[]}').buffer}],
            bytes:10,createdAt:1700000000000});
        await APP.idb.put({id:'local:broken',source:'local',name:'Broken Record',bytes:10,createdAt:1700000001000});
    }""")
    page.locator("#migrate-rescan").click()
    page.wait_for_timeout(450)
    page.locator("#migrate-start").click()
    st = wait_status(page, ["迁移结束", "迁移完成"], 15000)
    state = page.evaluate("""async () => ({badges:[...document.querySelectorAll('.migrate-badge')].map(x=>x.textContent),
        del:document.getElementById('migrate-delete').disabled, old:(await APP.idb.list()).length,
        fb:(await APP.filebridge.listCharts()).map(x=>x.name)})""")
    check("partial failure keeps delete disabled and old DB records intact",
          "迁移结束" in st and state["del"] is True and state["old"] == 2 and len(state["fb"]) == 1 and
          "失败" in state["badges"], state)
    ctx.close()


def test_skin(browser):
    for no_audio in (False, True):
        ctx = context(browser)
        page = ctx.new_page()
        logs, errors = [], []
        page.on("console", lambda m: logs.append(m.type + ": " + m.text))
        page.on("pageerror", lambda e: errors.append(str(e)))
        if no_audio:
            page.add_init_script("""(() => {const kill=(name)=>{try{Object.defineProperty(window,name,{configurable:true,get(){return undefined},set(){}})}catch(e){}};kill('AudioContext');kill('webkitAudioContext');})();""")
        page.goto((BASE / "ab" / "client-A" / "index.html").as_uri())
        applied = False
        for _ in range(40):
            page.wait_for_timeout(250)
            if page.evaluate("() => window.__phiraSkinApplied === true"):
                applied = True
                break
        info = page.evaluate("""async () => {
            await new Promise(r=>setTimeout(r,900));
            const nr=window.hook&&hook.noteRender; if(!nr)return {ok:false};
            const names=['Tap','TapHL','Drag','DragHL','Flick','FlickHL','HoldHead','Hold','HoldEnd','HoldHeadHL','HoldHL','HoldEndHL'];
            const before={}; names.forEach(n=>before[n]=nr.note[n]);
            const fxBefore=nr.hitFX&&nr.hitFX.Perfect;
            await new Promise(r=>setTimeout(r,1700));
            const stable=names.every(n=>nr.note[n]===before[n]) && nr.hitFX&&nr.hitFX.Perfect===fxBefore;
            return {ok:true,placed:names.filter(n=>!!before[n]).length,stable,
                    flag:window.__phiraSkinApplied===true,hasFx:!!(nr.hitFX&&nr.hitFX.Perfect)};
        }""")
        tag = "no-audio" if no_audio else "normal"
        skin_fail = [x for x in logs if "skin failed" in x.lower()]
        check("skin applies reliably (%s) and does not get overwritten" % tag,
              applied and info.get("ok") and info.get("placed") == 12 and info.get("stable") and
              info.get("flag") and info.get("hasFx") and not skin_fail, info)
        if not no_audio:
            check("normal skin load has no page errors", not errors, errors[:2])
        ctx.close()


def main():
    only_dist = "--dist" in sys.argv
    targets = [("dist", DIST)] if only_dist else [("src", SRC), ("dist", DIST)]
    with sync_playwright() as pw:
        browser = launch(pw)
        for label, target in targets:
            test_storage_and_ui(browser, target, label)
            test_filebridge(browser, target, label)
            test_duplicate_identity(browser, target, label)
        test_engine_load(browser)
        test_binary_progress(browser)
        test_skin(browser)
        if not only_dist:
            test_migration(browser, MIG, "migrate-src")
            test_migration(browser, MIG_DIST, "migrate-dist")
        else:
            test_migration(browser, MIG_DIST, "migrate-dist")
        test_migration_partial_failure(browser)
        browser.close()

    failed = [name for name, ok in RESULTS if not ok]
    print("\n%d/%d checks passed" % (len(RESULTS) - len(failed), len(RESULTS)))
    if failed:
        print("FAILED:")
        for name in failed:
            print("  - " + safe(name))
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
