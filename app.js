// tinykeemap (キーマップの表示・変更・保存)
// 仕様: tinykee の docs/protocol.md (Draft v1, proto=1) https://github.com/takoyakeeb/tinykee
// keycode の名前の表・入力の解釈は keycodes.js(先に読み込む)
//
// 構成(上から順に、下の層は上の層を知らない):
//   1. SerialLineTransport … WebSerial で「1行送る / 1行受け取る」だけ(USBの都合はここに閉じ込める)
//   2. protocol … 1行の文字列 ⇔ コマンドの結果 の変換
//   3. 画面 … ボタン・表・編集欄・ログの表示

"use strict";

/* ------------------------------------------------------------------ */
/* 1. 行の送受信 (WebSerial)                                            */
/* ------------------------------------------------------------------ */

class TimeoutError extends Error {
  constructor(message) {
    super(message);
    this.name = "TimeoutError";
  }
}

// タイムアウトのあと、遅れて届く応答も待ったが、来なかった
class SyncBrokenError extends Error {
  constructor(message) {
    super(message);
    this.name = "SyncBrokenError";
  }
}

// タイムアウトしたコマンドの応答が遅れて届くかもしれないので、このぶん待つ(ミリ秒)
const LATE_GRACE_MS = 5000;

class SerialLineTransport {
  // callbacks: { onDebug(line), onStray(line), onLate(line), onBroken(), onClosed(errorOrNull) }
  constructor(port, callbacks) {
    this.port = port;
    this.cb = callbacks;
    this.buffer = "";
    this.waiter = null; // 応答待ちの { resolve, reject, timer }
    this.reader = null;
    this.writer = null;
    this.readLoopDone = null;
    this.closing = false;
    this.closedNotified = false;
    // 応答のずれを防ぐための状態
    //   "ready"  … 通常。次のコマンドを送ってよい
    //   "late"   … タイムアウトした。前のコマンドの応答が遅れて届くかもしれないので、次は送らない
    //   "broken" … 待っても届かなかった。接続し直すまで、コマンドは送れない
    this.syncState = "ready";
    this.lateTimer = null;
    this.readyWaiters = []; // whenReady() で待っている { resolve, reject }
  }

  async open() {
    // USB CDC ではボーレートは実際の速度に影響しないが、指定は必須
    await this.port.open({ baudRate: 115200 });
    this.reader = this.port.readable.getReader();
    this.writer = this.port.writable.getWriter();
    this.readLoopDone = this._readLoop();
  }

  async _readLoop() {
    const decoder = new TextDecoder();
    let error = null;
    try {
      for (;;) {
        const { value, done } = await this.reader.read();
        if (done) break;
        this.buffer += decoder.decode(value, { stream: true });
        this._drainBuffer();
      }
    } catch (e) {
      error = e; // ケーブルを抜いた場合などはここに来る
    } finally {
      try { this.reader.releaseLock(); } catch (_) { /* 無視 */ }
      this._notifyClosed(this.closing ? null : error || new Error("接続が閉じられました"));
    }
  }

  // \n と \r のどちらも行末として扱い、空の行は無視する(ファーム側と同じ扱い)
  _drainBuffer() {
    for (;;) {
      const i = this.buffer.search(/[\r\n]/);
      if (i < 0) return;
      const line = this.buffer.slice(0, i);
      this.buffer = this.buffer.slice(i + 1);
      if (line === "") continue;
      this._onLine(line);
    }
  }

  _onLine(line) {
    // "# " で始まる行はデバッグ出力。応答ではないので無視する(ログにだけ出す)
    if (line.startsWith("# ")) {
      this.cb.onDebug(line);
      return;
    }
    if (this.syncState === "late") {
      // タイムアウトした前のコマンドの応答が、遅れて届いた。
      // 次のコマンドの応答と取り違えないよう、捨てる
      this._setSyncState("ready");
      this.cb.onLate(line);
      return;
    }
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.resolve(line);
    } else {
      this.cb.onStray(line); // 待っていないのに届いた行
    }
  }

  _setSyncState(next) {
    this.syncState = next;
    if (next !== "late" && this.lateTimer) {
      clearTimeout(this.lateTimer);
      this.lateTimer = null;
    }
    if (next === "ready" || next === "broken") {
      const waiters = this.readyWaiters;
      this.readyWaiters = [];
      for (const w of waiters) {
        if (next === "ready") w.resolve();
        else w.reject(new SyncBrokenError("デバイスから応答がありません"));
      }
    }
  }

  // タイムアウトした。遅れて届く応答を LATE_GRACE_MS だけ待つ
  _enterLate() {
    if (this.closing || this.closedNotified) return;
    this._setSyncState("late");
    this.lateTimer = setTimeout(() => {
      this.lateTimer = null;
      this._setSyncState("broken");
      this.cb.onBroken();
    }, LATE_GRACE_MS);
  }

  _notifyClosed(err) {
    if (this.closedNotified) return;
    this.closedNotified = true;
    if (this.lateTimer) {
      clearTimeout(this.lateTimer);
      this.lateTimer = null;
    }
    const waiters = this.readyWaiters;
    this.readyWaiters = [];
    for (const w of waiters) w.reject(new Error("接続が切れました"));
    if (this.waiter) {
      const w = this.waiter;
      this.waiter = null;
      clearTimeout(w.timer);
      w.reject(new Error("接続が切れました"));
    }
    this.cb.onClosed(err);
  }

  async writeLine(text) {
    await this.writer.write(new TextEncoder().encode(text + "\n"));
  }

  // 次のコマンドを送ってよい状態になるまで待つ(遅れた応答が届くまで。待っても来なければ失敗)
  whenReady() {
    if (this.syncState === "ready") return Promise.resolve();
    if (this.syncState === "broken") return Promise.reject(new SyncBrokenError("デバイスから応答がありません"));
    return new Promise((resolve, reject) => {
      this.readyWaiters.push({ resolve, reject });
    });
  }

  // 次の1行(デバッグ行を除く)を待つ
  readLine(timeoutMs) {
    return new Promise((resolve, reject) => {
      if (this.waiter) {
        reject(new Error("内部エラー: 同時に2つの応答は待てません"));
        return;
      }
      const timer = setTimeout(() => {
        this.waiter = null;
        this._enterLate(); // 応答が遅れて届くかもしれない。しばらく次のコマンドを送らない
        reject(new TimeoutError("応答が " + timeoutMs + "ms 以内に返りませんでした"));
      }, timeoutMs);
      this.waiter = { resolve, reject, timer };
    });
  }

  async close() {
    if (this.closing) return;
    this.closing = true;
    try { if (this.reader) await this.reader.cancel(); } catch (_) { /* 無視 */ }
    try { if (this.readLoopDone) await this.readLoopDone; } catch (_) { /* 無視 */ }
    try { if (this.writer) this.writer.releaseLock(); } catch (_) { /* 無視 */ }
    try { await this.port.close(); } catch (_) { /* 既に閉じている場合など */ }
    this._notifyClosed(null);
  }
}

/* ------------------------------------------------------------------ */
/* 2. プロトコル                                                        */
/* ------------------------------------------------------------------ */

class ProtocolError extends Error {
  // code: "BADCMD" など。応答が壊れているときは "BADRESP"
  constructor(code, message) {
    super(message);
    this.name = "ProtocolError";
    this.code = code;
  }
}

// protocol.md §3: 通常のコマンドは1秒、SAVE は2秒以上(余裕を見て3秒)
const DEFAULT_TIMEOUT_MS = 1000;
const SAVE_TIMEOUT_MS = 3000;

function timeoutFor(command) {
  const name = command.split(" ")[0];
  return name === "SAVE" ? SAVE_TIMEOUT_MS : DEFAULT_TIMEOUT_MS;
}

// 1行の応答を { data } にする。ERR なら ProtocolError を投げる
function parseResponse(line) {
  if (line === "OK") return { data: "" };
  if (line.startsWith("OK ")) return { data: line.slice(3).trim() };
  if (line === "ERR" || line.startsWith("ERR ")) {
    const rest = line.slice(3).trim();
    const sp = rest.indexOf(" ");
    const code = sp < 0 ? rest : rest.slice(0, sp);
    const msg = sp < 0 ? "" : rest.slice(sp + 1).trim();
    throw new ProtocolError(code || "UNKNOWN", msg);
  }
  throw new ProtocolError("BADRESP", "OK でも ERR でもない応答です: " + line);
}

// "name=takoyaki8 proto=1 ..." → { name: "takoyaki8", proto: "1", ... } (知らないキーもそのまま持つ)
function parseInfoData(data) {
  const out = {};
  for (const token of data.split(/\s+/)) {
    if (!token) continue;
    const eq = token.indexOf("=");
    if (eq <= 0) continue; // key=value の形でないものは無視
    out[token.slice(0, eq)] = token.slice(eq + 1);
  }
  return out;
}

function toPositiveInt(obj, key) {
  const v = obj[key];
  if (v === undefined || !/^[0-9]+$/.test(v) || Number(v) < 1) {
    throw new ProtocolError("BADRESP", "INFO の " + key + " が正しくありません: " + (v === undefined ? "(なし)" : v));
  }
  return Number(v);
}

function normalizeInfo(raw) {
  return {
    name: raw.name || "(不明)",
    proto: toPositiveInt(raw, "proto"),
    fw: raw.fw || "(不明)",
    keys: toPositiveInt(raw, "keys"),
    rows: toPositiveInt(raw, "rows"),
    cols: toPositiveInt(raw, "cols"),
    layers: toPositiveInt(raw, "layers"),
    // 設定(CFG)に対応しているか。cfg=1 がない古いファームでは false(設定の面などを出さない)
    cfg: raw.cfg === "1",
    // レイヤー名の最大の文字数。cfg=1 のときだけある
    lname: /^[0-9]+$/.test(raw.lname || "") ? Number(raw.lname) : 0,
    // キーの並び(LAYOUT)を持っているか。layout=1 がない古いファーム(0.5.0 まで)では false(LAYOUT を送らない)
    layout: raw.layout === "1",
    // 1 = 保存済み、0 = 保存していない変更がある、null = 古いファーム(分からない)
    saved: raw.saved === "1" ? 1 : raw.saved === "0" ? 0 : null,
  };
}

// "0x0004 0x0005 ..." → [4, 5, ...]
function parseDumpData(data, expectedKeys) {
  const tokens = data.split(/\s+/).filter(Boolean);
  if (tokens.length !== expectedKeys) {
    throw new ProtocolError("BADRESP", "DUMP のキー数が違います (期待 " + expectedKeys + " / 実際 " + tokens.length + ")");
  }
  return tokens.map((t) => {
    if (!/^0x[0-9a-fA-F]{1,4}$/.test(t)) {
      throw new ProtocolError("BADRESP", "keycode の形式が正しくありません: " + t);
    }
    return parseInt(t, 16);
  });
}

function hex4(n) {
  return "0x" + n.toString(16).toUpperCase().padStart(4, "0");
}

/* ------------------------------------------------------------------ */
/* 3. 画面                                                              */
/* ------------------------------------------------------------------ */

const els = {
  connect: document.getElementById("btn-connect"),
  welcome: document.getElementById("welcome"),
  welcomeTitle: document.getElementById("welcome-title"),
  welcomeBody: document.getElementById("welcome-body"),
  welcomeError: document.getElementById("welcome-error"),
  welcomeReason: document.getElementById("welcome-reason"),
  welcomeCable: document.getElementById("welcome-cable"),
  welcomeUnsupported: document.getElementById("welcome-unsupported"),
  welcomeUrl: document.getElementById("welcome-url"),
  welcomeHelp: document.getElementById("welcome-help"),
  btnCopyUrl: document.getElementById("btn-copy-url"),
  conn: document.querySelector(".conn"),
  reload: document.getElementById("menu-reload"),
  disconnect: document.getElementById("menu-disconnect"),
  status: document.getElementById("status"),
  statusDot: document.getElementById("status-dot"),
  error: document.getElementById("error"),
  detail: document.getElementById("detail"),
  info: document.getElementById("info"),
  btnMenu: document.getElementById("btn-menu"),
  menu: document.getElementById("menu"),
  menuReset: document.getElementById("menu-reset"),
  menuDetail: document.getElementById("menu-detail"),
  menuDirect: document.getElementById("menu-direct"),
  kcDirect: document.getElementById("kc-direct"),
  menuShare: document.getElementById("menu-share"),
  menuLayout: document.getElementById("menu-layout"),
  menuLayoutClear: document.getElementById("menu-layout-clear"),
  layoutFile: document.getElementById("layout-file"),
  resetConfirm: document.getElementById("reset-confirm"),
  resetConfirmText: document.getElementById("reset-confirm-text"),
  resetCancel: document.getElementById("reset-cancel"),
  resetOk: document.getElementById("reset-ok"),
  btnSettings: document.getElementById("btn-settings"),
  settingsPanel: document.getElementById("settings-panel"),
  settingsBody: document.getElementById("settings-body"),
  btnSettingsBack: document.getElementById("btn-settings-back"),
  keymapPanel: document.getElementById("keymap-panel"),
  keymap: document.getElementById("keymap"),
  layerTabs: document.getElementById("layer-tabs"),
  editPanel: document.getElementById("edit-panel"),
  editTitle: document.getElementById("edit-title"),
  btnDeselect: document.getElementById("btn-deselect"),
  cardBody: document.getElementById("card-body"),
  cardCap: document.getElementById("card-cap"),
  cardName: document.getElementById("card-name"),
  editPick: document.getElementById("edit-pick"),
  kindKey: document.getElementById("kind-key"),
  kindLayer: document.getElementById("kind-layer"),
  pickKey: document.getElementById("pick-key"),
  kcSearch: document.getElementById("kc-search"),
  kcCats: document.getElementById("kc-cats"),
  kcGrid: document.getElementById("kc-grid"),
  kcAfter: document.getElementById("kc-after"),
  pickLayer: document.getElementById("pick-layer"),
  lkKinds: document.getElementById("lk-kinds"),
  lkTargets: document.getElementById("lk-targets"),
  modBoxes: Array.from(document.querySelectorAll("#mod-box input[type=checkbox]")),
  modHint: document.getElementById("mod-hint"),
  kcHex: document.getElementById("kc-hex"),
  kcPreview: document.getElementById("kc-preview"),
  btnSet: document.getElementById("btn-set"),
  btnRevert: document.getElementById("btn-revert"),
  editMsg: document.getElementById("edit-msg"),
  btnSave: document.getElementById("btn-save"),
  btnLoad: document.getElementById("btn-load"),
  dirtyBadge: document.getElementById("dirty-badge"),
  unsavedBanner: document.getElementById("unsaved-banner"),
  saveMsg: document.getElementById("save-msg"),
  log: document.getElementById("log"),
};

