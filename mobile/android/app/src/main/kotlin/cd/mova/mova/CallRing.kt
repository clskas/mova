package cd.mova.mova

import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.content.BroadcastReceiver
import android.content.ContentResolver
import android.content.Context
import android.content.Intent
import android.media.AudioAttributes
import android.net.Uri
import android.os.Build
import android.os.SystemClock
import androidx.core.app.NotificationCompat
import io.flutter.plugin.common.MethodChannel

/**
 * Appel vocal SENGA reçu quand l'app n'est pas à l'écran (ou est fermée).
 *
 * Le son est celui du canal, répété par Android (FLAG_INSISTENT) : il continue même si le
 * téléphone met l'app en veille. App à l'écran : c'est Flutter (CallRingService) qui sonne.
 */
object CallRing {
    const val CHANNEL_NAME = "senga/call_ring"
    const val EXTRA_THREAD = "senga_call_thread"
    const val EXTRA_ANSWER = "senga_call_answer"

    /** Son et vibration figés à la création : changer l'id pour les modifier. */
    private const val RING_CHANNEL_ID = "senga_call_ring_v1"
    private const val MISSED_CHANNEL_ID = "senga_call_missed_v1"
    private const val NOTIF_ID = 7711
    private const val MISSED_NOTIF_ID = 7713

    /** L'appelant abandonne après 35 s. */
    const val MAX_RING_MS = 40_000L

    data class Call(
        val threadId: String,
        val kind: String,
        val callId: String,
        val label: String,
        val startedAt: Long,
    )

    private var current: Call? = null

    /** Dernier appel traité : un signal en retard ne doit pas refaire sonner. */
    private var lastCallId = ""

    /** L'utilisateur est déjà en communication SENGA. */
    @Volatile
    var inCall = false

    /** Canal Flutter, si l'app est encore en mémoire. */
    var channel: MethodChannel? = null

    fun isCall(data: Map<String, String>) = data["type"] == "CALL"

    fun isCallStop(data: Map<String, String>) = data["type"] == "CALL_STOP"

    fun active(): Call? = current?.takeIf { SystemClock.elapsedRealtime() - it.startedAt < MAX_RING_MS }

    @Synchronized
    fun show(context: Context, data: Map<String, String>) {
        val threadId = data["threadId"].orEmpty()
        val callId = data["callTs"].orEmpty()
        if (threadId.isEmpty() || inCall) return
        if (callId.isNotEmpty() && callId == lastCallId) return
        if (callId.isEmpty() && active()?.threadId == threadId) return
        val title = data["title"]?.takeIf { it.isNotBlank() } ?: "Appel vocal SENGA"
        val body = data["body"]?.takeIf { it.isNotBlank() } ?: "Touchez pour répondre."
        val call = Call(threadId, data["kind"] ?: "ride", callId, body, SystemClock.elapsedRealtime())
        current = call
        lastCallId = callId
        ensureChannels(context)

        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val open = PendingIntent.getActivity(context, NOTIF_ID, launchIntent(context, threadId, false), flags)
        val answer = PendingIntent.getActivity(context, NOTIF_ID + 1, launchIntent(context, threadId, true), flags)
        val decline = PendingIntent.getBroadcast(
            context,
            NOTIF_ID,
            Intent(context, CallDeclineReceiver::class.java).putExtra(EXTRA_THREAD, threadId),
            flags,
        )
        val english = isEnglish(context)
        val notification = NotificationCompat.Builder(context, RING_CHANNEL_ID)
            .setSmallIcon(context.applicationInfo.icon)
            .setContentTitle(title)
            .setContentText(body)
            .setPriority(NotificationCompat.PRIORITY_MAX)
            .setCategory(NotificationCompat.CATEGORY_CALL)
            .setVisibility(NotificationCompat.VISIBILITY_PUBLIC)
            .setOngoing(true)
            .setAutoCancel(true)
            .setTimeoutAfter(MAX_RING_MS)
            // Android 7 et moins : pas de canal, le son est sur la notification.
            .setSound(ringUri(context), android.media.AudioManager.STREAM_RING)
            .setVibrate(VIBRATION)
            .setFullScreenIntent(open, true)
            .setContentIntent(open)
            .addAction(0, if (english) "Decline" else "Refuser", decline)
            .addAction(0, if (english) "Answer" else "Décrocher", answer)
            .build()
        notification.flags = notification.flags or Notification.FLAG_INSISTENT
        manager(context).notify(NOTIF_ID, notification)
    }

