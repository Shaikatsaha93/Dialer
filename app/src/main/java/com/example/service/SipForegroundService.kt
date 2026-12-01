package com.example.service

import android.annotation.SuppressLint
import android.app.Notification
import android.app.NotificationChannel
import android.app.NotificationManager
import android.app.PendingIntent
import android.app.Service
import android.content.Context
import android.content.Intent
import android.content.pm.ServiceInfo
import android.net.wifi.WifiManager
import android.os.Build
import android.os.IBinder
import android.os.PowerManager
import android.util.Log
import androidx.core.app.NotificationCompat
import com.example.MainActivity
import com.example.SoftphoneApp
import com.example.data.model.CallState
import com.example.data.model.RegistrationStatus
import kotlinx.coroutines.CoroutineScope
import kotlinx.coroutines.Dispatchers
import kotlinx.coroutines.Job
import kotlinx.coroutines.flow.collectLatest
import kotlinx.coroutines.flow.combine
import kotlinx.coroutines.launch

class SipForegroundService : Service() {

    private val scope = CoroutineScope(Dispatchers.Main + Job())
    private var stateCollectJob: Job? = null
    private var registrationCollectJob: Job? = null

    private var wakeLock: PowerManager.WakeLock? = null
    // Foreground service type currently in effect (-1 = not in the foreground yet)
    private var foregroundType = -1
    /** What the notification shows now: an unchanged one is not posted again. */
    private var shownNotification: List<Any?>? = null
    /** When the current call was answered, for the notification's own call timer. */
    private var connectedSince: Long? = null
    private var wifiLock: WifiManager.WifiLock? = null

    override fun onBind(intent: Intent?): IBinder? = null

    override fun onCreate() {
        super.onCreate()
        createNotificationChannels()
        acquireLocks()
    }

    override fun onStartCommand(intent: Intent?, flags: Int, startId: Int): Int {
        when (intent?.action) {
            ACTION_STOP_SERVICE -> {
                val callState = SoftphoneApp.instance.sipManager.callState.value
                val keepAlive = SoftphoneApp.instance.settingsRepository.settings.value.backgroundKeepAlive
                if (callState is CallState.Idle && !keepAlive) {
                    releaseLocks()
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                    return START_NOT_STICKY
                }
            }
            ACTION_HANGUP -> {
                SoftphoneApp.instance.sipManager.hangupCall()
                val keepAlive = SoftphoneApp.instance.settingsRepository.settings.value.backgroundKeepAlive
                if (!keepAlive) {
                    releaseLocks()
                    stopForeground(STOP_FOREGROUND_REMOVE)
                    stopSelf()
                    return START_NOT_STICKY
                }
            }
            ACTION_ANSWER -> {
                SoftphoneApp.instance.sipManager.acceptCall()
            }
            ACTION_TOGGLE_MUTE -> {
                SoftphoneApp.instance.sipManager.toggleMute()
            }
            ACTION_TOGGLE_SPEAKER -> {
                SoftphoneApp.instance.sipManager.toggleSpeaker()
            }
            ACTION_START_SERVICE, ACTION_START_STANDBY -> {
                startForegroundWithNotification("SIP Softphone Service", "Background service running")
                observeCallState()
                observeRegistration()
            }
            else -> {
                startForegroundWithNotification("SIP Softphone Service", "Background service active")
                observeCallState()
                observeRegistration()
            }
        }
        return START_STICKY
    }

