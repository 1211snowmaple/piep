package io.github.u1211snowmaple.piep.android

import android.Manifest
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
import android.content.pm.PackageManager
import android.net.NetworkCapabilities
import android.net.NetworkRequest
import android.os.Build
import android.os.PersistableBundle
import android.provider.Settings
import androidx.core.app.NotificationCompat
import androidx.core.app.NotificationManagerCompat
import androidx.core.content.ContextCompat
import java.io.File
import java.util.concurrent.Executors
import org.json.JSONArray
import org.json.JSONObject

private const val PERIODIC_JOB = 1
private const val SOON_JOB = 2
private const val PERIOD_MS = 30 * 60 * 1000L
/** 頼んだ保存の終わりを待つ間だけ、1・2・4・8 分後に聞く。それでも終わらなければ定期の分に任せる。 */
private const val SOON_MS = 60 * 1000L
private const val SOON_TIMES = 4
private const val ATTEMPT = "attempt"
/** 一つの種類でこれより多ければ、一つにまとめる。 */
private const val SEPARATE = 3
private const val LINES = 6
const val ACTION_OPEN_NOTICE = "io.github.u1211snowmaple.piep.android.OPEN_NOTICE"
const val EXTRA_NOTICE_TARGET = "target"

/** `ClientError::local_network` の符号。 */
private const val LOCAL_NETWORK = "local_network"

/** 同じ回線の機器へつなぐ許可があるか。Android 16 までは要らない。 */
fun localNetworkAllowed(context: Context) = Build.VERSION.SDK_INT < Build.VERSION_CODES.CINNAMON_BUN ||
  ContextCompat.checkSelfPermission(context, Manifest.permission.ACCESS_LOCAL_NETWORK) == PackageManager.PERMISSION_GRANTED

/** サーバーに聞く所は Rust にある。証明書の確かめ方と要求の形を、画面の通信と分けないため。 */
object NoticeFetcher {
  init {
    System.loadLibrary("piep_android_lib")
  }

  /** `connection` は封を開けた接続の記録、`place` は前に返された受け取り位置。結果は JSON。 */
  @JvmStatic external fun fetch(connection: ByteArray, place: String): String?
}

/** 知らせの種類。OS の設定で、種類ごとに音や表示を変えられる。 */
private enum class Topic(val id: String, val label: Int, val page: String) {
  SAVES("saves", R.string.notice_saves, "saves"),
  WORKS("works", R.string.notice_works, "library"),
  CHECKS("checks", R.string.notice_checks, "updates"),
  /** サーバーが先に新しい種類を足したとき。 */
  OTHER("other", R.string.notice_other, "library");

  companion object {
    fun of(id: String) = entries.find { it.id == id } ?: OTHER
  }
}

/**
 * アプリを閉じている間に、サーバーの知らせを取りに行って出す。
 *
 * 常につないでおくサービスは置かず、OS のジョブに任せる。いつ動かすかは OS が電池と回線を見て決めるので、
 * 届くのは遅れることがある。外部の配信サービスには登録しない。
 */
class Notices(context: Context) {
  private val app = context.applicationContext
  private val prefs = app.getSharedPreferences("notices", Context.MODE_PRIVATE)
  private val manager = NotificationManagerCompat.from(app)
  private val jobs = app.getSystemService(JobScheduler::class.java)

  private val enabled get() = prefs.getBoolean("enabled", false)

  /** 画面に出す様子。 */
  fun status(): JSONObject = JSONObject()
    .put("enabled", enabled)
    .put("allowed", manager.areNotificationsEnabled())
    .put("checkedAt", prefs.getLong("checkedAt", 0))
    .put("issue", prefs.getString("issue", null) ?: JSONObject.NULL)

  /** 今より後の知らせから受け取る。 */
  fun turnOn() {
    createChannels()
    prefs.edit().clear().putBoolean("enabled", true).apply()
    schedule()
    worker.execute { check() }
  }

  fun turnOff() {
    prefs.edit().clear().apply()
    jobs.cancel(PERIODIC_JOB)
    jobs.cancel(SOON_JOB)
    // アプリの更新の知らせは、別に入り切りするので残す。
    app.getSystemService(NotificationManager::class.java).activeNotifications
      .filter { it.tag != UPDATE_TOPIC }.forEach { manager.cancel(it.tag, it.id) }
    onChange?.invoke()
  }

