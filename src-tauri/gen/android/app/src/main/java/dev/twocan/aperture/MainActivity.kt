package dev.twocan.aperture

import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ActivityInfo
import android.graphics.Color
import android.net.Uri
import android.os.Bundle
import android.view.View
import android.view.WindowManager
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import org.json.JSONObject
import java.io.File

class MainActivity : TauriActivity() {
  // Hardware back walks the UI's hash history, and leaves the app from the first screen.
  override val handleBackNavigation: Boolean = true

  private var web: WebView? = null

  override fun onCreate(savedInstanceState: Bundle?) {
    enableEdgeToEdge()
    super.onCreate(savedInstanceState)
  }

  override fun onWebViewCreate(webView: WebView) {
    web = webView
    webView.settings.mediaPlaybackRequiresUserGesture = false
    webView.overScrollMode = View.OVER_SCROLL_NEVER
    // Only the app's own bundled pages ever load in this WebView, so this bridge is not
    // reachable from addon content. Keep it that way: never load remote pages here.
    webView.addJavascriptInterface(Native(), "ApertureAndroid")
    holdInsets()
  }

  /** Keep the page between the system bars (and above the keyboard); cutouts count as bars. */
  private fun holdInsets() {
    val content = findViewById<View>(android.R.id.content)
    content.setBackgroundColor(Color.BLACK)
    ViewCompat.setOnApplyWindowInsetsListener(content) { v, insets ->
      val type = WindowInsetsCompat.Type.systemBars() or
        WindowInsetsCompat.Type.displayCutout() or
        WindowInsetsCompat.Type.ime()
      val b = insets.getInsets(type)
      v.setPadding(b.left, b.top, b.right, b.bottom)
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)
  }

  private fun toJs(call: String) {
    web?.post { web?.evaluateJavascript(call, null) }
  }

  /** The surface the page calls as `window.ApertureAndroid`. Every method returns quickly. */
  inner class Native {
    /** Match the bars to the theme: `ground` is the page background, `lightBars` means dark icons. */
    @JavascriptInterface
    fun setChrome(ground: String, lightBars: Boolean) {
      runOnUiThread {
        val c = try { Color.parseColor(ground) } catch (e: IllegalArgumentException) { Color.BLACK }
        findViewById<View>(android.R.id.content).setBackgroundColor(c)
        val ctl = WindowCompat.getInsetsController(window, window.decorView)
        ctl.isAppearanceLightStatusBars = lightBars
        ctl.isAppearanceLightNavigationBars = lightBars
      }
    }

    /** Full-screen video: hide the bars and (optionally) turn landscape. Off restores everything. */
    @JavascriptInterface
    fun setImmersive(on: Boolean, landscape: Boolean) {
      runOnUiThread {
        val ctl = WindowCompat.getInsetsController(window, window.decorView)
        if (on) {
          ctl.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
          ctl.hide(WindowInsetsCompat.Type.systemBars())
          window.attributes = window.attributes.also {
            it.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_SHORT_EDGES
          }
          requestedOrientation = if (landscape) ActivityInfo.SCREEN_ORIENTATION_SENSOR_LANDSCAPE
          else ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        } else {
          ctl.show(WindowInsetsCompat.Type.systemBars())
          window.attributes = window.attributes.also {
            it.layoutInDisplayCutoutMode = WindowManager.LayoutParams.LAYOUT_IN_DISPLAY_CUTOUT_MODE_DEFAULT
          }
          requestedOrientation = ActivityInfo.SCREEN_ORIENTATION_UNSPECIFIED
        }
      }
    }

    @JavascriptInterface
    fun keepAwake(on: Boolean) {
      runOnUiThread {
        if (on) window.addFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
        else window.clearFlags(WindowManager.LayoutParams.FLAG_KEEP_SCREEN_ON)
      }
    }

    /** True when some installed app can open a video link (mpv, VLC, MX Player…). */
    @JavascriptInterface
    fun hasVideoPlayer(): Boolean {
      val i = Intent(Intent.ACTION_VIEW).setDataAndType(Uri.parse("https://example.com/video.mkv"), "video/*")
      return packageManager.queryIntentActivities(i, 0).isNotEmpty()
    }

    /**
     * Hand a stream to another app. When it closes, mpv-android, MX Player and VLC report where
     * the viewer stopped, which reaches the page as `window.__apertureExternalResult`.
     * Returns "" on success, or a message the page can show.
     */
    @JavascriptInterface
    fun openExternal(url: String, title: String, startMs: Int, token: Int): String {
      val local = url.startsWith("/")
      val uri: Uri = when {
        url.startsWith("http://") || url.startsWith("https://") -> Uri.parse(url)
        // A finished download lives in the app's private storage; share it through the FileProvider.
        local -> try {
          FileProvider.getUriForFile(this@MainActivity, "$packageName.fileprovider", File(url))
        } catch (e: IllegalArgumentException) {
          return "That file isn't somewhere another app can be given access to."
        }
        else -> return "Only web links and downloaded files can be opened in another player."
      }
      val intent = Intent(Intent.ACTION_VIEW).apply {
        setDataAndType(uri, "video/*")
        if (local) addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
        putExtra("title", title)
        putExtra("return_result", true)
        if (startMs > 0) putExtra("position", startMs)
      }
      if (intent.resolveActivity(packageManager) == null) return "No video player is installed. mpv, VLC or MX Player will do."
      runOnUiThread {
        try {
          launchActivityForResult(intent) { result ->
            val d = result?.data
            val pos = d?.let { readMs(it, "position", "extra_position") } ?: -1
            val dur = d?.let { readMs(it, "duration", "extra_duration") } ?: -1
            val o = JSONObject().put("token", token).put("pos", pos).put("dur", dur)
            toJs("window.__apertureExternalResult && window.__apertureExternalResult($o)")
          }
        } catch (e: ActivityNotFoundException) {
          toJs("window.__apertureExternalResult && window.__apertureExternalResult({token:$token,pos:-1,dur:-1,error:true})")
        }
      }
      return ""
    }

    @JavascriptInterface
    fun openUrl(url: String): Boolean {
      if (!(url.startsWith("http://") || url.startsWith("https://"))) return false
      runOnUiThread { try { startActivity(Intent(Intent.ACTION_VIEW, Uri.parse(url))) } catch (_: ActivityNotFoundException) {} }
      return true
    }

    /** Opens the share sheet with some text (a Watch Together invite, say). */
    @JavascriptInterface
    fun share(text: String, title: String) {
      runOnUiThread {
        val send = Intent(Intent.ACTION_SEND).setType("text/plain").putExtra(Intent.EXTRA_TEXT, text)
        startActivity(Intent.createChooser(send, title))
      }
    }
  }

  /** Players disagree on type and name: ints or longs, `position` or `extra_position`. Milliseconds out. */
  private fun readMs(d: Intent, vararg keys: String): Int {
    val x = d.extras ?: return -1
    for (k in keys) {
      val v = x.get(k)
      if (v is Number) return v.toLong().coerceIn(0, Int.MAX_VALUE.toLong()).toInt()
    }
    return -1
  }
}