    @SuppressLint("WakelockTimeout")
    private fun acquireLocks() {
        try {
            if (wakeLock == null) {
                val powerManager = getSystemService(Context.POWER_SERVICE) as PowerManager
                wakeLock = powerManager.newWakeLock(
                    PowerManager.PARTIAL_WAKE_LOCK,
                    "SoftphoneApp::VoipKeepAliveWakeLock"
                ).apply {
                    setReferenceCounted(false)
                    acquire()
                }
                Log.d(TAG, "Partial WakeLock acquired for screen-off / lock-screen VoIP reliability")
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not acquire WakeLock: ${e.message}")
        }

        try {
            if (wifiLock == null) {
                val wifiManager = applicationContext.getSystemService(Context.WIFI_SERVICE) as WifiManager
                val lockType = if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                    WifiManager.WIFI_MODE_FULL_LOW_LATENCY
                } else {
                    WifiManager.WIFI_MODE_FULL_HIGH_PERF
                }
                wifiLock = wifiManager.createWifiLock(lockType, "SoftphoneApp::VoipWifiLock").apply {
                    setReferenceCounted(false)
                    acquire()
                }
                Log.d(TAG, "Wi-Fi lock acquired for uninterrupted VoIP media stream")
            }
        } catch (e: Exception) {
            Log.w(TAG, "Could not acquire WifiLock: ${e.message}")
        }
    }

    private fun releaseLocks() {
        try {
            wakeLock?.let {
                if (it.isHeld) it.release()
            }
            wakeLock = null
        } catch (e: Exception) {
            Log.w(TAG, "Error releasing WakeLock: ${e.message}")
        }

        try {
            wifiLock?.let {
                if (it.isHeld) it.release()
            }
            wifiLock = null
        } catch (e: Exception) {
            Log.w(TAG, "Error releasing WifiLock: ${e.message}")
        }
    }

    private fun observeCallState() {
        stateCollectJob?.cancel()
        stateCollectJob = scope.launch {
            // The app coming on screen or going away changes how a ringing call is shown
            combine(SoftphoneApp.instance.sipManager.callState, MainActivity.isVisible) { state, visible -> state to visible }
                .collectLatest { (state, appVisible) ->
                val keepAlive = SoftphoneApp.instance.settingsRepository.settings.value.backgroundKeepAlive
                // The separate ringing notification lives only while a call rings with the app away
                if (state !is CallState.Incoming || appVisible) cancelRinging()
                when (state) {
                    is CallState.Idle -> {
                        connectedSince = null
                        if (keepAlive) {
                            val regStatus = SoftphoneApp.instance.sipManager.registrationState.value
                            updateNotification(STANDBY_TITLE, standbyText(regStatus), isOngoingCall = false)
                        } else {
                            releaseLocks()
                            stopForeground(STOP_FOREGROUND_REMOVE)
                            stopSelf()
                        }
                    }
                    is CallState.Incoming -> {
                        acquireLocks()
                        val caller = state.displayName.ifBlank { state.remoteUri }
                        if (appVisible) {
                            // The app's own call screen shows it: only a quiet entry in the shade
                            updateNotification("Incoming SIP Call", caller, isOngoingCall = true, isIncoming = true, appVisible = true)
                        } else {
                            showRinging(caller)
                        }
                    }
                    is CallState.Outgoing -> {
                        acquireLocks()
                        updateNotification("Calling...", state.displayName.ifBlank { state.remoteUri }, isOngoingCall = true)
                    }
                    is CallState.Connected -> {
                        acquireLocks()
                        val title = if (state.isConference) {
                            "👥 Conference Call (${state.participants.size + 1} parties)"
                        } else {
                            "Active SIP Call"
                        }
                        // The notification counts the call time itself, so it is not re-posted every second
                        val startedAt = System.currentTimeMillis() - state.durationSeconds * 1000L
                        if (connectedSince == null || kotlin.math.abs(connectedSince!! - startedAt) > 3000) connectedSince = startedAt
                        val muteText = if (state.isMuted) " [Muted]" else ""
                        val speakerText = if (state.isSpeakerOn) " [Speaker]" else ""
                        val holdText = if (state.isOnHold) " [On Hold]" else ""
                        val callerDesc = if (state.isConference) {
                            "Conference: ${state.participants.joinToString(", ") { it.displayName.ifBlank { it.uri } }}"
                        } else {
                            state.displayName.ifBlank { state.remoteUri }
                        }
                        updateNotification(title, "$callerDesc$muteText$speakerText$holdText", isOngoingCall = true, isMuted = state.isMuted, isSpeakerOn = state.isSpeakerOn, callStartedAt = connectedSince)
                    }
                    is CallState.Disconnected -> {
                        connectedSince = null
                        updateNotification("Call Ended", state.reason, isOngoingCall = false)
                    }
                }
            }
        }
    }

