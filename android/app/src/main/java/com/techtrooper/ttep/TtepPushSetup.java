package com.techtrooper.ttep;

import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.os.Build;
import android.app.Notification;
import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;
import com.google.firebase.FirebaseApp;

@CapacitorPlugin(name = "TtepPushSetup")
public class TtepPushSetup extends Plugin {
    @PluginMethod
    public void readiness(PluginCall call) {
        boolean configured = !FirebaseApp.getApps(getContext()).isEmpty();
        if (configured && Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationManager manager = getContext().getSystemService(NotificationManager.class);
            NotificationChannel channel = new NotificationChannel("ttep_announcements", "TTEP announcements", NotificationManager.IMPORTANCE_HIGH);
            channel.setDescription("Institution and examination announcements");
            channel.enableVibration(true);
            channel.setLockscreenVisibility(Notification.VISIBILITY_PRIVATE);
            manager.createNotificationChannel(channel);
        }
        JSObject result = new JSObject();
        result.put("configured", configured);
        call.resolve(result);
    }
}