    /** L'appelant a raccroché : coupe la sonnerie, et garde une trace si personne n'a répondu. */
    @Synchronized
    fun remoteStop(context: Context, data: Map<String, String>) {
        val call = current
        val threadId = data["threadId"].orEmpty()
        if (call != null && threadId.isNotEmpty() && call.threadId != threadId) return
        dismiss(context)
        if (call == null) return
        ensureChannels(context)
        val flags = PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        val open = PendingIntent.getActivity(context, MISSED_NOTIF_ID, launchIntent(context, "", false), flags)
        manager(context).notify(
            MISSED_NOTIF_ID,
            NotificationCompat.Builder(context, MISSED_CHANNEL_ID)
                .setSmallIcon(context.applicationInfo.icon)
                .setContentTitle(data["title"]?.takeIf { it.isNotBlank() } ?: "Appel vocal SENGA")
                .setContentText(data["body"]?.takeIf { it.isNotBlank() } ?: "Appel manqué.")
                .setCategory(NotificationCompat.CATEGORY_MISSED_CALL)
                .setAutoCancel(true)
                .setContentIntent(open)
                .build(),
        )
    }

    /** Coupe la sonnerie (réponse, refus, ou app revenue à l'écran). */
    @Synchronized
    fun dismiss(context: Context) {
        current = null
        manager(context).cancel(NOTIF_ID)
    }

    private fun launchIntent(context: Context, threadId: String, answer: Boolean): Intent =
        Intent(context, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_NEW_TASK or
                Intent.FLAG_ACTIVITY_SINGLE_TOP or
                Intent.FLAG_ACTIVITY_CLEAR_TOP
            if (threadId.isNotEmpty()) putExtra(EXTRA_THREAD, threadId)
            if (answer) putExtra(EXTRA_ANSWER, true)
        }

    private val VIBRATION = longArrayOf(0, 800, 600, 800, 600)

    private fun ringUri(context: Context): Uri =
        Uri.parse("${ContentResolver.SCHEME_ANDROID_RESOURCE}://${context.packageName}/${R.raw.senga_job}")

    private fun manager(context: Context) =
        context.getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager

    private fun ensureChannels(context: Context) {
        if (Build.VERSION.SDK_INT < 26) return
        val nm = manager(context)
        val ring = NotificationChannel(RING_CHANNEL_ID, "Appels SENGA", NotificationManager.IMPORTANCE_HIGH).apply {
            description = "Sonnerie des appels vocaux, même app fermée"
            setSound(
                ringUri(context),
                AudioAttributes.Builder()
                    .setUsage(AudioAttributes.USAGE_NOTIFICATION_RINGTONE)
                    .setContentType(AudioAttributes.CONTENT_TYPE_SONIFICATION)
                    .build(),
            )
            enableVibration(true)
            vibrationPattern = VIBRATION
            lockscreenVisibility = Notification.VISIBILITY_PUBLIC
        }
        val missed =
            NotificationChannel(MISSED_CHANNEL_ID, "Appels manqués SENGA", NotificationManager.IMPORTANCE_DEFAULT)
        nm.createNotificationChannel(ring)
        nm.createNotificationChannel(missed)
    }

    private fun isEnglish(context: Context): Boolean =
        context.getSharedPreferences("FlutterSharedPreferences", Context.MODE_PRIVATE)
            .getString("flutter.app_language", "fr") == "en"
}

/** Bouton « Refuser » de la notification : coupe la sonnerie et prévient l'appelant si l'app vit encore. */
class CallDeclineReceiver : BroadcastReceiver() {
    override fun onReceive(context: Context, intent: Intent) {
        val call = CallRing.active()
        CallRing.dismiss(context)
        if (call == null) return
        // App fermée : l'appelant voit « Pas de réponse » après 35 s.
        CallRing.channel?.invokeMethod("declined", mapOf("threadId" to call.threadId, "kind" to call.kind))
    }
}
