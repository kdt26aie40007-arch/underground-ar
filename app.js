/*
 * 地下街トイレ案内（WebAR プロトタイプ）
 *
 * URL parameters
 *   ?start=<地点ID>       routes.json のキー（省略時は CONFIG.defaultStart）
 *   &heading=compass      電子コンパス（絶対方位）を使う。省略時はジャイロ（相対方位）＋QR基準の補正
 *   &debug=1              方位の数値を画面に表示する
 *   &lang=en              言語を指定する（ja / en / ko / zh-Hant / zh-Hans）。省略時は前回の選択、なければスマホの言語設定
 *   &to=men               使うトイレを指定する（women / men / accessible）。routes.json に "destinations" がある地点だけ
 *   &mode=chair           車いす・ベビーカー向け（段差のないルート）で開く。省略時は前回の選択、なければ「歩いて移動」
 *
 * 音声ガイドはブラウザ標準の読み上げ（Web Speech API）を使う。開始画面のスイッチ、案内中のスピーカーボタンで切り替え。
 * 振動は Vibration API（Android の Chrome など）。iPhone の Safari では使えないため、スイッチを出さない。
 * 効果音は Web Audio API でその場で作る（音のファイルは使わない）。振動と同じタイミングで鳴らす。iPhone では最初からオン。
 */