let transport = null; // 接続中の SerialLineTransport
let busy = false; // 読み込み中は次の操作を受け付けない
let currentPort = null;
// 画面に出しているキーマップ。{ info, codes[layer][index], caps[layer][index](マスの部品), selected: {layer, index} | null }
let model = null;
// 「保存済み(Flash と同じ)」とみなしている keycode の写し[layer][index]。
// ツールは Flash の中身を読めないので、接続したときの内容、または最後に保存・読み直したときの内容とする。
// これと画面の内容との違いが「未保存の変更」。再読み込みでは変えない。接続し直すと作り直す
let baseline = null;
// SAVE / LOAD / RESET がタイムアウトしたあと、遅れて届いた応答の行を受け取る入れ物
let lateCapture = null;

function setStatus(kind, text) {
  els.status.className = "status status-" + kind;
  els.status.textContent = text;
  els.statusDot.className = "dot dot-" + kind;
}

// 未接続・非対応ブラウザの画面(接続すると隠れる)。mode: idle / busy / error / lost / unsupported
const WELCOME_TEXT = {
  idle: ["キーボードをつないでください", "USBでつないで、「接続する」を押すと、いまのキーの割り当てを読み取ります。"],
  busy: ["キーボードを選んでください", "画面に出る選択ウィンドウで、キーボードを選んで、「接続」を押してください。"],
  error: ["つながりませんでした", "キーボードが選ばれなかったか、ほかのアプリが使っています。もう一度「接続する」を押してください。"],
  lost: ["接続が切れました", "USBをつなぎ直して、もう一度「接続する」を押してください。"],
  unsupported: ["このブラウザでは使えません", "tinykeemap はPC版の Chrome と Edge で使えます。"],
};

// 非対応のとき、PC に持っていけるように、このページの URL を見せる
function pageUrl() {
  return /^https?:$/.test(location.protocol) ? location.origin + location.pathname : location.href;
}

function setWelcome(mode, reason) {
  const t = WELCOME_TEXT[mode];
  const unsupported = mode === "unsupported";
  els.welcomeTitle.textContent = t[0];
  els.welcomeBody.textContent = t[1];
  els.connect.hidden = unsupported;
  els.connect.disabled = mode === "busy";
  els.connect.textContent = mode === "busy" ? "接続中…" : "接続する";
  els.welcomeError.hidden = !(mode === "error" || mode === "lost");
  els.welcomeCable.hidden = mode !== "error";
  els.welcomeReason.textContent = reason ? String(reason) : "";
  els.welcomeUnsupported.hidden = !unsupported;
  els.welcomeHelp.hidden = unsupported;
  els.conn.hidden = unsupported;
  if (unsupported) els.welcomeUrl.textContent = pageUrl() + location.hash;
  else setStatus(mode === "busy" ? "busy" : "off", mode === "busy" ? "接続中…" : "未接続");
  els.welcome.hidden = false;
  document.body.classList.add("is-off");
}

function copyPageUrl() {
  const done = (text) => {
    els.btnCopyUrl.textContent = text;
    setTimeout(() => { els.btnCopyUrl.textContent = "リンクをコピー"; }, 2000);
  };
  if (!navigator.clipboard) { done("コピーできません"); return; }
  navigator.clipboard.writeText(pageUrl() + location.hash).then(() => done("コピーしました"), () => done("コピーできません"));
}

function showError(message, isWarning) {
  els.error.textContent = message;
  els.error.className = "error" + (isWarning ? " warn" : "");
  els.error.hidden = false;
}

function clearError() {
  els.error.hidden = true;
  els.error.textContent = "";
}

// ログに出す1行の最大の文字数。これより長い行(LAYOUT の応答など)は、先頭だけを出し、全文はブラウザのコンソールに出す
const LOG_LINE_MAX = 200;

function log(kind, text) {
  const span = document.createElement("span");
  span.className = kind;
  if (text.length > LOG_LINE_MAX) {
    console.log("tinykeemap log (" + text.length + " 文字):", text);
    text = text.slice(0, LOG_LINE_MAX) + "…(全 " + text.length + " 文字。全文はブラウザのコンソールに出しました)";
  }
  span.textContent = text + "\n";
  els.log.appendChild(span);
  while (els.log.childNodes.length > 300) els.log.removeChild(els.log.firstChild);
  els.log.scrollTop = els.log.scrollHeight;
}

function updateButtons() {
  const connected = transport !== null;
  const broken = connected && transport.syncState === "broken"; // 応答が途絶えた。接続し直すまで操作できない
  if (connected) { // 接続したら、未接続の画面は隠す(切断は「…」メニュー)
    els.welcome.hidden = true;
    document.body.classList.remove("is-off");
  }
  els.reload.disabled = !connected || busy || broken;
  els.disconnect.disabled = !connected;
  updateEditControls();
  updateSaveControls();
  updateSettingsControls();
}

// 編集・保存の操作は、キーマップを表示していて、通信中でも応答なしでもないときだけできる
function canOperate() {
  return transport !== null && !busy && model !== null && transport.syncState !== "broken";
}

function updateSaveControls() {
  const usable = canOperate();
  els.btnSave.disabled = !usable;
  els.menuShare.disabled = !usable;
  els.menuLayout.disabled = !usable;
  els.menuLayoutClear.hidden = !(model !== null && model.custom !== null);
  els.menuLayoutClear.disabled = !usable;
  els.btnLoad.disabled = !usable;
  els.menuReset.disabled = !usable;
  els.menuDirect.disabled = !usable;
}

function updateEditControls() {
  const usable = canOperate();
  els.editPick.querySelectorAll("button, input").forEach((el) => { el.disabled = !usable; });
  if (pickKind === "layer") updateLayerPick(); // 切り替え先 L0 は、TO のときだけ選べる
  els.kcHex.disabled = !usable;
  els.btnSet.disabled = !(usable && model.selected !== null);
  updateRevert();
}

// 「元に戻す」: 選んでいるキーが未保存のときだけ出す(戻す先は、読み込んだ値・保存した値)
function canRevert() {
  if (!model || !model.selected || !baselineFits(model.codes)) return false;
  const { layer, index } = model.selected;
  return model.codes[layer][index] !== baseline[layer][index];
}

function updateRevert() {
  els.btnRevert.hidden = !canRevert();
  els.btnRevert.disabled = !canOperate();
}

function clearResults() {
  closePopups();
  els.keymapPanel.hidden = true;
  els.editPanel.hidden = true;
  els.info.replaceChildren();
  els.keymap.replaceChildren();
  els.layerTabs.querySelectorAll(".tab, .tab-edit").forEach((t) => t.remove());
  model = null;
  els.settingsBody.replaceChildren();
  setUi.built = false;
  applyView();
  updateUnsavedBanner();
  setDeviceLayers(0); // 接続していない間は、レイヤー数が分からない
  setDeviceLayerStep(false);
  renderPicker();
  els.kcHex.value = "";
  updatePreview();
  clearEditMessage();
  clearSaveMessage();
  refreshDirtyMarks();
}

// コマンドを1つ送り、応答が返るまで待つ(リクエスト/レスポンス方式)。
// 呼び出しは待ち行列に入り、必ず1つずつ順番に実行される
let requestQueueTail = Promise.resolve();

function request(command, timeoutMs) {
  const result = requestQueueTail.then(() => doRequest(command, timeoutMs));
  requestQueueTail = result.catch(() => { /* 失敗しても次の呼び出しは実行する */ });
  return result;
}

async function doRequest(command, timeoutMs) {
  if (!transport) throw new Error("接続されていません");
  const t = transport;

  // 前のコマンドがタイムアウトしていたら、遅れた応答が届くまで待つ(応答の取り違えを防ぐ)
  if (t.syncState !== "ready") {
    setStatus("busy", "遅れた応答を待っています…");
    log("dbg", "(前のコマンドの遅れた応答を待っています)");
  }
  await t.whenReady();
  if (transport !== t) throw new Error("接続が切れました");

  log("tx", "> " + command);
  await t.writeLine(command);
  let line;
  try {
    line = await t.readLine(timeoutMs || timeoutFor(command));
  } catch (e) {
    log("bad", "! " + e.message);
    throw e;
  }
  log("rx", "< " + line);
  return parseResponse(line);
}

/* ---- 設定(CFG。protocol.md §4) ---- */

// "lname0 led led_mode=layer|press|breathe|off ..." → [{ name, options }]
// options は、候補の配列。候補のない名前(自由な値)は null
function parseCfgList(data) {
  const out = [];
  for (const token of data.split(/\s+/)) {
    if (!token) continue;
    const eq = token.indexOf("=");
    if (eq < 0) out.push({ name: token, options: null });
    else if (eq > 0) out.push({ name: token.slice(0, eq), options: token.slice(eq + 1).split("|").filter(Boolean) });
  }
  return out;
}

// 通信に入れてよい名前と値(空白や改行を入れると、別のコマンドになってしまうため)
function checkCfgToken(text, what) {
  if (!/^[A-Za-z0-9_,-]+$/.test(text)) throw new Error("設定の" + what + "に使えない文字があります: " + text);
}

// 設定の値を読む(値が空のときは "")
async function cfgGet(name) {
  checkCfgToken(name, "名前");
  const resp = await request("CFG GET " + name);
  return resp.data;
}

// 設定を書き換える(RAM だけ。確定は SAVE)。値を省く(undefined か "")と、初期値に戻る
async function cfgSet(name, value) {
  checkCfgToken(name, "名前");
  if (value === undefined || value === "") {
    await request("CFG SET " + name);
    return;
  }
  const text = String(value);
  checkCfgToken(text, "値");
  await request("CFG SET " + name + " " + text);
}

// 設定の名前の一覧と、いまの値を、すべて読む
//   戻り値: { names: [名前...], options: { 名前: [候補...] }, values: { 名前: 値 } }
async function readCfgAll() {
  const list = parseCfgList((await request("CFG LIST")).data);
  const cfg = { names: [], options: {}, values: {} };
  for (const item of list) {
    cfg.names.push(item.name);
    if (item.options) cfg.options[item.name] = item.options;
    cfg.values[item.name] = await cfgGet(item.name);
  }
  return cfg;
}

// readCfgAll の、ERR で失敗したときは null を返す版(通信が切れたなどは、そのまま投げる)
async function tryReadCfg() {
  try {
    return await readCfgAll();
  } catch (e) {
    if (e instanceof ProtocolError) {
      log("bad", "! 設定を読めませんでした: ERR " + e.code + (e.message ? " " + e.message : ""));
      return null;
    }
    throw e;
  }
}

// 「デバイス情報」に、設定の名前を1行足す(確認用)
function renderCfgInfoRow(cfg) {
  const old = els.info.querySelector("[data-cfg-row]");
  if (old) { old.previousElementSibling.remove(); old.remove(); }
  const dt = document.createElement("dt");
  dt.textContent = "設定の名前 (CFG LIST)";
  const dd = document.createElement("dd");
  dd.dataset.cfgRow = "1";
  dd.textContent = cfg ? cfg.names.length + " 個: " + cfg.names.join(" ") : "-";
  els.info.append(dt, dd);
}

function renderInfo(info, rawInfo, layoutResult) {
  els.info.replaceChildren();
  const rows = [
    ["機種名 (name)", info.name],
    ["プロトコル (proto)", String(info.proto)],
    ["ファーム (fw)", info.fw],
    ["キー数 (keys)", String(info.keys)],
    ["行 × 列 (rows × cols)", info.rows + " × " + info.cols],
    ["レイヤー数 (layers)", String(info.layers)],
    ["設定 (cfg)", info.cfg ? "対応" : "なし"],
    ["レイヤー名の最大の文字数 (lname)", info.cfg ? String(info.lname) : "-"],
    ["LAYOUT コマンド (layout)", info.layout ? "対応" : "なし"],
    ["保存 (saved)", info.saved === null ? "-" : info.saved === 1 ? "保存済み" : "保存していない変更あり"],
    ["キーの並び", describeLayout(layoutResult)],
  ];
  // 知らないキーも、将来の確認用にそのまま表示する
  const known = new Set(["name", "proto", "fw", "keys", "rows", "cols", "layers", "cfg", "lname", "layout", "saved"]);
  for (const k of Object.keys(rawInfo)) {
    if (!known.has(k)) rows.push([k, rawInfo[k]]);
  }
  for (const [label, value] of rows) {
    const dt = document.createElement("dt");
    dt.textContent = label;
    const dd = document.createElement("dd");
    dd.textContent = value;
    els.info.append(dt, dd);
  }
}

// マスの下に添える注釈(名前など)
function capNote(code) {
  if (code === 0x0000) return "無効";
  if (code === 0x0001) return "透過";
  const k = findKeycode(code);
  if (!k) return "(一覧にない値)";
  if (isLayerStep(code)) return k.label;
  if (k.cap) return k.cap; // 修飾キー付きは「Shift+A」のように短く
  // レイヤー切り替えは、表示名が長いので、MO(1) のような名前を出す
  if (k.group === "layer") return k.warn ? k.name + "(範囲外)" : k.name;
  // ふつうのキーは、F11 や ← のような読みやすい表示名を出す(修飾キー付きと同じ表示にそろえる)
  return k.label;
}

// ---- キーの絵(マスの大きさと並べ方) ----

// 1u(キー1つぶん)の大きさ。機種の幅と画面の幅から、40〜80px の間で決める
const UNIT_MIN = 40;
const UNIT_MAX = 80;
// いまの大きさと、それに合わせた表示の形(小さいときは、番号を隠し、1行にまとめる)
const stage = { u: 0, pad: 2, two: true, showIdx: true, mainSize: 17 };