    private fun observeRegistration() {
        registrationCollectJob?.cancel()
        registrationCollectJob = scope.launch {
            SoftphoneApp.instance.sipManager.registrationState.collectLatest { regState ->
                val callState = SoftphoneApp.instance.sipManager.callState.value
                val keepAlive = SoftphoneApp.instance.settingsRepository.settings.value.backgroundKeepAlive
                if (callState is CallState.Idle && keepAlive) {
                    updateNotification(STANDBY_TITLE, standbyText(regState), isOngoingCall = false)
                }
            }
        }
    }

    private fun standbyText(status: RegistrationStatus) = when (status) {
        RegistrationStatus.REGISTERED -> "Ready for calls"
        RegistrationStatus.REGISTERING -> "Connecting..."
        RegistrationStatus.FAILED -> "Reconnecting..."
        RegistrationStatus.UNREGISTERED -> "Offline"
    }

    private var ringingShown = false

    /**
     * A call rings while the app is not on screen. Android opens a full-screen intent only for a
     * newly posted notification, not for an update of the service's own one, so the ringing call
     * gets a notification of its own (high importance + full-screen intent) and Android picks,
     * as for the phone's dialer or WhatsApp: locked / screen off -> full call screen, phone in
     * use -> pop-up. The service's notification stays a quiet one meanwhile.
     */
    private fun showRinging(caller: String) {
        val key = listOf("ringing", caller)
        if (key != shownNotification || serviceType(true) != foregroundType) {
            showForeground(buildNotification(STANDBY_TITLE, "Incoming call: $caller", isOngoingCall = false), inCall = true)
            shownNotification = key
        }
        if (!ringingShown) {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.notify(RINGING_NOTIFICATION_ID, buildNotification("Incoming SIP Call", caller, isOngoingCall = true, isIncoming = true, appVisible = false))
            ringingShown = true
        }
    }

    private fun cancelRinging() {
        if (!ringingShown) return
        (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).cancel(RINGING_NOTIFICATION_ID)
        ringingShown = false
    }

    private fun startForegroundWithNotification(title: String, text: String) {
        val inCall = SoftphoneApp.instance.sipManager.callState.value !is CallState.Idle
        foregroundType = -1
        showForeground(buildNotification(title, text, isOngoingCall = false), inCall)
        // This placeholder replaced whatever was shown: the call state observer must post again
        shownNotification = null
    }

    /**
     * Idle standby runs as "specialUse" (Android 14+): Android 15 refuses to start a "phoneCall"
     * service from BOOT_COMPLETED, and an idle registration is not a call. While a call is
     * ringing or active the service is switched to "phoneCall".
     */
    private fun serviceType(inCall: Boolean): Int = when {
        Build.VERSION.SDK_INT < Build.VERSION_CODES.Q -> 0
        inCall -> ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL or microphoneType()
        Build.VERSION.SDK_INT < Build.VERSION_CODES.UPSIDE_DOWN_CAKE -> ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
        else -> ServiceInfo.FOREGROUND_SERVICE_TYPE_SPECIAL_USE
    }

