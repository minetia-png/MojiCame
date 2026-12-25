// モジカメ（Issue #73）の画面。決まりは core.js（window.CL_MOJI）。
// 設定（API キーを含む）・写真・読み取った記録は、この端末のブラウザの IndexedDB（crypto_lab_mojicame）にだけ置く。
// AI へはこのブラウザから Anthropic の API へ直接送る（「🔎 読み取る」「読み直す」を押したときだけ）。
// IndexedDB・写真の縮め方・最新か確かめる・iPhone のアイコンは、たびすけ（travel/app.js）を元にした（2026-12-05）。
"use strict";
(function () {
  const C = window.CL_MOJI;
  const M = window.CL_CLAUDE;   // モデルの系統と版（claude_models.js）
  const $ = (id) => document.getElementById(id);
  const esc = C.esc;

  // ---- IndexedDB（kv・photos・records）。開けないときは開いている間だけ覚える ----
  const DB_NAME = "crypto_lab_mojicame";
  const STORES = ["kv", "photos", "records"];
  const mem = Object.fromEntries(STORES.map((s) => [s, new Map()]));
  let dbp = null, memOnly = false;
  function db() {
    if (!dbp) {
      dbp = new Promise((resolve, reject) => {
        if (!window.indexedDB) { reject(new Error("IndexedDB がありません")); return; }
        const req = indexedDB.open(DB_NAME, 1);
        req.onupgradeneeded = () => {
          const d = req.result;
          if (!d.objectStoreNames.contains("kv")) d.createObjectStore("kv");
          for (const s of STORES.slice(1)) if (!d.objectStoreNames.contains(s)) d.createObjectStore(s, { keyPath: "id" });
        };
        req.onsuccess = () => resolve(req.result);
        req.onerror = () => reject(req.error);
        req.onblocked = () => reject(new Error("IndexedDB が開けません（ほかのタブが使っています）"));
        // iPhone の Safari で open の返事が来ないことがある（ゲーム工房 #38）。4 秒で見切る
        setTimeout(() => reject(new Error("IndexedDB の返事がありません")), 4000);
      }).catch((e) => { memOnly = true; throw e; });
    }
    return dbp;
  }
  async function tx(store, mode, fn) {
    let d;
    try { d = await db(); } catch (e) { return undefined; }
    return new Promise((resolve, reject) => {
      const t = d.transaction(store, mode);
      const r = fn(t.objectStore(store));
      t.oncomplete = () => resolve(r && "result" in r ? r.result : undefined);
      // 1 つの書き込みが失敗したときは t.error がまだ null のことがある。null で断ると、知らせが「null」になる（#82）
      t.onerror = (ev) => reject(t.error || (ev && ev.target && ev.target.error) || new Error("この端末に書き込めませんでした（IndexedDB）"));
      t.onabort = () => reject(t.error || new Error("この端末への書き込みが取り消されました（IndexedDB）"));
    });
  }
  const keyOf = (store, v, k) => (store === "kv" ? k : v.id);
  async function put(store, v, k) {
    mem[store].set(keyOf(store, v, k), v);
    await tx(store, "readwrite", (s) => (store === "kv" ? s.put(v, k) : s.put(v)));
  }
  async function get(store, k) {
    const v = await tx(store, "readonly", (s) => s.get(k));
    return memOnly ? mem[store].get(k) : v;
  }
  async function del(store, k) {
    mem[store].delete(k);
    await tx(store, "readwrite", (s) => s.delete(k));
  }
  async function all(store) {
    const v = await tx(store, "readonly", (s) => s.getAll());
    return memOnly ? [...mem[store].values()] : v || [];
  }

  // ---- 状態 ----
  let settings = { apiKey: "", model: C.DEFAULT_MODEL, modelV: M.MODEL_V };
  let spend = { usd: 0, calls: 0 };
  let records = [];
  let staged = [];         // よみとるの写真（まだ記録にしていない）: { id, blob, url, src, more }（src は動画から取り出したとき "video"。#181。more は同じページの補うこまの blob。#194）
  let busy = false;
  let vidJob = null;       // 動画からページを取り出している間: { stop }（#181）
  let vidSens = "normal";
  let vidMore = "on";      // 1 ページに補うこまを添えるか（C.VIDEO_MORE。#194）
  const ui = { tab: "read", kind: "auto", q: "", sort: "new", filter: "all", open: null, mode: "struct" };

  // ---- 写真 ----
  const urlCache = new Map();
  async function photoUrl(id) {
    if (urlCache.has(id)) return urlCache.get(id);
    const p = await get("photos", id);
    if (!p || !p.blob) return "";
    const u = URL.createObjectURL(p.blob);
    urlCache.set(id, u);
    return u;
  }
  async function loadBitmap(blob) {
    if (window.createImageBitmap) {
      try { return await createImageBitmap(blob, { imageOrientation: "from-image" }); } catch (e) { /* 下の形で */ }
    }
    return new Promise((resolve, reject) => {
      const u = URL.createObjectURL(blob);
      const img = new Image();
      img.onload = () => { resolve(img); setTimeout(() => URL.revokeObjectURL(u), 1000); };
      img.onerror = () => { URL.revokeObjectURL(u); reject(new Error("写真が読めませんでした（HEIC などはブラウザによって読めません）")); };
      img.src = u;
    });
  }
  /** 長い辺を max px にした JPEG。EXIF の向きはブラウザが直して描く（写真の位置などの EXIF は付かない）。 */
  async function resize(blob, max, quality) {
    const img = await loadBitmap(blob);
    const w0 = img.width, h0 = img.height;
    const k = Math.min(1, max / Math.max(w0, h0));
    const w = Math.max(1, Math.round(w0 * k)), h = Math.max(1, Math.round(h0 * k));
    const cv = document.createElement("canvas");
    cv.width = w; cv.height = h;
    const g = cv.getContext("2d");
    g.fillStyle = "#fff";
    g.fillRect(0, 0, w, h);
    g.drawImage(img, 0, 0, w, h);
    if (img.close) img.close();
    return new Promise((resolve, reject) => cv.toBlob((b) => (b ? resolve(b) : reject(new Error("写真を小さくできませんでした"))), "image/jpeg", quality));
  }
  function blobToBase64(b) {
    return new Promise((resolve, reject) => {
      const r = new FileReader();
      r.onload = () => resolve(String(r.result).replace(/^data:[^,]*,/, ""));
      r.onerror = () => reject(r.error);
      r.readAsDataURL(b);
    });
  }

  // ---- AI に送る ----
  /** 送る時に使うモデルの版（系統を選んでいれば、いちばん新しい版）。 */
  const pickModel = () => M.resolve(settings.model, settings.apiKey);
  async function callAi(o) {
    const model = o.model || await pickModel();   // 続きを頼む間も同じ版のまま（前の返事の考えは、同じモデルにしか返せない）
    const r = C.buildRequest(Object.assign({}, settings, { model }), o);
    let res;
    try {
      res = await fetch(r.url, { method: "POST", headers: r.headers, body: JSON.stringify(r.body), credentials: "omit", referrerPolicy: "no-referrer", cache: "no-store" });
    } catch (e) {
      throw new Error("AI に届きませんでした。ネットにつながっていないか、このページを配ったサイトの決まり（CSP）が Anthropic への通信を許していません: " + e.message);
    }
    const v = await res.json().catch(() => ({}));
    if (res.ok && v.usage) {
      spend = { usd: spend.usd + C.costOf(r.body.model, v.usage), calls: spend.calls + 1 };
      await put("kv", spend, "spend").catch(() => {});   // 使った額を残せなくても、届いた返事は捨てない（#82）
    }
    if (!res.ok) throw new Error("AI の返事がエラーでした（" + res.status + "）: " + ((v.error && v.error.message) || "（説明なし）"));
    const rep = C.readReply(v);
    if (rep.cut) throw new Error("AI の返事が長すぎて途中で切れました。写真を分けて読み取るか、「とくにほしい情報」でしぼってください");
    if (!rep.text.trim()) throw new Error("AI の返事に文がありませんでした");
    return rep.text;
  }
  /** 写真（{ blob, src, more } の並び。more は動画の補うこまの blob）を読み取って、そろえた結果を返す。 */
  async function readPhotos(photos, kind, wish, part, model) {
    if (!settings.apiKey) throw new Error("🔑 先に ⚙️ 設定で API キーを入れてください");
    const images = [];
    const jpeg = async (b) => ({ media: "image/jpeg", data: await blobToBase64(b) });
    for (const p of photos) {
      // 動画のページは、皿に置いたときの大きさ（長い辺 2400px まで）のまま送る。縮めると細かい字が消える（#194）
      const im = await jpeg(p.src === "video" ? p.blob : await resize(p.blob, C.IMAGE_SIDE, 0.85));
      im.more = [];
      for (const b of p.more || []) im.more.push(await jpeg(b));
      images.push(im);
    }
    const text = await callAi({ model, system: C.SYSTEM, maxTokens: C.MAX_TOKENS, messages: [{ role: "user", content: C.readContent(images, kind, wish, part) }] });
    return C.parseReply(text);
  }

  // ---- タブ ----
  function show(tab) {
    ui.tab = tab;
    for (const b of document.querySelectorAll(".tabs button")) b.classList.toggle("on", b.dataset.tab === tab);
    $("readView").hidden = tab !== "read";
    $("listView").hidden = tab !== "list";
    $("settingsView").hidden = tab !== "settings";
    if (tab === "read") renderRead();
    if (tab === "list") renderList();
    if (tab === "settings") renderSettings();
    $("main").scrollTop = 0;
  }
  for (const b of document.querySelectorAll(".tabs button")) b.addEventListener("click", () => show(b.dataset.tab));

  // ---- よみとる ----
  function chipsHtml(list, on, attr) {
    return list.map((c) => '<button type="button" class="chip' + (c[0] === on ? " on" : "") + '" ' + attr + '="' + esc(c[0]) + '"' + (attr === "data-kind" ? ' role="radio" aria-checked="' + (c[0] === on) + '"' : "") + ">" + esc(c[1]) + "</button>").join("");
  }
  const kindChips = () => C.KINDS.map((k) => [k[0], k[2] + " " + k[1]]);
  function renderRead() {
    $("kindChips").innerHTML = chipsHtml(kindChips(), ui.kind, "data-kind");
    $("tray").innerHTML = staged.map((s, i) => '<div class="trayItem"><img src="' + s.url + '" alt="写真 ' + (i + 1) + '"><span class="trayNo">' + (i + 1) + (s.more && s.more.length ? "（＋" + s.more.length + "）" : "") + '</span><button type="button" class="small trayDel" data-unstage="' + esc(s.id) + '" aria-label="この写真を外す">✕</button></div>').join("") ||
      '<div class="trayEmpty">🧾 🍽️ 🪧 🧪 📖<br>レシート・メニュー・看板・成分表示などを撮るか、読み込んでください。本・書類は 🎥 動画でめくりながら撮れます</div>';
    const rounds = Math.ceil(staged.length / C.MAX_IMAGES);
    // 4 枚まで: 1 つにまとめて読み取る。4 枚を超えたら 4 枚ずつに分けて、1 回ごとに 1 つの記録にする（#181）
    $("trayNote").textContent = !staged.length ? ""
      : rounds <= 1 ? staged.length + " 枚（" + C.MAX_IMAGES + " 枚まで 1 つにまとめて読み取ります）。長いレシートやメニューは、分けて撮ると 1 つにまとめて読み取ります"
      : staged.length + " / " + C.MAX_STAGE + " 枚。" + C.MAX_IMAGES + " 枚ずつ " + rounds + " 回に分けて読み取り、1 回ごとに 1 つの記録にします。同じページ・要らないページは ✕ で外すと、そのぶん AI の使用量が減ります";
    $("readBtn").textContent = rounds > 1 ? "🔎 読み取る（" + rounds + " 回）" : "🔎 読み取る";
    $("readBtn").disabled = !staged.length || busy || !!vidJob;
    for (const id of ["vidCamBtn", "vidFileBtn"]) $(id).disabled = busy || !!vidJob || staged.length >= C.MAX_STAGE;
    if (!$("vidSens").options.length) $("vidSens").innerHTML = C.VIDEO_SENS.map((s) => '<option value="' + s[0] + '">' + esc(s[1]) + "</option>").join("");
    $("vidSens").value = vidSens;
    if (!$("vidMore").options.length) $("vidMore").innerHTML = C.VIDEO_MORE.map((s) => '<option value="' + s[0] + '">' + esc(s[1]) + "</option>").join("");
    $("vidMore").value = vidMore;
    $("keyHint").hidden = !!settings.apiKey;
  }
  $("vidSens").addEventListener("change", () => { vidSens = $("vidSens").value; });
  $("vidMore").addEventListener("change", () => { vidMore = $("vidMore").value; });
  $("kindChips").addEventListener("click", (e) => {
    const b = e.target.closest("[data-kind]");
    if (!b) return;
    ui.kind = b.dataset.kind;
    renderRead();
  });
  $("tray").addEventListener("click", (e) => {
    const b = e.target.closest("[data-unstage]");
    if (b) {
      if (busy) return;   // 読み取りの間は外さない（送った写真の URL を捨てると、記録の小さい絵が出なくなる。#82）
      const s = staged.find((x) => x.id === b.dataset.unstage);
      if (s) URL.revokeObjectURL(s.url);
      staged = staged.filter((x) => x.id !== b.dataset.unstage);
      renderRead();
      return;
    }
    const img = e.target.closest("img");
    if (img) openViewer(img.src);
  });
  $("camBtn").addEventListener("click", () => $("camInput").click());
  $("fileBtn").addEventListener("click", () => $("fileInput").click());
  for (const id of ["camInput", "fileInput"]) {
    $(id).addEventListener("change", async () => {
      const files = [...$(id).files];
      $(id).value = "";
      $("readErr").textContent = "";
      const room = C.MAX_STAGE - staged.length;
      if (files.length > room) $("readErr").textContent = "写真は " + C.MAX_STAGE + " 枚までです（多い分は入れませんでした）";
      for (const f of files.slice(0, Math.max(0, room))) {
        try {
          // 置いておく写真は長い辺 2400px（拡大して見るため）。送るときに 1568px に縮める
          const b = await resize(f, 2400, 0.88);
          staged.push({ id: C.newId(), blob: b, url: URL.createObjectURL(b) });
        } catch (e) {
          $("readErr").textContent = (e && e.message) || String(e);
        }
      }
      renderRead();
    });
  }

  // ---- 動画からページを取り出す（#181。見比べ方は core.js の createPageFinder）----
  // 動画はこの端末の中で読むだけで、AI にも保存にも回さない。選んだこまだけを写真（長い辺 2400px の JPEG）にして皿に置く。
  $("vidCamBtn").addEventListener("click", () => $("vidCamInput").click());
  $("vidFileBtn").addEventListener("click", () => $("vidFileInput").click());
  $("vidStop").addEventListener("click", () => { if (vidJob) { vidJob.stop = true; $("vidMsg").textContent = "⏹ 止めています…（ここまでに見つけたページを置きます）"; } });
  for (const id of ["vidCamInput", "vidFileInput"]) {
    $(id).addEventListener("change", async () => {
      const f = $(id).files[0];
      $(id).value = "";
      if (!f || vidJob || busy) return;
      $("readErr").textContent = "";
      try { await takeVideo(f); }
      catch (e) { $("readErr").textContent = "動画から取り出せませんでした: " + ((e && e.message) || e) + "（モジカメ " + C.shortVersion(C.APP_VERSION) + "）"; }
    });
  }
  function seekTo(v, t) {
    return new Promise((resolve) => {
      let to = 0;
      const done = () => { v.removeEventListener("seeked", done); clearTimeout(to); resolve(); };
      to = setTimeout(done, 4000);   // 返事が来ないこまは、今映っているこまで続ける
      v.addEventListener("seeked", done);
      v.currentTime = t;
    });
  }
  /**
   * 動画を開き、こまを描ける（readyState が 2 以上）まで待つ（#194）。
   * iPhone の Safari は再生を始めるまでこまを読まず、loadeddata が来ない（preload="auto" も効かない）。
   * なので、待つ前に音なしで再生を始める。再生を断られたとき（省電力など）のために、5 秒たったら押して再生するボタンを出す。
   * 知らせ（イベント）は来ないことがあるので、状態を見に行く。v.load() は呼ばない（iOS 17.4 で blob の動画の知らせが来なくなる）。
   */
  function openVideo(v, url, job) {
    const play = () => { const p = v.play(); if (p && p.catch) p.catch(() => {}); };   // 返事が来ないことがあるので待たない
    return new Promise((resolve, reject) => {
      const t0 = Date.now();
      const end = (err) => {
        clearInterval(timer);
        $("vidPlay").hidden = true;
        $("vidPlay").onclick = null;
        v.pause();
        if (err) reject(err); else resolve();
      };
      const timer = setInterval(() => {
        if (job.stop) end();
        else if (v.error) end(new Error("この動画は、このブラウザでは読めません（形式が違うかもしれません）"));
        else if (v.readyState >= 2 && v.videoWidth) end();
        else if (Date.now() - t0 > 60000) end(new Error("動画の返事がありません（読み込みの段階 " + v.readyState + "）。もう一度選び直すか、短い動画で試してください"));
        else if (Date.now() - t0 > 5000 && $("vidPlay").hidden) {
          $("vidPlay").hidden = false;
          $("vidMsg").textContent = "🎥 動画がまだ開きません。「▶️ 押して動画を開く」を押してください";
        }
      }, 100);
      $("vidPlay").onclick = play;
      v.src = url;
      play();
    });
  }
  async function takeVideo(file) {
    const job = { stop: false };
    vidJob = job;
    $("vidBox").hidden = false;
    $("vidMsg").textContent = "🎥 動画を開いています…";
    renderRead();
    const url = URL.createObjectURL(file);
    const v = document.createElement("video");
    v.muted = true;
    v.playsInline = true;
    v.setAttribute("playsinline", "");
    v.preload = "auto";
    $("vidView").replaceChildren(v);   // ページに置いて見せる（置かない動画は読み込みを後回しにされることがある）
    try {
      await openVideo(v, url, job);
      if (job.stop) return;   // 開く前に「ここまでにする」を押した
      const vw = v.videoWidth, vh = v.videoHeight;
      if (!vw || !vh) throw new Error("動画の大きさが分かりませんでした");
      const times = C.videoTimes(v.duration);
      if (!times.length) throw new Error("動画の長さが分かりませんでした");
      const sw = C.SCAN_W, sh = Math.max(2, Math.round(sw * vh / vw));
      const small = document.createElement("canvas");
      small.width = sw; small.height = sh;
      const sg = small.getContext("2d", { willReadFrequently: true });
      const finder = C.createPageFinder(vidSens);
      for (let i = 0; i < times.length && !job.stop; i++) {
        await seekTo(v, times[i]);
        sg.drawImage(v, 0, 0, sw, sh);
        finder.push(times[i], C.toGray(sg.getImageData(0, 0, sw, sh).data, sw, sh), sw, sh);
        if (!job.stop) $("vidMsg").textContent = "🎥 ページを探しています… " + Math.round((i + 1) * 100 / times.length) + "%（見つけたページ " + finder.count() + "）";
      }
      const pages = finder.done();
      const room = C.MAX_STAGE - staged.length;
      const take = pages.slice(0, Math.max(0, room));
      // 選んだこまだけを、元の大きさから写真にする（長い辺 2400px。ふつうの写真と同じ）
      const k = Math.min(1, 2400 / Math.max(vw, vh));
      const big = document.createElement("canvas");
      big.width = Math.max(1, Math.round(vw * k)); big.height = Math.max(1, Math.round(vh * k));
      const bg = big.getContext("2d");
      const box = C.sharpBox(vw, vh);
      const probe = document.createElement("canvas");
      probe.width = box.w; probe.height = box.h;
      const pg = probe.getContext("2d", { willReadFrequently: true });
      // 補うこま（#194）: こまの全体を長い辺 1568px に描き、升目ごとのくっきり具合を比べて選ぶ。送る写真もこの大きさ
      const wantMore = vidMore === "on";
      const mk = Math.min(1, C.IMAGE_SIDE / Math.max(vw, vh));
      const mid = document.createElement("canvas");
      mid.width = Math.max(1, Math.round(vw * mk)); mid.height = Math.max(1, Math.round(vh * mk));
      const mg = mid.getContext("2d", { willReadFrequently: true });
      const toJpeg = (cv) => new Promise((resolve, reject) => cv.toBlob((x) => (x ? resolve(x) : reject(new Error("こまを写真にできませんでした"))), "image/jpeg", 0.88));
      let moreN = 0;
      for (let i = 0; i < take.length; i++) {
        if (!job.stop) $("vidMsg").textContent = "📸 ピントの合ったこまを選んでいます… " + (i + 1) + " / " + take.length;
        // 小さな絵では細かい字のピントの差が見えないので、元の大きさ（まん中）で比べ、いちばんくっきりしたこまを残す（#194）
        let best = -1, main = 0;
        const seen = [], grids = [];
        for (const t of take[i].cand) {
          if (best >= 0 && job.stop) break;   // 「ここまでにする」を押したら、見直さずに 1 つ目のこまで写真にする
          await seekTo(v, t);
          pg.drawImage(v, box.x, box.y, box.w, box.h, 0, 0, box.w, box.h);
          const s = C.sharpness(C.toGray(pg.getImageData(0, 0, box.w, box.h).data, box.w, box.h), box.w, box.h);
          if (wantMore) {
            mg.drawImage(v, 0, 0, mid.width, mid.height);
            grids.push(C.gridSharp(C.toGray(mg.getImageData(0, 0, mid.width, mid.height).data, mid.width, mid.height), mid.width, mid.height, C.SHARP_GRID));
            seen.push(t);
          }
          if (s <= best) continue;
          best = s;
          main = Math.max(0, seen.length - 1);
          bg.fillStyle = "#fff";
          bg.fillRect(0, 0, big.width, big.height);
          bg.drawImage(v, 0, 0, big.width, big.height);
        }
        const b = await toJpeg(big);
        const more = [];
        if (grids.length > 1 && !job.stop) for (const n of C.pickMore(grids, main, C.MAX_MORE)) {
          await seekTo(v, seen[n]);
          mg.drawImage(v, 0, 0, mid.width, mid.height);
          more.push(await toJpeg(mid));
        }
        moreN += more.length;
        staged.push({ id: C.newId(), blob: b, url: URL.createObjectURL(b), src: "video", more });
      }
      if (take.length && ui.kind === "auto") ui.kind = "doc";   // 動画で撮るのは本・書類と見て、種類を「書類・本」にする（選び直せる）
      const cutLen = +v.duration > C.VIDEO_MAX_SEC ? "動画は頭の " + Math.round(C.VIDEO_MAX_SEC / 60) + " 分だけを見ました。" : "";
      $("readErr").textContent = !pages.length ? "動画の中に、止まって映っているページが見つかりませんでした。1 ページずつ 1 秒ほど止めて撮るか、「見分け方」を「あらく」にしてください"
        : pages.length > take.length ? "写真は " + C.MAX_STAGE + " 枚までなので、見つけた " + pages.length + " ページのうち " + take.length + " ページだけを置きました" : "";
      $("readMsg").textContent = take.length ? "🎥 動画から " + take.length + " ページを取り出しました（動画の大きさ " + vw + "×" + vh + "）。" + (moreN ? "読めない所を補うため、同じページの別のこま " + moreN + " 枚も一緒に送ります（番号の横の「＋」の数）。" : "") + (Math.max(vw, vh) < C.VIDEO_GOOD_SIDE ? "⚠️ 細かい字には粗い動画です。紙に近づけるか、📷 で写真を撮ると読みやすくなります。" : "") + cutLen + "写真を押すと大きく見られます。ぼけたページ・同じページ・要らないページは ✕ で外してから「読み取る」を押してください（動画は送りません）" : cutLen;
    } finally {
      v.removeAttribute("src");
      try { v.load(); } catch (e) { /* 捨てるだけ */ }
      v.remove();
      URL.revokeObjectURL(url);
      vidJob = null;
      $("vidBox").hidden = true;
      if (ui.tab === "read") renderRead();
    }
  }

  $("readBtn").addEventListener("click", async () => {
    if (busy || vidJob || !staged.length) return;
    $("readErr").textContent = "";
    if (!settings.apiKey) { $("readErr").textContent = "🔑 先に ⚙️ 設定で API キーを入れてください"; return; }
    busy = true;
    $("readBtn").disabled = true;
    const t0 = Date.now();
    let step = "";
    const tick = setInterval(() => { $("readMsg").textContent = "🤖 読み取っています… " + step + Math.round((Date.now() - t0) / 1000) + " 秒"; }, 500);
    const made = [];
    let total = 0;
    try {
      const wish = $("wish").value;
      // 送る写真と種類は、押したときのものを覚える（読み取りを待つ間に足した写真・変えた種類が、読んでいないのにこの記録へ入らないように。#82）
      const queue = staged.slice(), kind = ui.kind;
      total = queue.length;
      // 4 枚を超えたら 4 枚ずつ送り、1 回ごとに 1 つの記録にする（#181）。途中で失敗したら、読めた分は記録に残し、残りは皿に残す
      const groups = C.chunks(queue, C.MAX_IMAGES);
      let from = 1;
      for (let gi = 0; gi < groups.length; gi++) {
        const batch = groups[gi];
        const part = groups.length > 1 ? { from, to: from + batch.length - 1, total } : null;
        step = groups.length > 1 ? (gi + 1) + " / " + groups.length + " 回目　" : "";
        const model = await pickModel();
        const result = await readPhotos(batch, kind, wish, part, model);
        const photoIds = [], more = {};
        for (const s of batch) {
          const ph = { id: C.newId(), blob: s.blob, at: Date.now() };
          if (s.src) ph.src = s.src;
          await put("photos", ph);
          urlCache.set(ph.id, s.url);
          photoIds.push(ph.id);
          // 補うこまも残す（読み直すときに同じものを送るため。画面には出さない。#194）
          for (const b of s.more || []) {
            const x = { id: C.newId(), blob: b, at: Date.now(), src: s.src };
            await put("photos", x);
            (more[ph.id] = more[ph.id] || []).push(x.id);
          }
        }
        const rec = { id: C.newId(), at: Date.now(), kind, wish: wish.trim(), model, photoIds, result, memo: "" };
        if (batch.some((s) => s.src === "video")) rec.src = "video";
        if (Object.keys(more).length) rec.more = more;
        if (part) rec.part = part;
        records.push(rec);
        await put("records", rec);
        made.push(rec);
        staged = staged.filter((s) => !batch.includes(s));   // 待つ間に足した写真は、次に読み取る分として残す
        from += batch.length;
      }
      $("wish").value = "";
      $("readMsg").textContent = "";
      // 1 つなら、その記録を開く。分けて読んだときは一覧へ（新しい順の頭に並ぶ）
      ui.open = made.length === 1 ? made[0].id : null;
      ui.mode = "struct";
      show("list");
      if (made.length > 1) $("listMsg").textContent = "✅ " + total + " 枚を " + made.length + " つの記録に読み取りました";
    } catch (e) {
      $("readMsg").textContent = made.length ? "✅ " + made.length + " 回ぶんは記録に残しました（🗂️ きろく）。皿に残った写真は、もう一度「読み取る」で続きから読めます" : "";
      $("readErr").textContent = "読み取れませんでした: " + ((e && e.message) || e);
    } finally {
      clearInterval(tick);
      busy = false;
      if (ui.tab === "read") renderRead();
    }
  });

  // ---- きろく（一覧） ----
  const filterChips = () => [["all", "すべて"], ...C.KINDS.filter((k) => k[0] !== "auto").map((k) => [k[0], k[2] + " " + k[1]])];
  async function renderList() {
    $("listBox").hidden = !!ui.open;
    $("detail").hidden = !ui.open;
    if (ui.open) { renderDetail(); return; }
    $("filterChips").innerHTML = chipsHtml(filterChips(), ui.filter, "data-filter");
    const list = C.searchRecords(C.sortRecords(records, ui.sort), ui.q, ui.filter);
    $("recList").innerHTML = list.length ? list.map((rec) => {
      const r = rec.result;
      const total = r.totals.total !== null ? C.money(r.totals.total, r.currency) : "";
      return '<li><button type="button" data-rec="' + esc(rec.id) + '"><span class="recThumb" data-thumb="' + esc((rec.photoIds || [])[0] || "") + '"></span>' +
        '<span class="recText"><b>' + esc(C.kindIcon(r.kind)) + " " + esc(C.recordTitle(rec)) + "</b><small>" + esc(C.recordDate(rec)) + (total ? "　💴 " + esc(total) : "") +
        (r.items.length ? "　品 " + r.items.length : "") + "</small>" + (r.summary ? '<small class="sum">' + esc(r.summary) + "</small>" : "") + "</span></button></li>";
    }).join("") : '<li class="note">' + (records.length ? "見つかりませんでした" : "まだ記録がありません。📷 よみとる で写真を読み取ると、ここに並びます") + "</li>";
    $("allJson").disabled = $("allCsv").disabled = !list.length;
    for (const el of $("recList").querySelectorAll("[data-thumb]")) {
      if (!el.dataset.thumb) continue;
      const u = await photoUrl(el.dataset.thumb);
      if (u && el.isConnected) el.innerHTML = '<img src="' + u + '" alt="" loading="lazy">';
    }
  }
  $("filterChips").addEventListener("click", (e) => {
    const b = e.target.closest("[data-filter]");
    if (!b) return;
    ui.filter = b.dataset.filter;
    renderList();
  });
  $("search").addEventListener("input", () => { ui.q = $("search").value; renderList(); });
  $("sort").addEventListener("change", () => { ui.sort = $("sort").value; renderList(); });
  $("recList").addEventListener("click", (e) => {
    const b = e.target.closest("[data-rec]");
    if (!b) return;
    ui.open = b.dataset.rec;
    ui.mode = "struct";
    renderList();
    $("main").scrollTop = 0;
  });
  const listed = () => C.searchRecords(C.sortRecords(records, ui.sort), ui.q, ui.filter);
  $("allJson").addEventListener("click", () => saveFile(C.toJson(listed()), C.fileName("mojicame_" + C.localDate(Date.now()), "json"), "application/json", $("listMsg")));
  $("allCsv").addEventListener("click", () => saveFile(C.toCsv(listed()), C.fileName("mojicame_" + C.localDate(Date.now()), "csv"), "text/csv", $("listMsg")));

  // ---- きろく（1 つの記録）: 左に元の写真、右に読み取った中身 ----
  const openRec = () => records.find((r) => r.id === ui.open) || null;
  // 📝 テキストは、書き出し・📋 写す と同じ整えた文（C.toText。いちばん下に【全文】＝写っている文字の書き起こし。#123）
  const MODES = [["struct", "🧩 表"], ["text", "📝 テキスト"], ["json", "{ } JSON"]];
  async function renderDetail() {
    const rec = openRec();
    if (!rec) { ui.open = null; renderList(); return; }
    $("modeChips").innerHTML = chipsHtml(MODES, ui.mode, "data-mode");
    const r = rec.result;
    $("resultBody").innerHTML = ui.mode === "json" ? '<pre class="raw">' + esc(JSON.stringify(r, null, 2)) + "</pre>"
      : ui.mode === "text" ? '<pre class="raw text">' + esc(C.toText(rec)) + "</pre>"
      : resultHtml(rec);
    $("memo").value = rec.memo || "";
    $("redoKind").innerHTML = C.KINDS.map((k) => '<option value="' + k[0] + '">' + esc(k[2] + " " + k[1]) + "</option>").join("");
    $("redoKind").value = rec.kind || "auto";
    $("detailMsg").textContent = (rec.model ? "🤖 " + rec.model + "　" : "") + new Date(rec.at).toLocaleString("ja-JP") + " に読み取り";
    const box = $("photos");
    box.innerHTML = "";
    for (const id of rec.photoIds || []) {
      const u = await photoUrl(id);
      if (!u || !box.isConnected) continue;
      const b = document.createElement("button");
      b.type = "button";
      b.className = "photo";
      b.setAttribute("aria-label", "写真を大きく見る");
      b.innerHTML = '<img src="' + u + '" alt="元の写真">';
      b.addEventListener("click", () => openViewer(u));
      box.appendChild(b);
    }
    if (!box.children.length) box.innerHTML = '<p class="note">（写真がありません）</p>';
  }
  function resultHtml(rec) {
    const r = rec.result, cur = r.currency, t = r.totals;
    const m = (x) => esc(C.money(x, cur));
    const h = [];
    h.push('<div class="resHead"><span class="kindTag">' + esc(C.kindLabel(r.kind)) + "</span><h2>" + esc(C.recordTitle(rec)) + "</h2>" + (r.summary ? "<p>" + esc(r.summary) + "</p>" : "") + "</div>");
    const basics = [["🏪", r.place.name !== C.recordTitle(rec) ? r.place.name : ""], ["📍", r.place.address], ["☎️", r.place.phone], ["🕘", r.place.hours], ["🔗", r.place.url], ["🗓️", [r.date, r.time].filter(Boolean).join(" ")]].filter((x) => x[1]);
    if (basics.length) h.push('<dl class="basics">' + basics.map(([i, v]) => "<dt>" + i + "</dt><dd>" + esc(v) + "</dd>").join("") + "</dl>");
    if (r.items.length) {
      const cats = [...new Set(r.items.map((it) => it.category))];
      const byCat = cats.length > 1;
      h.push("<h3>🛒 " + (r.kind === "menu" ? "料理" : "品") + "（" + r.items.length + "）</h3>");
      for (const c of byCat ? cats : [null]) {
        const its = r.items.filter((it) => !byCat || it.category === c);
        h.push((byCat ? '<h4>' + esc(c || "（分類なし）") + "</h4>" : "") + '<table class="items"><thead><tr><th>名前</th><th class="num">数</th><th class="num">金額</th></tr></thead><tbody>' +
          its.map((it) => "<tr><td>" + esc(it.name) + (it.taxRate ? ' <span class="rate">' + esc(it.taxRate) + "</span>" : "") + (it.note ? '<small>' + esc(it.note) + "</small>" : "") + "</td>" +
            '<td class="num">' + (it.qty !== null ? esc(it.qty) : "") + (it.unitPrice !== null && it.qty !== null && it.qty !== 1 ? "<small>@" + m(it.unitPrice) + "</small>" : "") + "</td>" +
            '<td class="num">' + m(it.price) + "</td></tr>").join("") + "</tbody></table>");
      }
    }
    const tl = [["subtotal", "小計"], ["discount", "値引き"], ["tax", "消費税"], ["total", "合計"], ["paid", "預かり"], ["change", "おつり"]].filter(([k]) => t[k] !== null);
    const pts = [["pointsEarned", "付いたポイント"], ["pointsUsed", "使ったポイント"], ["pointsBalance", "ポイント残高"]].filter(([k]) => t[k] !== null);
    if (tl.length || t.taxDetails.length || pts.length || t.payment) {
      h.push('<h3>💴 合計</h3><table class="totals"><tbody>' +
        tl.map(([k, label]) => '<tr class="' + (k === "total" ? "grand" : "") + '"><th>' + label + '</th><td class="num">' + m(t[k]) + "</td></tr>").join("") +
        t.taxDetails.map((d) => "<tr><th>消費税 " + esc(d.rate) + (d.base !== null ? "<small>対象 " + m(d.base) + "</small>" : "") + '</th><td class="num">' + m(d.amount) + "</td></tr>").join("") +
        (t.payment ? '<tr><th>支払い</th><td class="num">' + esc(t.payment) + "</td></tr>" : "") +
        pts.map(([k, label]) => "<tr><th>🎁 " + label + '</th><td class="num">' + esc(t[k].toLocaleString("ja-JP")) + " pt</td></tr>").join("") + "</tbody></table>");
      const chk = C.checkSum(r);
      if (chk && !chk.ok) h.push('<p class="warn">⚠️ 品の金額の合計（' + m(chk.sum) + "）が小計・合計と " + m(Math.abs(chk.diff)) + " ずれています。読み違いか、写っていない品があるかもしれません。写真と見比べてください</p>");
    }
    // 原材料・添加物は 1 つずつの札を折り返して並べる（長い 1 段落にしない。括弧の中は小さく添える。#118）
    const ingrList = (list) => '<ol class="ingr">' + list.map((i) => "<li><b>" + esc(i.name) + "</b>" +
      (i.sub.length ? "<small>（" + esc(i.sub.join("、")) + "）</small>" : "") + (i.note ? '<small class="inote">' + esc(i.note) + "</small>" : "") + "</li>").join("") + "</ol>";
    if (r.ingredients.length) h.push("<h3>🧪 原材料（" + r.ingredients.length + "）</h3>" + ingrList(r.ingredients));
    if (r.additives.length) h.push("<h4>添加物（" + r.additives.length + "）</h4>" + ingrList(r.additives));
    if (r.allergens.length) h.push('<h3>⚠️ アレルゲン</h3><p class="tags">' + r.allergens.map((a) => "<span>" + esc(a) + "</span>").join("") + "</p>");
    // 栄養成分は名前と量の小さな札を横に並べる（1 行ずつの表だと縦に長くなるため。#118）
    if (r.nutrition.length) h.push('<h3>📊 栄養成分</h3><div class="nutri">' + r.nutrition.map((n) => "<div><span>" + esc(n.name) + "</span><b>" + esc(n.amount) + "</b></div>").join("") + "</div>");
    if (r.fields.length) h.push("<h3>📄 そのほかの項目</h3>" + fieldsHtml(r.fields));
    if (r.warnings.length) h.push('<h3>🤔 AI が自信のない所</h3><ul class="warnList">' + r.warnings.map((w) => "<li>" + esc(w) + "</li>").join("") + "</ul>");
    h.push('<p class="note">AI の読み取りはまちがうことがあります。大事な数字は写真で確かめてください。</p>');
    return h.join("");
  }
  /** そのほかの項目（#118）: 短い値は「名前 値」の小さな札を横に並べ、並び（、 で続く物）は札、長い説明は要点の箇条にして横いっぱいに置く。 */
  function fieldsHtml(fields) {
    const short = [], wide = [];
    for (const f of fields) {
      const fv = C.fieldView(f);
      const label = '<span class="fl">' + esc(f.label) + "</span>";
      if (fv.mode === "short") short.push('<div class="fld">' + label + '<span class="fv">' + esc(f.value) + "</span></div>");
      else if (fv.mode === "tags") wide.push('<div class="fld wide">' + label + '<p class="ftags">' + fv.parts.map((p) => "<span>" + esc(p) + "</span>").join("") + "</p></div>");
      else if (fv.mode === "points") wide.push('<div class="fld wide">' + label + '<ul class="pts">' + fv.parts.map((p) => "<li>" + esc(p) + "</li>").join("") + "</ul></div>");
      else wide.push('<div class="fld wide">' + label + '<p class="fv">' + esc(f.value) + "</p></div>");
    }
    return '<div class="fields">' + short.join("") + wide.join("") + "</div>";
  }
  $("modeChips").addEventListener("click", (e) => {
    const b = e.target.closest("[data-mode]");
    if (!b) return;
    ui.mode = b.dataset.mode;
    renderDetail();
  });
  $("back").addEventListener("click", () => { ui.open = null; renderList(); });
  $("memo").addEventListener("change", async () => {
    const rec = openRec();
    if (!rec) return;
    rec.memo = $("memo").value.trim().slice(0, 2000);
    await put("records", rec);
    if (ui.mode === "text") await renderDetail();   // 📝 テキストには【メモ】も出るので、描き直す（#123）
    $("detailMsg").textContent = "📝 メモを残しました";
  });
  $("delRec").addEventListener("click", async () => {
    const rec = openRec();
    if (!rec || !confirm("この記録と写真を消しますか？")) return;
    for (const id of (rec.photoIds || []).flatMap((x) => [x, ...C.moreIds(rec, x)])) {
      await del("photos", id);
      const u = urlCache.get(id);
      if (u) { URL.revokeObjectURL(u); urlCache.delete(id); }
    }
    records = records.filter((r) => r.id !== rec.id);
    await del("records", rec.id);
    ui.open = null;
    renderList();
  });
  $("outJson").addEventListener("click", () => { const rec = openRec(); if (rec) saveFile(C.toJson([rec]), C.fileName(C.recordTitle(rec), "json"), "application/json", $("detailMsg")); });
  $("outCsv").addEventListener("click", () => { const rec = openRec(); if (rec) saveFile(C.toCsv([rec]), C.fileName(C.recordTitle(rec), "csv"), "text/csv", $("detailMsg")); });
  $("outText").addEventListener("click", () => { const rec = openRec(); if (rec) saveFile(C.toText(rec), C.fileName(C.recordTitle(rec), "txt"), "text/plain", $("detailMsg")); });
  $("copyText").addEventListener("click", async () => {
    const rec = openRec();
    if (!rec) return;
    try { await navigator.clipboard.writeText(C.toText(rec)); $("detailMsg").textContent = "📋 コピーしました（ほかの app に貼れます）"; }
    catch (e) { $("detailMsg").textContent = "写せませんでした（このブラウザでは使えません）。「テキスト」で書き出してください"; }
  });
  $("redo").addEventListener("click", async () => {
    const rec = openRec();
    if (!rec || busy) return;
    if (!confirm("同じ写真を、もう一度 AI に読み取ってもらいます（そのぶん使った額が増えます）。今の中身は新しい中身に置き換わります。よいですか？")) return;
    busy = true;
    $("redo").disabled = true;
    $("detailMsg").textContent = "🤖 読み直しています…";
    try {
      const photos = [];
      for (const id of rec.photoIds || []) {
        const p = await get("photos", id);
        if (!p || !p.blob) continue;
        const more = [];
        for (const m of C.moreIds(rec, id)) { const x = await get("photos", m); if (x && x.blob) more.push(x.blob); }
        photos.push({ blob: p.blob, src: p.src, more });
      }
      const kind = $("redoKind").value;
      const model = await pickModel();
      const result = await readPhotos(photos, kind, rec.wish, rec.part, model);
      if (!records.includes(rec)) return;   // 待つ間に消した記録は、書き戻さない（写真の無い記録が読み直しで戻ってくるため。#82）
      rec.result = result;
      rec.kind = kind;
      rec.model = model;
      rec.at = Date.now();
      await put("records", rec);
      await renderDetail();
      $("detailMsg").textContent = "✅ 読み直しました";
    } catch (e) {
      $("detailMsg").textContent = "読み直せませんでした: " + ((e && e.message) || e);
    } finally {
      busy = false;
      $("redo").disabled = false;
      if (ui.tab === "read") renderRead();   // 待つ間に「よみとる」へ移っていたら、押せなくしたボタンを戻す（#82）
    }
  });

  // ファイルにする。共有できる端末（iPhone など）は共有の画面を出し、できなければダウンロード
  async function saveFile(text, name, type, msg) {
    try {
      const file = new File([text], name, { type });
      if (navigator.canShare && navigator.canShare({ files: [file] })) {
        try { await navigator.share({ files: [file], title: name }); msg.textContent = "📤 共有の画面を出しました"; return; }
        catch (e) { if (e && e.name === "AbortError") { msg.textContent = "やめました"; return; } }
      }
      const a = document.createElement("a");
      a.href = URL.createObjectURL(file);
      a.download = name;
      document.body.appendChild(a);
      a.click();
      setTimeout(() => { URL.revokeObjectURL(a.href); a.remove(); }, 2000);
      msg.textContent = "📥 " + name + " を保存しました";
    } catch (e) {
      msg.textContent = "書き出せませんでした: " + ((e && e.message) || e);
    }
  }

  // ---- 写真を大きく見る ----
  function openViewer(src) {
    $("viewerImg").src = src;
    $("viewer").hidden = false;
  }
  $("viewerClose").addEventListener("click", () => { $("viewer").hidden = true; });

  // ---- 設定 ----
  function renderSettings() {
    $("apiKey").value = settings.apiKey ? "••••••••" + settings.apiKey.slice(-4) : "";
    const known = C.MODELS.some((m) => m[0] === settings.model);
    $("model").innerHTML = C.MODELS.map((m) => '<option value="' + m[0] + '">' + esc(m[1]) + "</option>").join("") + '<option value="__other">その他（名前を書く）</option>';
    $("model").value = known ? settings.model : "__other";
    $("modelOther").hidden = known;
    if (!known) $("modelOther").value = settings.model;
    $("spendNow").textContent = C.usd(spend.usd) + "（" + spend.calls + " 回。返事に付く使ったトークン数から、この端末で数えた概算。本当の請求は Anthropic の Console で）";
    $("verNow").textContent = C.shortVersion(C.APP_VERSION);
  }
  async function saveSettings() { await put("kv", settings, "settings"); }
  $("saveKey").addEventListener("click", async () => {
    const v = $("apiKey").value.trim();
    if (v.startsWith("••••")) return;
    if (!C.validKey(v)) { alert("API キーの形が違います"); return; }
    settings.apiKey = v;
    await saveSettings();
    renderSettings();
  });
  $("clearKey").addEventListener("click", async () => {
    if (!confirm("API キーをこの端末から消しますか？")) return;
    settings.apiKey = "";
    await saveSettings();
    renderSettings();
  });
  $("apiKey").addEventListener("focus", () => { if ($("apiKey").value.startsWith("••••")) $("apiKey").value = ""; });
  $("model").addEventListener("change", async () => {
    const v = $("model").value;
    $("modelOther").hidden = v !== "__other";
    if (v !== "__other") { settings.model = v; await saveSettings(); }
    else $("modelOther").focus();
  });
  $("modelOther").addEventListener("change", async () => {
    const v = $("modelOther").value.trim();
    if (!C.validModel(v)) { alert("モデルの名前は、英数字と - . _ だけです"); return; }
    settings.model = v;
    await saveSettings();
  });
  $("resetAll").addEventListener("click", async () => {
    if (!confirm("API キー・写真・読み取った記録を、この端末から全部消します。よいですか？")) return;
    for (const s of STORES) mem[s].clear();
    try { (await db()).close(); } catch (e) { /* 開けていなければそのまま */ }
    await new Promise((resolve) => { const r = indexedDB.deleteDatabase(DB_NAME); r.onsuccess = r.onerror = r.onblocked = () => resolve(); });
    location.reload();
  });

  // ---- 最新か確かめる（たびすけ・ゲーム工房と同じ形）----
  const PAGE_FILES = ["./", "index.html", "claude_models.js", "core.js", "app.js", "style.css", "manifest.webmanifest", "icon.svg", "icon-maskable.svg"];
  $("checkVer").addEventListener("click", async () => {
    const msg = $("verMsg");
    if (location.protocol === "file:") { msg.textContent = "📁 ファイルから開いているので確かめられません"; return; }
    $("checkVer").disabled = true;
    msg.textContent = "🔄 確かめています…";
    try {
      const res = await fetch("sw.js?fresh=" + Date.now(), { cache: "no-store", credentials: "omit" });
      if (!res.ok) throw new Error("HTTP " + res.status);
      const latest = C.parseSwVersion(await res.text());
      if (!latest) throw new Error("バージョンを読めませんでした");
      if (latest === C.APP_VERSION) { msg.textContent = "✅ 最新です（" + C.shortVersion(latest) + "）"; return; }
      // 出した直後は、配るサイトが前のファイルを返すことがある。古いほうへ「更新」しない（#194）
      if (C.isOlder(latest, C.APP_VERSION)) {
        msg.textContent = "⏳ 今動いているのは " + C.shortVersion(C.APP_VERSION) + " です。サイトからは前の " + C.shortVersion(latest) + " が返ってきたので、更新しませんでした。10 分ほどおいて、もう一度確かめてください";
        return;
      }
      msg.textContent = "🆕 " + C.shortVersion(latest) + " があります。更新しています…";
      await Promise.all(PAGE_FILES.map((u) => fetch(u, { cache: "reload", credentials: "omit" }).catch(() => null)));
      const reg = "serviceWorker" in navigator ? await navigator.serviceWorker.getRegistration().catch(() => null) : null;
      if (reg) await new Promise((resolve) => { navigator.serviceWorker.addEventListener("controllerchange", resolve, { once: true }); setTimeout(resolve, 5000); reg.update().catch(resolve); });
      location.reload();
    } catch (e) {
      msg.textContent = "⚠️ 確かめられませんでした（" + ((e && e.message) || e) + "）";
    } finally {
      $("checkVer").disabled = false;
    }
  });

  // ---- iPhone のホーム画面のアイコン（icon.svg を 180px の PNG に描いて差し替える） ----
  function touchIcon() {
    const img = new Image();
    img.onload = () => {
      try {
        const cv = document.createElement("canvas");
        cv.width = cv.height = 180;
        const g = cv.getContext("2d");
        g.fillStyle = "#3b5bdb";
        g.fillRect(0, 0, 180, 180);
        g.drawImage(img, -12, -12, 204, 204);   // 角の丸い地の外の余白を切って、四角いっぱいにする（角は iPhone が丸める）
        $("touchIcon").href = cv.toDataURL("image/png");
      } catch (e) { /* 描けなければ SVG のまま */ }
    };
    img.src = "icon.svg";
  }

  // ---- 新しい版を自分で見つける（#88。ゲーム工房と同じ形）----
  // iPhone のホーム画面から開いた app は、裏から戻るだけでページを読み直さないので、新しい版を見に行くきっかけが無い。
  // 開いたとき・表に戻ったときに自分の sw.js を見に行き（同じ住所だけ）、新しい Service Worker に入れ替わったら「更新」のボタンを出す。
  // 使っている途中で勝手に開き直さないよう、開き直すのはボタンを押したときだけ。
  function showUpdateBar() {
    if (document.getElementById("updateBar")) return;
    const b = document.createElement("button");
    b.type = "button";
    b.id = "updateBar";
    b.className = "updateBar";
    b.textContent = "🆕 新しいバージョンがあります。押すと更新します";
    b.addEventListener("click", () => location.reload());
    document.body.appendChild(b);
  }
  function watchUpdate() {
    if (!("serviceWorker" in navigator) || location.protocol === "file:") return;
    const sw = navigator.serviceWorker;
    let had = !!sw.controller;   // はじめて入れたときの入れ替わりでは知らせない
    sw.addEventListener("controllerchange", () => { if (had) showUpdateBar(); had = true; });
    sw.register("sw.js").then((reg) => {
      const look = () => { if (document.visibilityState === "visible") reg.update().catch(() => {}); };
      document.addEventListener("visibilitychange", look);
      window.addEventListener("pageshow", look);
    }).catch(() => {});
  }

  // ---- はじめ ----
  async function start() {
    watchUpdate();
    if (navigator.storage && navigator.storage.persist) navigator.storage.persist().catch(() => {});   // 写真を勝手に消されにくくする
    touchIcon();
    const s = await get("kv", "settings").catch(() => null);
    if (s && typeof s === "object") settings = { apiKey: typeof s.apiKey === "string" ? s.apiKey : "", model: M.loadModel(s), modelV: M.MODEL_V };
    const sp = await get("kv", "spend").catch(() => null);
    if (sp && typeof sp === "object") spend = { usd: +sp.usd || 0, calls: +sp.calls || 0 };
    records = ((await all("records").catch(() => [])) || []).filter((r) => r && r.result).map((r) => ({ ...r, result: C.normResult(r.result) }));
    show("read");
  }
  start().catch((err) => { document.body.textContent = "起動できませんでした: " + err; });
})();