function setStageMetrics(u) {
  stage.u = u;
  stage.pad = Math.max(2, Math.round(u * 0.045));
  stage.two = u >= 56; // 2段(上に小さく修飾キー、下に大きくキー名)
  stage.showIdx = u >= 64; // 左上の index
  stage.mainSize = u >= 64 ? 17 : (u >= 50 ? 14 : 12);
}

function computeUnit() {
  const w = els.keymap.clientWidth;
  const lw = model && model.layout ? model.layout.width : 0;
  if (!w || !lw) return UNIT_MAX;
  return Math.max(UNIT_MIN, Math.min(UNIT_MAX, Math.floor(w / lw)));
}

function setStageSize(box) {
  box.style.width = model.layout.width * stage.u + "px";
  box.style.height = model.layout.height * stage.u + "px";
}

function setCapGeometry(cap, p) {
  cap.style.left = p.x * stage.u + stage.pad + "px";
  cap.style.top = p.y * stage.u + stage.pad + "px";
  cap.style.width = p.w * stage.u - 2 * stage.pad + "px";
  cap.style.height = p.h * stage.u - 2 * stage.pad + "px";
}

// 文字がマスの幅に収まる大きさ(最大 maxPx、最小 9px)。半角は 0.6 文字ぶん、それ以外は 1 文字ぶんとして数える
function fitFontSize(text, maxPx, capWidth) {
  let units = 0;
  for (const ch of text) units += ch.charCodeAt(0) < 0x250 ? 0.6 : 1;
  if (units === 0) return maxPx;
  return Math.max(9, Math.min(maxPx, Math.floor((capWidth - 8) / units)));
}

// マス1つの中身(index・短い名前)を作り直す。最初の表示と、SET のあとの更新の両方で使う
// 16進は出さない(マスにカーソルを載せたときの title と、読み上げの文にだけ入れる)
function fillCap(cap, layerIndex, index, code) {
  const face = capFace(code, !stage.two);
  cap.replaceChildren();
  cap.classList.toggle("none", face.kind === "none");
  cap.classList.toggle("trans", face.kind === "trans");
  if (stage.showIdx) {
    const idx = document.createElement("span");
    idx.className = "idx";
    idx.setAttribute("aria-hidden", "true");
    idx.textContent = String(index);
    cap.append(idx);
  }
  if (face.small !== "") {
    const small = document.createElement("span");
    small.className = "small";
    small.textContent = face.small;
    cap.append(small);
  }
  const main = document.createElement("span");
  main.className = "main";
  const p = model.layout.layout[index];
  main.style.fontSize = fitFontSize(face.main, face.kind === "normal" ? stage.mainSize : 12, p.w * stage.u - 2 * stage.pad) + "px";
  main.textContent = face.main;
  cap.append(main);
  cap.dataset.title = hex4(code) + "  " + capNote(code);
  cap.title = cap.dataset.title;
  cap.dataset.label = "レイヤー " + layerIndex + " キー " + index + ": " + capNote(code);
  cap.setAttribute("aria-label", cap.dataset.label);
}

function renderLayer(layerIndex, codes, info) {
  const section = document.createElement("div");
  section.className = "layer";
  section.hidden = layerIndex !== model.current; // 絵に出すのは、いま選んでいるレイヤーだけ
  model.sections[layerIndex] = section;

  // 機種定義(resolveLayout の結果)の位置と幅で、マスを並べる。位置がない index(null)には、マスを作らない
  const wrap = document.createElement("div");
  wrap.className = "stage-wrap";
  const box = document.createElement("div");
  box.className = "stage";
  setStageSize(box);

  model.caps[layerIndex] = [];
  model.stages[layerIndex] = box;
  codes.forEach((code, index) => {
    const p = model.layout.layout[index];
    if (!p) {
      model.caps[layerIndex].push(null);
      return;
    }
    const cap = document.createElement("button");
    cap.type = "button";
    cap.className = "cap";
    cap.setAttribute("aria-pressed", "false");
    cap.addEventListener("click", () => selectKey(layerIndex, index));
    setCapGeometry(cap, p);
    fillCap(cap, layerIndex, index, code);
    box.appendChild(cap);
    model.caps[layerIndex].push(cap);
  });

  wrap.appendChild(box);
  section.appendChild(wrap);
  els.keymap.appendChild(section);
}

// 画面の幅が変わったとき、マスの大きさと表示の形を合わせ直す
let relayoutQueued = false;
function relayoutStage() {
  if (!model || model.view === "settings" || model.caps.length === 0 || relayoutQueued) return; // 設定の面では、キーの絵が隠れていて、幅が測れない
  relayoutQueued = true;
  requestAnimationFrame(() => {
    relayoutQueued = false;
    if (!model) return;
    const u = computeUnit();
    if (u === stage.u) return;
    setStageMetrics(u);
    model.caps.forEach((row, l) => {
      setStageSize(model.stages[l]);
      row.forEach((cap, i) => {
        if (!cap) return;
        setCapGeometry(cap, model.layout.layout[i]);
        fillCap(cap, l, i, model.codes[l][i]);
      });
    });
    refreshDirtyMarks();
  });
}

// ファームのキーの並び(LAYOUT。protocol.md「LAYOUT の応答」)を読んで、キーの並びの候補にする
//   戻り値: { origin: "firmware", label: "", kle: KLE の配列 | null, error: 文 | null }
//   ERR(古いファームの BADCMD など)・中身なし・読めない JSON は、kle を null にして、error に理由を入れる(次の候補へ)
//   タイムアウトや切断は、ほかのコマンドと同じく、そのまま投げる
async function readFirmwareLayout() {
  const c = { origin: "firmware", label: "", kle: null, error: null };
  try {
    const resp = await request("LAYOUT");
    if (resp.data === "") {
      c.error = "中身がありません";
    } else {
      const v = JSON.parse(resp.data);
      if (Array.isArray(v)) c.kle = v;
      else c.error = "KLE の JSON として読めません(最も外側が配列ではありません)";
    }
  } catch (e) {
    if (e instanceof ProtocolError) c.error = e.code === "BADRESP" ? e.message : "ERR " + e.code + (e.message ? " " + e.message : "");
    else if (e instanceof SyntaxError) c.error = "JSON として読めません";
    else throw e;
  }
  if (c.error) log("bad", "! ファームのキーの並び(LAYOUT)を使えません: " + c.error);
  return c;
}

// INFO → (LAYOUT)→ 全レイヤーの DUMP を順に読んで表示する
async function loadAll(startLayer) {
  busy = true;
  updateButtons();
  clearError();
  clearResults();
  setStatus("busy", "読み込み中…");
  try {
    const rawInfoResp = await request("INFO");
    const rawInfo = parseInfoData(rawInfoResp.data);
    const info = normalizeInfo(rawInfo);
    // キーの並びの候補を、使う順番に並べる: 読み込んだ配列 → ファームの LAYOUT → layouts/<機種名>.json(どれもなければ格子)
    const custom = findCustomLayout(info.name);
    const def = findDeviceDef(info.name); // 既定のレイヤー名
    const candidates = [];
    if (custom) candidates.push({ origin: "custom", label: custom.fileName, kle: custom.kle, error: null });
    let firmwareUsable = false;
    if (info.layout) {
      const fw = await readFirmwareLayout();
      candidates.push(fw);
      if (fw.kle) {
        const checked = checkKle(fw.kle, info);
        firmwareUsable = checked.ok;
        if (!checked.ok) log("bad", "! ファームのキーの並び(LAYOUT)を使えません: " + checked.reason);
      }
    }
    // ファームの並びが使えるときは、layouts/ を読まない(layouts/ は、LAYOUT のない古いファームのため)
    if (!firmwareUsable) {
      const fileKle = await fetchLayoutFile(info.name);
      if (fileKle) candidates.push({ origin: "file", label: layoutFilePath(info.name), kle: fileKle, error: null });
    }
    const layoutResult = resolveLayout(info, def, candidates);
    renderInfo(info, rawInfo, layoutResult);
    // レイヤー切り替え(MO(n) / TG(n) / TO(n))の一覧を、このデバイスのレイヤー数に合わせて作り直す
    setDeviceLayers(info.layers);
    setDeviceLayerStep(info.cfg);
    renderPicker();

    const warnings = [];
    if (info.proto !== 1) {
      warnings.push("このツールは proto=1 用です。デバイスは proto=" + info.proto + " なので、正しく表示できない可能性があります。");
    }
    if (info.rows * info.cols !== info.keys && layoutResult.source === "grid") {
      warnings.push("rows × cols (" + info.rows * info.cols + ") が keys (" + info.keys + ") と一致しないため、1行に並べて表示します。");
    }

    warnings.push(...layoutResult.warnings);
    if (layoutResult.origin === "grid" && candidates.length === 0) {
      warnings.push("この機種のキーの並びがありません。「…」の「配列を読み込む…」で、KLE ファイルを選んでください。");
    }

    model = { info, codes: [], caps: [], stages: [], sections: [], tabs: null, current: 0, layout: layoutResult, custom, selected: null, deviceUnsaved: info.saved === 0, cfg: null, editingLayer: null, view: "keymap" };
    els.keymapPanel.hidden = false;
    setStageMetrics(computeUnit());
    for (let layer = 0; layer < info.layers; layer++) {
      const resp = await request("DUMP " + layer);
      const codes = parseDumpData(resp.data, info.keys);
      model.codes[layer] = codes;
      renderLayer(layer, codes, info);
    }
    // 設定(cfg=1 のファームだけ)。読めなかったときは、設定の機能を使わない
    if (info.cfg) {
      model.cfg = await tryReadCfg();
      renderCfgInfoRow(model.cfg);
      if (!model.cfg) warnings.push("設定を読めませんでした。設定の機能は使えません。");
    }
    buildTabs();
    // 再読み込みや配列の読み込みでは、見ているレイヤーを保つ(接続したときは、レイヤー 0)
    if (typeof startLayer === "number" && startLayer > 0 && startLayer < info.layers) {
      model.current = startLayer;
      model.sections.forEach((sec, l) => { sec.hidden = l !== startLayer; });
      updateTabs();
    }
    // 最初の読み込みでは、今の内容を「保存済み」とみなす。再読み込みでは、前の基準を保つ
    if (!baselineFits(model.codes)) baseline = copyCodes(model.codes);
    refreshDirtyMarks();
    updateUnsavedBanner();
    els.editPanel.hidden = false;
    applyView();
    renderPicker(); // レイヤー切り替えの欄に、レイヤー名(MAC・EDIT)を出すため、model を作ったあとにも作り直す

    setStatus("on", "接続中 (" + info.name + ")");
    if (warnings.length > 0) showError(warnings.join("\n"), true);
  } catch (e) {
    if (transport === null) return; // 切断が原因のときは onClosed 側で表示済み
    model = null; // 途中までしか読めていないキーマップは、編集させない
    els.editPanel.hidden = true;
    setStatus("err", e instanceof SyncBrokenError ? "応答なし" : "読み込み失敗");
    showError(describeError(e));
  } finally {
    busy = false;
    updateButtons();
  }
}

/* ---- キーの編集 ---- */

function showEditMessage(kind, text) {
  els.editMsg.className = "edit-msg " + kind; // kind: ok / fail / info
  els.editMsg.textContent = text;
  els.editMsg.hidden = false;
}

function clearEditMessage() {
  els.editMsg.hidden = true;
  els.editMsg.textContent = "";
}

// 選ぶ欄の状態(種類のタブと、カテゴリ)
let pickKind = "key"; // "key" | "layer"
let pickCat = "basic";

// 選ぶ欄(種類のタブ、カテゴリ、キーのボタンの一覧)を作り直す
//   名前の検索に文字があるときは、カテゴリに関係なく、当てはまるキーをすべて出す
function renderPicker() {
  const usable = canOperate();
  const searching = pickKind === "key" && els.kcSearch.value.trim() !== "";
  for (const [btn, kind] of [[els.kindKey, "key"], [els.kindLayer, "layer"]]) {
    btn.classList.toggle("active", pickKind === kind);
    btn.setAttribute("aria-pressed", pickKind === kind ? "true" : "false");
  }
  els.pickKey.hidden = pickKind !== "key";
  els.pickLayer.hidden = pickKind !== "layer";
  els.kcGrid.hidden = pickKind !== "key";
  els.kcCats.replaceChildren();
  for (const c of KEY_CATEGORIES) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "cat";
    btn.dataset.cat = c.id;
    btn.textContent = c.title;
    const on = !searching && pickCat === c.id;
    btn.classList.toggle("active", on);
    btn.setAttribute("aria-pressed", on ? "true" : "false");
    btn.disabled = !usable;
    els.kcCats.appendChild(btn);
  }
  if (pickKind === "layer") {
    buildLayerPick(usable);
    markPicked();
    return;
  }
  const list = searching ? searchKeycodes(els.kcSearch.value) : KEYCODES.filter((k) => keyCategory(k) === pickCat);
  els.kcGrid.replaceChildren();
  if (list.length === 0) {
    const p = document.createElement("p");
    p.className = "kgrid-empty";
    p.textContent = "当てはまるキーがありません。";
    els.kcGrid.appendChild(p);
  }
  for (const k of list) {
    const face = capFace(k.code, false);
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "kb";
    btn.dataset.code = String(k.code);
    btn.title = k.label + (k.warn ? "(" + k.warn + ")" : "");
    btn.disabled = !usable;
    if (face.small !== "") {
      const small = document.createElement("span");
      small.className = "small";
      small.textContent = face.small;
      btn.appendChild(small);
    }
    const main = document.createElement("span");
    main.className = "main";
    main.textContent = face.main;
    btn.appendChild(main);
    els.kcGrid.appendChild(btn);
  }
  markPicked();
}

/* ---- レイヤー切り替え(MO・TG・TO と、切り替え先) ---- */

