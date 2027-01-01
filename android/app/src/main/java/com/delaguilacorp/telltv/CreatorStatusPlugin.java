package com.delaguilacorp.telltv;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.content.Context;
import android.content.Intent;
import android.os.Build;

import androidx.core.app.NotificationCompat;

import com.getcapacitor.JSObject;
import com.getcapacitor.Plugin;
import com.getcapacitor.PluginCall;
import com.getcapacitor.PluginMethod;
import com.getcapacitor.annotation.CapacitorPlugin;

@CapacitorPlugin(name = "CreatorStatus")
public class CreatorStatusPlugin extends Plugin {
    private static final String CHANNEL_ID = "telltv_creator_status";
    private static final int NOTIFICATION_ID = 62031;

    @PluginMethod
    public void show(PluginCall call) {
        try {
            Context context = getContext();
            NotificationManager manager =
                (NotificationManager) context.getSystemService(Context.NOTIFICATION_SERVICE);

            if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
                NotificationChannel channel = new NotificationChannel(
                    CHANNEL_ID,
                    "Avisos privados del creador",
                    NotificationManager.IMPORTANCE_LOW
                );
                channel.setDescription("Notificación permanente para la cuenta creadora de Tell TV.");
                channel.setShowBadge(false);
                manager.createNotificationChannel(channel);
            }

            Intent launchIntent = context.getPackageManager()
                .getLaunchIntentForPackage(context.getPackageName());
            PendingIntent contentIntent = null;
            if (launchIntent != null) {
                launchIntent.addFlags(Intent.FLAG_ACTIVITY_CLEAR_TOP | Intent.FLAG_ACTIVITY_SINGLE_TOP);
                contentIntent = PendingIntent.getActivity(
                    context,
                    62031,
                    launchIntent,
                    PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE
                );
            }

            NotificationCompat.Builder builder = new NotificationCompat.Builder(context, CHANNEL_ID)
                .setSmallIcon(android.R.drawable.ic_dialog_info)
                .setContentTitle("Tell TV · Avisos del creador")
                .setContentText("Tell TV te avisará cuando llegue un nuevo turno.")
                .setStyle(new NotificationCompat.BigTextStyle().bigText(
                    "Entra a Tell TV, sube tu video y enséñalo en el en vivo. " +
                    "Puedes descargar la aplicación o ingresar desde la web. Toca aquí para regresar a Tell TV."
                ))
                .setCategory(NotificationCompat.CATEGORY_SERVICE)
                .setPriority(NotificationCompat.PRIORITY_LOW)
                .setOngoing(true)
                .setAutoCancel(false)
                .setOnlyAlertOnce(true);

            if (contentIntent != null) {
                builder.setContentIntent(contentIntent);
            }

            manager.notify(NOTIFICATION_ID, builder.build());
            JSObject result = new JSObject();
            result.put("visible", true);
            call.resolve(result);
        } catch (Exception error) {
            call.reject("No se pudo mostrar la notificación fija de Tell TV.", error);
        }
    }

    @PluginMethod
    public void hide(PluginCall call) {
        try {
            NotificationManager manager = (NotificationManager)
                getContext().getSystemService(Context.NOTIFICATION_SERVICE);
            manager.cancel(NOTIFICATION_ID);
            call.resolve();
        } catch (Exception error) {
            call.reject("No se pudo retirar la notificación de Tell TV.", error);
        }
    }
}
