// tinykeemap: 機種定義(キーの位置と幅、既定のレイヤー名)
//
// ・キーの配置は、KLE(keyboard-layout-editor.com)の JSON の形。
//   KLE の「Download JSON」で保存した内容を、そのまま「配列を読み込む…」で使える。
// ・キーの配置(KLE の JSON)は、ファームの LAYOUT コマンドから受け取る(fw 0.6.0 から。INFO に layout=1)。
//   LAYOUT のない古いファーム(fw 0.5.0 まで)のために、layouts/<機種名>.json も読む(fetchLayoutFile)。新しい機種のファイルは、layouts/ に足さない。
//   ここには、既定のレイヤー名だけを書く。
// ・機種は、INFO の name で探す(大文字小文字は区別しない)。配置がない機種は、行×列の格子で表示する。
// ・キーの文字(KLE のキーの左上の文字)に「行,列」を書くと、index = 行 × 列数 + 列 に対応づける(VIA と同じ方式)。
//   文字がなければ、ファイルに書いてある順番を index とする(キー数が INFO の keys と同じときだけ)。
// ・読むのは、位置(x, y)と大きさ(w, h)だけ。色・文字の大きさなどは読み飛ばす。
// ・回転(r, rx, ry)は未対応(警告を出して、回転なしで並べる)。L字型のキーは、長方形として扱う。
// ・ここの関数は、通信をしない(LAYOUT を送るのは app.js の loadAll)。キーの並びは、表示のためだけに使う。

"use strict";

const DEVICES = {
  takoyaki8: {
    layers: ["MAC", "EDIT"], // 既定のレイヤー名(L0, L1, …)。足りない分は名前なし
  },
};

// 機種名から定義を探す(なければ null)
function findDeviceDef(name) {
  const want = String(name).toLowerCase();
  for (const id of Object.keys(DEVICES)) {
    if (id.toLowerCase() === want) return DEVICES[id];
  }
  return null;
}

// layouts/<機種名>.json(KLE の JSON)を、このページと同じ場所から読む(なければ null)
//   機種名は、小文字にして、英数字・-・_ だけを使う(それ以外の文字があれば探さない)
//   結果は、このページを閉じるまで覚える(なかったことも覚える)
const layoutFileCache = {};

// layouts/ のファイルの場所(表示用)。機種名が使えない文字を含むときは null
function layoutFilePath(name) {
  const id = String(name).toLowerCase();
  return /^[a-z0-9_-]+$/.test(id) ? "layouts/" + id + ".json" : null;
}

async function fetchLayoutFile(name) {
  const id = String(name).toLowerCase();
  if (!/^[a-z0-9_-]+$/.test(id)) return null;
  if (Object.prototype.hasOwnProperty.call(layoutFileCache, id)) return layoutFileCache[id];
  let kle = null;
  try {
    const resp = await fetch("layouts/" + id + ".json", { cache: "no-cache" });
    if (resp.ok) kle = await resp.json();
  } catch (e) {
    kle = null; // 見つからない・読めない・JSON ではない(file:// で開いたときも)
  }
  layoutFileCache[id] = kle;
  return kle;
}

// KLE の JSON(JSON.parse したあとの配列)を読んで、キーの一覧にする
//   戻り値: { keys: [{ x, y, w, h, legend }], warnings: [文] }(単位は u。legend は左上の文字の1行目)
//   KLE の約束: 文字列1つがキー1つ。x は幅の分だけ進み、行が変わると y が1増える。
//   キーの前のオブジェクトで、x・y(いまの位置からの差)、w・h(次のキーだけ)を変える。d: true は飾り(キーではない)
function parseKle(kle) {
  const keys = [];
  const warnings = [];
  if (!Array.isArray(kle)) {
    return { keys, warnings: ["KLE の JSON として読めません(最も外側が配列ではありません)"] };
  }
  let y = 0;
  let rotationWarned = false;
  for (const row of kle) {
    if (!Array.isArray(row)) continue; // 先頭の情報(名前など)のオブジェクトは、読み飛ばす
    let x = 0;
    let w = 1;
    let h = 1;
    let decal = false;
    for (const item of row) {
      if (typeof item === "string") {
        if (!decal) keys.push({ x, y, w, h, legend: item.split("\n")[0].trim() });
        x += w;
        w = 1;
        h = 1;
        decal = false;
      } else if (item !== null && typeof item === "object") {
        const rotated = (item.r || 0) !== 0 || (item.rx || 0) !== 0 || (item.ry || 0) !== 0;
        if (rotated && !rotationWarned) {
          warnings.push("回転(r, rx, ry)は未対応です。回転なしで並べます");
          rotationWarned = true;
        }
        if (typeof item.x === "number") x += item.x;
        if (typeof item.y === "number") y += item.y;
        if (typeof item.w === "number" && item.w > 0) w = item.w;
        if (typeof item.h === "number" && item.h > 0) h = item.h;
        if (item.d === true) decal = true;
      }
    }
    y += 1;
  }
  return { keys, warnings };
}