// 種類のボタンの文言。MO(n) などの表記も、ボタンに残す(VIA などと名前をそろえるため)
const LAYER_KIND_UI = {
  MO: { title: "押している間だけ", desc: "指を離すと、元のレイヤーに戻ります" },
  TG: { title: "押すたびに切り替え", desc: "もう一度押すと、元に戻ります" },
  TO: { title: "そのレイヤーへ移る", desc: "そのレイヤーだけを有効にします。押している間の MO は残ります" },
};
// 次・前のレイヤー: [値, ボタンの名前, 説明]
const LAYER_STEP_UI = [
  [0x7e00, "次のレイヤー", "1つ先へ(空のレイヤーは飛ばす)"],
  [0x7e01, "前のレイヤー", "1つ前へ(空のレイヤーは飛ばす)"],
];
let lkindDefault = "MO"; // keycode がレイヤー切り替えでないときに、切り替え先のボタンを押したときの種類
let ltargetDefault = 1; // 同じく、種類のボタンを押したときの切り替え先

// 種類(MO・TG・TO)と、切り替え先(L0〜)のボタンを作る。個数は、デバイスのレイヤー数(INFO の layers)に合わせる
function buildLayerPick(usable) {
  els.lkKinds.replaceChildren();
  els.lkTargets.replaceChildren();
  if (deviceLayers === 0) {
    const p = document.createElement("p");
    p.className = "kgrid-empty";
    p.textContent = "接続すると、ここに出ます。";
    els.lkKinds.appendChild(p);
    return;
  }
  for (const kind of LAYER_KEY_KINDS) {
    const ui = LAYER_KIND_UI[kind.name];
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "lk";
    btn.dataset.kind = kind.name;
    btn.disabled = !usable;
    const head = document.createElement("span");
    head.className = "lk-head";
    const title = document.createElement("span");
    title.className = "lk-title";
    title.textContent = ui.title;
    const code = document.createElement("span");
    code.className = "lk-code";
    code.textContent = kind.name + "(n)";
    head.append(title, code);
    const desc = document.createElement("span");
    desc.className = "lk-desc";
    desc.textContent = ui.desc;
    btn.append(head, desc);
    els.lkKinds.appendChild(btn);
  }
  // 次・前のレイヤー(対応しているファームだけ。切り替え先は選ばない)
  if (deviceLayerStep) {
    for (const [code, name, text] of LAYER_STEP_UI) {
      const btn = document.createElement("button");
      btn.type = "button";
      btn.className = "lk";
      btn.dataset.step = String(code);
      btn.disabled = !usable;
      const head = document.createElement("span");
      head.className = "lk-head";
      const title = document.createElement("span");
      title.className = "lk-title";
      title.textContent = name;
      head.append(title);
      const desc = document.createElement("span");
      desc.className = "lk-desc";
      desc.textContent = text;
      btn.append(head, desc);
      els.lkKinds.appendChild(btn);
    }
  }
  const nameOf = (n) => (model && model.layout ? layerName(n) : "");
  for (let n = 0; n < deviceLayers && n <= LAYER_KEY_MAX; n++) {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "lt";
    btn.dataset.n = String(n);
    btn.disabled = !usable;
    const num = document.createElement("span");
    num.className = "lt-num";
    num.textContent = "L" + n;
    btn.appendChild(num);
    if (nameOf(n)) {
      const name = document.createElement("span");
      name.className = "lt-name";
      name.textContent = nameOf(n);
      btn.appendChild(name);
    }
    els.lkTargets.appendChild(btn);
  }
}

// 入力欄の keycode に合わせて、種類・切り替え先のボタンの印と、押せるかどうかを決める
//   切り替え先 L0 は、TO のときだけ選べる(MO(0)・TG(0) は何もしない)
function updateLayerPick() {
  const p = parseKeycodeText(els.kcHex.value);
  const lk = p.ok ? decodeLayerKey(p.code) : null;
  const usable = canOperate();
  const effectiveKind = lk ? lk.kind.name : lkindDefault;
  const step = p.ok && isLayerStep(p.code);
  // 次・前のレイヤーのときは、切り替え先を出さない
  els.lkTargets.hidden = step;
  els.lkTargets.previousElementSibling.hidden = step;
  els.lkKinds.querySelectorAll(".lk").forEach((b) => {
    const on = b.dataset.step !== undefined
      ? step && Number(b.dataset.step) === p.code
      : lk !== null && b.dataset.kind === lk.kind.name;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", on ? "true" : "false");
  });
  els.lkTargets.querySelectorAll(".lt").forEach((b) => {
    const n = Number(b.dataset.n);
    const on = lk !== null && lk.n === n;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", on ? "true" : "false");
    b.disabled = !usable || (n === 0 && effectiveKind !== "TO");
  });
}

// 次・前のレイヤーのボタン
function onLayerStepClick(code) {
  els.kcHex.value = keycodeHex(code);
  updatePreview();
}

// 種類のボタン: 切り替え先は、いまの値を引き継ぐ(L0 は TO 以外で選べないので、そのときは L1)
function onLayerKindClick(name) {
  const kind = LAYER_KEY_KINDS.find((x) => x.name === name);
  const p = parseKeycodeText(els.kcHex.value);
  const cur = p.ok ? decodeLayerKey(p.code) : null;
  let n = cur ? cur.n : ltargetDefault;
  if (n === 0 && name !== "TO") n = Math.min(1, deviceLayers - 1);
  if (n >= deviceLayers) n = deviceLayers - 1;
  lkindDefault = name;
  ltargetDefault = n;
  els.kcHex.value = keycodeHex(kind.base + n);
  updatePreview();
}

// 切り替え先のボタン: 種類は、いまの値を引き継ぐ(レイヤー切り替えでなければ、前に選んだ種類。はじめは MO)
function onLayerTargetClick(n) {
  const p = parseKeycodeText(els.kcHex.value);
  const cur = p.ok ? decodeLayerKey(p.code) : null;
  const kind = cur ? cur.kind : LAYER_KEY_KINDS.find((x) => x.name === lkindDefault);
  lkindDefault = kind.name;
  ltargetDefault = n;
  els.kcHex.value = keycodeHex(kind.base + n);
  updatePreview();
}

// 入力欄の keycode と同じボタンに、印を付ける
//   修飾キー付き(Ctrl+↓ など)のときは、中のキー(↓)のボタンに印を付ける。修飾キーのチェックボックスも、ここで合わせる
function markPicked() {
  const p = parseKeycodeText(els.kcHex.value);
  const ms = p.ok ? modState(p.code) : null;
  const code = p.ok ? (ms ? ms.baseCode : p.code) : null;
  els.kcGrid.querySelectorAll(".kb").forEach((b) => {
    const on = code !== null && Number(b.dataset.code) === code;
    b.classList.toggle("on", on);
    b.setAttribute("aria-pressed", on ? "true" : "false");
  });
  updateModBoxes(ms);
  if (pickKind === "layer") updateLayerPick();
}

/* ---- 修飾キーのチェックボックス(Ctrl・Shift・Alt・GUI) ---- */

// 値を、{ baseCode, bits, isRight } に分ける。修飾キーを付けられない値(レイヤー切り替え、修飾キー単体、
// 何もしない・透過、一覧にない値など)は null。bits は、付いている修飾キーのビット(Ctrl 0x0100 … GUI 0x0800)
function modState(code) {
  const m = splitModified(code);
  if (m) return { baseCode: m.baseCode, bits: m.mods.reduce((a, x) => a | x.bit, 0), isRight: m.isRight };
  if (code >= BASIC_KEY_MIN && code <= BASIC_KEY_MAX && KEYCODE_BY_CODE.has(code)) {
    return { baseCode: code, bits: 0, isRight: false };
  }
  return null;
}

// チェックボックスの横の名前を、いまの表記(Mac は Option・Cmd など)にする
function updateModLabels() {
  for (const span of document.querySelectorAll("#mod-box [data-mod-label]")) {
    const kind = MOD_KINDS.find((m) => m.bit === Number(span.dataset.modLabel));
    if (kind) span.textContent = modLabel(kind);
  }
}

// チェックボックスを、入力欄の keycode に合わせる。付けられるのは、基本キーだけ。
// 右側の修飾キー付き(RSFT(KC_A) など)は、チェックの状態だけ見せて、触れなくする(直接入力で変える)
function updateModBoxes(ms) {
  const usable = canOperate();
  const editable = usable && ms !== null && !ms.isRight;
  for (const box of els.modBoxes) {
    box.checked = ms !== null && (ms.bits & Number(box.dataset.bit)) !== 0;
    box.disabled = !editable;
  }
  els.modHint.hidden = !(ms !== null && ms.isRight);
}

// チェックボックスを押したとき: 入力欄の keycode に、修飾キーを付け外しする(左側のみ)
function onModToggle() {
  const p = parseKeycodeText(els.kcHex.value);
  const ms = p.ok ? modState(p.code) : null;
  if (ms === null || ms.isRight) return;
  let bits = 0;
  for (const box of els.modBoxes) if (box.checked) bits |= Number(box.dataset.bit);
  els.kcHex.value = keycodeHex(ms.baseCode | bits);
  updatePreview();
}

// 選んだマスの keycode に合わせて、種類のタブとカテゴリを切り替える(名前の検索は空にする)
function syncPickerTo(code) {
  els.kcSearch.value = "";
  if (decodeLayerKey(code) || isLayerStep(code)) {
    pickKind = "layer";
  } else {
    pickKind = "key";
    let k = KEYCODE_BY_CODE.get(code);
    if (!k && code >= 0x0100 && code <= 0x1fff) k = KEYCODE_BY_CODE.get(code & 0x00ff); // 修飾キー付きは、中のキーのカテゴリ
    if (k) pickCat = keyCategory(k);
  }
  renderPicker();
}

// 入力欄の内容を読み取って、下に「→ 0x0004 KC_A(A)」のように見せる
function updatePreview() {
  const text = els.kcHex.value;
  els.kcPreview.className = "kc-preview";
  if (text.trim() === "") {
    els.kcPreview.textContent = "";
    els.kcAfter.textContent = "—";
    markPicked();
    return;
  }
  const p = parseKeycodeText(text);
  if (!p.ok) {
    els.kcPreview.textContent = p.reason;
    els.kcPreview.classList.add("bad");
    els.kcAfter.textContent = "—";
    markPicked();
    return;
  }
  const k = findKeycode(p.code);
  els.kcPreview.textContent = "→ " + keycodeHex(p.code) + (k
    ? "  " + k.name + "(" + k.label + ")" + (k.warn ? "  ⚠ " + k.warn : "")
    : "  一覧にない値です。デバイスが対応していなければ、エラーになります");
  els.kcAfter.textContent = k ? k.label : "一覧にない値 " + keycodeHex(p.code);
  markPicked();
}

/* ---- 設定の面(LED・OLED・キーの表記。LED と OLED は、機種が持っている設定(CFG LIST)だけ出す) ---- */

// 効果の名前 → 画面の名前。ここにない名前(ファームが足したもの)は、その名前のまま出す。test は診断用なので出さない
const LED_MODE_LABELS = { layer: "レイヤーの色", press: "押すと光る", breathe: "ゆっくり変化", off: "消灯" };
const LED_MODE_HIDDEN = new Set(["test"]);
const LED_MIN = 10;
const LED_MAX = 100;
const LED_STEP = 5;
// パレット(23色)。見本のとおり。先頭の8色は、レイヤーの初期色を含む
const LED_PALETTE = [
  "2060FF", "20D0FF", "20FF40", "C0FF20", "FFD000", "FF8000", "FF2020", "FF2080",
  "80A0FF", "80E8FF", "80FF98", "E0FF90", "FFE880", "FFB870", "FF9090", "FF90C0",
  "C040FF", "20FFC0", "60FF20", "FFB000", "FF6040", "FF40C0", "FFFFFF",
];

// 設定の面の部品(buildSettings が作る)
const setUi = { built: false, chips: [], ranges: {}, rotChips: [], notChips: [], layers: [], open: -1 };

// 小さな部品を作る
function makeEl(tag, cls, text) {
  const e = document.createElement(tag);
  if (cls) e.className = cls;
  if (text !== undefined) e.textContent = text;
  return e;
}

// 「キーマップの面」と「設定の面」の、どちらを見せるか(model.view)を、画面に反映する
function applyView() {
  if (model !== null && model.view === "settings" && !model.cfg) model.view = "keymap"; // 設定を読めなくなったら、戻す
  const settings = model !== null && model.view === "settings";
  els.keymapPanel.hidden = model === null || settings;
  els.editPanel.hidden = model === null || settings;
  els.settingsPanel.hidden = !settings;
  els.btnSettings.hidden = !(model !== null && model.cfg);
  els.btnSettings.setAttribute("aria-pressed", settings ? "true" : "false");
  if (model !== null && !settings) relayoutStage();
}

function setView(view) {
  if (!model || !canOperate()) return;
  if (view === "settings" && !model.cfg) return;
  model.view = view;
  if (view === "settings") buildSettings();
  applyView();
  window.scrollTo(0, 0);
}

// 設定の面の部品を、通信中は押せなくする(「設定」のボタンも)
function updateSettingsControls() {
  const usable = canOperate();
  els.btnSettings.disabled = !usable;
  els.btnSettingsBack.disabled = !usable;
  els.settingsBody.querySelectorAll("button, input").forEach((e) => { e.disabled = !usable; });
}

// 設定を変えられなかったとき
function cfgFail(e) {
  if (transport === null) return;
  const detail = e instanceof ProtocolError ? "ERR " + e.code + (e.message ? " " + e.message : "") : describeError(e);
  showSaveMessage("fail", "設定を変えられませんでした(" + detail + ")。");
  syncSettings();
}

// 設定を1つ書き換えて、実際の値を読み直す(値を省くと、初期値に戻る)。そのあと、帯を saved に合わせる
async function setCfg(name, value) {
  try {
    clearSaveMessage();
    await cfgSet(name, value);
    model.cfg.values[name] = await cfgGet(name);
    syncSettings();
    await tryRefreshSaved();
  } catch (e) {
    cfgFail(e);
  }
}

// スライダーを動かしている間の送り方。名前ごとに、いちばん新しい値だけを、順に送る(送っている間に動いた分は、まとめる)。
// 送り終わると解決する Promise を返す(送っている最中に呼ぶと、同じ Promise)
const liveSend = {};
function sendLive(name, value) {
  const st = liveSend[name] || (liveSend[name] = { next: null, promise: null });
  st.next = String(value);
  if (!st.promise) {
    st.promise = (async () => {
      try {
        while (st.next !== null) {
          const v = st.next;
          st.next = null;
          await cfgSet(name, v);
        }
      } finally {
        st.promise = null;
      }
    })();
  }
  return st.promise;
}

