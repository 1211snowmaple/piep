package io.github.u1211snowmaple.piep.android

import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.job.JobInfo
import android.app.job.JobParameters
import android.app.job.JobScheduler
import android.app.job.JobService
import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Build
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import org.json.JSONObject

private const val UPDATE_JOB = 3
private const val UPDATE_PERIOD_MS = 24 * 60 * 60 * 1000L
private const val UPDATE_ID = 1
/** 通知の札とチャンネルの名前。サーバーが渡す種類の名前とは重ねない。 */
const val UPDATE_TOPIC = "app_update"

/** 案内の読み方は Rust にある。取りに行く先と検証を、画面の更新と分けないため。 */
object AppUpdateFetcher {
  init {
    System.loadLibrary("piep_android_lib")
  }

  /** `installed` より新しい版。無ければ空。確かめられなければ `null`。 */
  @JvmStatic external fun newer(installed: String): String?
}

/** アプリを閉じている間に、新しい版が出たことを知らせる。取ってきて当てるのは、押して開いた画面で行う。 */
class AppUpdates(context: Context) {
  private val app = context.applicationContext
  private val prefs = app.getSharedPreferences("app-updates", Context.MODE_PRIVATE)
  private val manager = NotificationManagerCompat.from(app)
  private val jobs = app.getSystemService(JobScheduler::class.java)
  private val installed get() = app.packageManager.getPackageInfo(app.packageName, 0).versionName ?: ""

  val enabled get() = prefs.getBoolean("enabled", false)

  fun turnOn() {
    prefs.edit().putBoolean("enabled", true).apply()
    schedule()
  }

  fun turnOff() {
    prefs.edit().putBoolean("enabled", false).apply()
    jobs.cancel(UPDATE_JOB)
    manager.cancel(UPDATE_TOPIC, UPDATE_ID)
  }

  /** 予約が消えていれば入れ直す。動いている予約は置き直さない（置き直すと待ち時間が初めに戻る）。 */
  fun schedule() {
    if (!enabled || jobs.allPendingJobs.any { it.id == UPDATE_JOB }) return
    jobs.schedule(
      JobInfo.Builder(UPDATE_JOB, ComponentName(app, AppUpdateJob::class.java))
        .setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
        .setPeriodic(UPDATE_PERIOD_MS)
        .setPersisted(true)
        .build(),
    )
  }

  /** 画面で見た版は、後から知らせない。出ている知らせも下げる。 */
  fun seen(version: String) {
    prefs.edit().putString("told", version).apply()
    manager.cancel(UPDATE_TOPIC, UPDATE_ID)
  }

  /** 当て終わった版の知らせを残さない。 */
  fun clearApplied() {
    if (prefs.getString("told", null) == installed) manager.cancel(UPDATE_TOPIC, UPDATE_ID)
  }

  /** 一度確かめて、まだ知らせていない版があれば出す。確かめられなければ `false`。`Notices.worker` の上でだけ呼ぶ。 */
  fun check(): Boolean {
    if (!enabled) return true
    val version = AppUpdateFetcher.newer(installed) ?: return false
    // 聞いている間に切られたら出さない。許可が無いうちは、知らせたことにしない。
    if (version.isEmpty() || !enabled || !manager.areNotificationsEnabled()) return true
    if (version == prefs.getString("told", null)) return true
    try {
      manager.notify(UPDATE_TOPIC, UPDATE_ID, notification(version))
    } catch (_: SecurityException) {
      // 確かめた直後に許可を外された。
      return true
    }
    prefs.edit().putString("told", version).apply()
    return true
  }

  private fun notification(version: String) = NotificationCompat.Builder(app, UPDATE_TOPIC).run {
    if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
      manager.createNotificationChannel(
        NotificationChannel(UPDATE_TOPIC, app.getString(R.string.notice_app_update), NotificationManager.IMPORTANCE_DEFAULT),
      )
    }
    val open = Intent(app, MainActivity::class.java).setAction(ACTION_OPEN_NOTICE)
      .putExtra(EXTRA_NOTICE_TARGET, JSONObject().put("page", "appUpdate").toString())
    // 同じ `Intent` は番号で見分ける。サーバーの知らせは 1 から数えるので、重ならない番号にする。
    val pending = PendingIntent.getActivity(app, -UPDATE_ID, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    setSmallIcon(R.drawable.ic_notice)
      .setContentTitle(app.getString(R.string.app_update_title, version))
      .setContentText(app.getString(R.string.app_update_text))
      .setContentIntent(pending)
      .setAutoCancel(true)
      .build()
  }
}

class AppUpdateJob : JobService() {
  override fun onStartJob(params: JobParameters): Boolean {
    Notices.worker.execute { jobFinished(params, !AppUpdates(this).check()) }
    return true
  }

  override fun onStopJob(params: JobParameters) = true
}
