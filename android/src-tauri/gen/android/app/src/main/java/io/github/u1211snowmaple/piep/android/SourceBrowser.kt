package io.github.u1211snowmaple.piep.android

import android.annotation.SuppressLint
import android.app.Activity
import android.graphics.Bitmap
import android.view.View
import android.view.ViewGroup
import android.webkit.CookieManager
import android.webkit.JavascriptInterface
import android.webkit.RenderProcessGoneDetail
import android.webkit.WebChromeClient
import android.webkit.WebResourceError
import android.webkit.WebResourceRequest
import android.webkit.WebSettings
import android.webkit.WebView
import android.webkit.WebViewClient
import android.widget.FrameLayout
import org.json.JSONObject

private const val MAX_READ_CHARS = 2 * 1024 * 1024
private const val MAX_URL_CHARS = 4096

/**
 * 取得元のページを見せる WebView。アプリの画面に重ね、場所は画面の側が決める。
 *
 * 取得元のページにはアプリの口（JavascriptInterface）を一つも渡さない。読み取りは画面から頼まれたときに
 * だけ、読み込み済みの文書へ式を当てて結果を受け取る。戻った値は画面の側が検査する。
 */
class SourceBrowser(private val activity: Activity, private val app: WebView) {
  private var view: WebView? = null
  private var failed = false
  private var shown = false

  @JavascriptInterface
  fun open(url: String) = onUi {
    if (!allowed(url)) return@onUi
    failed = false
    (view ?: create()).loadUrl(url)
  }

  /** 画面の中の場所。端末の画素で受け取る。 */
  @JavascriptInterface
  fun place(left: Int, top: Int, width: Int, height: Int) = onUi {
    val target = view ?: return@onUi
    val origin = IntArray(2)
    val parent = IntArray(2)
    app.getLocationInWindow(origin)
    (target.parent as View).getLocationInWindow(parent)
    val params = target.layoutParams as FrameLayout.LayoutParams
    params.leftMargin = origin[0] - parent[0] + left
    params.topMargin = origin[1] - parent[1] + top
    params.width = width.coerceAtLeast(1)
    params.height = height.coerceAtLeast(1)
    target.layoutParams = params
  }

  @JavascriptInterface
  fun show(visible: Boolean) = onUi {
    shown = visible
    view?.apply {
      if (visible) onResume() else onPause()
      visibility = if (visible) View.VISIBLE else View.INVISIBLE
    }
    if (visible) report((view?.progress ?: 100) < 100) else CookieManager.getInstance().flush()
  }

  @JavascriptInterface
  fun back() = onUi { view?.goBack() }

  @JavascriptInterface
  fun forward() = onUi { view?.goForward() }

  @JavascriptInterface
  fun reload() = onUi {
    failed = false
    view?.reload()
  }

  /** 表示中の文書に式を当て、値を `window.piepAndroidBrowserRead` へ渡す。読めなければ null。 */
  @JavascriptInterface
  fun read(expression: String) = onUi {
    val target = view
    if (target == null) {
      reply("piepAndroidBrowserRead", "null")
    } else {
      target.evaluateJavascript(expression) { value ->
        reply("piepAndroidBrowserRead", if (value == null || value.length > MAX_READ_CHARS) "null" else value)
      }
    }
  }

  fun destroy() {
    view?.let { (it.parent as? ViewGroup)?.removeView(it); it.destroy() }
    view = null
  }

  private fun onUi(action: () -> Unit) = activity.runOnUiThread(action)

  private fun allowed(url: String) = url.startsWith("https://") && url.length <= MAX_URL_CHARS

  private fun reply(name: String, json: String) = app.evaluateJavascript("window.$name?.($json)", null)

  private fun report(loading: Boolean) {
    val target = view ?: return
    val state = JSONObject()
      .put("url", target.url ?: "")
      .put("back", target.canGoBack())
      .put("forward", target.canGoForward())
      .put("loading", loading)
      .put("failed", failed)
    reply("piepAndroidBrowserState", state.toString())
  }

  // 取得元のページは script が無いと一覧を組み立てない。
  @SuppressLint("SetJavaScriptEnabled")
  private fun create(): WebView {
    val created = WebView(activity)
    created.settings.apply {
      javaScriptEnabled = true
      domStorageEnabled = true
      allowFileAccess = false
      allowContentAccess = false
      mixedContentMode = WebSettings.MIXED_CONTENT_NEVER_ALLOW
      useWideViewPort = true
      loadWithOverviewMode = true
      builtInZoomControls = true
      displayZoomControls = false
    }
    created.webViewClient = object : WebViewClient() {
      // 取得元のアプリを開くリンク（intent: や pixiv:）と暗号化されない先へは移らない。
      override fun shouldOverrideUrlLoading(view: WebView, request: WebResourceRequest) =
        !allowed(request.url.toString())

      override fun onPageStarted(view: WebView, url: String?, favicon: Bitmap?) {
        failed = false
        report(true)
      }

      override fun onPageFinished(view: WebView, url: String?) = report(false)

      // 取得元は文書を読み直さずに画面を移る。
      override fun doUpdateVisitedHistory(view: WebView, url: String?, isReload: Boolean) =
        report(view.progress < 100)

      override fun onReceivedError(view: WebView, request: WebResourceRequest, error: WebResourceError) {
        if (!request.isForMainFrame) return
        failed = true
        report(false)
      }

      // 取得元のページの処理が落ちても、アプリは続ける。
      override fun onRenderProcessGone(view: WebView, detail: RenderProcessGoneDetail): Boolean {
        failed = true
        report(false)
        destroy()
        return true
      }
    }
    // 位置情報・カメラなどの要求は、既定のまま断る。
    created.webChromeClient = WebChromeClient()
    created.visibility = if (shown) View.VISIBLE else View.INVISIBLE
    activity.findViewById<ViewGroup>(android.R.id.content).addView(created, FrameLayout.LayoutParams(1, 1))
    view = created
    return created
  }
}