// スライダー(led・oled)を動かしている間と、離したとき
function onRangeInput(name) {
  const r = setUi.ranges[name];
  const v = Number(r.range.value);
  r.val.textContent = v + "%";
  sendLive(name, v).catch(cfgFail); // 動かしている間も、LED や OLED が変わる
}

async function onRangeChange(name) {
  try {
    clearSaveMessage();
    await sendLive(name, Number(setUi.ranges[name].range.value));
    model.cfg.values[name] = await cfgGet(name);
    syncSettings();
    await tryRefreshSaved();
  } catch (e) {
    cfgFail(e);
  }
}

// 設定を、名前ごとに初期値に戻す(値なしで送って、実際の値を読み直す)。キーボードの RAM だけ。SAVE するまで保存されない
async function resetCfg(names) {
  try {
    clearSaveMessage();
    for (const name of names) {
      if (!model.cfg.names.includes(name)) continue;
      await cfgSet(name);
      model.cfg.values[name] = await cfgGet(name);
    }
    syncSettings();
    await tryRefreshSaved();
  } catch (e) {
    cfgFail(e);
  }
}

function resetLed() {
  const names = ["led", "led_mode"];
  for (let l = 0; l < model.info.layers; l++) names.push("lcolor" + l);
  return resetCfg(names);
}

// 色の丸を押したとき: そのレイヤーのパレットを開く(ほかは閉じる)
function toggleLedPalette(l) {
  setUi.open = setUi.open === l ? -1 : l;
  setUi.layers.forEach((row, i) => {
    if (!row) return;
    row.pal.hidden = i !== setUi.open;
    row.btn.setAttribute("aria-expanded", i === setUi.open ? "true" : "false");
  });
}

const OLED_ROTATIONS = [0, 90, 180, 270]; // 向き。ツールが知っている(CFG LIST の候補にはない)
const NOTATION_KEY = "tinykeemap.notation";

// 名前つきのスライダーを作る。戻り値は、節に足す部品([ラベル, 行])
function makeRange(name, labelText, min, max, hint) {
  const label = makeEl("div", "set-label");
  const lab = makeEl("label", "", labelText);
  lab.htmlFor = "set-" + name;
  label.append(lab, makeEl("span", "set-range-hint", hint));
  const row = makeEl("div", "set-range");
  const range = document.createElement("input");
  range.type = "range";
  range.id = "set-" + name;
  range.min = String(min);
  range.max = String(max);
  range.step = String(LED_STEP);
  range.addEventListener("input", () => onRangeInput(name));
  range.addEventListener("change", () => onRangeChange(name));
  const val = makeEl("span", "set-val");
  row.append(range, val);
  setUi.ranges[name] = { range, val, min, max };
  return [label, row];
}

// 向きのボタンに付ける、回した基板の小さな絵(0° は USB-C が上)
function makeBoardIcon(deg) {
  const ns = "http://www.w3.org/2000/svg";
  const svg = document.createElementNS(ns, "svg");
  svg.setAttribute("width", "22");
  svg.setAttribute("height", "28");
  svg.setAttribute("viewBox", "0 0 28 28");
  svg.setAttribute("aria-hidden", "true");
  const g = document.createElementNS(ns, "g");
  g.setAttribute("transform", "rotate(" + deg + " 14 14)");
  const body = document.createElementNS(ns, "rect");
  for (const [k, val] of [["x", "8"], ["y", "3"], ["width", "12"], ["height", "22"], ["rx", "2"], ["fill", "none"], ["stroke", "currentColor"], ["stroke-width", "1.5"]]) body.setAttribute(k, val);
  const usb = document.createElementNS(ns, "rect");
  for (const [k, val] of [["x", "11"], ["y", "3"], ["width", "6"], ["height", "3"], ["fill", "currentColor"]]) usb.setAttribute(k, val);
  g.append(body, usb);
  svg.append(g);
  return svg;
}

// キーの表記を切り替える("auto" / "mac" / "win")。ブラウザに保存する(使えないときは、このページを開いている間だけ)
function setNotation(mode) {
  setNotationMode(mode);
  try {
    localStorage.setItem(NOTATION_KEY, notationMode);
  } catch (e) {
    /* 保存できなくても、このページを閉じるまでは使える */
  }
  refreshNotation();
  syncSettings();
}

// 保存してある表記の選び方を、起動したときに読む
function loadNotation() {
  try {
    const saved = localStorage.getItem(NOTATION_KEY);
    if (saved) setNotationMode(saved);
  } catch (e) {
    /* 読めなければ、自動 */
  }
}

// 表記が変わったとき、表記を使っているところを、すべて作り直す
function refreshNotation() {
  updateModLabels();
  if (model) {
    model.caps.forEach((row, l) => row.forEach((cap, i) => {
      if (cap) fillCap(cap, l, i, model.codes[l][i]);
    }));
    refreshDirtyMarks();
  }
  updatePreview();
  renderPicker();
}

// 設定の面を、いまの設定(model.cfg)から作る。入るたびと、LOAD のあとに作り直す
function buildSettings() {
  const cfg = model.cfg;
  els.settingsBody.replaceChildren();
  setUi.chips = [];
  setUi.ranges = {};
  setUi.rotChips = [];
  setUi.notChips = [];
  setUi.layers = [];
  setUi.open = -1;
  const has = (name) => cfg.names.includes(name);

  // LED: 機種が LED の設定を1つも持っていなければ(CFG LIST にない)、節ごと出さない
  const colorLayers = [];
  for (let l = 0; l < model.info.layers; l++) if (has("lcolor" + l)) colorLayers.push(l);
  if (has("led_mode") || has("led") || colorLayers.length > 0) {
    const sec = makeEl("section", "set-sec");
    sec.setAttribute("aria-label", "LED");
    const head = makeEl("div", "set-sec-head");
    head.append(makeEl("h3", "", "LED"));
    const reset = makeEl("button", "btn-line", "初期値に戻す");
    reset.type = "button";
    reset.addEventListener("click", resetLed);
    head.append(reset);
    sec.append(head);

    // 効果(候補は CFG LIST から)
    if (has("led_mode")) {
      sec.append(makeEl("div", "set-label", "効果"));
      const chips = makeEl("div", "set-chips");
      for (const name of cfg.options.led_mode || []) {
        if (LED_MODE_HIDDEN.has(name)) continue;
        const b = makeEl("button", "set-chip", LED_MODE_LABELS[name] || name);
        b.type = "button";
        b.dataset.value = name;
        b.addEventListener("click", () => { if (cfg.values.led_mode !== name) setCfg("led_mode", name); });
        chips.append(b);
        setUi.chips.push(b);
      }
      sec.append(chips);
    }

    // 明るさ
    if (has("led")) sec.append(...makeRange("led", "明るさ", LED_MIN, LED_MAX, LED_MIN + "% 〜 " + LED_MAX + "%"));

    // レイヤーごとの色
    if (colorLayers.length > 0) {
      sec.append(makeEl("div", "set-label", "レイヤーの色"));
      const list = makeEl("div", "");
      list.style.marginTop = "4px";
      for (const l of colorLayers) {
        const row = makeEl("div", "set-layer");
        const nameEl = makeEl("div", "set-layer-name");
        const btn = makeEl("button", "set-colorbtn");
        btn.type = "button";
        btn.setAttribute("aria-label", "L" + l + " の色を選ぶ");
        btn.setAttribute("aria-haspopup", "true");
        btn.setAttribute("aria-expanded", "false");
        const dot = makeEl("span", "set-dot");
        btn.append(dot, makeEl("span", "caret", "▾"));
        btn.addEventListener("click", () => toggleLedPalette(l));
        row.append(nameEl, btn);
        list.append(row);

        const pal = makeEl("div", "set-pal");
        pal.hidden = true;
        pal.setAttribute("role", "group");
        pal.setAttribute("aria-label", "L" + l + " の色");
        const sws = LED_PALETTE.map((hex) => {
          const sw = makeEl("button", "set-sw");
          sw.type = "button";
          sw.style.background = "#" + hex;
          sw.setAttribute("aria-label", "#" + hex);
          sw.dataset.hex = hex;
          sw.addEventListener("click", () => setCfg("lcolor" + l, hex));
          pal.append(sw);
          return sw;
        });
        const hexRow = makeEl("div", "set-hex");
        const hexLabel = makeEl("label", "", "色コード");
        const input = document.createElement("input");
        input.type = "text";
        input.id = "set-hex" + l;
        input.maxLength = 6;
        input.spellcheck = false;
        input.autocomplete = "off";
        hexLabel.htmlFor = input.id;
        input.addEventListener("input", () => {
          const fixed = input.value.toUpperCase().replace(/[^0-9A-F]/g, "");
          if (fixed !== input.value) input.value = fixed;
          if (fixed.length === 6 && fixed !== cfg.values["lcolor" + l]) setCfg("lcolor" + l, fixed);
        });
        hexRow.append(hexLabel, makeEl("span", "hash", "#"), input);
        pal.append(hexRow);
        list.append(pal);
        setUi.layers[l] = { nameEl, btn, dot, pal, sws, input };
      }
      sec.append(list);
    }

    els.settingsBody.append(sec);
  }

  // OLED(同じく、CFG LIST に oled も rotate もなければ、節ごと出さない)
  if (has("oled") || has("rotate")) {
    const osec = makeEl("section", "set-sec");
    osec.setAttribute("aria-label", "OLED");
    const ohead = makeEl("div", "set-sec-head");
    ohead.append(makeEl("h3", "", "OLED"));
    const oreset = makeEl("button", "btn-line", "初期値に戻す");
    oreset.type = "button";
    oreset.addEventListener("click", () => resetCfg(["oled", "rotate"]));
    ohead.append(oreset);
    osec.append(ohead);
    if (has("oled")) osec.append(...makeRange("oled", "明るさ", 0, 100, "0% 〜 100%(0% は消灯)"));
    if (has("rotate")) {
      osec.append(makeEl("div", "set-label", "向き(回転)"));
      const chips = makeEl("div", "set-chips");
      for (const deg of OLED_ROTATIONS) {
        const b = makeEl("button", "set-chip set-rot");
        b.type = "button";
        b.dataset.value = String(deg);
        b.append(makeBoardIcon(deg), document.createTextNode(deg + "°"));
        b.addEventListener("click", () => { if (cfg.values.rotate !== String(deg)) setCfg("rotate", String(deg)); });
        chips.append(b);
        setUi.rotChips.push(b);
      }
      osec.append(chips);
    }
    els.settingsBody.append(osec);
  }

  // キーの表記(ブラウザに保存。キーボードには書かない)
  const nsec = makeEl("section", "set-sec");
  nsec.setAttribute("aria-label", "表記");
  nsec.append(makeEl("h3", "", "キーの表記"));
  const nchips = makeEl("div", "set-chips");
  nchips.style.marginTop = "14px";
  const autoName = { mac: "Mac", win: "Windows", other: "その他" }[detectOs()];
  for (const [mode, text] of [["auto", "自動(" + autoName + ")"], ["mac", "Mac"], ["win", "Windows"]]) {
    const b = makeEl("button", "set-chip", text);
    b.type = "button";
    b.dataset.value = mode;
    b.addEventListener("click", () => setNotation(mode));
    nchips.append(b);
    setUi.notChips.push(b);
  }
  nsec.append(nchips);
  const sample = makeEl("div", "set-sample");
  const tag = (t) => makeEl("span", "set-tag", t);
  sample.append(tag("GUI"), makeEl("span", "", "→"), makeEl("span", "", "Mac"), tag("⌘ / Cmd"), makeEl("span", "set-sample-gap", "Windows"), tag("Win"));
  nsec.append(sample);
  els.settingsBody.append(nsec);

  setUi.built = true;
  syncSettings();
  updateSettingsControls();
}

// 設定の面の表示を、いまの値(model.cfg.values)に合わせる。部品は作り直さない(入力中の欄を壊さないため)
function syncSettings() {
  if (!setUi.built || !model || !model.cfg) return;
  const v = model.cfg.values;
  for (const b of setUi.chips) b.setAttribute("aria-pressed", b.dataset.value === v.led_mode ? "true" : "false");
  for (const [name, r] of Object.entries(setUi.ranges)) {
    const n = Number(v[name]);
    if (!Number.isFinite(n) || v[name] === "") continue;
    if (document.activeElement !== r.range) r.range.value = String(Math.min(r.max, Math.max(r.min, n)));
    r.val.textContent = n + "%";
  }
  for (const b of setUi.rotChips) b.setAttribute("aria-pressed", b.dataset.value === v.rotate ? "true" : "false");
  for (const b of setUi.notChips) b.setAttribute("aria-pressed", b.dataset.value === notationMode ? "true" : "false");
  setUi.layers.forEach((row, l) => {
    if (!row) return;
    const hex = (v["lcolor" + l] || "").toUpperCase();
    row.dot.style.background = /^[0-9A-F]{6}$/.test(hex) ? "#" + hex : "transparent";
    for (const sw of row.sws) sw.setAttribute("aria-pressed", sw.dataset.hex === hex ? "true" : "false");
    if (document.activeElement !== row.input) row.input.value = hex;
    const name = layerName(l);
    row.nameEl.replaceChildren(makeEl("span", "num", "L" + l), makeEl("span", name ? "" : "none", name || "名前なし"));
  });
}

/* ---- レイヤーのタブ ---- */

function buildTabs() {
  els.layerTabs.querySelectorAll(".tab, .tab-edit").forEach((t) => t.remove());
  model.tabs = model.codes.map((_, l) => {
    const btn = document.createElement("button");
    btn.type = "button";
    btn.className = "tab";
    const num = document.createElement("span");
    num.className = "tab-num";
    num.textContent = String(l);
    const name = document.createElement("span");
    name.className = "tab-name";
    const dot = document.createElement("span");
    dot.className = "tab-dot";
    dot.setAttribute("role", "img");
    dot.setAttribute("aria-label", "未保存の変更あり");
    btn.append(num, name, dot);
    btn.addEventListener("click", () => {
      // 選んでいるタブをもう一度押すと、名前を書き換えられる(設定に対応したファームだけ)
      if (l === model.current && canEditLayerName(l)) startLayerNameEdit(l);
      else setCurrentLayer(l);
    });
    els.layerTabs.appendChild(btn);
    return { btn, name, dot };
  });
  updateTabs();
}

