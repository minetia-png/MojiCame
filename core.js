// 画像の文字を読み取って構造にする app「モジカメ」（mojicame/。Issue #73）の、DOM に触らない部品。
// レシート・メニュー・看板・成分表示などの写真を Claude に送り、商品名・値段・消費税・ポイント・住所・説明・原材料などを JSON で返してもらう。
// 送り先は Anthropic の Messages API だけ（ページの CSP でも connect-src をそこと同じ住所だけに絞る）。キーは URL に入れない。
// 作りはたびすけ（travel/core.js）とゲーム工房を元にした（送り方・モデルの並び・使った額の概算。2026-12-05）。
// ブラウザでは window.CL_MOJI に、Node（テスト）では module.exports に出す。
(function (root) {
  "use strict";

  // モデルの系統と版（claude_models.js）。画面では系統を選び、送る時にいちばん新しい版にする
  const M = typeof module !== "undefined" && module.exports ? require("./claude_models.js") : root.CL_CLAUDE;

  // アプリのバージョン。sw.js の VERSION と同じ文字にする（テストで確かめる）。中身を変えたら両方を上げる。
  const APP_VERSION = "crypto_lab_mojicame-v14";
  function parseSwVersion(text) {
    const m = /const VERSION = "([^"]+)"/.exec(String(text || ""));
    return m ? m[1] : null;
  }
  /** a が b より古いバージョンか（末尾の v の後ろの数で比べる。数が読めなければ false）。配るサイトは、出した直後に前のファイルを返すことがある（#194） */
  function isOlder(a, b) {
    const n = (v) => { const m = /-v(\d+)$/.exec(String(v || "")); return m ? +m[1] : NaN; };
    return n(a) < n(b);
  }
  function shortVersion(v) { return String(v || "").replace(/^crypto_lab_mojicame-/, ""); }

  const ENDPOINT = "https://api.anthropic.com/v1/messages";
  const MAX_TOKENS = 12000;
  const MAX_IMAGES = 4;          // 1 回に送る写真（長いレシートを分けて撮る・メニューの複数ページ）
  const MAX_STAGE = 40;          // よみとるの皿に置ける写真（動画から取り出したページを含む）。4 枚を超えたら 4 枚ずつに分けて読み取る（#181）
  const IMAGE_SIDE = 1568;       // 送る写真の長い辺（px）。動画のページは縮めずに送る（新しいモデルは 2576px まで縮めずに読む。#194）
  const MAX_MORE = 2;            // 動画の 1 ページに添える「補うこま」の数（#194）。4 ページ × 3 こま = 12 枚で、API の決まりが厳しくなる 20 枚より少ない
  const MAX_WISH = 1000;
  const DEFAULT_MODEL = M.DEFAULT_LINE;
  const MODELS = [
    ["sonnet", "Sonnet（既定。出来と値段のつり合い）"],
    ["haiku", "Haiku（安くて速い。細かい字は苦手なことがある）"],
    ["opus", "Opus（丁寧。高い）"],
    ["fable", "Fable（いちばん高性能。いちばん高い）"]
  ];

  function validModel(m) { return typeof m === "string" && m.length > 0 && m.length <= 100 && /^[A-Za-z0-9._-]+$/.test(m); }
  function validKey(k) { return typeof k === "string" && k.length >= 10 && k.length <= 300 && /^[\x21-\x7e]+$/.test(k); }

  /** 設定と中身から、送る先・見出し・中身を作る。 */
  function buildRequest(s, o) {
    if (!validKey(s.apiKey)) throw new Error("API キーが入っていないか、形が違います（⚙️ 設定で入れてください）");
    if (!validModel(s.model)) throw new Error("モデルの名前は、英数字と - . _ だけです（⚙️ 設定で選んでください）");
    return {
      url: ENDPOINT,
      headers: {
        "content-type": "application/json",
        "x-api-key": s.apiKey,
        "anthropic-version": "2023-06-01",
        "anthropic-dangerous-direct-browser-access": "true"
      },
      body: { model: s.model, max_tokens: o.maxTokens, system: o.system, messages: o.messages }
    };
  }

  /** 返事から文と、出力の上限で切れたか（cut）を取り出す。 */
  function readReply(v) {
    v = v || {};
    const text = (Array.isArray(v.content) ? v.content : []).map((b) => (b && b.type === "text" && typeof b.text === "string" ? b.text : "")).join("");
    return { text, cut: v.stop_reason === "max_tokens" };
  }

  /** 返事の中の ```json の囲みを読む。無ければ全体の { … } を JSON として読んでみる。読めなければ投げる。 */
  function readJsonBlock(text) {
    text = String(text || "");
    const m = /```json\s*\n([\s\S]*?)\n?```/.exec(text);
    let raw = m ? m[1] : text.trim();
    if (!m) {
      const a = raw.indexOf("{"), b = raw.lastIndexOf("}");
      if (a >= 0 && b > a) raw = raw.slice(a, b + 1);
    }
    try { return JSON.parse(raw); } catch (e) { throw new Error("AI の返事の JSON が読めませんでした: " + e.message); }
  }

  // ---- 写真の種類 ----
  // auto は「おまかせ」（AI が見て決める）。返ってくる kind は auto 以外のどれか
  const KINDS = [
    ["auto", "おまかせ", "✨"],
    ["receipt", "レシート", "🧾"],
    ["menu", "メニュー", "🍽️"],
    ["sign", "看板・掲示", "🪧"],
    ["label", "成分表示", "🧪"],
    ["doc", "書類・本", "📖"],      // #181。動画から取り出したページを読むときの既定
    ["other", "そのほか", "📄"]
  ];
  const KIND_IDS = KINDS.map((k) => k[0]);
  const OTHER_KIND = KINDS.find((k) => k[0] === "other");
  function findKind(id) { return KINDS.find((k) => k[0] === id) || OTHER_KIND; }
  function kindLabel(id) { const k = findKind(id); return k[2] + " " + k[1]; }
  function kindIcon(id) { return findKind(id)[2]; }

  const SYSTEM = [
    "あなたは、写真に写った文字（レシート・領収書・メニュー・看板・掲示・商品の成分表示・説明書など）を読み取り、決まった形の JSON に整える係です。",
    "返事は 1 つの ```json の囲みだけにしてください。前後に文を書かないでください。",
    "JSON の形（分からない所・写っていない所は、空の文字・null・空の配列にする）:",
    '{"kind":"receipt|menu|sign|label|doc|other","title":"店名・商品名・看板の題など","summary":"何の写真かを 1 文で",',
    '"place":{"name":"店・施設の名前","address":"住所","phone":"電話","url":"URL","hours":"営業時間"},',
    '"date":"YYYY-MM-DD か空","time":"HH:MM か空","currency":"JPY など",',
    '"items":[{"name":"商品名・料理名","qty":1,"unitPrice":100,"price":100,"taxRate":"8% か 10% か空","category":"分類（飲み物・前菜など）","note":"説明・割引・軽減税率の印など"}],',
    '"totals":{"subtotal":null,"tax":null,"taxDetails":[{"rate":"8%","base":null,"amount":null}],"discount":null,"total":null,"pointsEarned":null,"pointsUsed":null,"pointsBalance":null,"payment":"現金・カードなど","paid":null,"change":null},',
    '"ingredients":[{"name":"原材料の名前（書いてある順に 1 つずつ）","sub":["括弧の中の原材料を順に 1 つずつ"],"note":"原産地・製造など、原材料でない添え書き"}],',
    '"additives":[{"name":"添加物の名前","sub":["括弧の中（用途名のあとの物質名など）"],"note":""}],',
    '"allergens":["アレルゲン"],"nutrition":[{"name":"エネルギー","amount":"123kcal"}],',
    '"fields":[{"label":"ほかに読み取れた項目の名前（説明文・注意書き・使い方・賞味期限・内容量・登録番号など）","value":"中身（元の文のまま）","list":["中身を分けたもの（並び・要点）。分けられなければ空"]}],',
    '"text":"写っている文字の全文（上から順に。改行は \\n）","warnings":["読めなかった所・自信のない所"]}',
    "決まり:",
    "- 金額・数量・ポイントは数（カンマや ¥ や 円 を外す）。値引きは負の数。読めない数は null。",
    "- 書いていないことを作らない。推し量った所は warnings に書く。",
    "- メニューは料理ごとに items に入れ、分類（前菜・飲み物など）は category に書く。値段が複数（S・M・L など）あるときは note に書き、price はいちばん小さいもの。",
    "- 成分表示は、原材料を ingredients、アレルゲンを allergens、栄養成分表示を nutrition に入れ、内容量・賞味期限・保存方法・製造者などは fields に入れる。",
    "- 原材料は 1 つの長い文にしない。「、」「，」「,」で区切られた 1 つずつを ingredients の 1 つにし、括弧の中の原材料は sub に 1 つずつ入れる（その中にさらに括弧があれば、括弧ごと 1 つの文字にする）。",
    "- 「／」より後ろ・「添加物」の欄にあるものは additives に、同じ形で入れる。「（一部に小麦・乳成分を含む）」のような書き方は allergens に 1 つずつ入れる。",
    "- 説明文・注意書き・使い方・特長などの長い文は、見出しごとに fields の 1 つにし、value に元の文、list に短く分けた要点（1 つに 1 つの事柄）を順に入れる。",
    "- 「、」「，」「,」や「・」で項目が並んでいるだけの値（対応機種・色・付属品・材質など）も、list に 1 つずつ分ける。短い 1 つの値なら list は空にする。",
    "- 看板・掲示は、題を title、説明文や注意書きを fields に入れる。",
    "- 書類・本のページ（kind は doc）は、本文を text に写真の順に書き起こし、写真が変わる所に空行と「―― 写真 N ――」の行を入れる。書類・本の名前・章の題を title に、ページ番号・見出しの並びは fields に入れる（本文を fields に重ねて書かない）。items は空にする。同じページが 2 枚あれば 1 回だけ書く。",
    "- レシートの軽減税率の印（※・★ など）は、その商品の taxRate を 8% にする。インボイスの登録番号（T と 13 桁）は fields に入れる。",
    "- クレジットカードの番号・会員番号・電話番号のうち人のものは、下 4 桁だけを残し、ほかを * にする。店の電話・住所はそのまま。",
    "- text は写っている文字をできるだけそのまま書き起こす。",
    "- 写真が何枚かあるときは、1 つのもの（長いレシートを分けて撮った・メニューのページ）として 1 つにまとめる。",
    "- 画面の文は写っている言葉のまま。summary と warnings は日本語。"
  ].join("\n");

  // 動画の補うこまがあるときだけ足す頼み方（#194）。補うのは別のこまに写っている字だけで、写っていない字は作らせない
  const MORE_NOTE = [
    "「補うこま」は、同じ番号の写真と同じページを、動画の別の瞬間から取り出したものです。次のように使ってください。",
    "- 同じ番号の写真を元に読み、ぼけ・ぶれ・光の反射・指や影・端の切れで読めない所は、補うこまの同じ場所を見て補う。",
    "- 補うこまは新しいページとして数えない。同じ文を 2 回書かない。「―― 写真 N ――」の行も増やさない。",
    "- こまによって違う字に見えるときは、いちばんはっきり写っているこまを採り、どこで迷ったかを warnings に書く。",
    "- どのこまでも読めない所は、前後の文から推し量って埋めず、（読めない）と書いて warnings にも書く。",
    "- 補うこまに別のページが写っていたら、そのこまは使わない。"
  ].join("\n");

  /** 送る中身。images は { media: "image/jpeg", data: base64, more: [{ media, data }] } の並び（more は動画の補うこま。無くてよい）。
   *  kind は選んだ種類、wish は利用者が書いた「ほしい情報」。part は 4 枚を超える写真を分けて読むときの { from, to, total }（何枚目から何枚目か。#181）。 */
  function readContent(images, kind, wish, part) {
    if (!Array.isArray(images) || !images.length) throw new Error("写真がありません（📷 で撮るか、🖼️ で読み込んでください）");
    if (images.length > MAX_IMAGES) throw new Error("写真は 1 回に " + MAX_IMAGES + " 枚までです");
    const block = (im) => ({ type: "image", source: { type: "base64", media_type: im.media || "image/jpeg", data: im.data } });
    const moreOf = (im) => (Array.isArray(im.more) ? im.more.slice(0, MAX_MORE) : []);
    const content = images.map((im, i) => [
      { type: "text", text: "写真 " + (i + 1) + " / " + images.length },
      block(im),
      ...moreOf(im).flatMap((x, k) => [{ type: "text", text: "写真 " + (i + 1) + " の補うこま " + (k + 1) + "（写真 " + (i + 1) + " と同じページ）" }, block(x)])
    ]).flat();
    const lines = [];
    if (images.some((im) => moreOf(im).length)) lines.push(MORE_NOTE);
    lines.push(kind && kind !== "auto" && KIND_IDS.includes(kind) ? "写真の種類: " + findKind(kind)[1] + "（kind は " + kind + "）" : "写真の種類: おまかせ（見て kind を決めてください）");
    const w = String(wish || "").trim().slice(0, MAX_WISH);
    if (w) lines.push("利用者がとくにほしい情報（形はそのままで、この情報を漏らさず入れる）: " + w);
    const p = normPart(part);
    if (p) lines.push("これは続けて撮った写真 全 " + p.total + " 枚のうち " + p.from + "〜" + p.to + " 枚目です。この写真に写っている分だけを読み取ってください（前後の写真の中身を作らない）。");
    lines.push("決まった形の JSON で返してください。");
    content.push({ type: "text", text: lines.join("\n") });
    return content;
  }

  function str(x, max) { return typeof x === "string" ? x.trim().slice(0, max || 300) : (typeof x === "number" && isFinite(x) ? String(x) : ""); }
  /** 数にする。"¥1,234" "1,234円" "-50" も読む。読めなければ null。 */
  function amount(x) {
    if (typeof x === "number") return isFinite(x) ? x : null;
    if (typeof x !== "string") return null;
    const s = x.replace(/[¥￥円,，\s]/g, "").replace(/^[−–ー]/, "-").replace(/[０-９．]/g, (c) => String.fromCharCode(c.charCodeAt(0) - 0xfee0));
    if (!/^-?\d+(\.\d+)?$/.test(s)) return null;
    return parseFloat(s);
  }
  function ymd(x) { const m = /^(\d{4})[-/](\d{1,2})[-/](\d{1,2})$/.exec(str(x, 10)); return m ? m[1] + "-" + m[2].padStart(2, "0") + "-" + m[3].padStart(2, "0") : ""; }
  function hhmm(x) {
    const m = /^(\d{1,2})[:：](\d{2})/.exec(str(x, 10));
    if (!m) return "";
    return +m[1] <= 29 && +m[2] < 60 ? m[1].padStart(2, "0") + ":" + m[2] : "";
  }
  const obj = (x) => (x && typeof x === "object" && !Array.isArray(x) ? x : {});
  const arr = (x, n) => (Array.isArray(x) ? x.slice(0, n) : []);
  /** 長い文の空白をそろえる（行末の空白を外し、3 つ以上続く改行は 1 行あけに）。 */
  function tidy(s, max) { return typeof s === "string" ? s.replace(/[ \t　]+\n/g, "\n").replace(/\n{3,}/g, "\n\n").trim().slice(0, max) : str(s, max); }

  // ---- 並びを分ける（#118）: AI が分けなかった・前の版で残した長い並びを、この端末で分ける ----
  const OPEN = "（(［[【", CLOSE = "）)］]】";
  /** 括弧の外の区切り（、，, と、sep に入れた文字）で分ける。数の中のカンマ（1,000）では分けない。 */
  function splitTop(s, sep) {
    s = String(s || "");
    const seps = "、，," + (sep || "");
    const out = [];
    let depth = 0, cur = "";
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (OPEN.includes(c)) depth++;
      else if (CLOSE.includes(c)) depth = Math.max(0, depth - 1);
      if (depth === 0 && seps.includes(c) && !(c === "," && /\d/.test(s[i - 1] || "") && /\d/.test(s[i + 1] || ""))) { out.push(cur); cur = ""; continue; }
      cur += c;
    }
    out.push(cur);
    return out.map((x) => x.trim()).filter(Boolean);
  }
  /** 1 つの原材料。"チョコレート（砂糖、カカオマス）" は名前と中身（sub）に分ける。 */
  function normIngredient(x) {
    if (typeof x === "string") x = { name: x };
    x = obj(x);
    let name = str(x.name, 200), sub = arr(x.sub, 60).map((s) => str(s, 200)).filter(Boolean);
    const note = str(x.note, 200);
    // 最初の開き括弧と対になる閉じ括弧が、いちばん後ろにあるときだけ分ける（"A（B）（C）" は分けない）
    let a = -1;
    for (let i = 0; i < name.length; i++) if (OPEN.includes(name[i])) { a = i; break; }
    if (a >= 0 && !sub.length && CLOSE.includes(name.slice(-1))) {
      let depth = 0, end = -1;
      for (let i = a; i < name.length; i++) {
        if (OPEN.includes(name[i])) depth++;
        else if (CLOSE.includes(name[i]) && --depth === 0) { end = i; break; }
      }
      if (end === name.length - 1) {
        const head = name.slice(0, a).trim(), inner = name.slice(a + 1, -1).trim();
        if (!head) name = inner;                                     // "（一部に小麦を含む）" だけのとき
        else { name = head; sub = splitTop(inner); }
      }
    }
    return { name, sub, note };
  }
  /** 括弧の外の ／（と数の間でない /）で、前と後ろに分ける。 */
  function splitSlash(s) {
    const out = [];
    let depth = 0, cur = "";
    for (let i = 0; i < s.length; i++) {
      const c = s[i];
      if (OPEN.includes(c)) depth++;
      else if (CLOSE.includes(c)) depth = Math.max(0, depth - 1);
      if (depth === 0 && (c === "／" || (c === "/" && !(/\d/.test(s[i - 1] || "") && /\d/.test(s[i + 1] || ""))))) { out.push(cur); cur = ""; continue; }
      cur += c;
    }
    out.push(cur);
    return out;
  }
  /** 原材料の並び。長い 1 つの文で来ても、括弧の外の 、 で分け、／ より後ろは添加物にする。 */
  function normIngredients(list) {
    const main = [], add = [];
    for (const x of arr(list, 200)) {
      if (typeof x !== "string") { main.push(normIngredient(x)); continue; }
      splitSlash(x).forEach((half, k) => splitTop(half).forEach((p) => (k ? add : main).push(normIngredient(p))));
    }
    const ok = (i) => i.name;
    return { main: main.filter(ok).slice(0, 200), add: add.filter(ok).slice(0, 100) };
  }
  /** 原材料を 1 行の文に（書き出し・探す用）。 */
  function ingredientLine(i) { return i.name + (i.sub.length ? "（" + i.sub.join("、") + "）" : "") + (i.note ? " " + i.note : ""); }

  /** 項目（fields）の見せ方を決める。tags＝短い物の並び、points＝要点の箇条、text＝文のまま（short は 1 行の短い値）。 */
  function fieldView(f) {
    const list = (f.list || []).filter(Boolean);
    const v = String(f.value || "");
    const shortAll = (ps, n) => ps.every((p) => p.length <= n);
    if (list.length >= 2) return { mode: shortAll(list, 16) ? "tags" : "points", parts: list };
    const parts = splitTop(v);
    if (parts.length >= 3 && !/[。．]/.test(v) && shortAll(parts, 24)) return { mode: "tags", parts };
    // 文が 3 つ以上か、長い（80 字より多い）2 文以上の説明は、1 文ずつの箇条にする
    const sents = (v.match(/[^。！？!?\n]+[。！？!?]?/g) || []).map((s) => s.trim()).filter(Boolean);
    if (sents.length >= 3 || (sents.length >= 2 && v.length > 80)) return { mode: "points", parts: sents };
    return { mode: v.length <= 40 && !v.includes("\n") ? "short" : "text", parts: [v] };
  }

  /** AI の返事を、画面と書き出しで使う形にそろえる。変な値は捨てる。 */
  function normResult(v) {
    v = obj(v);
    const pl = obj(v.place), t = obj(v.totals);
    const ingr = normIngredients(v.ingredients);
    return {
      kind: KIND_IDS.includes(v.kind) && v.kind !== "auto" ? v.kind : "other",
      title: str(v.title, 120),
      summary: str(v.summary, 300),
      place: { name: str(pl.name, 120), address: str(pl.address, 200), phone: str(pl.phone, 40), url: str(pl.url, 200), hours: str(pl.hours, 200) },
      date: ymd(v.date), time: hhmm(v.time),
      currency: /^[A-Z]{3}$/.test(str(v.currency, 3)) ? str(v.currency, 3) : "JPY",
      items: arr(v.items, 300).map((it) => {
        it = obj(it);
        return { name: str(it.name, 160), qty: amount(it.qty), unitPrice: amount(it.unitPrice), price: amount(it.price), taxRate: str(it.taxRate, 10), category: str(it.category, 60), note: str(it.note, 300) };
      }).filter((it) => it.name || it.price !== null),
      totals: {
        subtotal: amount(t.subtotal), tax: amount(t.tax),
        taxDetails: arr(t.taxDetails, 6).map((d) => ({ rate: str(obj(d).rate, 10), base: amount(obj(d).base), amount: amount(obj(d).amount) })).filter((d) => d.rate || d.amount !== null),
        discount: amount(t.discount), total: amount(t.total),
        pointsEarned: amount(t.pointsEarned), pointsUsed: amount(t.pointsUsed), pointsBalance: amount(t.pointsBalance),
        payment: str(t.payment, 60), paid: amount(t.paid), change: amount(t.change)
      },
      ingredients: ingr.main,
      additives: ingr.add.concat(normIngredients(v.additives).main).slice(0, 100),
      allergens: arr(v.allergens, 60).map((s) => str(s, 60)).filter(Boolean),
      nutrition: arr(v.nutrition, 40).map((n) => ({ name: str(obj(n).name, 60), amount: str(obj(n).amount, 60) })).filter((n) => n.name),
      fields: arr(v.fields, 80).map((f) => {
        f = obj(f);
        const list = arr(f.list, 60).map((s) => str(s, 300)).filter(Boolean);
        return { label: str(f.label, 80), value: tidy(f.value, 2000) || list.join("、"), list };
      }).filter((f) => f.label && f.value),
      text: tidy(v.text, 20000),
      warnings: arr(v.warnings, 20).map((s) => str(s, 300)).filter(Boolean)
    };
  }

  /** 返事を読む。中身が何も無ければ投げる。 */
  function parseReply(text) {
    const r = normResult(readJsonBlock(text));
    if (!r.title && !r.text && !r.items.length && !r.fields.length && !r.ingredients.length) throw new Error("AI の返事に、読み取った中身がありませんでした（写真の文字が小さい・ぼけているかもしれません）");
    return r;
  }

  /** 品の金額の合計（値段のある品だけ）。レシートの合計と比べて、読み違いの目安にする。 */
  function itemsSum(r) {
    let s = 0, n = 0;
    for (const it of r.items) if (it.price !== null) { s += it.price; n++; }
    return n ? Math.round(s * 100) / 100 : null;
  }
  /** 品の合計と、小計か合計が合うか。合わなければ差（合計 − 品の合計）。比べられなければ null。 */
  function checkSum(r) {
    const s = itemsSum(r);
    if (s === null) return null;
    const t = r.totals;
    const cands = [t.subtotal, t.total, t.total !== null && t.tax !== null ? t.total - t.tax : null].filter((x) => x !== null);
    if (!cands.length) return null;
    if (cands.some((c) => Math.abs(c - s) < 0.01 || (t.discount !== null && Math.abs(c - s - t.discount) < 0.01))) return { ok: true, sum: s, diff: 0 };
    return { ok: false, sum: s, diff: Math.round((cands[0] - s) * 100) / 100 };
  }

  /** 金額の見せ方。円は 1,234 円、ほかは 12.34 USD。 */
  function money(x, cur) {
    if (x === null || x === undefined || !isFinite(x)) return "";
    if (!cur || cur === "JPY") return x.toLocaleString("ja-JP") + " 円";
    return x.toLocaleString("ja-JP", { minimumFractionDigits: 0, maximumFractionDigits: 2 }) + " " + cur;
  }

  // ---- 記録（1 回の読み取り） ----
  // { id, at, kind, wish, model, photoIds: [...], result: normResult の形, memo }
  function recordTitle(rec) {
    const r = rec.result || {};
    return r.title || (r.place && r.place.name) || r.summary || findKind(r.kind || rec.kind)[1];
  }
  /** 記録の日付（並べる鍵）。写真に書いてある日付か、読み取った日。 */
  function recordDate(rec) { return (rec.result && rec.result.date) || localDate(rec.at || 0); }
  function localDate(ms) {
    const d = new Date(ms);
    return d.getFullYear() + "-" + String(d.getMonth() + 1).padStart(2, "0") + "-" + String(d.getDate()).padStart(2, "0");
  }
  function sortRecords(list, order) {
    const s = list.slice().sort((a, b) => (order === "date" ? recordDate(a).localeCompare(recordDate(b)) : 0) || (a.at || 0) - (b.at || 0));
    return order === "old" ? s : s.reverse();
  }
  function recordText(rec) {
    const r = rec.result || {};
    return [recordTitle(rec), r.summary, r.place && Object.values(r.place).join(" "), (r.items || []).map((i) => i.name + " " + i.category + " " + i.note).join(" "),
      (r.ingredients || []).concat(r.additives || []).map(ingredientLine).join(" "), (r.allergens || []).join(" "), (r.fields || []).map((f) => f.label + " " + f.value).join(" "), r.text, rec.memo].filter(Boolean).join("\n");
  }
  /** 種類（all なら全部）とキーワード（空白で区切ると全部を含むもの）で探す。 */
  function searchRecords(list, q, kind) {
    const words = String(q || "").toLowerCase().split(/\s+/).filter(Boolean);
    return list.filter((rec) => (!kind || kind === "all" || (rec.result && rec.result.kind) === kind) &&
      (!words.length || words.every((w) => recordText(rec).toLowerCase().includes(w))));
  }

  // ---- 書き出し ----
  /** 書き出す JSON（写真は入れない。写真の数だけ書く）。 */
  function toJson(recs) {
    const list = recs.map((rec) => ({ id: rec.id, readAt: new Date(rec.at || 0).toISOString(), model: rec.model || "", photos: (rec.photoIds || []).length, memo: rec.memo || "", ...rec.result }));
    return JSON.stringify({ app: "mojicame", version: APP_VERSION, exportedAt: new Date().toISOString(), records: list }, null, 2) + "\n";
  }
  /** CSV の 1 つの欄。読み取った文が = + - @ で始まると表計算ソフトが式として動かすので、頭に ' を付ける（数はそのまま）。 */
  function csvCell(x) {
    if (x === null || x === undefined) return "";
    let s = String(x);
    if (typeof x === "string" && /^[=+\-@\t\r]/.test(s)) s = "'" + s;
    return /[",\r\n]/.test(s) ? '"' + s.replace(/"/g, '""') + '"' : s;
  }
  const CSV_HEAD = ["記録", "読み取った日時", "種類", "題", "店・施設", "住所", "日付", "時刻", "行の種類", "名前", "数量", "単価", "金額", "税率", "分類", "メモ"];
  /** 書き出す CSV（Excel で文字化けしないよう、頭に BOM）。品は 1 行ずつ、合計・税・ポイントも 1 行ずつ、そのほかの項目も 1 行ずつ。 */
  function toCsv(recs) {
    const rows = [CSV_HEAD];
    for (const rec of recs) {
      const r = rec.result || normResult({});
      const head = [rec.id, new Date(rec.at || 0).toISOString(), findKind(r.kind)[1], recordTitle(rec), r.place.name, r.place.address, r.date, r.time];
      const row = (type, name, qty, unit, price, rate, cat, note) => rows.push([...head, type, name, qty, unit, price, rate, cat, note]);
      for (const it of r.items) row("品", it.name, it.qty, it.unitPrice, it.price, it.taxRate, it.category, it.note);
      const t = r.totals;
      for (const [k, label] of [["subtotal", "小計"], ["discount", "値引き"], ["tax", "消費税"], ["total", "合計"], ["paid", "預かり"], ["change", "おつり"], ["pointsEarned", "付いたポイント"], ["pointsUsed", "使ったポイント"], ["pointsBalance", "ポイント残高"]]) {
        if (t[k] !== null) row("合計", label, "", "", t[k], "", "", "");
      }
      for (const d of t.taxDetails) row("税", "消費税 " + d.rate, "", d.base, d.amount, d.rate, "", "");
      if (t.payment) row("合計", "支払い", "", "", "", "", "", t.payment);
      // 原材料・添加物は 1 つずつ 1 行（括弧の中は メモ に）。表計算ソフトで並べ替え・数えやすいように（#118）
      for (const [list, cat] of [[r.ingredients, "原材料"], [r.additives, "添加物"]]) {
        for (const i of list) row("成分", i.name, "", "", "", "", cat, [i.sub.join("、"), i.note].filter(Boolean).join(" "));
      }
      if (r.allergens.length) row("成分", "アレルゲン", "", "", "", "", "", r.allergens.join("、"));
      for (const n of r.nutrition) row("成分", n.name, "", "", "", "", "栄養成分", n.amount);
      for (const f of r.fields) row("項目", f.label, "", "", "", "", "", f.value);
      if (rec.memo) row("項目", "自分のメモ", "", "", "", "", "", rec.memo);
    }
    return "﻿" + rows.map((r) => r.map(csvCell).join(",")).join("\r\n") + "\r\n";
  }
  /** 1 つの記録を、読める文に（📝 テキストの見せ方・コピー・共有用）。
   *  節ごとに 1 行あけ、品は分類ごと、原材料・添加物は番号つきで 1 つ 1 行、長い説明は箇条にする（#123）。 */
  function toText(rec) {
    const r = rec.result || normResult({});
    const L = [];
    const sec = (name, n) => L.push("", "【" + name + "】" + (n ? "（" + n + "）" : ""));
    L.push("■ " + recordTitle(rec) + "（" + findKind(r.kind)[1] + "）");
    if (r.summary) L.push(r.summary);
    const p = r.place;
    const basics = [["店・施設", p.name !== recordTitle(rec) ? p.name : ""], ["住所", p.address], ["電話", p.phone], ["営業時間", p.hours], ["URL", p.url], ["日時", [r.date, r.time].filter(Boolean).join(" ")]].filter((x) => x[1]);
    if (basics.length) { L.push(""); for (const [label, v] of basics) L.push(label + ": " + v); }
    if (r.items.length) {
      sec(r.kind === "menu" ? "料理" : "品", r.items.length);
      // 分類が 2 つ以上あるときは、分類ごとに見出しを付ける（🧩 表と同じ分け方）
      const cats = [...new Set(r.items.map((it) => it.category))];
      const byCat = cats.length > 1;
      for (const c of byCat ? cats : [null]) {
        if (byCat) L.push("＜" + (c || "分類なし") + "＞");
        for (const it of r.items.filter((x) => !byCat || x.category === c)) {
          L.push("・" + it.name + (it.qty !== null && it.qty !== 1 ? " ×" + it.qty : "") + (it.price !== null ? "　" + money(it.price, r.currency) : "") + (it.taxRate ? "（" + it.taxRate + "）" : ""));
          if (it.note) for (const n of it.note.split("\n")) if (n.trim()) L.push("　　" + n.trim());
        }
      }
    }
    const t = r.totals;
    const tl = [["subtotal", "小計"], ["discount", "値引き"], ["tax", "消費税"], ["total", "合計"], ["paid", "預かり"], ["change", "おつり"], ["pointsEarned", "付いたポイント"], ["pointsUsed", "使ったポイント"], ["pointsBalance", "ポイント残高"]].filter(([k]) => t[k] !== null);
    if (tl.length || t.taxDetails.length || t.payment) {
      sec("合計");
      for (const [k, label] of tl) L.push(label + ": " + (k.startsWith("points") ? t[k].toLocaleString("ja-JP") + " pt" : money(t[k], r.currency)));
      for (const d of t.taxDetails) L.push("消費税 " + d.rate + ": " + (d.amount !== null ? money(d.amount, r.currency) : "") + (d.base !== null ? "（対象 " + money(d.base, r.currency) + "）" : ""));
      if (t.payment) L.push("支払い: " + t.payment);
      const chk = checkSum(r);
      if (chk && !chk.ok) L.push("※ 品の金額の合計（" + money(chk.sum, r.currency) + "）が小計・合計と " + money(Math.abs(chk.diff), r.currency) + " ずれています");
    }
    // 原材料・添加物は 1 つ 1 行（「、」で続く長い 1 行にしない）。番号は桁をそろえる
    const numbered = (list) => { const w = String(list.length).length; list.forEach((i, k) => L.push(String(k + 1).padStart(w, " ") + ". " + ingredientLine(i))); };
    if (r.ingredients.length) { sec("原材料", r.ingredients.length); numbered(r.ingredients); }
    if (r.additives.length) { sec("添加物", r.additives.length); numbered(r.additives); }
    if (r.allergens.length) { sec("アレルゲン"); L.push(r.allergens.join("、")); }
    if (r.nutrition.length) { sec("栄養成分"); for (const n of r.nutrition) L.push("・" + n.name + ": " + n.amount); }
    if (r.fields.length) {
      sec("そのほか");
      for (const f of r.fields) {
        const fv = fieldView(f);
        const joined = fv.parts.join("、");
        if (fv.mode === "short" || (fv.mode === "tags" && joined.length <= 40)) L.push(f.label + ": " + (fv.mode === "tags" ? joined : f.value));
        else if (fv.mode === "text") { L.push(f.label + ":"); for (const line of f.value.split("\n")) L.push(line.trim() ? "  " + line.trim() : ""); }
        else { L.push(f.label + ":"); for (const part of fv.parts) L.push("  ・" + part); }
      }
    }
    if (r.warnings.length) { sec("AI が自信のない所"); for (const w of r.warnings) L.push("・" + w); }
    if (rec.memo) { sec("メモ"); L.push(rec.memo); }
    // 読み取りの情報（JSON の書き出しには前からある readAt・model・photos。テキスト・📋 写す にも出す。#124）
    const meta = recordMeta(rec);
    if (meta.length) { sec("読み取りの情報"); for (const [label, v] of meta) L.push(label + ": " + v); }
    if (r.text) { sec("全文"); L.push(r.text); }
    return L.join("\n") + "\n";
  }
  /** 記録の写真 1 枚に添えた、補うこまの写真の id の並び（rec.more = { 写真の id: [id] }。前の記録・ふつうの写真は空。#194）。 */
  function moreIds(rec, id) {
    const m = rec && rec.more;
    return m && typeof m === "object" && Array.isArray(m[id]) ? m[id] : [];
  }
  /** 記録の読み取りの情報（写真の中身でなく、いつ・どのモデルで・何枚を・何を頼んで読んだか）。無いものは出さない（#124）。 */
  function recordMeta(rec) {
    rec = rec || {};
    const out = [];
    if (typeof rec.at === "number" && rec.at > 0) {
      const d = new Date(rec.at);
      out.push(["読み取った日時", localDate(rec.at) + " " + String(d.getHours()).padStart(2, "0") + ":" + String(d.getMinutes()).padStart(2, "0")]);
    }
    if (rec.model) out.push(["モデル", String(rec.model)]);
    const n = (rec.photoIds || []).length;
    const more = (rec.photoIds || []).reduce((s, id) => s + moreIds(rec, id).length, 0);
    if (n) out.push(["写真", n + " 枚" + (rec.src === "video" ? "（動画から取り出した" + (more ? "。補うこま " + more + " 枚" : "") + "）" : "")]);
    const p = normPart(rec.part);
    if (p) out.push(["分けた読み取り", "全 " + p.total + " 枚のうち " + p.from + "〜" + p.to + " 枚目"]);
    if (rec.kind && KIND_IDS.includes(rec.kind)) out.push(["選んだ種類", findKind(rec.kind)[1]]);
    const wish = String(rec.wish || "").replace(/\s+/g, " ").trim();
    if (wish) out.push(["とくにほしい情報", wish]);
    return out;
  }
  /** 書き出すファイルの名前（使えない文字を _ に）。 */
  function fileName(base, ext) { return (String(base || "").replace(/[\\/:*?"<>|\s]+/g, "_").slice(0, 40) || "mojicame") + "." + ext; }

  function esc(s) {
    return String(s).replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
  }

  // ---- 使った額の概算（返事のトークン数 × 系統ごとの値段） ----
  const PRICES = M.PRICES;   // 系統ごとの値段（claude_models.js）
  function costOf(model, usage) {
    const u = usage && typeof usage === "object" ? usage : {};
    const n = (x) => (typeof x === "number" && isFinite(x) && x > 0 ? x : 0);
    const inT = n(u.input_tokens), cw = n(u.cache_creation_input_tokens), cr = n(u.cache_read_input_tokens), outT = n(u.output_tokens);
    const p = M.priceOf(model, inT + cw + cr);
    return ((inT + cw * 1.25 + cr * 0.1) * p[0] + outT * p[1]) / 1e6;
  }
  function usd(x) { x = isFinite(x) && x > 0 ? x : 0; return "$" + (x < 1 ? x.toFixed(4) : x.toFixed(2)); }

  // ---- 動画からページを取り出す（#181）----
  // 動画そのものは AI に送らない。この端末で動画を 1/3 秒ごとに小さな白黒の絵（幅 160px）にして見比べ、
  // 「しばらく止まっていた所」（ページを開いて構えている間）を見つけ、その間の 6 こままでを元の大きさで見直して、いちばんくっきりした 1 こまを選ぶ（読めない所を補うこまを 2 つまで添える。#194）。
  // めくっている間（大きく動く所）・暗い所や手で隠れて何も無い所は捨て、続けて同じページが選ばれたら 1 つにまとめる。
  // 選んだこまだけを写真にして皿に置き、ふつうの写真と同じく 4 枚ずつ送る（送る枚数がページの数になる）。
  // しきい値は、白黒 0〜255 の明るさの差の平均（明るさの平均をそろえてから比べる）。本物の動画で合わせてはいない。
  const VIDEO_STEP = 1 / 3;      // 秒。見比べる間隔
  const VIDEO_MAX_SEC = 600;     // 長い動画は頭の 10 分まで
  const SCAN_W = 160;            // 見比べる絵の幅（px）
  const VIDEO_SENS = [["normal", "ふつう"], ["fine", "こまかく（似たページが続く本）"], ["rough", "あらく（手ぶれが多い）"]];
  const SENS = { normal: { still: 6, same: 8 }, fine: { still: 5, same: 4 }, rough: { still: 9, same: 12 } };
  const MIN_RUN = 2;             // 止まっていたと見る、続けて似ているこまの数（2 こま ≒ 2/3 秒）
  const MAX_CAND = 6;            // 1 ページにつき、元の大きさで見直すこまの数（#194）
  const SHARP_SIDE = 1200;       // 元の大きさで見直す所の一辺（px）
  const SHARP_GRID = 6;          // 補うこまを選ぶとき、こまを縦横いくつの升目に分けて比べるか（#194）
  const VIDEO_MORE = [["on", "3 こままで（読めない所を別のこまで補う）"], ["off", "1 こまだけ（AI の使用量を減らす）"]];
  const VIDEO_GOOD_SIDE = 1900;  // 動画の長い辺がこれより小さいと、細かい字には粗いと知らせる（1920×1080 は知らせない）
  const MIN_STD = 8;            // 明るさのばらつきがこれより小さいこまは、何も写っていないと見る

  /** RGBA の並び（canvas の getImageData）を白黒（0〜255）にする。 */
  function toGray(rgba, w, h) {
    const g = new Uint8Array(w * h);
    for (let i = 0, j = 0; i < g.length; i++, j += 4) g[i] = (rgba[j] * 77 + rgba[j + 1] * 150 + rgba[j + 2] * 29) >> 8;
    return g;
  }
  /** 縦横を半分に（2×2 の平均）。手ぶれの細かい揺れを見比べに入れにくくする。 */
  function halfGray(g, w, h) {
    const W = w >> 1, H = h >> 1, o = new Uint8Array(W * H);
    for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
      const i = 2 * y * w + 2 * x;
      o[y * W + x] = (g[i] + g[i + 1] + g[i + w] + g[i + w + 1]) >> 2;
    }
    return { g: o, w: W, h: H };
  }
  function meanStd(g) {
    let s = 0, s2 = 0;
    for (let i = 0; i < g.length; i++) { s += g[i]; s2 += g[i] * g[i]; }
    const m = g.length ? s / g.length : 0;
    return { mean: m, std: g.length ? Math.sqrt(Math.max(0, s2 / g.length - m * m)) : 0 };
  }
  /** くっきり具合（となりの画素との差の平均）。ぶれたこまは小さくなる。 */
  function sharpness(g, w, h) {
    let s = 0, n = 0;
    for (let y = 1; y < h; y++) for (let x = 1; x < w; x++) {
      const i = y * w + x;
      s += Math.abs(g[i] - g[i - 1]) + Math.abs(g[i] - g[i - w]);
      n++;
    }
    return n ? s / n : 0;
  }
  /** 絵を n × n の升目に分けた、升目ごとのくっきり具合。ページのどこがぼけている・隠れているかの目安（#194）。 */
  function gridSharp(g, w, h, n) {
    const sum = new Array(n * n).fill(0), cnt = new Array(n * n).fill(0);
    for (let y = 1; y < h; y++) {
      const row = Math.floor(y * n / h) * n;
      for (let x = 1; x < w; x++) {
        const i = y * w + x, c = row + Math.floor(x * n / w);
        sum[c] += Math.abs(g[i] - g[i - 1]) + Math.abs(g[i] - g[i - w]);
        cnt[c]++;
      }
    }
    return sum.map((s, c) => (cnt[c] ? s / cnt[c] : 0));
  }
  /** 補うこまを max 個まで選ぶ（grids の番号の並び）。main と、もう選んだこまの弱い升目を、いちばん多く補えるものから。どの升目も補えないこまは選ばない。 */
  function pickMore(grids, main, max) {
    const have = grids[main].slice(), out = [];
    while (out.length < max) {
      let best = -1, gain = 0;
      grids.forEach((g, i) => {
        if (i === main || out.includes(i)) return;
        const s = g.reduce((a, v, c) => a + Math.max(0, v - have[c]), 0);
        if (s > gain) { gain = s; best = i; }
      });
      if (best < 0) break;
      out.push(best);
      grids[best].forEach((v, c) => { if (v > have[c]) have[c] = v; });
    }
    return out;
  }
  /** 2 つの絵の違い（明るさの平均をそろえた差の平均）。shift 画素までずらした中でいちばん小さい値（少しの手ぶれを違いに数えない）。 */
  function frameDiff(a, b, w, h, shift) {
    let s = Math.max(0, shift | 0);
    if (w <= 2 * s + 1 || h <= 2 * s + 1) s = 0;
    const ma = meanStd(a).mean, mb = meanStd(b).mean;
    let best = Infinity;
    for (let dy = -s; dy <= s; dy++) for (let dx = -s; dx <= s; dx++) {
      let sum = 0, n = 0;
      for (let y = s; y < h - s; y++) for (let x = s; x < w - s; x++) {
        sum += Math.abs((a[y * w + x] - ma) - (b[(y + dy) * w + x + dx] - mb));
        n++;
      }
      if (n && sum / n < best) best = sum / n;
    }
    return best === Infinity ? 0 : best;
  }
  /** 見直す時刻を n 個まで選ぶ。頭は t（小さな絵でいちばんくっきりしたこま）、残りは止まっていた間から同じ間隔で。 */
  function spreadTimes(ts, t, n) {
    const o = ts.filter((x) => x !== t), m = Math.max(1, n - 1);
    if (o.length <= m) return [t, ...o];
    const out = [t];
    for (let i = 0; i < m; i++) out.push(o[m === 1 ? 0 : Math.round(i * (o.length - 1) / (m - 1))]);
    return out;
  }
  /** くっきり具合を元の大きさで見る所（まん中の、縦横それぞれ SHARP_SIDE px まで）。 */
  function sharpBox(w, h) {
    const bw = Math.min(w, SHARP_SIDE), bh = Math.min(h, SHARP_SIDE);
    return { x: (w - bw) >> 1, y: (h - bh) >> 1, w: bw, h: bh };
  }
  /**
   * 動画のこまを順に push(t 秒, 白黒の絵, 幅, 高さ) し、done() で選んだページ [{ t, sharp, cand }] を受け取る。sens は VIDEO_SENS の id。
   * cand は見直す時刻の並び。幅 160px の絵では細かい字のピントの差が見えないので、受け取った側が元の大きさで比べて 1 つに決める（#194）。
   */
  function createPageFinder(sens) {
    const k = SENS[sens] || SENS.normal;
    const pages = [];
    let prev = null, run = null, last = null;
    function close() {
      if (run && run.n >= MIN_RUN && run.best.std >= MIN_STD) {
        const b = run.best;
        if (last && frameDiff(last.g, b.g, b.w, b.h, 3) <= k.same) {
          // 同じページを、めくらずに構え直しただけ。くっきりした方を残す
          const p = pages[pages.length - 1];
          p.ts = p.ts.concat(run.ts);
          if (b.sharp > p.sharp) { p.t = b.t; p.sharp = b.sharp; last = b; }
        } else { pages.push({ t: b.t, sharp: b.sharp, ts: run.ts }); last = b; }
      }
      run = null;
    }
    return {
      push(t, gray, w, h) {
        const sm = halfGray(gray, w, h);
        const f = { t, g: sm.g, w: sm.w, h: sm.h, sharp: sharpness(gray, w, h), std: meanStd(sm.g).std };
        if (prev && run && frameDiff(prev.g, f.g, f.w, f.h, 1) <= k.still) {
          run.n++;
          run.ts.push(t);
          if (f.sharp > run.best.sharp) run.best = f;
        } else { close(); run = { n: 1, best: f, ts: [t] }; }
        prev = f;
      },
      count() { return pages.length + (run && run.n >= MIN_RUN ? 1 : 0); },
      done() { close(); prev = null; return pages.map((p) => ({ t: p.t, sharp: p.sharp, cand: spreadTimes(p.ts, p.t, MAX_CAND) })); }
    };
  }
  /** 見比べる時刻の並び（0 秒から VIDEO_STEP ごと。長さが分からない・0 なら空）。 */
  function videoTimes(duration) {
    const d = Math.min(+duration, VIDEO_MAX_SEC);
    if (!isFinite(d) || d <= 0) return [];
    const out = [];
    for (let i = 0; i * VIDEO_STEP < d; i++) out.push(Math.round(i * VIDEO_STEP * 1000) / 1000);
    return out;
  }
  /** 並びを n 個ずつに分ける（4 枚を超える写真を 4 枚ずつ送る。#181）。 */
  function chunks(list, n) {
    const out = [];
    n = Math.max(1, n | 0);
    for (let i = 0; i < list.length; i += n) out.push(list.slice(i, i + n));
    return out;
  }
  /** 分けた読み取りの { from, to, total }。total が 2 以上で、1 ≤ from ≤ to ≤ total のときだけ。 */
  function normPart(p) {
    if (!p || typeof p !== "object") return null;
    const from = p.from | 0, to = p.to | 0, total = p.total | 0;
    return total > 1 && from >= 1 && from <= to && to <= total ? { from, to, total } : null;
  }

  /** 短い id（写真・記録）。 */
  function newId() { return Date.now().toString(36) + Math.random().toString(36).slice(2, 8); }

  const api = {
    APP_VERSION, parseSwVersion, shortVersion, isOlder,
    ENDPOINT, MAX_TOKENS, MAX_IMAGES, IMAGE_SIDE, MAX_WISH, DEFAULT_MODEL, MODELS, validModel, validKey, buildRequest, readReply, readJsonBlock,
    KINDS, kindLabel, kindIcon, SYSTEM, readContent, amount, normResult, parseReply, itemsSum, checkSum, money,
    splitTop, normIngredient, normIngredients, ingredientLine, fieldView,
    recordTitle, recordDate, localDate, sortRecords, recordText, searchRecords,
    toJson, toCsv, toText, recordMeta, csvCell, fileName, esc, PRICES, costOf, usd, newId,
    MAX_STAGE, VIDEO_STEP, VIDEO_MAX_SEC, SCAN_W, VIDEO_SENS, toGray, halfGray, sharpness, frameDiff, spreadTimes, sharpBox, MAX_CAND, MAX_MORE, SHARP_GRID, VIDEO_MORE, gridSharp, pickMore, moreIds, VIDEO_GOOD_SIDE, createPageFinder, videoTimes, chunks, normPart
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.CL_MOJI = api;
})(typeof window !== "undefined" ? window : globalThis);
