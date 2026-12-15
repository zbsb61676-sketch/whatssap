package `in`.whatsaapapiservice.paylistener

import android.content.ComponentName
import android.content.Context
import android.content.Intent
import android.os.Bundle
import android.provider.Settings
import android.widget.Button
import android.widget.CheckBox
import android.widget.EditText
import android.widget.TextView
import android.widget.Toast
import androidx.appcompat.app.AppCompatActivity
import java.util.concurrent.Executors

class MainActivity : AppCompatActivity() {

    private val executor = Executors.newSingleThreadExecutor()

    override fun onCreate(savedInstanceState: Bundle?) {
        super.onCreate(savedInstanceState)
        setContentView(R.layout.activity_main)

        val prefs = getSharedPreferences(MobiKwikNotificationListener.PREFS_NAME, Context.MODE_PRIVATE)
        val etServer = findViewById<EditText>(R.id.et_server_url)
        val etTenant = findViewById<EditText>(R.id.et_tenant_id)
        val etSecret = findViewById<EditText>(R.id.et_secret)
        val cbEnabled = findViewById<CheckBox>(R.id.cb_enabled)
        val cbOtherUpi = findViewById<CheckBox>(R.id.cb_other_upi)
        val tvStatus = findViewById<TextView>(R.id.tv_permission_status)
        val tvLogs = findViewById<TextView>(R.id.tv_logs)

        etServer.setText(prefs.getString(MobiKwikNotificationListener.KEY_SERVER_URL, MobiKwikNotificationListener.DEFAULT_SERVER_URL))
        etTenant.setText(prefs.getString(MobiKwikNotificationListener.KEY_TENANT_ID, "tenant-101"))
        etSecret.setText(prefs.getString(MobiKwikNotificationListener.KEY_SECRET, ""))
        cbEnabled.isChecked = prefs.getBoolean(MobiKwikNotificationListener.KEY_ENABLED, true)
        cbOtherUpi.isChecked = prefs.getBoolean(MobiKwikNotificationListener.KEY_INCLUDE_OTHER_UPI, false)

        val savePrefs = {
            prefs.edit()
                .putString(MobiKwikNotificationListener.KEY_SERVER_URL, etServer.text.toString().trim())
                .putString(MobiKwikNotificationListener.KEY_TENANT_ID, etTenant.text.toString().trim())
                .putString(MobiKwikNotificationListener.KEY_SECRET, etSecret.text.toString().trim())
                .putBoolean(MobiKwikNotificationListener.KEY_ENABLED, cbEnabled.isChecked)
                .putBoolean(MobiKwikNotificationListener.KEY_INCLUDE_OTHER_UPI, cbOtherUpi.isChecked)
                .apply()
        }

        findViewById<Button>(R.id.btn_save).setOnClickListener {
            savePrefs()
            Toast.makeText(this, "Settings saved", Toast.LENGTH_SHORT).show()
        }

        findViewById<Button>(R.id.btn_grant_access).setOnClickListener {
            startActivity(Intent(Settings.ACTION_NOTIFICATION_LISTENER_SETTINGS))
        }

        findViewById<Button>(R.id.btn_test_webhook).setOnClickListener {
            savePrefs()
            val url = etServer.text.toString().trim().trimEnd('/')
            val tid = etTenant.text.toString().trim().ifBlank { "tenant-101" }
            val sec = etSecret.text.toString().trim()
            if (sec.isBlank()) {
                Toast.makeText(this, "Enter Webhook Secret first", Toast.LENGTH_SHORT).show()
                return@setOnClickListener
            }
            executor.execute {
                val (ok, msg) = MobiKwikNotificationListener.sendWebhook(
                    this,
                    url,
                    tid,
                    sec,
                    "MobiKwik Test: Received Rs.1.00 via UPI Ref 999888777666",
                )
                runOnUiThread {
                    Toast.makeText(this, if (ok) "Webhook connected!" else msg, Toast.LENGTH_LONG).show()
                    tvLogs.text = prefs.getString(MobiKwikNotificationListener.KEY_LOGS, "No logs yet")
                }
            }
        }

        refreshStatus(tvStatus, tvLogs)
    }

    override fun onResume() {
        super.onResume()
        refreshStatus(findViewById(R.id.tv_permission_status), findViewById(R.id.tv_logs))
    }

    private fun refreshStatus(tvStatus: TextView, tvLogs: TextView) {
        val enabledListeners = Settings.Secure.getString(contentResolver, "enabled_notification_listeners").orEmpty()
        val cn = ComponentName(this, MobiKwikNotificationListener::class.java).flattenToString()
        val granted = enabledListeners.contains(cn)
        tvStatus.text = if (granted) {
            "Notification Access: GRANTED (Listening for MobiKwik)"
        } else {
            "Notification Access: NOT GRANTED — Tap 'Grant Notification Access'"
        }
        val prefs = getSharedPreferences(MobiKwikNotificationListener.PREFS_NAME, Context.MODE_PRIVATE)
        tvLogs.text = prefs.getString(MobiKwikNotificationListener.KEY_LOGS, "Waiting for MobiKwik notifications...")
    }
}