// レイヤー名。設定に対応したファーム(cfg=1)は、設定の lname<n>。対応していないファームは、機種定義の既定の名前。
// 名前がないときは ""
function layerName(l) {
  if (model.cfg && Object.prototype.hasOwnProperty.call(model.cfg.values, "lname" + l)) return model.cfg.values["lname" + l];
  return model.layout.layerNames[l] || "";
}

// そのレイヤーの名前を、書き換えられるか
function canEditLayerName(l) {
  return canOperate() && model.cfg !== null && model.info.lname > 0 && model.cfg.names.includes("lname" + l);
}

// 名前の入力欄を出す。タブのボタンは隠して、同じ場所に、番号と入力欄を置く
function startLayerNameEdit(l) {
  if (model.editingLayer !== null) return;
  model.editingLayer = l;
  const t = model.tabs[l];
  const wrap = document.createElement("span");
  wrap.className = "tab-edit";
  const num = document.createElement("span");
  num.className = "tab-num";
  num.textContent = String(l);
  const input = document.createElement("input");
  input.type = "text";
  input.className = "tab-input";
  input.maxLength = model.info.lname;
  input.style.width = "calc(" + (model.info.lname + 1) + "ch + 16px)";
  input.autocomplete = "off";
  input.spellcheck = false;
  input.setAttribute("aria-label", "レイヤー " + l + " の名前(英大文字・数字・-・_ で " + model.info.lname + " 文字まで。Enter で決定、Esc でやめる)");
  input.value = layerName(l);
  wrap.append(num, input);
  els.layerTabs.insertBefore(wrap, t.btn);
  t.btn.hidden = true;

  let finished = false;
  const finish = (commit) => {
    if (finished) return;
    finished = true;
    const text = input.value;
    wrap.remove();
    t.btn.hidden = false;
    model.editingLayer = null;
    t.btn.focus();
    if (commit) commitLayerName(l, text);
  };
  // 使えない文字は、打った時点で取り除く(小文字は大文字にする)。日本語入力の変換中は、そのまま
  input.addEventListener("input", (ev) => {
    if (ev.isComposing) return;
    const fixed = input.value.toUpperCase().replace(/[^A-Z0-9_-]/g, "");
    if (fixed !== input.value) input.value = fixed;
  });
  input.addEventListener("compositionend", () => {
    input.value = input.value.toUpperCase().replace(/[^A-Z0-9_-]/g, "").slice(0, model.info.lname);
  });
  input.addEventListener("keydown", (ev) => {
    if (ev.isComposing) return;
    if (ev.key === "Enter") { ev.preventDefault(); finish(true); }
    else if (ev.key === "Escape") { ev.preventDefault(); ev.stopPropagation(); finish(false); }
  });
  input.addEventListener("blur", () => finish(false)); // 別の場所を押したときは、やめる
  input.focus();
  input.select();
}

// レイヤー名を、デバイスに送る(RAM だけ。確定は SAVE)。空にすると、その名前の初期値に戻る(L0 は MAC、L1 は EDIT、ほかは空)
async function commitLayerName(l, text) {
  if (!canOperate()) return;
  const key = "lname" + l;
  if (text === model.cfg.values[key]) return;
  busy = true;
  updateButtons();
  clearSaveMessage();
  try {
    await cfgSet(key, text);
    model.cfg.values[key] = await cfgGet(key); // 実際の値を読み直す(空にしたときは、初期値)
    await tryRefreshSaved();
  } catch (e) {
    if (transport === null) return;
    if (e instanceof ProtocolError && e.code === "BADARG") showSaveMessage("fail", "この名前は使えません(ERR " + e.code + (e.message ? " " + e.message : "") + ")。");
    else showSaveMessage("fail", "名前を変えられませんでした。" + describeError(e));
  } finally {
    busy = false;
    updateButtons();
    updateTabs();
    renderPicker(); // レイヤー切り替えの欄の名前も、合わせる
  }
}

// INFO を読み直して、「保存していない変更」の帯を、キーボードの答え(saved)に合わせる
async function refreshSaved() {
  const info = normalizeInfo(parseInfoData((await request("INFO")).data));
  model.deviceUnsaved = info.saved === 0;
  updateUnsavedBanner();
}

// refreshSaved の、失敗しても投げない版。変更そのものは成功しているので、読み直せなくても、成功を失敗に見せない
// (通信が止まっていれば、次のコマンドで分かる)
async function tryRefreshSaved() {
  try {
    await refreshSaved();
  } catch (e) {
    if (transport !== null) log("bad", "! saved を読み直せませんでした: " + e.message);
  }
}

// 名前と「空」と ● を更新する。名前は layerName の名前。名前がなくて、中身がすべて「透過」なら「空」
function updateTabs() {
  if (!model || !model.tabs) return;
  const fit = baselineFits(model.codes);
  model.tabs.forEach((t, l) => {
    const codes = model.codes[l];
    const empty = codes.every((c) => c === 0x0001);
    const label = layerName(l) || (empty ? "空" : "");
    const changed = fit && codes.some((c, i) => c !== baseline[l][i]);
    const active = l === model.current;
    t.name.textContent = label;
    t.btn.title = canEditLayerName(l) && l === model.current ? "もう一度押すと、名前を変えられます" : "";
    t.dot.hidden = !changed;
    t.btn.classList.toggle("active", active);
    t.btn.setAttribute("aria-pressed", active ? "true" : "false");
    t.btn.setAttribute("aria-label", "レイヤー " + l + (label ? " " + label : "") + (changed ? "(未保存の変更あり)" : ""));
  });
}

// 選んでいるキーを、選んでいない状態に戻す(レイヤーを替えるときに使う)
function deselectKey() {
  if (!model) return;
  model.selected = null;
  model.caps.forEach((row) => row.forEach((cap) => {
    if (!cap) return;
    cap.classList.remove("selected", "set-failed");
    cap.setAttribute("aria-pressed", "false");
  }));
  els.kcHex.value = "";
  updateCard();
  updatePreview();
  clearEditMessage();
  updateEditControls();
}

// 左のカード(選んだキー)を、いまの選びに合わせる
function updateCard() {
  const sel = model ? model.selected : null;
  els.cardBody.hidden = sel === null;
  els.btnDeselect.hidden = sel === null;
  els.editTitle.textContent = sel === null ? "キーを選んでください" : "キー " + sel.index;
  if (sel === null) return;
  const code = model.codes[sel.layer][sel.index];
  // 絵(マスと同じ2段。小さいときの1行にはしない)
  const face = capFace(code, false);
  els.cardCap.replaceChildren();
  els.cardCap.classList.toggle("none", face.kind === "none");
  els.cardCap.classList.toggle("trans", face.kind === "trans");
  if (face.small !== "") {
    const small = document.createElement("span");
    small.className = "small";
    small.textContent = face.small;
    els.cardCap.append(small);
  }
  const main = document.createElement("span");
  main.className = "main";
  main.textContent = face.main;
  els.cardCap.append(main);
  // 名前(16進は出さない。一覧にない値だけ16進)
  const k = findKeycode(code);
  els.cardName.textContent = k ? k.label : "一覧にない値 " + keycodeHex(code);
}

function setCurrentLayer(layer) {
  if (!model || layer === model.current) return;
  deselectKey(); // 別のレイヤーのキーを選んだままにしない
  model.current = layer;
  model.sections.forEach((sec, l) => { sec.hidden = l !== layer; });
  updateTabs();
}

// マスをクリックして選ぶ
function selectKey(layer, index) {
  if (!model || busy || transport === null) return;
  if (model.selected && model.selected.layer === layer && model.selected.index === index) {
    deselectKey(); // 選んでいるマスをもう一度押すと、選びを外す
    return;
  }
  model.selected = { layer, index };
  model.caps.forEach((row, l) => row.forEach((cap, i) => {
    if (!cap) return;
    const on = l === layer && i === index;
    cap.classList.toggle("selected", on);
    cap.classList.remove("set-failed");
    cap.setAttribute("aria-pressed", on ? "true" : "false");
  }));
  els.kcHex.value = hex4(model.codes[layer][index]);
  syncPickerTo(model.codes[layer][index]);
  updateCard();
  updatePreview();
  clearEditMessage();
  updateEditControls();
}

// 1キーの現在の値を、デバイスから読み直す
async function readKey(layer, index) {
  const resp = await request("GET " + layer + " " + index);
  return parseDumpData(resp.data, 1)[0];
}

// メッセージに出す名前(16進は出さない。一覧にない値だけ16進)
function keyName(code) {
  const k = findKeycode(code);
  return k ? k.label : "一覧にない値 " + keycodeHex(code);
}

// 選んだマスに、入力欄の keycode を SET で送る(RAMだけ。Flash は変わらない)
async function applyEdit() {
  await doEdit(false);
}

// 「元に戻す」: 選んでいるキーを、読み込んだ値・保存した値に戻す(SET を送る。Flash は変わらない)
async function revertKey() {
  if (!canRevert() || busy || transport === null) return;
  const { layer, index } = model.selected;
  const code = baseline[layer][index];
  els.kcHex.value = hex4(code);
  syncPickerTo(code);
  updatePreview();
  await doEdit(true);
}

async function doEdit(isRevert) {
  if (!model || !model.selected || busy || transport === null) return;
  const { layer, index } = model.selected;
  const where = "レイヤー " + layer + " / キー " + index;
  const cap = model.caps[layer][index];

  const parsed = parseKeycodeText(els.kcHex.value);
  if (!parsed.ok) {
    showEditMessage("fail", parsed.reason);
    return;
  }
  const code = parsed.code;
  if (code === model.codes[layer][index]) {
    showEditMessage("info", where + " は、すでに " + keyName(code) + " です。");
    return;
  }

  busy = true;
  updateButtons();
  clearEditMessage();
  clearSaveMessage();
  cap.classList.remove("set-failed");
  try {
    await request("SET " + layer + " " + index + " " + hex4(code));
    model.codes[layer][index] = code;
    fillCap(cap, layer, index, code);
    refreshDirtyMarks();
    await tryRefreshSaved(); // 帯を、キーボードの答え(saved)に合わせる
    showEditMessage("ok", isRevert ? where + " を元に戻しました。" : where + " を " + keyName(code) + " に変更しました。");
  } catch (e) {
    if (transport === null) return; // 切断が原因のときは onClosed 側で表示済み
    await handleSetError(e, layer, index, code, cap);
  } finally {
    busy = false;
    updateButtons();
  }
}

async function handleSetError(e, layer, index, code, cap) {
  const where = "レイヤー " + layer + " / キー " + index;
  if (e instanceof ProtocolError && e.code !== "BADRESP") {
    cap.classList.add("set-failed");
    const detail = "ERR " + e.code + (e.message ? " " + e.message : "");
    if (e.code === "BADARG") {
      showEditMessage("fail", where + " は変更できませんでした。デバイスが " + keycodeHex(code) + " に対応していません。");
    } else if (e.code === "RANGE") {
      showEditMessage("fail", where + " は変更できませんでした。範囲外です。「…」メニューの「再読み込み」を試してください。");
    } else {
      showEditMessage("fail", where + " は変更できませんでした。(" + detail + ")");
    }
    return;
  }
  if (e instanceof TimeoutError) {
    // 変更が届いたかどうか分からない。遅れた応答が届くのを待ってから、そのキーだけ読み直す
    showEditMessage("info", where + ": 応答がありません。値を読み直します…");
    try {
      const actual = await readKey(layer, index);
      if (transport === null) return;
      model.codes[layer][index] = actual;
      fillCap(cap, layer, index, actual);
      refreshDirtyMarks();
      if (actual === code) {
        showEditMessage("ok", where + " を " + keyName(actual) + " に変更しました。");
      } else {
        cap.classList.add("set-failed");
        showEditMessage("fail", where + ": 変更されていませんでした。今の値は " + keyName(actual) + " です。");
      }
    } catch (e2) {
      if (transport === null) return;
      cap.classList.add("set-failed");
      showEditMessage("fail", where + ": 値を読み直せませんでした。" + describeError(e2));
    }
    return;
  }
  cap.classList.add("set-failed");
  showEditMessage("fail", where + ": " + describeError(e));
}

/* ---- 保存・読み直し・初期化(未保存の変更の管理) ---- */

function copyCodes(codes) {
  return codes.map((row) => row.slice());
}

// 基準(baseline)が、今のキーマップと同じ形(レイヤー数・キー数)なら true
function baselineFits(codes) {
  return baseline !== null && baseline.length === codes.length &&
    baseline.every((row, l) => row.length === codes[l].length);
}

// 保存済みとみなしている内容と違うキーの数
function changedCount() {
  if (!model || !baselineFits(model.codes)) return 0;
  let n = 0;
  model.codes.forEach((row, l) => row.forEach((code, i) => {
    if (code !== baseline[l][i]) n++;
  }));
  return n;
}

// 変更したマスの印(●)と、「未保存の変更: N キー」の表示を更新する
function refreshDirtyMarks() {
  updateTabs();
  updateCard();
  updateRevert();
  if (!model || !baselineFits(model.codes)) {
    els.dirtyBadge.textContent = "";
    return;
  }
  const n = changedCount();
  model.caps.forEach((row, l) => row.forEach((cap, i) => {
    if (!cap) return;
    const changed = model.codes[l][i] !== baseline[l][i];
    cap.classList.toggle("changed", changed);
    cap.title = (cap.dataset.title || "") + (changed ? "  ・未保存の変更" : "");
    cap.setAttribute("aria-label", (cap.dataset.label || "") + (changed ? "(未保存の変更)" : ""));
  }));
  els.dirtyBadge.textContent = n > 0 ? "● 未保存の変更 " + n : "";
}