// 行×列の格子(定義がないときの表示)。rows × cols が keys と合わないときは、1行に並べる
function gridLayout(info) {
  const shapeOk = info.rows * info.cols === info.keys;
  const cols = shapeOk ? info.cols : info.keys;
  const out = [];
  for (let i = 0; i < info.keys; i++) out.push({ x: i % cols, y: Math.floor(i / cols), w: 1, h: 1 });
  return out;
}

// KLE のキーの一覧を、index に対応づける
//   成功: { layout: [index 順。キーがない index は null], mode: "matrix" | "order" }
//   失敗: { reason: 文 }
function mapKeysToIndex(keys, info) {
  if (keys.length === 0) return { reason: "KLE にキーがありません" };
  const legendRe = /^(\d+)\s*,\s*(\d+)$/;
  const allLegends = keys.every((k) => legendRe.test(k.legend));
  if (allLegends) {
    const layout = new Array(info.keys).fill(null);
    for (const k of keys) {
      const m = legendRe.exec(k.legend);
      const r = Number(m[1]);
      const c = Number(m[2]);
      const index = r * info.cols + c;
      if (r >= info.rows || c >= info.cols || index >= info.keys) {
        return { reason: "キーの文字「" + k.legend + "」が、この機種の行×列(" + info.rows + " × " + info.cols + ")の範囲外です" };
      }
      if (layout[index] !== null) {
        return { reason: "キーの文字「" + k.legend + "」が重なっています" };
      }
      layout[index] = { x: k.x, y: k.y, w: k.w, h: k.h };
    }
    return { layout, mode: "matrix" };
  }
  if (keys.length === info.keys) {
    return { layout: keys.map((k) => ({ x: k.x, y: k.y, w: k.w, h: k.h })), mode: "order" };
  }
  return { reason: "KLE のキー数(" + keys.length + ")が、デバイスのキー数(" + info.keys + ")と合いません(キーの文字に「行,列」も書かれていません)" };
}

// ファイルから読み込んだ KLE が、このデバイスに合うかを確かめる(保存する前の確認にも使う)
//   戻り値: { ok: true, warnings } | { ok: false, reason: 文 }
function checkKle(kle, info) {
  const parsed = parseKle(kle);
  if (parsed.keys.length === 0) return { ok: false, reason: parsed.warnings[0] || "KLE にキーがありません" };
  const mapped = mapKeysToIndex(parsed.keys, info);
  if (!mapped.layout) return { ok: false, reason: mapped.reason };
  return { ok: true, warnings: parsed.warnings };
}

// キーの並びの出どころの名前(警告の文に使う)
const ORIGIN_NAMES = {
  custom: "読み込んだ配列",
  firmware: "ファームのキーの並び(LAYOUT)",
  file: "layouts/ の配列",
  grid: "行×列の格子",
};