(function () {
  "use strict";

  var CONFIG = {
    defaultStart: "santica_a",
    autoCalibrate: true,   // 開始直後の向きを「QRコードの正面（initialBearing）」とみなして合わせる
    smoothing: 0.22,       // 方位のなめらかさ（0〜1、小さいほどなめらか）
    onCourseDeg: 20,       // この角度以内なら「この方向に進む」と表示
    simAfterMs: 2500,      // この時間センサー値が来なければ、PC用のテスト操作を出す
    stepThreshold: 1.0,    // 歩数計：揺れがこの大きさ（m/s²）を超えたら1歩。数えすぎるなら上げ、数え漏れるなら下げる
    stepRearm: 0.15,       // 歩数計：揺れがここまで下がったら、次の1歩を数える準備をする
    minStepMs: 300,        // 歩数計：1歩と1歩の最短の間隔（ミリ秒）
    nearMeters: 2,         // 残りがこの距離（m）になったら「まもなく」と知らせる
    // 自動で次へ進む：予定の距離の autoMinRatio 以上を歩き、次の方向を autoTurnDeg 以内で autoHoldMs 向き続けたら進む。
    // 曲がらずにまっすぐ続くステップは、予定の距離を歩き切ったら進む。
    autoMinRatio: 0.6,
    autoTurnDeg: 30,
    autoHoldMs: 700,
    autoQuietMs: 1500      // ステップが変わった直後のこの時間は、自動では進まない
  };

  var params = new URLSearchParams(location.search);
  var startId = params.get("start") || CONFIG.defaultStart;
  var headingMode = params.get("heading") === "compass" ? "compass" : "gyro";
  var debug = params.get("debug") === "1";

  var $ = function (id) { return document.getElementById(id); };
  var allRoutes = null, base = null, route = null, stepIdx = 0;
  var sx = null, sy = null;          // smoothed heading as a unit vector
  var rawHeading = null;             // smoothed sensor heading (degrees)
  var offset = 0, calibrated = false;
  var gotSensor = false, simMode = false, tiltOk = true;
  var stream = null, wakeLock = null, running = false, rafId = 0, simTimer = 0, toastTimer = 0;

  /* ---------- Languages ---------- */
  // Add a language: add it to LANGS, give every entry in S a translation, and add it to the route texts in routes.json.
  var LANGS = [
    { id: "ja", label: "日本語", speech: "ja-JP", unit: "メートル" },
    { id: "en", label: "English", speech: "en-US", unit: " meters" },
    { id: "ko", label: "한국어", speech: "ko-KR", unit: "미터" },
    { id: "zh-Hant", label: "繁體中文", speech: "zh-TW", unit: "公尺" },
    { id: "zh-Hans", label: "简体中文", speech: "zh-CN", unit: "米" }
  ];
  function L(ja, en, ko, zht, zhs) { return { ja: ja, en: en, ko: ko, "zh-Hant": zht, "zh-Hans": zhs }; }
  var S = {
    appTitle: L("地下街トイレ案内", "Toilet Guide", "화장실 길 안내", "廁所導航", "厕所导航"),
    docTitle: L("{dest}への案内", "Directions to {dest}", "{dest} 길 안내", "前往{dest}的導航", "前往{dest}的导航"),
    lang: L("言語", "Language", "언어", "語言", "语言"),
    here: L("現在地", "You are here", "현재 위치", "目前位置", "当前位置"),
    loading: L("読み込み中…", "Loading…", "불러오는 중…", "載入中…", "加载中…"),
    destLabel: L("目的地", "Destination", "목적지", "目的地", "目的地"),
    how1: L("この地点のQRコードの方を向いたまま、下のボタンを押してください。", "Face the QR code at this spot and press the button below.", "이 위치의 QR 코드를 바라본 채로 아래 버튼을 눌러 주세요.", "請面向此處的QR碼，按下方的按鈕。", "请面向此处的二维码，按下方的按钮。"),
    how2: L("カメラと「向き」センサーの使用を許可してください。", "Allow access to the camera and the motion sensors.", "카메라와 방향 센서 사용을 허용해 주세요.", "請允許使用相機與方向感測器。", "请允许使用相机和方向传感器。"),
    how3: L("曲がり角で次の方向を向くと、自動で次の案内に進みます（「次のポイントへ」を押しても進めます）。", "At each corner, turn to the next direction and the guide moves on by itself (or press “Next point”).", "모퉁이에서 다음 방향을 보면 자동으로 다음 안내로 넘어가요(‘다음 지점’을 눌러도 돼요).", "在轉角面向下一個方向，就會自動進入下一個指示（也可以按「下一個地點」）。", "在拐角面向下一个方向，就会自动进入下一个指示（也可以按“下一个地点”）。"),
    voice: L("音声でも案内する", "Voice guidance", "음성 안내", "語音導覽", "语音导览"),
    voiceSub: L("イヤホンを使うと周りを気にせず聞けます", "Use earphones so you won’t disturb others", "이어폰을 쓰면 주변을 신경 쓰지 않고 들을 수 있어요", "戴耳機收聽就不會打擾別人", "戴耳机收听就不会打扰别人"),
    vib: L("振動で知らせる", "Vibration alerts", "진동 알림", "震動提示", "振动提示"),
    vibSub: L("合えばブー、ずれるとブブッ", "Long buzz when right, double buzz when off", "맞으면 길게, 벗어나면 짧게 두 번", "方向對時長震，偏離時短震兩下", "方向对时长振，偏离时短振两下"),
    vibTest: L("振動を試す", "Test vibration", "진동 테스트", "測試震動", "测试振动"),
    start: L("案内を開始する", "Start guidance", "안내 시작", "開始導航", "开始导航"),
    preparing: L("準備しています…", "Getting ready…", "준비 중…", "準備中…", "准备中…"),
    fine: L("カメラの映像はこのスマホの画面に映すだけで、保存や送信はしません。", "The camera image is only shown on this screen. It is never saved or sent.", "카메라 영상은 이 화면에만 표시되며 저장하거나 전송하지 않습니다.", "相機畫面只會顯示在這支手機上，不會儲存或傳送。", "相机画面只会显示在这部手机上，不会保存或发送。"),
    insecure: L("このページは https で開かないとカメラとセンサーが使えません。", "The camera and sensors only work when this page is opened over https.", "이 페이지는 https로 열어야 카메라와 센서를 사용할 수 있어요.", "此頁面需以 https 開啟才能使用相機與感測器。", "此页面需以 https 打开才能使用相机和传感器。"),
    back: L("戻る", "Back", "이전", "上一步", "上一步"),
    next: L("次のポイントへ", "Next point", "다음 지점", "下一個地點", "下一个地点"),
    arrivedBtn: L("到着した", "I’m here", "도착했어요", "已到達", "已到达"),
    simLabel: L("向きのテスト（センサーがない端末用）：", "Direction test (for devices without sensors): ", "방향 테스트 (센서가 없는 기기용): ", "方向測試（適用於沒有感測器的裝置）：", "方向测试（适用于没有传感器的设备）："),
    reset: L("向きをリセット", "Reset direction", "방향 재설정", "重設方向", "重置方向"),
    sheetTitle: L("向きを合わせ直す", "Realign the direction", "방향 다시 맞추기", "重新校準方向", "重新校准方向"),
    sheetText: L("矢印の向きがずれたときに使います。どちらかの方向を向いてから押してください。", "Use this when the arrow is off. Face one of these directions, then press.", "화살표 방향이 어긋났을 때 사용해요. 한쪽 방향을 바라본 뒤 눌러 주세요.", "箭頭方向偏離時使用。請先面向其中一個方向再按。", "箭头方向偏离时使用。请先面向其中一个方向再按。"),
    calQr: L("QRコードの方を向いて合わせる", "Face the QR code", "QR 코드를 바라보고 맞추기", "面向QR碼校準", "面向二维码校准"),
    calQrSub: L("スタート地点のQRコードの正面を向いて押す", "Stand facing the QR code at the start point and press", "출발 지점 QR 코드 정면을 보고 누르기", "面向起點QR碼的正面後按下", "面向起点二维码的正面后按下"),
    calStep: L("進む通路の方向を向いて合わせる", "Face the way you should walk", "가야 할 통로 방향을 보고 맞추기", "面向要前進的通道校準", "面向要前进的通道校准"),
    calStepSub: L("今の案内で進むべき通路の先を向いて押す", "Face down the passage this step tells you to take, then press", "지금 안내대로 가야 할 통로 쪽을 보고 누르기", "面向這一步要前進的通道後按下", "面向这一步要前进的通道后按下"),
    cancel: L("キャンセル", "Cancel", "취소", "取消", "取消"),
    tilt: L("スマホを立てて、カメラを前に向けてください", "Hold your phone upright with the camera facing forward", "휴대폰을 세워 카메라가 앞을 향하게 해 주세요", "請將手機直立，讓相機朝向前方", "请将手机竖起，让相机朝向前方"),
    arrived: L("到着しました", "You’ve arrived", "도착했습니다", "已到達", "已到达"),
    thanks: L("ご利用ありがとうございました。", "Thank you for using this guide.", "이용해 주셔서 감사합니다.", "感謝您的使用。", "感谢您的使用。"),
    again: L("もう一度案内する", "Guide me again", "다시 안내하기", "再次導航", "再次导航"),
    home: L("スタート画面に戻る", "Back to start", "시작 화면으로", "返回開始畫面", "返回开始画面"),
    errTitle: L("案内を始められません", "Can’t start guidance", "안내를 시작할 수 없어요", "無法開始導航", "无法开始导航"),
    errNoRoute: L("地点「{id}」の案内データが見つかりません。QRコードのURLか routes.json を確認してください。", "No route data for “{id}”. Check the QR code’s URL or routes.json.", "‘{id}’ 지점의 안내 데이터를 찾을 수 없어요. QR 코드의 URL이나 routes.json을 확인해 주세요.", "找不到地點「{id}」的導航資料。請確認QR碼的網址或 routes.json。", "找不到地点“{id}”的导航数据。请确认二维码的网址或 routes.json。"),
    errLoad: L("案内データ（routes.json）を読み込めませんでした。通信状態を確認してページを再読み込みしてください。ファイルを直接ダブルクリックして開いた場合は、サーバー経由で開いてください。", "Couldn’t load the route data (routes.json). Check your connection and reload the page. If you opened the file directly, open it through a web server.", "안내 데이터(routes.json)를 불러오지 못했어요. 연결 상태를 확인하고 페이지를 새로고침해 주세요. 파일을 직접 열었다면 서버를 통해 열어 주세요.", "無法載入導航資料（routes.json）。請確認網路連線後重新整理頁面。若是直接開啟檔案，請改由伺服器開啟。", "无法加载导航数据（routes.json）。请确认网络连接后刷新页面。如果是直接打开文件，请改由服务器打开。"),
    rotate: L("スマホを縦向きにしてください", "Please hold your phone upright", "휴대폰을 세로로 돌려 주세요", "請將手機轉為直向", "请将手机转为竖屏"),
    reading: L("向きを読み取っています…", "Reading direction…", "방향을 읽는 중…", "正在讀取方向…", "正在读取方向…"),
    badgeOk: L("この方向に進んでください", "Go this way", "이 방향으로 가세요", "請往這個方向前進", "请往这个方向前进"),
    badgeOkGoal: L("この方向にあります", "It’s this way", "이 방향에 있어요", "就在這個方向", "就在这个方向"),
    badgeBack: L("後ろを向いてください", "Turn around", "뒤로 돌아 주세요", "請向後轉", "请向后转"),
    badgeRight: L("右を向いてください ↻", "Turn right ↻", "오른쪽으로 돌아 주세요 ↻", "請向右轉 ↻", "请向右转 ↻"),
    badgeLeft: L("↺ 左を向いてください", "↺ Turn left", "↺ 왼쪽으로 돌아 주세요", "↺ 請向左轉", "↺ 请向左转"),
    sayStart: L("案内を始めます", "Starting guidance.", "안내를 시작합니다.", "開始導航。", "开始导航。"),
    sayStep: L("{ins}。{dist}です", "{ins} {dist}.", "{ins} {dist}.", "{ins}{dist}。", "{ins}{dist}。"),
    sayRight: L("右を向いてください", "Turn right.", "오른쪽으로 돌아 주세요.", "請向右轉。", "请向右转。"),
    sayLeft: L("左を向いてください", "Turn left.", "왼쪽으로 돌아 주세요.", "請向左轉。", "请向左转。"),
    sayBack: L("うしろを向いてください", "Turn around.", "뒤로 돌아 주세요.", "請向後轉。", "请向后转。"),
    sayOk: L("その方向です", "That’s the way.", "그 방향이에요.", "就是這個方向。", "就是这个方向。"),
    sayOkGoal: L("その方向にあります", "It’s in that direction.", "그 방향에 있어요.", "就在那個方向。", "就在那个方向。"),
    sayArrive: L("到着しました。{dest}です。ご利用ありがとうございました", "You’ve arrived at {dest}. Thank you for using this guide.", "{dest}에 도착했습니다. 이용해 주셔서 감사합니다.", "已到達{dest}。感謝您的使用。", "已到达{dest}。感谢您的使用。"),
    camOff: L("カメラが使えないため、矢印だけで案内します", "The camera isn’t available, so you’ll be guided by the arrow only", "카메라를 쓸 수 없어 화살표로만 안내해요", "無法使用相機，僅以箭頭導航", "无法使用相机，仅以箭头导航"),
    sensorDenied: L("向きセンサーが許可されませんでした。ブラウザを開き直して、もう一度お試しください", "Motion sensor access wasn’t allowed. Reopen the browser and try again.", "방향 센서가 허용되지 않았어요. 브라우저를 다시 열고 시도해 주세요.", "未允許使用方向感測器。請重新開啟瀏覽器後再試一次。", "未允许使用方向传感器。请重新打开浏览器后再试一次。"),
    simOn: L("向きセンサーがないため、テスト用の操作を表示しました", "No motion sensor found, so a test control is shown", "방향 센서가 없어 테스트용 조작을 표시했어요", "找不到方向感測器，已顯示測試用控制項", "找不到方向传感器，已显示测试用控件"),
    noSensorYet: L("向きセンサーの値がまだ届いていません", "No direction reading yet", "아직 방향 값을 받지 못했어요", "尚未取得方向數值", "尚未获取方向数值"),
    calQrDone: L("QRコードの方向に合わせました", "Aligned to the QR code", "QR 코드 방향으로 맞췄어요", "已依QR碼方向校準", "已按二维码方向校准"),
    calStepDone: L("進む通路の方向に合わせました", "Aligned to the passage ahead", "가야 할 통로 방향으로 맞췄어요", "已依前進通道方向校準", "已按前进通道方向校准"),
    simNoCal: L("テスト用の操作では補正は不要です", "No realignment is needed in test mode", "테스트 모드에서는 보정이 필요 없어요", "測試模式不需要校準", "测试模式不需要校准"),
    voiceOnT: L("音声ガイドをオンにしました", "Voice guidance on", "음성 안내를 켰어요", "已開啟語音導覽", "已开启语音导览"),
    voiceOffT: L("音声ガイドをオフにしました", "Voice guidance off", "음성 안내를 껐어요", "已關閉語音導覽", "已关闭语音导览"),
    voiceHint: L("右上のスピーカーのボタンで、音声ガイドをオンにできます", "Tap the speaker button at the top right to turn on voice guidance", "오른쪽 위 스피커 버튼으로 음성 안내를 켤 수 있어요", "點右上角的喇叭按鈕即可開啟語音導覽", "点右上角的喇叭按钮即可开启语音导览"),
    voiceBtnOn: L("音声ガイド：オン（押すとオフ）", "Voice guidance: on (tap to turn off)", "음성 안내: 켜짐 (누르면 끔)", "語音導覽：開啟（點一下關閉）", "语音导览：开启（点一下关闭）"),
    voiceBtnOff: L("音声ガイド：オフ（押すとオン）", "Voice guidance: off (tap to turn on)", "음성 안내: 꺼짐 (누르면 켬)", "語音導覽：關閉（點一下開啟）", "语音导览：关闭（点一下开启）"),
    repeat: L("タップするともう一度読み上げます", "Tap to hear it again", "누르면 다시 들려줘요", "點一下再聽一次", "点一下再听一次"),
    stride: L("歩幅", "Stride", "보폭", "步幅", "步幅"),
    strideSub: L("進んだ距離の計算に使います", "Used to estimate how far you’ve walked", "걸은 거리를 계산할 때 써요", "用於估算已走的距離", "用于估算已走的距离"),
    strideS: L("小さめ", "Short", "작게", "較小", "较小"),
    strideM: L("ふつう", "Normal", "보통", "一般", "一般"),
    strideL: L("大きめ", "Long", "크게", "較大", "较大"),
    walked: L("{w}m 進みました", "{w} m walked", "{w}m 걸었어요", "已走 {w} 公尺", "已走 {w} 米"),
    togo: L("あと約{r}m", "about {r} m to go", "약 {r}m 남음", "還有約 {r} 公尺", "还有约 {r} 米"),
    near: L("まもなくです", "Almost there", "거의 다 왔어요", "快到了", "快到了"),
    reachedT: L("予定の距離を歩きました", "Planned distance reached", "예정 거리를 걸었어요", "已走完預定距離", "已走完预定距离"),
    toilet: L("使うトイレ", "Which toilet?", "이용할 화장실", "使用的廁所", "使用的厕所"),
    destWomen: L("女性用", "Women’s", "여성용", "女用", "女用"),
    destMen: L("男性用", "Men’s", "남성용", "男用", "男用"),
    destMulti: L("多目的", "Accessible", "다목적", "多功能", "多功能"),
    pickToilet: L("使うトイレを選んでください", "Choose a toilet below", "이용할 화장실을 골라 주세요", "請在下方選擇要使用的廁所", "请在下方选择要使用的厕所"),
    noteChairDest: L("♿ エレベーターで多目的トイレに案内します", "♿ You’ll be guided by elevator to the accessible toilet", "♿ 엘리베이터로 다목적 화장실까지 안내해요", "♿ 將以電梯引導您前往多功能廁所", "♿ 将以电梯引导您前往多功能厕所"),
    floorDone: L("次の階に着いた", "I’m on the next floor", "다음 층에 도착했어요", "已到達下一層", "已到达下一层"),
    badgeStairs: L("着いたら出口の方を向いてボタンを押してください", "At the next floor, face the exit and press the button", "도착하면 출구 쪽을 보고 버튼을 눌러 주세요", "到達後請面向出口再按按鈕", "到达后请面向出口再按按钮"),
    sayFloor: L("{ins}。着いたら、出口の方を向いて下のボタンを押してください", "{ins} At the next floor, face the exit and press the button.", "{ins} 도착하면 출구 쪽을 보고 버튼을 눌러 주세요.", "{ins}到達後，請面向出口再按下方的按鈕。", "{ins}到达后，请面向出口再按下方的按钮。"),
    auto: L("自動で次へ進む", "Auto-advance", "자동으로 다음 안내", "自動前往下一步", "自动前往下一步"),
    autoSub: L("曲がり角で向きを変えると、次の案内に進みます", "Moves to the next instruction when you turn at a corner", "모퉁이에서 방향을 바꾸면 다음 안내로 넘어가요", "在轉角轉向後，會自動進入下一個指示", "在转角转向后，会自动进入下一个指示"),
    autoDone: L("自動で次に進みました。早すぎたときは「戻る」を押してください", "Moved on automatically. Tap Back if that was too early.", "자동으로 다음 안내로 넘어갔어요. 너무 이르면 ‘이전’을 눌러 주세요.", "已自動進入下一步。若太早，請按「上一步」。", "已自动进入下一步。如果太早，请按“上一步”。"),
    noSteps: L("この端末では歩数を数えられないため、進んだ距離は表示できません", "This device can’t count steps, so the distance walked isn’t shown", "이 기기에서는 걸음 수를 셀 수 없어 걸은 거리를 표시할 수 없어요", "此裝置無法計算步數，因此無法顯示已走距離", "此设备无法计算步数，因此无法显示已走距离"),
    sayNearTurn: L("まもなく次のポイントです", "The next point is coming up.", "곧 다음 지점이에요.", "快到下一個地點了。", "快到下一个地点了。"),
    sayNearGoal: L("まもなく到着です", "You’re almost there.", "곧 도착해요.", "快到了。", "快到了。"),
    total: L("合計 約{m}m（{s}歩）", "Total: about {m} m ({s} steps)", "총 약 {m}m ({s}걸음)", "共約 {m} 公尺（{s} 步）", "共约 {m} 米（{s} 步）"),
    simStep: L("1歩進む（テスト）", "Take a step (test)", "한 걸음 (테스트)", "前進一步（測試）", "前进一步（测试）"),
    vibTestOk: L("ブー…ブブッ と振動しましたか？しない場合はスマホのバイブレーション設定を確認してください", "Did it buzz long, then twice? If not, check your phone’s vibration settings.", "길게 한 번, 짧게 두 번 진동했나요? 아니라면 휴대폰의 진동 설정을 확인해 주세요.", "有感覺到長震一次、再短震兩下嗎？若沒有，請檢查手機的震動設定。", "有感觉到长振一次、再短振两下吗？如果没有，请检查手机的振动设置。"),
    mode: L("移動のしかた", "How do you get around?", "이동 방법", "移動方式", "移动方式"),
    modeWalk: L("歩いて移動", "On foot", "걸어서", "步行", "步行"),
    modeChair: L("車いす・ベビーカー", "Wheelchair / stroller", "휠체어·유모차", "輪椅・嬰兒車", "轮椅・婴儿车"),
    noteElev: L("♿ 階段を使わず、エレベーターで案内します", "♿ You’ll be guided by elevator, with no stairs", "♿ 계단 없이 엘리베이터로 안내해요", "♿ 不走樓梯，改由電梯導航", "♿ 不走楼梯，改由电梯导航"),
    noteStepFree: L("♿ このルートには段差がありません", "♿ This route has no steps or stairs", "♿ 이 경로에는 턱이나 계단이 없어요", "♿ 這條路線沒有階梯或高低差", "♿ 这条路线没有台阶或高低差"),
    noteNone: L("この地点には段差のないルートの情報がまだありません。通常のルートで案内します", "There’s no step-free route for this spot yet, so the usual route will be shown", "이 지점에는 아직 턱 없는 경로 정보가 없어요. 일반 경로로 안내해요", "此地點尚無無障礙路線資料，將以一般路線導航", "此地点尚无无障碍路线数据，将按一般路线导航"),
    chairRoute: L("段差のないルート", "Step-free route", "턱 없는 경로", "無障礙路線", "无障碍路线"),
    sayChair: L("段差のないルートで案内します", "Guiding you on a step-free route.", "턱 없는 경로로 안내합니다.", "將以無障礙路線為您導航。", "将以无障碍路线为您导航。"),
    tagElev: L("エレベーター", "Elevator", "엘리베이터", "電梯", "电梯"),
    tagStairs: L("階段", "Stairs", "계단", "樓梯", "楼梯"),
    badgeRide: L("降りたら下のボタンを押してください", "Press the button when you get off", "내리면 버튼을 눌러 주세요", "出電梯後請按按鈕", "出电梯后请按按钮"),
    sayRide: L("{ins}。降りたら、下のボタンを押してください", "{ins} When you get off, press the button.", "{ins} 내리면 버튼을 눌러 주세요.", "{ins}出電梯後請按按鈕。", "{ins}出电梯后请按按钮。"),
    elevDone: L("エレベーターを降りた", "I’m off the elevator", "엘리베이터에서 내렸어요", "已走出電梯", "已走出电梯"),
    snd: L("効果音で知らせる", "Sound cues", "효과음 알림", "音效提示", "音效提示"),
    sndSub: L("合えばピッ、ずれるとブブッ", "High beep when right, low double beep when off", "맞으면 높은 ‘삑’, 벗어나면 낮은 소리 두 번", "方向對時高音「嗶」，偏離時低音兩聲", "方向对时高音“哔”，偏离时低音两声"),
    sndTest: L("音を試す", "Test sound", "소리 테스트", "測試音效", "测试音效"),
    sndTestOk: L("ピッ…ブブッ と聞こえましたか？聞こえない場合は音量とマナーモードを確認してください", "Did you hear a beep, then two low beeps? If not, check the volume and silent mode.", "‘삑’ 다음에 낮은 소리 두 번이 들렸나요? 안 들리면 음량과 무음 모드를 확인해 주세요.", "有聽到「嗶」一聲、再低音兩聲嗎？若沒有，請檢查音量與靜音模式。", "有听到“哔”一声、再低音两声吗？如果没有，请检查音量和静音模式。"),
    vibTestNo: L("このブラウザでは振動が使えません。Chromeで開き直してください", "Vibration isn’t available in this browser. Open the page in Chrome.", "이 브라우저에서는 진동을 쓸 수 없어요. Chrome으로 다시 열어 주세요.", "此瀏覽器無法使用震動，請改用 Chrome 開啟。", "此浏览器无法使用振动，请改用 Chrome 打开。")
  };

  function langById(id) { for (var i = 0; i < LANGS.length; i++) if (LANGS[i].id === id) return LANGS[i]; return null; }
  function detectLang() {
    var q = params.get("lang"); if (q && langById(q)) return q;
    try { var s = localStorage.getItem("ar-lang"); if (s && langById(s)) return s; } catch (e) {}
    var list = navigator.languages || [navigator.language || "ja"];
    for (var i = 0; i < list.length; i++) {
      var l = String(list[i]).toLowerCase();
      if (l.indexOf("ja") === 0) return "ja";
      if (l.indexOf("ko") === 0) return "ko";
      if (/^zh-(tw|hk|mo|hant)/.test(l)) return "zh-Hant";
      if (l.indexOf("zh") === 0) return "zh-Hans";
      if (l.indexOf("en") === 0) return "en";
    }
    return "en";
  }
  var lang = detectLang();
  function t(key, vars) {
    var e = S[key], s = e ? (e[lang] || e.ja) : key;
    if (vars) for (var k in vars) s = s.split("{" + k + "}").join(vars[k]);
    return s;
  }
  // Text in routes.json: either one string (used for every language) or { "ja": …, "en": …, … }.
  function txt(v) {
    if (v == null) return "";
    if (typeof v !== "object") return String(v);
    return v[lang] || v.en || v.ja || v[Object.keys(v)[0]] || "";
  }
  function applyLang() {
    document.documentElement.lang = lang;
    Array.prototype.forEach.call(document.querySelectorAll("[data-i18n]"), function (el) { el.textContent = t(el.getAttribute("data-i18n")); });
    Array.prototype.forEach.call(document.querySelectorAll("[data-i18n-title]"), function (el) { el.title = t(el.getAttribute("data-i18n-title")); });
    document.title = route && route.destinationName ? t("docTitle", { dest: txt(route.destinationName) }) : t("appTitle");
    if (!route && base) {
      $("startName").textContent = txt(base.startName) || startId;
      $("destName").textContent = t("pickToilet");
      renderMode();
    }
    if (route) {
      $("startName").textContent = txt(route.startName) || startId;
      $("destName").textContent = txt(route.destinationName);
      $("navDest").textContent = txt(route.destinationName);
      renderMode();
    }
  }
  (function initLangPicker() {
    var sel = $("langSel");
    LANGS.forEach(function (l) { var o = document.createElement("option"); o.value = l.id; o.textContent = l.label; o.lang = l.id; sel.appendChild(o); });
    sel.value = lang;
    sel.addEventListener("change", function () {
      lang = sel.value;
      try { localStorage.setItem("ar-lang", lang); } catch (e) {}
      applyLang();
    });
  })();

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
        allRoutes = all; base = all[startId];
        if (!base || !((Array.isArray(base.steps) && base.steps.length) || base.destinations)) {
          fail(t("errNoRoute", { id: startId }));
          return;
        }
        pickRoute();
        applyLang();
        $("startBtn").disabled = !route;
      })
      .catch(function () {
        fail(t("errLoad"));
      });
  }

  /* ---------- Who is travelling: on foot / wheelchair (step-free route) ---------- */
  // routes.json: a spot may have "accessible": { "destinationName"?, "initialBearing"?, "steps": [...] } — the route
  // without stairs, used in wheelchair mode. "stepFree": true means the usual route already has no steps.
  var mode = (function () {
    var q = params.get("mode"); if (q === "chair" || q === "walk") return q;
    try { var s = localStorage.getItem("ar-mode"); if (s === "chair" || s === "walk") return s; } catch (e) {}
    return "walk";
  })();
  // "destinations": { "women": {...}, "men": {...}, "accessible": {...} } — one route per toilet.
  // An entry without "steps" uses the spot's own steps and destinationName.
  var DESTS = ["women", "men", "accessible"];
  var dest = (function () {
    var q = params.get("to"); if (DESTS.indexOf(q) >= 0) return q;
    try { var s = localStorage.getItem("ar-dest"); if (DESTS.indexOf(s) >= 0) return s; } catch (e) {}
    return null;
  })();
  function destEntry(k) { var d = base && base.destinations; return d && d[k] ? d[k] : null; }
  function hasAccessible() {
    if (base && base.destinations) return !!destEntry("accessible");
    return !!(base && base.accessible && Array.isArray(base.accessible.steps) && base.accessible.steps.length);
  }
  function routeFrom(e) {
    var own = Array.isArray(e.steps) && e.steps.length;
    return {
      startName: base.startName,
      destinationName: e.destinationName || base.destinationName,
      initialBearing: typeof e.initialBearing === "number" ? e.initialBearing : base.initialBearing,
      steps: own ? e.steps : base.steps
    };
  }
  function pickRoute() {
    if (!base) return;
    if (base.destinations) {
      var k = mode === "chair" ? "accessible" : dest, e = k && destEntry(k);
      route = e ? routeFrom(e) : null;
      return;
    }
    if (mode === "chair" && hasAccessible()) {
      var a = base.accessible;
      route = {
        startName: base.startName,
        destinationName: a.destinationName || base.destinationName,
        initialBearing: typeof a.initialBearing === "number" ? a.initialBearing : base.initialBearing,
        steps: a.steps
      };
    } else {
      route = base;
    }
  }
  function renderMode() {
    Array.prototype.forEach.call(document.querySelectorAll("[data-mode]"), function (b) { b.setAttribute("aria-pressed", String(b.getAttribute("data-mode") === mode)); });
    var note = $("routeNote"), chair = mode === "chair";
    // toilet choice
    var dests = !!(base && base.destinations);
    $("destBox").hidden = !dests;
    if (dests) {
      Array.prototype.forEach.call(document.querySelectorAll("[data-dest]"), function (b) {
        var k = b.getAttribute("data-dest"), e = destEntry(k);
        b.hidden = !e;
        b.setAttribute("aria-pressed", String(chair ? k === "accessible" : k === dest));
        b.disabled = chair && k !== "accessible";
        b.querySelector(".dest-floor").textContent = e ? txt(e.floor) : "";
      });
    }
    note.hidden = !chair || !base;
    if (chair && base) {
      var k = dests ? (hasAccessible() ? "noteChairDest" : "noteNone") : hasAccessible() ? "noteElev" : base.stepFree ? "noteStepFree" : "noteNone";
      note.textContent = t(k); note.className = "route-note" + (k === "noteNone" ? " warn-note" : "");
    }
    $("chairChip").hidden = !(chair && (hasAccessible() || (base && base.stepFree)));
  }
  Array.prototype.forEach.call(document.querySelectorAll("[data-dest]"), function (b) {
    b.addEventListener("click", function () {
      dest = b.getAttribute("data-dest");
      try { localStorage.setItem("ar-dest", dest); } catch (e) {}
      pickRoute(); applyLang(); $("startBtn").disabled = !route;
    });
  });
  Array.prototype.forEach.call(document.querySelectorAll("[data-mode]"), function (b) {
    b.addEventListener("click", function () {
      mode = b.getAttribute("data-mode");
      try { localStorage.setItem("ar-mode", mode); } catch (e) {}
      pickRoute(); applyLang(); $("startBtn").disabled = !route;
    });
  });

  /* ---------- Camera ---------- */
  function startCamera() {
    if (!navigator.mediaDevices || !navigator.mediaDevices.getUserMedia) return Promise.resolve(false);
    if (stream) return Promise.resolve(true);
    return navigator.mediaDevices.getUserMedia({ audio: false, video: { facingMode: { ideal: "environment" }, width: { ideal: 1280 }, height: { ideal: 720 } } })
      .then(function (s) {
        stream = s;
        // A fresh <video> each time: on iPhone, reusing the old one can leave the picture small after a restart.
        var old = $("cam"), v = old.cloneNode(false);
        old.parentNode.replaceChild(v, old);
        v.muted = true; v.setAttribute("playsinline", ""); v.srcObject = s;
        // iPhone may change the picture size after it starts; re-apply the full-screen layout when that happens.
        var refit = function () { v.style.width = "100.01%"; void v.offsetWidth; v.style.width = ""; };
        v.addEventListener("loadedmetadata", refit); v.addEventListener("resize", refit);
        var p = v.play(); if (p && p.catch) p.catch(function () {});
        return true;
      })
      .catch(function () { return false; });
  }
  function stopCamera() {
    if (stream) stream.getTracks().forEach(function (t) { t.stop(); });
    stream = null; $("cam").srcObject = null;
    // Pause the sound engine while the camera is off, so the next camera start isn't affected by it (iPhone).
    // (after a short wait, so the arrival chime can finish)
    setTimeout(function () { if (!stream && actx && actx.state === "running") { try { actx.suspend(); } catch (e) {} } }, 1500);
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
    if (rawHeading == null) { toast(t("noSensorYet")); return; }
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
    toast(reason || t("simOn"));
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
  var voiceOn = false, voices = [];
  var cue = { state: "", since: 0, last: 0, warned: false, quietUntil: 0, prev: "", prevHeld: 0, okDone: false, lastOk: 0 };
  function loadVoices() { if (canSpeak) voices = synth.getVoices() || []; }
  if (canSpeak) { loadVoices(); try { synth.addEventListener("voiceschanged", loadVoices); } catch (e) { synth.onvoiceschanged = loadVoices; } }
  // A voice for the chosen language; Chinese is matched by region (TW/HK = traditional, CN = simplified).
  function voiceFor(code) {
    var want = code.toLowerCase().replace("_", "-"), base = want.split("-")[0];
    var exact = [], near = [];
    voices.forEach(function (v) {
      var l = String(v.lang).toLowerCase().replace("_", "-");
      if (l === want) exact.push(v);
      else if (base === "zh" ? (want === "zh-tw" ? /^zh-(tw|hk|hant)/.test(l) : /^zh-(cn|hans)|^cmn/.test(l)) : l.split("-")[0] === base) near.push(v);
    });
    var pool = exact.length ? exact : near;
    pool.sort(function (a, b) { return (b.localService ? 1 : 0) - (a.localService ? 1 : 0); });
    return pool[0] || null;
  }
  // "約15m" is read as "やく15エム" by some voices, so spell the unit out in the chosen language.
  function spoken(text) { var u = langById(lang).unit; return String(text || "").replace(/(\d+)\s*m(?![a-z])/gi, "$1" + u); }
  function say(text, opts) {
    opts = opts || {};
    if (!canSpeak || !voiceOn || !text) return;
    // Let a sound cue finish first so the two don't overlap.
    if (opts.after && sndOn) { var o2 = {}; for (var k in opts) o2[k] = opts[k]; o2.after = 0; setTimeout(function () { say(text, o2); }, opts.after); return; }
    if (opts.polite && (synth.speaking || synth.pending)) return;
    if (opts.interrupt !== false) synth.cancel();
    var u = new SpeechSynthesisUtterance(spoken(text));
    var code = langById(lang).speech, v = voiceFor(code);
    u.lang = code; if (v) u.voice = v;
    u.rate = 1; u.pitch = 1.05; u.volume = 1;
    synth.speak(u);
  }
  function stepSpeech(s) {
    var ins = txt(s.instruction), dist = txt(s.distanceText);
    if (s.kind === "elevator") return t("sayRide", { ins: ins });
    if (s.kind === "stairs") return t("sayFloor", { ins: ins });
    if (!dist || s.isGoal || s.kind) return ins;
    return t("sayStep", { ins: ins, dist: dist });
  }
  function announceStep(interrupt, after) {
    say(stepSpeech(route.steps[stepIdx]), { interrupt: interrupt, after: after || 0 });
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
    near: [50, 60, 50, 60, 50],           // ブブブ: the next point is coming up
    test: [250, 300, 90, 80, 90]          // test button: ブー … ブブッ
  };
  function buzz(p) { if (vibOn && canVibrate) { try { navigator.vibrate(p); } catch (e) {} } }

  /* ---------- Sound cues (Web Audio; works on iPhone, where vibration doesn't) ---------- */
  // High = good, low = take care. Same moments and counts as the vibration patterns.
  var AC = window.AudioContext || window.webkitAudioContext;
  var canSound = !!AC, sndOn = false, actx = null;
  function unlockAudio() {
    // iPhone only lets a page play sound after a tap, so this runs inside the tap handlers.
    if (!canSound) return;
    try { if (!actx) actx = new AC(); if (actx.state !== "running") actx.resume(); } catch (e) {}
  }
  function tone(f, start, dur, type, vol, f2) {
    var o = actx.createOscillator(), g = actx.createGain(), t0 = actx.currentTime + start;
    o.type = type; o.frequency.setValueAtTime(f, t0);
    if (f2) o.frequency.exponentialRampToValueAtTime(f2, t0 + dur);
    g.gain.setValueAtTime(0.0001, t0); g.gain.exponentialRampToValueAtTime(vol, t0 + 0.012); g.gain.exponentialRampToValueAtTime(0.0001, t0 + dur);
    o.connect(g); g.connect(actx.destination); o.start(t0); o.stop(t0 + dur + 0.02);
  }
  var SOUND = {
    ok: function () { tone(1320, 0, 0.16, "sine", 0.35); },                                              // ピッ
    off: function () { tone(330, 0, 0.09, "square", 0.12); tone(330, 0.15, 0.09, "square", 0.12); },   // ブブッ
    step: function () { tone(660, 0, 0.22, "sine", 0.35, 440); },                                        // ポン
    near: function () { tone(880, 0, 0.08, "sine", 0.3); tone(1047, 0.11, 0.08, "sine", 0.3); tone(1319, 0.22, 0.1, "sine", 0.3); }, // ピピピ
    arrive: function () { tone(1047, 0, 0.35, "sine", 0.3); tone(1319, 0, 0.35, "sine", 0.2); tone(784, 0.32, 0.5, "sine", 0.3); tone(1047, 0.32, 0.5, "sine", 0.2); } // ピンポーン
  };
  var SOUND_MS = { ok: 200, off: 300, step: 280, near: 380, arrive: 850 }; // how long to wait before speaking
  function sound(k, force) {
    if (!(sndOn || force) || !canSound || !actx || !SOUND[k]) return;
    try { if (actx.state !== "running") actx.resume(); SOUND[k](); } catch (e) {}
  }
  // One signal = vibration (Android) + sound (if on).
  function signal(k) { buzz(BUZZ[k]); sound(k); }
  (function initSound() {
    if (!canSound) { $("sndRow").hidden = true; return; }
    var saved = null; try { saved = localStorage.getItem("ar-snd"); } catch (e) {}
    $("sndStart").checked = saved === null ? !canVibrate : saved === "1"; // iPhone (no vibration): on by default
  })();
  $("sndTest").addEventListener("click", function () {
    unlockAudio(); sound("ok", true); setTimeout(function () { sound("off", true); }, 450);
    toast(t("sndTestOk"));
  });
  (function initVib() {
    if (!canVibrate) { $("vibRow").hidden = true; return; }
    var saved = null; try { saved = localStorage.getItem("ar-vib"); } catch (e) {}
    $("vibStart").checked = saved !== "0";
  })();
  $("vibTest").addEventListener("click", function () {
    var ok = false; try { ok = navigator.vibrate(BUZZ.test); } catch (e) {}
    toast(ok ? t("vibTestOk") : t("vibTestNo"));
  });

  // Direction hints by voice and vibration: warn only after the wrong direction has lasted a moment, and not too often.
  function directionCue(state, goal) {
    if (!voiceOn && !vibOn && !sndOn) return;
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
      if (cue.offSince && now - cue.offSince > 600 && now - (cue.lastOk || 0) > 2500) { signal("ok"); cue.lastOk = now; }
      cue.offSince = 0;
      if (cue.warned && now >= cue.quietUntil) { say(goal ? t("sayOkGoal") : t("sayOk"), { polite: true, after: SOUND_MS.ok }); cue.last = now; }
      cue.warned = false;
      return;
    }
    if (now < cue.quietUntil || held < 1500 || now - cue.last < 5000) return;
    var words = { right: t("sayRight"), left: t("sayLeft"), back: t("sayBack") }[state];
    if (!words) return;
    signal("off"); say(words, { polite: true, after: SOUND_MS.off });
    cue.warned = true; cue.last = now;
  }
  function setVoice(on, speakNow) {
    voiceOn = !!on && canSpeak;
    try { localStorage.setItem("ar-voice", voiceOn ? "1" : "0"); } catch (e) {}
    var b = $("voiceBtn");
    b.setAttribute("aria-pressed", String(voiceOn));
    b.setAttribute("aria-label", voiceOn ? t("voiceBtnOn") : t("voiceBtnOff"));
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
    toast(voiceOn ? t("voiceOnT") : t("voiceOffT"));
  });
  $("instruction").addEventListener("click", function () {
    if (!canSpeak) return;
    if (!voiceOn) { toast(t("voiceHint")); return; }
    announceStep(true);
  });
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "hidden" && canSpeak) synth.cancel(); });

  /* ---------- Distance walked (step counter from the motion sensor) ---------- */
  // Each step makes the phone bob up and down. We count those peaks and multiply by the stride.
  var ped = { events: 0, steps: 0, base: 9.81, sm: 0, armed: true, lastStep: 0, stepStart: 0, navStart: 0, near: false, reached: false, shown: "" };
  var stride = 0.7;
  (function initStride() {
    try { var v = parseFloat(localStorage.getItem("ar-stride")); if (v >= 0.4 && v <= 1.2) stride = v; } catch (e) {}
    var btns = document.querySelectorAll("[data-stride]");
    function mark() { Array.prototype.forEach.call(btns, function (b) { b.setAttribute("aria-pressed", String(parseFloat(b.getAttribute("data-stride")) === stride)); }); }
    Array.prototype.forEach.call(btns, function (b) {
      b.addEventListener("click", function () { stride = parseFloat(b.getAttribute("data-stride")); try { localStorage.setItem("ar-stride", String(stride)); } catch (e) {} mark(); });
    });
    mark();
  })();
  function onMotion(e) {
    var a = e.accelerationIncludingGravity;
    if (!a || a.x == null || a.y == null || a.z == null) return;
    ped.events++;
    var m = Math.sqrt(a.x * a.x + a.y * a.y + a.z * a.z);
    ped.base = ped.base * 0.98 + m * 0.02;          // slow average = gravity
    ped.sm = ped.sm * 0.6 + (m - ped.base) * 0.4;   // smoothed bounce
    var now = Date.now();
    if (ped.armed && ped.sm > CONFIG.stepThreshold && now - ped.lastStep > CONFIG.minStepMs) {
      ped.armed = false; ped.lastStep = now; countStep();
    } else if (!ped.armed && ped.sm < CONFIG.stepRearm) {
      ped.armed = true;
    }
  }
  function countStep() { ped.steps++; if (running) updateWalk(); }
  // Planned length of a step: "distance": 7 if given, else the first number in distanceText ("約7m" → 7).
  function plannedMeters(s) {
    if (typeof s.distance === "number") return s.distance;
    if (s.kind) return null; // stairs / elevator: walking distance isn't measured
    var v = s.distanceText, list = v == null ? [] : (typeof v === "object" ? Object.keys(v).map(function (k) { return v[k]; }) : [v]);
    for (var i = 0; i < list.length; i++) { var m = String(list[i]).match(/(\d+(?:\.\d+)?)/); if (m) return parseFloat(m[1]); }
    return null;
  }
  function resetWalk() { ped.stepStart = ped.steps; ped.near = false; ped.reached = false; ped.shown = ""; updateWalk(); }
  function fmt(n) { return (Math.round(n * 10) / 10).toFixed(1).replace(/\.0$/, ""); }
  function updateWalk() {
    var box = $("walk"), card = $("card");
    var s = route && route.steps[stepIdx], plan = s ? plannedMeters(s) : null;
    if (!running || !s || s.isGoal || s.kind === "elevator" || plan == null) { box.hidden = true; card.classList.remove("reached"); return; }
    box.hidden = false;
    if (!(ped.events > 0 || simMode)) {
      if (ped.shown !== "none" + lang) {
        ped.shown = "none" + lang; $("walkFill").style.width = "0";
        var sp = document.createElement("span"); sp.className = "muted"; sp.textContent = t("noSteps");
        $("walkText").innerHTML = ""; $("walkText").appendChild(sp);
      }
      return;
    }
    var walked = (ped.steps - ped.stepStart) * stride, left = plan - walked;
    var reached = left <= 0, near = !reached && left <= CONFIG.nearMeters && plan > CONFIG.nearMeters + 1;
    var key = fmt(walked) + "|" + near + "|" + reached + "|" + lang;
    if (key === ped.shown) return;
    ped.shown = key;
    $("walkFill").style.width = Math.min(100, walked / plan * 100).toFixed(1) + "%";
    box.classList.toggle("near", near); box.classList.toggle("reached", reached);
    card.classList.toggle("reached", reached);
    var a = document.createElement("span"); a.textContent = t("walked", { w: fmt(walked) });
    var b = document.createElement("span"); b.className = "left";
    b.textContent = reached ? t("reachedT") : near ? t("near") : t("togo", { r: fmt(Math.max(0, left)) });
    $("walkText").innerHTML = ""; $("walkText").appendChild(a); $("walkText").appendChild(b);
    if ((near || reached) && !ped.near) {
      ped.near = true;
      var nx = route.steps[stepIdx + 1], nextGoal = !!nx && (nx.isGoal || stepIdx + 1 === route.steps.length - 1);
      signal("near");
      say(nextGoal ? t("sayNearGoal") : t("sayNearTurn"), { interrupt: false, after: SOUND_MS.near });
    }
    if (reached) ped.reached = true;
  }
  $("simStep").addEventListener("click", function () { countStep(); });

  /* ---------- Wake lock (keep the screen on while navigating) ---------- */
  function keepAwake() {
    if (!("wakeLock" in navigator)) return;
    navigator.wakeLock.request("screen").then(function (l) { wakeLock = l; }).catch(function () {});
  }
  document.addEventListener("visibilitychange", function () { if (document.visibilityState === "visible" && running) keepAwake(); });

  /* ---------- Start ---------- */
  $("startBtn").addEventListener("click", function () {
    var btn = $("startBtn"); btn.disabled = true; btn.textContent = t("preparing");
    // iOS only allows speech that starts from a tap, so the first words are spoken right here.
    setVoice($("voiceStart").checked, false);
    vibOn = canVibrate && $("vibStart").checked;
    try { localStorage.setItem("ar-vib", vibOn ? "1" : "0"); } catch (e) {}
    autoOn = $("autoStart").checked;
    try { localStorage.setItem("ar-auto", autoOn ? "1" : "0"); } catch (e) {}
    sndOn = canSound && $("sndStart").checked;
    try { localStorage.setItem("ar-snd", sndOn ? "1" : "0"); } catch (e) {}
    var camFirst = startCamera(); // ask for the camera before waking the sound engine (iPhone)
    if (sndOn) unlockAudio();
    say(t("sayStart") + (mode === "chair" && (hasAccessible() || base.stepFree) ? (lang === "ja" ? "。" : " ") + t("sayChair") : ""));
    // iOS requires both requests to start inside the tap handler, before any await.
    var orientP = Promise.resolve("granted");
    if (typeof DeviceOrientationEvent !== "undefined" && typeof DeviceOrientationEvent.requestPermission === "function") {
      orientP = DeviceOrientationEvent.requestPermission().catch(function () { return "denied"; });
    }
    if (typeof DeviceMotionEvent !== "undefined" && typeof DeviceMotionEvent.requestPermission === "function") {
      DeviceMotionEvent.requestPermission().catch(function () {});
    }
    var camP = camFirst;
    Promise.all([orientP, camP]).then(function (res) {
      btn.disabled = false; btn.textContent = t("start");
      document.body.classList.toggle("no-camera", !res[1]);
      if (!res[1]) toast(t("camOff"));
      beginNav();
      // Keep listening even if the permission answer was not "granted": some browsers still send values.
      listenOrientation();
      window.addEventListener("devicemotion", onMotion, true);
      var denied = res[0] !== "granted";
      clearTimeout(simTimer);
      simTimer = setTimeout(function () {
        if (!gotSensor) enableSim(denied ? t("sensorDenied") : null);
      updateWalk();
      }, denied ? 800 : CONFIG.simAfterMs);
    });
  });

  function beginNav() {
    stepIdx = 0; running = true; ped.navStart = ped.steps;
    show("screenNav"); renderStep(false); keepAwake();
    announceStep(false);
    $("debug").hidden = !debug;
    cancelAnimationFrame(rafId); rafId = requestAnimationFrame(loop);
  }

  /* ---------- Steps ---------- */
  function renderStep(flash) {
    var s = route.steps[stepIdx], last = stepIdx === route.steps.length - 1, goal = !!s.isGoal || last;
    $("progress").textContent = (stepIdx + 1) + " / " + route.steps.length;
    $("instruction").textContent = txt(s.instruction);
    $("distance").textContent = txt(s.distanceText);
    $("distance").hidden = !txt(s.distanceText);
    $("prevBtn").disabled = stepIdx === 0;
    $("nextBtn").textContent = goal ? t("arrivedBtn") : t("next");
    $("card").classList.toggle("goal", goal);
    var kind = s.kind === "elevator" || s.kind === "stairs" ? s.kind : "";
    $("kindTag").hidden = !kind; $("kindTag").className = "kind-tag " + kind;
    $("kindTag").textContent = kind === "elevator" ? t("tagElev") : kind === "stairs" ? t("tagStairs") : "";
    $("screenNav").classList.toggle("riding", !!kind);
    $("ride").hidden = kind !== "elevator";
    if (kind === "elevator" && !goal) $("nextBtn").textContent = t("elevDone");
    if (kind === "stairs" && !goal) $("nextBtn").textContent = t("floorDone");
    $("screenNav").classList.toggle("goal", goal);
    document.documentElement.style.setProperty("--arrow-top", goal ? "#2FB36B" : "#FF7A3D");
    document.documentElement.style.setProperty("--arrow-side", goal ? "#156B3C" : "#A83F12");
    if (flash) { var c = $("card"); c.classList.remove("flash"); void c.offsetWidth; c.classList.add("flash"); }
    resetWalk(); autoReset();
  }
  function goNext(byAuto) {
    var s = route.steps[stepIdx];
    if (s.isGoal || stepIdx === route.steps.length - 1) { arrive(); return; }
    stepIdx++;
    // After stairs or an elevator: "startFacing" says which way the person faces now (on getting off),
    // so the direction is lined up again from here.
    var ns = route.steps[stepIdx];
    if (typeof ns.startFacing === "number" && rawHeading != null && !simMode) { offset = norm(ns.startFacing - rawHeading); calibrated = true; }
    renderStep(true);
    signal("step"); announceStep(true, SOUND_MS.step);
    if (byAuto) toast(t("autoDone"));
  }
  $("nextBtn").addEventListener("click", function () { goNext(false); });
  $("prevBtn").addEventListener("click", function () { if (stepIdx > 0) { stepIdx--; renderStep(true); announceStep(true); } });

  /* ---------- Auto-advance ---------- */
  var autoOn = true, auto = { since: 0, hold: 0, info: "" };
  (function () { try { var v = localStorage.getItem("ar-auto"); if (v !== null) autoOn = v === "1"; } catch (e) {} $("autoStart").checked = autoOn; })();
  function autoReset() { auto.since = performance.now(); auto.hold = 0; }
  // Called every frame. Returns true when it moved on.
  function autoCheck(s, h) {
    auto.info = "off";
    if (!autoOn || s.isGoal || s.kind === "elevator" || stepIdx >= route.steps.length - 1) return false;
    if (!(ped.events > 0 || simMode)) { auto.info = "no steps"; return false; }
    var plan = plannedMeters(s); if (plan == null) { auto.info = "no plan"; return false; }
    var now = performance.now(), walked = (ped.steps - ped.stepStart) * stride;
    var nx = route.steps[stepIdx + 1], ok = false;
    var turn = typeof nx.targetBearing === "number" && typeof s.targetBearing === "number" &&
               Math.abs(diff(nx.targetBearing, s.targetBearing)) > CONFIG.autoTurnDeg;
    if (turn && h != null) {
      // At the corner people turn toward the next direction: that's the signal.
      var facing = Math.abs(diff(nx.targetBearing, h)) <= CONFIG.autoTurnDeg;
      var far = walked + 0.01 >= plan * CONFIG.autoMinRatio;
      if (facing && far) { if (!auto.hold) auto.hold = now; ok = now - auto.hold >= CONFIG.autoHoldMs; }
      else auto.hold = 0;
      auto.info = "turn w" + fmt(walked) + "/" + plan + (far ? " far" : "") + (facing ? " face" : "");
    } else {
      ok = walked + 0.01 >= plan;
      auto.info = "straight w" + fmt(walked) + "/" + plan;
    }
    if (!ok || now - auto.since < CONFIG.autoQuietMs) return false;
    goNext(true);
    return true;
  }

  /* ---------- Render loop ---------- */
  function loop() {
    if (!running) return;
    var s = route.steps[stepIdx], h = heading(), badge = $("badge"), goal = !!s.isGoal || stepIdx === route.steps.length - 1;
    if (s.kind === "elevator" || s.kind === "stairs") {
      // In the elevator or on the stairs (which turn back on themselves) the direction doesn't matter:
      // no arrow, no direction warnings, until the button is pressed on the next floor.
      badge.className = "badge riding"; badge.textContent = t(s.kind === "stairs" ? "badgeStairs" : "badgeRide");
      cue.state = ""; cue.offSince = 0;
    } else if (h == null) {
      badge.className = "badge"; badge.textContent = t("reading");
    } else {
      var rel = diff(s.targetBearing || 0, h), a = Math.abs(rel);
      $("arrow").style.transform = "rotateZ(" + rel.toFixed(1) + "deg)";
      var state;
      if (a <= CONFIG.onCourseDeg) { state = "ok"; badge.className = "badge ok"; badge.textContent = goal ? t("badgeOkGoal") : t("badgeOk"); }
      else if (a >= 135) { state = "back"; badge.className = "badge back"; badge.textContent = t("badgeBack"); }
      else { state = rel > 0 ? "right" : "left"; badge.className = "badge turn"; badge.textContent = rel > 0 ? t("badgeRight") : t("badgeLeft"); }
      if (a > CONFIG.onCourseDeg && a < CONFIG.onCourseDeg + 12 && cue.state === "ok") state = "ok"; // small wobble near the edge stays "ok"
      directionCue(state, goal);
      if (autoCheck(s, h)) { rafId = requestAnimationFrame(loop); return; }
      if (debug) $("debug").textContent = "mode " + (simMode ? "sim" : headingMode) + "\nraw  " + rawHeading.toFixed(0) + "°\noff  " + offset.toFixed(0) + "°\nhead " + h.toFixed(0) + "°\ntgt  " + (s.targetBearing || 0) + "°\nrel  " + rel.toFixed(0) + "°\nstep " + ped.steps + " (" + ped.events + " ev)\nbob  " + ped.sm.toFixed(2) + "\nauto " + auto.info;
    }
    $("tiltHint").hidden = tiltOk || simMode || !!s.kind;
    updateWalk();
    rafId = requestAnimationFrame(loop);
  }

  /* ---------- Calibration sheet ---------- */
  $("resetBtn").addEventListener("click", function () { $("sheet").hidden = false; $("calQr").focus(); });
  $("calCancel").addEventListener("click", function () { $("sheet").hidden = true; });
  $("sheet").addEventListener("click", function (e) { if (e.target.id === "sheet") $("sheet").hidden = true; });
  $("calQr").addEventListener("click", function () {
    $("sheet").hidden = true;
    if (simMode) { toast(t("simNoCal")); return; }
    calibrate(route.initialBearing || 0, t("calQrDone"));
  });
  $("calStep").addEventListener("click", function () {
    $("sheet").hidden = true;
    if (simMode) { toast(t("simNoCal")); return; }
    calibrate(route.steps[stepIdx].targetBearing || 0, t("calStepDone"));
  });

  /* ---------- Arrival ---------- */
  function arrive() {
    var n = ped.steps - ped.navStart;
    $("arriveWalk").hidden = !(ped.events > 0 || simMode) || n <= 0;
    $("arriveWalk").textContent = t("total", { m: fmt(n * stride), s: n });
    running = false; $("card").classList.remove("reached"); cancelAnimationFrame(rafId); clearTimeout(simTimer);
    stopCamera();
    if (wakeLock) { wakeLock.release().catch(function () {}); wakeLock = null; }
    $("arriveDest").textContent = txt(route.destinationName);
    show("screenArrive");
    signal("arrive");
    say(txt(route.destinationName) ? t("sayArrive", { dest: txt(route.destinationName) }) : t("arrived") + "。" + t("thanks"), { interrupt: true, after: SOUND_MS.arrive });
  }
  $("againBtn").addEventListener("click", function () {
    // The sensors kept running, so the existing calibration is still valid.
    var camP = startCamera();
    if (sndOn) unlockAudio(); // a tap, so iPhone lets the sound engine start again
    camP.then(function (ok) {
      document.body.classList.toggle("no-camera", !ok);
      beginNav();
    });
  });
  $("homeBtn").addEventListener("click", function () { show("screenStart"); });

  window.addEventListener("pagehide", stopCamera);
  applyLang();
  loadRoutes();
})();
