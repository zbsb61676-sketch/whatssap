package `in`.whatsaapapiservice.paylistener

import android.app.Notification
import android.content.Context
import android.service.notification.NotificationListenerService
import android.service.notification.StatusBarNotification
import org.json.JSONObject
import java.io.OutputStreamWriter
import java.net.HttpURLConnection
import java.net.URL
import java.text.SimpleDateFormat
import java.util.Date
import java.util.Locale
import java.util.concurrent.Executors

class MobiKwikNotificationListener : NotificationListenerService() {

    private val executor = Executors.newSingleThreadExecutor()

    override fun onNotificationPosted(sbn: StatusBarNotification?) {
        val pkg = sbn?.packageName ?: return
        val prefs = getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
        val enabled = prefs.getBoolean(KEY_ENABLED, true)
        if (!enabled) return

        val includeOtherUpi = prefs.getBoolean(KEY_INCLUDE_OTHER_UPI, false)
        val isMobiKwik = pkg == "com.mobikwik_new"
        val isAllowedUpiOrSms = includeOtherUpi && (
            pkg == "com.google.android.apps.nbu.paisa.user" ||
                pkg == "com.phonepe.app" ||
                pkg == "net.one97.paytm" ||
                pkg == "com.google.android.apps.messaging"
            )
        if (!isMobiKwik && !isAllowedUpiOrSms) return

        val extras = sbn.notification?.extras ?: return
        val title = extras.getCharSequence(Notification.EXTRA_TITLE)?.toString().orEmpty()
        val text = extras.getCharSequence(Notification.EXTRA_TEXT)?.toString().orEmpty()
        val bigText = extras.getCharSequence(Notification.EXTRA_BIG_TEXT)?.toString().orEmpty()
        val combined = listOf(title, bigText.ifBlank { text }).filter { it.isNotBlank() }.joinToString(" - ")
        if (combined.isBlank()) return

        // Only forward credit / received notifications
        val lower = combined.lowercase(Locale.ROOT)
        val isCredit = lower.contains("received") || lower.contains("credited") || lower.contains("deposited") || lower.contains("added")
        val isDebit = lower.contains("paid to") || lower.contains("sent to") || lower.contains("debited")
        if (!isCredit || isDebit) return

        val serverUrl = prefs.getString(KEY_SERVER_URL, DEFAULT_SERVER_URL)?.trim()?.trimEnd('/') ?: DEFAULT_SERVER_URL
        val tenantId = prefs.getString(KEY_TENANT_ID, "tenant-101")?.trim().orEmpty().ifBlank { "tenant-101" }
        val secret = prefs.getString(KEY_SECRET, "")?.trim().orEmpty()
        if (secret.isBlank()) {
            appendLog(this, "Skipped (Webhook Secret not set): $combined")
            return
        }

        executor.execute {
            sendWebhook(this, serverUrl, tenantId, secret, combined, pkg)
        }
    }

    companion object {
        const val PREFS_NAME = "mobikwik_listener_prefs"
        const val KEY_SERVER_URL = "server_url"
        const val KEY_TENANT_ID = "tenant_id"
        const val KEY_SECRET = "webhook_secret"
        const val KEY_ENABLED = "listener_enabled"
        const val KEY_INCLUDE_OTHER_UPI = "include_other_upi"
        const val KEY_LOGS = "recent_logs"
        const val DEFAULT_SERVER_URL = "https://www.whatsaapapiservice.in"

        fun sendWebhook(
            context: Context,
            serverUrl: String,
            tenantId: String,
            secret: String,
            smsText: String,
            packageName: String = "com.mobikwik_new",
        ): Pair<Boolean, String> {
            return try {
                val endpoint = "$serverUrl/api/public/payments/bank-sms/$tenantId"
                val conn = (URL(endpoint).openConnection() as HttpURLConnection).apply {
                    requestMethod = "POST"
                    connectTimeout = 10000
                    readTimeout = 10000
                    doOutput = true
                    setRequestProperty("Content-Type", "application/json")
                    setRequestProperty("x-bank-sms-secret", secret)
                }
                val payload = JSONObject().apply {
                    put("sms", smsText)
                    put("source", "mobikwik_notification")
                    put("packageName", packageName)
                }.toString()
                OutputStreamWriter(conn.outputStream, Charsets.UTF_8).use { it.write(payload) }

                val code = conn.responseCode
                val body = (if (code in 200..299) conn.inputStream else conn.errorStream)
                    ?.bufferedReader()?.readText().orEmpty()
                val ok = code in 200..299
                appendLog(context, "[HTTP $code] $smsText -> ${body.take(140)}")
                Pair(ok, "HTTP $code: $body")
            } catch (e: Exception) {
                val msg = e.message ?: "Network error"
                appendLog(context, "[ERROR] $msg ($smsText)")
                Pair(false, msg)
            }
        }

        fun appendLog(context: Context, line: String) {
            val prefs = context.getSharedPreferences(PREFS_NAME, Context.MODE_PRIVATE)
            val ts = SimpleDateFormat("HH:mm:ss", Locale.getDefault()).format(Date())
            val prev = prefs.getString(KEY_LOGS, "").orEmpty()
            val lines = (listOf("[$ts] $line") + prev.split("\n").filter { it.isNotBlank() }).take(30)
            prefs.edit().putString(KEY_LOGS, lines.joinToString("\n")).apply()
        }
    }
}