// 接続したデバイスのキーの並びを決める。def は findDeviceDef の結果(なければ null。レイヤー名だけに使う)
//   candidates は、キーの並びの候補の一覧。上から順に試し、最初に使えたものを使う。どれも使えなければ格子。
//     候補: { origin: "custom" | "firmware" | "file", label: 文(ファイル名など), kle: KLE の配列 | null, error: 文 | null }
//     kle が null の候補は、中身を手に入れられなかった候補(error に理由)。試したうえで「使えない」とする
//   並べる順番(loadAll): 読み込んだ配列 → ファームの LAYOUT → layouts/<機種名>.json
//   戻り値: { source: "matrix" | "order" | "grid", origin: "custom" | "firmware" | "file" | "grid", originLabel: 文,
//            layout: [{ x, y, w, h } | null], layerNames: [文字列],
//            width, height(全体の大きさ。u), warnings: [文] }
//   layout は index 順。null は、その index に対応するキーがない(画面には出さない)
//   warnings: 使った候補より前に、使えなかった候補があれば、「X を使えないため、Y で表示します: 理由」を1つずつ
function resolveLayout(info, def, candidates) {
  const warnings = [];
  const layerNames = [];
  for (let i = 0; i < info.layers; i++) {
    layerNames.push(def && def.layers && def.layers[i] ? def.layers[i] : "");
  }
  let source = "grid";
  let origin = "grid";
  let originLabel = "";
  let layout = null;
  const failed = []; // 使えなかった候補 { origin, reason }
  for (const c of candidates || []) {
    if (!c.kle) {
      failed.push({ origin: c.origin, reason: c.error || "中身がありません" });
      continue;
    }
    const parsed = parseKle(c.kle);
    const mapped = parsed.keys.length > 0 ? mapKeysToIndex(parsed.keys, info) : { reason: parsed.warnings[0] || "KLE にキーがありません" };
    if (mapped.layout) {
      warnings.push(...parsed.warnings);
      layout = mapped.layout;
      source = mapped.mode;
      origin = c.origin;
      originLabel = c.label || "";
      break;
    }
    failed.push({ origin: c.origin, reason: mapped.reason });
  }
  // 警告の文は、使ったもの(origin)が決まってから、まとめて作る
  const failText = failed.map((f) => ORIGIN_NAMES[f.origin] + "を使えないため、" + ORIGIN_NAMES[origin] + "で表示します: " + f.reason);
  warnings.unshift(...failText);
  if (layout === null) layout = gridLayout(info);
  let width = 0;
  let height = 0;
  for (const p of layout) {
    if (p === null) continue;
    width = Math.max(width, p.x + p.w);
    height = Math.max(height, p.y + p.h);
  }
  return { source, origin, originLabel, layout, layerNames, width, height, warnings };
}

// 「デバイス情報」の「キーの並び」に出す文(どこから来た並びか)
function describeLayout(result) {
  const names = result.layerNames.filter((n) => n !== "");
  const nameText = names.length > 0 ? "。レイヤー名: " + names.join(", ") : "";
  const how = result.source === "matrix" ? "「行,列」の文字で対応づけ" : "読む順番で対応づけ";
  if (result.origin === "custom") {
    return "読み込んだ配列" + (result.originLabel ? "(" + result.originLabel + "。" : "(") + how + nameText + ")";
  }
  if (result.origin === "firmware") return "ファームから(LAYOUT。" + how + nameText + ")";
  if (result.origin === "file") return (result.originLabel || "layouts/ の配列") + "(" + how + nameText + ")";
  return "なし(行 × 列の格子で表示" + nameText + ")";
}

// ---- ファイルから読み込んだ配列の置き場(機種名ごと。ブラウザの localStorage) ----
// localStorage が使えないとき(設定で止められている、など)は、このページを閉じるまで(メモリ上)だけ使う。
// 戻り値の stored が false のとき、次回の接続では使えない。

const CUSTOM_KEY_PREFIX = "tinykeemap.layout.";
const customInMemory = {};

function customKey(name) {
  return CUSTOM_KEY_PREFIX + String(name).toLowerCase();
}

// 読み込んだ配列を探す(なければ null)。戻り値: { kle, fileName } | null
function findCustomLayout(name) {
  const key = customKey(name);
  try {
    const raw = window.localStorage.getItem(key);
    if (raw !== null) {
      const v = JSON.parse(raw);
      if (v && Array.isArray(v.kle)) return { kle: v.kle, fileName: String(v.fileName || "") };
    }
  } catch (e) {
    // 読めないときは、メモリ上のものを使う
  }
  return customInMemory[key] || null;
}

// 読み込んだ配列を置く。戻り値: { stored: 次回の接続でも使えるか }
function saveCustomLayout(name, kle, fileName) {
  const key = customKey(name);
  const value = { kle, fileName };
  customInMemory[key] = value;
  try {
    window.localStorage.setItem(key, JSON.stringify(value));
    return { stored: true };
  } catch (e) {
    return { stored: false };
  }
}

// 読み込んだ配列を消す(localStorage もメモリ上も)
function removeCustomLayout(name) {
  const key = customKey(name);
  delete customInMemory[key];
  try {
    window.localStorage.removeItem(key);
  } catch (e) {
    // 消せなくても、メモリ上は消えている
  }
}
