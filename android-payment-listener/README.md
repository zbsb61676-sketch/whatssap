# MobiKwik Payment Listener (Android Companion App)

Open-source Android `NotificationListenerService` app built for **WhatsApp AI Studio**. It listens to incoming **MobiKwik** (`com.mobikwik_new`) credit notifications (and optionally GPay/PhonePe/Paytm/SMS) on your phone and forwards them securely to your server's `/api/public/payments/bank-sms/<tenantId>` webhook.

## How to Build the APK
1. Open the `android-payment-listener` folder in **Android Studio** (or run `./gradlew assembleDebug` if Android SDK is installed).
2. Install the generated `app-debug.apk` on the Android phone running MobiKwik.

## Setup on Your Phone
1. In your **WhatsApp AI Studio -> UPI Review -> Auto-Confirm, Expiry & Auto-Delivery**, enter a **Bank SMS Webhook Secret** and click **Save Payment Automation**.
2. Open **MobiKwik Payment Listener** on your phone:
   - **Server URL**: `https://www.whatsaapapiservice.in`
   - **Workspace / Tenant ID**: `tenant-101`
   - **Bank SMS Webhook Secret**: the same secret you saved in UPI Review.
3. Tap **Save** -> **Grant Notification Access** -> enable **MobiKwik Payment Listener**.
4. Tap **Test Webhook** to confirm `[HTTP 200]`.