    /**
     * During a call also "microphone": Android 11+ only lets a background app record while a
     * foreground service of that type runs, otherwise the other side hears silence once the
     * screen locks. Only with the permission granted, or startForeground throws.
     */
    private fun microphoneType(): Int =
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.R &&
            checkSelfPermission(android.Manifest.permission.RECORD_AUDIO) == android.content.pm.PackageManager.PERMISSION_GRANTED
        ) ServiceInfo.FOREGROUND_SERVICE_TYPE_MICROPHONE else 0

    private fun showForeground(notification: Notification, inCall: Boolean) {
        val type = serviceType(inCall)
        if (type == foregroundType) {
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.notify(NOTIFICATION_ID, notification)
            return
        }
        try {
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q) {
                startForeground(NOTIFICATION_ID, notification, type)
            } else {
                startForeground(NOTIFICATION_ID, notification)
            }
            foregroundType = type
        } catch (e: SecurityException) {
            Log.e(TAG, "SecurityException starting foreground service: ${e.message}")
            try {
                // Microphone type refused (started from the background): keep the call service at least
                if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.Q && type != ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL && inCall) {
                    startForeground(NOTIFICATION_ID, notification, ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL)
                    foregroundType = ServiceInfo.FOREGROUND_SERVICE_TYPE_PHONE_CALL
                    return
                }
                startForeground(NOTIFICATION_ID, notification)
            } catch (fallbackError: Throwable) {
                Log.e(TAG, "Fallback startForeground error: ${fallbackError.message}")
            }
        } catch (e: Throwable) {
            Log.e(TAG, "Failed to start foreground service: ${e.message}")
        }
    }

    private fun updateNotification(
        title: String,
        text: String,
        isOngoingCall: Boolean,
        isIncoming: Boolean = false,
        isMuted: Boolean = false,
        isSpeakerOn: Boolean = false,
        callStartedAt: Long? = null,
        appVisible: Boolean = false
    ) {
        val key = listOf(title, text, isOngoingCall, isIncoming, isMuted, isSpeakerOn, callStartedAt, appVisible)
        if (key == shownNotification && serviceType(isOngoingCall) == foregroundType) return
        showForeground(buildNotification(title, text, isOngoingCall, isIncoming, isMuted, isSpeakerOn, callStartedAt, appVisible), isOngoingCall)
        shownNotification = key
    }

    private fun buildNotification(
        title: String,
        text: String,
        isOngoingCall: Boolean,
        isIncoming: Boolean = false,
        isMuted: Boolean = false,
        isSpeakerOn: Boolean = false,
        callStartedAt: Long? = null,
        appVisible: Boolean = false
    ): Notification {
        val openAppIntent = Intent(this, MainActivity::class.java).apply {
            flags = Intent.FLAG_ACTIVITY_SINGLE_TOP or Intent.FLAG_ACTIVITY_CLEAR_TOP
        }
        val openAppPendingIntent = PendingIntent.getActivity(
            this,
            0,
            openAppIntent,
            PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
        )

        // A ringing call while the app is not on screen goes to the high-importance channel with
        // a full-screen intent, and Android picks one, like for the phone's dialer or WhatsApp:
        // phone locked or screen off -> the full call screen; phone in use -> only the pop-up.
        // With the app on screen its own call screen shows the call, so no pop-up over it.
        // A call in progress sits quietly in the shade (low channel); idle standby goes to the
        // silent minimum channel.
        val isCall = isOngoingCall || isIncoming
        val ringing = isIncoming && !appVisible
        val channel = when {
            ringing -> CHANNEL_ID
            isOngoingCall -> CHANNEL_ONGOING_ID
            else -> CHANNEL_STANDBY_ID
        }
        val builder = NotificationCompat.Builder(this, channel)
            .setContentTitle(title)
            .setContentText(text)
            .setSmallIcon(android.R.drawable.sym_call_outgoing)
            .setContentIntent(openAppPendingIntent)
            .setOngoing(true)
            // A ringing call pops up again if the app is left while it rings
            .setOnlyAlertOnce(!ringing)
            .setSilent(!ringing)
            .setShowWhen(isCall)
            .setPriority(if (isCall) NotificationCompat.PRIORITY_HIGH else NotificationCompat.PRIORITY_MIN)
            .setVisibility(if (isCall) NotificationCompat.VISIBILITY_PUBLIC else NotificationCompat.VISIBILITY_SECRET)
            .setCategory(if (isCall) NotificationCompat.CATEGORY_CALL else NotificationCompat.CATEGORY_SERVICE)

        if (callStartedAt != null) {
            builder.setWhen(callStartedAt).setUsesChronometer(true)
        }

        if (isIncoming) {
            // Answer opens the call screen too (over the lock screen if needed), like the phone's dialer
            val answerIntent = Intent(this, MainActivity::class.java).apply {
                flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                putExtra(MainActivity.EXTRA_ANSWER_CALL, true)
            }
            val answerPendingIntent = PendingIntent.getActivity(this, 10, answerIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

            val declineIntent = Intent(this, SipForegroundService::class.java).apply { action = ACTION_HANGUP }
            val declinePendingIntent = PendingIntent.getService(this, 11, declineIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

            // Opens the call screen over the lock screen (like WhatsApp) instead of only a banner
            val fullScreenPendingIntent = PendingIntent.getActivity(
                this,
                12,
                Intent(this, MainActivity::class.java).apply {
                    flags = Intent.FLAG_ACTIVITY_NEW_TASK or Intent.FLAG_ACTIVITY_SINGLE_TOP
                },
                PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE
            )
            if (ringing) builder.setFullScreenIntent(fullScreenPendingIntent, true)
            // The system call layout (green Answer, red Decline), like the phone's dialer and
            // WhatsApp. Android shows it only with a full-screen intent or for the foreground
            // service's own notification, so a ringing pop-up without the full-screen permission
            // (Android 14+, switched off by the user) falls back to coloured plain buttons.
            if (!ringing || canUseFullScreenIntent()) {
                // The layout shows the caller's name as the title: the line below says what it is
                builder.setStyle(NotificationCompat.CallStyle.forIncomingCall(callPerson(text), declinePendingIntent, answerPendingIntent))
                    .setContentText("Incoming call")
            } else {
                builder.addAction(android.R.drawable.ic_menu_call, coloured("Answer", ANSWER_GREEN), answerPendingIntent)
                builder.addAction(android.R.drawable.ic_menu_close_clear_cancel, coloured("Decline", HANG_UP_RED), declinePendingIntent)
            }
        } else if (isOngoingCall) {
            val hangupIntent = Intent(this, SipForegroundService::class.java).apply { action = ACTION_HANGUP }
            val hangupPendingIntent = PendingIntent.getService(this, 1, hangupIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)


            val speakerIntent = Intent(this, SipForegroundService::class.java).apply { action = ACTION_TOGGLE_SPEAKER }
            val speakerPendingIntent = PendingIntent.getService(this, 3, speakerIntent, PendingIntent.FLAG_UPDATE_CURRENT or PendingIntent.FLAG_IMMUTABLE)

            // System call layout: red Hang up and Speaker, as in the phone's dialer. A third button
            // would cut "Hang up" short; Mute stays on the app's call screen (and shows in the text).
            builder.setStyle(NotificationCompat.CallStyle.forOngoingCall(callPerson(text), hangupPendingIntent))
                .setContentText(callStatusLine(title, text))
            builder.addAction(android.R.drawable.stat_sys_speakerphone, if (isSpeakerOn) "Earpiece" else "Speaker", speakerPendingIntent)
        }

        return builder.build()
    }

    /** The caller shown by the call layout (the notification text starts with the name). */
    private fun callPerson(text: String): androidx.core.app.Person =
        androidx.core.app.Person.Builder()
            .setName(text.substringBefore(" [").ifBlank { "Unknown" })
            .setImportant(true)
            .build()

    /** "Calling…", or "Ongoing call · Muted · Speaker" (the text carries "[Muted]" etc. after the name). */
    private fun callStatusLine(title: String, text: String): String {
        if (title.startsWith("Calling")) return "Calling…"
        val flags = Regex("""\[([^\]]+)]""").findAll(text).map { it.groupValues[1] }.toList()
        val first = if (title.contains("Conference")) title.substringBefore(" (").removePrefix("👥 ") else "Ongoing call"
        return (listOf(first) + flags).joinToString(" · ")
    }

    private fun canUseFullScreenIntent(): Boolean =
        Build.VERSION.SDK_INT < 34 ||
            (getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager).canUseFullScreenIntent()

    private fun coloured(label: String, color: Int): CharSequence =
        android.text.SpannableString(label).apply {
            setSpan(android.text.style.ForegroundColorSpan(color), 0, label.length, 0)
        }

    private fun createNotificationChannels() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            val channel = NotificationChannel(
                CHANNEL_ID,
                "Active Softphone Calls & Background VoIP",
                NotificationManager.IMPORTANCE_HIGH
            ).apply {
                description = "Ongoing SIP VoIP active calls, multi-party conference and background keepalive"
                setSound(null, null)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            // Android requires a notification while the app waits for calls in the background.
            // "Min" importance keeps it out of the way: no status-bar icon, not on the lock
            // screen, folded into one line at the bottom of the notification shade.
            val standbyChannel = NotificationChannel(
                CHANNEL_STANDBY_ID,
                "Background standby",
                NotificationManager.IMPORTANCE_MIN
            ).apply {
                description = "Keeps the app ready for incoming calls"
                setSound(null, null)
                setShowBadge(false)
                enableVibration(false)
                lockscreenVisibility = Notification.VISIBILITY_SECRET
            }
            // A call in progress: in the shade and status bar, but no pop-up over the screen
            val ongoingChannel = NotificationChannel(
                CHANNEL_ONGOING_ID,
                "Call in progress",
                NotificationManager.IMPORTANCE_LOW
            ).apply {
                description = "The current call, with Hang Up, Mute and Speaker"
                setSound(null, null)
                enableVibration(false)
                setShowBadge(false)
                lockscreenVisibility = Notification.VISIBILITY_PUBLIC
            }
            val manager = getSystemService(Context.NOTIFICATION_SERVICE) as NotificationManager
            manager.createNotificationChannel(channel)
            manager.createNotificationChannel(ongoingChannel)
            manager.createNotificationChannel(standbyChannel)
            // A channel's importance cannot be lowered once created: drop the old (Low) one
            manager.deleteNotificationChannel(OLD_CHANNEL_STANDBY_ID)
        }
    }


    override fun onDestroy() {
        cancelRinging()
        stateCollectJob?.cancel()
        registrationCollectJob?.cancel()
        releaseLocks()
        super.onDestroy()
    }

    companion object {
        private const val TAG = "SipForegroundService"
        const val CHANNEL_ID = "softphone_active_call_channel"
        const val CHANNEL_STANDBY_ID = "softphone_standby_min"
        const val CHANNEL_ONGOING_ID = "softphone_call_in_progress"
        private const val OLD_CHANNEL_STANDBY_ID = "softphone_standby_channel"
        private const val STANDBY_TITLE = "Dialer"
        const val NOTIFICATION_ID = 2001
        private const val RINGING_NOTIFICATION_ID = 2002
        private const val ANSWER_GREEN = 0xFF1E8E3E.toInt()
        private const val HANG_UP_RED = 0xFFD93025.toInt()

        const val ACTION_START_SERVICE = "com.example.softphone.START_CALL_SERVICE"
        const val ACTION_START_STANDBY = "com.example.softphone.START_STANDBY_SERVICE"
        const val ACTION_STOP_SERVICE = "com.example.softphone.STOP_CALL_SERVICE"
        const val ACTION_HANGUP = "com.example.softphone.ACTION_HANGUP"
        const val ACTION_ANSWER = "com.example.softphone.ACTION_ANSWER"
        const val ACTION_TOGGLE_MUTE = "com.example.softphone.ACTION_TOGGLE_MUTE"
        const val ACTION_TOGGLE_SPEAKER = "com.example.softphone.ACTION_TOGGLE_SPEAKER"

        fun startService(context: Context) {
            val intent = Intent(context, SipForegroundService::class.java).apply {
                action = ACTION_START_SERVICE
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        fun startStandby(context: Context) {
            val intent = Intent(context, SipForegroundService::class.java).apply {
                action = ACTION_START_STANDBY
            }
            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                context.startForegroundService(intent)
            } else {
                context.startService(intent)
            }
        }

        /** Called when a call ends: keeps the standby service alive while keep-alive is on. */
        fun stopService(context: Context) {
            if (SoftphoneApp.instance.settingsRepository.settings.value.backgroundKeepAlive) return
            val intent = Intent(context, SipForegroundService::class.java).apply {
                action = ACTION_STOP_SERVICE
            }
            context.stopService(intent)
        }
    }
}
