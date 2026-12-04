/*
 * 地下街トイレ案内（WebAR プロトタイプ）
 *
 * URL parameters
 *   ?start=<地点ID>       routes.json のキー（省略時は CONFIG.defaultStart）
 *   &heading=compass      電子コンパス（絶対方位）を使う。省略時はジャイロ（相対方位）＋QR基準の補正
 *   &debug=1              方位の数値を画面に表示する
 *
 * 音声ガイドはブラウザ標準の読み上げ（Web Speech API）を使う。開始画面のスイッチ、案内中のスピーカーボタンで切り替え。
 * 振動は Vibration API（Android の Chrome など）。iPhone の Safari では使えないため、スイッチを出さない。
 */
(function () {
  "use strict";

  var CONFIG = {
    defaultStart: "santica_a",
    autoCalibrate: true,   // 開始直後の向きを「QRコードの正面（initialBearing）」とみなして合わせる
    smoothing: 0.22,       // 方位のなめらかさ（0〜1、小さいほどなめらか）
    onCourseDeg: 20,       // この角度以内なら「この方向に進む」と表示
    simAfterMs: 2500       // この時間センサー値が来なければ、PC用のテスト操作を出す
  };

  var params = new URLSearchParams(location.search);
  var startId = params.get("start") || CONFIG.defaultStart;
  var headingMode = params.get("heading") === "compass" ? "compass" : "gyro";
  var debug = params.get("debug") === "1";

  var $ = function (id) { return document.getElementById(id); };
  var route = null, stepIdx = 0;
  var sx = null, sy = null;          // smoothed heading as a unit vector
  var rawHeading = null;             // smoothed sensor heading (degrees)
  var offset = 0, calibrated = false;
  var gotSensor = false, simMode = false, tiltOk = true;
  var stream = null, wakeLock = null, running = false, rafId = 0, simTimer = 0, toastTimer = 0;

  /* ---------- Helpers ---------- */
  function norm(a) { return ((a % 360) + 360) % 360; }
  function diff(target, current) { return ((target - current + 540) % 360) - 180; } // -180..180, + = turn right
  function show(id) {
    ["screenStart", "screenNav", "screenArrive", "screenError"].forEach(function (s) { $(s).hidden = s !== id; });
    document.body.classList.toggle("nav-on", id === "screenNav");
  }
  function toast(msg) {
    var t = $("toast"); t.textContent = msg; t.classList.add("show");
    clearTimeout(toastTimer); toastTimer = setTimeout(function () { t.classList.remove("show"); }, 2600);
  }
  function fail(msg) { $("errorText").textContent = msg; show("screenError"); }
  function heading() { return rawHeading == null ? null : norm(rawHeading + offset); }

  /* ---------- Arrow (2.5D, built from stacked layers for thickness) ---------- */
  (function buildArrow() {
    var path = "M50 4 L96 58 L68 58 L68 146 L32 146 L32 58 L4 58 Z";
    var n = 7, box = $("arrowLayers");
    for (var i = 0; i < n; i++) {
      var top = i === n - 1;
      var d = document.createElement("div");
      d.className = "layer";
      d.style.transform = "translateZ(" + (i * 2.2) + "px)";
      d.innerHTML = '<svg viewBox="0 0 100 150" aria-hidden="true"><path d="' + path + '" fill="' + (top ? "var(--arrow-top, #FF7A3D)" : "var(--arrow-side, #A83F12)") +
        '" stroke="' + (top ? "#fff" : "var(--arrow-side, #A83F12)") + '" stroke-width="' + (top ? 5 : 3) + '" stroke-linejoin="round"/></svg>';
      box.appendChild(d);
    }
  })();

  /* ---------- Data ---------- */
  function loadRoutes() {
    if (!window.isSecureContext) $("insecureWarn").hidden = false;
    return fetch("routes.json", { cache: "no-cache" })
      .then(function (r) { if (!r.ok) throw new Error("HTTP " + r.status); return r.json(); })
      .then(function (all) {
        route = all[startId];
        if (!route || !Array.isArray(route.steps) || !route.steps.length) {
          fail("地点「" + startId + "」の案内データが見つかりません。QRコードのURLか routes.json を確認してください。");
          return;
        }
        $("startName").textContent = route.startName || startId;
        $("destName").textContent = route.destinationName || "";
        $("navDest").textContent = route.destinationName || "";
        document.title = (route.destinationName || "トイレ") + "への案内";
        $("startBtn").disabled = false;
      })
      .catch(function () {
        fail("案内データ（routes.json）を読み込めませんでした。通信状態を確認してページを再読み込みしてください。ファイルを直接ダブルクリックして開いた場合は、サーバー経由で開いてください。");
      });
  }

  /* ---------- Camera ---------- */
  function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return Promise.resolve(false);
    if (stream) return Promise.resolve(true);
    return navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } })
      .then(function (s) {
        stream = s;
        var v = $("cam"); v.srcObject = s;
        var p = v.play(); if (p && p.catch) p.catch(function () {});
        return true;
      })
      .catch(function () { return false; });
  }
  function stopCamera() {
    if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
    stream = null; $("cam").srcObject = null;
  }

  /* ---------- Orientation ---------- */
  // Heading of the back camera, from the device's Euler angles (W3C DeviceOrientation spec).
  function cameraHeading(alpha, beta, gamma) {
    var r = Math.PI / 180, x = (beta || 0) * r, y = (gamma || 0) * r, z = (alpha || 0) * r;
    var cX = Math.cos(x), cY = Math.cos(y), cZ = Math.cos(z), sX = Math.sin(x), sY = Math.sin(y), sZ = Math.sin(z);
    var vx = -cZ * sY - sZ * sX * cY, vy = -sZ * sY + cZ * sX * cY;
    var mag = Math.sqrt(vx * vx + vy * vy); // ~0 when the phone lies flat (camera points at the floor)
    tiltOk = mag > 0.45;
    if (mag < 0.2) return norm(360 - (alpha || 0)); // flat: use the direction of the top of the phone
    return norm(Math.atan2(vx, vy) * 180 / Math.PI);
  }
  function onOrientation(e) {
    if (simMode) return;
    var h = null;
    if (headingMode === "compass") {
      if (typeof e.webkitCompassHeading === "number" && !isNaN(e.webkitCompassHeading)) {
        h = e.webkitCompassHeading; tiltOk = e.beta == null || Math.abs(e.beta) > 25;
      } else if (e.absolute && e.alpha != null) {
        h = cameraHeading(e.alpha, e.beta, e.gamma);
      }
    } else if (e.alpha != null) {
      h = cameraHeading(e.alpha, e.beta, e.gamma);
    }
    if (h == null || isNaN(h)) return;
    feedHeading(h);
  }
  function feedHeading(h) {
    var r = h * Math.PI / 180, k = CONFIG.smoothing;
    if (sx == null) { sx = Math.sin(r); sy = Math.cos(r); }
    else { sx = sx * (1 - k) + Math.sin(r) * k; sy = sy * (1 - k) + Math.cos(r) * k; }
    rawHeading = norm(Math.atan2(sx, sy) * 180 / Math.PI);
    if (!gotSensor) {
      gotSensor = true;
      if (CONFIG.autoCalibrate) setTimeout(function () { if (!calibrated) calibrate(route.initialBearing || 0, null); }, 400);
    }
  }
  function listenOrientation() {
    window.addEventListener("deviceorientation", onOrientation, true);
    if (headingMode === "compass") window.addEventListener("deviceorientationabsolute", onOrientation, true);
  }
  function calibrate(bearing, msg) {
    if (rawHeading == null) { toast("向きセンサーの値がまだ届いていません"); return; }
    offset = norm(bearing - rawHeading); calibrated = true;
    if (msg) { toast(msg); say(msg, { interrupt: true }); }
  }

  /* ---------- PC test mode (no orientation sensor) ---------- */
  function enableSim(reason) {
    if (simMode || gotSensor) return;
    simMode = true; $("sim").hidden = false; $("screenNav").classList.add("sim-on");
    var r = $("simRange"); r.value = String(Math.round(route.initialBearing || 0));
    var apply = function () { rawHeading = Number(r.value); offset = 0; calibrated = true; tiltOk = true; $("simVal").textContent = r.value + "°"; };
    r.oninput = apply; apply();
    toast(reason || "向きセンサーがないため、テスト用の操作を表示しました");
  }
  document.addEventListener("keydown", function (e) {
    if (!simMode || $("screenNav").hidden) return;
    var r = $("simRange"), d = e.key === "ArrowLeft" ? -10 : e.key === "ArrowRight" ? 10 : 0;
    if (!d) return;
    r.value = String(norm(Number(r.value) + d)); r.oninput();
  });

  /* ---------- Voice guide (Web Speech API, built into the browser) ---------- */
  var synth = window.speechSynthesis || null;
  var canSpeak = !!(synth && window.SpeechSynthesisUtterance);
  var voiceOn = false, jaVoice = null;
  var cue = { state: "", since: 0, last: 0, warned: false, quietUntil: 0, prev: "", prevHeld: 0, okDone: false, lastOk: 0 };
  function pickVoice() {
    if (!canSpeak) return;
    var vs = (synth.getVoices() || []).filter(function (v) { return /^ja/i.test(v.lang); });
    vs.sort(function (a, b) { return (b.localService ? 1 : 0) - (a.localService ? 1 : 0); });
    jaVoice = vs[0] || null;
  }
  if (canSpeak) { pickVoice(); try { synth.addEventListener("voiceschanged", pickVoice); } catch (e) { synth.onvoiceschanged = pickVoice; } }
  // "約15m" is read as "やく15エム" by some voices, so spell the unit out.
  function spoken(text) { return String(text || "").replace(/(\d+)\s*m(?![a-z])/gi, "$1メートル"); }
  function say(text, opts) {
    opts = opts || {};
    if (!canSpeak || !voiceOn || !text) return;
    if (opts.polite && (synth.speaking || synth.pending)) return;
    if (opts.interrupt !== false) synth.cancel();
    var u = new SpeechSynthesisUtterance(spoken(text));
    u.lang = "ja-JP"; if (jaVoice) u.voice = jaVoice;
    u.rate = 1; u.pitch = 1.05; u.volume = 1;
    synth.speak(u);
  }
  function stepSpeech(s) {
    var t = s.instruction || "";
    if (s.distanceText && s.distanceText !== "到着") t += "。" + s.distanceText + "です";
    return t;
  }
  function announceStep(interrupt) {
    say(stepSpeech(route.steps[stepIdx]), { interrupt: interrupt });
    cue = { state: "", since: Date.now(), last: Date.now(), warned: false, quietUntil: Date.now() + 3500, prev: "", prevHeld: 0, okDone: false, offSince: 0, lastOk: cue.lastOk || 0 };
  }
  /* ---------- Vibration (Android Chrome; iPhone Safari has no vibration API) ---------- */
  var canVibrate = typeof navigator.vibrate === "function";
  var vibOn = false;
  var BUZZ = {
    ok: 250,                              // ブー: turned to the right direction
    off: [90, 80, 90],                    // ブブッ: facing the wrong way
    step: 150,                            // next point
    arrive: [120, 90, 120, 90, 400],      // arrived
    test: [250, 300, 90, 80, 90]          // test button: ブー … ブブッ
  };
  function buzz(p) { if (vibOn && canVibrate) { try { navigator.vibrate(p); } catch (e) {} } }
  (function initVib() {
    if (!canVibrate) { $("vibRow").hidden = true; return; }
    var saved = null; try { saved = localStorage.getItem("ar-vib"); } catch (e) {}
    $("vibStart").checked = saved !== "0";
  })();
  $("vibTest").addEventListener("click", function () {
    var ok = false; try { ok = navigator.vibrate(BUZZ.test); } catch (e) {}
    toast(ok ? "ブー…ブブッ と振動しましたか？しない場合はスマホのバイブレーション設定を確認してください"
             : "このブラウザでは振動が使えません。Chromeで開き直してください");
  });

  // Direction hints by voice and vibration: warn only after the wrong direction has lasted a moment, and not too often.
  function directionCue(state, goal) {
    if (!voiceOn && !vibOn) return;
    var now = Date.now();
    if (state !== cue.state) {
      if (state !== "ok" && (cue.state === "ok" || cue.state === "")) cue.offSince = now; // started facing the wrong way
      cue.prev = cue.state; cue.prevHeld = now - cue.since;
      cue.state = state; cue.since = now; cue.okDone = false;
      return;
    }
    var held = now - cue.since;
    if (state === "ok") {
      if (cue.okDone || held < 400) return;
      cue.okDone = true;
      // ブー once when the user turns onto the right direction after facing elsewhere.
      // (measured from when the user first turned away, so passing through left/right while turning around still counts)
      if (cue.offSince && now - cue.offSince > 600 && now - (cue.lastOk || 0) > 2500) { buzz(BUZZ.ok); cue.lastOk = now; }
      cue.offSince = 0;
      if (cue.warned && now >= cue.quietUntil) { say(goal ? "その方向にあります" : "その方向です", { polite: true }); cue.last = now; }
      cue.warned = false;
      return;
    }
    if (now < cue.quietUntil || held < 1500 || now - cue.last < 5000) return;
    var words = { right: "右を向いてください", left: "左を向いてください", back: "うしろを向いてください" }[state];
    if (!words) return;
    say(words, { polite: true }); buzz(BUZZ.off);
    cue.warned = true; cue.last = now;
  }
  function setVoice(on, speakNow) {
    voiceOn = !!on && canSpeak;
    try { localStorage.setItem("ar-voice", voiceOn ? "1" : "0"); } catch (e) {}
    var b = $("voiceBtn");
    b.setAttribute("aria-pressed", String(voiceOn));
    b.setAttribute("aria-label", voiceOn ? "音声ガイド：オン（押すとオフ）" : "音声ガイド：オフ（押すとオン）");
    if (!voiceOn && canSpeak) synth.cancel();
    if (voiceOn && speakNow) announceStep(true);
  }
  (function initVoice() {
    if (!canSpeak) { $("voiceOpt").hidden = true; $("voiceBtn").hidden = true; return; }
    var saved = null; try { saved = localStorage.getItem("ar-voice"); } catch (e) {}
    $("voiceStart").checked = saved !== "0";
  })();
  $("voiceBtn").addEventListener("click", function () {
    setVoice(!voiceOn, true);
    toast(voiceOn ? "音声ガイドをオンにしました" : "音声ガイドをオフにしました");
  });
  $("instruction").addEventListener("click", function () {
    if (!canSpeak) return;
    if (!voiceOn) { toast("右上のスピーカーのボタンで、音声ガイドをオンにできます"); return; }
    announceStep(true);
  });
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden" && canSpeak) synth.cancel(); });

  /* ---------- Wake lock (keep the screen on while navigating) ---------- */
  function keepAwake() {
    if (!("wakeLock" in navigator)) return;
    navigator.wakeLock.request("screen").then(function (l) { wakeLock = l; }).catch(function () {});
  }
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible" && running) keepAwake(); });

  /* ---------- Start ---------- */
  $("startBtn").addEventListener("click", function () {
    var btn = $("startBtn"); btn.disabled = true; btn.textContent = "準備しています…";
    // iOS only allows speech that starts from a tap, so the first words are spoken right here.
    setVoice($("voiceStart").checked, false);
    vibOn = canVibrate && $("vibStart").checked;
    try { localStorage.setItem("ar-vib", vibOn ? "1" : "0"); } catch (e) {}
    say("案内を始めます");
    // iOS requires both requests to start inside the tap handler, before any await.
    var orientP = Promise.resolve("granted");
    if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
      orientP = DeviceOrientationEvent.requestPermission().catch(function () { return "denied"; });
    }
    var camP = startCamera();
    Promise.all([orientP, camP]).then(function (res) {
      btn.disabled = false; btn.textContent = "案内を開始する";
      document.body.classList.toggle("no-camera", !res[1]);
      if (!res[1]) toast("カメラが使えないため、矢印だけで案内します");
      beginNav();
      // Keep listening even if the permission answer was not "granted": some browsers still send values.
      listenOrientation();
      var denied = res[0] !== "granted";
      clearTimeout(simTimer);
      simTimer = setTimeout(function () {
        if (!gotSensor) enableSim(denied ? "向きセンサーが許可されませんでした。ブラウザを開き直して、もう一度お試しください" : null);
      }, denied ? 800 : CONFIG.simAfterMs);
    });
  });

  function beginNav() {
    stepIdx = 0; running = true;
    show("screenNav"); renderStep(false); keepAwake();
    announceStep(false);
    $("debug").hidden = !debug;
    cancelAnimationFrame(rafId); rafId = requestAnimationFrame(loop);
  }

  /* ---------- Steps ---------- */
  function renderStep(flash) {
    var s = route.steps[stepIdx], last = stepIdx === route.steps.length - 1, goal = !!s.isGoal || last;
    $("progress").textContent = (stepIdx + 1) + " / " + route.steps.length;
    $("instruction").textContent = s.instruction || "";
    $("distance").textContent = s.distanceText || "";
    $("distance").hidden = !s.distanceText;
    $("prevBtn").disabled = stepIdx === 0;
    $("nextBtn").textContent = goal ? "到着した" : "次のポイントへ";
    $("card").classList.toggle("goal", goal);
    $("screenNav").classList.toggle("goal", goal);
    document.documentElement.style.setProperty("--arrow-top", goal ? "#2FB36B" : "#FF7A3D");
    document.documentElement.style.setProperty("--arrow-side", goal ? "#156B3C" : "#A83F12");
    if (flash) { var c = $("card"); c.classList.remove("flash"); void c.offsetWidth; c.classList.add("flash"); }
  }
  $("nextBtn").addEventListener("click", function () {
    var s = route.steps[stepIdx];
    if (s.isGoal || stepIdx === route.steps.length - 1) { arrive(); return; }
    stepIdx++; renderStep(true); announceStep(true);
    buzz(BUZZ.step);
  });
  $("prevBtn").addEventListener("click", function () { if (stepIdx > 0) { stepIdx--; renderStep(true); announceStep(true); } });

  /* ---------- Render loop ---------- */
  function loop() {
    if (!running) return;
    var s = route.steps[stepIdx], h = heading(), badge = $("badge"), goal = !!s.isGoal || stepIdx === route.steps.length - 1;
    if (h == null) {
      badge.className = "badge"; badge.textContent = "向きを読み取っています…";
    } else {
      var rel = diff(s.targetBearing || 0, h), a = Math.abs(rel);
      $("arrow").style.transform = "rotateZ(" + rel.toFixed(1) + "deg)";
      var state;
      if (a <= CONFIG.onCourseDeg) { state = "ok"; badge.className = "badge ok"; badge.textContent = goal ? "この方向にあります" : "この方向に進んでください"; }
      else if (a >= 135) { state = "back"; badge.className = "badge back"; badge.textContent = "後ろを向いてください"; }
      else { state = rel > 0 ? "right" : "left"; badge.className = "badge turn"; badge.textContent = rel > 0 ? "右を向いてください ↻" : "↺ 左を向いてください"; }
      if (a > CONFIG.onCourseDeg && a < CONFIG.onCourseDeg + 12 && cue.state === "ok") state = "ok"; // small wobble near the edge stays "ok"
      directionCue(state, goal);
      if (debug) $("debug").textContent = "mode " + (simMode ? "sim" : headingMode) + "\nraw  " + rawHeading.toFixed(0) + "°\noff  " + offset.toFixed(0) + "°\nhead " + h.toFixed(0) + "°\ntgt  " + (s.targetBearing || 0) + "°\nrel  " + rel.toFixed(0) + "°";
    }
    $("tiltHint").hidden = tiltOk || simMode;
    rafId = requestAnimationFrame(loop);
  }

  /* ---------- Calibration sheet ---------- */
  $("resetBtn").addEventListener("click", function () { $("sheet").hidden = false; $("calQr").focus(); });
  $("calCancel").addEventListener("click", function () { $("sheet").hidden = true; });
  $("sheet").addEventListener("click", function (e) { if (e.target.id === "sheet") $("sheet").hidden = true; });
  $("calQr").addEventListener("click", function () {
    $("sheet").hidden = true;
    if (simMode) { toast("テスト用の操作では補正は不要です"); return; }
    calibrate(route.initialBearing || 0, "QRコードの方向に合わせました");
  });
  $("calStep").addEventListener("click", function () {
    $("sheet").hidden = true;
    if (simMode) { toast("テスト用の操作では補正は不要です"); return; }
    calibrate(route.steps[stepIdx].targetBearing || 0, "進む通路の方向に合わせました");
  });

  /* ---------- Arrival ---------- */
  function arrive() {
    running = false; cancelAnimationFrame(rafId); clearTimeout(simTimer);
    stopCamera();
    if (wakeLock) { wakeLock.release().catch(function () {}); wakeLock = null; }
    $("arriveDest").textContent = route.destinationName || "";
    show("screenArrive");
    say("到着しました。" + (route.destinationName ? route.destinationName + "です。" : "") + "ご利用ありがとうございました", { interrupt: true });
    buzz(BUZZ.arrive);
  }
  $("againBtn").addEventListener("click", function () {
    // The sensors kept running, so the existing calibration is still valid.
    startCamera().then(function (ok) {
      document.body.classList.toggle("no-camera", !ok);
      beginNav();
    });
  });
  $("homeBtn").addEventListener("click", function () { show("screenStart"); });

  window.addEventListener("pagehide", stopCamera);
  loadRoutes();
})();