  /** 予約が消えていれば入れ直す。動いている予約は置き直さない（置き直すと待ち時間が初めに戻る）。 */
  fun schedule() {
    if (!enabled || jobs.allPendingJobs.any { it.id == PERIODIC_JOB }) return
    jobs.schedule(job(PERIODIC_JOB).setPeriodic(PERIOD_MS).setPersisted(true).build())
  }

  /** 保存を頼んだので、定期の分を待たずに聞く。 */
  fun soon(attempt: Int = 0) {
    if (!enabled || attempt >= SOON_TIMES) return
    val extras = PersistableBundle().apply { putInt(ATTEMPT, attempt) }
    jobs.schedule(job(SOON_JOB).setMinimumLatency(SOON_MS shl attempt).setExtras(extras).build())
  }

  /** 許可が無くて確かめられなかった後に許可されたら、次の回を待たずに聞く。 */
  fun retryAllowed() {
    if (enabled && prefs.getString("issue", null) == LOCAL_NETWORK && localNetworkAllowed(app)) worker.execute { check() }
  }

  private fun job(id: Int): JobInfo.Builder {
    val builder = JobInfo.Builder(id, ComponentName(app, NoticeJob::class.java))
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.P) return builder.setRequiredNetworkType(JobInfo.NETWORK_TYPE_ANY)
    // 種類で頼むと、インターネットに出られると OS が確かめた回線でしか動かない。サーバーが同じ場所に
    // あれば、出られない回線でも届く。既定で付く「VPN でない」も外す。
    return builder.setRequiredNetwork(
      NetworkRequest.Builder().removeCapability(NetworkCapabilities.NET_CAPABILITY_NOT_VPN).build(),
    )
  }

  /** 画面で見た結果は、後から知らせない。出ている知らせも下げる。`at` はサーバーの時刻。 */
  fun seen(topic: String, at: Long) {
    if (!enabled) return
    if (at > seenAt(topic)) prefs.edit().putLong("seen:$topic", at).apply()
    val system = app.getSystemService(NotificationManager::class.java)
    system.activeNotifications.filter { it.tag == topic && it.notification.`when` <= at }
      .forEach { manager.cancel(topic, it.id) }
  }

  private fun seenAt(topic: String) = prefs.getLong("seen:$topic", 0)

  /** 種類ごとの音や表示を選ぶ、OS の画面。 */
  fun settingsIntent(): Intent = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
    Intent(Settings.ACTION_APP_NOTIFICATION_SETTINGS).putExtra(Settings.EXTRA_APP_PACKAGE, app.packageName)
  } else {
    Intent(Settings.ACTION_APPLICATION_DETAILS_SETTINGS, android.net.Uri.parse("package:${app.packageName}"))
  }

  /** 一度聞いて、新しい知らせを出す。頼んだ保存がまだ終わっていなければ `true`。`worker` の上でだけ呼ぶ。 */
  fun check(): Boolean {
    if (!enabled) return false
    val place = prefs.getString("place", "") ?: ""
    val sealed = File(app.dataDir, "pc-connection.sealed")
    // 登録を解除した後は、つなぎ直すまで聞く相手がいない。
    if (!sealed.isFile) return false
    val reply = try {
      NoticeFetcher.fetch(SealedSecrets.open(sealed.readBytes()), place)?.let(::JSONObject)
    } catch (_: Exception) {
      // 例外の文面に接続の中身が混ざりうるので、記録しない。
      null
    } ?: JSONObject().put("issue", "failed")
    // 聞いている間に切られたか、入れ直されたら、この答えは使わない。
    if (!enabled || (prefs.getString("place", "") ?: "") != place) return false
    val issue = reply.optString("issue")
    if (issue.isNotEmpty()) {
      prefs.edit().putString("issue", issue).apply()
      onChange?.invoke()
      return false
    }
    post(reply.getJSONArray("items"))
    prefs.edit()
      .putString("place", reply.getString("place"))
      .putLong("checkedAt", System.currentTimeMillis())
      .remove("issue")
      .apply()
    onChange?.invoke()
    return reply.optBoolean("waiting")
  }

  private fun post(items: JSONArray) {
    if (!manager.areNotificationsEnabled()) return
    createChannels()
    // 一度に何件届いても、鳴らすのは一回だけにする。
    var silent = false
    (0 until items.length()).map(items::getJSONObject)
      .filter { it.getLong("at") > seenAt(it.getString("topic")) }
      .groupBy { Topic.of(it.getString("topic")) }
      .forEach { (topic, group) ->
        val shown = if (group.size <= SEPARATE) group.map { single(topic, it) } else listOf(together(topic, group))
        for ((id, builder) in shown) {
          try {
            manager.notify(topic.id, id, builder.setSilent(silent).build())
          } catch (_: SecurityException) {
            // 確かめた直後に許可を外された。
            return
          }
          silent = true
        }
      }
  }

  private fun single(topic: Topic, item: JSONObject): Pair<Int, NotificationCompat.Builder> {
    val id = item.getLong("id").toInt()
    val target = JSONObject().put("page", item.getString("page"))
      .put("source", item.opt("source")).put("sourceId", item.opt("sourceId"))
    val text = item.getString("text")
    return id to builder(topic, id, item.getString("title"), target, item.getLong("at"))
      .setContentText(text)
      .setStyle(NotificationCompat.BigTextStyle().bigText(text))
  }

  private fun together(topic: Topic, group: List<JSONObject>): Pair<Int, NotificationCompat.Builder> {
    val newest = group.last()
    val id = newest.getLong("id").toInt()
    val sameTitle = group.all { it.getString("title") == newest.getString("title") }
    val name = if (sameTitle) newest.getString("title") else app.getString(topic.label)
    val lines = group.asReversed().map {
      if (sameTitle) it.getString("text") else "${it.getString("title")} ${it.getString("text")}"
    }
    val style = NotificationCompat.InboxStyle()
    lines.take(LINES).forEach(style::addLine)
    val target = JSONObject().put("page", topic.page)
    return id to builder(topic, id, app.getString(R.string.notice_together, name, group.size), target, newest.getLong("at"))
      .setContentText(lines.first())
      .setStyle(style)
  }

  private fun builder(topic: Topic, id: Int, title: String, target: JSONObject, at: Long): NotificationCompat.Builder {
    val open = Intent(app, MainActivity::class.java).setAction(ACTION_OPEN_NOTICE)
      .putExtra(EXTRA_NOTICE_TARGET, target.toString())
    val pending = PendingIntent.getActivity(app, id, open, PendingIntent.FLAG_IMMUTABLE or PendingIntent.FLAG_UPDATE_CURRENT)
    fun base() = NotificationCompat.Builder(app, topic.id)
      .setSmallIcon(R.drawable.ic_notice)
      .setContentTitle(title)
      .setWhen(at)
      .setShowWhen(true)
    // 画面を閉じた端末で中身を隠す設定なら、作品の題は出さない。
    return base().setContentIntent(pending)
      .setAutoCancel(true)
      .setOnlyAlertOnce(true)
      .setVisibility(NotificationCompat.VISIBILITY_PRIVATE)
      .setPublicVersion(base().build())
  }

  private fun createChannels() {
    if (Build.VERSION.SDK_INT < Build.VERSION_CODES.O) return
    manager.createNotificationChannels(Topic.entries.map {
      NotificationChannel(it.id, app.getString(it.label), NotificationManager.IMPORTANCE_DEFAULT)
    })
  }

  companion object {
    /** 定期の分とすぐ聞く分が重なっても、順に一つずつ行う。 */
    val worker = Executors.newSingleThreadExecutor()
    /** 開いている画面に、様子が変わったことを伝える。 */
    @Volatile var onChange: (() -> Unit)? = null
  }
}

class NoticeJob : JobService() {
  override fun onStartJob(params: JobParameters): Boolean {
    Notices.worker.execute {
      val notices = Notices(this)
      val waiting = notices.check()
      jobFinished(params, false)
      // 同じ番号の予約は動いている間に置くと自分を止めるので、終えてから置く。
      if (waiting && params.jobId == SOON_JOB) notices.soon(params.extras.getInt(ATTEMPT) + 1)
    }
    return true
  }

  // 途中で止められても、位置を進めていなければ次の回が同じ所から受け取る。
  override fun onStopJob(params: JobParameters) = false
}