// 「保存していない変更があります」の帯。キーボードが saved=0 と答えたときだけ出す(SAVE か LOAD が成功すると消える)
function updateUnsavedBanner() {
  els.unsavedBanner.hidden = !(model !== null && model.deviceUnsaved);
}

function showSaveMessage(kind, text) {
  els.saveMsg.className = "edit-msg " + kind; // kind: ok / fail / info
  els.saveMsg.textContent = text;
  els.saveMsg.hidden = false;
}

function clearSaveMessage() {
  els.saveMsg.hidden = true;
  els.saveMsg.textContent = "";
}

// 全レイヤーを DUMP で読み直す(LOAD / RESET のあと、画面を合わせるために使う)
async function readAllCodes() {
  const codes = [];
  for (let layer = 0; layer < model.info.layers; layer++) {
    const resp = await request("DUMP " + layer);
    codes[layer] = parseDumpData(resp.data, model.info.keys);
  }
  return codes;
}

// 読み直した内容を画面に反映する
function applyCodes(codes) {
  model.codes = codes;
  codes.forEach((row, l) => row.forEach((code, i) => {
    const cap = model.caps[l][i];
    if (!cap) return;
    fillCap(cap, l, i, code);
    cap.classList.remove("set-failed");
  }));
  if (model.selected) {
    els.kcHex.value = hex4(codes[model.selected.layer][model.selected.index]);
    updatePreview();
  }
  refreshDirtyMarks();
}

// タイムアウトのあと、遅れて届いた応答の行を待って返す(待っても来なければ SyncBrokenError)
async function waitLateResponse(t) {
  lateCapture = { line: null };
  try {
    await t.whenReady();
    return lateCapture.line;
  } finally {
    lateCapture = null;
  }
}

// SAVE / LOAD / RESET を送る。タイムアウトしても、遅れて届いた応答を見て結果を判断する。
// 成功したら { late } を返す(late: 応答が遅れた)。ERR なら ProtocolError、応答が来なければ SyncBrokenError を投げる
async function sendStateCommand(command) {
  const t = transport;
  try {
    await request(command);
    return { late: false };
  } catch (e) {
    if (!(e instanceof TimeoutError)) throw e;
    showSaveMessage("info", command + " の応答が時間内に来ませんでした。結果が分からないので、遅れた応答を待っています…");
    const line = await waitLateResponse(t);
    if (line === null) throw new ProtocolError("BADRESP", "遅れた応答を読み取れませんでした");
    parseResponse(line); // ERR ならここで ProtocolError になる
    return { late: true };
  }
}

function showSaveError(cmd, e) {
  const name = { SAVE: "保存", LOAD: "読み直し", RESET: "初期化" }[cmd];
  let msg;
  if (e instanceof ProtocolError && e.code !== "BADRESP") {
    const detail = "ERR " + e.code + (e.message ? " " + e.message : "");
    if (e.code === "FLASH" && cmd === "SAVE") {
      msg = "保存に失敗しました(" + detail + ")。Flash の内容が壊れた可能性があり、次に電源を入れたとき初期キーマップに戻ることがあります。" +
        "今のキーマップはキーボードの RAM に残っていて、そのまま使えます。原因を確認してから、もう一度「SAVE」を試してください(自動では再試行しません)。";
    } else if (e.code === "FLASH" && cmd === "LOAD") {
      msg = "読み直せませんでした(" + detail + ")。Flash に有効な保存データがありません。キーボードの内容は変わっていません。";
    } else if (e.code === "BADCMD") {
      msg = "このファームは " + cmd + " に対応していません(" + detail + ")。";
    } else {
      msg = name + "できませんでした。デバイスがエラーを返しました(" + detail + ")。";
    }
  } else if (e instanceof SyncBrokenError) {
    msg = cmd === "SAVE"
      ? "保存できたかどうか分かりません。デバイスから応答がありません。「…」メニューの「切断する」で接続し直して、キーマップを確認し、必要ならもう一度保存してください。"
      : name + "の結果が分かりません。デバイスから応答がありません。「…」メニューの「切断する」で接続し直してください。";
  } else {
    msg = name + "に失敗しました。" + describeError(e) +
      (cmd === "SAVE" ? "" : "\nキーボードの今の内容は「…」メニューの「再読み込み」で確認できます。");
  }
  showSaveMessage("fail", msg);
}

// 今のキーマップを Flash に保存する(1クリックにつき SAVE は1回だけ。自動で繰り返さない)
async function doSave() {
  if (!canOperate()) return;
  if (changedCount() === 0 && !model.deviceUnsaved && !window.confirm(
    "変更はありません(保存済みと同じ内容のはずです)。\nそれでも Flash に書き込みますか?\n\nFlash は書き換え回数に限りがあるので、必要なときだけ保存してください。")) return;
  busy = true;
  updateButtons();
  clearSaveMessage();
  clearEditMessage();
  try {
    const r = await sendStateCommand("SAVE");
    baseline = copyCodes(model.codes);
    model.deviceUnsaved = false;
    refreshDirtyMarks();
    updateUnsavedBanner();
    showSaveMessage("ok", (r.late ? "応答は遅れましたが、" : "") + "保存しました。電源を入れ直しても、この内容で起動します。");
  } catch (e) {
    if (transport === null) return; // 切断が原因のときは onClosed 側で表示済み
    showSaveError("SAVE", e);
  } finally {
    busy = false;
    updateButtons();
  }
}

// Flash に保存した内容を読み直す(未保存の変更は破棄される)
async function doLoad() {
  if (!canOperate()) return;
  const n = changedCount();
  if (n > 0 && !window.confirm("未保存の変更が " + n + " キーあります。\n読み直すと、これらの変更は破棄されます。続けますか?")) return;
  if (n === 0 && model.deviceUnsaved && !window.confirm("保存していない変更があります。\n読み直すと、破棄されます。続けますか?")) return;
  busy = true;
  updateButtons();
  clearSaveMessage();
  clearEditMessage();
  try {
    await sendStateCommand("LOAD");
    const codes = await readAllCodes();
    applyCodes(codes);
    if (model.info.cfg) {
      model.cfg = await tryReadCfg();
      renderCfgInfoRow(model.cfg);
      if (model.view === "settings" && model.cfg) buildSettings(); // 読み直した値で、設定の面を作り直す
      applyView();
    }
    baseline = copyCodes(codes);
    model.deviceUnsaved = false;
    refreshDirtyMarks();
    updateUnsavedBanner();
    showSaveMessage("ok", "保存済みの内容を読み込みました。");
  } catch (e) {
    if (transport === null) return;
    showSaveError("LOAD", e);
  } finally {
    busy = false;
    updateButtons();
  }
}

// 初期キーマップに戻す(キーボードの RAM だけ。Flash は「保存する」を押すまで変わらない)
async function doReset() {
  if (!canOperate()) return;
  busy = true;
  updateButtons();
  clearSaveMessage();
  clearEditMessage();
  try {
    await sendStateCommand("RESET");
    const codes = await readAllCodes();
    applyCodes(codes);
    await tryRefreshSaved();
    showSaveMessage("ok", "初期キーマップに戻しました。まだ保存していません。" +
      (changedCount() > 0 ? "保存済みの内容とは違います。元に戻すには「LOAD」を押してください。" : ""));
  } catch (e) {
    if (transport === null) return;
    showSaveError("RESET", e);
  } finally {
    busy = false;
    updateButtons();
  }
}

function describeError(e) {
  if (e instanceof ProtocolError) {
    if (e.code === "BADRESP") return "応答を読み取れませんでした: " + e.message;
    return "デバイスがエラーを返しました: ERR " + e.code + (e.message ? " " + e.message : "");
  }
  if (e instanceof SyncBrokenError) {
    return "デバイスから応答がありません(遅れて届く応答も約 " + LATE_GRACE_MS / 1000 + " 秒待ちましたが、来ませんでした)。\n" +
      "「…」メニューの「切断する」を押して、もう一度接続してください。";
  }
  if (e instanceof TimeoutError) {
    return e.message + "\n遅れて届く応答を最大約 " + LATE_GRACE_MS / 1000 + " 秒待ちます。そのあとで「…」メニューの「再読み込み」を押してください。\n" +
      "何度も続く場合は、デバイスのファームが USBシリアルのコマンドに対応しているか、debug 出力が有効になっていないか確認してください。";
  }
  return e.message || String(e);
}

function onTransportClosed(err) {
  transport = null;
  busy = false;
  baseline = null;
  lateCapture = null;
  clearResults();
  clearError();
  if (err) {
    setWelcome("lost", err.message || err);
    log("bad", "! 切断: " + (err.message || err));
  } else {
    setWelcome("idle");
    log("dbg", "(切断しました)");
  }
  updateButtons();
}

// タイムアウトのあと、遅れて応答が届いた。捨てたことをログに残す
function onTransportLate(line) {
  log("bad", "! 遅れて届いた応答を破棄しました: " + line);
  if (lateCapture) lateCapture.line = line; // SAVE などの結果の判断に使う
}

// タイムアウトのあと、待っても応答が届かなかった。接続し直しが必要
function onTransportBroken() {
  log("bad", "! 応答が途絶えました。接続し直してください");
  setStatus("err", "応答なし");
  showError(describeError(new SyncBrokenError("")));
  updateButtons();
}

async function connect() {
  clearError();
  setWelcome("busy");
  let port;
  try {
    port = await navigator.serial.requestPort();
  } catch (e) {
    if (e && e.name === "NotFoundError") { setWelcome("idle"); return; } // 選択ダイアログを閉じただけ
    setWelcome("error", e.message || e);
    return;
  }

  baseline = null; // 新しい接続では、最初に読み込んだ内容を「保存済み」とみなす
  busy = true;
  updateButtons();
  setStatus("busy", "接続中…");

  const t = new SerialLineTransport(port, {
    onDebug: (line) => log("dbg", line),
    onStray: (line) => log("bad", "? 予期しない行: " + line),
    onLate: onTransportLate,
    onBroken: onTransportBroken,
    onClosed: onTransportClosed,
  });
  try {
    await t.open();
  } catch (e) {
    busy = false;
    setWelcome("error", e.message || e);
    updateButtons();
    return;
  }

  transport = t;
  currentPort = port;
  updateButtons(); // 未接続の画面を隠す
  log("dbg", "(接続しました)");
  await loadAll();
  await applyPendingShare(); // リンクで開いたときだけ
}

async function disconnect() {
  if (!transport) return;
  const n = changedCount();
  const unsaved = n > 0 || (model !== null && model.deviceUnsaved);
  // つなぎ直すと、キーボードの saved で、帯がまた出る。切断しても、キーボードには残る
  if (unsaved && !window.confirm((n > 0 ? "未保存の変更が " + n + " キーあります。" : "保存していない変更があります。") + "\n切断してもキーボードには残りますが、保存はされません。切断しますか?")) return;
  await transport.close();
}

/* ---- 配列を読み込む(KLE の JSON ファイル) ---- */

const LAYOUT_FILE_MAX = 1024 * 1024; // 1MB まで

// 「…」メニューの「配列を読み込む…」: ファイルを選ぶ窓を開く
function askLayoutFile() {
  if (!canOperate()) return;
  els.layoutFile.value = ""; // 同じファイルをもう一度選んでも、change が出るように
  els.layoutFile.click();
}

// 選んだファイルを読んで、このデバイスに合えば使う(合わなければ、何も変えない)
async function onLayoutFileChosen() {
  const file = els.layoutFile.files && els.layoutFile.files[0];
  if (!file || !canOperate()) return;
  clearError();
  const info = model.info;
  let kle;
  try {
    if (file.size > LAYOUT_FILE_MAX) throw new Error("ファイルが大きすぎます(1MB まで)");
    kle = JSON.parse(await file.text());
  } catch (e) {
    showError("配列を読み込めませんでした(" + file.name + "): " + (e instanceof SyntaxError ? "JSON として読めません" : e.message));
    return;
  }
  const checked = checkKle(kle, info);
  if (!checked.ok) {
    showError("配列を使えませんでした(" + file.name + "): " + checked.reason);
    return;
  }
  const { stored } = saveCustomLayout(info.name, kle, file.name);
  await loadAll(model ? model.current : 0); // 並びを作り直す(キーボードの内容と、未保存の変更はそのまま)
  if (model === null) return; // 読み込みに失敗したときは、そちらのエラーを出したまま
  if (stored) {
    showSaveMessage("ok", "配列を読み込みました。次回の接続からも使います。");
  } else {
    showSaveMessage("info", "配列を読み込みました。このページを閉じるまで使えます。\n(localStorageへ保存ができませんでした。次回開く時はもう一度配列を読み込んでください。ブラウザの設定を確認してください。)");
  }
}

// 「読み込んだ配列を消す」
async function clearCustomLayout() {
  if (!canOperate() || model.custom === null) return;
  removeCustomLayout(model.info.name);
  await loadAll(model ? model.current : 0);
  if (model !== null) showSaveMessage("ok", "読み込んだ配列を消しました。");
}

/* ---- リンクで共有(#k1=...) ---- */
// 形: #k1=<base64url>。入れるのは、機種名・レイヤー数・キー数・全レイヤーの keycode だけ(設定は入れない)。
//   バイト列: [機種名の長さ 1][機種名(UTF-8)][レイヤー数 1][キー数 2(上位が先)][keycode 2バイトずつ(上位が先)。レイヤー順、index 順]
//   形を変えるときは、k2 にする(k1 は、そのまま読めるようにしておく)。

function bytesToBase64Url(bytes) {
  let bin = "";
  for (const b of bytes) bin += String.fromCharCode(b);
  return btoa(bin).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function base64UrlToBytes(text) {
  if (!/^[A-Za-z0-9_-]*$/.test(text)) throw new Error("リンクの文字が正しくありません");
  let b64 = text.replace(/-/g, "+").replace(/_/g, "/");
  while (b64.length % 4 !== 0) b64 += "=";
  const bin = atob(b64);
  const out = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) out[i] = bin.charCodeAt(i);
  return out;
}

