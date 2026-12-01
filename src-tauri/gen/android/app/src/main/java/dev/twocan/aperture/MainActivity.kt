package dev.twocan.aperture

import android.content.ActivityNotFoundException
import android.content.Intent
import android.content.pm.ActivityInfo
import android.content.res.Configuration
import android.graphics.Color
import android.graphics.PixelFormat
import android.net.Uri
import android.os.Build
import android.os.Bundle
import android.provider.Settings
import android.view.KeyEvent
import android.view.SurfaceHolder
import android.view.SurfaceView
import android.view.View
import android.view.ViewGroup
import android.view.WindowManager
import android.widget.FrameLayout
import android.webkit.JavascriptInterface
import android.webkit.WebView
import androidx.activity.enableEdgeToEdge
import androidx.core.content.FileProvider
import androidx.core.view.ViewCompat
import androidx.core.view.WindowCompat
import androidx.core.view.WindowInsetsCompat
import androidx.core.view.WindowInsetsControllerCompat
import dev.jdtech.mpv.MPVLib
import org.json.JSONObject
import java.io.File
import java.util.concurrent.CountDownLatch
import java.util.concurrent.TimeUnit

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
    // A television has no touch, so nothing else ever focuses the page: without this the remote's
    // arrow keys go to Android's focus search instead of the UI.
    webView.post { webView.requestFocus() }
    holdInsets()
  }

  private var keyboardPx = -1

  /**
   * Keep the page between the system bars; cutouts count as bars. The keyboard doesn't shrink the
   * page (that reflowed every screen): it slides over it, and the page hears its height through
   * `window.__apertureKeyboard(cssPx)` to make room only where it's needed.
   */
  private fun holdInsets() {
    val content = findViewById<View>(android.R.id.content)
    content.setBackgroundColor(Color.BLACK)
    ViewCompat.setOnApplyWindowInsetsListener(content) { v, insets ->
      val bars = insets.getInsets(WindowInsetsCompat.Type.systemBars() or WindowInsetsCompat.Type.displayCutout())
      v.setPadding(bars.left, bars.top, bars.right, bars.bottom)
      val ime = insets.getInsets(WindowInsetsCompat.Type.ime()).bottom
      val kb = Math.round((ime - bars.bottom).coerceAtLeast(0) / resources.displayMetrics.density)
      if (kb != keyboardPx) {
        keyboardPx = kb
        toJs("window.__apertureKeyboard && window.__apertureKeyboard($kb)")
      }
      WindowInsetsCompat.CONSUMED
    }
    ViewCompat.requestApplyInsets(content)
  }

  override fun onPause() {
    // Leaving the app pauses the video; the page hears it over IPC like any other pause.
    if (surface?.visibility == View.VISIBLE) mpv?.setPropertyBoolean("pause", true)
    super.onPause()
  }

  override fun onResume() {
    super.onResume()
    // Coming back from the launcher can leave no view focused; the remote would then be dead.
    web?.post { web?.requestFocus() }
  }

  override fun onWindowFocusChanged(hasFocus: Boolean) {
    super.onWindowFocusChanged(hasFocus)
    // A dialog, a rotation or coming back from the background hands the system bars back. While
    // the player is on, put them away again; otherwise "full screen" quietly stops being full.
    if (hasFocus && immersive) hideSystemBars()
  }

  override fun onConfigurationChanged(newConfig: Configuration) {
    super.onConfigurationChanged(newConfig)
    // Rotating to landscape (or a theme change) can re-show the bars even though the window keeps
    // focus, so this cannot rely on onWindowFocusChanged.
    if (immersive) hideSystemBars()
  }

  /** True on Android TV / Google TV: the same app, laid out for a sofa and a D-pad remote. */
  private val isTV: Boolean
    get() = (resources.configuration.uiMode and Configuration.UI_MODE_TYPE_MASK) == Configuration.UI_MODE_TYPE_TELEVISION

  /**
   * A television remote's play/pause is a media key, and media keys never reach the WebView. Pass
   * it to the page, where each player drives its own engine; with nothing playing it does nothing.
   * Phones keep their own media-key handling (notifications, other apps), so this is TV-only.
   */
  override fun dispatchKeyEvent(event: KeyEvent): Boolean {
    if (isTV && event.action == KeyEvent.ACTION_DOWN) {
      val action = when (event.keyCode) {
        KeyEvent.KEYCODE_MEDIA_PLAY_PAUSE -> "toggle"
        KeyEvent.KEYCODE_MEDIA_PLAY -> "play"
        KeyEvent.KEYCODE_MEDIA_PAUSE -> "pause"
        else -> null
      }
      if (action != null) {
        toJs("window.__apertureMedia && window.__apertureMedia('$action')")
        return true
      }
    }
    return super.dispatchKeyEvent(event)
  }

  private var immersive = false

  private fun hideSystemBars() {
    val ctl = WindowCompat.getInsetsController(window, window.decorView)
    ctl.systemBarsBehavior = WindowInsetsControllerCompat.BEHAVIOR_SHOW_TRANSIENT_BARS_BY_SWIPE
    ctl.hide(WindowInsetsCompat.Type.systemBars())
  }

  override fun onDestroy() {
    mpv?.destroy()
    mpv = null
    super.onDestroy()
  }

  // ---------- mpv inside the app ----------
  //
  // The same layout as the desktop: libmpv draws onto a SurfaceView under the WebView, the page
  // goes transparent, and its HTML controls sit on top. One mpv lives for the whole run, idle
  // between videos. Rust drives it over its JSON IPC socket (aperture_core::mpv::connect), exactly
  // like the desktop, so progress, Simkl, rooms and track choice work unchanged.

  private var mpv: MPVLib? = null
  private var mpvFailed = false
  private var surface: SurfaceView? = null
  @Volatile private var surfaceReady = CountDownLatch(1)
  private val mpvSocket by lazy { File(cacheDir, "mpv.sock").absolutePath }

  @Synchronized
  private fun ensureMpv(): MPVLib? {
    mpv?.let { return it }
    if (mpvFailed) return null
    return try {
      File(mpvSocket).delete()
      val m = MPVLib.create(this) ?: run { mpvFailed = true; return null }
      for ((k, v) in listOf(
        "config" to "no",
        // No surface yet: video output switches to gpu when one is attached.
        "vo" to "null",
        "gpu-context" to "android",
        "opengl-es" to "yes",
        "hwdec" to "auto",
        "hwdec-codecs" to "all",
        "ao" to "audiotrack,opensles",
        "idle" to "yes",
        "keep-open" to "no",
        "force-window" to "no",
        "osc" to "no",
        "input-default-bindings" to "no",
        "input-vo-keyboard" to "no",
        "save-position-on-quit" to "no",
        "audio-fallback-to-null" to "yes",
        // The same network behaviour as the desktop (see NETWORK_OPTIONS in crates/core/src/mpv.rs),
        // with a smaller buffer: phones have less memory.
        "cache" to "yes",
        "demuxer-max-bytes" to "128MiB",
        "demuxer-max-back-bytes" to "32MiB",
        "demuxer-readahead-secs" to "180",
        "cache-pause-wait" to "5",
        "network-timeout" to "20",
        "stream-lavf-o" to "reconnect=1,reconnect_streamed=1,reconnect_on_network_error=1,reconnect_on_http_error=5xx,reconnect_delay_max=5",
        "log-file" to File(filesDir, "mpv.log").absolutePath,
        "msg-level" to "all=warn,cplayer=info,cache=info,stream=info,vd=info,vo=info",
        "input-ipc-server" to mpvSocket,
      )) m.setOptionString(k, v)
      m.init()
      mpv = m
      m
    } catch (t: Throwable) {
      // Missing native libraries for this CPU, say. The page falls back to another player app.
      mpvFailed = true
      null
    }
  }

  /** The video surface, under the WebView in the content FrameLayout. Main thread. */
  private fun ensureSurface(): SurfaceView? {
    surface?.let { return it }
    val root = findViewById<View>(android.R.id.content) as? FrameLayout ?: return null
    // An opaque window has no alpha, so the hole the SurfaceView punches would show black.
    window.setFormat(PixelFormat.TRANSLUCENT)
    val sv = SurfaceView(this)
    sv.visibility = View.GONE
    sv.holder.addCallback(object : SurfaceHolder.Callback {
      override fun surfaceCreated(holder: SurfaceHolder) {
        mpv?.let {
          it.attachSurface(holder.surface)
          it.setOptionString("force-window", "yes")
          it.setPropertyString("vo", "gpu")
        }
        surfaceReady.countDown()
      }
      override fun surfaceChanged(holder: SurfaceHolder, format: Int, width: Int, height: Int) {
        mpv?.setPropertyString("android-surface-size", "${width}x$height")
      }
      override fun surfaceDestroyed(holder: SurfaceHolder) {
        surfaceReady = CountDownLatch(1)
        mpv?.let {
          it.setPropertyString("vo", "null")
          it.setOptionString("force-window", "no")
          it.detachSurface()
        }
      }
    })
    root.addView(sv, 0, ViewGroup.LayoutParams(ViewGroup.LayoutParams.MATCH_PARENT, ViewGroup.LayoutParams.MATCH_PARENT))
    surface = sv
    return sv
  }

  private fun toJs(call: String) {
    web?.post { web?.evaluateJavascript(call, null) }
  }

  /** The surface the page calls as `window.ApertureAndroid`. Every method returns quickly. */
  inner class Native {
    /** True on Android TV / Google TV: the same app, laid out for a sofa and a D-pad remote. */
    @JavascriptInterface
    fun isTelevision(): Boolean = isTV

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
        immersive = on
        val ctl = WindowCompat.getInsetsController(window, window.decorView)
        if (on) {
          hideSystemBars()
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

    /** mpv is packaged with the app (it is, unless its native libraries failed to load once). */
    @JavascriptInterface
    fun mpvAvailable(): Boolean {
      if (mpvFailed) return false
      return try {
        Class.forName("dev.jdtech.mpv.MPVLib")
        true
      } catch (e: Throwable) {
        false
      }
    }

    /**
     * Show the video surface and wait until mpv can draw on it (it has to before a file opens, or
     * the file plays without video). Returns the IPC socket path, or "" if mpv can't start.
     */
    @JavascriptInterface
    fun mpvShow(): String {
      ensureMpv() ?: return ""
      val ready = surfaceReady
      runOnUiThread {
        web?.setBackgroundColor(Color.TRANSPARENT)
        ensureSurface()?.visibility = View.VISIBLE
      }
      ready.await(3, TimeUnit.SECONDS)
      return mpvSocket
    }

    /** Hide the video surface. mpv itself stays, idle, for the next video. */
    @JavascriptInterface
    fun mpvHide() {
      runOnUiThread { surface?.visibility = View.GONE }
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

    /** The installed build number: release tags end in `-android.<this>`. */
    @JavascriptInterface
    fun versionCode(): Int = try {
      val info = packageManager.getPackageInfo(packageName, 0)
      if (Build.VERSION.SDK_INT >= 28) info.longVersionCode.toInt() else @Suppress("DEPRECATION") info.versionCode
    } catch (e: Exception) {
      0
    }

    /**
     * Hand an update to Android's installer. The file has already been checked against the
     * maintainer's signature by Aperture; Android checks the APK's own signature again and asks the
     * user to confirm. Returns "" when the installer opened, "permission" when the user first has
     * to allow installs from Aperture (the settings page is opened for them), or a message.
     */
    @JavascriptInterface
    fun installApk(path: String): String {
      val f = File(path)
      // Only a file inside Aperture's own cache folders (the shell keeps its cache on the app's
      // external storage; the internal one is checked too).
      val roots = listOfNotNull(cacheDir, externalCacheDir).map { it.canonicalPath + File.separator }
      if (!f.isFile || roots.none { f.canonicalPath.startsWith(it) }) {
        return "That isn't an update Aperture downloaded."
      }
      if (!packageManager.canRequestPackageInstalls()) {
        runOnUiThread {
          try {
            startActivity(Intent(Settings.ACTION_MANAGE_UNKNOWN_APP_SOURCES, Uri.parse("package:$packageName")))
          } catch (_: ActivityNotFoundException) {}
        }
        return "permission"
      }
      val uri = FileProvider.getUriForFile(this@MainActivity, "$packageName.fileprovider", f)
      val intent = Intent(Intent.ACTION_VIEW)
        .setDataAndType(uri, "application/vnd.android.package-archive")
        .addFlags(Intent.FLAG_GRANT_READ_URI_PERMISSION)
      runOnUiThread {
        try {
          startActivity(intent)
        } catch (_: ActivityNotFoundException) {}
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
