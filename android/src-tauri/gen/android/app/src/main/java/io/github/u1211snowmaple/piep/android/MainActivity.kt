package io.github.u1211snowmaple.piep.android

import android.Manifest
import android.content.ActivityNotFoundException
import android.content.ClipData
import android.content.ClipboardManager
import android.content.Intent
import android.content.pm.PackageManager
import android.content.res.Configuration
import android.graphics.Color
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.DocumentsContract
import android.provider.Settings
import android.view.KeyEvent
import android.view.ViewGroup
import android.webkit.WebView
import android.webkit.JavascriptInterface
import androidx.activity.OnBackPressedCallback
import androidx.activity.enableEdgeToEdge
import androidx.activity.result.contract.ActivityResultContracts
import androidx.core.content.ContextCompat
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import java.io.File
import org.json.JSONObject
import java.util.concurrent.atomic.AtomicReference
import kotlin.math.roundToInt

private const val MAX_SHARED_CHARS = 4000
private const val EPUB_TYPE = "application/epub+zip"
private val BOOK_ID = Regex("[0-9a-f-]{36}")

class MainActivity : TauriActivity() {
  override val handleBackNavigation: Boolean = false
  @Volatile private var imeBottomInsetPx = 0
  @Volatile private var systemTopInsetPx = 0
  @Volatile private var systemBottomInsetPx = 0
  @Volatile private var volumeKeysTurnPages = false
  private var readerWebView: WebView? = null
  private var shownDensity = 0
  private var sourceBrowser: SourceBrowser? = null
  // OS が裏で終わらせたあとに作り直されたときだけ、保存状態が渡される。利用者が閉じたあとの起動では null。
  @Volatile private var restoredBySystem = false
  // 共有で受け取った文字列。画面が一度だけ受け取る。
  private val sharedText = AtomicReference<String?>(null)
  // 押された知らせの行き先。画面が一度だけ受け取る。
  private val openedNotice = AtomicReference<String?>(null)
  private val notices by lazy { Notices(this) }
  private val appUpdates by lazy { AppUpdates(this) }
  private val onNotices: () -> Unit = ::noticesChanged
  private val askNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
    if (granted) notices.turnOn() else noticesChanged()
  }
  private val askUpdateNotifications = registerForActivityResult(ActivityResultContracts.RequestPermission()) { granted ->
    if (granted) appUpdates.turnOn()
    noticesChanged()
  }

  // 置き場を選ぶ画面を開いている間の、書き写す本。
  private var bookToSave: String? = null
  private val chooseBookPlace = registerForActivityResult(ActivityResultContracts.CreateDocument(EPUB_TYPE), ::saveBookTo)

  private val askLocalNetwork = registerForActivityResult(ActivityResultContracts.RequestPermission(), ::localNetworkAnswered)

  override fun onCreate(savedInstanceState: Bundle?) {
    restoredBySystem = savedInstanceState != null
    bookToSave = savedInstanceState?.getString("bookToSave")
    // 作り直しや履歴からの起動では、前に受け取った共有や知らせがもう一度渡される。それは読まない。
    if (savedInstanceState == null && intent.flags and Intent.FLAG_ACTIVITY_LAUNCHED_FROM_HISTORY == 0) {
      receiveShared(intent)
      receiveNotice(intent)
    }
    Notices.onChange = onNotices
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onSaveInstanceState(outState: Bundle) {
    super.onSaveInstanceState(outState)
    outState.putString("bookToSave", bookToSave)
  }

  override fun onDestroy() {
    sourceBrowser?.destroy()
    // 作り直しでは、新しい画面が先に入れ替えている。
    if (Notices.onChange === onNotices) Notices.onChange = null
    super.onDestroy()
  }

  /**
   * 文字や表示の大きさが変わっても、画面を作り直さない。作り直すと、読んでいる途中の画面が閉じ、古い
   * WebView が裏で動き続ける。WebView は作ったときの文字の倍率しか見ないので、変わったらここで渡す。
   */
  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    val webView = readerWebView ?: return
    if (newConfig.densityDpi != shownDensity) {
      shownDensity = newConfig.densityDpi
      fitToDensity(webView)
    }
    val zoom = (newConfig.fontScale * 100).roundToInt()
    if (webView.settings.textZoom == zoom) return
    webView.settings.textZoom = zoom
    webView.evaluateJavascript("window.dispatchEvent(new Event('piep-text-scale'))", null)
  }

  /** WebView は大きさが変わるまで、前の密度で数えた幅のまま並べる。一度だけ大きさを変えて数え直させる。 */
  private fun fitToDensity(webView: WebView) {
    webView.post {
      val height = webView.layoutParams.height
      webView.layoutParams = webView.layoutParams.apply { this.height = webView.height - 1 }
      webView.post { webView.layoutParams = webView.layoutParams.apply { this.height = height } }
    }
  }

  override fun onStart() {
    super.onStart()
    // 端末の設定で許可して戻ってきた。
    notices.retryAllowed()
    appUpdates.clearApplied()
  }

  override fun onStop() {
    super.onStop()
    // 登録し直した後や OS が予約を消した後でも、離れるときに揃える。
    notices.schedule()
    appUpdates.schedule()
  }

  private fun noticesChanged() {
    runOnUiThread { readerWebView?.evaluateJavascript("window.dispatchEvent(new Event('piep-notices'))", null) }
  }

  override fun onNewIntent(intent: Intent) {
    super.onNewIntent(intent)
    if (receiveShared(intent)) {
      readerWebView?.evaluateJavascript("window.piepAndroidShared?.()", null)
    }
    if (receiveNotice(intent)) {
      readerWebView?.evaluateJavascript("window.piepAndroidNoticeOpened?.()", null)
    }
  }

  private fun receiveShared(intent: Intent): Boolean {
    if (intent.action != Intent.ACTION_SEND || intent.type != "text/plain") return false
    val text = intent.getCharSequenceExtra(Intent.EXTRA_TEXT)?.toString() ?: return false
    sharedText.set(text.take(MAX_SHARED_CHARS))
    return true
  }

  private fun clipboardText(): String? {
    val clip = getSystemService(ClipboardManager::class.java)?.primaryClip ?: return null
    return if (clip.itemCount == 0) null else clip.getItemAt(0).coerceToText(this)?.toString()?.take(MAX_SHARED_CHARS)
  }

  private fun receiveNotice(intent: Intent): Boolean {
    if (intent.action != ACTION_OPEN_NOTICE) return false
    val target = intent.getStringExtra(EXTRA_NOTICE_TARGET) ?: return false
    openedNotice.set(target.take(MAX_SHARED_CHARS))
    return true
  }

  /** 受け取った本。名前は `book.json` にある。 */
  private fun book(id: String): Pair<File, String>? {
    if (!BOOK_ID.matches(id)) return null
    val folder = File(filesDir, "epub/$id")
    val file = File(folder, "book.epub").takeIf { it.isFile } ?: return null
    val name = runCatching { JSONObject(File(folder, "book.json").readText()).getString("fileName") }.getOrNull() ?: return null
    return file to name
  }

  private fun sendBook(id: String, share: Boolean): String {
    val (file, name) = book(id) ?: return "missing"
    val uri = FileProvider.getUriForFile(this, "$packageName.fileprovider", file, name)
    val intent = if (share) {
      Intent(Intent.ACTION_SEND).setType(EPUB_TYPE).putExtra(Intent.EXTRA_STREAM, uri).putExtra(Intent.EXTRA_TITLE, name)
    } else {
      Intent(Intent.ACTION_VIEW).setDataAndType(uri, EPUB_TYPE)
    }
    intent.clipData = ClipData.newUri(contentResolver, name, uri)
    intent.addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
    return try {
      startActivity(if (share) Intent.createChooser(intent, name) else intent)
      "started"
    } catch (_: ActivityNotFoundException) {
      "no_app"
    }
  }

  private fun saveBookTo(place: Uri?) {
    val id = bookToSave
    bookToSave = null
    if (place == null || id == null) return
    // 大きな本を書き写す間も、画面を止めない。
    Notices.worker.execute {
      val saved = runCatching {
        val (file, _) = checkNotNull(book(id))
        checkNotNull(contentResolver.openOutputStream(place)).use { output -> file.inputStream().use { it.copyTo(output) } }
      }.isSuccess
      // 途中で止まると、開けない本が選んだ場所に残る。
      if (!saved) runCatching { DocumentsContract.deleteDocument(contentResolver, place) }
      runOnUiThread { readerWebView?.evaluateJavascript("window.piepAndroidBookSaved?.($saved)", null) }
    }
  }

  /** 通知の許可が要るのは Android 13 から。 */
  private fun asksForNotifications() = Build.VERSION.SDK_INT >= Build.VERSION_CODES.TIRAMISU &&
    ContextCompat.checkSelfPermission(this, Manifest.permission.POST_NOTIFICATIONS) != PackageManager.PERMISSION_GRANTED

  private fun turnOnNotices() {
    if (asksForNotifications()) askNotifications.launch(Manifest.permission.POST_NOTIFICATIONS) else notices.turnOn()
  }

  private fun turnOnUpdateNotices() {
    if (asksForNotifications()) {
      askUpdateNotifications.launch(Manifest.permission.POST_NOTIFICATIONS)
    } else {
      appUpdates.turnOn()
      noticesChanged()
    }
  }

  /** 許可の画面は、二度断られた後は出ずに、断られたことだけが返る。 */
  private fun requestLocalNetwork() {
    if (localNetworkAllowed(this)) localNetworkAnswered(true) else askLocalNetwork.launch(Manifest.permission.ACCESS_LOCAL_NETWORK)
  }

  private fun localNetworkAnswered(granted: Boolean) {
    if (granted) notices.retryAllowed()
    readerWebView?.evaluateJavascript("window.piepAndroidLocalNetworkAnswered?.($granted)", null)
  }

  override fun onWebViewCreate(webView: WebView) {
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun setDark(dark: Boolean, background: String) {
        runOnUiThread {
          // 横向きで WebView の左右に残る帯の色。
          window.decorView.setBackgroundColor(Color.parseColor(background))
          val controller = WindowInsetsControllerCompat(window, window.decorView)
          controller.isAppearanceLightStatusBars = !dark
          controller.isAppearanceLightNavigationBars = !dark
        }
      }
      @JavascriptInterface
      fun imeInsetPx(): Int = imeBottomInsetPx
      @JavascriptInterface
      fun systemTopInsetPx(): Int = systemTopInsetPx
      @JavascriptInterface
      fun systemBottomInsetPx(): Int = systemBottomInsetPx
    }, "piepAndroidAppearance")
    // 画面はこれを見て、見ていた場所から始めるか、最初の画面から始めるかを決める。
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun restoredBySystem(): Boolean = restoredBySystem
    }, "piepAndroidLaunch")
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun take(): String? = sharedText.getAndSet(null)
    }, "piepAndroidShare")
    webView.addJavascriptInterface(object {
      /** 貼り付けのボタンが押されたときだけ呼ぶ。画面の側からは、許可の窓なしにクリップボードを読めない。 */
      @JavascriptInterface
      fun read(): String? = clipboardText()
    }, "piepAndroidClipboard")
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun status(): String = notices.status().put("updates", appUpdates.enabled).toString()
      @JavascriptInterface
      fun turnOn() = runOnUiThread { turnOnNotices() }
      @JavascriptInterface
      fun turnOff() = notices.turnOff()
      @JavascriptInterface
      fun soon() = notices.soon()
      @JavascriptInterface
      fun seen(topic: String, at: Double) = notices.seen(topic, at.toLong())
      @JavascriptInterface
      fun openSettings() = runOnUiThread { startActivity(notices.settingsIntent()) }
      @JavascriptInterface
      fun turnOnUpdates() = runOnUiThread { turnOnUpdateNotices() }
      @JavascriptInterface
      fun turnOffUpdates() = appUpdates.turnOff()
      @JavascriptInterface
      fun seenUpdate(version: String) = appUpdates.seen(version)
      @JavascriptInterface
      fun takeOpened(): String? = openedNotice.getAndSet(null)
    }, "piepAndroidNotices")
    // 受け取った EPUB を、ほかのアプリや端末のフォルダーへ渡す。
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun open(id: String): String = sendBook(id, false)
      @JavascriptInterface
      fun share(id: String): String = sendBook(id, true)
      @JavascriptInterface
      fun save(id: String): String {
        val (_, name) = book(id) ?: return "missing"
        runOnUiThread {
          bookToSave = id
          try {
            chooseBookPlace.launch(name)
          } catch (_: ActivityNotFoundException) {
            bookToSave = null
            webView.evaluateJavascript("window.piepAndroidBookSaved?.(false)", null)
          }
        }
        return "started"
      }
    }, "piepAndroidBooks")
    // サーバーへの接続を端末に止められたときだけ、画面が使う。
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun request() = runOnUiThread { requestLocalNetwork() }
      @JavascriptInterface
      fun openSettings() = runOnUiThread {
        startActivity(Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, Uri.parse("package:$packageName")))
      }
    }, "piepAndroidLocalNetwork")
    // 取得元のページを、この画面に重ねた別の WebView で開く。
    sourceBrowser = SourceBrowser(this, webView).also { webView.addJavascriptInterface(it, "piepAndroidBrowser") }
    // 開けるのは、検証を通ってキャッシュに置かれた APK だけ。OS が毎回確認し、署名を検査する。
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun installDownloadedUpdate(): String {
        val apk = File(cacheDir, "updates/update.apk")
        if (!apk.isFile) return "missing"
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O && !packageManager.canRequestPackageInstalls()) {
          startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
          return "needs_permission"
        }
        val uri = FileProvider.getUriForFile(this@MainActivity, "$packageName.fileprovider", apk)
        startActivity(
          Intent(Intent.ACTION_VIEW)
            .setDataAndType(uri, "application/vnd.android.package-archive")
            .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        )
        return "started"
      }
    }, "piepAndroidUpdate")
    // 読書画面だけが使う。音量キーのページ送り。
    readerWebView = webView
    shownDensity = resources.configuration.densityDpi
    webView.addJavascriptInterface(object {
      @JavascriptInterface
      fun setVolumeKeys(enabled: Boolean) {
        volumeKeysTurnPages = enabled
      }
    }, "piepAndroidReader")
    // WebView M138 以下では IME が visualViewport に反映されないため、
    // Android の inset を CSS へ補助的に伝える。insets は消費せず WebView にも渡す。
    ViewCompat.setOnApplyWindowInsetsListener(webView) { _, insets ->
      val next = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      if (next != imeBottomInsetPx) {
        imeBottomInsetPx = next
        webView.evaluateJavascript("window.piepAndroidImeInset?.($next)", null)
      }
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      // 横向きでは、カメラの穴や操作の帯が左右に来る。画面ごとに避けず、WebView ごと内側に置く。
      (webView.layoutParams as? ViewGroup.MarginLayoutParams)?.let { place ->
        if (place.leftMargin != bars.left || place.rightMargin != bars.right) {
          place.leftMargin = bars.left
          place.rightMargin = bars.right
          webView.layoutParams = place
        }
      }
      if (bars.top != systemTopInsetPx || bars.bottom != systemBottomInsetPx) {
        systemTopInsetPx = bars.top
        systemBottomInsetPx = bars.bottom
        webView.evaluateJavascript("window.piepAndroidSystemInsets?.(${bars.top}, ${bars.bottom})", null)
      }
      insets
    }
    ViewCompat.requestApplyInsets(webView)
    onBackPressedDispatcher.addCallback(this, object : OnBackPressedCallback(true) {
      override fun handleOnBackPressed() {
        webView.evaluateJavascript("window.piepAndroidBack?.() === true") { result ->
          if (result != "true") {
            isEnabled = false
            onBackPressedDispatcher.onBackPressed()
            isEnabled = true
          }
        }
      }
    })
  }

  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    val direction = when (event.keyCode) {
      KeyEvent.KEYCODE_VOLUME_DOWN -> 1
      KeyEvent.KEYCODE_VOLUME_UP -> -1
      else -> 0
    }
    if (direction == 0 || !volumeKeysTurnPages) return super.dispatchKeyEvent(event)
    // 押し続けても一度だけ送る。離したときも消費しないと音量の表示が出る。
    if (event.action == KeyEvent.ACTION_DOWN && event.repeatCount == 0) {
      readerWebView?.evaluateJavascript("window.piepAndroidVolumeKey?.($direction)", null)
    }
    return true
  }
}