// { name, layers, keys, codes: [レイヤー][index] } → "k1=..."
function encodeShare(share) {
  const nameBytes = new TextEncoder().encode(share.name);
  if (nameBytes.length === 0 || nameBytes.length > 255) throw new Error("機種名の長さが正しくありません");
  if (share.layers < 1 || share.layers > 255 || share.keys < 1 || share.keys > 65535) throw new Error("レイヤー数・キー数が範囲外です");
  const bytes = [nameBytes.length, ...nameBytes, share.layers, share.keys >> 8, share.keys & 0xff];
  for (let l = 0; l < share.layers; l++) {
    for (let i = 0; i < share.keys; i++) {
      const code = share.codes[l][i];
      if (!Number.isInteger(code) || code < 0 || code > 0xffff) throw new Error("keycode が範囲外です");
      bytes.push(code >> 8, code & 0xff);
    }
  }
  return "k1=" + bytesToBase64Url(bytes);
}

// "k1=..." の「=」のあと(base64url)を読む。読めないときは、Error(理由)
function decodeShare(b64) {
  const bytes = base64UrlToBytes(b64);
  const bad = () => new Error("リンクの内容が正しくありません");
  if (bytes.length < 1) throw bad();
  const nameLen = bytes[0];
  let pos = 1 + nameLen;
  if (nameLen === 0 || bytes.length < pos + 3) throw bad();
  let name;
  try {
    name = new TextDecoder("utf-8", { fatal: true }).decode(bytes.slice(1, pos));
  } catch (e) {
    throw bad();
  }
  const layers = bytes[pos];
  const keys = (bytes[pos + 1] << 8) | bytes[pos + 2];
  pos += 3;
  if (layers < 1 || keys < 1 || bytes.length !== pos + layers * keys * 2) throw bad();
  const codes = [];
  for (let l = 0; l < layers; l++) {
    const row = [];
    for (let i = 0; i < keys; i++) {
      row.push((bytes[pos] << 8) | bytes[pos + 1]);
      pos += 2;
    }
    codes.push(row);
  }
  return { name, layers, keys, codes };
}

// いまのキーボードのキーマップ(未保存の変更も含む)を、リンクにする
function buildShareUrl() {
  const info = model.info;
  const part = encodeShare({ name: info.name, layers: info.layers, keys: info.keys, codes: model.codes });
  return pageUrl() + "#" + part;
}

// 「…」メニューの「リンクをコピー」
async function copyShareLink() {
  if (!canOperate()) return;
  clearError();
  let url;
  try {
    url = buildShareUrl();
  } catch (e) {
    showSaveMessage("fail", "リンクを作れませんでした: " + e.message);
    return;
  }
  try {
    await navigator.clipboard.writeText(url);
    showSaveMessage("ok", "リンクをコピーしました。");
  } catch (e) {
    showSaveMessage("info", "コピーできませんでした。次のリンクを、手で選んでコピーしてください。\n" + url); // 許可されていないとき、など
  }
}

// ---- 開いたときの反映 ----
// リンク(#k1=...)で開いたとき: 接続していて、機種名・レイヤー数・キー数が合えば、SET だけで RAM に反映する
//   (未保存の変更として扱う。SAVE は、押したときだけ)。合わなければ反映せず、理由を出す。未接続なら、接続を待つ。

let pendingShare = null; // 反映待ちのリンクの内容(なければ null)

function clearShareHash() {
  if (location.hash !== "") history.replaceState(null, "", location.pathname + location.search);
}

// いまのアドレスの # を読む。戻り値: "none"(共有のリンクではない)| "wait"(反映待ち)| "error"(読めない。画面に出した)
function readShareHash() {
  const m = /^#(k\d+)=(.*)$/.exec(location.hash);
  if (m === null) return "none";
  pendingShare = null;
  if (m[1] !== "k1") {
    showSaveMessage("fail", "このリンクの形(" + m[1] + ")は、このツールでは読めません。ツールを新しくしてください。");
    clearShareHash();
    return "error";
  }
  try {
    pendingShare = decodeShare(m[2]);
  } catch (e) {
    showSaveMessage("fail", "リンクを読めませんでした: " + e.message);
    clearShareHash();
    return "error";
  }
  return "wait";
}

// 接続しているキーボードに合うかを確かめる。戻り値: 合わない理由の文(合えば "")
function shareMismatch(share, info) {
  if (String(share.name).toLowerCase() !== String(info.name).toLowerCase()) {
    return "リンクは「" + share.name + "」用です。接続しているのは「" + info.name + "」です。";
  }
  if (share.layers !== info.layers) {
    return "リンクのレイヤー数(" + share.layers + ")が、キーボード(" + info.layers + ")と合いません。";
  }
  if (share.keys !== info.keys) {
    return "リンクのキー数(" + share.keys + ")が、キーボード(" + info.keys + ")と合いません。";
  }
  return "";
}

async function applyPendingShare() {
  if (pendingShare === null || !canOperate()) return; // 未接続・通信中は、待つ
  const share = pendingShare;
  pendingShare = null;
  clearShareHash();
  clearError();
  const reason = shareMismatch(share, model.info);
  if (reason !== "") {
    showSaveMessage("fail", "リンクのキーマップは、反映しませんでした。\n" + reason);
    return;
  }
  const diffs = [];
  for (let l = 0; l < share.layers; l++) {
    for (let i = 0; i < share.keys; i++) {
      if (share.codes[l][i] !== model.codes[l][i]) diffs.push([l, i, share.codes[l][i]]);
    }
  }
  if (diffs.length === 0) {
    showSaveMessage("info", "リンクのキーマップは、いまの内容と同じです。");
    return;
  }
  busy = true;
  updateButtons();
  clearSaveMessage();
  let done = 0;
  let failure = "";
  try {
    for (const [l, i, code] of diffs) {
      try {
        await request("SET " + l + " " + i + " " + hex4(code));
      } catch (e) {
        if (transport === null) return; // 切断が原因のときは onClosed 側で表示済み
        const where = "レイヤー " + l + " / キー " + i;
        failure = e instanceof ProtocolError && e.code === "BADARG"
          ? where + ": デバイスが " + keycodeHex(code) + " に対応していません。"
          : where + ": " + describeError(e);
        break;
      }
      model.codes[l][i] = code;
      const cap = model.caps[l][i];
      if (cap) fillCap(cap, l, i, code);
      done++;
    }
  } finally {
    busy = false;
    updateButtons();
  }
  refreshDirtyMarks();
  await tryRefreshSaved();
  if (failure === "") {
    showSaveMessage("ok", "リンクのキーマップを反映しました(" + done + " 個のキーが変わりました)。「SAVE」を押すと保存されます。");
  } else {
    showSaveMessage("fail", "リンクの反映を、途中でやめました(" + done + " / " + diffs.length + " 個)。\n" + failure);
  }
}

/* ---- 上の1行: 「…」メニューと、確認の小窓 ---- */

let detailOpen = false;

function setMenuOpen(open) {
  els.menu.hidden = !open;
  els.btnMenu.setAttribute("aria-expanded", open ? "true" : "false");
}

// メニューと確認の小窓を、どちらも閉じる
function closePopups() {
  setMenuOpen(false);
  els.resetConfirm.hidden = true;
}

// 「デバイス情報・通信ログ」を開く・閉じる
function setDetailOpen(open) {
  detailOpen = open;
  els.detail.hidden = !open;
  els.menuDetail.setAttribute("aria-expanded", open ? "true" : "false");
  els.menuDetail.textContent = open ? "デバイス情報・通信ログを閉じる" : "デバイス情報・通信ログ";
  if (open) els.detail.scrollIntoView({ block: "start" });
}

// 「keycode を直接入力…」: パネルの下に、keycode の入力欄を開く・閉じる
function setDirectOpen(open) {
  els.kcDirect.hidden = !open;
  els.menuDirect.setAttribute("aria-expanded", open ? "true" : "false");
  els.menuDirect.textContent = open ? "keycode の直接入力を閉じる" : "keycode を直接入力…";
  if (open) {
    els.kcHex.focus();
    els.kcDirect.scrollIntoView({ block: "nearest" });
  }
}

// 「初期のキーマップに戻す…」: 確認の小窓を出す(RESET を送るのは「戻す」を押したとき)
function askReset() {
  if (!canOperate()) return;
  const n = changedCount();
  els.resetConfirmText.textContent = "「SAVE」を押すまでは、キーボードの保存内容は変わりません。" +
    (n > 0 ? "\n未保存の変更 " + n + " キーは、破棄されます。" : "");
  els.resetConfirm.hidden = false;
  els.resetCancel.focus();
}

function initTopBar() {
  els.btnMenu.addEventListener("click", () => {
    const wasOpen = !els.menu.hidden;
    closePopups();
    setMenuOpen(!wasOpen);
  });
  els.menu.addEventListener("click", (ev) => {
    if (ev.target.closest("button")) setMenuOpen(false); // 項目を押したら、メニューは閉じる
  });
  els.menuReset.addEventListener("click", askReset);
  els.menuDetail.addEventListener("click", () => setDetailOpen(!detailOpen));
  els.menuDirect.addEventListener("click", () => setDirectOpen(els.kcDirect.hidden));
  els.menuShare.addEventListener("click", copyShareLink);
  els.menuLayout.addEventListener("click", askLayoutFile);
  els.menuLayoutClear.addEventListener("click", clearCustomLayout);
  els.layoutFile.addEventListener("change", onLayoutFileChosen);
  els.resetCancel.addEventListener("click", () => {
    els.resetConfirm.hidden = true;
    els.btnMenu.focus();
  });
  els.resetOk.addEventListener("click", () => {
    els.resetConfirm.hidden = true;
    doReset();
  });
  // 外側を押す、または Esc で閉じる
  document.addEventListener("click", (ev) => {
    if (!ev.target.closest("#menu, #reset-confirm, #btn-menu")) closePopups();
  });
  document.addEventListener("keydown", (ev) => {
    if (ev.key === "Escape" && (!els.menu.hidden || !els.resetConfirm.hidden)) {
      closePopups();
      els.btnMenu.focus();
    }
  });
}

/* ------------------------------------------------------------------ */
/* 起動                                                                 */
/* ------------------------------------------------------------------ */

function init() {
  initTopBar();
  if (!("serial" in navigator)) {
    els.btnCopyUrl.addEventListener("click", copyPageUrl);
    setWelcome("unsupported");
    return;
  }
  // リンク(#k1=...)で開いたとき: 接続を待って、反映する
  if (readShareHash() === "wait") showSaveMessage("info", "リンクのキーマップがあります。キーボードをつなぐと、反映します。");
  window.addEventListener("hashchange", () => {
    if (readShareHash() === "wait") {
      if (canOperate()) applyPendingShare();
      else if (model === null) showSaveMessage("info", "リンクのキーマップがあります。キーボードをつなぐと、反映します。");
      else { // 通信中: 待たずに、やめる
        pendingShare = null;
        clearShareHash();
        showSaveMessage("info", "通信中のため、リンクのキーマップは反映しませんでした。終わってから、もう一度開いてください。");
      }
    }
  });
  window.addEventListener("resize", relayoutStage);
  els.connect.addEventListener("click", connect);
  els.reload.addEventListener("click", () => loadAll(model ? model.current : 0));
  els.disconnect.addEventListener("click", disconnect);
  // 設定の面
  els.btnSettings.addEventListener("click", () => setView(model && model.view === "settings" ? "keymap" : "settings"));
  els.btnSettingsBack.addEventListener("click", () => setView("keymap"));
  // 編集欄
  loadNotation();
  updateModLabels();
  renderPicker();
  els.kcSearch.addEventListener("input", renderPicker);
  els.kindKey.addEventListener("click", () => { pickKind = "key"; renderPicker(); });
  els.kindLayer.addEventListener("click", () => { pickKind = "layer"; renderPicker(); });
  els.kcCats.addEventListener("click", (ev) => {
    const b = ev.target.closest(".cat");
    if (!b || b.disabled) return;
    pickCat = b.dataset.cat;
    els.kcSearch.value = "";
    renderPicker();
  });
  els.kcGrid.addEventListener("click", (ev) => {
    const b = ev.target.closest(".kb");
    if (!b || b.disabled) return;
    // 修飾キーのチェックが付いていて、選んだのが基本キーなら、そのチェックを引き継ぐ(Shift を付けたまま、A → B と選べる)
    const cur = parseKeycodeText(els.kcHex.value);
    const curMs = cur.ok ? modState(cur.code) : null;
    const next = Number(b.dataset.code);
    const nextMs = modState(next);
    const keep = curMs !== null && !curMs.isRight && nextMs !== null ? curMs.bits : 0;
    els.kcHex.value = keycodeHex(next | keep);
    updatePreview();
  });
  els.lkKinds.addEventListener("click", (ev) => {
    const b = ev.target.closest(".lk");
    if (!b || b.disabled) return;
    if (b.dataset.step !== undefined) onLayerStepClick(Number(b.dataset.step));
    else onLayerKindClick(b.dataset.kind);
  });
  els.lkTargets.addEventListener("click", (ev) => {
    const b = ev.target.closest(".lt");
    if (b && !b.disabled) onLayerTargetClick(Number(b.dataset.n));
  });
  els.modBoxes.forEach((box) => box.addEventListener("change", onModToggle));
  els.kcHex.addEventListener("input", updatePreview);
  els.kcHex.addEventListener("keydown", (ev) => {
    if (ev.key === "Enter") {
      ev.preventDefault();
      applyEdit();
    }
  });
  els.btnSet.addEventListener("click", applyEdit);
  els.btnRevert.addEventListener("click", revertKey);
  els.btnDeselect.addEventListener("click", deselectKey);
  // 保存・読み直し・初期化
  els.btnSave.addEventListener("click", doSave);
  els.btnLoad.addEventListener("click", doLoad);
  // 未保存の変更があるまま、ページを閉じたり移動したりしようとしたときの警告
  window.addEventListener("beforeunload", (ev) => {
    if (transport !== null && changedCount() > 0) {
      ev.preventDefault();
      ev.returnValue = "";
    }
  });
  // ケーブルを抜いたとき。読み取りループ側でも検知するが、念のため両方で受ける
  navigator.serial.addEventListener("disconnect", (event) => {
    if (transport && event.target === currentPort) {
      transport.close();
    }
  });
  els.btnCopyUrl.addEventListener("click", copyPageUrl);
  setWelcome("idle");
  updateButtons();
}

init();
