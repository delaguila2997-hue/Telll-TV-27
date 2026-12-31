package com.delaguilacorp.telltv;

import android.app.Notification;
import android.app.NotificationChannel;
import android.app.NotificationManager;
import android.app.PendingIntent;
import android.app.Service;
import android.content.Intent;
import android.graphics.PixelFormat;
import android.os.Build;
import android.os.IBinder;
import android.provider.Settings;
import android.view.Gravity;
import android.view.MotionEvent;
import android.view.View;
import android.view.WindowManager;
import android.widget.TextView;
import androidx.core.app.NotificationCompat;

public class MasterBubbleService extends Service {
    static final String ACTION_START = "com.delaguilacorp.telltv.BUBBLE_START";
    static final String ACTION_UPDATE = "com.delaguilacorp.telltv.BUBBLE_UPDATE";
    private static final String CHANNEL_ID = "telltv_master_bubble";
    private WindowManager windowManager;
    private TextView bubble;
    private WindowManager.LayoutParams params;
    private String slot = "Sincronizando turno";
    private String remaining = "--:--";
    private String instructions = "Toca la burbuja para volver a Tell TV.";
    private String link = "https://telll-tv-27.onrender.com";
    private boolean ready = false;

    @Override public void onCreate() {
        super.onCreate();
        windowManager = (WindowManager) getSystemService(WINDOW_SERVICE);
        createChannel();
        startForeground(7206, buildNotification());
    }

    @Override public int onStartCommand(Intent intent, int flags, int startId) {
        if (intent != null && ACTION_START.equals(intent.getAction())) {
            slot = intent.getStringExtra("slot");
            remaining = intent.getStringExtra("remaining");
            instructions = intent.getStringExtra("instructions");
            link = intent.getStringExtra("link");
            ready = false;
            showBubble();
        } else if (intent != null && ACTION_UPDATE.equals(intent.getAction())) {
            slot = intent.getStringExtra("slot");
            remaining = intent.getStringExtra("remaining");
            ready = intent.getBooleanExtra("ready", false);
            refreshBubble();
            updateNotification();
        }
        return START_STICKY;
    }

    private void showBubble() {
        if (!Settings.canDrawOverlays(this)) { stopSelf(); return; }
        if (bubble == null) {
            bubble = new TextView(this);
            bubble.setTextColor(0xFFFFFFFF);
            bubble.setTextSize(12);
            bubble.setPadding(22, 18, 22, 18);
            bubble.setBackgroundColor(0xEE202020);
            bubble.setElevation(12f);
            bubble.setOnClickListener(v -> returnToTellTv());
            params = new WindowManager.LayoutParams(
                WindowManager.LayoutParams.WRAP_CONTENT,
                WindowManager.LayoutParams.WRAP_CONTENT,
                Build.VERSION.SDK_INT >= Build.VERSION_CODES.O
                    ? WindowManager.LayoutParams.TYPE_APPLICATION_OVERLAY
                    : WindowManager.LayoutParams.TYPE_PHONE,
                WindowManager.LayoutParams.FLAG_NOT_FOCUSABLE,
                PixelFormat.TRANSLUCENT);
            params.gravity = Gravity.TOP | Gravity.END;
            params.x = 18;
            params.y = 180;
            bubble.setOnTouchListener(new View.OnTouchListener() {
                private int startX, startY;
                private float downX, downY;
                private boolean moved;
                @Override public boolean onTouch(View view, MotionEvent event) {
                    if (event.getAction() == MotionEvent.ACTION_DOWN) {
                        startX = params.x; startY = params.y;
                        downX = event.getRawX(); downY = event.getRawY(); moved = false;
                        return true;
                    }
                    if (event.getAction() == MotionEvent.ACTION_MOVE) {
                        int dx = (int)(event.getRawX() - downX);
                        int dy = (int)(event.getRawY() - downY);
                        if (Math.abs(dx) + Math.abs(dy) > 8) moved = true;
                        params.x = Math.max(0, startX - dx);
                        params.y = Math.max(0, startY + dy);
                        windowManager.updateViewLayout(bubble, params);
                        return true;
                    }
                    if (event.getAction() == MotionEvent.ACTION_UP) {
                        if (!moved) returnToTellTv();
                        return true;
                    }
                    return true;
                }
            });
            windowManager.addView(bubble, params);
        }
        refreshBubble();
    }

    private void refreshBubble() {
        if (bubble == null) return;
        bubble.setText((ready ? "● VIDEO LISTO\n" : "Tell TV · BURBUJA\n")
            + slot + "\nTiempo: " + remaining + "\n"
            + instructions + "\nEntra: telll-tv-27.onrender.com");
        bubble.setBackgroundColor(ready ? 0xF0A32626 : 0xEE202020);
    }

    private void returnToTellTv() {
        Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
        if (launch != null) {
            launch.addFlags(Intent.FLAG_ACTIVITY_NEW_TASK | Intent.FLAG_ACTIVITY_SINGLE_TOP);
            startActivity(launch);
        }
        stopSelf();
    }

    private void createChannel() {
        if (Build.VERSION.SDK_INT >= Build.VERSION_CODES.O) {
            NotificationChannel channel = new NotificationChannel(CHANNEL_ID, "Tell TV burbuja maestra", NotificationManager.IMPORTANCE_LOW);
            channel.setDescription("Mantiene visible el estado de la burbuja maestra de Tell TV.");
            getSystemService(NotificationManager.class).createNotificationChannel(channel);
        }
    }

    private Notification buildNotification() {
        Intent launch = getPackageManager().getLaunchIntentForPackage(getPackageName());
        PendingIntent pending = PendingIntent.getActivity(this, 7206, launch,
            PendingIntent.FLAG_UPDATE_CURRENT | PendingIntent.FLAG_IMMUTABLE);
        return new NotificationCompat.Builder(this, CHANNEL_ID)
            .setSmallIcon(getApplicationInfo().icon)
            .setContentTitle(ready ? "Tell TV: video listo" : "Tell TV sigue activo")
            .setContentText(slot + " · " + remaining + " · Toca para volver")
            .setContentIntent(pending)
            .setOngoing(true)
            .build();
    }

    private void updateNotification() {
        getSystemService(NotificationManager.class).notify(7206, buildNotification());
    }

    @Override public void onDestroy() {
        if (bubble != null && windowManager != null) {
            try { windowManager.removeView(bubble); } catch (Exception ignored) {}
            bubble = null;
        }
        super.onDestroy();
    }

    @Override public IBinder onBind(Intent intent) { return null; }
}
